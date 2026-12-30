import AVFoundation
import CottageSpeechRules
import Foundation
import Tauri

struct SpeechAvailabilityPayload: Encodable {
    let available: Bool
    let reason: String?
}

private struct SpeechSpeakArgs: Decodable {
    let segments: [String]
    /// A stored voice name or identifier, when the caller has one. A name the
    /// device no longer offers is ignored rather than becoming a failure.
    let voice: String?
}

/// One `AVSpeechSynthesizer` and one reply at a time.
///
/// `speech_speak` resolves only when the delegate reports the last utterance
/// finished, or when `speech_stop` cuts it. That truth is what lets the
/// hands-free loop reopen the microphone, so no path may leave the caller
/// waiting: a stop settles the reply, a reply that never starts is a refusal,
/// and a watchdog settles one whose delegate callback never arrives.
///
/// Tauri invokes plugin commands through the Objective-C runtime on its IPC
/// queue, and `@MainActor` does not survive that. Every command is therefore
/// `async`, so its body hops to the main actor before it touches the
/// synthesizer; and the one continuation a reply may hold lives in
/// `SpeechWaiter`, which clears the slot before resuming, so a stop landing while
/// an utterance ends cannot release the caller twice.
///
/// Only installed voices are chosen. `AVSpeechSynthesisVoice.speechVoices()` is
/// documented to list installed voices, so a quality voice whose download has not
/// finished should be absent; the ranking and the refusal live in `VoiceRules`,
/// tested without a device, and `docs/voice.md` names that assumption as
/// unverified. See `docs/voice.md`.
///
/// `@unchecked Sendable`: every stored property is main-actor isolated, and the
/// one closure that crosses a queue hops back with `Task { @MainActor in }`
/// before touching any of it.
@MainActor
final class SpeechPlugin: Plugin, @unchecked Sendable {
    private let synthesizer = AVSpeechSynthesizer()
    private var reply = ReplyTracker()
    private let waiter = SpeechWaiter()
    private var watchdog: Task<Void, Never>?
    private var interruptionObserver: NSObjectProtocol?

    private lazy var speechDelegate: SpeechSynthesizerDelegate = {
        let delegate = SpeechSynthesizerDelegate()
        delegate.onUtteranceStarted = { [weak self] utterance in
            Task { @MainActor in self?.utteranceStarted(utterance) }
        }
        delegate.onUtteranceEnded = { [weak self] utterance in
            Task { @MainActor in self?.utteranceEnded(utterance) }
        }
        return delegate
    }()

    // Every command is `async throws`, never `async`: Swift exports a throwing
    // async command with `…:completionHandler:` whose block is
    // `(NSError?) -> Void`, which is the block Tauri's dispatcher supplies and
    // calls directly. A non-throwing async command exports `(void) -> Void`, and
    // that dispatcher then calls it with an argument and traps.
    @objc func speechAvailable(_ invoke: Invoke) async throws {
        let installed = VoiceRules.installed(Self.candidates())
        guard !installed.isEmpty else {
            invoke.resolve(SpeechAvailabilityPayload(available: false, reason: "no-local-voice"))
            return
        }
        invoke.resolve(SpeechAvailabilityPayload(available: true, reason: nil))
    }

