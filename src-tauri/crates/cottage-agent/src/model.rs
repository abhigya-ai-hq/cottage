//! The daemon half of the model bridge: one-way stream notifications.
//!
//! The daemon asks the local app to run a model stream and receives its events.
//! The wire is three notifications and no request ids:
//!
//! ```text
//! model.request  { streamId, session, model, context, options }   daemon -> local
//! model.event    { streamId, event }                              local  -> daemon
//! model.cancel   { streamId }                                     daemon -> local
//! ```
//!
//! A stream ends with exactly one `done` or `error` event, forwarded to the
//! [`ModelStream`] and closing it. A stream the daemon gives up on is closed
//! locally and answered with one `model.cancel`, so the local app stops paying
//! for an answer nobody reads.
//!
//! The bridge carries no credential. `model`, `context`, and `options` are
//! opaque JSON here: only the local app turns them into a provider request, and
//! only the local app knows the provider URL and key.
//!
//! Limits: [`MAX_ACTIVE_STREAMS`] open streams per connection, a
//! [`MODEL_STREAM_IDLE_TIMEOUT`] silence window per stream, and the frame cap
//! that [`crate::protocol::read_frame`] already enforces. Nothing here closes
//! the connection; a stream that cannot run ends with a terminal `error` event.
//!
//! This is transport only. No runtime loop, no Pi dependency, and no session
//! binding lives here, so a future remote loop owns what a stream means.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use crate::protocol::{
    self, ModelCancelParams, ModelEventParams, ModelRequestParams, StreamError, MAX_ACTIVE_STREAMS,
    MAX_QUEUED_STREAM_EVENTS, MODEL_STREAM_IDLE_TIMEOUT, STREAM_ID_PREFIX,
};

/// Why a stream could not be opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeError {
    /// The stream id or the session failed validation.
    Invalid(StreamError),
    /// The connection's writer is gone, so no request can be sent.
    Closed,
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(error) => write!(formatter, "{error}"),
            Self::Closed => formatter.write_str("the connection is closed"),
        }
    }
}

impl std::error::Error for BridgeError {}

/// The stream limits one bridge runs with.
///
/// Production uses [`Self::default`]; the connection's test-only [`crate::server::Limits`]
/// may shrink the idle window so the timeout path runs in milliseconds, and the
/// event queue so the overflow path does not need kilobytes of buffering.
#[derive(Debug, Clone, Copy)]
pub struct BridgeLimits {
    /// Streams that may be open at once.
    pub max_active: usize,
    /// Silence allowed between two events of one stream.
    pub idle_timeout: Duration,
    /// Events one stream may buffer before it is terminated.
    pub stream_queue: usize,
}

impl Default for BridgeLimits {
    fn default() -> Self {
        Self {
            max_active: MAX_ACTIVE_STREAMS,
            idle_timeout: MODEL_STREAM_IDLE_TIMEOUT,
            stream_queue: MAX_QUEUED_STREAM_EVENTS,
        }
    }
}

/// One open stream: where its events go, what resets its idle clock, and the
/// back channel used when the event queue has no room left.
struct Slot {
    events: mpsc::Sender<Value>,
    activity: mpsc::Sender<()>,
    /// Carries the terminal event to a [`ModelStream`] whose event queue is
    /// full. A terminal that cannot be queued is still delivered exactly once,
    /// after the events already buffered.
    end: Option<oneshot::Sender<Value>>,
}

/// The streams of one connection.
struct Streams {
    /// Open streams by id. A stream leaves this map exactly once: when it ends,
    /// when it is cancelled, or when it goes idle.
    active: HashMap<String, Slot>,
    limits: BridgeLimits,
}

fn lock(streams: &Mutex<Streams>) -> MutexGuard<'_, Streams> {
    streams
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Ends `id` if it is still open, delivering `event` first.
///
/// The slot is removed before its sender is dropped, so a second terminal event
/// for the same stream finds nothing and is ignored. A terminal that does not fit
/// the event queue takes the slot's back channel instead, so a full queue still
/// ends with exactly one terminal event.
fn emit_and_close(streams: &Mutex<Streams>, id: &str, event: Option<Value>) {
    let slot = lock(streams).active.remove(id);
    let Some(mut slot) = slot else {
        return;
    };
    if let Some(event) = event {
        if let Err(mpsc::error::TrySendError::Full(event)) = slot.events.try_send(event) {
            if let Some(end) = slot.end.take() {
                let _ = end.send(event);
            }
        }
    }
    // Dropping the slot closes the senders, so `ModelStream` ends once it has
    // yielded what was already buffered.
}

/// The per-connection model bridge.
///
/// A clone shares the same slots, writer, and counter, so a caller may keep one
/// handle while the connection read loop keeps another.
#[derive(Clone)]
pub struct ModelBridge {
    outbound: mpsc::Sender<Value>,
    streams: Arc<Mutex<Streams>>,
    next: Arc<AtomicU64>,
}

