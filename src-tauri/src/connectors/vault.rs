//! Token storage for one connected account.
//!
//! Tokens never leave the device. They live in the OS credential store, keyed by
//! provider and account, and the only thing that crosses into the UI is the
//! non-secret metadata on [`VaultEntry`].

use std::fmt;

use serde::{Deserialize, Serialize};

use super::types::ConnectorError;

/// Credential service name used for every connector entry.
const SERVICE: &str = "ai.cottage.connectors";
/// Credential-store name of the account index.
///
/// The credential store is a flat namespace with no listing call, so the index
/// is the only way to find the accounts saved on this device. It holds no
/// token, only the `{provider, accountId}` pairs, and it is read at start-up.
pub(super) const INDEX_ENTRY: &str = "cottage.connectors.index";
/// Expiry tolerance, so a token that is about to lapse is refreshed early.
pub(crate) const EXPIRY_SKEW_MS: u64 = 60_000;
/// Placeholder printed instead of a token.
const REDACTED: &str = "<redacted>";
/// Credential-store prefix for user-supplied OAuth app credentials.
const APP_CREDENTIALS_PREFIX: &str = "cottage.connector.app.";

/// User-supplied OAuth app client credentials for one provider.
///
/// Stored once per provider, outside the account index. Slack and Zoom require
/// the user to bring their own app credentials; the secret is never logged.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppCredentials {
    /// Public OAuth client id.
    pub client_id: String,
    /// OAuth client secret. Never logged or serialized without redaction.
    pub client_secret: String,
}

impl fmt::Debug for AppCredentials {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AppCredentials")
            .field("client_id", &self.client_id)
            .field("client_secret", &REDACTED)
            .finish()
    }
}

/// Credential-store name for one provider's OAuth app credentials.
pub(crate) fn app_credentials_name(provider: &str) -> String {
    format!("{APP_CREDENTIALS_PREFIX}{provider}")
}

/// Relationship between a service name and an account entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountKey {
    /// Catalog identifier of the provider, such as `notion`.
    pub provider: String,
    /// Stable identifier of the connected account.
    pub account_id: String,
}

impl AccountKey {
    /// Credential-store name for this account.
    pub fn entry_name(&self) -> String {
        format!("cottage.connector.{}.{}", self.provider, self.account_id)
    }
}

/// One row of the account index.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexEntry {
    provider: String,
    account_id: String,
}

impl IndexEntry {
    fn from_key(key: &AccountKey) -> Self {
        Self {
            provider: key.provider.clone(),
            account_id: key.account_id.clone(),
        }
    }

    fn to_key(&self) -> AccountKey {
        AccountKey {
            provider: self.provider.clone(),
            account_id: self.account_id.clone(),
        }
    }
}

/// Whether a provider actually answered the tool-list request.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolCacheState {
    /// No answer was recorded: the list was never requested or it failed.
    #[default]
    Unknown,
    /// The provider returned a list, possibly empty.
    Listed,
}

impl ToolCacheState {
    fn is_unknown(&self) -> bool {
        matches!(self, Self::Unknown)
    }
}

/// Credentials and non-secret metadata for one connected account.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
    /// Bearer token used for provider calls.
    pub access_token: String,
    /// Token used to obtain a new access token.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// Wall-clock expiry in milliseconds since the epoch, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    /// Scopes the provider granted.
    pub scopes: Vec<String>,
    /// Token endpoint used to renew this grant, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_url: Option<String>,
    /// Client identifier used to renew this grant, when known. Not a secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// Human-readable account name shown in settings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    /// Cached tool list for the account, refreshed on connect.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_cache: Option<serde_json::Value>,
    /// Whether `tool_cache` is a provider answer or merely absent. Entries
    /// written before this field existed read as `Unknown` unless they carry a
    /// cached list.
    #[serde(default, skip_serializing_if = "ToolCacheState::is_unknown")]
    pub tool_cache_state: ToolCacheState,
}

impl VaultEntry {
    /// Whether the action count can be stated as a fact.
    ///
    /// A legacy entry with a cached list is known even though it predates
    /// `tool_cache_state`.
    pub fn tool_list_known(&self) -> bool {
        self.tool_cache_state == ToolCacheState::Listed || self.tool_cache.is_some()
    }
}

