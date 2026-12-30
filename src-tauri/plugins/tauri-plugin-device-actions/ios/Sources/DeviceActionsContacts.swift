import Contacts
import Foundation

/// Contacts read through `CNContactStore`.
///
/// The address book is asked for only when the user asks for a contact. A query
/// matches on a name, a phone number or an email address, and a row carries the
/// numbers and addresses the user chose to store. Nothing leaves the device.
extension DeviceActionsPlugin {
    func findContacts(_ args: DeviceActionArgs) async throws -> ContactsResult {
        let query = try args.requiredString("query", "A contact search needs a query.")
        let limit = min(max(args.int("limit") ?? 5, 1), 20)

        try await authorizeContacts()

        // The address book can be walked only synchronously, so it is walked off
        // the main actor: the WebView and the bridge keep running while the
        // fetch happens, and the rows come back to the main actor here.
        let rows: [ContactRow] = try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<[ContactRow], Error>) in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    continuation.resume(returning: try Self.matchContacts(query, limit: limit))
                } catch {
                    continuation.resume(throwing: DeviceActionFailure.failed(
                        "The address book could not be read."))
                }
            }
        }
        return ContactsResult(contacts: rows)
    }

    /// Synchronous on purpose: it runs on a background queue, never on the main
    /// actor. A query matches a name, a phone number or an email address.
    private nonisolated static func matchContacts(_ query: String, limit: Int) throws
        -> [ContactRow]
    {
        let store = CNContactStore()
        let keys: [CNKeyDescriptor] = [
            CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
            CNContactIdentifierKey as CNKeyDescriptor,
            CNContactOrganizationNameKey as CNKeyDescriptor,
            CNContactNicknameKey as CNKeyDescriptor,
            CNContactPhoneNumbersKey as CNKeyDescriptor,
            CNContactEmailAddressesKey as CNKeyDescriptor,
        ]
        let request = CNContactFetchRequest(keysToFetch: keys)

        let needle = query.lowercased()
        let digits = query.filter(\.isNumber)
        var rows: [ContactRow] = []

        try store.enumerateContacts(with: request) { contact, stop in
            let name = Self.displayName(for: contact)
            let numbers = contact.phoneNumbers.map { $0.value.stringValue }
            let emails = contact.emailAddresses.map { $0.value as String }

            let matchesName = name.lowercased().contains(needle)
            let matchesNumber =
                !digits.isEmpty
                && numbers.contains { $0.filter(\.isNumber).contains(digits) }
            let matchesEmail = emails.contains { $0.lowercased().contains(needle) }
            guard matchesName || matchesNumber || matchesEmail else { return }

            rows.append(
                ContactRow(
                    id: contact.identifier,
                    name: name,
                    numbers: numbers,
                    emails: emails))
            if rows.count >= limit { stop.pointee = true }
        }

        return rows
    }

    /// The prompt appears the first time a contact is looked up, never at
    /// launch. A refusal is `permission-denied`, which the feature answers with
    /// the Settings route rather than asking again in a loop.
    private func authorizeContacts() async throws {
        let store = CNContactStore()
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized:
            return
        case .notDetermined:
            let granted = await withCheckedContinuation {
                (continuation: CheckedContinuation<Bool, Never>) in
                store.requestAccess(for: .contacts) { granted, _ in
                    continuation.resume(returning: granted)
                }
            }
            guard granted else {
                throw DeviceActionFailure.permissionDenied(
                    "Contacts are not allowed for Cottage. Allow them in Settings to look one up.")
            }
        default:
            throw DeviceActionFailure.permissionDenied(
                "Contacts are not allowed for Cottage. Allow them in Settings to look one up.")
        }
    }

    /// A name to show in a reply: the full name, else the organisation, else
    /// the nickname, else the row is still returned so it can be chosen. It
    /// touches no main-actor API, so the background fetch may call it.
    nonisolated private static func displayName(for contact: CNContact) -> String {
        let formatter = CNContactFormatter()
        formatter.style = .fullName
        if let name = formatter.string(from: contact), !name.isEmpty { return name }
        if !contact.organizationName.isEmpty { return contact.organizationName }
        if !contact.nickname.isEmpty { return contact.nickname }
        return "Unnamed contact"
    }
}

struct ContactRow: Encodable {
    let id: String
    let name: String
    let numbers: [String]
    let emails: [String]
}

struct ContactsResult: Encodable {
    let contacts: [ContactRow]
}