impl ModelBridge {
    /// Builds a bridge over `outbound`, the connection's single writer channel.
    ///
    /// The channel is bounded by the connection, so a peer that stops reading
    /// makes `open` refuse a new stream rather than queue without limit.
    pub fn new(outbound: mpsc::Sender<Value>, limits: BridgeLimits) -> Self {
        Self {
            outbound,
            streams: Arc::new(Mutex::new(Streams {
                active: HashMap::new(),
                limits,
            })),
            next: Arc::new(AtomicU64::new(0)),
        }
    }

    /// How many streams this connection has open.
    pub fn active(&self) -> usize {
        lock(&self.streams).active.len()
    }

    /// Ends every open stream now, as when the connection goes away.
    ///
    /// Each local stream sees its queue close at once and reports a fixed
    /// failure, instead of waiting out the five-minute idle window for a peer
    /// that will never answer. A cancel goes out for each stream that was open
    /// so a local provider still running is told to stop.
    pub fn close_all(&self) {
        let ids: Vec<String> = lock(&self.streams).active.keys().cloned().collect();
        for id in ids {
            self.send_cancel(&id);
            emit_and_close(&self.streams, &id, None);
        }
    }

    /// Opens one stream and sends its `model.request`.
    ///
    /// The fifth concurrent stream is refused with a stream that is already
    /// terminal: it yields one `error` event and closes. It never reaches the
    /// wire, so the fourth stream is untouched and the connection stays open. A
    /// connection whose writer queue is full (a peer that stopped reading) is
    /// refused the same way, so nothing can be queued without bound.
    pub fn open(
        &self,
        session: &str,
        model: Value,
        context: Value,
        options: Value,
    ) -> Result<ModelStream, BridgeError> {
        protocol::validate_stream_session(session).map_err(BridgeError::Invalid)?;

        let mut guard = lock(&self.streams);
        if guard.active.len() >= guard.limits.max_active {
            drop(guard);
            return Ok(self.refused("too many active model streams"));
        }

        let id = loop {
            let candidate = format!(
                "{STREAM_ID_PREFIX}{}",
                self.next.fetch_add(1, Ordering::Relaxed) + 1
            );
            // The counter is the only source of ids, so a collision would need
            // a counter wrap; the loop keeps the guarantee cheap either way.
            if !guard.active.contains_key(&candidate) {
                break candidate;
            }
        };
        let (events, receiver) = mpsc::channel(guard.limits.stream_queue.max(1));
        let (activity, activity_receiver) = mpsc::channel(1);
        let (end, end_receiver) = oneshot::channel();
        guard.active.insert(
            id.clone(),
            Slot {
                events,
                activity,
                end: Some(end),
            },
        );
        drop(guard);

        let params = ModelRequestParams {
            stream_id: id.clone(),
            session: session.to_owned(),
            model,
            context,
            options,
        };
        match self.outbound.try_send(protocol::model_request(&params)) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                // The writer is not draining, so the request would wait in an
                // ever-growing queue. End this stream instead; the caller sees
                // one terminal error and the connection stays open.
                emit_and_close(&self.streams, &id, None);
                return Ok(self.refused("the connection is not reading model events"));
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                emit_and_close(&self.streams, &id, None);
                return Err(BridgeError::Closed);
            }
        }

        let streams = self.streams.clone();
        let outbound = self.outbound.clone();
        let idle = lock(&self.streams).limits.idle_timeout;
        self.watch(id.clone(), activity_receiver, streams, outbound, idle);

        Ok(ModelStream {
            id,
            receiver,
            end: Some(end_receiver),
            streams: self.streams.clone(),
            outbound: self.outbound.clone(),
        })
    }

    /// Routes one inbound notification. Returns true when the bridge owned it.
    ///
    /// Unknown methods are left to the connection, which drops them as the
    /// protocol requires. Every bridge notification is answered by nothing.
    pub fn handle(&self, method: &str, params: &Value) -> bool {
        match method {
            protocol::MODEL_EVENT => {
                self.on_event(params);
                true
            }
            protocol::MODEL_CANCEL => {
                self.on_cancel(params);
                true
            }
            _ => false,
        }
    }

    /// One event from the local app.
    fn on_event(&self, params: &Value) {
        let Ok(params) = serde_json::from_value::<ModelEventParams>(params.clone()) else {
            return;
        };
        if protocol::validate_stream_id(&params.stream_id).is_err() {
            return;
        }
        if protocol::event_is_terminal(&params.event) {
            emit_and_close(&self.streams, &params.stream_id, Some(params.event));
        } else {
            self.push(&params.stream_id, params.event);
        }
    }

    /// A cancel from the peer, which this lane treats as the stream ending.
    fn on_cancel(&self, params: &Value) {
        let Ok(params) = serde_json::from_value::<ModelCancelParams>(params.clone()) else {
            return;
        };
        if protocol::validate_stream_id(&params.stream_id).is_err() {
            return;
        }
        // A cancel for an unknown or already terminal stream is ignored, and
        // nothing is echoed: notifications are never answered.
        emit_and_close(&self.streams, &params.stream_id, None);
    }

    /// Delivers one non-terminal event and resets the idle clock.
    ///
    /// The queue is bounded: a consumer that stopped reading ends its stream
    /// with one terminal `error` once the buffer is full, rather than growing
    /// memory for a reader that may never come back.
    fn push(&self, id: &str, event: Value) {
        {
            let guard = lock(&self.streams);
            let Some(slot) = guard.active.get(id) else {
                return;
            };
            match slot.events.try_send(event) {
                Ok(()) => {
                    // One pending activity signal is enough; the idle clock is
                    // reset when the watcher observes it.
                    let _ = slot.activity.try_send(());
                    return;
                }
                Err(mpsc::error::TrySendError::Full(_)) => {}
                Err(mpsc::error::TrySendError::Closed(_)) => return,
            }
        }
        // Ending the stream locally is not enough: the local app would keep the
        // provider running to its natural end, paying for output nobody reads.
        self.send_cancel(id);
        emit_and_close(
            &self.streams,
            id,
            Some(protocol::bridge_error("model stream is not being read")),
        );
    }

    /// Sends one `model.cancel` without ever blocking the read loop.
    ///
    /// The queue is bounded, so a writer that is momentarily behind would drop a
    /// `try_send` cancel and leave the local provider running. When the queue is
    /// full the cancel is handed to a short task that waits for capacity instead.
    fn send_cancel(&self, id: &str) {
        match self.outbound.try_send(protocol::model_cancel(id)) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Closed(_)) => {}
            Err(mpsc::error::TrySendError::Full(cancel)) => {
                let Ok(handle) = tokio::runtime::Handle::try_current() else {
                    return;
                };
                let outbound = self.outbound.clone();
                handle.spawn(async move {
                    let _ = outbound.send(cancel).await;
                });
            }
        }
    }

    /// A stream that never went out: one terminal error, then closed.
    fn refused(&self, message: &str) -> ModelStream {
        let (events, receiver) = mpsc::channel(1);
        let _ = events.try_send(protocol::bridge_error(message));
        drop(events);
        ModelStream {
            id: format!(
                "{STREAM_ID_PREFIX}{}",
                self.next.fetch_add(1, Ordering::Relaxed) + 1
            ),
            receiver,
            end: None,
            streams: self.streams.clone(),
            outbound: self.outbound.clone(),
        }
    }

    /// Watches one stream for silence.
    ///
    /// The task ends when the stream closes (the activity channel closes with
    /// its slot) or when the idle window expires, so it cannot outlive the
    /// stream by more than one window.
    fn watch(
        &self,
        id: String,
        mut activity: mpsc::Receiver<()>,
        streams: Arc<Mutex<Streams>>,
        outbound: mpsc::Sender<Value>,
        idle: Duration,
    ) {
        tokio::spawn(async move {
            loop {
                match tokio::time::timeout(idle, activity.recv()).await {
                    Ok(Some(())) => continue,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            // The peer stopped sending without a terminal event, so stop it and
            // fail the stream rather than waiting forever. This task holds no
            // lock, so it can wait for capacity: a cancel that was dropped would
            // leave the local provider running for nothing.
            let _ = outbound.send(protocol::model_cancel(&id)).await;
            emit_and_close(
                &streams,
                &id,
                Some(protocol::bridge_error("model stream went idle")),
            );
        });
    }
}

/// One open model stream, as the future remote loop consumes it.
///
/// Yields the inner `event` object of each `model.event`. It ends after one
/// `done` or `error` event. Dropping it before then cancels the stream: the
/// local app receives one `model.cancel` and the slot is released.
pub struct ModelStream {
    id: String,
    receiver: mpsc::Receiver<Value>,
    /// The terminal event when the event queue was full when it arrived.
    end: Option<oneshot::Receiver<Value>>,
    streams: Arc<Mutex<Streams>>,
    outbound: mpsc::Sender<Value>,
}

impl ModelStream {
    /// The stream id on the wire.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The next event, or `None` once the stream has ended or was cancelled.
    ///
    /// Buffered events come first, then the terminal that could not be queued.
    pub async fn next(&mut self) -> Option<Value> {
        if let Some(event) = self.receiver.recv().await {
            return Some(event);
        }
        let end = self.end.take()?;
        end.await.ok()
    }
}

impl Drop for ModelStream {
    fn drop(&mut self) {
        // Only a stream that is still open is cancelled: a terminal event
        // already removed it, and a cancel for it would be noise.
        let still_open = lock(&self.streams).active.contains_key(&self.id);
        if still_open {
            let _ = self.outbound.try_send(protocol::model_cancel(&self.id));
            emit_and_close(&self.streams, &self.id, None);
        }
    }
}
