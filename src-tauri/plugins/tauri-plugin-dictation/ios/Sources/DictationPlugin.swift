import AVFoundation
import Foundation
import Speech
import Tauri

struct DictationStatusPayload: Encodable {
    let available: Bool
    let code: String?
}

struct DictationTranscriptPayload: Encodable {
    let text: String
    let capped: Bool
}

struct DictationStreamPayload: Encodable {
    let committed: String
    let tentative: String
    let phase: String
}

struct DictationLevelPayload: Encodable {
    let level: Float
}

/// On-device dictation through the OS recogniser.
///
/// Every session sets `requiresOnDeviceRecognition`, and the control is only
/// offered when `supportsOnDeviceRecognition` is true, so no audio is sent to a
/// server. The plugin never writes a recording to disk and keeps the transcript
/// only until `stop` returns it.
///
/// See `docs/voice-input.md` for the contract this implements.
@MainActor
final class DictationPlugin: Plugin {
    private static let maxSeconds: TimeInterval = 60
    /// How long `stop` waits for the recogniser's final result before using the
    /// best partial it has. The words are already on screen, so waiting longer
    /// only delays the composer.
    private static let finalWaitSeconds: TimeInterval = 2.5
    /// How often a partial may be emitted while the user speaks.
    private static let emitInterval: TimeInterval = 0.15
    /// The event both the desktop shell and this plugin emit words on.
    private static let event = "dictation://transcript"
    /// The event the composer's wave reads. The level is a number, never audio.
    private static let levelEvent = "dictation://level"

    private enum Finish {
        case final, capped, cancelled
    }

    private final class Session {
        let engine: AVAudioEngine
        let request: SFSpeechAudioBufferRecognitionRequest
        var task: SFSpeechRecognitionTask?
        var cap: DispatchWorkItem?
        var text = ""
        var settled = false
        var waiter: CheckedContinuation<DictationTranscriptPayload, Never>?

        init(engine: AVAudioEngine, request: SFSpeechAudioBufferRecognitionRequest) {
            self.engine = engine
            self.request = request
        }
    }

    /// One streaming session. The OS recogniser owns capture and decides when
    /// speech ended; this class only carries its revisions to the event.
    private final class Stream {
        let engine: AVAudioEngine
        let request: SFSpeechAudioBufferRecognitionRequest
        var task: SFSpeechRecognitionTask?
        var cap: DispatchWorkItem?
        var finalWait: DispatchWorkItem?
        var pending: DispatchWorkItem?
        var pendingText: String?
        var text = ""
        var lastEmit = Date.distantPast
        let levelRelay = DictationLevelRelay()
        var tapInstalled = false
        var settled = false
        var waiter: CheckedContinuation<StreamSettlement, Never>?

        init(engine: AVAudioEngine, request: SFSpeechAudioBufferRecognitionRequest) {
            self.engine = engine
            self.request = request
        }
    }

    /// Carries only the newest measured level to the main actor. At most one
    /// delivery task is pending at a time, so a busy main actor drops stale
    /// samples instead of queueing one task per audio buffer.
    private final class DictationLevelRelay: @unchecked Sendable {
        private let lock = NSLock()
        private let interval: TimeInterval = 1.0 / 60.0
        private var latest: Float?
        private var scheduled = false
        private var lastSent = Date.distantPast

        /// Stores the newest level and returns whether a delivery task is needed.
        func offer(_ level: Float) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            latest = level
            guard !scheduled else { return false }
            scheduled = true
            return true
        }

        /// How long the next delivery waits to keep the rate under sixty a second.
        func delayUntilNext() -> TimeInterval {
            lock.lock()
            defer { lock.unlock() }
            return max(0, lastSent.addingTimeInterval(interval).timeIntervalSinceNow)
        }

