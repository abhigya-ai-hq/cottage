use serde::{Deserialize, Serialize};

/// Maximum accepted product identifier length, matching Google Play's bound
/// with headroom for catalog naming.
#[cfg(any(test, target_os = "android"))]
const MAX_PRODUCT_ID_CHARS: usize = 128;

/// A Google Play purchase result. Intentionally no `Debug`: a success carries
/// the purchase token and must not be logged.
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PurchaseOutcome {
    Success {
        #[serde(rename = "productId")]
        product_id: String,
        #[serde(rename = "purchaseToken")]
        purchase_token: String,
    },
    Pending,
    Cancelled,
}

/// Intentionally no `Debug`: entries carry purchase tokens.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchasesReply {
    pub purchases: Vec<Purchase>,
}

/// One owned subscription returned by `queryPurchasesAsync`.
/// Intentionally no `Debug`: it carries the purchase token.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Purchase {
    pub product_id: String,
    pub purchase_token: String,
    pub purchase_state: PurchaseState,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PurchaseState {
    Purchased,
    Pending,
}

/// A product identifier is a non-empty bounded token of ASCII letters,
/// digits, `_`, `.` or `-`. Anything else is rejected before native code.
#[cfg(any(test, target_os = "android"))]
pub(crate) fn valid_product_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_PRODUCT_ID_CHARS
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn purchase_success_serializes_exact_camel_case_shape() {
        let outcome = PurchaseOutcome::Success {
            product_id: "cottage.pro.monthly".into(),
            purchase_token: "token-fixture".into(),
        };
        assert_eq!(
            serde_json::to_value(&outcome).unwrap(),
            serde_json::json!({
                "status": "success",
                "productId": "cottage.pro.monthly",
                "purchaseToken": "token-fixture"
            })
        );
        let round_trip: PurchaseOutcome = serde_json::from_value(serde_json::json!({
            "status": "success",
            "productId": "cottage.pro.monthly",
            "purchaseToken": "token-fixture"
        }))
        .unwrap();
        match round_trip {
            PurchaseOutcome::Success {
                product_id,
                purchase_token,
            } => {
                assert_eq!(product_id, "cottage.pro.monthly");
                assert_eq!(purchase_token, "token-fixture");
            }
            _ => panic!("expected success"),
        }
    }

    #[test]
    fn pending_and_cancelled_serialize_without_payload() {
        for (outcome, status) in [
            (PurchaseOutcome::Pending, "pending"),
            (PurchaseOutcome::Cancelled, "cancelled"),
        ] {
            assert_eq!(
                serde_json::to_value(&outcome).unwrap(),
                serde_json::json!({ "status": status })
            );
            let parsed: PurchaseOutcome =
                serde_json::from_value(serde_json::json!({ "status": status })).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap()["status"], status);
        }
    }

    #[test]
    fn purchase_outcome_rejects_unknown_status_and_missing_tokens() {
        assert!(
            serde_json::from_value::<PurchaseOutcome>(serde_json::json!({
                "status": "unknown"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<PurchaseOutcome>(serde_json::json!({
                "status": "success",
                "productId": "cottage.pro.monthly"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<PurchaseOutcome>(serde_json::json!({
                "status": "success",
                "purchaseToken": "token-fixture"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<PurchaseOutcome>(serde_json::json!({
                "status": "success",
                "productId": "",
                "purchaseToken": ""
            }))
            .is_ok()
        );
    }

    #[test]
    fn purchases_reply_serializes_exact_camel_case_shape() {
        let reply = PurchasesReply {
            purchases: vec![
                Purchase {
                    product_id: "cottage.pro.monthly".into(),
                    purchase_token: "token-one".into(),
                    purchase_state: PurchaseState::Purchased,
                },
                Purchase {
                    product_id: "cottage.pro.yearly".into(),
                    purchase_token: "token-two".into(),
                    purchase_state: PurchaseState::Pending,
                },
            ],
        };
        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            serde_json::json!({
                "purchases": [
                    {
                        "productId": "cottage.pro.monthly",
                        "purchaseToken": "token-one",
                        "purchaseState": "purchased"
                    },
                    {
                        "productId": "cottage.pro.yearly",
                        "purchaseToken": "token-two",
                        "purchaseState": "pending"
                    }
                ]
            })
        );
    }

    #[test]
    fn purchase_state_rejects_unknown_and_missing_token() {
        assert!(serde_json::from_value::<PurchaseState>(serde_json::json!("refunded")).is_err());
        assert!(serde_json::from_value::<Purchase>(serde_json::json!({
            "productId": "cottage.pro.monthly",
            "purchaseState": "purchased"
        }))
        .is_err());
        assert!(serde_json::from_value::<Purchase>(serde_json::json!({
            "productId": "cottage.pro.monthly",
            "purchaseState": "purchased",
            "purchaseToken": "token-fixture"
        }))
        .is_ok());
    }

    #[test]
    fn product_id_validation_accepts_catalog_ids_and_rejects_bad_input() {
        for valid in ["pro", "cottage.pro.monthly", "cottage_pro-yearly", "A1"] {
            assert!(valid_product_id(valid), "rejected {valid}");
        }
        let too_long = "a".repeat(MAX_PRODUCT_ID_CHARS + 1);
        for invalid in [
            "",
            " ",
            " pro",
            "pro ",
            "pro/month",
            "pro:monthly",
            "prô",
            "pro\u{0000}",
            too_long.as_str(),
        ] {
            assert!(!valid_product_id(invalid), "accepted {invalid:?}");
        }
    }
}
