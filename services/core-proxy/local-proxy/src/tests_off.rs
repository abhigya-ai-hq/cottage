//! Minimal construction tests for the static-key build.

use cottage_protocol::MODE_OFF;

use crate::modes::{AttestationPolicy as _, Policy};

#[test]
fn the_static_key_policy_names_the_off_mode() {
    let key = vec![0x24u8; cottage_protocol::X25519_KEY_LEN];
    let policy = crate::modes::off::OffPolicy::new(&key).expect("policy");
    assert_eq!(policy.mode(), MODE_OFF);
    let boxed = Policy::boxed(Box::new(policy));
    assert_eq!(boxed.mode(), MODE_OFF);
}

#[test]
fn a_short_static_key_is_refused() {
    assert!(crate::modes::off::OffPolicy::new(&[0u8; 31]).is_err());
}

#[test]
fn the_environment_key_must_be_present() {
    // `from_env` is what the binary uses in this mode; an unset variable must
    // stop startup rather than fall back to no verification.
    let saved = std::env::var_os("COTTAGE_OFF_PUBLIC_KEY");
    std::env::remove_var("COTTAGE_OFF_PUBLIC_KEY");
    let result = crate::modes::off::OffPolicy::from_env();
    match saved {
        Some(value) => std::env::set_var("COTTAGE_OFF_PUBLIC_KEY", value),
        None => std::env::remove_var("COTTAGE_OFF_PUBLIC_KEY"),
    }
    assert!(result.is_err());
}
