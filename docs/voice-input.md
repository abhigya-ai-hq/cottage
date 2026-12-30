# Voice input

Dictation is spoken prompt text: the user presses a mic control, speaks, and the
words arrive in the composer as a draft. It is the input half of voice; the
output half — reading a reply aloud — is described in
[`docs/voice.md`](voice.md).

This document covers dictation on the **desktop shell (macOS, Windows, Linux)
and the mobile shells (iOS, Android)**. The browser build is deliberately out of
scope: it has no on-device recogniser, and this build adds no network
transcription endpoint. The alternatives are described under **What is not
built** below, and nothing in the shell contract here applies to it.

Every shell has one recognition rule: **speech runs on the device, or the
control refuses and says why.** Desktop composer dictation and voice mode read
every turn locally with bundled Whisper `base` q5_1, gated by Silero VAD; audio
stays in memory and is never uploaded, and there is no transcription choice in
Settings. iOS and Android both use the OS recogniser with on-device mode
required, through the same dictation plugin, for composer dictation and Voice
Mode; the OS ends its own session at the final result and the next turn opens a
new session. A device without the language's on-device model refuses with
`on-device-unavailable` and never constructs a network recogniser. The browser
offers no microphone. Read-aloud's cloud voice, when the reader chooses it,
sends the reply sentence to the sealed service to be synthesised, described in
[`docs/voice.md`](voice.md#the-cloud-voice).

**What a shell can do offline.** Text chat, drafts and history already on the
device: yes. Desktop dictation and voice mode: yes, every turn is decoded
locally by bundled Whisper. Phone composer dictation and voice mode: yes, when
the device has the language's on-device recogniser, because that path opens no
socket. Android read-aloud: no, unless a platform `TextToSpeech` voice reports
that it needs no network; Android ships no read-aloud voice. The APK carries no
recogniser or voice model.

## Decision

| Shell                         | Recogniser                                                       | Why this one                                                                                                              |
| ----------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| macOS, Windows, Linux (Tauri) | Bundled Whisper `base` q5_1 through `whisper-rs`, gated by Silero VAD | One local engine on all three desktops keeps audio on the machine and never uploads; a model in the signed, hash-checked bundle is always available offline. |
| iOS                           | `SFSpeechRecognizer` with `requiresOnDeviceRecognition` required | The OS ships a better, maintained model for free. Bundling Whisper here would add size and RAM to lose accuracy.          |
| Android                       | `createOnDeviceSpeechRecognizer` with on-device mode required, through the dictation plugin for composer and Voice Mode | The OS recogniser ships no weights in the APK, hands us text without our code holding audio, and never uploads a turn. A device without the on-device model refuses rather than using the network recogniser. |

## Why the phones use the OS recogniser

- **Nothing added to the app's bundle.** The model is part of the OS or installed
  by the OS on demand. A user who never dictates pays nothing.
- **Better accuracy and better power behaviour.** Both platforms tune their
  recognisers for their own hardware; a quantised Whisper `base` in a WebView is
  slower and less accurate on the same phone.
- **The audio never crosses into our code.** The OS recogniser hands us text
  without our code holding a recording, so there is no buffer to keep, leak, or
  persist.

What it costs:

- **A native bridge.** Two small platform plugins — Swift and Kotlin — behind
  one Tauri command. This is code, not binaries, and it is the part the desktop
  path does not need.
- **Locale coverage follows the OS.** A device without the locale's on-device
  model cannot dictate in that language, and we refuse rather than reach for the
  server.

**The Android hazard to design against:** the ordinary `SpeechRecognizer` is a
network recogniser whose privacy properties are not ours to state. Neither
composer dictation nor Voice Mode uses it: both ask for the on-device recogniser
(`createOnDeviceSpeechRecognizer`, with on-device mode required) and report
`on-device-unavailable` when the device has none. A phone without the on-device
model is a refusal with a reason, not a silent upload through a recogniser the
client did not choose.

On Android, the OS recogniser plays its own start and stop tone. While Cottage
owns the recogniser, the dictation plugin mutes the media, notification and
system streams and then restores every stream to the exact volume it had before,
including one the user had already muted. One-shot and composer sessions mute
for about 300 ms around each recogniser transition. An ordinary streaming Voice
Mode listening session holds the mute for the whole session because the OS
recogniser can end itself on a silent timeout and play its stop tone before the
app receives the final callback; the plugin restores on stream teardown or
activity stop/destroy. Media playing while a streaming session listens stays
muted for that session.

**The iOS hazard:** `requiresOnDeviceRecognition` is a request, not a guarantee
on every OS version, and older devices may report
`supportsOnDeviceRecognition == false`. Read the support flag and refuse when it
is false; do not set the flag and assume it was honoured.

## Why the desktop bundles whisper.cpp

Desktop ships one reader: the bundled Whisper model. It works offline and
signed out, never uploads a turn, and is never removed from the bundle while
desktop ships dictation.

No desktop OS offers one API that covers macOS, Windows, and Linux with a
guaranteed on-device mode. macOS and Windows each have a recogniser, but
on-device support is locale- and version-dependent for the same reason as the
iOS hazard above, and Linux has none. One bundled engine for all three is the
smaller commitment.

- **One integration, not a decoder.** `whisper-rs` wraps whisper.cpp: capture,
  resampling, log-mel features, the decode loop, tokenisation, and language
  detection all come with it. The alternative — ONNX Runtime plus a hand-written
  Whisper pipeline — is a substantial body of audio and tokenizer code, and the
  ONNX Runtime is already here for OCR. The saved code is worth the one extra
  native dependency. Desktop builds link it and ship its weights; iOS and
  Android keep the OS recognisers and ship no weights.
- **Bundled at build time, not fetched at first use.** A provider script,
  `src-tauri/scripts/provide-whisper-model.sh`, fetches the model, the Silero
  VAD model that gates it, and all three licence texts, and verifies them against
  hard-coded SHA-256 values before the bundle is built, into a gitignored
  directory that `bundle.resources` lists. The shell reads them from the resource
  directory, because a listed-but-absent resource fails the build. The installed
  app has both models before it is ever opened.
- **Signed and immutable.** Models inside the bundle are covered by the macOS
  signature and by notarisation, and they live in a location the app never
  writes to. A model downloaded after install would be a mutable file in a
  user-writable cache that the signature does not cover.
- **No download at runtime.** The models are in the bundle, so there is no model
  download to fail, no partial file to discard, and no cache to clear.
  Recognition opens no socket and audio is never written to disk.
- **One context per session, off the UI thread, dropped after use.** Decoding
  happens on a worker thread so the composer does not jank, and the context is
  released when dictation ends so the memory returns.

`base` rather than `tiny`: `tiny` is roughly half the size and visibly worse on
names, accented speech, and technical terms — which is most of what a prompt
contains. `small` is three times the size for a gain a prompt does not need. If
installer size ever becomes a hard constraint, `tiny` is the lever, and the
accuracy cost should be stated rather than hidden.

The model is **multilingual**, not `base.en`. The interface language is not the
user's language: a prompt is the user's own words, and a client that dictates
only in the UI's language is a client that refuses to work for most of the
world. The recogniser detects the language itself; there is no language setting
to get wrong.

On the phones the recogniser follows the OS locale; on desktop Whisper detects
the language itself.

### Cost

Measured from the pinned files: the desktop recogniser is 56.9 MiB
(`ggml-base-q5_1.bin`, 59,707,625 bytes), and its Silero VAD gate is 0.84 MiB
(885,098 bytes). A phone ships neither, so its APK carries no recogniser or VAD
bytes. The desktop installer's size delta is not otherwise measured.

The desktop streaming path's end-to-end latency, the tail left after the speaker
stops, and peak additional memory are also not measured. No desktop build of this
app has opened a microphone, so what exists there is the design below plus unit
tests over recorded samples, not a timing figure. The phone OS recogniser's
end-of-turn latency is likewise unmeasured. Longer prompts are capped, not
queued: see **Limits**.

### Packaging

- The models and their three licences live in `src-tauri/models/` after the
  provider script runs. That directory is gitignored, exactly like
  `onnxruntime-macos/` and `onnxruntime-linux/`, because the weights are a
  binary artefact and not source. Phones fetch no speech model: iOS and Android
  use the OS recognisers and ship no recogniser or voice weights; both ship the
  bundled OCR models for scanned PDFs.
- `bundle.resources` must list all five files, so they land in
  `Contents/Resources` on macOS, beside the executable on Windows, and in
  `/usr/lib/cottage/` on Linux, where `resource_dir()` already resolves for the
  ONNX Runtime licence. The app reads them from the bundle resource directory
  and never writes there.
- `tauri.android.conf.json` and `tauri.ios.conf.json` list the ONNX Runtime
  licence and the OCR model files; neither phone loads speech weights.
- The weights are data, not code, so a universal macOS build carries **one**
  copy. Only the native libraries are architecture-specific.
- Weights are already quantised, so the installer carries most of their size
  rather than compressing it away; the bundle's actual growth has not been
  measured.
- Build machines need the download once. The provider script is idempotent and
  re-fetches only when a pinned file is missing or fails its hash.
- `whisper-rs` compiles whisper.cpp through `cmake`, so desktop build machines
  need `cmake`, a C toolchain, and `libclang` for bindgen. The iOS ONNX Runtime
  build already needs `cmake` and a C toolchain; the desktop ONNX Runtime
  providers only need `curl` and `unzip`, so this is one new prerequisite for
  the desktop lane.
- Whisper's weights are MIT-licensed; the runtime's licence, the weights licence
  and the Silero licence are fetched and shipped beside the models. Attribution
  is recorded in `THIRD_PARTY_NOTICES.md`.

## The on-device gate

Every shell proves locality in its own way. Desktop verifies the bundled model at
load; iOS checks the OS support on every press; Android checks that the OS has an
on-device recogniser for the language on every session.

| Shell   | What makes it on-device                                                                                              | What is checked                                                                          |
| ------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Desktop | Bundled Whisper reads locally and never uploads. | The bundled model loads and its hash matches; the runtime loaded, once per process. |
| iOS     | The OS recogniser with on-device recognition required.                                                               | `supportsOnDeviceRecognition`; microphone and speech authorisation, before each session. |
| Android | The OS on-device recogniser with on-device mode required, for composer dictation and Voice Mode. No audio is uploaded. | The device's on-device recogniser is checked on every session; `RECORD_AUDIO` and notifications are handled by the shell. |

A shell that cannot prove locality offers no microphone. It does not offer one
that quietly works differently.

## The composer control

The mic is an `M1IconButton` beside Attach in the composer's trailing control
group, so it carries the same 28/36 px footprint and 44 px hit area. It is a
**toggle**, not a press-and-hold: holding is unusable with a screen reader and
painful for anyone with a motor impairment, and it forces the user to keep a
finger on the target while speaking a sentence.

`aria-pressed` carries recording state, exactly as the speaker control carries
reading state. The accessible name stays `Dictate` in every state; the icon
changes between a microphone and a stop square. A label that flips to `Stop`
renames the control under a screen-reader user mid-press.

While a session is open, the composer sheet becomes the voice card. The field
stays mounted but is read-only and hidden from the eye and the accessibility
tree; the card shows the same draft as word spans, with the recognised words in
primary ink and the unsettled tail in secondary ink. A measured wave sits under
the words. X on the left cancels the session and removes only the words that
session put in the draft; the stop square and Send stay on the right, with Send
disabled until the card closes. The model, thinking and Attach controls are
hidden while the card is open; the Voice mode entry stays, so a hands-free turn
can replace the dictation, and the staged-document shelf stays.
After stop, cancel, a failure, or the cap, the card closes and the field is
editable again.

Attach and Send are already a pair with 16 px between them; the mic joins that
group. A desktop build also draws the Voice mode control beside the mic (see
[`docs/m1.md`](m1.md#voice)). At `md` and above a streaming reply adds Queue and
replaces Send with Stop generating, so the row budgets five controls there —
Voice mode, mic, Attach, Queue, Stop — and four when nothing is streaming (Voice
mode, mic, Attach, Send). Below `md` Queue is hidden, so the streaming row is
four. If the group no longer fits at 370 px, the toolbar's wrap band, the mic
moves left of Send and the pair becomes a triple; it does not shrink under
44 px.

### States

| State                 | Control                                                                     | Live region                                              |
| --------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------- |
| idle                  | mic, enabled                                                                | —                                                        |
| requesting permission | mic, busy and disabled                                                      | —                                                        |
| recording             | filled mic / stop square, `aria-pressed`; card open                         | “Listening.” once, on start                              |
| transcribing          | stop square, disabled; card open with the wave at rest                      | —                                                        |
| cancelled             | mic, enabled; card closed                                                   | —                                                        |
| inserted              | mic, enabled                                                                | “Added your words to the message.”                       |
| permission denied     | mic, enabled; press explains which permission is missing                    | “Cottage needs microphone access to take dictation.”     |
| unavailable           | mic, enabled with `aria-disabled` so it stays focusable; press explains why | “This device has no on-device dictation.”                |
| too long              | stops and keeps what it heard                                               | “Dictation stopped at 60 seconds. Your words were kept.” |
| no speech             | mic, enabled                                                                | “Cottage didn't hear anything.”                          |
| failed                | mic, enabled                                                                | “Cottage couldn't turn that into text.”                  |

The recording state is announced **once**, and the result **once**. A live
region that fired per recognised word would read the transcript back to a
screen-reader user while they were still speaking.

### Behaviour

- **A transcript is a draft, never a message.** It is inserted at the caret,
  replacing the selection, and it does not send. The card shows the unsettled
  tail while the session runs; only settled words reach the draft. The user
  reviews and sends the text, the same as typed text. Auto-send would make a
  misheard word into a sent prompt.
- **X cancels only this session.** It closes the microphone and removes the
  words that session inserted into the draft. Text typed before the microphone
  opened, and text outside the dictated span, stays. Send is refused while the
  card is open, so a half-settled transcript cannot leave.
- **Dictation stops on unmount, on conversation switch, and when the composer is
  disabled.** A hot microphone must not survive a navigation.
- **Voice mode owns the microphone while it runs.** On desktop one live capture
  is opened at the start and closed at the exit, and every turn is decoded
  locally by bundled Whisper. On iOS and Android the OS on-device recogniser
  opens one session per turn and closes it at the final result; the next turn
  reopens it. The mode closes on a conversation switch, on sign-out, on a hidden
  page on desktop and iOS, and on mute — a privacy pause that closes and reopens
  the session. On Android a hidden page pauses the capture and keeps the mode on;
  returning to the page reopens the capture, so a device action that opens
  another app (setting an alarm, the dialer, maps) does not quit voice mode. A
  mute the reader chose stays muted on return. A turn that fails to transcribe
  returns to listening with its reason; it does not end the mode. On every shell,
  a mute does not end the mode.

- **A pending agent permission is answerable inside voice mode.** While an agent
  turn waits for permission, the mode says `Permission needed` and announces
  `Voice mode. Permission needed.` instead of its listening, thinking, speaking
  or muted line. On a phone the permission card is rendered in the active voice
  view only — centre stage or the docked deck — so the request is visible,
  focusable and answerable without ending the mode and without mounting a
  duplicate card in the inactive view. On desktop the composer's permission card
  stays visible and the orb says `Permission needed`. Answering or denying sends
  the permission reply and resumes the turn; the mode keeps running. The phone
  card's countdown does not add a second live region; the voice status region
  announces the pending state once.
- **The mode says `speaking` only when sound starts.** After a turn settles the
  mode is `thinking` while the reply streams and its first segment is
  synthesised. On a shell that reports playback start — the desktop bundle and
  Android's read-aloud transport, which report the first frame the output device
  consumes — the mode enters `speaking` on that report, not when the segment is
  queued. A stop or interruption while it is still waiting cancels the reply and
  returns to `listening`; a start report from the cancelled reply is ignored. A
  shell with no start report, such as platform TTS or the browser, enters
  `speaking` as soon as the first segment is handed to speech output.
- **A cut reply can be resumed from where audio stopped.** If playback is cut
  before the reply finishes (talk-over, Stop, the mode closing, or a playback
  failure), the loop keeps an in-memory checkpoint per conversation with the
  heard prefix and the exact unsaid remainder. Segment precision comes from the
  shell's `speech://state` segment index; shells without it approximate heard
  text by completed sentence batches. The checkpoint does not survive an app
  reload and is cleared when a new reply starts. A bare spoken `continue`,
  `go on`, `keep going`, `carry on`, or `resume` speaks the remainder through
  the ordinary reply voice path with no model request and no extra transcript
  entry. Any other spoken or typed follow-up gets the cut point as a one-request
  cut note (a system message in the chat request, or prepended to the one
  prompt string an agent runtime takes), never stored in the saved user message
  or shown in the chat, and the checkpoint is cleared.
  If the cut landed while the model was still streaming, the remainder is
  unknown; the checkpoint records only the heard prefix and the next
  continuation is sent to the model with that prefix as context.
- **A long silence gets one spoken check-in.** After 30 seconds of continuous
  listening silence in one stretch, the chat asks the model for one short,
  natural check-in line with the current conversation context, then closes the
  listening capture before speaking it so the reply cannot be transcribed back
  into a turn. It waits 350 ms after closing for the Android tone silencer's
  300 ms restore window before the first synthesized word, shows the line in the
  voice transcript, speaks it through the ordinary reply voice, and returns to
  listening afterwards. It is not a chat message: nothing is stored in the
  conversation and no synthetic user turn is sent. Speaking, muting, or ending
  the mode aborts the request; a failed or empty check-in is silent. The stretch
  gets at most one check-in, and a real spoken turn starts a fresh stretch.
- **A spoken turn ends by itself.** A session finishes roughly a second after the
  microphone stops hearing speech (700 ms of quiet plus up to one 700 ms tick),
  so nothing has to be pressed after speaking. A pause shorter than that is punctuation and keeps the session
  open, and a room that was quiet before the first word ends nothing. A turn
  that heard speech and recognised no word ends with an empty transcript, which
  the client treats as "listen again". Pressing the control still ends the turn
  early and keeps what was heard.
- **Read-aloud and dictation cannot run together.** The mic stops read-aloud
  before it opens, and a send already stops both. One document has one audio
  conversation. The one exception is deliberate: an interruptible reply keeps
  the microphone open while that reply plays, and a caller has to ask for it per
  reply. Desktop does through its live capture; see **Interrupting a reply**.
  Android does when the app's cloud voice plays through `cpal` with a real
  render reference, Android 13+ reports the platform `AcousticEchoCanceler`
  available, and the capture verifies it enabled: the loop opens an
  echo-cancelled talk-over stream while the reply speaks, forwards live speech
  plus a 300 ms AEC-cleaned raw pre-roll to the OS on-device recogniser, and
  sustained speech cuts the reply through the shell. If the capability is
  unavailable or the open is refused (`unsupported`/`aec-unavailable`), no raw
  microphone is recorded and the mode stays one-way; the talk-over capture is
  closed at reply end, on a barge-in close, and on lifecycle stop. The platform `TextToSpeech`
  fallback has no render reference, so that path stays one-way and the stop
  control is its interruption.
- **Nothing is persisted.** The recording lives in memory for the duration of
  one dictation, is never written to a file, never becomes a message field, and
  never enters a sync frame. Only the transcribed text reaches the draft, which
  is already local-only until send.
- **No entitlement check of its own.** The composer only renders behind the
  signed-in, entitled gate, so dictation inherits that gate by construction. It
  must not become a way to reach an unverified enclave.

## Capture

Desktop records through `cpal` (mono, 16 kHz, resampled from the device rate).
The capture buffer is fixed and bounded; a dictation that exceeds the cap is
stopped and transcribed up to the cap, and the buffer stops growing there rather
than waiting for the stop to notice.

### Desktop transcription

Desktop composer dictation and voice mode read every turn locally with bundled
Whisper `base` q5_1 through `whisper-rs`, gated by Silero VAD. There is no
transcription choice in Settings and no network transcription path: audio stays
in memory, is never written to disk, and is never uploaded.

The session is a streaming one. While the microphone is open, a worker thread
owned by the session:

- runs Silero VAD over the newest 1.2 seconds of audio. While it reports silence
  nothing is decoded, so a quiet room costs no CPU and an idle session books no
  words;
- decodes a rolling window of at most 15 seconds every ~700 ms while VAD reports
  speech, with 200 ms of overlap carried into the next window so a word is never
  cut in half;
- commits only what two consecutive hypotheses agree on, the LocalAgreement-2
  rule: the longest common prefix of the last two decodes is settled text, and
  everything after it stays tentative. A word heard one way and then the other
  is not committed early;
- advances the window past the words it committed, and emits
  `dictation://transcript` carrying the committed text, the tentative tail, and
  the phase (`listening`, `transcribing`, `final`). Audio never crosses that
  event; only words do.

The composer inserts committed text into the draft at the caret as it arrives,
and the final transcript — one decode of the tail after the speaker stops —
replaces the span those words occupy. Either way the transcript is a draft;
plain dictation never auto-sends. The context is loaded once per session and
dropped with it, so the words do not pay a model load per window. Only audio
that arrived since the previous tick is copied and resampled, so the cost per
tick does not grow with the length of the dictation.

A decode failure closes the microphone immediately, announces the end of the
session, and reports the failure when the user stops: a broken decode never
leaves a microphone open.

### The microphone level

The voice card's wave moves with the person's voice rather than on a timer, so
a running session emits `dictation://level` carrying `{ level }`, a number in
0..1. On desktop it is the RMS of the session's newest mono input against a
full-scale reference of 0.2 RMS, which is ordinary speech at a normal distance
from a desktop microphone. In a live voice-mode session the capture callback
sums the mono frames it already writes into its sample tap and stores one
normalised value atomically, without allocating, locking or keeping a second
buffer. A dedicated ticker publishes that newest value at up to about 60 Hz on
its own thread, so a Whisper decode on the live worker never pauses the wave.
No level is emitted while muted, while a reply plays, or after the session stops
or is cancelled. The composer's one-shot streaming loop measures the same way
from the new samples it already reads for its tick.

The phone shells publish the same event. iOS measures the RMS of each buffer its
existing speech tap already reads (1024 frames, about 47 Hz at 48 kHz), against
the same 0.2 reference, and coalesces samples into at most one pending
main-actor delivery so a busy webview cannot build a queue of stale levels.
Android maps the on-device recogniser's `onRmsChanged` decibels from -2..10 to
0..1 and accepts a report at most every 16 ms; when the recogniser announces
`onEndOfSpeech` it emits zero immediately rather than holding the last peak
while the final result is prepared. Both pace deliveries to at most about 60 Hz
and stop with the session. `onRmsChanged` is optional in the platform API; a
device that never calls it shows the flat dotted baseline rather than a
synthetic wave.

Silence is 0, and nothing is emitted once the session stops or is cancelled.
The number is derived on the device and never leaves it: no sample follows it,
nothing is written to disk, and the only reader is the webview drawing the
wave.

The platform recognisers do not send audio anywhere, and neither desktop nor
phone uploads a turn for transcription. The level event itself never carries
audio. The plugins request microphone and speech authorisation at first press,
never on mount, so opening the chat does not prompt for a permission the user did
not ask for.

### Streaming on the desktop: one capture for the mode

A hands-free conversation on the desktop is one capture, opened once when the
mode starts and closed once when it ends. `dictation_live_start` opens the
microphone; the worker emits a `dictation://transcript` `final` at each endpoint
and keeps capturing. Every turn is decoded locally by bundled Whisper, with the
same partial and final event shape as composer dictation; no audio is uploaded.
`dictation_live_pause` closes the capture for a privacy pause and
`dictation_live_resume` reopens it on the same session; `dictation_live_stop`
ends the mode. None of these is per turn, and the client never stops the session
at a `final`.

A reply is pushed into the session rather than given a capture of its own:
`speech_speak_interruptible` sends `ReplyStarted`, plays the reply, and sends
`ReplyEnded`. While the reply plays the session gates the same microphone — the
one whose echo was cancelled — and reports `speech://barge-in` when the reader
talks over it, keeping the words it already heard as the next turn. If the
capture cannot stay open (the device is lost, the engine refuses to reopen), the
session emits `dictation://live-error` and the mode ends with an error; it never
falls back to reopening a microphone once per turn and calling that listening.
A turn that fails to transcribe is not a lost capture: the session emits
`dictation://turn-error` with the failure code, keeps the capture open, and the
mode shows the reason and stays listening for the next turn.
The ending is one release on both sides: the engine sends `dictation_live_stop`
on every exit — the mode's stop, a failure, navigation, a conversation switch —
so the worker's slot is returned instead of refusing every later microphone path
until the app restarts.

Two postures differ from one-shot dictation, and they are deliberate:

- **No duration cap.** `DICTATION_MAX_SECONDS` bounds one recorded utterance.
  The mode is a call: each turn ends on its own endpoint, and the call itself
  runs until the reader ends it. The worker's `capped` flag on this path means
  the device stopped delivering frames, not that a duration was reached.
- **Bounded retention.** Holding every sample of a call would be an unbounded
  recording. The live worker keeps only the newest clean audio it may still need
  — the current decode window and the start of a barge-in turn — and its
  resampler retains at most one turn, capped at the same 60 s as one dictation.
  The rest is dropped on every tick, so memory and retained audio stay bounded
  over a long call. A continuous turn that reaches the cap settles then resets.

`dictation_live_start` refuses with `no-render-reference` when the shell cannot
hold a playback reference; the mode then says it cannot listen while it speaks
rather than starting one-way.

## Interrupting a reply

The shell's **opt-in interruptible reply** commands (`speech_speak_interruptible`
and the streaming pair `speech_open_interruptible` / `speech_close_interruptible`)
play a reply through the app's own `cpal` output and require a real render
reference. `speech_available` reports whether the shell has one as
`interruptible`; when that is false the hands-free loop keeps the one-way path,
does not advertise or call the interruptible methods, and opens no talk-over
capture. They are wired and unit-tested, not measured for echo behaviour on
hardware yet.

On **desktop**, `speech_speak_interruptible` keeps the microphone open while
one reply plays and reports whether the user cut in. Voice mode pushes each
reply into its live session, so the mode's one capture stays open during
playback and the shell's own AEC3 gate decides whether the reader talked over
it. A caller with no live session gets the standalone shape, where the command
opens a capture for the reply and closes it as it resolves. The commands resolve
when the reply ends, reporting `bargedIn` and, when the user cut in, `atMs`. On
the standalone shape the capture it kept carries on as the user's turn:
`speech://barge-in` fires first, carrying `{ at_ms }` measured from the first
frame the playback callback handed to the device, then the ordinary
`dictation://transcript` events, and `dictation_stream_stop` ends the turn. On
the live shape the session was already listening, so `speech://barge-in` is
followed by the words on the same session and no turn-ending stop: the next
`final` is the turn.

On **Android**, the app's cloud voice plays through the same `cpal` output and
has a real render reference; the platform `TextToSpeech` fallback has none. The
OS on-device recogniser owns the microphone and ends its session at every
final, so there is no Rust live capture to gate. The interruptible commands are
still registered for the app voice: `speech_speak_interruptible` and
`speech_open_interruptible` choose and play the reply, arm the interruption
marker, and report `BargeInOutcome` from what the plugin's gate signalled;
`speech_close_interruptible` closes the stream and reports the same marker.

When a reply on the app's render-referenced cloud voice starts playing, the
loop asks the plugin for an **echo-cancelled talk-over stream** (`stream_start`
with the explicit `talkOver: true` field) without leaving the `speaking` state.
Android phones ship no bundled voice; this is the cloud voice played through
`cpal`, and the platform `TextToSpeech` fallback still speaks one-way. Ordinary
`stream_start` sessions never set `talkOver` and are never reclassified by
what the shell happens to be playing.

Talk-over is conditional and fails closed. The plugin reports whether
`AcousticEchoCanceler.isAvailable()` is true on Android 13+ to Rust; the
command registers `speech_available` with `interruptible: true` only when that
report, the Android API level, and a real render reference all agree. An older
API or a device without the platform canceller gets `interruptible: false` and
the one-way path from the start. An explicit `talkOver: true` start is refused
with `unsupported` or `aec-unavailable`, and if the runtime cannot create and
read back an enabled canceller it refuses instead of recording an un-cancelled
microphone. The loop marks the refusal and keeps the rest of the mode one-way;
it never retries the capture or fakes a barge-in. The plugin:

- records 16 kHz mono PCM16 with `AudioRecord` (`VOICE_COMMUNICATION`, falling
  back to `VOICE_RECOGNITION`/`MIC`) only after `AcousticEchoCanceler.create`
  succeeds, `enabled = true` is set, and reading `enabled` confirms it; an open
  failure releases every resource it acquired;
- passes blocks through `TalkOverGate`, which does not trust one block as the
  floor: it caps the initial floor at the minimum speech level, learns a
  stationary three-block level as room ambient (including a quiet lead-in
  followed by steady loud ambient), and requires modulated block RMS over a
  recent four-block window plus 80 ms above
  `max(0.012, floor * 1.75)` RMS to open. It tracks the speech peak while
  open and learns louder steady background only from blocks below 75% of that
  peak (capped so speech peaks still clear open and release), keeps a 450 ms
  hangover, and releases on `max(0.006, floor * 1.3)` relative to the learned
  floor. A 300 ms pre-roll is flushed on open so the first interrupting
  syllable is not lost; those pre-roll frames are AEC-cleaned raw capture from
  while the gate was closed, not gate-approved speech, and live frames reach
  the recogniser only above the open threshold (silence is written while
  hanging on);
- forwards that stream to the OS on-device recogniser through
  `RecognizerIntent.EXTRA_AUDIO_SOURCE` (a pipe with channel count 1, PCM16,
  16 kHz). The unit probes cover steady ambient at 0.001, 0.03, 0.045, 0.05
  and 0.06 RMS from cold; quiet lead-ins at 0, 0.001 and 0.003 RMS for one
  block and 0.002 RMS for five blocks followed by steady 0.045, 0.05 or 0.06
  RMS ambient; faint constant and modulated sound never opening; onset and
  mid-vowel modulated speech from the first block opening and holding;
  quiet, 0.03 and 0.045 lead-ins then modulated speech opening and holding;
  steady 0.06 ambient closing after speech without forwarding speech frames;
  consonant dips staying open; and speech-to-silence hangover closing. The
  AEC is what keeps the reply's own playback out before the gate sees it, but
  its false-cut rate on phone hardware is unmeasured;
- on the gate's first opening calls `BargeBridge.interrupt()` into Rust. The
  command records the reply generation and its playback time before stopping
  the reply, then emits `speech://barge-in`; only the reply generation that was
  playing can read that marker;
- leaves `STREAM_MUSIC` alone for a talk-over stream, so the reply's first
  words are not muted; ordinary one-shot and composer sessions keep the #489
  transient tone silencer, and ordinary streaming listening sessions hold that
  mute for the whole session until teardown because the OS recogniser can end
  itself and play its stop tone before its final callback;
- is closed on the activity's `onStop`/`onDestroy` and on stream teardown. When
  the reply ends, including when its close reports a barge-in while the
  talk-over capture is still open, the loop cancels the talk-over capture and
  hands back a fresh ordinary listening session instead of leaving the gate
  active; a rejected open leaves no capture behind and a later ordinary
  listen can still start.

The recogniser's partials update the transcript line; a `final` with words cuts
the reply through `speech_stop` and sends those words as the next turn on a new
session; a wordless final while the reply is still playing reopens the
talk-over stream after the same 250 ms pace used for silent listening reopens.
iOS and Android's platform `TextToSpeech` engine have no device render
reference and offer no interruptible command, so the stop control is their
interruption (see [`docs/m1.md`](m1.md#voice)).

`speech_speak`, `dictation_start` and `dictation_stream_start` are unchanged, so
no existing dictation path gains a live mic during playback; the Android
talk-over capture exists only for the reply on the render-referenced app
voice and is closed when the loop hands back ordinary listening at the reply's
finish or barge-in close, or on lifecycle stop.

- **What the microphone hears.** The room, and therefore the assistant as well.
  Every frame the playback callback hands to the device is copied into a bounded
  in-memory reference ring, one second of samples at the device's rate. The
  capture loop subtracts that reference from what the microphone heard with
  AEC3 (`sonora-aec3`, BSD-3-Clause, pure Rust) at 16 kHz on 4 ms blocks, with a
  52 ms echo tail and the bulk delay located by AEC3's own estimator. Capture and
  render are each resampled into 16 kHz with the same weighted box average the
  read-aloud path uses, so a device rate brings no second resampling rule.
- **Where the audio goes.** The cancelled samples live in one buffer in memory
  for the reply and the turn that follows it, because they are the beginning of
  the user's words. The buffer is dropped when the session ends. The samples are
  decoded locally with bundled Whisper, never written to a file, never uploaded,
  never becoming a message field or entering a sync frame. A frame the canceller
  has finished with is dropped.
- **What stops playback.** A cancelled frame that the VAD calls speech, whose
  residual clears 1.5× the render-normalised echo-coupling guard while the
  playback reference is active, and that lasts longer than the 120 ms hold. The
  guard starts at 0.064 times the current render RMS on the first
  active-reference tick of a reply and no frame raises it, so no frame of a
  talk-over, from the first tick onward, can raise the guard or be absorbed as
  echo; a fresh reply resets the guard and hold. When the reference is silent, the absolute
  residual floor is the fallback. The design puts the stop inside one playback
  callback period; whether that reads as an interruption rather than a race on
  hardware is unmeasured.
- **Why 120 ms.** It is the hold, not a sensitivity setting: a cough, a door, or
  a chair is shorter, and a word is longer. The value is empirical, not derived
  from a measured device round trip; what keeps the assistant's own voice out is
  the render-normalised echo guard, not this number.
- **The echo guard and the echo-only invariant.** Echo scales with the app's
  playback, while a talk-over adds residual the reference does not explain. The
  gate treats a frame below 1.5× the guard times the current render RMS
  (0.096 × render RMS) as the assistant’s own voice, even when the VAD says
  speech. From tick zero of a reply, any echo-only shape that stays within the
  guard (0.064 × render RMS), including playback-coupled amplitude growth in any
  render shape such as residual 0.2 at render 3.125, cannot hold the gate; a
  clear talk-over such as 0.10 at render 1 clears the threshold at any point,
  holds for the 120 ms and cuts on the next tick while keeping its words. The
  absolute 0.004 floor is the fallback when no reference is present. These values
  are starting points measured on synthetic signals in `src-tauri/src/aec.rs`'s
  tests, not hardware laws. The two ways they can be wrong are not equal: too
  high, and nothing the user says can interrupt (the reply simply plays on),
  which is why the session logs how many gate decisions it made when the reply
  ends; too low, and leftover echo that stays above the guard for 120 ms cuts a
  reply the user did not interrupt.
- **A capture hole ends the capture.** If the capture callback ever loses
  frames, the words around them were never recorded, and the log names the frame
  count. What that means depends on which half of the path is running. While the
  assistant is still speaking, the session stops listening for an interruption —
  there is no turn yet, a fragment is not a turn, and a capture with a hole in it
  cannot be trusted to say whether the user interrupted — so the microphone
  closes and the reply plays on; push-to-talk is still there. Once the user has
  cut in, the hole ends *their* turn: the session keeps what was heard before it,
  emits `final`, and stops, rather than decoding across the gap as if the two
  sides met.
- **When it refuses.** `no-render-reference` when there is no playback device to
  cancel against — nothing can play, so there is nothing to interrupt — and
  `aec-init-failed` when the canceller cannot be built for the devices in use.
  Both are returned as the result of the call. A caller falls back to
  push-to-talk; none of these is a panic or only a log line.

When a caller with no live session asks for an interruptible reply, the
microphone is open for that reply and nothing else: it does not listen between
replies, it does not wake on a word, and it closes when the reply ends even if
nobody spoke. Voice mode uses the live session instead, where the microphone was
already open before the reply and stays open after it.

## Limits

| Limit                    | Value                      | Enforced by                  |
| ------------------------ | -------------------------- | ---------------------------- |
| Maximum dictation length | 60 s                       | client, stops the recording  |
| Minimum dictation length | 1 s                        | client, treated as no speech |
| Audio format on desktop  | mono 16 kHz f32            | client                       |
| Concurrency              | one dictation per document | client                       |

A 60-second cap covers a long prompt several times over while keeping one
session's audio bounded. It applies to one-shot and streaming dictation, not to
voice mode: a call has no single utterance to bound, so each turn ends on its
own endpoint and the worker's retained audio is bounded instead. On desktop a
live turn is capped at the same 60 s as one dictation. On the phones the OS
recogniser owns the session length and its result is read once.

## Error contract

These are client-owned, unlike the backend contract that a network route would
need. Each one has copy the control can say; a state that cannot be mapped to
one of these is a bug, not a generic error.

| Code                    | Cause                                          | What the user sees                                                                                                                                        |
| ----------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unsupported`           | no recogniser on this shell or OS version, or an explicit talk-over start below Android 13 | “This device has no on-device dictation.”; talk-over is refused and the loop stays one-way                                                              |
| `permission-denied`     | microphone or speech authorisation refused     | “Cottage needs microphone access to take dictation.”; voice mode says “Voice mode needs microphone access. Allow it for Cottage in Settings, then start again.” The route to change it is the OS settings page, which the copy does not open for the user |
| `no-input-device`       | no microphone attached (desktop)               | “No microphone was found.”                                                                                                                                |
| `on-device-unavailable` | no on-device model for this locale on iOS or Android | “This device can't dictate that language offline.”                                                                                                        |
| `too-long`              | hit the 60 s cap                               | stops, keeps the transcript                                                                                                                               |
| `too-short`             | under 1 s                                      | “Cottage didn't hear anything.”                                                                                                                           |
| `no-speech`             | silence or noise only                          | “Cottage didn't hear anything.”                                                                                                                           |
| `model-invalid`         | the bundled gate failed its hash check at load | “Cottage couldn't load its voice-activity model. Reinstalling the app should fix it.”                                                                     |
| `decode-failed`         | runtime or local recogniser error              | “Cottage couldn't turn that into text.”; in a live turn it says the turn could not be transcribed on this device and the mode is still listening            |
| `service-unavailable`   | the on-device recogniser could not start       | “Voice mode couldn't start on this device. Check the microphone and try again.”                                                                            |
| `no-render-reference`   | no playback reference for the live session     | voice mode says it can't listen while it speaks and does not start                                                                                        |
| `aec-unavailable`       | Android has no usable platform echo canceller   | “This device can't cancel echo for voice mode. Use the Stop control to interrupt replies.”; talk-over is refused, no capture opens, and the loop stays one-way |

`too-long` is the one failure that keeps its partial result. Every other failure
leaves the draft exactly as the user typed it.

## What is not built

- **The browser build.** Deferred by decision. Chrome's `SpeechRecognition`
  ships audio to Google and is absent from Android System WebView, so it fails
  the on-device rule outright. That leaves an on-device browser recogniser or a
  wasm model the page downloads and runs. Neither is in this scope. Until one
  exists, the browser offers no mic.
- **A language picker.** Desktop detects; mobile follows the OS locale.
- **Editing by voice.** Dictation inserts text; it does not select, delete, or
  transform what is already in the draft.
- **Hands-free voice in the browser.** Voice mode needs streaming dictation and
  a voice that speaks a reply as it streams. The native shells have both; the
  browser has neither, and there is no network transcription path. On Android the
  reply comes from the platform engine or the cloud voice; on iOS the platform
  engine reads it one utterance at a time.
- **Wake-word capture.** A microphone that opens without a press while nothing
  is happening is a different privacy posture, not a smaller feature. The
  automatic openings are accounted for: voice mode opens a capture only for a
  conversation the user started — one for the whole call on the desktop, one per
  turn where the OS recogniser ends its own session — and a caller with no voice
  mode that asks for an interruptible reply opens one only for that reply.
- **Talk-over on iOS and on the Android platform fallback.** iOS's
  `AVSpeechSynthesizer` and Android's platform `TextToSpeech` engine have no
  device render reference, so they speak one-way and the stop control is their
  interruption. Android's cloud voice plays through the app's render-referenced
  `cpal` output and supports talk-over only when Android 13+ and the plugin
  report a platform `AcousticEchoCanceler` that the capture verifies as created
  and enabled. The gate caps its initial floor and requires modulated speech
  above the relative threshold across the four-block modulation window, which
  has no range for steady room noise and so never opens for steady loud
  ambient, even after a quiet lead-in; it tracks
  the speech peak while open, learns louder steady background relative to it
  so steady ambient closes after speech, and forwards live speech plus a 300 ms
  AEC-cleaned raw pre-roll to the OS recogniser; an unavailable AEC or older
  API advertises no interruptible reply, refuses an explicit talk-over start
  and stays one-way. The capture closes at reply end, on a barge-in close, and
  on lifecycle stop. Its false-cut rate on hardware remains unmeasured.

## Verification

Every row below is unverified until a build measures it.

| Shell                    | Capture                                                                                                                    | On-device path                                | Insert at caret | Stop on navigation | Latency, 15 s prompt                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | --------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| macOS Tauri              | unverified on hardware; commit policy, silence-gate rule, VAD model hash, window parity, and session lifecycle unit-tested | verified: bundled model hash + local decode, unit-tested | unit-tested     | unit-tested        | unmeasured                                                                                       |
| Windows Tauri (WebView2) | unverified                                                                                                                 | same code path, unbuilt here                  | unit-tested     | unit-tested        | unmeasured                                                                                       |
| Linux Tauri (WebKitGTK)  | unverified                                                                                                                 | same code path, unbuilt here                  | unit-tested     | unit-tested        | unmeasured                                                                                       |
| iOS Tauri                | unverified on a device; the Swift package compiles for the iOS target, but it is not built into an app or run here         | unverified: OS recogniser, on-device required | unit-tested     | unit-tested        | unmeasured                                                                                       |
| Android Tauri            | unverified on a device                                                                                                     | unverified: OS on-device recogniser, per turn, no shipped model | unit-tested     | unit-tested        | unmeasured                                                                                       |

The macOS row's model and decode were verified by a standalone smoke test that
decoded a spoken sentence through the same pinned file and parameters. The
commit policy, the final-tail merge, the silence gate's threshold rule, the
voice-activity model's hash check, the window equivalence with the one-shot
resample, and the session lifecycle are covered by unit tests; the gate's model
call itself was exercised on a synthesized 16 kHz clip (speech detected, silence
rejected), not by a committed test.

Also verify, per shell: a denied permission leaves the draft untouched and the
mic enabled with an explanation; a second press while transcribing does nothing;
sending during transcription stops it and sends the typed text; and no audio
temp file exists in the app cache, the document directory, or the OS temp
directory after a dictation. The installer's size delta with the models has not
been measured for any shell.

The interruptible path adds three things to verify on hardware, none of which a
build without a speaker and a microphone can prove:

- **Cancellation.** With a reply playing, the capture the canceller hands the
  gate is well below the capture it was given. Measured on synthetic double talk,
  AEC3 removes about 45 dB of echo and keeps about half of near-end speech; the
  `#[ignore]`d `the_reply_is_cancelled_out_of_the_microphone` test is the
  hardware equivalent and needs a speaker and a microphone that share a room.
- **No false barge-in.** The assistant's own playback must not stop the reply.
  The same test's gate run is what checks it, and the render-normalised echo
  guard in `src-tauri/src/aec.rs` is what it measures against (with values and
  false-cut counts still pending real handset measurement).
- **A real interruption.** `#[ignore]`d
  `speaking_over_the_reply_cuts_it` plays a reply and waits for someone to talk
  over it; it passes when the gate cuts in once.
- **Android echo-cancelled talk-over.** On Android 13+ with a platform
  `AcousticEchoCanceler` reported available and created/enabled successfully,
  talking over a cloud-voice reply must cut it before the reply stops, send the
  interrupting words as the next turn, and not cut on the reply's own audio or
  steady room sound. `TalkOverGateTest` covers the gate probes and policy;
  `cargo check` and the APK build prove compilation, but the false-cut rate on a
  real phone speaker still has to be measured. A device without the canceller or
  an older API must report `interruptible: false`, refuse an explicit talk-over
  start, and stay one-way rather than opening an un-cancelled microphone.

This machine cannot run either hardware test: its only microphone is a Bluetooth
headset that removes its own playback before macOS sees it. The loopback
measurement reached the microphone at −66.5 dBFS through the headset and
−68.4 dBFS through the mini speakers, which is the room floor, not an echo path
to cancel. Phone platform talk-over is not wired: the platform speech engines have no
render reference. Android cloud-voice talk-over is gated on the plugin's
verified platform AEC and remains unmeasured on hardware here.

## State

Desktop carries the streaming session, the composer control, the pinned Whisper
and VAD models with their load-time hash check, and the interruptible command.
iOS and Android carry the OS-recogniser dictation plugin for composer dictation
and Voice Mode. Android carries no recogniser or voice model. No desktop or iOS
build has opened a microphone in this change, so hardware rows above remain
unverified. There is no transcription choice in Settings. See
[Voice](m1.md#voice) in `docs/m1.md`.
