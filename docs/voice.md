# Voice in M1

Voice has two halves. Read-aloud keeps its bundled voice on the desktop, and
dictation keeps a bundled Whisper model there as its only reader. **Read-aloud
ships** everywhere: on desktop a reply on an English page is spoken by the voice
bundled with the app, and every other reply — another page language, a reply the
English voice cannot read, or a build without it — falls back to the platform's
own speech engine, behind the local-voice gate below. A reader can also choose
the **cloud voice**, which has the sealed model service speak each sentence
instead. On Android the cloud voice is the only voice Cottage can name: the APK
carries no speech model, so a sentence either comes back from the sealed service
or is read by the platform `TextToSpeech` engine behind the same local gate. iOS
and the browser have only that platform engine — the webview synthesiser, or
iOS's `AVSpeechSynthesizer` — and the same gate. **Dictation ships on the
desktop and mobile shells**: desktop composer dictation and voice mode read
every turn locally with bundled Whisper and never upload audio. A phone's
composer mic and voice mode both use the OS on-device recogniser, with on-device
mode required. The browser build has no dictation: it has no on-device
recogniser, and this build adds no network transcription endpoint.

**What a shell can do offline.** Text chat, drafts and history already on the
device: yes, as before. Desktop dictation and voice mode: yes, bundled Whisper
reads every turn locally. Phone composer dictation and voice mode: yes, when
the device has the language's on-device recogniser, because nothing on that
path leaves the phone. Android read-aloud: no. Android ships no read-aloud
voice, so read-aloud needs the network or a local platform engine voice. The
APK carries no speech or recogniser weights.