impl fmt::Debug for VaultEntry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("VaultEntry")
            .field("access_token", &REDACTED)
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| REDACTED),
            )
            .field("expires_at_ms", &self.expires_at_ms)
            .field("scopes", &self.scopes)
            .field("token_url", &self.token_url)
            .field("client_id", &self.client_id)
            .field("account_label", &self.account_label)
            .field("tool_cache", &self.tool_cache.as_ref().map(|_| REDACTED))
            .finish()
    }
}

/// Platform credential store.
pub trait SecretBackend: Send + Sync {
    /// Reads one secret, or `None` when it was never stored.
    fn get(&self, name: &str) -> Result<Option<String>, ConnectorError>;
    /// Writes one secret, replacing any previous value.
    fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError>;
    /// Removes one secret. Removing an absent secret succeeds.
    fn delete(&self, name: &str) -> Result<(), ConnectorError>;
}

/// OS credential store backend.
///
/// The `keyring` crate is a Windows and Linux dependency of this crate, so the
/// backend exists only on those targets. The macOS and iOS shells keep their
/// own Keychain store in `m1_auth`.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub struct KeyringBackend;

#[cfg(any(target_os = "windows", target_os = "linux"))]
impl SecretBackend for KeyringBackend {
    fn get(&self, name: &str) -> Result<Option<String>, ConnectorError> {
        let entry = keyring::Entry::new(SERVICE, name).map_err(|_| store_error())?;
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(store_error()),
        }
    }

    fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError> {
        let entry = keyring::Entry::new(SERVICE, name).map_err(|_| store_error())?;
        entry.set_password(value).map_err(|_| store_error())
    }

    fn delete(&self, name: &str) -> Result<(), ConnectorError> {
        let entry = keyring::Entry::new(SERVICE, name).map_err(|_| store_error())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(store_error()),
        }
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn store_error() -> ConnectorError {
    ConnectorError::Transport("credential store unavailable".to_string())
}

/// Keychain error with the OSStatus only; the item name and value stay out.
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn keychain_error(status: i32) -> ConnectorError {
    ConnectorError::Transport(format!("keychain error {status}"))
}

/// Apple Keychain backend.
///
/// One generic password item per connected account, in the default keychain.
/// Adds are not synchronizable, so an entry stays on the device that stored it.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub struct AppleBackend;

#[cfg(any(target_os = "macos", target_os = "ios"))]
impl SecretBackend for AppleBackend {
    fn get(&self, name: &str) -> Result<Option<String>, ConnectorError> {
        use security_framework::passwords::get_generic_password;
        use security_framework_sys::base::errSecItemNotFound;

        match get_generic_password(SERVICE, name) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| ConnectorError::Transport("keychain value is not text".to_string())),
            Err(error) if error.code() == errSecItemNotFound => Ok(None),
            Err(error) => Err(keychain_error(error.code())),
        }
    }

    fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError> {
        use security_framework::passwords::set_generic_password;

        set_generic_password(SERVICE, name, value.as_bytes())
            .map_err(|error| keychain_error(error.code()))
    }

    fn delete(&self, name: &str) -> Result<(), ConnectorError> {
        use security_framework::passwords::delete_generic_password;
        use security_framework_sys::base::errSecItemNotFound;

        match delete_generic_password(SERVICE, name) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == errSecItemNotFound => Ok(()),
            Err(error) => Err(keychain_error(error.code())),
        }
    }
}

/// Android backend.
///
/// The Kotlin store keeps one Keystore key per entry, so the account index and
/// every account entry have their own encrypted slot. A failed plugin
/// registration is reported as unavailable instead of writing a token
/// somewhere weaker.
#[cfg(target_os = "android")]
pub struct AndroidBackend;

#[cfg(target_os = "android")]
fn android_handle() -> Result<&'static tauri::plugin::PluginHandle<tauri::Wry>, ConnectorError> {
    tauri_plugin_android_token_store::handle().ok_or_else(|| {
        ConnectorError::Unsupported("connector storage is not available on this device".to_string())
    })
}

