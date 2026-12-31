//! The live connectors for this run of the app.
//!
//! The vault remembers tokens, the catalog describes providers, and the session
//! joins the two: it reads the account index, builds one connector per saved
//! account, and reports what happened to each. The registry it builds is what
//! the agent calls; nothing here touches the network, so a refresh is local and
//! cheap even at start-up.
//!
//! A session is not shared state. The caller owns it, calls [`ConnectorSession::refresh`]
//! when accounts change, and passes [`ConnectorSession::registry`] to the agent.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::auth;
use super::catalog::CatalogEntry;
use super::config::{self, AuthProfile};
use super::connector::{Connector, ConnectorFuture, ConnectorRegistry};
use super::mcpc::{self, McpClient, McpConnection};
use super::registry as catalog;
use super::types::{
    ActionEffect, AuthKind, ConnectorAction, ConnectorError, ConnectorKind, ExecCtx,
};
use super::vault::{self, AccountKey, AppCredentials, SecretBackend, Vault, VaultEntry};

/// Longest one remote call may run when the caller sets no deadline.
const DEFAULT_CALL_TIMEOUT_MS: u64 = 30_000;

/// What a refresh found for one saved account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorStatus {
    /// The account has a connector in the registry.
    #[serde(rename_all = "camelCase")]
    Ready {
        /// Catalog identifier of the provider.
        provider: String,
        /// Stable identifier of the connected account.
        account_id: String,
        /// Number of actions the connector offers now, when known.
        #[serde(skip_serializing_if = "Option::is_none")]
        actions: Option<usize>,
    },
    /// The stored credentials lapsed, so nothing was registered.
    #[serde(rename_all = "camelCase")]
    Expired {
        /// Catalog identifier of the provider.
        provider: String,
        /// Stable identifier of the connected account.
        account_id: String,
    },
    /// This build cannot reach the provider.
    #[serde(rename_all = "camelCase")]
    Unsupported {
        /// Catalog identifier of the provider.
        provider: String,
        /// Why the provider could not be connected.
        reason: String,
    },
}

/// One expired remote account that can be renewed with its stored refresh token.
pub(crate) struct ExpiredAccount {
    /// Index key for the account.
    pub key: AccountKey,
    /// Stored credentials, including the refresh material.
    pub entry: VaultEntry,
    /// Token endpoint and client identity for the refresh request.
    pub config: auth::AuthConfig,
}

/// The connectors available for the saved accounts.
pub struct ConnectorSession {
    vault: Arc<Vault<Box<dyn SecretBackend>>>,
    registry: ConnectorRegistry,
}

impl ConnectorSession {
    /// Opens a session over the platform credential store.
    pub fn open() -> Self {
        Self::with_backend(Box::new(vault::default_backend()))
    }

    /// Opens a session over a supplied backend, for tests.
    pub fn with_backend(backend: Box<dyn SecretBackend>) -> Self {
        Self {
            vault: Arc::new(Vault::new(backend)),
            registry: ConnectorRegistry::new(),
        }
    }

    /// Rebuilds the registry from the saved accounts.
    ///
    /// Returns one status per indexed account, in index order. The registry is
    /// rebuilt rather than topped up, so a refresh reflects the vault exactly: a
    /// token that disappeared cannot leave a connector behind.
    ///
    /// An account whose token is gone is dropped from the index, because nothing
    /// can be done with it and leaving it would offer a connection that never
    /// works.
    pub fn refresh(&mut self) -> Result<Vec<ConnectorStatus>, ConnectorError> {
        let keys = self.vault.list_keys()?;
        let now_ms = now_ms();
        let mut refreshed = ConnectorRegistry::new();
        let mut statuses = Vec::with_capacity(keys.len());

        for key in keys {
            let Some(stored) = self.load(&key)? else {
                continue;
            };
            let provider = key.provider.clone();
            let account_id = key.account_id.clone();
            let Some(entry) = catalog::find(&provider) else {
                statuses.push(ConnectorStatus::Unsupported {
                    provider,
                    reason: "unknown provider".to_string(),
                });
                continue;
            };

            match entry.kind {
                ConnectorKind::Native => {
                    if entry.auth == AuthKind::OAuth2 && self.vault.is_expired(&stored, now_ms) {
                        statuses.push(ConnectorStatus::Expired {
                            provider,
                            account_id,
                        });
                        continue;
                    }
                    match native_connector(entry.id, &stored.access_token) {
                        Some(connector) => {
                            let actions = connector.actions().len();
                            refreshed.insert(connector);
                            statuses.push(ConnectorStatus::Ready {
                                provider,
                                account_id,
                                actions: Some(actions),
                            });
                        }
                        // A native entry whose implementation is not in this build
                        // is reported, not hidden: the catalog may run ahead of the
                        // code that serves it.
                        None => statuses.push(ConnectorStatus::Unsupported {
                            provider,
                            reason: "this build has no native implementation for the provider"
                                .to_string(),
                        }),
                    }
                }
                ConnectorKind::Address => {
                    statuses.push(ConnectorStatus::Unsupported {
                        provider,
                        reason: "an address connector connects from a supplied address".to_string(),
                    });
                }
                ConnectorKind::RemoteMcp => {
                    if self.vault.is_expired(&stored, now_ms) {
                        statuses.push(ConnectorStatus::Expired {
                            provider,
                            account_id,
                        });
                        continue;
                    }

                    let Some(url) = entry.url else {
                        statuses.push(ConnectorStatus::Unsupported {
                            provider,
                            reason: "the catalog entry has no endpoint".to_string(),
                        });
                        continue;
                    };

                    // The stored outcome, not the cache length, decides whether
                    // the count is known. A legacy entry with a cached list is
                    // still readable as known.
                    let actions_known = stored.tool_list_known();
                    let connector = McpConnector::new(
                        entry.id,
                        url,
                        &stored.access_token,
                        stored.tool_cache.as_ref(),
                    )
                    .with_expiry(stored.expires_at_ms)
                    .with_vault(self.vault.clone(), key.clone());
                    let connector = match self.refresh_grant(entry, &stored) {
                        Some(grant) => connector.with_refresh(grant),
                        None => connector,
                    };
                    let actions = actions_known.then(|| connector.actions().len());
                    refreshed.insert(Arc::new(connector));
                    statuses.push(ConnectorStatus::Ready {
                        provider,
                        account_id,
                        actions,
                    });
                }
            }
        }

        self.registry = refreshed;
        Ok(statuses)
    }

    /// The connectors built by the last refresh.
    pub fn registry(&self) -> &ConnectorRegistry {
        &self.registry
    }

    /// Renews expired remote accounts before the registry is rebuilt.
    ///
    /// A token from Google lasts about an hour. Without this pass an expired
    /// account is reported and dropped, and the person is asked to sign in
    /// again every hour. The pass is network work, so it is separate from
    /// [`refresh`](Self::refresh), which stays local and synchronous.
    ///
    /// A grant the provider has withdrawn is cleared, so later builds do not
    /// retry it. A transport failure leaves the stored entry alone: the token
    /// may still work and the next pass can retry.
    pub async fn refresh_expired(&self) -> Result<(), ConnectorError> {
        let http = auth::ReqwestClient::new()?;
        self.refresh_expired_with(&http).await
    }

    /// The renewal pass over an injected HTTP client, for tests.
    pub async fn refresh_expired_with<H: auth::HttpClient>(
        &self,
        http: &H,
    ) -> Result<(), ConnectorError> {
        let accounts = self.expired_accounts()?;
        let renewed = Self::renew_expired(http, accounts).await;
        self.apply_renewals(renewed)
    }

    /// Reads the expired remote accounts that carry refresh material.
    ///
    /// The network pass runs without the app-wide session lock, so a slow
    /// provider cannot hold up a connector call. This snapshot is taken under
    /// the lock and the results are written back under it.
    pub(crate) fn expired_accounts(&self) -> Result<Vec<ExpiredAccount>, ConnectorError> {
        self.expired_accounts_with_env(&config::ProfileEnv::live())
    }

