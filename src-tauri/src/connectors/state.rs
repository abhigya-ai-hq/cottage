//! The app-wide connector session, behind the managed state.
//!
//! `ConnectorSession` is owned, not shared: one caller opens it, refreshes it
//! when accounts change, and hands the registry to the agent. This type is
//! that owner for the running app, so the command surface and the agent read
//! the same connectors instead of each building their own.
//!
//! The token store stays on the device. Nothing here logs a credential.

use std::sync::{Mutex, MutexGuard};

use super::connector::ConnectorRegistry;
use super::session::{ConnectorSession, ConnectorStatus};
use super::types::ConnectorError;
use super::vault::{default_backend, AccountKey, AppCredentials, SecretBackend, VaultEntry};

/// The connectors available for this run of the app.
pub struct ConnectorState {
    session: Mutex<ConnectorSession>,
    online_pass: tokio::sync::Mutex<()>,
}

impl ConnectorState {
    /// Opens the state over the platform credential store.
    pub fn new() -> Self {
        Self::with_backend(Box::new(default_backend()))
    }

    /// Opens the state over a supplied backend, for tests.
    pub fn with_backend(backend: Box<dyn SecretBackend + Send + Sync>) -> Self {
        Self {
            session: Mutex::new(ConnectorSession::with_backend(backend)),
            online_pass: tokio::sync::Mutex::new(()),
        }
    }

    /// Rebuilds the registry from the saved accounts.
    pub fn refresh(&self) -> Result<Vec<ConnectorStatus>, ConnectorError> {
        self.session().refresh()
    }

    /// Renews expired accounts, then rebuilds the registry.
    ///
    /// The network pass runs without the session lock, so a connector call is
    /// not blocked behind a provider. The list command uses this; the launch
    /// pass uses it in the background.
    pub async fn refresh_online(&self) -> Result<Vec<ConnectorStatus>, ConnectorError> {
        let http = super::auth::ReqwestClient::new()?;
        self.refresh_online_with(&http).await
    }

    /// The renewal pass over an injected HTTP client, for tests.
    pub async fn refresh_online_with<H: super::auth::HttpClient>(
        &self,
        http: &H,
    ) -> Result<Vec<ConnectorStatus>, ConnectorError> {
        let _pass = self.online_pass.lock().await;
        let accounts = self.session().expired_accounts()?;
        if accounts.is_empty() {
            return self.refresh();
        }

        let renewed = ConnectorSession::renew_expired(http, accounts).await;
        self.session().apply_renewals(renewed)?;
        self.refresh()
    }

    /// The connectors built by the last refresh.
    pub fn registry(&self) -> ConnectorRegistry {
        self.session().registry().clone()
    }

    /// Forgets one account.
    pub fn disconnect(&self, provider: &str, account_id: &str) -> Result<(), ConnectorError> {
        self.session().disconnect(provider, account_id)
    }

    /// Saves one account's credentials and indexes the account.
    ///
    /// The connect flow uses this; a later refresh turns the account into a
    /// connector.
    pub fn store(
        &self,
        provider: &str,
        account_id: &str,
        entry: &VaultEntry,
    ) -> Result<(), ConnectorError> {
        self.session().store(
            &AccountKey {
                provider: provider.to_string(),
                account_id: account_id.to_string(),
            },
            entry,
        )
    }

    /// Reads the stored OAuth app credentials for a provider.
    pub fn load_app_credentials(
        &self,
        provider: &str,
    ) -> Result<Option<AppCredentials>, ConnectorError> {
        self.session().load_app_credentials(provider)
    }

    /// Stores user-supplied OAuth app credentials for a provider.
    pub fn store_app_credentials(
        &self,
        provider: &str,
        credentials: &AppCredentials,
    ) -> Result<(), ConnectorError> {
        self.session().store_app_credentials(provider, credentials)
    }

    /// Removes stored OAuth app credentials for a provider.
    pub fn remove_app_credentials(&self, provider: &str) -> Result<(), ConnectorError> {
        self.session().remove_app_credentials(provider)
    }

    /// Forgets every saved account of `provider` except `keep_account_id`.
    ///
    /// One connector exists per provider, so an account left behind by an
    /// earlier sign-in is not a second connection: it is a duplicate row with
    /// no way to tell the two apart.
    pub fn forget_other_accounts(
        &self,
        provider: &str,
        keep_account_id: &str,
    ) -> Result<(), ConnectorError> {
        let session = self.session();
        for key in session.account_keys()? {
            if key.provider == provider && key.account_id != keep_account_id {
                session.forget_account(provider, &key.account_id)?;
            }
        }
        Ok(())
    }

    /// A panic while the lock was held must not brick every later connector
    /// call, so a poisoned lock is taken back instead of refused.
    fn session(&self) -> MutexGuard<'_, ConnectorSession> {
        self.session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for ConnectorState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::vault::{
        AccountKey, MemoryBackend, ToolCacheState, VaultEntry, INDEX_ENTRY,
    };
    use serde_json::json;

