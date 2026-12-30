import XCTest

@testable import tauri_plugin_device_actions

/// The bridge payload is JSON, so a number can be huge or fractional before any
/// action sees it. Reading one must never trap: it either yields a whole number
/// or leaves the caller to reject `invalid`.
final class ArgumentParsingTests: XCTestCase {
    func testHugeNumberIsNotAnInteger() {
        let args = DeviceActionArgs(["hour": 1e30])
        XCTAssertNil(args.int("hour"))
    }

    func testFractionalNumberIsNotAnInteger() {
        let args = DeviceActionArgs(["percent": 1.9])
        XCTAssertNil(args.int("percent"))
    }

    func testNegativeNumberIsWholeAndTheRangeRefusesIt() {
        let args = DeviceActionArgs(["hour": -1])
        XCTAssertEqual(args.int("hour"), -1)
        XCTAssertThrowsError(try args.range("hour", 0...23, "The alarm hour must be 0 to 23.")) {
            error in
            XCTAssertEqual((error as? DeviceActionFailure)?.code, "invalid")
        }
    }

    func testMissingRequiredNumberIsInvalid() {
        let args = DeviceActionArgs([:])
        XCTAssertThrowsError(try args.range("hour", 0...23, "The alarm hour must be 0 to 23.")) {
            error in
            XCTAssertEqual((error as? DeviceActionFailure)?.code, "invalid")
        }
    }

    func testBooleanIsNotANumber() {
        let args = DeviceActionArgs(["hour": true])
        XCTAssertNil(args.int("hour"))
    }

    func testWholeWeekdaysPass() throws {
        let args = DeviceActionArgs(["days": [1, 2, 7]])
        XCTAssertEqual(try args.intArray("days", "bad days"), [1, 2, 7])
    }

    func testFractionalWeekdayIsInvalid() {
        let args = DeviceActionArgs(["days": [1.9]])
        XCTAssertThrowsError(try args.intArray("days", "bad days")) { error in
            XCTAssertEqual((error as? DeviceActionFailure)?.code, "invalid")
        }
    }

    func testHugeWeekdayIsInvalid() {
        let args = DeviceActionArgs(["days": [1e30]])
        XCTAssertThrowsError(try args.intArray("days", "bad days")) { error in
            XCTAssertEqual((error as? DeviceActionFailure)?.code, "invalid")
        }
    }

    func testWeekdayListThatIsNotAListIsInvalid() {
        let args = DeviceActionArgs(["days": "monday"])
        XCTAssertThrowsError(try args.intArray("days", "bad days")) { error in
            XCTAssertEqual((error as? DeviceActionFailure)?.code, "invalid")
        }
    }
}
