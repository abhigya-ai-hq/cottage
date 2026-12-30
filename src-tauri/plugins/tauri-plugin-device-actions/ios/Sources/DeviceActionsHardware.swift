import AVFoundation
import Foundation
import Network
import UIKit

/// The clipboard, the torch, screen brightness and the device status.
///
/// None of these asks for a permission. The torch is the camera's, but no
/// capture session is opened, so the camera prompt stays untouched. Brightness
/// is the app's own while it is in front: iOS does not let an app change the
/// system brightness behind the user and keep it changed.
extension DeviceActionsPlugin {
    func readClipboard(_ args: DeviceActionArgs) throws -> ClipboardTextResult {
        let pasteboard = UIPasteboard.general
        // iOS 16 can refuse a programmatic read of another app's content: the
        // read then answers nil. An empty clipboard is the only case that is
        // genuinely `""`.
        guard pasteboard.hasStrings else {
            return ClipboardTextResult(text: "")
        }
        guard let text = pasteboard.string else {
            throw DeviceActionFailure.permissionDenied(
                "iOS did not allow the paste. Allow pasting when the system asks, then read again.")
        }
        return ClipboardTextResult(text: text)
    }

    func writeClipboard(_ args: DeviceActionArgs) throws -> ClipboardWriteResult {
        let text = try args.requiredString("text", "There is nothing to copy.")
        UIPasteboard.general.string = text
        return ClipboardWriteResult(written: true)
    }

    func setFlashlight(_ args: DeviceActionArgs) throws -> FlashlightResult {
        let on = try args.requiredBool("on", "The flashlight needs an on flag.")
        guard
            let device = AVCaptureDevice.default(
                .builtInWideAngleCamera, for: .video, position: .back),
            device.hasTorch
        else {
            throw DeviceActionFailure.unavailable("This device has no flashlight.")
        }

        do {
            try device.lockForConfiguration()
        } catch {
            throw DeviceActionFailure.failed("The flashlight is in use by another app.")
        }
        defer { device.unlockForConfiguration() }

        if on {
            do {
                try device.setTorchModeOn(level: AVCaptureDevice.maxAvailableTorchLevel)
            } catch {
                throw DeviceActionFailure.failed("The flashlight could not be turned on.")
            }
        } else {
            device.torchMode = .off
        }
        return FlashlightResult(on: device.torchMode == .on)
    }

    func setBrightness(_ args: DeviceActionArgs) throws -> BrightnessResult {
        let percent = try args.range(
            "percent", 0...100, "The brightness must be a percentage from 0 to 100.")
        guard let screen = manager.viewController?.view.window?.windowScene?.screen else {
            throw DeviceActionFailure.unavailable(
                "Brightness can only change while the Cottage window is on screen.")
        }
        screen.brightness = CGFloat(percent) / 100
        return BrightnessResult(percent: percent)
    }

    func readStatus(_ args: DeviceActionArgs) async throws -> DeviceStatusResult {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true

        let level = device.batteryLevel
        let battery = level < 0 ? nil : Int((level * 100).rounded())
        let charging: Bool?
        switch device.batteryState {
        case .charging, .full: charging = true
        case .unplugged: charging = false
        default: charging = nil
        }

        return DeviceStatusResult(
            platform: "ios",
            osVersion: device.systemVersion,
            model: device.model,
            battery: battery,
            charging: charging,
            network: await Self.networkKind())
    }

    /// One snapshot of the current path. The monitor is cancelled as soon as it
    /// has answered, so nothing watches the network afterwards.
    private static func networkKind() async -> String {
        let monitor = NWPathMonitor()
        let path = await withCheckedContinuation {
            (continuation: CheckedContinuation<NWPath, Never>) in
            let resumed = LockedFlag()
            monitor.pathUpdateHandler = { path in
                guard resumed.take() else { return }
                continuation.resume(returning: path)
            }
            monitor.start(queue: DispatchQueue(label: "ai.cottage.device-actions.path"))
        }
        monitor.cancel()

        guard path.status == .satisfied else { return "offline" }
        if path.usesInterfaceType(.wifi) { return "wifi" }
        if path.usesInterfaceType(.cellular) { return "cellular" }
        return "unknown"
    }
}

/// A one-way latch, so a second path update cannot resume the continuation
/// twice.
private final class LockedFlag {
    private let lock = NSLock()
    private var used = false

    func take() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !used else { return false }
        used = true
        return true
    }
}

struct ClipboardTextResult: Encodable {
    let text: String
}

struct ClipboardWriteResult: Encodable {
    let written: Bool
}

struct FlashlightResult: Encodable {
    let on: Bool
}

struct BrightnessResult: Encodable {
    let percent: Int
}

struct DeviceStatusResult: Encodable {
    let platform: String
    let osVersion: String
    let model: String
    let battery: Int?
    let charging: Bool?
    let network: String?
}
