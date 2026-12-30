//! macOS presentation through `ASWebAuthenticationSession`.
//!
//! The session is anchored to the app's main window, shares the system browser
//! profile, and reports its callback from the completion handler. Tauri has no
//! Swift plugin surface on macOS, so the presentation context provider is a
//! small Objective-C class defined here; the framework binding comes from
//! `objc2-authentication-services`.

use std::{
    cell::RefCell,
    sync::{mpsc, Arc},
    time::Duration,
};

use block2::RcBlock;
use objc2::{
    msg_send, rc::Retained, runtime::ProtocolObject, AnyThread, DefinedClass, MainThreadMarker,
    MainThreadOnly,
};
use objc2_app_kit::NSWindow;
use objc2_authentication_services::{
    ASWebAuthenticationPresentationContextProviding, ASWebAuthenticationSession,
    ASWebAuthenticationSessionErrorCode,
};
use objc2_foundation::{NSObject, NSObjectProtocol, NSString, NSURL};
use tauri::{AppHandle, Manager, Runtime};

use crate::{CallbackSlot, OpenError, CALLBACK_SCHEME};

/// How long the main thread may take to answer the dispatch before the caller
/// treats the surface as unavailable. This bounds a wedged UI thread only.
const START_TIMEOUT: Duration = Duration::from_secs(2);

objc2::define_class!(
    // SAFETY: NSObject has no subclassing requirements and the anchor keeps no
    // Objective-C state of its own beyond the window it presents from.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CottageAuthPresentationAnchor"]
    #[ivars = Retained<NSWindow>]
    struct Anchor;

    unsafe impl NSObjectProtocol for Anchor {}

    unsafe impl ASWebAuthenticationPresentationContextProviding for Anchor {
        #[unsafe(method_id(presentationAnchorForWebAuthenticationSession:))]
        fn presentation_anchor(&self, _session: &ASWebAuthenticationSession) -> Retained<NSObject> {
            // ASPresentationAnchor is NSWindow on macOS; the binding types it as
            // NSObject because the same typedef is a UIWindow on iOS.
            unsafe { Retained::cast_unchecked(self.ivars().clone()) }
        }
    }
);

impl Anchor {
    fn new(mtm: MainThreadMarker, window: Retained<NSWindow>) -> Retained<Self> {
        // SAFETY: The ivars are initialized before NSObject's init runs.
        let this = Self::alloc(mtm).set_ivars(window);
        unsafe { msg_send![super(this), init] }
    }
}

thread_local! {
    /// The presentation anchor is a weak property on the session, so it must
    /// outlive the presentation. It is rebuilt when the main window changes,
    /// so a closed and reopened window is never targeted after destruction.
    static ANCHOR: RefCell<Option<(usize, Retained<Anchor>)>> = const { RefCell::new(None) };
    /// A session cannot be released from inside its own completion handler, so
    /// it is cancelled and dropped when the next attempt starts instead.
    static SESSION: RefCell<Option<Retained<ASWebAuthenticationSession>>> =
        const { RefCell::new(None) };
}

/// Presents `url` over the main window. Returns once the sheet is starting; the
/// callback is dispatched later through the app's deep-link handler.
pub(crate) async fn open<R: Runtime>(
    app: &AppHandle<R>,
    url: &tauri::Url,
) -> Result<(), OpenError> {
    let url = url.to_string();
    let (sender, receiver) = mpsc::channel();
    let task_app = app.clone();

    app.run_on_main_thread(move || {
        let _ = sender.send(start(&task_app, &url));
    })
    .map_err(|_| OpenError::Unavailable)?;

    // The main thread answers immediately; this only bounds a wedged one.
    tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(START_TIMEOUT))
        .await
        .map_err(|_| OpenError::Unavailable)?
        .map_err(|_| OpenError::Unavailable)?
}

/// Runs on the main thread.
fn start<R: Runtime>(app: &AppHandle<R>, value: &str) -> Result<(), OpenError> {
    let mtm = MainThreadMarker::new().ok_or(OpenError::Unavailable)?;
    let window = app
        .get_webview_window("main")
        .ok_or(OpenError::Unavailable)?;
    let ns_window = window.ns_window().map_err(|_| OpenError::Unavailable)?;
    // SAFETY: Tauri returns the live NSWindow for this window and this runs on
    // the main thread.
    let ns_window =
        unsafe { Retained::retain(ns_window.cast::<NSWindow>()) }.ok_or(OpenError::Unavailable)?;

    let window_ptr = Retained::as_ptr(&ns_window) as usize;
    let anchor = ANCHOR.with(|slot| {
        let mut slot = slot.borrow_mut();
        match slot.as_ref() {
            Some((cached, anchor)) if *cached == window_ptr => anchor.clone(),
            _ => {
                let anchor = Anchor::new(mtm, ns_window);
                *slot = Some((window_ptr, anchor.clone()));
                anchor
            }
        }
    });
    let provider = ProtocolObject::from_retained(anchor);

    let url = NSURL::URLWithString(&NSString::from_str(value)).ok_or(OpenError::InvalidUrl)?;
    let scheme = NSString::from_str(CALLBACK_SCHEME);
    let dispatch = app
        .try_state::<CallbackSlot<R>>()
        .map(|slot| Arc::clone(&slot.0))
        .ok_or(OpenError::Unavailable)?;
    let app = app.clone();

    let completion = RcBlock::new(
        move |callback: *mut NSURL, error: *mut objc2_foundation::NSError| {
            if let Some(error) = unsafe { error.as_ref() } {
                let code = error.code();
                if code != ASWebAuthenticationSessionErrorCode::CanceledLogin.0 {
                    log::warn!("Auth session ended without a callback: {code}");
                }
                return;
            }
            let Some(callback) = (unsafe { callback.as_ref() }) else {
                return;
            };
            let Some(callback) = callback.absoluteString() else {
                return;
            };
            let callback = callback.to_string();
            if crate::is_callback(&callback) {
                dispatch(&app, &callback);
            }
        },
    );

    // SAFETY: The URL is https with a host, the completion block is retained by
    // the session, and the deprecated initializer is the only one that accepts
    // a bare callback scheme on macOS 10.15.
    #[allow(deprecated)]
    let session = unsafe {
        ASWebAuthenticationSession::initWithURL_callbackURLScheme_completionHandler(
            ASWebAuthenticationSession::alloc(),
            &url,
            Some(&scheme),
            RcBlock::as_ptr(&completion) as *mut _,
        )
    };
    // Share the system browser profile. An ephemeral session would look like a
    // fresh sign-in every time, which is the problem this surface solves.
    unsafe { session.setPrefersEphemeralWebBrowserSession(false) };
    // The property is weak; `ANCHOR` keeps the provider alive for the
    // presentation.
    unsafe { session.setPresentationContextProvider(Some(&provider)) };

    // End any surface left from a previous attempt before showing a new one.
    SESSION.with(|slot| {
        if let Some(previous) = slot.borrow_mut().take() {
            unsafe { previous.cancel() };
        }
        *slot.borrow_mut() = Some(session.clone());
    });
    if unsafe { session.start() } {
        Ok(())
    } else {
        SESSION.with(|slot| *slot.borrow_mut() = None);
        Err(OpenError::Unavailable)
    }
}