    @objc func speechSpeak(_ invoke: Invoke) async throws {
        // A new call ends the previous reply whatever this one does. Every early
        // return below therefore leaves no caller suspended.
        settle()

        let args: SpeechSpeakArgs
        do {
            args = try invoke.parseArgs(SpeechSpeakArgs.self)
        } catch {
            invoke.reject("The speech payload could not be read.", code: "speech-invalid")
            return
        }

        let segments = args.segments
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !segments.isEmpty else {
            // Silence is an end, not a failure; the previous reply is already cut.
            invoke.resolve()
            return
        }
        guard let voice = Self.voice(preferred: args.voice) else {
            invoke.reject("no-local-voice", code: "speech-no-voice")
            return
        }

        observeInterruptions()
        synthesizer.delegate = speechDelegate

        let utterances = segments.map { segment -> AVSpeechUtterance in
            let utterance = AVSpeechUtterance(string: segment)
            utterance.voice = voice
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate
            return utterance
        }
        // `settle()` above released any previous caller. If a reply could ever
        // begin while one was still waiting, release it here rather than
        // dropping it: the caller must always settle.
        if reply.begin(utterances: utterances.map(ObjectIdentifier.init)) {
            waiter.resume()
        }
        let current = reply.generation

        do {
            try await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, Error>) in
                waiter.install(continuation)
                for utterance in utterances {
                    synthesizer.speak(utterance)
                }
                // The synthesizer owns the audio session, so this plugin sets no
                // category and cannot leave the microphone's session open.
                startWatchdog(generation: current, segments: segments)
            }
            invoke.resolve()
        } catch {
            // The reply never started: a refused voice, not silence.
            invoke.reject("no-local-voice", code: "speech-no-voice")
        }
    }

    @objc func speechStop(_ invoke: Invoke) async throws {
        // Safe when idle: settling nothing is not an error, and it releases a
        // caller whose reply the synthesizer already forgot.
        settle()
        invoke.resolve()
    }

    /// Ends the current reply, whatever the synthesizer is still doing.
    ///
    /// The stop is unconditional: `speak` only queues, so a reply that has been
    /// queued but has not reached `didStart` is not `isSpeaking` yet and would
    /// otherwise begin speaking after the caller was told it had stopped.
    /// `stopSpeaking` is a no-op when the synthesizer is idle.
    private func settle() {
        watchdog?.cancel()
        watchdog = nil
        synthesizer.stopSpeaking(at: .immediate)
        if reply.cancel() {
            waiter.resume()
        }
    }

    /// An interruption (a call, Siri, a lost session) ends the reply now rather
    /// than leaving the loop with no end-of-speech signal for up to the watchdog
    /// bound. The observer lives for the plugin's lifetime and holds the plugin
    /// weakly, so it needs no teardown.
    private func observeInterruptions() {
        guard interruptionObserver == nil else { return }
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] notification in
            Task { @MainActor in self?.handleInterruption(notification) }
        }
    }

    private func handleInterruption(_ notification: Notification) {
        guard
            let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            AVAudioSession.InterruptionType(rawValue: raw) == .began
        else {
            return
        }
        settle()
    }

    /// A delegate callback that never arrives must not hold the microphone. A
    /// reply that never started is a refusal; one that started but never ended
    /// is stopped and settled, so the microphone is never reopened into audio
    /// that is still playing.
    private func startWatchdog(generation: Int, segments: [String]) {
        let seconds = Self.timeLimit(for: segments)
        watchdog = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard let self, !Task.isCancelled, self.reply.generation == generation else {
                return
            }
            if self.reply.failToStart() {
                // Nothing has started yet, but its utterances are already in the
                // synthesizer's queue: a wedge that clears later would speak
                // after the caller was refused. Cancel them before the refusal.
                self.synthesizer.stopSpeaking(at: .immediate)
                self.waiter.fail(SpeechFailure.neverStarted)
            } else {
                // `settle` stops the synthesizer first, then releases the caller.
                self.settle()
            }
        }
    }

    private func utteranceStarted(_ utterance: AVSpeechUtterance) {
        reply.startedUtterance(ObjectIdentifier(utterance))
    }

    private func utteranceEnded(_ utterance: AVSpeechUtterance) {
        // A stopped reply's cancellation can arrive after the next reply
        // started. It belongs to the older reply, so it changes nothing.
        guard reply.end(ObjectIdentifier(utterance)) else { return }
        watchdog?.cancel()
        watchdog = nil
        waiter.resume()
    }

    /// The stored voice by identifier or name when the device still offers it,
    /// otherwise the best installed voice for the device language.
    private static func voice(preferred: String?) -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices()
        let chosen = VoiceRules.choose(
            candidates(voices), preferred: preferred, language: deviceLanguage()
        )
        guard let chosen else { return nil }
        return voices.first { candidate(of: $0) == chosen }
    }

    private static func candidates(
        _ voices: [AVSpeechSynthesisVoice] = AVSpeechSynthesisVoice.speechVoices()
    ) -> [VoiceCandidate] {
        voices.map { candidate(of: $0) }
    }

    /// Personal Voices need an authorisation this plugin never requests, so they
    /// are excluded from both the probe and the ranking.
    private static func candidate(of voice: AVSpeechSynthesisVoice) -> VoiceCandidate {
        var personal = false
        if #available(iOS 17.0, *) {
            personal = voice.voiceTraits.contains(.isPersonalVoice)
        }
        return VoiceCandidate(
            identifier: voice.identifier,
            name: voice.name,
            language: voice.language,
            quality: voice.quality.rawValue,
            isPersonal: personal
        )
    }

    private static func deviceLanguage() -> String {
        Locale.current.identifier.replacingOccurrences(of: "_", with: "-").lowercased()
    }

    /// Speech runs at roughly 15 characters a second at the default rate. The
    /// bound includes 30 seconds of setup headroom, with a 300-second ceiling.
    private static func timeLimit(for segments: [String]) -> TimeInterval {
        let characters = Double(segments.reduce(0) { $0 + $1.count })
        return min(max(characters / 15.0 + 30.0, 30.0), 300.0)
    }
}

private enum SpeechFailure: Error {
    case neverStarted
}

/// The synthesizer reports every utterance's start and end, whether it finished
/// or was cancelled; an end means one fewer segment is still owed to the caller.
private final class SpeechSynthesizerDelegate: NSObject, AVSpeechSynthesizerDelegate {
    var onUtteranceStarted: ((AVSpeechUtterance) -> Void)?
    var onUtteranceEnded: ((AVSpeechUtterance) -> Void)?

    func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance
    ) {
        onUtteranceStarted?(utterance)
    }

    func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance
    ) {
        onUtteranceEnded?(utterance)
    }

    func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance
    ) {
        onUtteranceEnded?(utterance)
    }
}

@_cdecl("init_plugin_ios_speech")
public func initPlugin() -> Plugin {
    SpeechPlugin()
}
