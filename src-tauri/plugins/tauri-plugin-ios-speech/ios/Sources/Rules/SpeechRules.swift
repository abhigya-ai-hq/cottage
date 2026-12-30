import Foundation

/// One reply at a time, and the rule every settle path shares: the caller waiting
/// on a reply is released at most once, whether the reply finished, was stopped,
/// was replaced, or never started.
///
/// The decision is kept here, away from `AVSpeechSynthesizer`, because resuming a
/// `CheckedContinuation` twice traps the process and a device is needed to
/// reproduce the interleaving. `SpeechRulesTests` drives the interleavings
/// directly: a stop landing while the last utterance finishes, a late end from a
/// replaced reply, and a reply that never starts.
public struct ReplyTracker {
    /// Bumped by every new reply and every stop.
    public private(set) var generation = 0
    /// Utterances in the current reply that have not reported their end yet.
    public private(set) var outstanding = 0
    /// Which reply each live utterance belongs to, so a late callback from a
    /// stopped reply cannot change the count of the one that replaced it.
    private var owners: [ObjectIdentifier: Int] = [:]
    /// Whether a caller is still waiting to be released.
    public private(set) var awaiting = false
    /// Whether any utterance of the current reply reported a start.
    public private(set) var started = false

    public init() {}

    /// Starts a reply, replacing any other. True when the previous caller must be
    /// released now; a reply replaces the one before it even before its own
    /// utterances exist.
    public mutating func begin(utterances: [ObjectIdentifier]) -> Bool {
        let previous = takeAwaiting()
        generation += 1
        outstanding = utterances.count
        owners = Dictionary(uniqueKeysWithValues: utterances.map { ($0, generation) })
        started = false
        awaiting = true
        return previous
    }

    /// An utterance reported its end. True when that was the last one, so the
    /// caller must be released.
    public mutating func end(_ utterance: ObjectIdentifier) -> Bool {
        guard let owner = owners.removeValue(forKey: utterance), owner == generation else {
            return false
        }
        started = true
        guard outstanding > 0 else { return false }
        outstanding -= 1
        guard outstanding == 0 else { return false }
        return takeAwaiting()
    }

    /// The reply has begun producing audio.
    public mutating func startedUtterance(_ utterance: ObjectIdentifier) {
        guard owners[utterance] == generation else { return }
        started = true
    }

    /// Ends the reply now, whatever the synthesizer is doing. True when a caller
    /// must be released.
    public mutating func cancel() -> Bool {
        generation += 1
        outstanding = 0
        owners.removeAll()
        return takeAwaiting()
    }

    /// A reply that never started cannot be speaking a downloaded voice; the
    /// watchdog reports it as a refusal rather than silent success. True when the
    /// caller must be released with that failure.
    public mutating func failToStart() -> Bool {
        guard awaiting, !started else { return false }
        return cancel()
    }

    private mutating func takeAwaiting() -> Bool {
        guard awaiting else { return false }
        awaiting = false
        return true
    }
}

/// The single continuation a reply may hold.
///
/// Every settle path goes through these methods, which clear the slot before
/// resuming, so two paths that both decide to settle still release the caller
/// once. A second `resume` or `fail` is a no-op, never a trap.
public final class SpeechWaiter {
    private var continuation: CheckedContinuation<Void, Error>?

    public init() {}

    public var isWaiting: Bool { continuation != nil }

    /// Takes the slot for a new caller.
    ///
    /// A caller already installed belongs to a reply that is over; it is
    /// released as stopped before the new one takes the slot, so installing can
    /// never drop a caller that `speak` is waiting on. Returns true when it
    /// replaced one.
    @discardableResult
    public func install(_ continuation: CheckedContinuation<Void, Error>) -> Bool {
        let replaced = self.continuation
        self.continuation = continuation
        replaced?.resume()
        return replaced != nil
    }

    /// Releases the caller, returning false when nobody was waiting.
    @discardableResult
    public func resume() -> Bool {
        guard let waiting = continuation else { return false }
        continuation = nil
        waiting.resume()
        return true
    }

    /// Releases the caller with a failure, returning false when nobody was
    /// waiting.
    @discardableResult
    public func fail(_ error: Error) -> Bool {
        guard let waiting = continuation else { return false }
        continuation = nil
        waiting.resume(throwing: error)
        return true
    }
}

/// One installed voice, reduced to what the choice reads.
public struct VoiceCandidate: Equatable {
    public let identifier: String
    public let name: String
    public let language: String
    /// `AVSpeechSynthesisVoiceQuality` raw value: default 1, enhanced 2,
    /// premium 3.
    public let quality: Int
    public let isPersonal: Bool

    public init(
        identifier: String, name: String, language: String, quality: Int, isPersonal: Bool
    ) {
        self.identifier = identifier
        self.name = name
        self.language = language
        self.quality = quality
        self.isPersonal = isPersonal
    }
}

/// The voice ranking, kept pure so it is testable without a device.
///
/// A downloaded quality voice is preferred, but never across languages: the
/// device language outranks a quality tier, so an enhanced English voice beats a
/// premium French one on an English device. Personal Voices are excluded because
/// they need an authorisation this plugin never requests.
public enum VoiceRules {
    public static func installed(_ voices: [VoiceCandidate]) -> [VoiceCandidate] {
        voices.filter { !$0.isPersonal }
    }

    /// The stored voice when the device still offers it, otherwise the best
    /// installed voice for the device language.
    public static func choose(
        _ voices: [VoiceCandidate], preferred: String?, language: String
    ) -> VoiceCandidate? {
        let available = installed(voices)
        if let preferred, !preferred.isEmpty,
            let named = available.first(where: {
                $0.identifier == preferred || $0.name == preferred
            })
        {
            return named
        }
        let wanted = normalise(language)
        let exact = available.filter { normalise($0.language) == wanted }
        let sameLanguage = available.filter {
            languagePart(normalise($0.language)) == languagePart(wanted)
        }
        // The device language wins first; another language is the last resort,
        // never a silent substitution while a matching voice exists.
        let pool = !exact.isEmpty ? exact : (!sameLanguage.isEmpty ? sameLanguage : available)
        return pool.max { score($0, language: wanted) < score($1, language: wanted) }
    }

    /// A language match is worth two quality tiers, so quality can order voices
    /// in one language but can never move the reply into another.
    public static func score(_ voice: VoiceCandidate, language: String) -> Int {
        var score = voice.quality * 10
        let tag = normalise(voice.language)
        if tag == language {
            score += 30
        } else if languagePart(tag) == languagePart(language) {
            score += 20
        }
        if voice.identifier.contains(".compact.") {
            score -= 10
        }
        if voice.identifier.contains(".eloquence.") {
            score -= 50
        }
        return score
    }

    private static func normalise(_ tag: String) -> String {
        tag.replacingOccurrences(of: "_", with: "-").lowercased()
    }

    private static func languagePart(_ tag: String) -> String {
        String(tag.split(separator: "-").first ?? "")
    }
}
