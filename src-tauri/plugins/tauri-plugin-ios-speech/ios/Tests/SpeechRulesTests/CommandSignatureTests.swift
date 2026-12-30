import XCTest

/// Tauri invokes a plugin command through `…:completionHandler:` and casts the
/// completion block to `@convention(block) (NSError?) -> Void` before calling
/// the IMP directly (`tauri-2.13.0/mobile/ios-api/Sources/Tauri/Tauri.swift`).
/// Swift exports that block as `(NSError?) -> Void` only when the command is
/// `async throws`; a non-throwing `async` command exports `(void) -> Void`, and
/// Tauri then calls it with an argument — a process abort on every call.
///
/// The plugin target cannot be linked in this test module (it imports
/// AVFoundation and Tauri for iOS), so the rule is checked against the source.
/// It fails against a command that is `async` without `throws`.
final class CommandSignatureTests: XCTestCase {
    private func pluginSource() throws -> String {
        // Tests/SpeechRulesTests/<this file> → the package's `ios` directory.
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let source = packageRoot.appendingPathComponent("Sources/Plugin/SpeechPlugin.swift")
        return try String(contentsOf: source, encoding: .utf8)
    }

    func testEveryCommandIsAsyncThrows() throws {
        let lines = try pluginSource().components(separatedBy: "\n")
        let commands = lines.filter { $0.contains("@objc func ") }

        XCTAssertFalse(commands.isEmpty, "no plugin commands found to check")
        for line in commands {
            XCTAssertTrue(
                line.contains(" async"),
                "a plugin command must be async so it hops to the main actor: \(line)"
            )
            XCTAssertTrue(
                line.contains("throws"),
                "a plugin command must throw so Tauri's completion signature matches: \(line)"
            )
        }

        // The three commands the renderer calls, each through that dispatcher.
        for name in ["speechAvailable", "speechSpeak", "speechStop"] {
            XCTAssertTrue(
                commands.contains { $0.contains("func \(name)(") },
                "\(name) is missing from the plugin"
            )
        }
    }
}