#[cfg(target_os = "android")]
fn android_store_error(error: String) -> ConnectorError {
    ConnectorError::Transport(format!("android keystore {error}"))
}

#[cfg(target_os = "android")]
impl SecretBackend for AndroidBackend {
    fn get(&self, name: &str) -> Result<Option<String>, ConnectorError> {
        tauri_plugin_android_token_store::load_named(android_handle()?, name)
            .map_err(android_store_error)
    }

    fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError> {
        tauri_plugin_android_token_store::save_named(android_handle()?, name, value)
            .map_err(android_store_error)
    }

    fn delete(&self, name: &str) -> Result<(), ConnectorError> {
        tauri_plugin_android_token_store::delete_named(android_handle()?, name)
            .map_err(android_store_error)
    }
}

/// Credential store for the target platform.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn default_backend() -> impl SecretBackend {
    AppleBackend
}

/// Credential store for the target platform.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub fn default_backend() -> impl SecretBackend {
    KeyringBackend
}

/// Credential store for the target platform.
#[cfg(target_os = "android")]
pub fn default_backend() -> impl SecretBackend {
    AndroidBackend
}

/// Boxed backends forward to the store they hold.
///
/// The session picks its backend at run time (tests supply an in-memory one), so
/// it stores the backend behind `Box<dyn SecretBackend>`.
impl SecretBackend for Box<dyn SecretBackend> {
    fn get(&self, name: &str) -> Result<Option<String>, ConnectorError> {
        (**self).get(name)
    }

    fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError> {
        (**self).set(name, value)
    }

    fn delete(&self, name: &str) -> Result<(), ConnectorError> {
        (**self).delete(name)
    }
}

/// Credential storage for connected accounts.
pub struct Vault<B: SecretBackend> {
    backend: B,
}

impl<B: SecretBackend> Vault<B> {
    /// Wraps a backend.
    pub fn new(backend: B) -> Self {
        Self { backend }
    }

    /// Reads the entry for an account.
    ///
    /// A stored value that does not decode is reported as missing credentials:
    /// the caller restarts the flow rather than guessing at partial state.
    pub fn load(&self, key: &AccountKey) -> Result<Option<VaultEntry>, ConnectorError> {
        let Some(raw) = self.backend.get(&key.entry_name())? else {
            return Ok(None);
        };
        match serde_json::from_str::<VaultEntry>(&raw) {
            Ok(entry) => Ok(Some(entry)),
            Err(_) => Err(ConnectorError::AuthRequired),
        }
    }

    /// Writes the entry for an account and adds it to the index.
    ///
    /// A token that is not indexed is a token nothing can find again, so the two
    /// writes belong to one call.
    pub fn store(&self, key: &AccountKey, entry: &VaultEntry) -> Result<(), ConnectorError> {
        let encoded = serde_json::to_string(entry)
            .map_err(|_| ConnectorError::Transport("failed to encode entry".to_string()))?;
        self.backend.set(&key.entry_name(), &encoded)?;
        self.add_key(key)
    }

    /// Removes the entry for an account. Absent entries succeed.
    ///
    /// This deletes the token only. Use [`Vault::remove_key`] to forget the
    /// account as well.
    pub fn remove(&self, key: &AccountKey) -> Result<(), ConnectorError> {
        self.backend.delete(&key.entry_name())
    }

    /// Reads the user-supplied OAuth app credentials for a provider.
    ///
    /// Missing or malformed values read as absent so the user can re-enter
    /// them without being locked out of the connect flow.
    pub fn load_app_credentials(
        &self,
        provider: &str,
    ) -> Result<Option<AppCredentials>, ConnectorError> {
        let Some(raw) = self.backend.get(&app_credentials_name(provider))? else {
            return Ok(None);
        };
        match serde_json::from_str::<AppCredentials>(&raw) {
            Ok(credentials)
                if !credentials.client_id.trim().is_empty()
                    && !credentials.client_secret.is_empty() =>
            {
                Ok(Some(credentials))
            }
            _ => Ok(None),
        }
    }

