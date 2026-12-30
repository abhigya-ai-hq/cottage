import XCTest

@testable import CottageSpeechRules

final class ReplyTrackerTests: XCTestCase {
    private let first = NSObject()
    private let second = NSObject()

    func testALastFinishAndAStopReleaseTheCallerOnce() {
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        // The last utterance finishes and decides to release the caller.
        XCTAssertTrue(reply.end(ObjectIdentifier(first)))
        // A stop landing in the same turn, on either actor, must not release the
        // caller again. This is the interleaving that trapped the process when
        // the two settle paths raced.
        XCTAssertFalse(reply.cancel())
        XCTAssertFalse(reply.end(ObjectIdentifier(first)))
    }

    func testAStopBeforeTheLastFinishLeavesNothingForTheFinishToRelease() {
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        XCTAssertTrue(reply.cancel())
        XCTAssertFalse(reply.end(ObjectIdentifier(first)))
        XCTAssertFalse(reply.cancel())
    }

    func testAReplacedReplyReleasesItsCallerAndIgnoresItsLateEnd() {
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        // A second speak replaces the first and releases the previous caller.
        XCTAssertTrue(reply.begin(utterances: [ObjectIdentifier(second)]))
        // The replaced reply's late cancel arrives after the new reply began.
        XCTAssertFalse(reply.end(ObjectIdentifier(first)))
        XCTAssertTrue(reply.end(ObjectIdentifier(second)))
    }

    func testARejectsSettleBeforeTheReplyStarts() {
        // The parse, empty and no-voice reject paths settle the previous reply
        // before returning, so they never leave a caller suspended.
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        XCTAssertTrue(reply.cancel())
        XCTAssertFalse(reply.awaiting)
    }

    func testAReplyThatNeverStartedIsARefusal() {
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        XCTAssertTrue(reply.failToStart())
        // and only once
        XCTAssertFalse(reply.failToStart())
        XCTAssertFalse(reply.cancel())
    }

    func testAReplyThatStartedIsNotARefusal() {
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        reply.startedUtterance(ObjectIdentifier(first))
        XCTAssertFalse(reply.failToStart())
        // The watchdog settles a started reply as stopped instead.
        XCTAssertTrue(reply.cancel())
    }

    func testAStaleStartDoesNotMarkTheNewReplyStarted() {
        var reply = ReplyTracker()
        _ = reply.begin(utterances: [ObjectIdentifier(first)])
        _ = reply.cancel()
        _ = reply.begin(utterances: [ObjectIdentifier(second)])
        reply.startedUtterance(ObjectIdentifier(first))
        XCTAssertFalse(reply.started)
        XCTAssertTrue(reply.failToStart())
    }
}

final class SpeechWaiterTests: XCTestCase {
    private enum Failure: Error {
        case refused
    }

    func testTheWaiterReleasesTheCallerAtMostOnce() async {
        let waiter = SpeechWaiter()
        let released = expectation(description: "released")
        Task {
            try? await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, Error>) in
                waiter.install(continuation)
            }
            released.fulfill()
        }
        while !waiter.isWaiting { await Task.yield() }

        XCTAssertTrue(waiter.resume())
        // Two settle paths in one turn reach the waiter; the second is a no-op,
        // never a double resume.
        XCTAssertFalse(waiter.resume())
        XCTAssertFalse(waiter.fail(Failure.refused))
        await fulfillment(of: [released], timeout: 5)
    }

    func testTheWaiterCanRefuseAReplyThatNeverStarted() async {
        let waiter = SpeechWaiter()
        let refused = expectation(description: "refused")
        Task {
            do {
                try await withCheckedThrowingContinuation {
                    (continuation: CheckedContinuation<Void, Error>) in
                    waiter.install(continuation)
                }
                XCTFail("a reply that never started must not resolve normally")
            } catch {
                refused.fulfill()
            }
        }
        while !waiter.isWaiting { await Task.yield() }

        XCTAssertTrue(waiter.fail(Failure.refused))
        XCTAssertFalse(waiter.resume())
        await fulfillment(of: [refused], timeout: 5)
    }

    func testInstallingASecondCallerReleasesTheFirst() async {
        // `install` may only ever drop a caller by releasing it: a continuation
        // left in the slot is a `speak` that never settles.
        let waiter = SpeechWaiter()
        let firstReleased = expectation(description: "first released")
        let secondReleased = expectation(description: "second released")

        Task {
            try? await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, Error>) in
                waiter.install(continuation)
            }
            firstReleased.fulfill()
        }
        while !waiter.isWaiting { await Task.yield() }

        Task {
            try? await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, Error>) in
                XCTAssertTrue(waiter.install(continuation))
            }
            secondReleased.fulfill()
        }
        await fulfillment(of: [firstReleased], timeout: 5)
        XCTAssertTrue(waiter.isWaiting)
        XCTAssertTrue(waiter.resume())
        await fulfillment(of: [secondReleased], timeout: 5)
    }
}