On desktop the two halves join in **voice mode**, a hands-free conversation:
one press on the composer's Voice mode control opens the microphone, sends the
settled transcript, speaks the reply as it streams, and returns to the
microphone it already holds, until the mode ends. The mode is a call, not a
walkie-talkie: the microphone session is not closed to send a turn and it is not
closed to speak the reply. On the desktop the reply is read through
`speech_speak_interruptible`, the one path where the microphone stays open while
Cottage speaks and the shell cancels its own playback out against the device
render reference in `src-tauri/src/aec.rs`. The desktop shell keeps that one
capture for the whole mode with a live session (`dictation_live_*`): each turn
arrives as a `final` and the session keeps listening, and a reply is pushed into
that session rather than given a capture of its own. A mute pauses and resumes
the same capture; a capture that cannot stay open ends the mode with an error
instead of reopening a microphone per turn. The mode has no overall duration
cap — it is a call, not one dictation — and the worker keeps only bounded audio
(a turn is capped at the same 60 s as one dictation), so a long call does not
become a long recording. Every desktop turn is decoded locally by bundled
Whisper; nothing is uploaded. A shell with no render reference refuses the mode
rather than starting a one-way one. The same mode runs on iOS and Android over
the OS on-device recogniser, one session per turn. A platform speech engine has
no render reference, so those shells never pretend to cancel an echo they
cannot; Android's cloud voice plays through `cpal` with a real render
reference, and when Android 13+ and the plugin report a platform
`AcousticEchoCanceler` that the capture verifies enabled, the loop opens an
echo-cancelled talk-over stream while that reply speaks. The plugin runs
`TalkOverGate`, forwards live speech plus a 300 ms AEC-cleaned raw pre-roll
into the OS recogniser, and cuts the reply through the shell when sustained
speech starts; its final words become the next turn. Older APIs, a
missing/disabled AEC, or a refused open advertise no interruptible reply and
stay one-way. The loop closes the capture when the reply ends, including on a
barge-in close, and on lifecycle stop. The phone capture shape is described
below, and the desktop call shape is not claimed there. The capability row is `limited` on all
three native realms and `absent` on the browser in
[`docs/parity.md`](parity.md); the controls, states and exits are in
[`docs/m1.md`](m1.md#voice), and the phone loop is described below.

When an agent turn pauses for permission, voice mode says `Permission needed`
instead of `Thinking`, and the pending permission card is answerable without
leaving the mode. On a phone the card appears in the active voice view — the
centre-stage orb or the docked deck — and the other view does not mount a second
copy. On desktop the composer's permission card stays in place while the orb
says `Permission needed`. Answering or denying sends the permission reply and
resumes the turn; the mode stays on.

This repository includes the Cottage client and the public core proxy. The
cloud voice route described below is not shipped in this build; everything
below records what the client can verify, and what it must refuse until the rest
exists. The native shells' dictation contract,
control, and limits live in [`docs/voice-input.md`](voice-input.md).

## Read aloud

The engine is [`src/m1/voice.ts`](../src/m1/voice.ts); the per-turn control is
[`src/m1/chat/M1MessageActions.tsx`](../src/m1/chat/M1MessageActions.tsx); the
one live region is
[`src/m1/chat/M1ReadAloudAnnouncer.tsx`](../src/m1/chat/M1ReadAloudAnnouncer.tsx).

- Every completed turn carries a speaker control beside Copy. It is an
  `M1IconButton`, so its hit area is 44px even where the picture is 28px.
- `aria-pressed` carries the state. The accessible name is always
  `Read aloud`; the icon changes between a speaker and a stop square. A label
  that flipped to `Stop` would rename the control under a screen-reader user
  mid-press.
- A turn with no speakable text — an answer that is only a code block — keeps
  the control, disabled. Removing it would make its absence look like a layout
  bug.
- The transcript has **one** live region, outside the log's own `role="log"`
  region. A region per turn would deliver the same string to every mounted row.
- The start announcement carries the opening words of the message:
  `Reading this message aloud: "…"`. `Reading this message aloud.` alone is the
  same string for every message, so pressing Read aloud on a second message
  would produce no new announcement at all.
- Read-aloud stops on send, on queue, on a conversation switch, when the
  speaking turn leaves the transcript, when the page reports itself hidden or
  unloads, and when the chat unmounts. Starting a second message stops the
  first: one document has one speech queue.

### The engine

Read-aloud has two engines, and `automatic` is the default:

- **Bundled**, on desktop only. The Kokoro model ships inside the signed
  bundle — inside the `.app`/installer — and is checked against its hash before
  it loads, so it does not depend on the platform's self-report. The bundle
  carries one text front end, `lexicon-us-en.txt`, so what ships is an English
  voice: it is chosen when the build reports it available (`speech_available`),
  the page's language is English (`en-GB` counts as `en`), and the reply's text
  is in a script that front end can read. A phone ships neither the weights nor
  that lexicon.
- **Platform**, everywhere. The webview's `speechSynthesis`, iOS's
  `AVSpeechSynthesizer`, or Android's native `TextToSpeech` through
  [`src/m1/nativeTts.ts`](../src/m1/nativeTts.ts), behind the local-voice gate
  below.
- **Cloud**, on desktop and on a phone. On desktop only when the reader chooses
  it; on a phone it is the only voice Cottage can name, so it is what the
  platform engine's app voice speaks with, and a phone replies with it without
  being asked. Each sentence of
  the reply is sent to the sealed model service through the same attested proxy
  the chat request uses, and the WAV that comes back is played on the same audio
  output as every other reply. The model is voxtral-tts; one request carries at
  most 2000 characters, and a sentence longer than that is cut at a word boundary
  before it is sent. It speaks nine languages; text in another language is still
  sent, but the voice is not tuned for it, so the words may carry an accent. The
  reply text has already left the device to be inferred,
  so the audio coming back is not a new disclosure — but it is a new request, and
  it is the only one read-aloud makes. See [The cloud voice](#the-cloud-voice).

The choice is made once per reply, on its first sentence, and kept until that
reply stops or ends, so the engine never changes voice between sentences of the
same reply. On desktop and in the browser, when the build has not answered yet,
the first press on an English page waits for that answer instead of reading the
reply in the platform voice and switching on the next; that wait is bounded: a
probe that has not answered within two seconds gives this reply to the platform
voice, and the late answer still reaches the control for the next one. Android
does not wait — it has no bundle to wait for — so a press reads its reply in the
platform voice unless the cloud voice is chosen. A page in any other language goes to the platform
voice at once, and so does a reply containing Han, Arabic, Cyrillic, Devanagari,
Hangul or Thai characters. The browser build ships no model, so it is always the
platform engine there. The cloud voice is never re-routed by those boundaries:
it is either chosen and used as itself, or it is not chosen at all.

Settings has no voice or engine picker for the _platform_ engine. Per-message
read aloud uses the stored choices: `readAloudEngine` and `readAloudVoice` in
`cottage.m1.preferences.v1`, which default to `automatic` and the platform's
default voice. A pin the build can honour wins, except that the English-page and
script boundaries are absolute: the bundled voice is never handed a page or a
reply it cannot read. A pinned `bundled` on a build without the engine — or one
that reports the model missing, invalid, or unable to start — reads as
`automatic`. The pin is not applied, it never throws, and it stays stored, so a
build that gains the voice brings the pin back.

### Which bundled voice

The bundled engine ships a finite, named table: 54 Kokoro presets in the order
`voices.bin` stores them, compiled into the shell. The table is internal;
`speech_available` reports a curated shortlist of it as `[{ index, name }]` with
the default index, and `speech_speak` takes an optional `speaker` index resolved
against the full table. An index outside the table is refused with
`unknown-speaker`; it is never clamped to a neighbouring voice, so a stale index
cannot silently read a reply in a voice nobody chose. One reply uses one speaker
for every segment, and the interruptible command speaks with the same one.

The shortlist is English only, because the bundle carries one text front end,
`lexicon-us-en.txt`. The pinned export names 28 English presets and 26 in other
languages this lexicon cannot read. The picker offers eight of the English ones,
four women and four men, chosen for range and clarity, the default first:

| Label   | Preset name  | Index |
| ------- | ------------ | ----- |
| Heart   | `af_heart`   | 3     |
| Bella   | `af_bella`   | 2     |
| Nova    | `af_nova`    | 7     |
| Sarah   | `af_sarah`   | 9     |
| Michael | `am_michael` | 16    |
| Fenrir  | `am_fenrir`  | 14    |
| George  | `bm_george`  | 26    |
| Emma    | `bf_emma`    | 21    |

`CURATED_VOICE_NAMES` in `src-tauri/src/tts.rs` holds the list, and every name
resolves against the full table at compile time: a curated name the table does
not name fails the build instead of disappearing from the picker. The label is
the menu's word for a preset; the stored value is always the preset name, so a
preference survives a release that reorders `voices.bin`.

The names and indices are proven, not invented. The pinned release
(`csukuangfj/kokoro-multi-lang-v1_0` at revision `f7b96bb6`) is the sherpa-onnx
fp32 export of Kokoro v1.0, and
[`generate_voices_bin.py`](https://github.com/k2-fsa/sherpa-onnx/blob/edd126edb552001356bbf2000ed73a18ef5da9b0/scripts/kokoro/v1.0/generate_voices_bin.py)
writes the file from an explicit `id2speaker` table of 54 entries, in that
dictionary's order. The pinned `voices.bin` is 28,200,960 bytes
(54 × 510 × 256 × 4), one row per entry, so every index in the table above is
the script's own key. `src-tauri/src/tts.rs` carries the table and that proof
beside it.

Settings → Appearance → **Voice** lists the eight labels while a native engine
is the one reading replies, marks the default (**Heart**), and ends with the
cloud voice as the other choice. Those eight presets are desktop-only: a phone's
APK carries no voice model, so a phone has one voice rather than a list, and the
row names it instead of offering a choice between spellings of it. On a phone
whose service is reachable the row reads **Sealed service** and says the reply
text is sent to it; on a phone that cannot reach the service, and on the browser
and iOS, it reads **Device voice**, because that is the voice which reads there.
Each of those names the voice in effect rather than offering a choice, and none
of them hides a voice the shell can speak with. A preset stored on a desktop is
named as a desktop voice that is not in effect, and stays stored rather than
being swapped. A build whose bundle refuses names the platform voice it falls
back to and still offers the cloud voice, because a cloud sentence never waits on
the bundle. Choosing the cloud voice stores
`readAloudEngine: "cloud"` and keeps the stored bundled name, because that name is
what a failed cloud sentence falls back to. The choice is stored by preset
name as `readAloudBundledVoice`, because an index is a fact about the shipped
file while a name survives a release that reorders it. A stored name this build
no longer ships reads as the default, does not throw, and the row names the
missing voice. A stored name on a build whose bundled engine refuses is shown
once with the reason and the platform voice it falls back to, rather than
disappearing without a word; with the cloud voice chosen it is the cloud
sentence that says what speaks. The choice speaks the hands-free reply and its
fillers too, not only the per-message read-aloud. The row offers the platform
engine as one entry, **Device voice**: it pins the engine, not a voice, because
this build does not rank the installed local voices in the row — the engine
picks the best one itself. The select's value and its options follow the engine
that will actually read: on a page the bundled English voice cannot read, or
after a stored `platform` choice, the row shows **Device voice** even while a
preset is still stored, and either engine is one pick away from the other. A
bundled name is never offered to the platform engine, and the bundled engine
never speaks with a platform voice.

The shell reports what it can speak, and the picker can only offer what that
report names: on a phone, `speech_available` returns one voice — the service's,
index 0 — so no client can offer a preset a phone cannot speak, and
`speech_speak` refuses a preset index there instead of clamping it to index 0 and
pretending the pick was honoured.

### The cloud voice

The cloud voice speaks the reply with the sealed model service instead of the
local model. It is the one read-aloud path that leaves the device, it is opt-in,
and the bundled voice stays underneath it.

- **What is sent.** One sentence per request, as
  `POST /v1/audio/speech` through the same proxy the chat request already uses,
  with the same agent token and the enclave header that pins the router's
  attested host. The body names the model (`voxtral-tts`), the sentence as
  `input`, the voice (`neutral_female`, one of Voxtral's preset voices rather
  than an OpenAI or Qwen3-TTS one), and `response_format: "wav"`. `input` is
  capped at 2000 characters by the service, so a sentence longer than that is
  cut at a word boundary before it is sent; the reader's per-message
  segmentation keeps most sentences well inside it. The service also offers
  `qwen3-tts` (1.7B, $0.01); this build asks for `voxtral-tts` (4B, $0.002),
  which speaks nine languages. No app build has auditioned its voice yet: see
  the limitations below.
- **The origin is the chat's, not the build's.** The proxy is the one the
  webview hands every chat command, resolved from `VITE_PROXY_URL` at build
  (the Android release example uses `https://app.cottage.abhigya.ai/`; the origin is
  configurable at build time). The availability
  probe carries that same value, so an APK that exports no `COTTAGE_PROXY_URL`
  still resolves the origin and offers the control; a blank value is no value.
  `COTTAGE_PROXY_URL` is only the fallback for a shell that names no proxy, and
  it never replaces a value the webview supplies.
- **What comes back.** One WAV file per sentence, in a single response: the
  service documents `response_format: "wav"` on this route, so the request names
  it and the body is a whole RIFF/WAVE file, not an audio stream. The body may
  still arrive in pieces after the response headers, so the client parses the
  header across chunk boundaries and decodes complete PCM frames as each piece
  arrives. The first frames are resampled to the playback device's rate through
  the same rule as the bundled voice and queued on the same audio output while
  the rest of the sentence is still arriving. No audio is written to
  disk: there is no file, no cache, and no retained clip after the sentence has
  played.
- **Why this is not new exposure.** The reply text already left the device to be
  inferred; it is the model's answer that is being read back. What is new is that
  the text is sent a second time, to be synthesised, and that audio comes back.
  The request carries no microphone audio and nothing the chat request did not
  already carry.
- **One sentence is prefetched ahead, while the current one plays.** Each
  sentence is its own request. Sentence N+1 may be requested once sentence N is
  queued on the output, even before N finishes playing. The first sentence keeps
  its streaming lead path; nothing further ahead is requested, the pool is at
  most two requests wide (one playing or queued, one in flight), and playback
  stays in strict sentence order. Stopping the reply cancels the request in
  flight and sends nothing more.
- **Every sentence of a reply is brought to one level over its active
  speech.** Cloud WAVs for different sentences arrive at different loudness,
  often with leading silence or a soft onset. A sentence is analysed in 10 ms
  frames; frames below the active floor (0.006 RMS) or more than 20 dB below
  the loudest frame in the window are treated as silence or a soft lead-in,
  not speech. The gain comes from the RMS of the active frames toward `0.12`,
  clamped to 0.05–20x, and every emitted frame's applied gain is capped at
  `0.88 / frame peak`, so output peaks stay at or below the 0.88 knee; the
  memoryless `tanh` soft limiter under the 0.97 ceiling remains a final guard.
  - Buffered sentences take one static gain from all active speech in the
    sentence. The producer already waits for the whole sentence, so this adds
    no first-word delay. Leading silence and soft onsets more than 20 dB below
    the body are excluded from the gain.
  - The streamed lead sentence keeps its streaming path and holds 200 ms of
    look-ahead audio (20 frames of 10 ms) before emitting the first frame. That
    200 ms is the added latency on the lead sentence's first word, not the
    whole sentence (1.4–2.8 s in the phone logs). Each emitted 10 ms frame
    takes its target gain from the 210 ms window starting at that frame; when a
    louder body enters the window, the gain ramps linearly over the following
    200 ms and reaches the body's own target before the body's first frame is
    emitted. The ramp is a 200 ms glide, not a per-sample compressor, so it
    does not pump between words; a steady body has a constant gain. This
    guarantees that leading silence and sustained soft onsets (tested at
    300 ms, 500 ms and 1 s) never set the gain for a later loud body: the body
    lands at the target and stays below the knee. The streamed and buffered
    paths agree on the body within 8% of the target (stated test tolerance; a
    test measurement on synthetic PCM and WAV-shaped input, not on real cloud
    TTS WAVs or device output). Audio already emitted before a later louder
    body entered the 200 ms window played at its own measured level, so the
    streamed path cannot retroactively match the buffered sentence on that
    opening; everything the look-ahead can see, including the body, matches.
    Real cloud per-sentence levels and phone loudness were not measured.
- **What the old stall actually was, and why the wait state now has a
  watchdog.** The old cloud worker waited for sentence N until sentence N-2
  had finished playing and sentence N-1 was queued; its two-second stall timer
  started as soon as sentence N-1 was queued. On a healthy device playing a
  long predecessor (more than 2 s), that timer fired and called the device
  stopped, which failed the reply on a phone with no fallback. Prefetching at
  most one sentence ahead (worker starts N once N-1 is queued and N-2 is
  audible) removes that false wait. Separately, network starvation is when the
  ring has played everything queued and the next sentence is still in flight;
  it is logged as a dry-ring network wait with segment, played frames, queued
  frames and waited ms, and the reply continues when the sentence arrives.
  While the producer waits for the next sentence it also polls the output
  device: queued audio that stops being consumed for the stall window is real
  device loss, it is logged with segment, played frames, queued frames and
  waited ms, and it goes through the one-reopen recovery path; an unrecoverable
  loss returns the device-loss reason. A dry healthy device waiting for the
  network never faults.
- **A failed sentence falls back to the local voice.** A network failure, a 4xx,
  a 5xx that survives one retry, a request that has not answered within ten
  seconds, or a body that is not a WAV is reported to the log and that sentence
  is synthesised by the bundle on desktop, or by the platform voice where the
  bundle cannot speak. A phone has no bundle, so its fallback is the platform
  voice alone, and a phone whose platform engine needs the network reports the
  sentence instead. The rest of the reply carries on. Nothing is shown to the
  reader unless the cloud voice and the local fallback both fail for the reply.
- **Stop cuts the request.** Stopping a reply cancels the request in flight and
  the playback inside the same segment, through the same generation and
  ownership rules every other reply uses.
- **The choice is fixed per reply.** The engine is resolved once, before the
  first sentence, and kept until the reply ends. A reply never switches voice
  halfway through; a reader who changes the setting hears it on the next reply.

When no sealed route can be resolved — no proxy, no accepted router, no readable
pin — the cloud choice is not offered as a failure: the reply is spoken by the
bundled voice on desktop and the log names the reason. The bundled voice remains
selectable at all times and is what a desktop install speaks until the reader
chooses otherwise. A phone has no bundled voice to fall back to: it reports the
reason and reads the reply with the platform engine, or not at all when that
engine needs the network.

### What ships on Android

The Android shell carries no recogniser weights and no speech weights. Both
composer dictation and Voice Mode use the OS on-device recogniser through
`tauri-plugin-dictation`; read-aloud uses the cloud voice or the platform
`TextToSpeech` engine. The only model files in the APK are the bundled OCR
models and their licences, used to read scanned PDFs offline.

| File | Bytes | What it is |
| ---- | ----- | ---------- |
| `ocr/det.onnx` | 4,745,517 | PP-OCRv4 page detector for scanned PDFs |
| `ocr/rec.onnx` | 7,830,888 | PP-OCRv4 English text recogniser for scanned PDFs |
| `ocr/en_dict.txt` | 1,416 | English recognition dictionary |
| `ocr/LICENSE.rapidocr` | 11,422 | RapidOCR licence text |
| `ocr/LICENSE.paddleocr` | 11,376 | PaddleOCR licence text |

- **Speech recognition is the OS's.** Android's `createOnDeviceSpeechRecognizer`
  with on-device mode required opens per turn through `stream_start` and
  `stream_stop`. A device without the language's on-device model refuses with
  `on-device-unavailable`; the app never constructs a network recognizer and
  never uploads audio for transcription.
- **No speech model ships in the APK.** A phone installs no Whisper weights and
  no voice model. The only bundled models are the OCR files above, fetched and
  verified at build time by `src-tauri/scripts/provide-ocr-model.sh`.
- **No service, no voice.** Read-aloud uses the cloud voice when reachable and
  chosen, or a platform `TextToSpeech` voice that reports it needs no network;
  with neither it reports that it needs the network and refuses.
- **A desktop still ships the voice and the recogniser.** The release bundle
  lists them in `tauri.conf.json`: Kokoro fp32 with its lexicon and the Whisper
  `base` q5_1 weights, plus both licences. That is unchanged, and
  [`src-tauri/scripts/provide-kokoro-model.sh`](../src-tauri/scripts/provide-kokoro-model.sh)
  is the script that fetches them for a desktop build.

### How long audio takes to start

Measured on one machine with
[`src-tauri/examples/kokoro-bench.rs`](../src-tauri/examples/kokoro-bench.rs):
Apple M4 (arm64), 10 cores, macOS 27, a Rust 1.99.1 release build, ONNX Runtime
1.23.2 loaded dynamically. Both rows are the same sentence through the same
harness on that one machine; each sentence is warmed once before it is measured,
and "first audio" is the moment the first PCM sample exists.

| Model       | Synthesis of one sentence | Real-time factor |
| ----------- | ------------------------- | ---------------- |
| int8 export | 1,191–1,267 ms            | 0.49–0.52        |
| fp32 export | 606–637 ms                | 0.25–0.26        |

The shipped build uses fp32 at revision `f7b96bb6`. It renders the same sentence
in roughly half the time and the product owner judged it cleaner by ear. The
cost is size: the model grows from 114 MB to 326 MB (325,560,556 bytes) and the
desktop app from about 354 MB installed to about 531 MB. The phone pays none of
it, because the APK ships no voice weights. These are measurements from
one machine, not a product guarantee; Windows and Linux have not been measured.

Kokoro is not a streaming model. A segment is synthesised whole, so "first
audio" for that segment is also the end of its synthesis; there is no earlier
frame to report. At 606–637 ms for a segment even the fp32 build misses the
400 ms first-frame budget the voice was briefed against, which the product owner
waived.

### One speech job per reply

A reply is opened once and fed as its sentences settle, instead of one
`speech_speak` per sentence. The per-sentence shape paid a cold first segment
(0.27–1.5 s) at every boundary, which is the pause a listener heard between
sentences; the pipeline inside one call already had no gap.

The app voice answers the stream commands — the bundled engine on desktop and
the sealed service's cloud voice on Android:

- `speech_open(speaker) -> stream`, `speech_push(stream, segments)` and
  `speech_close(stream)`. The stream id is the reply's generation: a push or
  close naming a retired generation writes nothing, so a late sentence cannot
  enter the next reply.
- Desktop and Android's app voice also register
  `speech_open_interruptible(speaker) -> stream` and
  `speech_close_interruptible(stream)`, the streaming form of
  `speech_speak_interruptible`. On desktop closing returns the same
  `BargeInOutcome` and the live capture hears `ReplyStarted`/`ReplyEnded`
  exactly as on the batch path. On Android the commands play and close the
  reply through cpal and report `BargeInOutcome` from the plugin's talk-over
  gate, which cuts the reply through `BargeBridge.interrupt()` when sustained
  speech starts. When the close reports a barge-in while the talk-over capture
  is still open, the loop closes that capture and hands back ordinary listening
  so the AEC gate is not left as the listening session; the OS recogniser's
  final words become the next turn when its turn completes.
  `speech_available` reports `interruptible` from the real render reference; a
  shell without one omits or retracts the interruptible methods.
- `speech_available` and `speech_stop` are unchanged. `speech_speak` remains for
  callers that do not stream: filler phrases, and the batch talk-over fallback.
  When `speech_open` arrives while a `speech_speak` filler is still audible, the
  filler keeps the playback ring while the reply synthesises. At the reply's
  first audio frame the ring's write epoch passes to the reply: any filler tail
  already queued stays ahead of the reply frames, which append behind it, so the
  callback plays the tail out and continues into the reply without discarding
  queued audio or inserting silence. The reply's `Speaking` state and playback
  clock begin only when the callback consumes the first reply frame, never from
  a filler-tail frame. `speech_stop` cuts the filler and any pending stream
  together.
- An output stream that loses its device mid-reply reopens the default output
  device once and resumes the queued audio on the same playback; a second loss,
  or a synthesis failure, closes the job's feed, releases the look-ahead
  workers, and is returned once by `speech_close`.

The first segment is synthesised on the full-core lead session; look-ahead
sessions serve the rest. Desktop keeps two look-ahead sessions, because each
session owns the fp32 weights (~326 MB).

Streaming is a capability of the app voice the shell registers — the desktop's
bundled engine and the sealed service on Android. A phone's platform
`TextToSpeech` transport, iOS and the web expose no `openReply`, so the
hands-free loop keeps its per-sentence `speak` path there; no transport emulates
a stream with a batch per push.

Measured on an Apple M4 (10 cores, 16 GB) with `kokoro-bench --stream`, three
runs per reply shape:

| reply | largest gap before → after | first word before → after | first token → last word |
| ----- | -------------------------- | ------------------------- | ----------------------- |
| short, 6 sentences | ~1.0 s → 0 ms (loaded runs up to 300 ms) | 275 → 250 ms | 20.1 → 16.8 s |
| mixed, 5 sentences | ~1.3 s → 0 ms | 683 → 573 ms | 28.7 → 24.1 s |

The machine was shared during some runs; the harness prints its own before and
after pair per run, so the comparison is like-for-like. "0 ms" is the typical
gap, not a guarantee, and the after-case worst is still one sentence's synthesis
rather than every boundary paying one.

### The local-voice gate

A reply is confidential. The platform engine therefore only speaks with a voice
the platform reports as `localService`. That flag is the platform's self-report;
the client can read it but cannot verify where the audio is synthesised. The gate
is applied to every utterance, not once at startup.

- A platform with no synthesiser (`speechSynthesis` absent, or no
  `SpeechSynthesisUtterance`) reports `unsupported`.
- Android's WebView provides neither. [`src/m1/nativeTts.ts`](../src/m1/nativeTts.ts)
  offers the app voice first — the sealed model service's `voxtral-tts` on an
  English page — and, for every other reply, the platform's `TextToSpeech`
  engine as one synthetic voice, but only after the engine reports a voice with
  `isNetworkConnectionRequired == false`. Without either, the voice list stays
  empty and the control reports `no-local-voice`; if the engine is missing or
  cannot initialise, the utterance fails and the control reports the failure
  instead of pretending to speak.
- A platform that offers voices but none the platform reports as local reports
  `no-local-voice`.
- A voice list that is still empty is `pending`: browsers fill it
  asynchronously, and an empty first read is normal, not a refusal.

In every one of those states the platform engine **refuses**: it does not fall
back to a voice the platform reports as remote, including a remote default
voice, because that is exactly how the reply text could leave the device. The
control's live region says why. The bundled engine is not consulted for the
platform gate: on desktop it speaks from a model in the bundle, and is only
handed a reply on an English page, in a script the bundled lexicon can read. A
phone has no such engine to consult.

### On the phones

Neither phone ships a bundled voice. Android speaks through the cloud voice the
sealed model service provides, and otherwise through the platform
`TextToSpeech` engine via the app's own `tts_*` commands; iOS has only
`AVSpeechSynthesizer`. The Android platform engine is
[`src-tauri/plugins/tauri-plugin-android-tts`](../src-tauri/plugins/tauri-plugin-android-tts)
plus [`src-tauri/src/android_tts.rs`](../src-tauri/src/android_tts.rs); iOS's is
[`src-tauri/plugins/tauri-plugin-ios-speech`](../src-tauri/plugins/tauri-plugin-ios-speech).
The `speech_*` commands a phone registers are the cloud voice's commands
(`speech_available`, `speech_prewarm`, `speech_speak`, `speech_stop`,
`speech_open`, `speech_push`, `speech_close`) plus Android's three interruptible
app-voice commands (`speech_speak_interruptible`, `speech_open_interruptible`,
`speech_close_interruptible`); the bundled Kokoro model and engine exist on
desktop only. One
renderer port, [`src/ports/speech.ts`](../src/ports/speech.ts), reaches whichever engine
the shell has, and
[`src/adapters/native/speech.ts`](../src/adapters/native/speech.ts) picks the
transport: the bundled engine plus the cloud voice on desktop, the iOS plugin on
iOS, the Android TTS plugin plus the cloud voice on Android, and `unsupported`
on the web, which calls no command at all.

**On-device only.** Android selects a voice only when the engine reports
`isNetworkConnectionRequired == false`; without one the engine cannot become
ready and `speech_available` answers `{ available: false, reason: "no-local-voice" }`.
An engine that cannot initialise at all is a different, retryable answer:
`engine-unavailable`, which is not a refusal by the voice gate. iOS chooses only
from `AVSpeechSynthesisVoice.speechVoices()`. That call is documented to list
installed voices, so a quality voice whose download has not finished should not
appear and cannot be picked silently at speak time; whether every OS version
honours that is a device-verification item, not a claim this build proves. When
the device lists no installed voice at all, the same `no-local-voice` refusal is
answered, and a voice that never produces a start within its bound is reported
as that same refusal rather than as silent success. Personal Voices are excluded
because they need an authorisation this plugin never requests. The plugin
accepts a stored voice name or identifier and ignores one the device no longer
offers, so reinstalling a voice brings the choice back without turning a stale
name into a failure; the port's `speak` carries no speaker for the phones, so
the shipped path ranks the installed voices instead. The device language
outranks a quality tier, so an enhanced English voice beats a premium French one
on an English device, and a reply is never moved into another language while a
matching voice is installed.

Once a probe has answered that this device has no usable voice, the adapter
refuses `speak` itself instead of falling back to a platform voice that needs the
network. That refusal is the durable one; an engine that failed to
start or a probe that could not answer is retryable and does not disable
`speak`. The reply with nothing to say is still a new reply: it cuts whatever
was playing.

**One call, one settle.** The hands-free loop awaits `speak()` (or the
interruptible command) so the turn ends when the voice does; the microphone it
holds across that await is the mode's own on a platform engine, and is the
shell's playback capture on desktop. Both phones therefore resolve `speech_speak`
only when the delegate reports the last utterance finished, or when
`speech_stop` cuts the reply. A stop settles the caller even when the engine was already idle, a second
`speak` settles the reply it replaced, an audio-session interruption ends the
reply instead of waiting, and a watchdog settles a reply whose synthesizer
callback never arrives. The adapter adds the same guarantee on the renderer
side, so no path can leave the loop waiting with the microphone closed. Tauri
invokes each plugin command through the Objective-C runtime on its own queue, so
every command is `async` and reaches the main actor before touching the
synthesizer, and the one continuation a reply holds is cleared before it is
resumed, so a stop landing while an utterance finishes cannot release it twice.

iOS leaves the audio session to `AVSpeechSynthesizer`; the plugin sets no
category and cannot leave a recording session open for the loop's next listen.

### Which voice

The gate says which voices may speak; it does not say which one should. Taking
the first local voice matching the page language picks whatever the platform
happens to list first, which on macOS is a legacy compact voice and, on some
devices, a novelty voice.

`chooseReadAloudVoice` ranks them instead:

- a downloaded voice the platform describes as premium, enhanced, neural or
  natural, in [`src/m1/voice.ts`](../src/m1/voice.ts), first;
- then a known natural-sounding stock voice, then the platform's declared
  default;
- novelty and legacy compact voices last, so they cannot win by arriving first;
- the page language outranks the default flag, so an English (India) default
  does not displace an English (United States) voice on an English page.

The ranking only chooses among voices the platform has already installed. A
device with no downloaded voice sounds like its stock compact voice; the
settings copy points at the system voice downloads rather than promising more.

This build has no picker for the platform voice, and the only engine choice is
the Voice row's cloud option beside the bundled presets. The platform voice is
chosen by the engine, not by the reader:
`chooseReadAloudVoice` ranks the voices the platform has already installed and
takes the first, so the list decides rather than arriving order. A name stored
in `readAloudVoice` still wins while the device offers it; a name the device no
longer offers is ignored and the ranking decides again. A stored name can never
promote a remote voice.

The platform voice applies whenever the platform engine reads replies. The
engine is chosen per reply from the page language, the reply's script, the
shell's own report and the reader's stored choice, and the only voice row in
Settings is the one described above. That row is present on every shell that can
speak: where the platform voice is the only engine — the browser, iOS, a phone
with no service reach — it names that voice and offers no select, because there
is no platform list to offer and nothing else to choose between. On a build whose
bundle refuses it names the voice that reads and still offers the cloud voice, and
a stored bundled choice is shown there with the reason it is not in use. A stored
preset on a shell that cannot speak it is named as a desktop voice that is not in
effect, never silently swapped for a voice the reader did not pick. The row is
absent only on a shell with no voice at all. The reasons are the shell's own
codes: the voice model is not in this build, the model failed its check, the
speech runtime is unavailable, or there is no audio output.

### What read-aloud does not change

Read-aloud makes one kind of request, and only when the reader has chosen the
cloud voice: the sentence being spoken, through the sealed route. The default
path contacts nothing. On desktop, a reply on an English page, in a script the
bundled lexicon can read, is spoken by the model in the signed bundle; every
other reply, and every reply on every other shell, is spoken only by a voice the
platform reports as on-device — the browser synthesiser, iOS's
`AVSpeechSynthesizer`, or Android's native `TextToSpeech` engine — and never by a
voice it reports as remote, not even a remote default. The cloud voice is never
routed to one of those; it is either chosen and used as itself, or on desktop the
sentence falls back to the bundle. A phone has no bundle: the sentence is spoken
by the cloud voice or by the platform engine, and a failure to reach either is
reported.

## Dictation

The native shells implement the contract in
[`docs/voice-input.md`](voice-input.md): one mic toggle in the composer, a
60-second cap, and a client-owned error contract. Desktop composer dictation and
voice mode read every turn locally with bundled Whisper `base` q5_1, verified at
load; audio stays in memory and is never uploaded. There is no transcription
choice in Settings. Desktop still joins the dictation stream to read-aloud in
voice mode above. iOS and Android both use the OS on-device recogniser through
the dictation plugin with on-device mode required, and refuse with
`on-device-unavailable` when the device does not have it rather than
constructing the network recogniser. The browser build offers no microphone.

## Voice mode on the phones

The hands-free loop runs on iOS and Android over the OS on-device recogniser.
iOS uses `SFSpeechRecognizer` with `requiresOnDeviceRecognition`; Android uses
`createOnDeviceSpeechRecognizer` with on-device mode required, through the same
dictation plugin. Both open one recogniser session per turn: the OS ends its
session at the final result, so the capture is reopened for the next turn and a
device without the language's on-device model refuses rather than falling back.
The reply is chosen once for the mode: the platform speech engine
(`AVSpeechSynthesizer` on iOS, `TextToSpeech` on Android) or, when available
and chosen, the cloud voice. Neither phone has a bundled voice to fall back to.
The entry control is drawn when the realm's `speech.voiceChat` cell is not
`absent` and the shell streams dictation; a phone whose dictation plugin would
not stream, or a realm with no cell, draws nothing, and the speech transport
ships with the same phone webview. The press then asks the speaker before it
opens the microphone: a device with no on-device voice ends the attempt with the
same sentence the desktop surface uses, and never listens to a reply it could not
speak.

Each phone turn is one OS recogniser session. The loop opens the recogniser when
the mode starts listening and closes it when the OS returns its final result or
the reader stops the turn. While an ordinary streaming listening session is open,
the plugin holds the Android recogniser tone mute until teardown, because the OS
recogniser can end itself on silence and play its stop tone before the final
callback arrives. Android's cloud voice adds one echo-cancelled
talk-over stream for that reply, and
only when Android 13+ and the plugin report the platform `AcousticEchoCanceler`
available and the capture verifies it created and enabled; otherwise talk-over
is refused and the mode stays one-way. The plugin passes speech through
`TalkOverGate`, which caps its initial floor and requires modulated block RMS
for 80 ms above `max(0.012, floor * 1.75)` to open: the four-block modulation
window has no range for steady room noise, so steady loud ambient never opens,
even after a quiet lead-in, tracks the speech peak while open and
learns louder steady background only below 75% of that peak (capped so speech
peaks still clear open and release), keeps a 450 ms hangover, and releases
below `max(0.006, floor * 1.3)`; it forwards live speech
plus a 300 ms AEC-cleaned raw pre-roll into the OS recogniser through
`EXTRA_AUDIO_SOURCE`, and cuts the reply through the shell on the first
sustained speech. The stream leaves `STREAM_MUSIC` alone so the reply's first
words are audible. The loop closes any talk-over capture still open when the
reply ends, including when the close reports a barge-in, cancels it and opens
an ordinary listening session so the AEC gate is not left as the listening
capture; the plugin stops it in `onStop`/`onDestroy`. The OS decides
where speech ends; there is no app-owned VAD, foreground capture service, or
audio upload on this path. A device without an on-device model for the language
refuses the session with `on-device-unavailable` and never falls back to a
network recogniser.

Neither phone's platform speech engine has a device render reference, so
talk-over is not cancelled there and the stop control is the interruption that
always works. Android's cloud voice, when chosen and reachable, plays through
cpal with a real render reference: while that reply speaks and Android 13+ with
a verified platform `AcousticEchoCanceler` allows it, the loop opens an
echo-cancelled talk-over stream without leaving `speaking`. The gate learns the
room floor and releases relative to it; the AEC and gate supply live speech plus
a 300 ms AEC-cleaned raw pre-roll to the OS recogniser, the first sustained
speech cuts the reply through the shell, and the recogniser's final words become
the next turn; a wordless final while the reply still plays reopens the stream
after the usual 250 ms pace. Older APIs, a missing/disabled AEC, or a refused
open keep the one-way path with no capture. The false-cut rate on hardware is
unmeasured.
The whole mode is one orb above the composer, and the composer stays on screen
and usable beneath it. The orb is the mode's only control: while a reply
is spoken it stops the speech and returns to the open microphone in the same
press; at any other time it ends the mode and closes the microphone. Escape does
what the orb does.

Every exit the desktop mode has, the phone has: a conversation switch, leaving
the chat and signing out end the mode, stop the speech and cancel a waiting
filler; on iOS backgrounding ends the mode, while on Android a hidden page keeps
the mode on, pauses the capture and reopens it on return — so setting an alarm,
opening the dialer or another device action does not quit hands-free mode — and
a manual mute stays muted. A spoken turn the chat refuses is reported
once and ends the mode, with the microphone closed and the composer's draft left
as the reader typed it; the loop itself returns to listening after a failed
send on the turn it already holds, and the shipped surface is the one that ends
instead. An empty transcript sends nothing and returns to listening. After 30
seconds of continuous listening silence in one stretch, the chat supplies one
short model-generated check-in line: the loop closes the capture before speaking
it, waits 350 ms for the Android tone mute to restore, shows it in the voice
transcript only (never stored in the chat), and reopens listening afterwards.
Speaking, muting, or ending the mode aborts it.

What the phone loop does not do: it offers no faked talk-over — the platform
fallback and iOS speak one-way, and only the render-referenced Android cloud
voice on a verified Android 13+ AEC path opens an echo-cancelled talk-over
stream; failure to verify refuses the capture rather than using a raw
microphone — and it does not pretend to hear a reply nothing played. The
reply's first batch chooses the
engine — the cloud voice when it is available and chosen, the platform engine
otherwise — and the mode keeps that engine. A canned filler never chooses: it is
spoken on its own path, so a phrase said while the reply is awaited cannot put
the reply on the wrong engine. A filler already playing is not cut when reply
text arrives: it stays audible while the cloud reply is synthesised. On the
bundled path the reply's first audio frame takes over the ring write epoch while
any queued filler tail plays out, and the reply frames follow it consecutively;
only the reply's own first frame reports the reply's start. A shell with a
separate filler stop silences the phrase when the reply's first-frame report
arrives; a shell that cannot stop a filler independently stops it as the reply
takes the shared transport, so the two never overlap. A filler's playback state
is never mistaken for the reply's start, and a pending filler is still cancelled
by the first token, a real transcript word, an error, or an exit. There is no
bundled voice to warm on Android, so `speech_prewarm` answers at once and warms
nothing. The loop's phone lifecycle is proven by unit tests over fake
recogniser and speech ports in
[`src/m1/voice/phoneLoop.test.tsx`](../src/m1/voice/phoneLoop.test.tsx) and
[`src/m1/dictation.test.ts`](../src/m1/dictation.test.ts); real OS recogniser and
platform speech behaviour remain unverified on a device.

A phone reply this build can prove was never heard is reported, not passed off
as heard. The streaming engine's playback monitor announces a segment only once
the device has taken its first frame; the Android loop, and only it, reads that
evidence (`reportSilentReply`). A streaming reply that closes with no announced
segment ends the mode with *"Cottage wrote the reply but couldn't play it aloud.
Check the media volume, then start voice mode again."* Desktop streams expose the
same `heard()` evidence but keep their own outcome, and a reply spoken one batch
per call (the platform engine, or a bundle that could not stream the reply) has
no playback evidence to read at all: it still settles on the close. The guard is
therefore exactly as wide as the evidence — a streaming reply on the phone's
bundle — and no wider. A close that reports the output device was lost
(`no-output-device: ...`) is not a silent stream: it ends the mode with a
different sentence that names the changed or disconnected audio output and
does not mention the media volume. None of this is verified on a device.

## What the browser still needs

The browser build has no microphone control, and this repository is the reason:
it has no route it can trust to carry audio. The core-proxy contract carries
only sealed `POST /v1/chat/completions` and `POST /v1/models` routes (see
[`docs/m1.md`](m1.md#core-proxy-contract)); the client may not add an endpoint,
and expanding its sealed protocol is forbidden by this repository's rules.

Two honest routes exist, and neither is in this build.

### 1. An on-device recogniser or a reviewed sealed audio route

Browser dictation has no OS on-device recogniser API that meets the locality
rule, and this build adds no network transcription endpoint. A future route would
need the core-proxy attestation and scoped entitlement-token gate, the sealed
HPKE/AES-GCM body, a sealed response the client can open, no request-body
logging at the core proxy, and explicit limits the client can enforce before it
records: accepted containers, maximum bytes, maximum duration, and offered
models. A wasm model the page downloads and runs is the
other honest route.

### 2. An error-code contract

The route has to say _why_ it failed in a form the client can map to copy. The
cases that need a code, not a guessed message:

| Condition                             | Needed from the route                        |
| ------------------------------------- | -------------------------------------------- |
| microphone API absent                 | client-detected; no route call               |
| microphone permission denied          | client-detected; no route call               |
| no input device                       | client-detected; no route call               |
| recording too long or too large       | client-enforced; route rejects if bypassed   |
| unsupported audio container           | route rejects with a stable code             |
| not signed in / not entitled          | `401` / `402`, as the chat route already has |
| route unavailable                     | `404` / `405` / `503` with a stable code     |
| recognition failed                    | route error code                             |
| no speech detected (empty transcript) | route result, not a transport failure        |
| rate limited                          | `429` with retry guidance                    |

Without that contract the browser can only show one generic failure, which is
why its dictation UI is not shipped. The codes are part of the future route
contract, not shipped in this build. The
native shells do not need them: their contract is client-owned and recorded in
[`docs/voice-input.md`](voice-input.md).

### 3. A browser capture path

`navigator.mediaDevices.getUserMedia({ audio: true })` plus `MediaRecorder`,
with a microphone permission prompt. The page declares no microphone purpose
today, and a user gesture is needed before capture starts in some browsers.

Capture is not what blocks the browser: the missing route and error contract
are. A bundled wasm model is the third route, recorded under _What is not built_
in [`docs/voice-input.md`](voice-input.md); it trades the sealed route for a
download the page would have to carry.

## Backgrounding and hidden windows

The iOS project declares no `UIBackgroundModes` (`audio`) and opens no audio
session. Read-aloud is a foreground reading aid: when the app is backgrounded or
the screen locks, iOS suspends the webview and speech stops. That matches what
the control offers — reading a reply aloud while you are looking at it, not
background playback — and the user presses Read aloud again to resume.

Read-aloud also stops when the page reports itself hidden and on `pagehide`, so
the speech queue cannot keep reading the next segment after the app leaves the
screen. The stop follows the page's own visibility report, not a window event:
whether hiding a macOS window (Cmd+W) makes the webview report itself hidden is
not verified in a Cottage build.

Voice mode follows the same visibility signal with one Android exception: iOS
and desktop end the mode when the page hides, while Android pauses only the
capture and keeps the mode on, reopening the capture when the page is visible
again. A manual mute stays muted across that return.

## State matrix

### Where a synthesiser exists

Desktop is the only realm with the bundled engine. Read-aloud tries it first and
uses the platform synthesiser as the fallback, so the table below describes the
platform column; the bundled path adds no platform requirement of its own. The
cloud voice is offered on desktop and Android: it plays through the same device
output the platform engine uses, so it adds no platform requirement either, and
the table's platform column still describes what a build without the cloud route
does.

Only the Chromium browser and the Android emulator (`com.google.android.tts`,
API 36) rows have been verified so far (5 December 2026). The remaining rows
record what the platform reports and are marked unverified; no Tauri shell build
was run for them.

| Shell                                  | `speechSynthesis`                                                                                     | A voice reported as local                                                                                          | What M1 does                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chromium browser (macOS, verified)     | present; the first `getVoices()` was empty and filled on `voiceschanged`                              | yes — 180 Apple voices reported `localService: true`                                                               | `pending`, then `available`; reads locally                                                                                                               |
| Safari / WebKit browser                | present (not re-verified here)                                                                        | Apple system voices report local                                                                                   | reads locally when the report is local                                                                                                                   |
| Firefox browser                        | present (not re-verified here)                                                                        | OS voices report local                                                                                             | reads locally when the report is local                                                                                                                   |
| macOS Tauri (WKWebView)                | not verified in a Cottage build                                                                       | not verified                                                                                                       | bundled voice first on an English page; otherwise speaks only if a local voice is reported                                                               |
| iOS Tauri (WKWebView)                  | not verified in a Cottage build                                                                       | not verified                                                                                                       | platform voice only: `AVSpeechSynthesizer` through `tauri-plugin-ios-speech`                                                                             |
| Windows Tauri (WebView2)               | not verified in a Cottage build                                                                       | not verified                                                                                                       | bundled voice first on an English page; otherwise speaks only if a local voice is reported                                                               |
| Linux Tauri (WebKitGTK)                | present only with a speech-dispatcher backend; not verified                                           | not verified                                                                                                       | same as macOS                                                                                                                                            |
| Android Tauri (Android System WebView) | absent in the WebView; the native `TextToSpeech` engine is exposed through `tauri-plugin-android-tts`, and the app's `speech_*` commands speak through the sealed model service | only a voice that reports it does not need the network; the APK ships no voice | the app voice is `available` on an English page when the sealed service can be reached; otherwise a local `TextToSpeech` voice is used, and `no-local-voice` is reported when there is neither |

No row falls back to a non-local voice. A shell that fails to verify is a shell
that reads nothing aloud and says why, which is the intended failure direction.

### What the engine does in each availability state

| `availability`   | Cause                                                                                                                    | Pressing Read aloud                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `available`      | the page is English and the reply is one the bundled voice (desktop) or the app voice (Android) can read, or at least one platform voice is reported as local | speaks the message on that engine                                              |
| `pending`        | no bundled or app voice, and the platform's voice list is still empty and the platform has not said otherwise             | refuses with the generic failure; a later `voiceschanged` updates the control  |
| `no-local-voice` | no bundled or app voice for this page or reply, and voices exist but none is reported as local                           | refuses and names the reason: no voice that runs without sending the text away |
| `unsupported`    | no bundled or app voice, and no synthesiser or no utterance constructor                                                  | refuses and names the reason: the platform has no speech built in              |

### Microphone capture

| Shell         | Capture path                             | Dictation today                                       |
| ------------- | ---------------------------------------- | ----------------------------------------------------- |
| Browser       | `getUserMedia`, with a permission prompt | blocked — no on-device route or error contract        |
| macOS Tauri   | native, through `cpal` in the Rust shell | ships; bundled Whisper only, never uploads; verified by build and unit tests, not on a mic |
| iOS Tauri     | the OS recogniser owns capture           | ships in source; unverified on a device               |
| Windows Tauri | native, through `cpal` in the Rust shell | ships in source; unverified on hardware               |
| Linux Tauri   | native, through `cpal` in the Rust shell | ships in source; unverified on hardware               |
| Android Tauri | the OS recogniser owns capture           | composer and voice mode use the on-device OS recogniser; unverified on a device |

The native rows do not use `getUserMedia` and declare their own permissions.
Only the browser row is still blocked, and only for the reason above.

## What is not verified

- No build of this app has opened a microphone on any shell in this change.
  The native microphone rows above record what the code does, not a measurement.
- The browser is blocked by the missing on-device route and error contract, not
  by capture. A browser recording would produce a file nothing can transcribe.
- The latency figures above come from one macOS machine. Windows, Linux and iOS
  and Android have no voice-mode latency measurement.
- No iOS or Android build was run for the speech plugins. Unverified on a
  device: `AVSpeechSynthesizer`'s start/end delegate and its watchdog, whether
  `speechVoices()` can list a voice whose quality download has not finished,
  the iOS voice ranking on a real locale list, audio-session interruptions, the
  Android on-device recogniser's per-turn lifecycle, Android cloud-voice
  talk-over's hardware-AEC false-cut rate over the phone speaker, and one-way
  `TextToSpeech` interruption behaviour.
- `cargo check --target aarch64-linux-android` passes. The Android APK carries no
  recogniser or voice model; the platform OS recogniser owns capture and
  recognition, and the app sends no audio for transcription.
- The phone build's loop lifecycle is proven by unit tests over fake ports.
  Both phone shells use the OS on-device recogniser per turn and one-way
  platform speech unless the cloud voice is chosen; Android's cloud voice also
  opens an echo-cancelled talk-over stream during the reply only when Android
  13+ and the plugin report a platform AEC that the capture verifies enabled,
  cancels it when the reply ends or on a barge-in close, and stops it in
  lifecycle callbacks; otherwise the
  mode stays one-way.
- The cloud voice has been measured on a physical Android build through the
  sealed service, and its unit tests cover the request body, one request per
  sentence, prefetch ordering, each fallback kind, stop cancelling the request in
  flight and mid-stream, incremental WAV decoding across chunk boundaries, whole
  body decoding, the choice latching per reply, and the decode that never opens a
  file. The body asks for `response_format: "wav"`, which the Voxtral endpoint
  documents. The voice has not been auditioned, so this file describes what the
  request asks for, not how the voice sounds. The decoder checks the RIFF/WAVE
  magic before decoding, so an answer that is not a
  WAV — a bad header, an HTML error page — falls back to the local voice for that
  sentence with one log line, rather than playing noise.
- The desktop interruptible path is read, not executed: `cargo check` compiles
  it, but no desktop build ran `speech_speak_interruptible` against a real
  microphone and speaker, so the AEC gate's timing on desktop hardware is
  unmeasured.

The browser's missing on-device recogniser and error contract are described
under _What the browser still needs_ above: nothing in this build can
substitute for them.
