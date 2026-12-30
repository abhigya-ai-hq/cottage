import Foundation
import UserNotifications

/// Notes the app keeps for itself, and the reminder attached to one.
///
/// The store is a JSON file in Application Support, written atomically and
/// capped at 200 notes; the oldest goes when the cap is reached. A reminder is
/// a local notification, not a calendar row, and the notification prompt is
/// asked the first time one is scheduled. A refused prompt leaves the note in
/// place: the contract says a field the platform cannot honour is ignored
/// rather than failing the whole action.
extension DeviceActionsPlugin {
    private static let noteLimit = 200

    func saveNote(_ args: DeviceActionArgs) async throws -> NoteSaveResult {
        let text = try args.requiredString("text", "A note needs text.")
        let remindAt = try args.date("remindAt", "The reminder is not a timestamp with an offset.")

        let id = UUID().uuidString
        let createdAt = DeviceActionDate.string(Date())
        var notes = try Self.readNotes()
        notes.append(
            StoredNote(
                id: id,
                text: text,
                createdAt: createdAt,
                remindAt: remindAt.map(DeviceActionDate.string)))
        // Newest last on disk; the cap drops the oldest first.
        if notes.count > Self.noteLimit {
            notes.removeFirst(notes.count - Self.noteLimit)
        }
        try Self.writeNotes(notes)

        if let remindAt, remindAt > Date() {
            // The note is kept whether or not the reminder can be shown.
            try? await Self.scheduleReminder(id: id, text: text, at: remindAt)
        }
        return NoteSaveResult(saved: true, id: id)
    }

    func listNotes(_ args: DeviceActionArgs) throws -> NoteListResult {
        let notes = try Self.readNotes()
            .sorted { $0.createdAt > $1.createdAt }
            .map { note in
                NoteRow(
                    id: note.id,
                    text: note.text,
                    createdAt: note.createdAt,
                    remindAt: note.remindAt)
            }
        return NoteListResult(notes: notes)
    }

    private static var notesURL: URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?
            .appendingPathComponent("device-notes.json")
    }

    private static func readNotes() throws -> [StoredNote] {
        guard let url = notesURL, FileManager.default.fileExists(atPath: url.path) else {
            return []
        }
        do {
            let data = try Data(contentsOf: url)
            return try JSONDecoder().decode([StoredNote].self, from: data)
        } catch {
            throw DeviceActionFailure.failed("The notes this app kept could not be read.")
        }
    }

    private static func writeNotes(_ notes: [StoredNote]) throws {
        guard let url = notesURL else {
            throw DeviceActionFailure.failed("This device has nowhere to keep a note.")
        }
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(notes)
            try data.write(to: url, options: .atomic)
        } catch {
            throw DeviceActionFailure.failed("The note could not be written.")
        }
    }

    /// Schedules one local notification. The body is the note the user wrote;
    /// nothing is logged.
    private static func scheduleReminder(id: String, text: String, at date: Date) async throws {
        let centre = UNUserNotificationCenter.current()
        var status = await centre.notificationSettings().authorizationStatus
        if status == .notDetermined {
            let granted = (try? await centre.requestAuthorization(options: [.alert, .sound]))
                ?? false
            status = granted ? .authorized : .denied
        }
        guard status == .authorized || status == .provisional else { return }

        let content = UNMutableNotificationContent()
        content.title = "Cottage reminder"
        content.body = String(text.prefix(200))
        content.sound = .default

        let components = Calendar.current.dateComponents(
            [.year, .month, .day, .hour, .minute], from: date)
        let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: false)
        let request = UNNotificationRequest(
            identifier: "note-\(id)", content: content, trigger: trigger)
        try await centre.add(request)
    }
}

/// One note on disk. `remindAt` is the ISO 8601 timestamp the caller sent.
private struct StoredNote: Codable {
    let id: String
    let text: String
    let createdAt: String
    let remindAt: String?
}

struct NoteSaveResult: Encodable {
    let saved: Bool
    let id: String
}

struct NoteRow: Encodable {
    let id: String
    let text: String
    let createdAt: String
    let remindAt: String?
}

struct NoteListResult: Encodable {
    let notes: [NoteRow]
}