    fn empty_state() -> ConnectorState {
        ConnectorState::with_backend(Box::new(MemoryBackend::new()))
    }

    /// A backend that already holds one saved account, as a connect would leave
    /// it.
    fn seeded_state() -> ConnectorState {
        let backend = MemoryBackend::new();
        let key = AccountKey {
            provider: "github".to_string(),
            account_id: "acct-1".to_string(),
        };
        let entry = VaultEntry {
            access_token: "token-value".to_string(),
            refresh_token: None,
            expires_at_ms: None,
            scopes: Vec::new(),
            token_url: None,
            client_id: None,
            account_label: None,
            tool_cache: None,
            tool_cache_state: ToolCacheState::Unknown,
        };
        backend
            .set(
                INDEX_ENTRY,
                &json!([{ "provider": "github", "accountId": "acct-1" }]).to_string(),
            )
            .expect("seed the index");
        backend
            .set(
                &key.entry_name(),
                &serde_json::to_string(&entry).expect("encode the entry"),
            )
            .expect("seed the account");

        ConnectorState::with_backend(Box::new(backend))
    }

    #[test]
    fn no_saved_account_registers_no_connector() {
        let state = empty_state();

        assert!(state.registry().is_empty());
        assert_eq!(state.refresh().expect("refresh succeeds"), Vec::new());
        assert!(state.registry().is_empty());
    }

    #[test]
    fn a_saved_account_becomes_a_connector_after_refresh() {
        let state = seeded_state();

        let statuses = state.refresh().expect("refresh succeeds");
        assert_eq!(statuses.len(), 1);
        assert!(!state.registry().is_empty());
        assert!(state.registry().get("github").is_some());
    }

    #[test]
    fn disconnect_removes_the_connector_and_the_account() {
        let state = seeded_state();
        state.refresh().expect("refresh succeeds");

        state
            .disconnect("github", "acct-1")
            .expect("disconnect succeeds");

        assert!(state.registry().is_empty());
        assert_eq!(state.refresh().expect("refresh succeeds"), Vec::new());
    }

    struct FakeHttp;

    impl crate::connectors::auth::HttpClient for FakeHttp {
        fn post_form<'a>(
            &'a self,
            _url: &'a str,
            _form: &'a [(String, String)],
        ) -> crate::connectors::auth::HttpResponse<'a> {
            Box::pin(async {
                Ok((
                    200,
                    r#"{"access_token":"new","expires_in":3600}"#.to_string(),
                ))
            })
        }

        fn post_form_basic<'a>(
            &'a self,
            _url: &'a str,
            _client_id: &'a str,
            _client_secret: &'a str,
            _form: &'a [(String, String)],
        ) -> crate::connectors::auth::HttpResponse<'a> {
            Box::pin(async {
                Ok((
                    200,
                    r#"{"access_token":"new","expires_in":3600}"#.to_string(),
                ))
            })
        }

        fn post_json<'a>(
            &'a self,
            _url: &'a str,
            _body: serde_json::Value,
        ) -> crate::connectors::auth::HttpResponse<'a> {
            Box::pin(async { Err(ConnectorError::Transport("unused".to_string())) })
        }
    }

    #[test]
    fn disconnect_removes_stored_app_credentials() {
        let state = empty_state();
        let credentials = AppCredentials {
            client_id: "slack-app-id".to_string(),
            client_secret: "slack-app-secret".to_string(),
        };
        state
            .store_app_credentials("slack", &credentials)
            .expect("store creds");
        assert_eq!(
            state.load_app_credentials("slack").expect("load creds"),
            Some(credentials)
        );

        state
            .disconnect("slack", "acct-1")
            .expect("disconnect failed");

        assert_eq!(
            state.load_app_credentials("slack").expect("load creds"),
            None
        );
    }

    #[tokio::test]
    async fn an_expired_account_is_renewed_before_the_registry_is_built() {
        let state = empty_state();
        let entry = VaultEntry {
            access_token: "old".to_string(),
            refresh_token: Some("refresh".to_string()),
            expires_at_ms: Some(1),
            scopes: Vec::new(),
            token_url: Some("https://zoom.us/oauth/token".to_string()),
            client_id: Some("stored-client".to_string()),
            account_label: None,
            tool_cache: None,
            tool_cache_state: ToolCacheState::Unknown,
        };
        state.store("zoom", "acct-1", &entry).expect("store");
        state
            .store_app_credentials(
                "zoom",
                &AppCredentials {
                    client_id: "zoom-app-id".to_string(),
                    client_secret: "zoom-app-secret".to_string(),
                },
            )
            .expect("store app credentials");

        let statuses = state
            .refresh_online_with(&FakeHttp)
            .await
            .expect("refresh succeeds");

        assert!(matches!(
            statuses.as_slice(),
            [ConnectorStatus::Ready { provider, .. }] if provider == "zoom"
        ));
        assert!(state.registry().get("zoom").is_some());
    }
}
