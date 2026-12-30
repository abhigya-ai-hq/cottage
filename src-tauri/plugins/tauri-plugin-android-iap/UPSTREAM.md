# Tauri plugin scaffolding

The Rust plugin registration, build script, permission declaration, Android
Gradle module, and Kotlin plugin class follow the Tauri 2 plugin template and
the other Android plugins in this repository (`tauri-plugin-android-token-store`
and `tauri-plugin-android-tts`). Tauri is licensed Apache-2.0 OR MIT; the MIT
text is reproduced in `LICENSE`.

The `BillingPlugin` Google Play Billing flow, the command surface, and the JSON
contract are Cottage-owned. This crate bridges Google Play Billing Library
subscriptions only; it has no backend code, credentials, or acknowledgement
logic. The backend verifies and acknowledges purchases. Never log a purchase
token, order ID, or account identifier.
