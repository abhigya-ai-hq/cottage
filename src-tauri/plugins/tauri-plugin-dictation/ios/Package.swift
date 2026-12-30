// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "tauri-plugin-dictation",
    platforms: [.iOS(.v16)],
    products: [.library(name: "tauri-plugin-dictation", type: .static, targets: ["tauri-plugin-dictation"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "tauri-plugin-dictation", dependencies: [.byName(name: "Tauri")], path: "Sources")
    ]
)
