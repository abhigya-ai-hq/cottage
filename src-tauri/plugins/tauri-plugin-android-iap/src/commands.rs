use crate::{
    mobile,
    models::{valid_product_id, PurchaseOutcome, PurchasesReply},
};
use tauri::{command, AppHandle, Runtime};

#[command]
pub async fn purchase<R: Runtime>(
    _app: AppHandle<R>,
    product_id: String,
) -> Result<PurchaseOutcome, String> {
    if !valid_product_id(&product_id) {
        return Err(mobile::ERR_INVALID_REQUEST.to_string());
    }
    mobile::purchase(product_id).await
}

#[command]
pub async fn query_purchases<R: Runtime>(_app: AppHandle<R>) -> Result<PurchasesReply, String> {
    mobile::query_purchases().await
}