    /// Reads expired accounts against an explicit build profile, for tests.
    fn expired_accounts_with_env(
        &self,
        env: &config::ProfileEnv<'_>,
    ) -> Result<Vec<ExpiredAccount>, ConnectorError> {
        let now_ms = now_ms();
        let mut accounts = Vec::new();
        for key in self.vault.list_keys()? {
            let Some(stored) = self.load(&key)? else {
                continue;
            };
            if !self.vault.is_expired(&stored, now_ms) {
                continue;
            }
            let Some(entry) = catalog::find(&key.provider) else {
                continue;
            };
            // Every remote MCP account with refresh material keeps its baseline
            // renewal path, including dynamic registration. Native accounts
            // renew only when they use OAuth; API keys have no expiry refresh.
            let refreshable = match (entry.kind, entry.auth) {
                (ConnectorKind::RemoteMcp, _) | (ConnectorKind::Native, AuthKind::OAuth2) => true,
                _ => false,
            };
            if !refreshable {
                continue;
            }
            let (Some(_), Some(_), Some(_)) = (
                stored.refresh_token.as_ref(),
                stored.token_url.as_ref(),
                stored.client_id.as_ref(),
            ) else {
                continue;
            };
            let Some(config) = self.refresh_config_with_env(entry, &stored, env) else {
                continue;
            };
            accounts.push(ExpiredAccount {
                key,
                entry: stored,
                config,
            });
        }
        Ok(accounts)
    }

    /// Runs the renewal pass against explicit build values, for tests.
    #[cfg(test)]
    async fn refresh_expired_with_env<H: auth::HttpClient>(
        &self,
        http: &H,
        env: &config::ProfileEnv<'_>,
    ) -> Result<(), ConnectorError> {
        let accounts = self.expired_accounts_with_env(env)?;
        let renewed = Self::renew_expired(http, accounts).await;
        self.apply_renewals(renewed)
    }

    /// Renews the accounts and returns the entries to write back.
    ///
    /// A withdrawn grant clears the refresh token, so later builds do not
    /// retry it. A transport failure leaves the stored entry alone: the token
    /// may still work and the next pass can retry.
    pub(crate) async fn renew_expired<H: auth::HttpClient>(
        http: &H,
        accounts: Vec<ExpiredAccount>,
    ) -> Vec<(AccountKey, VaultEntry)> {
        let renewed =
            futures_util::future::join_all(accounts.into_iter().map(|mut account| async move {
                let Some(refresh_token) = account.entry.refresh_token.clone() else {
                    return None;
                };
                match auth::refresh(http, &account.config, &refresh_token).await {
                    Ok(tokens) => {
                        account.entry.access_token = tokens.access_token;
                        if tokens.refresh_token.is_some() {
                            account.entry.refresh_token = tokens.refresh_token;
                        }
                        if let Some(seconds) = tokens.expires_in {
                            account.entry.expires_at_ms =
                                Some(now_ms().saturating_add(seconds.saturating_mul(1_000)));
                        }
                        if let Some(scope) = tokens.scope {
                            account.entry.scopes =
                                scope.split_whitespace().map(str::to_string).collect();
                        }
                        Some((account.key, account.entry))
                    }
                    Err(ConnectorError::AuthExpired) => {
                        account.entry.refresh_token = None;
                        Some((account.key, account.entry))
                    }
                    Err(_) => None,
                }
            }))
            .await;
        renewed.into_iter().flatten().collect()
    }

    /// Writes renewed entries back to the vault.
    ///
    /// A failed write is logged, not returned: the old token may still work,
    /// and failing the whole list would hide every other connection.
    pub(crate) fn apply_renewals(
        &self,
        renewed: Vec<(AccountKey, VaultEntry)>,
    ) -> Result<(), ConnectorError> {
        for (key, entry) in renewed {
            if let Err(error) = self.vault.store(&key, &entry) {
                log::warn!("Could not write renewed connector credentials: {error}");
            }
        }
        Ok(())
    }

    /// Writes one account's credentials and indexes the account.
    ///
    /// The connect flow stores a token and then refreshes, so the new account
    /// becomes a connector in the same session.
    pub fn store(&self, key: &AccountKey, entry: &VaultEntry) -> Result<(), ConnectorError> {
        self.vault.store(key, entry)
    }

    /// Forgets one account.
    ///
    /// The connector leaves the registry first, so a call cannot start on it
    /// while the token is being deleted. Revoking at the provider is not part of
    /// this step: it needs the network and a provider endpoint that may not
    /// exist, so it belongs to a later lane. Until then the person revokes
    /// access at the provider and this call keeps the device honest.
    ///
    /// The registry holds one connector per provider, so the provider id alone
    /// identifies what to remove.
    pub fn disconnect(&mut self, provider: &str, account_id: &str) -> Result<(), ConnectorError> {
        self.registry.remove(provider);
        let removed_account = self.vault.remove_key(&AccountKey {
            provider: provider.to_string(),
            account_id: account_id.to_string(),
        });
        let removed_credentials = self.vault.remove_app_credentials(provider);
        removed_account?;
        removed_credentials
    }

    /// Reads the stored OAuth app credentials for a provider.
    pub fn load_app_credentials(
        &self,
        provider: &str,
    ) -> Result<Option<AppCredentials>, ConnectorError> {
        self.vault.load_app_credentials(provider)
    }

    /// Stores user-supplied OAuth app credentials for a provider.
    pub fn store_app_credentials(
        &self,
        provider: &str,
        credentials: &AppCredentials,
    ) -> Result<(), ConnectorError> {
        self.vault.store_app_credentials(provider, credentials)
    }

    /// Removes stored OAuth app credentials for a provider.
    pub fn remove_app_credentials(&self, provider: &str) -> Result<(), ConnectorError> {
        self.vault.remove_app_credentials(provider)
    }

    /// Every account saved on this device, in provider then account order.
    pub fn account_keys(&self) -> Result<Vec<AccountKey>, ConnectorError> {
        self.vault.list_keys()
    }

    /// Forgets one saved account without touching the registry.
    ///
    /// A reconnect uses this to drop the account it replaces: the registry
    /// already holds one connector per provider, so the older token would only
    /// become a second row the person cannot tell apart.
    pub fn forget_account(&self, provider: &str, account_id: &str) -> Result<(), ConnectorError> {
        self.vault.remove_key(&AccountKey {
            provider: provider.to_string(),
            account_id: account_id.to_string(),
        })
    }

    /// Builds the token-refresh config for one stored account.
    ///
    /// Google and Microsoft client identities come from the build profile;
    /// Slack and Zoom read the user's stored app credentials. A missing app
    /// credential pair means the account cannot be refreshed and is skipped.
    fn refresh_config(
        &self,
        entry: &CatalogEntry,
        stored: &VaultEntry,
    ) -> Option<auth::AuthConfig> {
        self.refresh_config_with_env(entry, stored, &config::ProfileEnv::live())
    }

    /// Builds refresh config against explicit build values, for tests.
    fn refresh_config_with_env(
        &self,
        entry: &CatalogEntry,
        stored: &VaultEntry,
        env: &config::ProfileEnv<'_>,
    ) -> Option<auth::AuthConfig> {
        let token_url = stored.token_url.clone()?;
        let profile = config::profile(entry);
        let (client_id, client_secret) = match profile {
            Some(AuthProfile::Google) => (
                config::fixed_client_id(entry, env.google_client_id, env.microsoft_client_id)?,
                config::fixed_client_secret(entry, env.google_client_secret),
            ),
            Some(AuthProfile::Microsoft) => (
                config::fixed_client_id(entry, env.google_client_id, env.microsoft_client_id)?,
                None,
            ),
            Some(AuthProfile::Slack | AuthProfile::Zoom) => {
                let credentials = self.vault.load_app_credentials(entry.id).ok().flatten()?;
                (credentials.client_id, Some(credentials.client_secret))
            }
            None => (stored.client_id.clone()?, None),
        };
        // Profile-less remote MCP entries already bound refresh tokens to their
        // endpoint before the profile table existed; keep that resource.
        let resource = profile.map_or_else(
            || entry.url.map(str::to_string),
            |profile| profile.resource_for(entry),
        );
        let mut config = auth::AuthConfig {
            token_url,
            client_id,
            client_secret,
            resource,
            ..auth::AuthConfig::default()
        };
        if let Some(profile) = profile {
            config.scope_param = profile.scope_param().to_string();
            config.scope_separator = profile.scope_separator();
            config.client_auth = profile.client_auth();
            config.token_format = profile.token_format();
        }
        Some(config)
    }

