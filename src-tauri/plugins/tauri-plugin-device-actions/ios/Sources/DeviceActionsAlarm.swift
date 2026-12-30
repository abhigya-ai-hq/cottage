import AlarmKit
import Foundation
import SwiftUI

/// Alarms and timers through AlarmKit.
///
/// An AlarmKit alarm is the app's own: the system shows a Cottage alert with a
/// stop button and a Live Activity, and it never appears in the Clock app. The
/// UI copy that offers this must say so and must not claim to edit the user's
/// Clock alarms, which no app can do.
///
/// AlarmKit landed in iOS 26. Below that every call is `unavailable`, which is
/// the same code a realm without the mechanism reports.
extension DeviceActionsPlugin {
    func setAlarm(_ args: DeviceActionArgs) async throws -> ScheduledResult {
        let hour = try args.range("hour", 0...23, "The alarm hour must be 0 to 23.")
        let minute = try args.range("minute", 0...59, "The alarm minute must be 0 to 59.")
        let label = args.string("label") ?? "Alarm"
        let days = try args.intArray("days", "Alarm days must be whole numbers, Monday first.")
        guard days.allSatisfy({ (1...7).contains($0) }) else {
            throw DeviceActionFailure.invalid("Alarm days are 1 to 7, Monday first.")
        }

        guard #available(iOS 26.0, *) else {
            throw DeviceActionFailure.unavailable(
                "Alarms need iOS 26 or later. The Clock app can set one on this device.")
        }
        try await authorizeAlarms()

        let schedule = Alarm.Schedule.relative(
            .init(
                time: .init(hour: hour, minute: minute),
                repeats: Self.recurrence(days)))
        do {
            _ = try await AlarmManager.shared.schedule(
                id: UUID(),
                configuration: Self.configuration(schedule: schedule, title: label, timer: nil))
        } catch {
            throw DeviceActionFailure.failed("The alarm could not be scheduled.")
        }
        return ScheduledResult(scheduled: true)
    }

    func startTimer(_ args: DeviceActionArgs) async throws -> ScheduledResult {
        let seconds = try args.range(
            "seconds", 1...86_400, "The timer must be 1 to 86400 seconds.")
        let label = args.string("label") ?? "Timer"

        guard #available(iOS 26.0, *) else {
            throw DeviceActionFailure.unavailable(
                "Timers need iOS 26 or later. The Clock app can start one on this device.")
        }
        try await authorizeAlarms()

        let configuration = Self.configuration(
            schedule: nil, title: label, timer: TimeInterval(seconds))
        do {
            _ = try await AlarmManager.shared.schedule(id: UUID(), configuration: configuration)
        } catch {
            throw DeviceActionFailure.failed("The timer could not be started.")
        }
        return ScheduledResult(scheduled: true)
    }

    /// The alarm prompt is asked lazily, at the first alarm, never at launch.
    @available(iOS 26.0, *)
    private func authorizeAlarms() async throws {
        var state = AlarmManager.shared.authorizationState
        if state == .notDetermined {
            state = try await AlarmManager.shared.requestAuthorization()
        }
        guard state == .authorized else {
            throw DeviceActionFailure.permissionDenied(
                "Alarms are not allowed for Cottage. Allow them in Settings to set one.")
        }
    }

    /// ISO weekdays (1 is Monday) to AlarmKit's own weekdays. No days means the
    /// alarm fires once.
    @available(iOS 26.0, *)
    private static func recurrence(_ days: [Int]) -> Alarm.Schedule.Relative.Recurrence {
        let weekdays = Set(days).compactMap { day -> Locale.Weekday? in
            switch day {
            case 1: return .monday
            case 2: return .tuesday
            case 3: return .wednesday
            case 4: return .thursday
            case 5: return .friday
            case 6: return .saturday
            case 7: return .sunday
            default: return nil
            }
        }
        return weekdays.isEmpty ? .never : .weekly(Array(weekdays))
    }

    @available(iOS 26.0, *)
    private static func configuration(
        schedule: Alarm.Schedule?, title: String, timer: TimeInterval?
    ) -> AlarmManager.AlarmConfiguration<DeviceAlarmMetadata> {
        let phrase = LocalizedStringResource(stringLiteral: title)
        let stop = AlarmButton(
            text: LocalizedStringResource(stringLiteral: "Stop"),
            textColor: .white,
            systemImageName: "stop.fill")

        let alert: AlarmPresentation.Alert
        if #available(iOS 26.1, *) {
            alert = AlarmPresentation.Alert(title: phrase)
        } else {
            alert = AlarmPresentation.Alert(title: phrase, stopButton: stop)
        }

        var presentation = AlarmPresentation(alert: alert)
        if timer != nil {
            presentation.countdown = AlarmPresentation.Countdown(title: phrase)
            presentation.paused = AlarmPresentation.Paused(
                title: LocalizedStringResource(stringLiteral: "Paused"),
                resumeButton: AlarmButton(
                    text: LocalizedStringResource(stringLiteral: "Resume"),
                    textColor: .white,
                    systemImageName: "play.fill"))
        }

        let attributes = AlarmAttributes(
            presentation: presentation,
            metadata: DeviceAlarmMetadata(title: title),
            tintColor: .accentColor)

        if let timer {
            return AlarmManager.AlarmConfiguration.timer(duration: timer, attributes: attributes)
        }
        return AlarmManager.AlarmConfiguration.alarm(schedule: schedule, attributes: attributes)
    }
}

/// What the alarm's Live Activity carries beside its presentation. It has to
/// be `Codable` and `Hashable`; the text is not read back by the app.
@available(iOS 26.0, *)
struct DeviceAlarmMetadata: AlarmMetadata {
    let title: String
}
