// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "tauri-plugin-device-actions",
    platforms: [.iOS(.v16)],
    products: [.library(name: "tauri-plugin-device-actions", type: .static, targets: ["tauri-plugin-device-actions"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "tauri-plugin-device-actions", dependencies: [.byName(name: "Tauri")], path: "Sources"),
        .testTarget(
            name: "DeviceActionsTests",
            dependencies: [.byName(name: "tauri-plugin-device-actions")],
            path: "Tests"),
    ]
)
