import EventKit
import Foundation

/// The calendar through `EKEventStore`.
///
/// A write goes through the same prompt a read does, and `created` is true only
/// after `store.save` has returned without an error. Nothing is uploaded: the
/// event lands in the calendar the user already has.
extension DeviceActionsPlugin {
    func createEvent(_ args: DeviceActionArgs) async throws -> CalendarWriteResult {
        let title = try args.requiredString("title", "A calendar event needs a title.")
        let start = try args.requiredDate(
            "start", "A calendar event needs a start time.")
        let end = try args.date("end", "The end time is not a timestamp with an offset.")
            ?? start.addingTimeInterval(3_600)
        guard end >= start else {
            throw DeviceActionFailure.invalid("The event ends before it starts.")
        }

        try await authorizeCalendar()

        let store = EKEventStore()
        let event = EKEvent(eventStore: store)
        event.title = title
        event.startDate = start
        event.endDate = end
        event.isAllDay = args.bool("allDay") ?? false
        event.location = args.string("location")
        event.notes = args.text("notes")
        guard let calendar = store.defaultCalendarForNewEvents else {
            // A device with no writable calendar is a declared absence, not an
            // OS failure.
            throw DeviceActionFailure.unavailable("This device has no calendar to write to.")
        }
        event.calendar = calendar

        do {
            try store.save(event, span: .thisEvent, commit: true)
        } catch {
            throw DeviceActionFailure.failed("The calendar refused the event.")
        }
        return CalendarWriteResult(created: true, id: event.eventIdentifier)
    }

    func readAgenda(_ args: DeviceActionArgs) async throws -> AgendaResult {
        let days = try args.range("days", 1...60, "The agenda reads 1 to 60 days.")

        try await authorizeCalendar()

        let store = EKEventStore()
        let now = Date()
        guard let until = Calendar.current.date(byAdding: .day, value: days, to: now) else {
            throw DeviceActionFailure.invalid("The agenda window is not a date range.")
        }
        let predicate = store.predicateForEvents(withStart: now, end: until, calendars: nil)
        let events = store.events(matching: predicate).sorted { $0.startDate < $1.startDate }

        let rows = events.map { event in
            AgendaEvent(
                id: event.eventIdentifier ?? "",
                title: event.title ?? "",
                start: DeviceActionDate.string(event.startDate),
                end: DeviceActionDate.string(event.endDate),
                allDay: event.isAllDay,
                location: event.location)
        }
        return AgendaResult(events: rows)
    }

    /// Full access covers the write and the read; below iOS 17 the one legacy
    /// prompt did both. A grant of write-only would leave no calendar to name
    /// on an event and no agenda to read, so it is refused rather than half
    /// honoured.
    private func authorizeCalendar() async throws {
        let store = EKEventStore()
        if #available(iOS 17.0, *) {
            switch EKEventStore.authorizationStatus(for: .event) {
            case .fullAccess:
                return
            case .notDetermined:
                let granted: Bool
                do {
                    granted = try await store.requestFullAccessToEvents()
                } catch {
                    throw DeviceActionFailure.failed("The calendar prompt could not be shown.")
                }
                guard granted else { throw Self.calendarRefusal }
            default:
                throw Self.calendarRefusal
            }
            return
        }

        switch EKEventStore.authorizationStatus(for: .event) {
        case .authorized:
            return
        case .notDetermined:
            let granted = await withCheckedContinuation {
                (continuation: CheckedContinuation<Bool, Never>) in
                store.requestAccess(to: .event) { granted, _ in
                    continuation.resume(returning: granted)
                }
            }
            guard granted else { throw Self.calendarRefusal }
        default:
            throw Self.calendarRefusal
        }
    }

    private static var calendarRefusal: DeviceActionFailure {
        // iOS 16 has no "full access" wording, so the message names the
        // setting rather than the prompt.
        DeviceActionFailure.permissionDenied(
            "Full calendar access is not allowed for Cottage. Allow it in Settings to add or read events.")
    }
}

struct CalendarWriteResult: Encodable {
    let created: Bool
    let id: String?
}

struct AgendaEvent: Encodable {
    let id: String
    let title: String
    let start: String
    let end: String
    let allDay: Bool
    let location: String?
}

struct AgendaResult: Encodable {
    let events: [AgendaEvent]
}