    /// Stores the user-supplied OAuth app credentials for a provider.
    ///
    /// App credentials are not account entries and never enter the account
    /// index.
    pub fn store_app_credentials(
        &self,
        provider: &str,
        credentials: &AppCredentials,
    ) -> Result<(), ConnectorError> {
        let encoded = serde_json::to_string(credentials).map_err(|_| {
            ConnectorError::Transport("failed to encode app credentials".to_string())
        })?;
        self.backend.set(&app_credentials_name(provider), &encoded)
    }

    /// Removes the user-supplied OAuth app credentials for a provider.
    pub fn remove_app_credentials(&self, provider: &str) -> Result<(), ConnectorError> {
        self.backend.delete(&app_credentials_name(provider))
    }

    /// Lists the accounts saved on this device, sorted by provider then account
    /// id.
    ///
    /// An absent index is an empty list, so a fresh install reads nothing. A row
    /// that does not decode is skipped on its own, because one bad row must not
    /// hide every account behind it, and an index that is not a JSON array reads
    /// as absent.
    pub fn list_keys(&self) -> Result<Vec<AccountKey>, ConnectorError> {
        Ok(self.read_index()?.iter().map(IndexEntry::to_key).collect())
    }

    /// Adds an account to the index. Adding a present key changes nothing.
    pub fn add_key(&self, key: &AccountKey) -> Result<(), ConnectorError> {
        let mut rows = self.read_index()?;
        let row = IndexEntry::from_key(key);
        if rows.contains(&row) {
            return Ok(());
        }

        rows.push(row);
        rows.sort_by(|left, right| {
            (&left.provider, &left.account_id).cmp(&(&right.provider, &right.account_id))
        });
        self.write_index(&rows)
    }

    /// Removes an account from the index and then deletes its token.
    ///
    /// The order is deliberate: a crash between the two writes leaves an orphan
    /// token that nothing lists, rather than an account that cannot load its
    /// credentials and cannot be forgotten.
    pub fn remove_key(&self, key: &AccountKey) -> Result<(), ConnectorError> {
        let mut rows = self.read_index()?;
        let row = IndexEntry::from_key(key);
        if rows.contains(&row) {
            rows.retain(|existing| existing != &row);
            self.write_index(&rows)?;
        }

        self.remove(key)
    }

    /// Reads the index, dropping rows that do not decode.
    fn read_index(&self) -> Result<Vec<IndexEntry>, ConnectorError> {
        let raw = match self.backend.get(INDEX_ENTRY)? {
            Some(raw) => raw,
            None => return Ok(Vec::new()),
        };
        let values = match serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
            Ok(values) => values,
            Err(_) => return Ok(Vec::new()),
        };

        Ok(values
            .iter()
            .filter_map(|value| serde_json::from_value(value.clone()).ok())
            .collect())
    }

    /// Writes the whole index.
    fn write_index(&self, rows: &[IndexEntry]) -> Result<(), ConnectorError> {
        let encoded = serde_json::to_string(rows).map_err(|_| {
            ConnectorError::Transport("failed to encode the account index".to_string())
        })?;

        self.backend.set(INDEX_ENTRY, &encoded)
    }

    /// Reports whether the entry is at or past its expiry, with a small skew.
    pub fn is_expired(&self, entry: &VaultEntry, now_ms: u64) -> bool {
        match entry.expires_at_ms {
            Some(expires_at_ms) => now_ms.saturating_add(EXPIRY_SKEW_MS) >= expires_at_ms,
            None => false,
        }
    }
}

/// In-memory backend for tests.
#[cfg(test)]
pub struct MemoryBackend {
    entries: std::sync::Mutex<std::collections::HashMap<String, String>>,
}

