import Foundation
import Tauri
import UIKit

/// The iOS half of the device-action bridge.
///
/// The contract is one method, `dispatch`, carrying `{ action, args }` and
/// answering with the action's result object. `docs/device-actions.md` names
/// every action, its payload and its result; the implementations live in one
/// file per surface beside this one.
///
/// iOS can never send a message or dial silently: the composer and the dialer
/// open for the user, which is also the only behaviour App Review accepts. Two
/// actions are refused outright because iOS has no public mechanism for them:
/// the system volume and UPI. See `DeviceActionsSurfaces.swift`.
@MainActor
final class DeviceActionsPlugin: Plugin {
    /// The message composer's delegate, held for as long as the composer is up.
    var composerDelegate: MessageComposerDelegate?

    /// Local-only model and raw OS machine id for the app's own device row.
    /// Separate from `dispatch` so no agent device action exposes it; the id is
    /// returned once to the Rust shell and never logged here.
    @objc func deviceIdentity(_ invoke: Invoke) async throws {
        let model = UIDevice.current.model.trimmingCharacters(in: .whitespacesAndNewlines)
        let vendor = UIDevice.current.identifierForVendor?.uuidString
            .trimmingCharacters(in: .whitespacesAndNewlines)
        invoke.resolve(
            DeviceIdentityResult(
                model: model.isEmpty ? nil : String(model.prefix(100)),
                machineId: vendor.flatMap { $0.isEmpty ? nil : String($0.prefix(128)) }
            )
        )
    }

    @objc func dispatch(_ invoke: Invoke) async throws {
        let action: String
        let args: DeviceActionArgs
        do {
            (action, args) = try Self.read(invoke)
        } catch let failure as DeviceActionFailure {
            invoke.reject(failure.message, code: failure.code)
            return
        } catch {
            invoke.reject("The device-action payload could not be read.", code: "invalid")
            return
        }

        do {
            switch action {
            case "alarm_set":
                invoke.resolve(try await setAlarm(args))
            case "timer_start":
                invoke.resolve(try await startTimer(args))
            case "call_place":
                invoke.resolve(try await placeCall(args))
            case "message_compose":
                invoke.resolve(try await composeMessage(args))
            case "email_compose":
                invoke.resolve(try await composeEmail(args))
            case "contact_find":
                invoke.resolve(try await findContacts(args))
            case "calendar_create":
                invoke.resolve(try await createEvent(args))
            case "calendar_agenda":
                invoke.resolve(try await readAgenda(args))
            case "navigate":
                invoke.resolve(try await navigate(args))
            case "share_text":
                invoke.resolve(try await shareText(args))
            case "clipboard_read":
                invoke.resolve(try readClipboard(args))
            case "clipboard_write":
                invoke.resolve(try writeClipboard(args))
            case "flashlight_set":
                invoke.resolve(try setFlashlight(args))
            case "volume_set":
                invoke.resolve(try setVolume(args))
            case "brightness_set":
                invoke.resolve(try setBrightness(args))
            case "device_status":
                invoke.resolve(try await readStatus(args))
            case "note_save":
                invoke.resolve(try await saveNote(args))
            case "note_list":
                invoke.resolve(try listNotes(args))
            case "payment_upi":
                invoke.resolve(try payWithUpi(args))
            default:
                throw DeviceActionFailure.invalid("Unknown device action.")
            }
        } catch let failure as DeviceActionFailure {
            invoke.reject(failure.message, code: failure.code)
        } catch {
            // The OS error text can name a file, a calendar or an account. The
            // contract code is what the feature switches on.
            invoke.reject("The device action failed.", code: "failed")
        }
    }

    /// Reads `{ action, args }`. The Rust command already refuses an unknown
    /// name, so this check only keeps the native layer honest on its own.
    private static func read(_ invoke: Invoke) throws -> (String, DeviceActionArgs) {
        let raw = invoke.getRawArgs()
        guard let data = raw.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data),
            let object = parsed as? [String: Any]
        else {
            throw DeviceActionFailure.invalid("The device-action payload is not an object.")
        }
        guard let action = object["action"] as? String, !action.isEmpty else {
            throw DeviceActionFailure.invalid("The device action has no name.")
        }
        return (action, DeviceActionArgs(object["args"]))
    }
}

struct DeviceIdentityResult: Encodable {
    let model: String?
    let machineId: String?
}

@_cdecl("init_plugin_device_actions")
public func initPlugin() -> Plugin {
    DeviceActionsPlugin()
}
