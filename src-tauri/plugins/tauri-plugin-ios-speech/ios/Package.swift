// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "tauri-plugin-ios-speech",
    platforms: [.iOS(.v16), .macOS(.v10_15)],
    products: [.library(name: "tauri-plugin-ios-speech", type: .static, targets: ["tauri-plugin-ios-speech"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        // The settle and voice rules, free of AVFoundation and Tauri, so the
        // interleavings that strand the hands-free loop have a test that runs
        // without a device.
        .target(name: "CottageSpeechRules", path: "Sources/Rules"),
        .target(
            name: "tauri-plugin-ios-speech",
            dependencies: [.byName(name: "Tauri"), "CottageSpeechRules"],
            path: "Sources/Plugin"
        ),
        .testTarget(
            name: "SpeechRulesTests",
            dependencies: ["CottageSpeechRules"],
            path: "Tests"
        )
    ]
)