        /// Takes the newest level and opens the slot for the next task.
        func take() -> Float? {
            lock.lock()
            defer { lock.unlock() }
            let value = latest
            latest = nil
            scheduled = false
            if value != nil {
                lastSent = Date()
            }
            return value
        }
    }

    /// How a pending `streamStop` is answered.
    private enum StreamSettlement {
        case text(String)
        /// The contract code the stop rejects with.
        case failed(String)
    }

    private var session: Session?
    private var stream: Stream?
    /// Set between an entry check and the session it opens. Both start paths
    /// await permissions, and a guard alone lets a second invoke through that
    /// window, leaving one microphone open with no owner.
    private var starting = false
    /// Bumped by every cancel. A start that suspended for permissions compares
    /// its value before opening the microphone, so a cancel that arrived in that
    /// window leaves no ownerless session behind.
    private var streamGeneration = 0
    /// The last finished transcript, kept until the caller collects it. A
    /// capped dictation finishes before the user presses stop, so `stop` may
    /// legitimately arrive after the session is gone.
    private var lastResult: DictationTranscriptPayload?
    /// The settled text of a stream that ended on its own, for the stop that
    /// follows its `final` event.
    private var lastStreamResult: String?
    /// The contract code of a stream that failed on its own.
    private var lastStreamError: String?

    @objc func status(_ invoke: Invoke) {
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current) else {
            invoke.resolve(DictationStatusPayload(available: false, code: "unsupported"))
            return
        }
        guard recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            invoke.resolve(DictationStatusPayload(available: false, code: "on-device-unavailable"))
            return
        }
        invoke.resolve(DictationStatusPayload(available: true, code: nil))
    }

    @objc func start(_ invoke: Invoke) async throws {
        guard session == nil, stream == nil, !starting else {
            invoke.reject("A dictation is already running.", code: "decode-failed")
            return
        }
        starting = true
        defer { starting = false }

        guard await Self.requestSpeechAuthorization() == .authorized else {
            invoke.reject("Speech recognition is not allowed for Cottage.", code: "permission-denied")
            return
        }
        guard await Self.requestMicrophone() else {
            invoke.reject("Microphone access is not allowed for Cottage.", code: "permission-denied")
            return
        }
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current) else {
            invoke.reject("This device has no on-device dictation.", code: "unsupported")
            return
        }
        // `requiresOnDeviceRecognition` is a request, not a guarantee; refuse
        // rather than let the OS fall back to a server recogniser.
        guard recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            invoke.reject("This device can't dictate offline.", code: "on-device-unavailable")
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            invoke.reject("No microphone was found.", code: "no-input-device")
            return
        }

        let session = Session(engine: engine, request: request)
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try audio.setActive(true, options: [])
            input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
                request.append(buffer)
            }
            engine.prepare()
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            try? AVAudioSession.sharedInstance().setActive(false)
            invoke.reject("The microphone could not start.", code: "no-input-device")
            return
        }

        self.session = session
        session.task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor in
                self?.consume(result: result, error: error)
            }
        }

        let cap = DispatchWorkItem { [weak self] in
            Task { @MainActor in self?.finish(.capped) }
        }
        session.cap = cap
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.maxSeconds, execute: cap)
        invoke.resolve()
    }

    @objc func stop(_ invoke: Invoke) async throws {
        guard let session else {
            // A capped session finishes on its own; hand back what it kept.
            if let last = lastResult {
                lastResult = nil
                invoke.resolve(last)
            } else {
                invoke.resolve(DictationTranscriptPayload(text: "", capped: false))
            }
            return
        }

        // Stop capturing first so no audio is lost, then give the recogniser a
        // short window to deliver its final result.
        session.request.endAudio()
        session.engine.stop()
        session.engine.inputNode.removeTap(onBus: 0)

        let payload = await withCheckedContinuation {
            (continuation: CheckedContinuation<DictationTranscriptPayload, Never>) in
            if session.settled {
                continuation.resume(returning: Self.payload(for: session, finish: .final))
                return
            }
            session.waiter = continuation
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.finalWaitSeconds) { [weak self] in
                Task { @MainActor in self?.finish(.final) }
            }
        }
        lastResult = nil
        invoke.resolve(payload)
    }

    @objc func cancel(_ invoke: Invoke) async throws {
        lastResult = nil
        finish(.cancelled)
        invoke.resolve()
    }

    // MARK: - Streaming

    /// Opens a streaming session.
    ///
    /// The recogniser is the on-device one, required rather than requested, and
    /// partial results are on so the composer hears words before the speaker
    /// stops. Nothing here runs a silence countdown: the OS recognises end of
    /// speech and delivers its final result, and that is what ends the turn.
    @objc func streamStart(_ invoke: Invoke) async throws {
        guard session == nil, stream == nil, !starting else {
            invoke.reject("A dictation is already running.", code: "decode-failed")
            return
        }
        starting = true
        defer { starting = false }
        streamGeneration += 1
        let run = streamGeneration

        guard await Self.requestSpeechAuthorization() == .authorized else {
            invoke.reject("Speech recognition is not allowed for Cottage.", code: "permission-denied")
            return
        }
        guard await Self.requestMicrophone() else {
            invoke.reject("Microphone access is not allowed for Cottage.", code: "permission-denied")
            return
        }
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current) else {
            invoke.reject("This device has no on-device dictation.", code: "unsupported")
            return
        }
        // `requiresOnDeviceRecognition` is a request, not a guarantee; refuse
        // rather than let the OS fall back to a server recogniser.
        guard recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            invoke.reject("This device can't dictate offline.", code: "on-device-unavailable")
            return
        }
        // A cancel that arrived while the permission prompts were up has already
        // answered the client; opening the microphone now would leave it ownerless.
        guard run == streamGeneration else {
            invoke.resolve()
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        // Spoken dictation should arrive with its full stops.
        if #available(iOS 16.0, *) {
            request.addsPunctuation = true
        }
        request.taskHint = .dictation

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            invoke.reject("No microphone was found.", code: "no-input-device")
            return
        }

        let stream = Stream(engine: engine, request: request)
        do {
            let audio = AVAudioSession.sharedInstance()
            // `.duckOthers` is a playback option; a record-only session that
            // asks for it can be refused before the microphone opens.
            try audio.setCategory(.record, mode: .measurement, options: [])
            try audio.setActive(true, options: [])
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak stream] buffer, _ in
                request.append(buffer)
                guard let self, let stream, let level = Self.level(from: buffer) else { return }
                guard stream.levelRelay.offer(level) else { return }
                Task { @MainActor in
                    let delay = stream.levelRelay.delayUntilNext()
                    if delay > 0 {
                        try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                    }
                    guard let newest = stream.levelRelay.take() else { return }
                    self.emitLevel(newest, for: stream)
                }
            }
            stream.tapInstalled = true
            engine.prepare()
            try engine.start()
        } catch {
            stopCapture(stream)
            invoke.reject("The microphone could not start.", code: "no-input-device")
            return
        }

        self.stream = stream
        lastStreamResult = nil
        lastStreamError = nil
        try? trigger(
            Self.event,
            data: DictationStreamPayload(committed: "", tentative: "", phase: "listening")
        )
        stream.task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor in
                self?.consumeStream(result: result, error: error)
            }
        }

        let cap = DispatchWorkItem { [weak self] in
            Task { @MainActor in self?.finishStream() }
        }
        stream.cap = cap
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.maxSeconds, execute: cap)
        invoke.resolve()
    }

    /// Ends the session and resolves to the settled text.
    ///
    /// A session that ended on its own — the cap, the OS final result — keeps
    /// its text here, because the client stops after its `final` event.
    @objc func streamStop(_ invoke: Invoke) async throws {
        guard let stream else {
            settleStoppedStream(invoke)
            return
        }
        guard stream.waiter == nil else {
            // A second stop would overwrite the first waiter and leave its JS
            // promise unsettled.
            invoke.reject("A dictation is already stopping.", code: "decode-failed")
            return
        }

        // Stop capturing first so no more audio arrives, then give the
        // recogniser a short window to settle its last words.
        stopCapture(stream)

        let settlement = await withCheckedContinuation {
            (continuation: CheckedContinuation<StreamSettlement, Never>) in
            if stream.settled {
                continuation.resume(returning: settledStream())
                return
            }
            stream.waiter = continuation
            let wait = DispatchWorkItem { [weak self] in
                Task { @MainActor in self?.finishStream() }
            }
            stream.finalWait = wait
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.finalWaitSeconds, execute: wait)
        }
        lastStreamResult = nil
        lastStreamError = nil
        switch settlement {
        case .text(let text):
            invoke.resolve(text)
        case .failed(let code):
            invoke.reject(Self.message(for: code), code: code)
        }
    }

    /// Drops the session without keeping anything it heard.
    @objc func streamCancel(_ invoke: Invoke) async throws {
        // Retires a start that is still waiting on permissions or on the UI hop.
        streamGeneration += 1
        lastStreamResult = nil
        lastStreamError = nil
        closeStream()
        invoke.resolve()
    }

    private func consumeStream(result: SFSpeechRecognitionResult?, error: Error?) {
        guard let stream, !stream.settled else { return }
        if let result {
            let text = result.bestTranscription.formattedString
            if !text.isEmpty { stream.text = text }
            if result.isFinal {
                finishStream()
                return
            }
            emitPartial(text)
            return
        }
        if error != nil {
            let text = stream.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                // The OS can report an error after the words arrived; the words
                // are the turn.
                finishStream()
            } else if let code = Self.streamFailureCode() {
                failStream(code)
            } else {
                // A recogniser that stopped without words ended the turn. The
                // client reads the empty final as no speech.
                finishStream()
            }
        }
    }

    /// Emits a partial revision, at most once per interval, keeping the last.
    private func emitPartial(_ raw: String) {
        guard let stream, !stream.settled else { return }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let wait = Self.emitInterval - Date().timeIntervalSince(stream.lastEmit)
        guard wait > 0 else {
            stream.pending?.cancel()
            stream.pending = nil
            stream.pendingText = nil
            sendPartial(text, for: stream)
            return
        }
        // Replacing the pending text is the point: the newest revision is the
        // only one worth painting, and the timer already covers the wait.
        stream.pendingText = text
        guard stream.pending == nil else { return }
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in self?.flushPartial() }
        }
        stream.pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: work)
    }

    private func flushPartial() {
        guard let stream, !stream.settled else { return }
        stream.pending = nil
        guard let text = stream.pendingText else { return }
        stream.pendingText = nil
        sendPartial(text, for: stream)
    }

    private func sendPartial(_ text: String, for stream: Stream) {
        guard !stream.settled else { return }
        stream.lastEmit = Date()
        let (committed, tentative) = Self.splitTail(text)
        try? trigger(
            Self.event,
            data: DictationStreamPayload(
                committed: committed,
                tentative: tentative,
                phase: "transcribing"
            )
        )
    }

    private func finishStream() {
        guard let stream, !stream.settled else { return }
        stream.settled = true
        tearDown(stream)

        let text = stream.text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.stream = nil
        lastStreamResult = text
        lastStreamError = nil
        stream.waiter?.resume(returning: .text(text))
        stream.waiter = nil
        // The terminal phase carries the settled text and an empty tentative;
        // a session that heard nothing carries empty strings, which the client
        // reads as no speech.
        try? trigger(
            Self.event,
            data: DictationStreamPayload(committed: text, tentative: "", phase: "final")
        )
    }

    /// Ends a session on a failure the contract can name.
    ///
    /// The terminal phase still fires so the client settles the session, and
    /// the stop that follows reports why it ended instead of inserting nothing.
    private func failStream(_ code: String) {
        guard let stream, !stream.settled else { return }
        stream.settled = true
        tearDown(stream)

        self.stream = nil
        lastStreamResult = nil
        lastStreamError = code
        stream.waiter?.resume(returning: .failed(code))
        stream.waiter = nil
        try? trigger(
            Self.event,
            data: DictationStreamPayload(committed: "", tentative: "", phase: "final")
        )
    }

    private func closeStream() {
        guard let stream else { return }
        stream.settled = true
        tearDown(stream)
        self.stream = nil
        stream.waiter?.resume(returning: .text(""))
        stream.waiter = nil
    }

    /// The measured level of one buffer, on the same 0.2 full-scale reference
    /// the desktop shell uses. This reads the samples the recogniser already
    /// receives; nothing is stored or sent.
    nonisolated private static func level(from buffer: AVAudioPCMBuffer) -> Float? {
        guard let data = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return nil }
        var sum: Float = 0
        for index in 0..<Int(buffer.frameLength) {
            let sample = data[index]
            sum += sample * sample
        }
        let rms = sqrt(sum / Float(buffer.frameLength))
        return min(1, max(0, rms / 0.2))
    }

    /// Publishes one coalesced level, paced by the relay. A level that arrives
    /// after the session settled is dropped with the tap that produced it.
    private func emitLevel(_ level: Float, for stream: Stream) {
        guard self.stream === stream, !stream.settled else { return }
        try? trigger(Self.levelEvent, data: DictationLevelPayload(level: level))
    }

    /// Stops capture once. The tap flag matters: removing a tap that was never
    /// installed raises an Objective-C exception the caller cannot catch.
    private func stopCapture(_ stream: Stream) {
        stream.request.endAudio()
        if stream.engine.isRunning {
            stream.engine.stop()
        }
        if stream.tapInstalled {
            stream.engine.inputNode.removeTap(onBus: 0)
            stream.tapInstalled = false
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func tearDown(_ stream: Stream) {
        stream.cap?.cancel()
        stream.finalWait?.cancel()
        stream.pending?.cancel()
        stream.cap = nil
        stream.finalWait = nil
        stream.pending = nil
        stream.pendingText = nil
        stream.task?.cancel()
        stream.task = nil
        stopCapture(stream)
    }

    /// Answers a stop that arrived after the session had already ended.
    private func settleStoppedStream(_ invoke: Invoke) {
        if let code = lastStreamError {
            lastStreamError = nil
            lastStreamResult = nil
            invoke.reject(Self.message(for: code), code: code)
            return
        }
        let text = lastStreamResult ?? ""
        lastStreamResult = nil
        invoke.resolve(text)
    }

    private func settledStream() -> StreamSettlement {
        if let code = lastStreamError {
            return .failed(code)
        }
        return .text(lastStreamResult ?? "")
    }

    /// What the contract can say about a recogniser that stopped mid-session.
    ///
    /// The recogniser's private error codes are not a contract, so only the two
    /// causes this build can prove are mapped; anything else ends the session
    /// with the words it had.
    private static func streamFailureCode() -> String? {
        if SFSpeechRecognizer.authorizationStatus() != .authorized {
            return "permission-denied"
        }
        if let recognizer = SFSpeechRecognizer(locale: Locale.current), !recognizer.isAvailable {
            return "on-device-unavailable"
        }
        return nil
    }

    private static func message(for code: String) -> String {
        switch code {
        case "permission-denied":
            return "Microphone access is not allowed for Cottage."
        case "on-device-unavailable":
            return "This device can't dictate offline."
        default:
            return "Cottage couldn't turn that into text."
        }
    }

    /// Splits a revision into the words before the last one and the last one.
    ///
    /// The OS recogniser revises the whole utterance instead of reporting which
    /// words it has settled, so the last word is the only one it may still
    /// change. That is the same shape the desktop session sends: stable text,
    /// then the part that can move.
    private static func splitTail(_ text: String) -> (String, String) {
        let words = text.split(whereSeparator: { $0.isWhitespace })
        guard let last = words.last else { return ("", "") }
        return (words.dropLast().joined(separator: " "), String(last))
    }

    private func consume(result: SFSpeechRecognitionResult?, error: Error?) {
        guard let session, !session.settled else { return }
        if let result {
            let text = result.bestTranscription.formattedString
            if !text.isEmpty { session.text = text }
            if result.isFinal { finish(.final) }
            return
        }
        if error != nil {
            // The recogniser's own error text can name the audio or the locale;
            // the contract code is all the composer needs.
            finish(.final)
        }
    }

    private func finish(_ reason: Finish) {
        guard let session, !session.settled else { return }
        session.settled = true
        session.cap?.cancel()
        session.task?.cancel()
        session.engine.stop()
        session.engine.inputNode.removeTap(onBus: 0)
        session.request.endAudio()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)

        let payload = Self.payload(for: session, finish: reason)
        self.session = nil
        if reason == .cancelled {
            lastResult = nil
        } else {
            lastResult = payload
        }
        session.waiter?.resume(returning: payload)
        session.waiter = nil
    }

    private static func payload(for session: Session, finish: Finish) -> DictationTranscriptPayload {
        let text = finish == .cancelled
            ? ""
            : session.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return DictationTranscriptPayload(text: text, capped: finish == .capped)
    }

    private static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }

    private static func requestMicrophone() async -> Bool {
        if #available(iOS 17.0, *) {
            return await AVAudioApplication.requestRecordPermission()
        }
        return await withCheckedContinuation { continuation in
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }
}

@_cdecl("init_plugin_dictation")
public func initPlugin() -> Plugin {
    DictationPlugin()
}