    /// Builds the in-memory refresh grant for one connected account.
    fn refresh_grant(&self, entry: &CatalogEntry, stored: &VaultEntry) -> Option<RefreshGrant> {
        let refresh_token = stored.refresh_token.clone()?;
        let _client_id = stored.client_id.clone()?;
        let config = self.refresh_config(entry, stored)?;
        Some(RefreshGrant {
            token_url: config.token_url,
            client_id: config.client_id,
            client_secret: config.client_secret,
            refresh_token,
            resource: config.resource,
            profile: config::profile(entry),
        })
    }

    /// Loads the entry for a key, dropping the key when nothing usable is stored.
    fn load(&self, key: &AccountKey) -> Result<Option<VaultEntry>, ConnectorError> {
        match self.vault.load(key) {
            Ok(Some(entry)) => Ok(Some(entry)),
            Ok(None) => {
                self.vault.remove_key(key)?;
                Ok(None)
            }
            Err(ConnectorError::AuthRequired) => {
                self.vault.remove_key(key)?;
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }
}

/// Builds the native connector for a provider id, or `None` when this build has
/// no implementation for it.
///
/// An account only reaches the native path when the catalog lists its provider
/// as [`ConnectorKind::Native`], so a native row that arrives ahead of its code
/// is reported instead of silently dropped.
fn native_connector(provider: &'static str, access_token: &str) -> Option<Arc<dyn Connector>> {
    super::native::connector(provider, access_token)
}

/// Refresh material for one connected account.
///
/// All four values are non-secret except the refresh token, which lives only
/// in the vault and this in-memory grant.
#[derive(Clone)]
pub struct RefreshGrant {
    /// Token endpoint that issues a new access token.
    pub token_url: String,
    /// Public client identity used for the refresh request.
    pub client_id: String,
    /// Installed-app secret the token endpoint requires, when any.
    pub client_secret: Option<String>,
    /// Durable grant stored in the vault.
    pub refresh_token: String,
    /// RFC 8707 resource the token is bound to, when the provider requires it.
    pub resource: Option<String>,
    /// OAuth profile that describes token request shape and encoding.
    pub profile: Option<AuthProfile>,
}

impl std::fmt::Debug for RefreshGrant {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RefreshGrant")
            .field("token_url", &self.token_url)
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "REDACTED"),
            )
            .field("refresh_token", &"REDACTED")
            .field("resource", &self.resource)
            .field("profile", &self.profile)
            .finish()
    }
}

/// The access token a connector is currently using.
struct TokenState {
    access_token: String,
    expires_at_ms: Option<u64>,
    grant: Option<RefreshGrant>,
}

/// A connector over a vendor-hosted MCP server.
///
/// The action list is whatever the vault cached at connect time. A missing
/// cache means the list was never obtained, so the count is unknown; an empty
/// cache means the provider listed zero tools. Discovery needs the network, so
/// it happens when the person connects, not when the app starts.
pub struct McpConnector {
    provider: &'static str,
    url: String,
    token: tokio::sync::Mutex<TokenState>,
    refresh_lock: tokio::sync::Mutex<()>,
    actions: Vec<ConnectorAction>,
    vault: Option<Arc<Vault<Box<dyn SecretBackend>>>>,
    account: Option<AccountKey>,
    #[cfg(test)]
    http: Option<Arc<dyn auth::HttpClient + Send + Sync>>,
}

impl McpConnector {
    /// Builds a connector from the catalog id, the endpoint, the access token,
    /// and the tool list cached for the account.
    pub fn new(
        provider: &'static str,
        url: &str,
        access_token: &str,
        tool_cache: Option<&Value>,
    ) -> Self {
        Self {
            provider,
            url: url.to_string(),
            token: tokio::sync::Mutex::new(TokenState {
                access_token: access_token.to_string(),
                expires_at_ms: None,
                grant: None,
            }),
            refresh_lock: tokio::sync::Mutex::new(()),
            actions: cached_actions(provider, tool_cache),
            vault: None,
            account: None,
            #[cfg(test)]
            http: None,
        }
    }

    /// Lets a successful renewal write the new token set back to the vault.
    pub fn with_vault(
        mut self,
        vault: Arc<Vault<Box<dyn SecretBackend>>>,
        account: AccountKey,
    ) -> Self {
        self.vault = Some(vault);
        self.account = Some(account);
        self
    }

    /// Records when the access token lapses, so a call can renew first.
    pub fn with_expiry(mut self, expires_at_ms: Option<u64>) -> Self {
        self.token.get_mut().expires_at_ms = expires_at_ms;
        self
    }

    /// Attaches the material needed to renew the access token on the device.
    pub fn with_refresh(mut self, grant: RefreshGrant) -> Self {
        self.token.get_mut().grant = Some(grant);
        self
    }

    #[cfg(test)]
    fn with_http(mut self, http: Arc<dyn auth::HttpClient + Send + Sync>) -> Self {
        self.http = Some(http);
        self
    }

    /// The token a call should use, renewing first when it has lapsed.
    pub async fn current_token(&self) -> Result<String, ConnectorError> {
        if let Some(token) = self.live_token().await {
            return Ok(token);
        }

        let _guard = self.refresh_lock.lock().await;
        if let Some(token) = self.live_token().await {
            return Ok(token);
        }
        self.refresh_locked().await
    }

    async fn live_token(&self) -> Option<String> {
        let state = self.token.lock().await;
        let expired = state
            .expires_at_ms
            .map(|expires_at_ms| now_ms().saturating_add(vault::EXPIRY_SKEW_MS) >= expires_at_ms)
            .unwrap_or(false);
        (!expired).then(|| state.access_token.clone())
    }

    /// Renews after a 401, unless another call already replaced the failed
    /// token while this one waited for the refresh lock.
    async fn refresh_after_failure(&self, failed: &str) -> Result<String, ConnectorError> {
        let _guard = self.refresh_lock.lock().await;
        {
            let state = self.token.lock().await;
            if state.access_token != failed {
                return Ok(state.access_token.clone());
            }
        }
        self.refresh_locked().await
    }

    /// Runs a refresh request. The caller holds the refresh lock.
    async fn refresh_locked(&self) -> Result<String, ConnectorError> {
        let grant = {
            let state = self.token.lock().await;
            state.grant.clone()
        }
        .ok_or(ConnectorError::AuthRequired)?;

        let mut config = auth::AuthConfig {
            token_url: grant.token_url,
            client_id: grant.client_id,
            client_secret: grant.client_secret,
            resource: grant.resource,
            ..auth::AuthConfig::default()
        };
        if let Some(profile) = grant.profile {
            config.scope_param = profile.scope_param().to_string();
            config.scope_separator = profile.scope_separator();
            config.client_auth = profile.client_auth();
            config.token_format = profile.token_format();
        }
        let http = self.http()?;
        let tokens = match auth::refresh(http.as_ref(), &config, &grant.refresh_token).await {
            Ok(tokens) => tokens,
            Err(ConnectorError::AuthExpired) => {
                self.token.lock().await.grant = None;
                self.clear_refresh_token();
                return Err(ConnectorError::AuthExpired);
            }
            Err(error) => return Err(error),
        };
        let auth::TokenSet {
            access_token,
            refresh_token,
            expires_in,
            scope,
        } = tokens;
        let mut state = self.token.lock().await;
        state.access_token = access_token.clone();
        if let Some(seconds) = expires_in {
            state.expires_at_ms = Some(now_ms().saturating_add(seconds.saturating_mul(1_000)));
        }
        if let Some(refresh_token) = refresh_token {
            if let Some(grant) = state.grant.as_mut() {
                grant.refresh_token = refresh_token;
            }
        }
        let refresh_token = state
            .grant
            .as_ref()
            .map(|grant| grant.refresh_token.clone());
        let expires_at_ms = state.expires_at_ms;
        drop(state);

        self.persist_tokens(&access_token, refresh_token, expires_at_ms, scope);
        Ok(access_token)
    }

    /// Writes a renewed token set back to the vault, when this connector has
    /// one. A failed write is logged: the call can still proceed.
    fn persist_tokens(
        &self,
        access_token: &str,
        refresh_token: Option<String>,
        expires_at_ms: Option<u64>,
        scope: Option<String>,
    ) {
        let (Some(vault), Some(account)) = (&self.vault, &self.account) else {
            return;
        };
        let Ok(Some(mut stored)) = vault.load(account) else {
            return;
        };
        stored.access_token = access_token.to_string();
        if refresh_token.is_some() {
            stored.refresh_token = refresh_token;
        }
        stored.expires_at_ms = expires_at_ms;
        if let Some(scope) = scope {
            stored.scopes = scope
                .split_whitespace()
                .map(str::to_string)
                .collect::<Vec<_>>();
        }
        if let Err(error) = vault.store(account, &stored) {
            log::warn!("Could not write renewed connector credentials: {error}");
        }
    }

