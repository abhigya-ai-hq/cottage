import Foundation
import UIKit

/// A refusal in the shape `docs/device-actions.md` defines.
///
/// The code is the contract the WebView adapter switches on; the message is
/// diagnostic and never carries a message body, a contact, a number, a note or
/// clipboard text.
enum DeviceActionFailure: Error {
    case unavailable(String)
    case permissionDenied(String)
    case invalid(String)
    case failed(String)
    case cancelled(String)

    var code: String {
        switch self {
        case .unavailable: return "unavailable"
        case .permissionDenied: return "permission-denied"
        case .invalid: return "invalid"
        case .failed: return "failed"
        case .cancelled: return "cancelled"
        }
    }

    var message: String {
        switch self {
        case .unavailable(let message), .permissionDenied(let message),
            .invalid(let message), .failed(let message), .cancelled(let message):
            return message
        }
    }
}

/// One action's payload, read by key.
///
/// Unknown keys are ignored and `null` means absent, as the contract says. A
/// number is never read from a boolean: JSON booleans arrive as `NSNumber` and
/// would otherwise turn `{"on": true}` into `1`.
struct DeviceActionArgs {
    private let raw: [String: Any]

    init(_ value: Any?) {
        raw = value as? [String: Any] ?? [:]
    }

    /// A trimmed string, or nil when it is absent or only whitespace.
    func string(_ key: String) -> String? {
        guard let value = raw[key] as? String else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// A string whose own spacing is kept, such as a message body.
    func text(_ key: String) -> String? {
        guard let value = raw[key] as? String, !value.isEmpty else { return nil }
        return value
    }

    func requiredString(_ key: String, _ missing: String) throws -> String {
        guard let value = string(key) else {
            throw DeviceActionFailure.invalid(missing)
        }
        return value
    }

    /// A whole number in `Int`'s range. `Int(exactly:)` refuses `1e30` and
    /// `1.9` instead of trapping, which is what a bridge payload can carry.
    func int(_ key: String) -> Int? {
        guard let number = number(key) else { return nil }
        return Int(exactly: number)
    }

    /// An integer inside a closed range, or `invalid` naming the field.
    func range(_ key: String, _ bounds: ClosedRange<Int>, _ invalid: String) throws -> Int {
        guard let value = int(key), bounds.contains(value) else {
            throw DeviceActionFailure.invalid(invalid)
        }
        return value
    }

    func bool(_ key: String) -> Bool? {
        guard let value = raw[key] else { return nil }
        if let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
            return number.boolValue
        }
        if let text = value as? String {
            switch text.lowercased() {
            case "true", "1": return true
            case "false", "0": return false
            default: return nil
            }
        }
        return nil
    }

    func requiredBool(_ key: String, _ missing: String) throws -> Bool {
        guard let value = bool(key) else {
            throw DeviceActionFailure.invalid(missing)
        }
        return value
    }

    func stringArray(_ key: String) -> [String] {
        guard let values = raw[key] as? [Any] else { return [] }
        return values.compactMap { $0 as? String }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    /// A list of whole numbers. One non-integral or out-of-range entry rejects
    /// the payload instead of being rounded or dropped.
    func intArray(_ key: String, _ invalid: String) throws -> [Int] {
        guard let value = raw[key] else { return [] }
        guard let values = value as? [Any] else {
            throw DeviceActionFailure.invalid(invalid)
        }
        return try values.map { entry in
            guard let number = entry as? NSNumber,
                CFGetTypeID(number) != CFBooleanGetTypeID(),
                let whole = Int(exactly: number.doubleValue)
            else {
                throw DeviceActionFailure.invalid(invalid)
            }
            return whole
        }
    }

    /// An ISO 8601 timestamp with an offset, or `invalid` naming the field.
    func date(_ key: String, _ invalid: String) throws -> Date? {
        guard let text = string(key) else { return nil }
        guard let date = DeviceActionDate.parse(text) else {
            throw DeviceActionFailure.invalid(invalid)
        }
        return date
    }

    func requiredDate(_ key: String, _ missing: String) throws -> Date {
        guard let text = string(key) else {
            throw DeviceActionFailure.invalid(missing)
        }
        guard let date = DeviceActionDate.parse(text) else {
            throw DeviceActionFailure.invalid("\(missing) It is not a timestamp with an offset.")
        }
        return date
    }

    private func number(_ key: String) -> Double? {
        guard let value = raw[key] else { return nil }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
            return number.doubleValue
        }
        if let text = value as? String, let number = Double(text) { return number }
        return nil
    }
}

/// ISO 8601 with an offset, the format the contract carries.
enum DeviceActionDate {
    private static let plain: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    static func parse(_ text: String) -> Date? {
        fractional.date(from: text) ?? plain.date(from: text)
    }

    static func string(_ date: Date) -> String {
        plain.string(from: date)
    }
}

/// The result of an action the OS accepted: the dialer, a composer, a share
/// sheet, a maps app. It never means the user finished.
struct OpenedResult: Encodable {
    let opened: Bool
}

/// The result of an alarm or a timer the OS scheduled.
struct ScheduledResult: Encodable {
    let scheduled: Bool
}

/// Percent-encodes one query value. `urlQueryAllowed` keeps `&`, `=` and `+`,
/// which would end the value early or read as a space.
func deviceActionQueryValue(_ text: String) -> String {
    var allowed = CharacterSet.urlQueryAllowed
    allowed.remove(charactersIn: "&?=+;,:#")
    return text.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
}

extension DeviceActionsPlugin {
    /// The view controller on screen, which is where a composer, a share sheet
    /// or a popover is presented from.
    var hostViewController: UIViewController? {
        var controller = manager.viewController
        while let presented = controller?.presentedViewController {
            controller = presented
        }
        return controller
    }

    /// Presents a controller and waits until UIKit reports it on screen. UIKit
    /// does not call the completion when a presentation is refused, so the wait
    /// has a deadline: a refusal is `failed`, never a hung invoke.
    func present(_ controller: UIViewController) async throws {
        guard let host = hostViewController else {
            throw DeviceActionFailure.failed("The app has no page to present from.")
        }
        guard host.presentedViewController == nil else {
            throw DeviceActionFailure.failed("The app is already showing another surface.")
        }

        let once = OneShot()
        let shown = await withCheckedContinuation {
            (continuation: CheckedContinuation<Bool, Never>) in
            host.present(controller, animated: true) {
                once.run { continuation.resume(returning: true) }
            }
            // A presentation that never starts never calls its completion.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                once.run { continuation.resume(returning: false) }
            }
        }
        guard shown else {
            throw DeviceActionFailure.failed("The surface could not be shown.")
        }
    }

    /// Hands a URL to the OS and reports what the OS said, not what the app
    /// hopes happened.
    func open(_ url: URL, _ failure: String) async throws -> OpenedResult {
        let opened = await withCheckedContinuation {
            (continuation: CheckedContinuation<Bool, Never>) in
            UIApplication.shared.open(url, options: [:]) { accepted in
                continuation.resume(returning: accepted)
            }
        }
        guard opened else {
            throw DeviceActionFailure.failed(failure)
        }
        return OpenedResult(opened: true)
    }
}

/// Lets exactly one of several racing callbacks run, so a continuation is never
/// resumed twice.
private final class OneShot {
    private let lock = NSLock()
    private var done = false

    func run(_ body: () -> Void) {
        lock.lock()
        guard !done else {
            lock.unlock()
            return
        }
        done = true
        lock.unlock()
        body()
    }
}