final class VoiceRulesTests: XCTestCase {
    private func voice(
        _ identifier: String, _ language: String, quality: Int = 1, name: String = "Voice",
        personal: Bool = false
    ) -> VoiceCandidate {
        VoiceCandidate(
            identifier: identifier, name: name, language: language, quality: quality,
            isPersonal: personal
        )
    }

    func testTheDeviceLanguageOutranksAQualityTier() {
        let premiumFrench = voice(
            "com.apple.voice.premium.fr-FR.Thomas", "fr-FR", quality: 3, name: "Thomas"
        )
        let enhancedEnglish = voice(
            "com.apple.voice.enhanced.en-US.Samantha", "en-US", quality: 2, name: "Samantha"
        )
        let chosen = VoiceRules.choose(
            [premiumFrench, enhancedEnglish], preferred: nil, language: "en-US"
        )
        XCTAssertEqual(chosen?.identifier, enhancedEnglish.identifier)
    }

    func testTheExactRegionBeatsASameLanguageRegion() {
        let british = voice("com.apple.voice.enhanced.en-GB.Daniel", "en-GB", quality: 2)
        let american = voice("com.apple.voice.enhanced.en-US.Samantha", "en-US", quality: 2)
        let chosen = VoiceRules.choose([british, american], preferred: nil, language: "en-US")
        XCTAssertEqual(chosen?.identifier, american.identifier)
    }

    func testAQualityVoiceWinsInsideOneLanguage() {
        let compact = voice("com.apple.voice.compact.en-US.Samantha", "en-US", quality: 1)
        let premium = voice("com.apple.voice.premium.en-US.Zoe", "en-US", quality: 3)
        let chosen = VoiceRules.choose([compact, premium], preferred: nil, language: "en-US")
        XCTAssertEqual(chosen?.identifier, premium.identifier)
    }

    func testAnotherLanguageIsTheLastResort() {
        let french = voice("com.apple.voice.compact.fr-FR.Thomas", "fr-FR")
        // Nothing matches the device language, so the closest installed voice is
        // used rather than reporting silence; the choice is still spoken.
        XCTAssertEqual(
            VoiceRules.choose([french], preferred: nil, language: "en-US")?.identifier,
            french.identifier
        )
    }

    func testPersonalVoicesAreNeverInstalledOrChosen() {
        let personal = voice(
            "com.apple.speech.personalvoice.ABC", "en-US", quality: 3, name: "My Voice",
            personal: true
        )
        let stock = voice("com.apple.voice.compact.en-US.Samantha", "en-US")
        XCTAssertTrue(VoiceRules.installed([personal]).isEmpty)
        XCTAssertNil(VoiceRules.choose([personal], preferred: personal.name, language: "en-US"))
        XCTAssertEqual(
            VoiceRules.choose([personal, stock], preferred: personal.name, language: "en-US")?
                .identifier,
            stock.identifier
        )
    }

    func testAStoredNameIsHonouredOnlyWhileInstalled() {
        let stored = voice(
            "com.apple.voice.enhanced.en-US.Samantha", "en-US", quality: 2, name: "Samantha"
        )
        let other = voice("com.apple.voice.compact.en-US.Alex", "en-US", name: "Alex")
        XCTAssertEqual(
            VoiceRules.choose([stored, other], preferred: "Samantha", language: "en-US")?
                .identifier,
            stored.identifier
        )
        // A stale name is ignored, not a failure.
        XCTAssertEqual(
            VoiceRules.choose([other], preferred: "Samantha", language: "en-US")?.identifier,
            other.identifier
        )
    }
}