    /// Clears a withdrawn refresh grant from the vault, when this connector has
    /// one. A failed write is logged: the caller still reports AuthExpired.
    fn clear_refresh_token(&self) {
        let (Some(vault), Some(account)) = (&self.vault, &self.account) else {
            return;
        };
        let Ok(Some(mut stored)) = vault.load(account) else {
            return;
        };
        if stored.refresh_token.is_none() {
            return;
        }
        stored.refresh_token = None;
        if let Err(error) = vault.store(account, &stored) {
            log::warn!("Could not clear renewed connector credentials: {error}");
        }
    }

    fn http(&self) -> Result<Arc<dyn auth::HttpClient + Send + Sync>, ConnectorError> {
        #[cfg(test)]
        {
            self.http
                .clone()
                .ok_or_else(|| ConnectorError::Transport("no test client".to_string()))
        }
        #[cfg(not(test))]
        {
            Ok(Arc::new(auth::ReqwestClient::new()?))
        }
    }

    /// Calls once with the current token and, on an auth challenge, renews and
    /// retries once. The closure receives its own token and input so a retry
    /// cannot reuse a consumed request.
    async fn call_with_retry<'a, F, Fut>(
        &'a self,
        input: Value,
        mut attempt: F,
    ) -> Result<Value, ConnectorError>
    where
        F: FnMut(String, Value) -> Fut,
        Fut: std::future::Future<Output = Result<Value, ConnectorError>> + 'a,
    {
        let token = self.current_token().await?;
        match attempt(token.clone(), input.clone()).await {
            Err(ConnectorError::AuthRequired) => {
                let renewed = self
                    .refresh_after_failure(&token)
                    .await
                    .map_err(|_| ConnectorError::AuthRequired)?;
                attempt(renewed, input).await
            }
            other => other,
        }
    }
}

impl Connector for McpConnector {
    fn id(&self) -> &'static str {
        self.provider
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        self.actions.clone()
    }

    fn execute<'a>(
        &'a self,
        context: &'a ExecCtx,
        action: &'a str,
        input: Value,
    ) -> ConnectorFuture<'a, Result<Value, ConnectorError>> {
        let timeout_ms = remaining(context.deadline_ms);

        Box::pin(async move {
            if self.provider == "loom" && !mcpc::is_loom_action(action) {
                return Err(ConnectorError::NotAllowed(
                    "only Loom tools are available on this connection".to_string(),
                ));
            }
            if self.provider == "google_cloud" {
                mcpc::google_cloud_route(action)?;
            }
            // The MCP client takes no request id, so it is logged here to keep a
            // call traceable from the agent to the transport.
            log::debug!(
                "{} call `{action}` for request {}",
                self.provider,
                context.request_id
            );
            self.call_with_retry(input.clone(), |token, input| async move {
                let connection = McpConnection {
                    url: self.url.clone(),
                    bearer: token,
                };
                McpClient::call_tool(&connection, action, input, timeout_ms).await
            })
            .await
        })
    }

    /// Reports success without contacting the server.
    ///
    /// MCP servers expose no revocation endpoint we can rely on, so disconnecting
    /// is local: the token leaves the vault and the server keeps its grant until
    /// the person revokes access at the provider.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

/// One action as the vault caches it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedAction {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    input_schema: Option<Value>,
    #[serde(default)]
    effect: Option<String>,
}

/// Reads the cached tool list, dropping rows that do not decode.
///
/// The cache is a JSON array of `{name, description, inputSchema, effect}`, as
/// written by the connect flow. A row without a name cannot be called, so it is
/// skipped on its own rather than failing the account.
fn cached_actions(provider: &str, tool_cache: Option<&Value>) -> Vec<ConnectorAction> {
    let Some(values) = tool_cache.and_then(Value::as_array) else {
        return Vec::new();
    };

    values
        .iter()
        .filter_map(|value| serde_json::from_value::<CachedAction>(value.clone()).ok())
        .filter(|row| !row.name.is_empty())
        .filter(|row| provider != "loom" || mcpc::is_loom_action(&row.name))
        .map(|row| ConnectorAction {
            name: row.name,
            description: row.description,
            input_schema: row
                .input_schema
                .filter(|schema| schema.get("type").is_some())
                .unwrap_or_else(object_schema),
            // An unrecognised effect is a write, so a cached action cannot
            // become read-only by accident.
            effect: match row.effect.as_deref() {
                Some("read") => ActionEffect::Read,
                _ => ActionEffect::Write,
            },
        })
        .collect()
}

/// Schema for an action that accepts anything.
fn object_schema() -> Value {
    json!({ "type": "object", "properties": {} })
}

/// Time left before the caller's deadline, or the default when it set none.
fn remaining(deadline_ms: u64) -> u64 {
    if deadline_ms == 0 {
        return DEFAULT_CALL_TIMEOUT_MS;
    }

    deadline_ms.saturating_sub(now_ms())
}

