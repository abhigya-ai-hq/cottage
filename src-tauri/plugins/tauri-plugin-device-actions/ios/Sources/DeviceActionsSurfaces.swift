import Foundation
import MessageUI
import UIKit

/// The actions that hand a surface to another app: the dialer, a composer, the
/// share sheet, a maps app.
///
/// Nothing here sends or dials on its own. A call opens the dialer with the
/// number filled in, a message opens the SMS composer with the body filled in,
/// and the user presses the button. On iOS that is not a limitation the app can
/// opt out of: CallKit is for VoIP calls and `MFMessageComposeViewController`
/// only ever offers a draft.
///
/// Two actions are refused because iOS has no public mechanism for them: the
/// system volume and a UPI payment intent. Refusing is the contract's
/// `unavailable`, a declared absence rather than an error the user caused.
extension DeviceActionsPlugin {
    func placeCall(_ args: DeviceActionArgs) async throws -> OpenedResult {
        // The dialer takes a number. A name alone cannot be resolved by `tel:`,
        // and reading the address book behind a call would be a permission the
        // user never agreed to for this action.
        guard let number = args.string("number") else {
            if args.string("name") != nil {
                throw DeviceActionFailure.invalid(
                    "The iOS dialer opens by number, so a call needs one.")
            }
            throw DeviceActionFailure.invalid("A call needs a phone number.")
        }
        let dialable = number.filter { $0.isNumber || $0 == "+" }
        guard !dialable.isEmpty, dialable.contains(where: \.isNumber),
            let url = URL(string: "tel:\(dialable)")
        else {
            throw DeviceActionFailure.invalid("That is not a phone number.")
        }
        return try await open(url, "No dialer accepted the call.")
    }

    func composeMessage(_ args: DeviceActionArgs) async throws -> OpenedResult {
        let channel = try args.requiredString(
            "channel", "A message needs a channel: sms, whatsapp or telegram.")
        let body = args.text("body")
        let recipient = args.string("recipient")

        switch channel {
        case "sms":
            guard MFMessageComposeViewController.canSendText() else {
                throw DeviceActionFailure.unavailable(
                    "This device cannot open the text-message composer.")
            }
            // One composer at a time: the delegate slot below is what keeps the
            // pending invoke alive, so a second one would strand the first.
            guard composerDelegate == nil else {
                throw DeviceActionFailure.failed("A message composer is already open.")
            }
            let composer = MFMessageComposeViewController()
            composer.body = body
            if let recipient {
                guard let number = Self.smsNumber(recipient) else {
                    throw DeviceActionFailure.invalid("That recipient is not a phone number.")
                }
                composer.recipients = [number]
            }
            let delegate = MessageComposerDelegate()
            composer.messageComposeDelegate = delegate
            composerDelegate = delegate
            // The slot is freed on every exit, including a failed presentation,
            // or one stuck composer would refuse every later message.
            defer { composerDelegate = nil }
            // The result waits for the composer to close: a dismissal is the
            // `cancelled` the contract reserves for a surface the user dropped.
            try await present(composer)
            let outcome = await delegate.outcome()
            switch outcome {
            case .cancelled:
                throw DeviceActionFailure.cancelled("The message was not sent.")
            case .failed:
                throw DeviceActionFailure.failed("The message could not be sent.")
            case .sent:
                return OpenedResult(opened: true)
            @unknown default:
                return OpenedResult(opened: true)
            }

        case "whatsapp":
            // `wa.me` opens WhatsApp with the chat and the draft filled in.
            var text = "https://wa.me/"
            let digits = (recipient ?? "").filter(\.isNumber)
            if !digits.isEmpty { text += digits }
            if let body {
                text += "?text=" + deviceActionQueryValue(body)
            }
            guard let url = URL(string: text) else {
                throw DeviceActionFailure.invalid("That recipient is not a WhatsApp number.")
            }
            return try await open(url, "WhatsApp did not open.")

        case "telegram":
            // Telegram prefills a body only in its share sheet. A named chat
            // opens without one, which is the whole of what the scheme offers.
            if let recipient {
                let handle = recipient.trimmingCharacters(in: CharacterSet(charactersIn: "@"))
                guard !handle.isEmpty, let url = URL(string: "https://t.me/\(handle)") else {
                    throw DeviceActionFailure.invalid("That recipient is not a Telegram handle.")
                }
                return try await open(url, "Telegram did not open.")
            }
            var text = "https://t.me/share/url?text="
            text += deviceActionQueryValue(body ?? "")
            guard let url = URL(string: text) else {
                throw DeviceActionFailure.invalid("The message could not be encoded.")
            }
            return try await open(url, "Telegram did not open.")

        default:
            throw DeviceActionFailure.invalid("The channel must be sms, whatsapp or telegram.")
        }
    }