#[cfg(test)]
impl MemoryBackend {
    /// Empty backend.
    pub fn new() -> Self {
        Self {
            entries: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
}

#[cfg(test)]
impl SecretBackend for MemoryBackend {
    fn get(&self, name: &str) -> Result<Option<String>, ConnectorError> {
        let entries = self.entries.lock().expect("memory backend poisoned");
        Ok(entries.get(name).cloned())
    }

    fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError> {
        let mut entries = self.entries.lock().expect("memory backend poisoned");
        entries.insert(name.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, name: &str) -> Result<(), ConnectorError> {
        let mut entries = self.entries.lock().expect("memory backend poisoned");
        entries.remove(name);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> AccountKey {
        AccountKey {
            provider: "notion".to_string(),
            account_id: "acct-1".to_string(),
        }
    }

    fn entry() -> VaultEntry {
        VaultEntry {
            access_token: "access-token-value".to_string(),
            refresh_token: Some("refresh-token-value".to_string()),
            expires_at_ms: Some(1_700_000_000_000),
            scopes: vec!["read".to_string()],
            token_url: None,
            client_id: None,
            account_label: Some("Team workspace".to_string()),
            tool_cache: None,
            tool_cache_state: ToolCacheState::Unknown,
        }
    }

    #[test]
    fn entry_name_is_prefixed_by_provider_and_account() {
        assert_eq!(
            key().entry_name(),
            "cottage.connector.notion.acct-1".to_string()
        );
    }

    #[test]
    fn round_trips_through_the_memory_backend() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();
        let entry = entry();

        vault.store(&key, &entry).expect("store failed");
        assert_eq!(vault.load(&key).expect("load failed"), Some(entry));
    }

    #[test]
    fn loads_none_for_an_absent_entry() {
        let vault = Vault::new(MemoryBackend::new());
        assert_eq!(vault.load(&key()).expect("load failed"), None);
    }

    #[test]
    fn remove_is_idempotent() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();
        vault.store(&key, &entry()).expect("store failed");

        vault.remove(&key).expect("first remove failed");
        vault.remove(&key).expect("second remove failed");
        assert_eq!(vault.load(&key).expect("load failed"), None);
    }

    #[test]
    fn store_indexes_the_account() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();

        vault.store(&key, &entry()).expect("store failed");

        assert_eq!(vault.list_keys().expect("list failed"), vec![key]);
    }

    #[test]
    fn adding_the_same_key_twice_keeps_one_row() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();

        vault.add_key(&key).expect("first add failed");
        vault.add_key(&key).expect("second add failed");

        assert_eq!(vault.list_keys().expect("list failed"), vec![key]);
    }

    #[test]
    fn list_keys_is_sorted_by_provider_then_account() {
        let vault = Vault::new(MemoryBackend::new());
        let keys = [
            AccountKey {
                provider: "notion".to_string(),
                account_id: "acct-2".to_string(),
            },
            AccountKey {
                provider: "linear".to_string(),
                account_id: "acct-9".to_string(),
            },
            AccountKey {
                provider: "notion".to_string(),
                account_id: "acct-1".to_string(),
            },
        ];

        for key in keys.iter().rev() {
            vault.add_key(key).expect("add failed");
        }

        assert_eq!(
            vault.list_keys().expect("list failed"),
            vec![keys[1].clone(), keys[2].clone(), keys[0].clone()]
        );
    }

    #[test]
    fn remove_key_deletes_the_token_and_the_row() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();
        vault.store(&key, &entry()).expect("store failed");

        vault.remove_key(&key).expect("remove failed");

