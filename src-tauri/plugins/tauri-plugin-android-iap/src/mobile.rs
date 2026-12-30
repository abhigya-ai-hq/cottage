//! Rust handle to the Kotlin Google Play Billing plugin.
//!
//! `run_mobile_plugin_async` waits for the native response. A purchase waits
//! for the Play purchase sheet and the purchases-updated callback, so it gets
//! a generous bound; a query only covers a Play service round trip. Late native
//! responses after a timeout are dropped safely by Tauri's response handler.
//! Rejections map to fixed codes only; native messages and payloads are never
//! logged or forwarded.

use serde::de::DeserializeOwned;
use std::{sync::OnceLock, time::Duration};
use tauri::{
    plugin::{mobile::PluginInvokeError, PluginHandle},
    Wry,
};

/// The purchase sheet can stay open while the user completes payment.
const PURCHASE_TIMEOUT: Duration = Duration::from_secs(600);
/// A Play service query should finish quickly; this only bounds a wedge.
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);

pub const ERR_INVALID_REQUEST: &str = "invalid_request";
pub const ERR_UNAVAILABLE: &str = "unavailable";
pub const ERR_PRODUCT_UNAVAILABLE: &str = "product-unavailable";
pub const ERR_PURCHASE_FAILED: &str = "purchase-failed";
pub const ERR_PURCHASE_IN_PROGRESS: &str = "purchase-in-progress";
pub const ERR_QUERY_FAILED: &str = "query-failed";

/// Set once by the plugin's `setup`. There is no fallback native path.
static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

fn handle() -> Result<&'static PluginHandle<Wry>, String> {
    HANDLE.get().ok_or_else(|| ERR_UNAVAILABLE.to_string())
}

/// Maps a native rejection to the fixed purchase code allowlist.
fn map_purchase_error(error: PluginInvokeError) -> String {
    match error {
        PluginInvokeError::InvokeRejected(response) => match response.code.as_deref() {
            Some(code)
                if matches!(
                    code,
                    ERR_INVALID_REQUEST
                        | ERR_UNAVAILABLE
                        | ERR_PRODUCT_UNAVAILABLE
                        | ERR_PURCHASE_FAILED
                        | ERR_PURCHASE_IN_PROGRESS
                ) =>
            {
                code.to_string()
            }
            _ => ERR_PURCHASE_FAILED.to_string(),
        },
        _ => ERR_PURCHASE_FAILED.to_string(),
    }
}

/// Maps a native rejection to the fixed query code allowlist.
fn map_query_error(error: PluginInvokeError) -> String {
    match error {
        PluginInvokeError::InvokeRejected(response) => match response.code.as_deref() {
            Some(code) if matches!(code, ERR_UNAVAILABLE | ERR_QUERY_FAILED) => code.to_string(),
            _ => ERR_QUERY_FAILED.to_string(),
        },
        _ => ERR_QUERY_FAILED.to_string(),
    }
}

async fn call<T: DeserializeOwned>(
    command: &'static str,
    payload: serde_json::Value,
    timeout: Duration,
    map_error: fn(PluginInvokeError) -> String,
) -> Result<T, String> {
    let handle = handle()?;
    match tokio::time::timeout(
        timeout,
        handle.run_mobile_plugin_async::<T>(command, payload),
    )
    .await
    {
        Ok(result) => result.map_err(map_error),
        Err(_) => Err(ERR_UNAVAILABLE.to_string()),
    }
}

pub async fn purchase(product_id: String) -> Result<crate::PurchaseOutcome, String> {
    call(
        "purchase",
        serde_json::json!({ "productId": product_id }),
        PURCHASE_TIMEOUT,
        map_purchase_error,
    )
    .await
}

pub async fn query_purchases() -> Result<crate::PurchasesReply, String> {
    call(
        "queryPurchases",
        serde_json::json!({}),
        QUERY_TIMEOUT,
        map_query_error,
    )
    .await
}