    func composeEmail(_ args: DeviceActionArgs) async throws -> OpenedResult {
        let recipients = args.stringArray("to")
        let subject = args.string("subject")
        let body = args.text("body")

        var text = "mailto:"
        if !recipients.isEmpty { text += recipients.joined(separator: ",") }
        var query: [String] = []
        if let subject { query.append("subject=" + deviceActionQueryValue(subject)) }
        if let body { query.append("body=" + deviceActionQueryValue(body)) }
        if !query.isEmpty { text += "?" + query.joined(separator: "&") }

        guard let url = URL(string: text) else {
            throw DeviceActionFailure.invalid("That address is not an email address.")
        }
        return try await open(url, "No mail app accepted the message.")
    }

    func navigate(_ args: DeviceActionArgs) async throws -> OpenedResult {
        let destination = try args.requiredString(
            "destination", "Navigation needs a destination.")
        let flag: String
        switch args.string("mode") ?? "drive" {
        case "drive": flag = "d"
        case "walk": flag = "w"
        case "transit": flag = "r"
        default:
            throw DeviceActionFailure.invalid("The travel mode must be drive, walk or transit.")
        }

        var components = URLComponents(string: "http://maps.apple.com/")
        components?.queryItems = [
            URLQueryItem(name: "daddr", value: destination),
            URLQueryItem(name: "dirflg", value: flag),
        ]
        guard let url = components?.url else {
            throw DeviceActionFailure.invalid("The destination could not be encoded.")
        }
        return try await open(url, "No maps app accepted the destination.")
    }

    func shareText(_ args: DeviceActionArgs) async throws -> OpenedResult {
        let text = try args.requiredString("text", "There is nothing to share.")
        var items: [Any] = [text]
        if let link = args.string("url") {
            guard let url = URL(string: link) else {
                throw DeviceActionFailure.invalid("The link is not a URL.")
            }
            items.append(url)
        }

        let controller = UIActivityViewController(
            activityItems: items, applicationActivities: nil)
        // A popover needs an anchor on iPad; a sheet otherwise.
        if let popover = controller.popoverPresentationController, let host = hostViewController {
            popover.sourceView = host.view
            popover.sourceRect = CGRect(
                x: host.view.bounds.midX, y: host.view.bounds.midY, width: 0, height: 0)
            popover.permittedArrowDirections = []
        }
        try await present(controller)
        return OpenedResult(opened: true)
    }

    func setVolume(_ args: DeviceActionArgs) throws -> VolumeResult {
        _ = try args.range(
            "percent", 0...100, "The volume must be a percentage from 0 to 100.")
        // iOS publishes no API that sets the system volume. `MPVolumeView` would
        // mean driving a private view to reach the same slider; the contract is
        // a declared absence instead.
        throw DeviceActionFailure.unavailable("iOS has no public way to set the system volume.")
    }

    func payWithUpi(_ args: DeviceActionArgs) throws -> OpenedResult {
        // UPI is an Android intent scheme. Nothing on iOS answers `upi://pay`.
        throw DeviceActionFailure.unavailable("iOS has no UPI payment app.")
    }

    /// A dialable SMS number: digits with at most one leading `+`. The composer
    /// would otherwise open with a recipient it can never address.
    private static func smsNumber(_ value: String) -> String? {
        var digits = value
        let hasPlus = digits.hasPrefix("+")
        if hasPlus { digits.removeFirst() }
        guard !digits.isEmpty, digits.allSatisfy({ ("0"..."9").contains($0) }) else {
            return nil
        }
        return hasPlus ? "+" + digits : digits
    }
}

/// Waits for the composer to close and hands back what the user did with it.
/// The action reports `opened` only for a sent draft, `cancelled` for a
/// dismissal and `failed` for a send the OS refused.
///
/// The whole class is main-actor isolated so the continuation and the finished
/// result are serialised; MessageUI calls its delegate on the main thread, and
/// the `nonisolated` delegate method hops back there to record the outcome.
@MainActor
final class MessageComposerDelegate: NSObject, MFMessageComposeViewControllerDelegate {
    private var continuation: CheckedContinuation<MessageComposeResult, Never>?
    private var finished: MessageComposeResult?

    func outcome() async -> MessageComposeResult {
        await withCheckedContinuation {
            (continuation: CheckedContinuation<MessageComposeResult, Never>) in
            if let finished {
                continuation.resume(returning: finished)
                return
            }
            self.continuation = continuation
        }
    }

    nonisolated func messageComposeViewController(
        _ controller: MFMessageComposeViewController,
        didFinishWith result: MessageComposeResult
    ) {
        Task { @MainActor in
            controller.dismiss(animated: true)
            self.finish(result)
        }
    }

    private func finish(_ result: MessageComposeResult) {
        if let continuation {
            self.continuation = nil
            continuation.resume(returning: result)
        } else {
            finished = result
        }
    }
}

struct VolumeResult: Encodable {
    let percent: Int
}