        assert_eq!(vault.load(&key).expect("load failed"), None);
        assert!(vault.list_keys().expect("list failed").is_empty());
        vault.remove_key(&key).expect("second remove failed");
    }

    #[test]
    fn a_malformed_index_reads_as_empty() {
        let vault = Vault::new(MemoryBackend::new());
        vault
            .backend
            .set(INDEX_ENTRY, "not json")
            .expect("set failed");

        assert!(vault.list_keys().expect("list failed").is_empty());
    }

    #[test]
    fn a_malformed_row_is_dropped_on_its_own() {
        let vault = Vault::new(MemoryBackend::new());
        vault
            .backend
            .set(
                INDEX_ENTRY,
                r#"[{"provider":"notion","accountId":"acct-1"},{"provider":7},{"accountId":"x"}]"#,
            )
            .expect("set failed");

        assert_eq!(vault.list_keys().expect("list failed"), vec![key()]);
    }

    #[test]
    fn the_index_carries_no_token() {
        let vault = Vault::new(MemoryBackend::new());
        vault.store(&key(), &entry()).expect("store failed");

        let index = vault
            .backend
            .get(INDEX_ENTRY)
            .expect("get failed")
            .expect("index missing");

        assert!(!index.contains("access-token-value"), "{index}");
        assert!(index.contains("\"accountId\""), "{index}");
    }

    #[test]
    fn undecodable_entry_requires_authentication() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();
        vault
            .backend
            .set(&key.entry_name(), "not json")
            .expect("set failed");

        assert_eq!(vault.load(&key), Err(ConnectorError::AuthRequired));
    }

    #[test]
    fn detects_an_expired_entry() {
        let vault = Vault::new(MemoryBackend::new());
        let mut entry = entry();
        let expires_at_ms = 1_700_000_000_000;
        entry.expires_at_ms = Some(expires_at_ms);

        assert!(vault.is_expired(&entry, expires_at_ms));
        assert!(vault.is_expired(&entry, expires_at_ms + 1));
    }

    #[test]
    fn treats_an_entry_inside_the_skew_as_expired() {
        let vault = Vault::new(MemoryBackend::new());
        let mut entry = entry();
        let expires_at_ms = 1_700_000_000_000;
        entry.expires_at_ms = Some(expires_at_ms);

        assert!(vault.is_expired(&entry, expires_at_ms - EXPIRY_SKEW_MS));
    }

    #[test]
    fn keeps_an_entry_without_expiry_usable() {
        let vault = Vault::new(MemoryBackend::new());
        let mut entry = entry();
        entry.expires_at_ms = None;

        assert!(!vault.is_expired(&entry, u64::MAX));
    }

    #[test]
    fn debug_redacts_tokens() {
        let printed = format!("{:?}", entry());

        assert!(printed.contains(REDACTED), "{printed}");
        assert!(!printed.contains("access-token-value"), "{printed}");
        assert!(!printed.contains("refresh-token-value"), "{printed}");
        assert!(printed.contains("Team workspace"), "{printed}");
    }

    #[test]
    fn serializes_camel_case_and_skips_absent_options() {
        let mut entry = entry();
        entry.refresh_token = None;
        entry.expires_at_ms = None;
        entry.account_label = None;

        let encoded = serde_json::to_string(&entry).expect("encode failed");
        assert!(encoded.contains("\"accessToken\""), "{encoded}");
        assert!(!encoded.contains("refreshToken"), "{encoded}");
        assert!(!encoded.contains("expiresAtMs"), "{encoded}");
        assert!(!encoded.contains("accountLabel"), "{encoded}");
        // Unknown is the default and stays out of the stored shape.
        assert!(!encoded.contains("toolCacheState"), "{encoded}");
    }

    #[test]
    fn a_listed_tool_cache_serializes_its_state() {
        let mut entry = entry();
        entry.tool_cache = Some(serde_json::json!([]));
        entry.tool_cache_state = ToolCacheState::Listed;

        let encoded = serde_json::to_string(&entry).expect("encode failed");
        assert!(
            encoded.contains("\"toolCacheState\":\"listed\""),
            "{encoded}"
        );
    }

    #[test]
    fn an_entry_written_before_the_field_reads_its_cache_as_known() {
        let legacy = serde_json::json!({
            "accessToken": "token-value",
            "scopes": [],
            "toolCache": []
        });

        let entry: VaultEntry = serde_json::from_value(legacy).expect("decode failed");
        assert_eq!(entry.tool_cache_state, ToolCacheState::Unknown);
        assert!(entry.tool_list_known());
        assert_eq!(entry.token_url, None);
        assert_eq!(entry.client_id, None);
    }

    #[test]
    fn the_vault_round_trips_an_unknown_tool_cache() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();
        vault.store(&key, &entry()).expect("store failed");

        let loaded = vault.load(&key).expect("load failed").expect("missing");
        assert_eq!(loaded.tool_cache_state, ToolCacheState::Unknown);
        assert!(!loaded.tool_list_known());
    }

    #[test]
    fn the_vault_round_trips_a_listed_empty_tool_cache() {
        let vault = Vault::new(MemoryBackend::new());
        let key = key();
        let mut entry = entry();
        entry.tool_cache = Some(serde_json::json!([]));
        entry.tool_cache_state = ToolCacheState::Listed;
        vault.store(&key, &entry).expect("store failed");

        let loaded = vault.load(&key).expect("load failed").expect("missing");
        assert_eq!(loaded.tool_cache_state, ToolCacheState::Listed);
        assert!(loaded.tool_list_known());
        assert_eq!(loaded.tool_cache, Some(serde_json::json!([])));
    }

    #[test]
    fn app_credentials_round_trip_without_entering_the_account_index() {
        let vault = Vault::new(MemoryBackend::new());
        let credentials = AppCredentials {
            client_id: "client-123".to_string(),
            client_secret: "secret-value".to_string(),
        };

        vault
            .store_app_credentials("slack", &credentials)
            .expect("store failed");
        assert_eq!(
            vault.load_app_credentials("slack").expect("load failed"),
            Some(credentials)
        );
        assert_eq!(
            vault.load_app_credentials("zoom").expect("load failed"),
            None
        );
        assert!(vault.list_keys().expect("list failed").is_empty());
        let raw = vault
            .backend
            .get(&app_credentials_name("slack"))
            .expect("get failed")
            .expect("missing");
        assert!(raw.contains("client-123"));
        assert!(!vault
            .backend
            .get(INDEX_ENTRY)
            .expect("get failed")
            .is_some_and(|index| index.contains("slack")));
    }

    #[test]
    fn app_credentials_debug_redacts_the_secret() {
        let credentials = AppCredentials {
            client_id: "client-123".to_string(),
            client_secret: "secret-value".to_string(),
        };
        let printed = format!("{credentials:?}");
        assert!(printed.contains("client-123"), "{printed}");
        assert!(printed.contains(REDACTED), "{printed}");
        assert!(!printed.contains("secret-value"), "{printed}");
    }

    #[test]
    fn app_credentials_malformed_or_missing_read_as_absent_and_remove_is_idempotent() {
        let vault = Vault::new(MemoryBackend::new());
        vault
            .backend
            .set(&app_credentials_name("zoom"), "not json")
            .expect("set failed");
        assert_eq!(vault.load_app_credentials("zoom").expect("load"), None);

        let credentials = AppCredentials {
            client_id: "client-123".to_string(),
            client_secret: "secret-value".to_string(),
        };
        vault
            .store_app_credentials("zoom", &credentials)
            .expect("store failed");
        vault
            .remove_app_credentials("zoom")
            .expect("first remove failed");
        vault
            .remove_app_credentials("zoom")
            .expect("second remove failed");
        assert_eq!(vault.load_app_credentials("zoom").expect("load"), None);
    }

    /// Writes to the real login keychain, so it stays opt-in.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    #[test]
    #[ignore = "writes to the login keychain"]
    fn apple_backend_round_trips_the_tool_cache_state() {
        use rand::Rng;

        let backend = AppleBackend;
        let name = format!(
            "cottage.connector.test.{}",
            rand::thread_rng().gen_range(0..u64::MAX)
        );
        let mut entry = entry();
        entry.tool_cache = Some(serde_json::json!([]));
        entry.tool_cache_state = ToolCacheState::Listed;
        let encoded = serde_json::to_string(&entry).expect("encode failed");

        backend.set(&name, &encoded).expect("set failed");
        let raw = backend.get(&name).expect("get failed").expect("missing");
        let loaded: VaultEntry = serde_json::from_str(&raw).expect("decode failed");
        assert_eq!(loaded.tool_cache_state, ToolCacheState::Listed);
        assert!(loaded.tool_list_known());
        assert_eq!(loaded.tool_cache, Some(serde_json::json!([])));

        backend.delete(&name).expect("delete failed");
    }

    /// Writes to the real login keychain, so it stays opt-in.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    #[test]
    #[ignore = "writes to the login keychain"]
    fn apple_backend_round_trips_a_value() {
        use rand::Rng;

        let backend = AppleBackend;
        let name = format!(
            "cottage.connector.test.{}",
            rand::thread_rng().gen_range(0..u64::MAX)
        );

        backend.set(&name, "value-1").expect("set failed");
        assert_eq!(
            backend.get(&name).expect("get failed").as_deref(),
            Some("value-1")
        );

        backend.delete(&name).expect("delete failed");
        assert_eq!(backend.get(&name).expect("get failed"), None);
        backend.delete(&name).expect("second delete failed");
    }
}