/// Wall-clock time in milliseconds since the epoch.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::connectors::auth::{HttpClient, HttpResponse};
    use crate::connectors::vault::{MemoryBackend, ToolCacheState, INDEX_ENTRY};

    struct FakeHttp {
        response: Result<(u16, String), ConnectorError>,
        forms: RefCell<Vec<Vec<(String, String)>>>,
        urls: RefCell<Vec<String>>,
        basic: RefCell<Vec<(String, String, String, Vec<(String, String)>)>>,
    }

    impl FakeHttp {
        fn ok(body: &str) -> Self {
            Self {
                response: Ok((200, body.to_string())),
                forms: RefCell::new(Vec::new()),
                urls: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
            }
        }

        fn status(status: u16, body: &str) -> Self {
            Self {
                response: Ok((status, body.to_string())),
                forms: RefCell::new(Vec::new()),
                urls: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
            }
        }

        fn failing() -> Self {
            Self {
                response: Err(ConnectorError::Transport("offline".to_string())),
                forms: RefCell::new(Vec::new()),
                urls: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
            }
        }
    }

    impl HttpClient for FakeHttp {
        fn post_form<'a>(&'a self, url: &'a str, form: &'a [(String, String)]) -> HttpResponse<'a> {
            self.urls.borrow_mut().push(url.to_string());
            self.forms.borrow_mut().push(form.to_vec());
            let response = self.response.clone();
            Box::pin(async move { response })
        }

        fn post_form_basic<'a>(
            &'a self,
            url: &'a str,
            client_id: &'a str,
            client_secret: &'a str,
            form: &'a [(String, String)],
        ) -> HttpResponse<'a> {
            self.basic.borrow_mut().push((
                url.to_string(),
                client_id.to_string(),
                client_secret.to_string(),
                form.to_vec(),
            ));
            let response = self.response.clone();
            Box::pin(async move { response })
        }

        fn post_json<'a>(&'a self, _url: &'a str, _body: serde_json::Value) -> HttpResponse<'a> {
            let response = self.response.clone();
            Box::pin(async move { response })
        }
    }

    const NOTION_URL: &str = "https://mcp.notion.com/mcp";

    fn key(provider: &str, account_id: &str) -> AccountKey {
        AccountKey {
            provider: provider.to_string(),
            account_id: account_id.to_string(),
        }
    }

    fn entry(tool_cache: Option<Value>) -> VaultEntry {
        let tool_cache_state = if tool_cache.is_some() {
            ToolCacheState::Listed
        } else {
            ToolCacheState::Unknown
        };
        VaultEntry {
            access_token: "access-token-value".to_string(),
            refresh_token: None,
            expires_at_ms: None,
            scopes: vec!["read".to_string()],
            token_url: None,
            client_id: None,
            account_label: None,
            tool_cache,
            tool_cache_state,
        }
    }

    fn tool_cache() -> Value {
        json!([
            {
                "name": "notion_search",
                "description": "Search pages",
                "inputSchema": { "type": "object", "properties": {} },
                "effect": "read"
            },
            { "name": "notion_create_page", "description": "Create a page" }
        ])
    }

    fn session() -> ConnectorSession {
        ConnectorSession::with_backend(Box::new(MemoryBackend::new()))
    }

    #[test]
    fn a_session_without_accounts_has_no_statuses() {
        let mut session = session();

        assert_eq!(session.refresh().expect("refresh failed"), Vec::new());
        assert!(session.registry().is_empty());
    }

    #[test]
    fn a_saved_account_becomes_a_ready_connector() {
        let mut session = session();
        let key = key("notion", "acct-1");
        session
            .vault
            .store(&key, &entry(Some(tool_cache())))
            .expect("store failed");

        let statuses = session.refresh().expect("refresh failed");

        assert_eq!(
            statuses,
            vec![ConnectorStatus::Ready {
                provider: "notion".to_string(),
                account_id: "acct-1".to_string(),
                actions: Some(2),
            }]
        );
        assert_eq!(session.registry().ids(), vec!["notion"]);
    }

    #[test]
    fn an_account_without_a_tool_cache_has_an_unknown_action_count() {
        let mut session = session();
        session
            .vault
            .store(&key("notion", "acct-1"), &entry(None))
            .expect("store failed");

        let statuses = session.refresh().expect("refresh failed");

        assert_eq!(
            statuses,
            vec![ConnectorStatus::Ready {
                provider: "notion".to_string(),
                account_id: "acct-1".to_string(),
                actions: None,
            }]
        );
        let encoded = serde_json::to_value(&statuses[0]).expect("encode failed");
        assert!(encoded["ready"].get("actions").is_none(), "{encoded}");
    }

    #[test]
    fn an_empty_tool_cache_is_a_known_zero() {
        let mut session = session();
        session
            .vault
            .store(&key("notion", "acct-1"), &entry(Some(json!([]))))
            .expect("store failed");

        let statuses = session.refresh().expect("refresh failed");

        assert_eq!(
            statuses,
            vec![ConnectorStatus::Ready {
                provider: "notion".to_string(),
                account_id: "acct-1".to_string(),
                actions: Some(0),
            }]
        );
        let encoded = serde_json::to_value(&statuses[0]).expect("encode failed");
        assert_eq!(encoded["ready"]["actions"], json!(0));
    }

    #[test]
    fn an_unknown_provider_is_unsupported() {
        let mut session = session();
        session
            .vault
            .store(&key("nosuchapp", "acct-1"), &entry(None))
            .expect("store failed");

        let statuses = session.refresh().expect("refresh failed");

        assert_eq!(
            statuses,
            vec![ConnectorStatus::Unsupported {
                provider: "nosuchapp".to_string(),
                reason: "unknown provider".to_string(),
            }]
        );
        assert!(session.registry().is_empty());
        // The account stays saved: an unknown provider is a build problem, not a
        // reason to throw the token away.
        assert_eq!(session.vault.list_keys().expect("list failed").len(), 1);
    }

    #[test]
    fn an_expired_account_is_reported_and_not_registered() {
        let mut session = session();
        let key = key("notion", "acct-1");
        let mut stored = entry(Some(tool_cache()));
        stored.expires_at_ms = Some(1);
        session.vault.store(&key, &stored).expect("store failed");

        let statuses = session.refresh().expect("refresh failed");

        assert_eq!(
            statuses,
            vec![ConnectorStatus::Expired {
                provider: "notion".to_string(),
                account_id: "acct-1".to_string(),
            }]
        );
        assert!(session.registry().is_empty());
        assert_eq!(session.vault.list_keys().expect("list failed"), vec![key]);
    }

    #[test]
    fn disconnect_removes_the_connector_and_the_account() {
        let mut session = session();
        let key = key("notion", "acct-1");
        session
            .vault
            .store(&key, &entry(Some(tool_cache())))
            .expect("store failed");
        session.refresh().expect("refresh failed");
        assert!(session.registry().get("notion").is_some());

        session
            .disconnect("notion", "acct-1")
            .expect("disconnect failed");

        assert!(session.registry().get("notion").is_none());
        assert_eq!(session.vault.load(&key).expect("load failed"), None);
        assert!(session.vault.list_keys().expect("list failed").is_empty());
    }

    #[test]
    fn disconnect_forgets_an_account_that_was_never_refreshed() {
        let mut session = session();
        let key = key("notion", "acct-1");
        session
            .vault
            .store(&key, &entry(None))
            .expect("store failed");

        session
            .disconnect("notion", "acct-1")
            .expect("disconnect failed");
        session
            .disconnect("notion", "acct-1")
            .expect("second disconnect failed");

        assert!(session.vault.list_keys().expect("list failed").is_empty());
    }

    #[test]
    fn a_malformed_index_does_not_panic() {
        let backend = MemoryBackend::new();
        backend.set(INDEX_ENTRY, "not json").expect("seed failed");
        let mut session = ConnectorSession::with_backend(Box::new(backend));

        assert_eq!(session.refresh().expect("refresh failed"), Vec::new());
        assert!(session.registry().is_empty());
    }

    #[test]
    fn a_key_without_a_token_is_dropped() {
        let mut session = session();
        let backend_key = key("notion", "acct-1");
        session.vault.add_key(&backend_key).expect("add key failed");

        assert_eq!(session.refresh().expect("refresh failed"), Vec::new());
        assert!(session.vault.list_keys().expect("list failed").is_empty());
    }

    #[test]
    fn refresh_rebuilds_the_registry() {
        let mut session = session();
        let key = key("notion", "acct-1");
        session
            .vault
            .store(&key, &entry(Some(tool_cache())))
            .expect("store failed");
        session.refresh().expect("refresh failed");

        session.vault.remove_key(&key).expect("remove failed");

        assert_eq!(session.refresh().expect("refresh failed"), Vec::new());
        assert!(session.registry().is_empty());
    }

    #[test]
    fn statuses_serialize_in_camel_case() {
        let ready = serde_json::to_value(ConnectorStatus::Ready {
            provider: "notion".to_string(),
            account_id: "acct-1".to_string(),
            actions: Some(2),
        })
        .expect("encode failed");
        assert_eq!(
            ready,
            json!({ "ready": { "provider": "notion", "accountId": "acct-1", "actions": 2 } })
        );

        let unsupported = serde_json::to_value(ConnectorStatus::Unsupported {
            provider: "vana".to_string(),
            reason: "unknown provider".to_string(),
        })
        .expect("encode failed");
        assert_eq!(
            unsupported,
            json!({ "unsupported": { "provider": "vana", "reason": "unknown provider" } })
        );
    }

    #[test]
    fn a_stored_github_token_offers_the_native_actions() {
        let connector = native_connector("github", "ghp_test_token_value").expect("github missing");

        assert_eq!(connector.id(), "github");
        assert_eq!(connector.actions().len(), 5);
    }

    #[test]
    fn a_stored_github_token_becomes_a_ready_connector() {
        let mut session = session();
        session
            .vault
            .store(&key("github", "acct-1"), &entry(None))
            .expect("store failed");

        let statuses = session.refresh().expect("refresh failed");

        assert_eq!(
            statuses,
            vec![ConnectorStatus::Ready {
                provider: "github".to_string(),
                account_id: "acct-1".to_string(),
                actions: Some(5),
            }]
        );
        assert_eq!(session.registry().ids(), vec!["github"]);
    }

    #[test]
    fn a_native_id_without_an_implementation_is_unsupported() {
        assert!(native_connector("gitlab", "ghp_test_token_value").is_none());
    }

    #[test]
    fn cached_tools_become_actions() {
        let connector = McpConnector::new("notion", NOTION_URL, "token", Some(&tool_cache()));
        let actions = connector.actions();

        assert_eq!(connector.id(), "notion");
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].name, "notion_search");
        assert_eq!(actions[0].effect, ActionEffect::Read);
        assert_eq!(
            actions[0].input_schema,
            json!({ "type": "object", "properties": {} })
        );
        // An action without a stated effect is a write, so a stale cache cannot
        // make a changing action look read-only.
        assert_eq!(actions[1].effect, ActionEffect::Write);
        assert_eq!(actions[1].input_schema, object_schema());
    }

    #[test]
    fn an_absent_or_unusable_cache_offers_no_actions() {
        let empty = json!([]);
        assert!(McpConnector::new("notion", NOTION_URL, "token", None)
            .actions()
            .is_empty());
        assert!(
            McpConnector::new("notion", NOTION_URL, "token", Some(&empty))
                .actions()
                .is_empty()
        );
        assert!(
            McpConnector::new("notion", NOTION_URL, "token", Some(&json!("nope")))
                .actions()
                .is_empty()
        );
    }

    #[test]
    fn a_cache_row_without_a_name_is_dropped() {
        let cache = json!([{ "description": "no name" }, { "name": "notion_search" }]);

        let actions = McpConnector::new("notion", NOTION_URL, "token", Some(&cache)).actions();

        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].name, "notion_search");
    }

    #[test]
    fn a_caller_without_a_deadline_gets_the_default() {
        assert_eq!(remaining(0), DEFAULT_CALL_TIMEOUT_MS);
        assert_eq!(remaining(1), 0);
    }

    fn expiring_entry() -> VaultEntry {
        let mut entry = entry(Some(tool_cache()));
        entry.access_token = "old-token".to_string();
        entry.refresh_token = Some("refresh-token".to_string());
        entry.expires_at_ms = Some(1);
        entry.token_url = Some("https://oauth2.googleapis.com/token".to_string());
        entry.client_id = Some("client-123".to_string());
        entry
    }

    fn google_env() -> config::ProfileEnv<'static> {
        config::ProfileEnv {
            google_client_id: Some("build-google-id"),
            google_client_secret: None,
            microsoft_client_id: None,
        }
    }

    #[tokio::test]
    async fn an_expired_entry_is_renewed_and_written_back() {
        let mut session = session();
        let key = key("gmail", "acct-1");
        session
            .vault
            .store(&key, &expiring_entry())
            .expect("store failed");
        let http = FakeHttp::ok(r#"{"access_token":"new-token","expires_in":3600}"#);

        session
            .refresh_expired_with_env(&http, &google_env())
            .await
            .expect("pass failed");

        let stored = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(stored.access_token, "new-token");
        assert_eq!(stored.refresh_token.as_deref(), Some("refresh-token"));
        assert_eq!(stored.client_id.as_deref(), Some("client-123"));
        assert!(stored.expires_at_ms.expect("expiry") > now_ms());
        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 1);
        assert!(forms[0]
            .iter()
            .any(|(name, value)| name == "grant_type" && value == "refresh_token"));
        assert!(forms[0]
            .iter()
            .any(|(name, value)| name == "client_id" && value == "build-google-id"));
        assert!(forms[0].iter().any(|(name, value)| name == "resource"
            && value == "https://gmailmcp.googleapis.com/mcp/v1self"));
        assert!(!forms[0].iter().any(|(name, _)| name == "client_secret"));
    }

    #[tokio::test]
    async fn google_refresh_uses_build_credentials_and_skips_without_an_id() {
        let mut session = session();
        let key = key("gmail", "acct-1");
        session
            .vault
            .store(&key, &expiring_entry())
            .expect("store failed");

        let without_id = config::ProfileEnv {
            google_client_id: None,
            google_client_secret: Some("unused-secret"),
            microsoft_client_id: None,
        };
        assert!(session
            .expired_accounts_with_env(&without_id)
            .expect("accounts")
            .is_empty());

        let env = config::ProfileEnv {
            google_client_id: Some("build-google-id"),
            google_client_secret: Some("build-google-secret"),
            microsoft_client_id: None,
        };
        let accounts = session.expired_accounts_with_env(&env).expect("accounts");
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].config.client_id, "build-google-id");
        assert_eq!(
            accounts[0].config.client_secret.as_deref(),
            Some("build-google-secret")
        );

        let http = FakeHttp::ok(r#"{"access_token":"new-token","expires_in":3600}"#);
        session
            .refresh_expired_with_env(&http, &env)
            .await
            .expect("pass failed");
        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 1);
        assert!(forms[0].contains(&("client_id".to_string(), "build-google-id".to_string())));
        assert!(forms[0].contains(&(
            "client_secret".to_string(),
            "build-google-secret".to_string()
        )));
        assert!(!forms[0].contains(&("client_id".to_string(), "client-123".to_string())));
    }

    #[tokio::test]
    async fn a_dead_grant_is_cleared_and_reported_expired() {
        let mut session = session();
        let key = key("gmail", "acct-1");
        session
            .vault
            .store(&key, &expiring_entry())
            .expect("store failed");
        let http = FakeHttp::status(400, r#"{"error":"invalid_grant"}"#);

        session
            .refresh_expired_with_env(&http, &google_env())
            .await
            .expect("pass failed");
        let statuses = session.refresh().expect("refresh failed");

        let stored = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(stored.refresh_token, None);
        assert_eq!(
            statuses,
            vec![ConnectorStatus::Expired {
                provider: "gmail".to_string(),
                account_id: "acct-1".to_string(),
            }]
        );
    }

    #[tokio::test]
    async fn a_transport_failure_leaves_the_entry_alone() {
        let mut session = session();
        let key = key("gmail", "acct-1");
        session
            .vault
            .store(&key, &expiring_entry())
            .expect("store failed");

        session
            .refresh_expired_with_env(&FakeHttp::failing(), &google_env())
            .await
            .expect("pass failed");

        let stored = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(stored.access_token, "old-token");
        assert_eq!(stored.refresh_token.as_deref(), Some("refresh-token"));
    }

    #[tokio::test]
    async fn a_fresh_entry_is_not_refreshed() {
        let mut session = session();
        let mut fresh = expiring_entry();
        fresh.expires_at_ms = Some(u64::MAX);
        session
            .vault
            .store(&key("gmail", "acct-1"), &fresh)
            .expect("store failed");
        let http = FakeHttp::ok(r#"{"access_token":"new-token"}"#);

        session
            .refresh_expired_with_env(&http, &google_env())
            .await
            .expect("pass failed");

        assert!(http.forms.borrow().is_empty());
    }

    #[tokio::test]
    async fn expired_dynamic_registration_renews_with_its_endpoint_resource() {
        let mut session = session();
        let key = key("notion", "acct-1");
        let mut stored = entry(Some(tool_cache()));
        stored.access_token = "old-token".to_string();
        stored.refresh_token = Some("refresh-token".to_string());
        stored.expires_at_ms = Some(1);
        stored.token_url = Some("https://mcp.notion.com/token".to_string());
        stored.client_id = Some("dcr-client-id".to_string());
        session.vault.store(&key, &stored).expect("store failed");

        assert_eq!(
            session.refresh().expect("refresh failed"),
            vec![ConnectorStatus::Expired {
                provider: "notion".to_string(),
                account_id: "acct-1".to_string(),
            }]
        );
        let accounts = session
            .expired_accounts_with_env(&config::ProfileEnv::default())
            .expect("accounts");
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].config.client_id, "dcr-client-id");
        assert_eq!(accounts[0].config.client_secret, None);
        assert_eq!(accounts[0].config.resource.as_deref(), Some(NOTION_URL));

        let grant = session
            .refresh_grant(catalog::find("notion").expect("notion"), &stored)
            .expect("grant");
        assert_eq!(grant.resource.as_deref(), Some(NOTION_URL));

        let http = FakeHttp::ok(r#"{"access_token":"new-token","expires_in":3600}"#);
        session
            .refresh_expired_with(&http)
            .await
            .expect("pass failed");
        let renewed = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(renewed.access_token, "new-token");
        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 1);
        assert!(forms[0].contains(&("client_id".to_string(), "dcr-client-id".to_string())));
        assert!(forms[0].contains(&("resource".to_string(), NOTION_URL.to_string())));
    }

    struct CountingHttp {
        calls: std::sync::atomic::AtomicUsize,
        status: u16,
        body: String,
        slow: bool,
        requests: std::sync::Mutex<Vec<(String, Vec<(String, String)>)>>,
        basic_requests: std::sync::Mutex<Vec<(String, String, String, Vec<(String, String)>)>>,
    }

    impl CountingHttp {
        fn ok() -> Self {
            Self {
                calls: std::sync::atomic::AtomicUsize::new(0),
                status: 200,
                body: r#"{"access_token":"new-token","expires_in":3600}"#.to_string(),
                slow: false,
                requests: std::sync::Mutex::new(Vec::new()),
                basic_requests: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn dead_grant() -> Self {
            Self {
                calls: std::sync::atomic::AtomicUsize::new(0),
                status: 400,
                body: r#"{"error":"invalid_grant"}"#.to_string(),
                slow: false,
                requests: std::sync::Mutex::new(Vec::new()),
                basic_requests: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    impl HttpClient for CountingHttp {
        fn post_form<'a>(&'a self, url: &'a str, form: &'a [(String, String)]) -> HttpResponse<'a> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.requests
                .lock()
                .expect("requests lock")
                .push((url.to_string(), form.to_vec()));
            let status = self.status;
            let body = self.body.clone();
            let slow = self.slow;
            Box::pin(async move {
                if slow {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Ok((status, body))
            })
        }

        fn post_form_basic<'a>(
            &'a self,
            url: &'a str,
            client_id: &'a str,
            client_secret: &'a str,
            form: &'a [(String, String)],
        ) -> HttpResponse<'a> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.basic_requests.lock().expect("basic lock").push((
                url.to_string(),
                client_id.to_string(),
                client_secret.to_string(),
                form.to_vec(),
            ));
            let status = self.status;
            let body = self.body.clone();
            let slow = self.slow;
            Box::pin(async move {
                if slow {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Ok((status, body))
            })
        }

        fn post_json<'a>(&'a self, _url: &'a str, _body: serde_json::Value) -> HttpResponse<'a> {
            Box::pin(async { Err(ConnectorError::Transport("unused".to_string())) })
        }
    }

    fn google_grant() -> RefreshGrant {
        RefreshGrant {
            token_url: "https://oauth2.googleapis.com/token".to_string(),
            client_id: "client-123".to_string(),
            client_secret: Some("client-secret".to_string()),
            refresh_token: "refresh-token".to_string(),
            resource: Some("https://gmailmcp.googleapis.com/mcp/v1self".to_string()),
            profile: Some(AuthProfile::Google),
        }
    }

    fn refreshable(http: Arc<CountingHttp>) -> McpConnector {
        McpConnector::new(
            "gmail",
            "https://gmailmcp.googleapis.com/mcp/v1self",
            "old",
            None,
        )
        .with_expiry(Some(1))
        .with_refresh(google_grant())
        .with_http(http)
    }

    #[tokio::test]
    async fn an_expired_token_is_refreshed_once_for_concurrent_calls() {
        let http = Arc::new(CountingHttp {
            slow: true,
            ..CountingHttp::ok()
        });
        let connector = Arc::new(refreshable(http.clone()));

        let (first, second) = tokio::join!(connector.current_token(), connector.current_token());

        assert_eq!(first.expect("first"), "new-token");
        assert_eq!(second.expect("second"), "new-token");
        assert_eq!(http.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_401_refreshes_once_and_retries_once() {
        let http = Arc::new(CountingHttp::ok());
        let connector = McpConnector::new("gmail", NOTION_URL, "old", None)
            .with_expiry(Some(u64::MAX))
            .with_refresh(google_grant())
            .with_http(http.clone());
        let seen = RefCell::new(Vec::new());

        let result = connector
            .call_with_retry(json!({}), |token, _input| {
                seen.borrow_mut().push(token);
                let attempt = seen.borrow().len();
                async move {
                    if attempt == 1 {
                        Err(ConnectorError::AuthRequired)
                    } else {
                        Ok(json!({ "ok": true }))
                    }
                }
            })
            .await;

        assert!(result.is_ok(), "{result:?}");
        assert_eq!(seen.borrow().len(), 2);
        assert_ne!(seen.borrow()[0], seen.borrow()[1]);
        assert_eq!(http.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_failed_refresh_after_401_returns_auth_required() {
        let http = Arc::new(CountingHttp::dead_grant());
        let connector = McpConnector::new("gmail", NOTION_URL, "old", None)
            .with_expiry(Some(u64::MAX))
            .with_refresh(google_grant())
            .with_http(http);

        let result = connector
            .call_with_retry(json!({}), |_, _| async {
                Err::<Value, _>(ConnectorError::AuthRequired)
            })
            .await;

        assert_eq!(result, Err(ConnectorError::AuthRequired));
    }

    #[tokio::test]
    async fn a_renewed_call_writes_the_token_set_back_to_the_vault() {
        let vault = Arc::new(Vault::new(
            Box::new(MemoryBackend::new()) as Box<dyn SecretBackend>
        ));
        let key = key("gmail", "acct-1");
        vault.store(&key, &expiring_entry()).expect("store failed");
        let http = Arc::new(CountingHttp {
            body: r#"{"access_token":"new-token","refresh_token":"rotated","expires_in":3600}"#
                .to_string(),
            ..CountingHttp::ok()
        });
        let connector = McpConnector::new("gmail", NOTION_URL, "old-token", None)
            .with_expiry(Some(1))
            .with_refresh(google_grant())
            .with_vault(vault.clone(), key.clone())
            .with_http(http);

        assert_eq!(connector.current_token().await.expect("renew"), "new-token");

        let stored = vault.load(&key).expect("load failed").expect("entry");
        assert_eq!(stored.access_token, "new-token");
        assert_eq!(stored.refresh_token.as_deref(), Some("rotated"));
        assert!(stored.expires_at_ms.expect("expiry") > now_ms());
    }

    #[tokio::test]
    async fn a_response_without_expiry_keeps_the_previous_one() {
        let http = Arc::new(CountingHttp {
            body: r#"{"access_token":"new-token"}"#.to_string(),
            ..CountingHttp::ok()
        });
        let connector = McpConnector::new("gmail", NOTION_URL, "old", None)
            .with_expiry(Some(1))
            .with_refresh(google_grant())
            .with_http(http);

        connector.current_token().await.expect("renew");

        let state = connector.token.lock().await;
        assert_eq!(state.expires_at_ms, Some(1));
    }

    #[test]
    fn a_refresh_grant_debug_does_not_print_the_token() {
        let rendered = format!("{:?}", google_grant());
        assert!(!rendered.contains("refresh-token"), "{rendered}");
        assert!(rendered.contains("REDACTED"), "{rendered}");
    }

    fn stored_refresh_entry(token_url: &str) -> VaultEntry {
        let mut stored = entry(Some(tool_cache()));
        stored.access_token = "old-token".to_string();
        stored.refresh_token = Some("refresh-token".to_string());
        stored.expires_at_ms = Some(1);
        stored.token_url = Some(token_url.to_string());
        stored.client_id = Some("stored-client-id".to_string());
        stored
    }

    #[tokio::test]
    async fn slack_refresh_reads_app_credentials_and_uses_the_refresh_endpoint() {
        let mut session = session();
        let key = key("slack", "acct-1");
        session
            .vault
            .store(
                &key,
                &stored_refresh_entry("https://slack.com/api/oauth.v2.access"),
            )
            .expect("store failed");
        session
            .store_app_credentials(
                "slack",
                &AppCredentials {
                    client_id: "slack-app-id".to_string(),
                    client_secret: "slack-app-secret".to_string(),
                },
            )
            .expect("store creds");
        let http = FakeHttp::ok(
            r#"{"ok":true,"access_token":"new-token","refresh_token":"rotated","expires_in":3600,"scope":"channels:read,chat:write"}"#,
        );

        let accounts = session.expired_accounts().expect("expired accounts");
        assert_eq!(accounts.len(), 1);
        assert_eq!(
            accounts[0].config.token_url,
            "https://slack.com/api/oauth.v2.access"
        );
        assert_eq!(accounts[0].config.client_id, "slack-app-id");
        assert_eq!(
            accounts[0].config.client_secret.as_deref(),
            Some("slack-app-secret")
        );

        session
            .refresh_expired_with(&http)
            .await
            .expect("pass failed");

        let stored = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(stored.access_token, "new-token");
        assert_eq!(stored.refresh_token.as_deref(), Some("rotated"));
        assert_eq!(stored.scopes, vec!["channels:read", "chat:write"]);
        assert_eq!(
            http.urls.borrow().as_slice(),
            ["https://slack.com/api/oauth.v2.access"]
        );
        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 1);
        assert!(forms[0].contains(&("client_id".to_string(), "slack-app-id".to_string())));
        assert!(forms[0].contains(&("client_secret".to_string(), "slack-app-secret".to_string())));
        assert!(forms[0].contains(&("grant_type".to_string(), "refresh_token".to_string())));
    }

    #[tokio::test]
    async fn zoom_refresh_uses_basic_auth_from_stored_app_credentials() {
        let mut session = session();
        let key = key("zoom", "acct-1");
        session
            .vault
            .store(&key, &stored_refresh_entry("https://zoom.us/oauth/token"))
            .expect("store failed");
        session
            .store_app_credentials(
                "zoom",
                &AppCredentials {
                    client_id: "zoom-app-id".to_string(),
                    client_secret: "zoom-app-secret".to_string(),
                },
            )
            .expect("store creds");
        let http = FakeHttp::ok(r#"{"access_token":"new-token","expires_in":3600}"#);

        session
            .refresh_expired_with(&http)
            .await
            .expect("pass failed");

        let stored = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(stored.access_token, "new-token");
        assert!(http.forms.borrow().is_empty());
        let basic = http.basic.borrow();
        assert_eq!(basic.len(), 1);
        assert_eq!(basic[0].0, "https://zoom.us/oauth/token");
        assert_eq!(basic[0].1, "zoom-app-id");
        assert_eq!(basic[0].2, "zoom-app-secret");
        assert!(!basic[0].3.iter().any(|(name, _)| name == "client_id"));
        assert!(!basic[0].3.iter().any(|(name, _)| name == "client_secret"));
    }

    #[test]
    fn slack_without_stored_app_credentials_is_not_refreshable() {
        let mut session = session();
        let key = key("slack", "acct-1");
        session
            .vault
            .store(
                &key,
                &stored_refresh_entry("https://slack.com/api/oauth.v2.access"),
            )
            .expect("store failed");

        assert!(session.expired_accounts().expect("accounts").is_empty());
        let statuses = session.refresh().expect("refresh failed");
        assert_eq!(
            statuses,
            vec![ConnectorStatus::Expired {
                provider: "slack".to_string(),
                account_id: "acct-1".to_string(),
            }]
        );
    }

    #[tokio::test]
    async fn native_oauth_expiry_is_reported_and_renewable() {
        let mut session = session();
        let key = key("outlook", "acct-1");
        let mut stored = entry(None);
        stored.expires_at_ms = Some(1);
        stored.refresh_token = Some("refresh-token".to_string());
        stored.token_url =
            Some("https://login.microsoftonline.com/common/oauth2/v2.0/token".to_string());
        stored.client_id = Some("microsoft-client-id".to_string());
        session.vault.store(&key, &stored).expect("store failed");

        assert_eq!(
            session.refresh().expect("refresh failed"),
            vec![ConnectorStatus::Expired {
                provider: "outlook".to_string(),
                account_id: "acct-1".to_string(),
            }]
        );
        let env = config::ProfileEnv {
            google_client_id: None,
            google_client_secret: None,
            microsoft_client_id: Some("build-microsoft-id"),
        };
        assert!(session
            .expired_accounts_with_env(&config::ProfileEnv::default())
            .expect("accounts")
            .is_empty());
        let accounts = session
            .expired_accounts_with_env(&env)
            .expect("expired accounts");
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].key.provider, "outlook");
        assert_eq!(accounts[0].config.client_id, "build-microsoft-id");
        assert_eq!(accounts[0].config.client_secret, None);
        assert_eq!(accounts[0].config.resource, None);

        let http = FakeHttp::ok(r#"{"access_token":"new-token","expires_in":3600}"#);
        session
            .refresh_expired_with_env(&http, &env)
            .await
            .expect("pass failed");
        let stored = session
            .vault
            .load(&key)
            .expect("load failed")
            .expect("entry");
        assert_eq!(stored.access_token, "new-token");
        assert!(stored.expires_at_ms.expect("expiry") > now_ms());
        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 1);
        assert!(forms[0].contains(&("client_id".to_string(), "build-microsoft-id".to_string())));
        assert!(!forms[0].contains(&("client_id".to_string(), "microsoft-client-id".to_string())));
        assert!(!forms[0].iter().any(|(name, _)| name == "client_secret"));

        // Outlook has a native implementation in this build, so the renewed
        // native OAuth account comes back Ready with its six actions.
        let statuses = session.refresh().expect("refresh failed");
        assert_eq!(
            statuses,
            vec![ConnectorStatus::Ready {
                provider: "outlook".to_string(),
                account_id: "acct-1".to_string(),
                actions: Some(6),
            }]
        );
        assert!(session.registry().get("outlook").is_some());
    }

    #[tokio::test]
    async fn an_inline_slack_refresh_uses_slack_token_shape_and_endpoint() {
        let http = Arc::new(CountingHttp {
            body: r#"{"ok":true,"access_token":"new-token","expires_in":3600,"scope":"a,b"}"#
                .to_string(),
            ..CountingHttp::ok()
        });
        let connector = McpConnector::new("slack", "https://mcp.slack.com/mcp", "old", None)
            .with_expiry(Some(1))
            .with_refresh(RefreshGrant {
                token_url: "https://slack.com/api/oauth.v2.access".to_string(),
                client_id: "slack-app-id".to_string(),
                client_secret: Some("slack-app-secret".to_string()),
                refresh_token: "refresh-token".to_string(),
                resource: None,
                profile: Some(AuthProfile::Slack),
            })
            .with_http(http.clone());

        assert_eq!(connector.current_token().await.expect("renew"), "new-token");
        let requests = http.requests.lock().expect("requests");
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, "https://slack.com/api/oauth.v2.access");
        assert!(requests[0]
            .1
            .contains(&("client_id".to_string(), "slack-app-id".to_string())));
        assert!(requests[0]
            .1
            .contains(&("client_secret".to_string(), "slack-app-secret".to_string())));
        assert!(http.basic_requests.lock().expect("basic").is_empty());
    }

    #[tokio::test]
    async fn an_inline_zoom_refresh_uses_basic_auth() {
        let http = Arc::new(CountingHttp::ok());
        let connector = McpConnector::new(
            "zoom",
            "https://mcp.zoom.us/mcp/zoom/streamable",
            "old",
            None,
        )
        .with_expiry(Some(1))
        .with_refresh(RefreshGrant {
            token_url: "https://zoom.us/oauth/token".to_string(),
            client_id: "zoom-app-id".to_string(),
            client_secret: Some("zoom-app-secret".to_string()),
            refresh_token: "refresh-token".to_string(),
            resource: None,
            profile: Some(AuthProfile::Zoom),
        })
        .with_http(http.clone());

        assert_eq!(connector.current_token().await.expect("renew"), "new-token");
        assert!(http.requests.lock().expect("requests").is_empty());
        let basic = http.basic_requests.lock().expect("basic");
        assert_eq!(basic.len(), 1);
        assert_eq!(basic[0].0, "https://zoom.us/oauth/token");
        assert_eq!(basic[0].1, "zoom-app-id");
        assert_eq!(basic[0].2, "zoom-app-secret");
        assert!(!basic[0].3.iter().any(|(name, _)| name == "client_id"));
        assert!(!basic[0].3.iter().any(|(name, _)| name == "client_secret"));
    }

    #[tokio::test]
    async fn an_inline_dead_grant_clears_the_stored_refresh_token() {
        let vault = Arc::new(Vault::new(
            Box::new(MemoryBackend::new()) as Box<dyn SecretBackend>
        ));
        let key = key("gmail", "acct-1");
        vault.store(&key, &expiring_entry()).expect("store failed");
        let http = Arc::new(CountingHttp::dead_grant());
        let connector = McpConnector::new("gmail", NOTION_URL, "old-token", None)
            .with_expiry(Some(1))
            .with_refresh(google_grant())
            .with_vault(vault.clone(), key.clone())
            .with_http(http);

        let result = connector.current_token().await;
        assert_eq!(result, Err(ConnectorError::AuthExpired));
        let stored = vault.load(&key).expect("load failed").expect("entry");
        assert_eq!(stored.refresh_token, None);
        assert!(connector.token.lock().await.grant.is_none());
    }

    #[test]
    fn cached_loom_actions_drop_non_loom_tools() {
        let cache = json!([
            { "name": "loom_list_loom_objects", "effect": "read" },
            { "name": "loom_search", "effect": "read" },
            { "name": "atlassian_search", "effect": "read" }
        ]);
        let connector = McpConnector::new(
            "loom",
            "https://mcp.atlassian.com/v2/mcp?tools=all",
            "token",
            Some(&cache),
        );
        let actions = connector.actions();
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].name, "loom_list_loom_objects");
    }

    #[test]
    fn disconnect_removes_stored_app_credentials_too() {
        let mut session = session();
        let credentials = AppCredentials {
            client_id: "slack-app-id".to_string(),
            client_secret: "slack-app-secret".to_string(),
        };
        session
            .store_app_credentials("slack", &credentials)
            .expect("store creds");
        assert_eq!(
            session.load_app_credentials("slack").expect("load creds"),
            Some(credentials)
        );

        session
            .disconnect("slack", "acct-1")
            .expect("disconnect failed");

        assert_eq!(
            session.load_app_credentials("slack").expect("load creds"),
            None
        );
    }
}
