//! The per-router trust pin.
//!
//! The pin is the attested code digest this install accepted for a router
//! host, together with the sealed proxy origin that verification went through.
//! The first verification of a host records both; every later verification
//! must match both, and a pin file that cannot be read blocks the request. The
//! semantics mirror the webview's `src/m1/trustPin.ts`: a malformed store is
//! never treated as first use, because that would silently re-pin over a
//! tamper signal. Keying the record on the proxy as well means swapping the
//! proxy cannot re-route an accepted host.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::agent::release_floor::ReleaseFloors;
use crate::core_proxy::release::{canonical_origin, ReleaseError};

/// Why a pin check failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PinError {
    /// The host is pinned to another digest or proxy.
    Changed,
    /// The pin file exists but cannot be read or understood.
    Unreadable,
    /// The pin file cannot be written.
    Write,
    /// The digest is not a lowercase SHA-256 hex string.
    InvalidDigest,
    /// The host is empty or not a plain host name.
    InvalidHost,
    /// The proxy origin is empty or not a plain origin.
    InvalidProxy,
}

impl std::fmt::Display for PinError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Changed => "trust pin changed",
            Self::Unreadable => "trust pin unreadable",
            Self::Write => "trust pin unwritable",
            Self::InvalidDigest => "invalid digest",
            Self::InvalidHost => "invalid host",
            Self::InvalidProxy => "invalid proxy",
        })
    }
}

impl std::error::Error for PinError {}

/// One accepted router: the host, the proxy its verification went through, and
/// the code digest the enclave attested.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinRecord {
    pub proxy_origin: String,
    pub host: String,
    pub digest: String,
}

/// The digest form the webview accepts: 64 lowercase hex characters.
pub fn is_code_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// A host authority usable as a map key: a plain hostname or IPv4 address with
/// an optional numeric port, or a bracketed IPv6 address with an optional
/// numeric port. No scheme, path, whitespace, or malformed brackets/port.
pub fn is_host(value: &str) -> bool {
    if value.is_empty() || value.len() > 253 {
        return false;
    }
    if value.starts_with('[') {
        return is_bracketed_ipv6_authority(value);
    }
    is_plain_authority(value)
}

fn is_valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.len() <= 5
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok()
}

fn is_plain_host(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
}

fn is_plain_authority(value: &str) -> bool {
    match value.split_once(':') {
        Some((host, port)) => is_plain_host(host) && is_valid_port(port),
        None => is_plain_host(value),
    }
}

fn is_bracketed_ipv6_authority(value: &str) -> bool {
    let Some(close) = value.find(']') else {
        return false;
    };
    let Some(inner) = value
        .strip_prefix('[')
        .and_then(|rest| rest.get(..close - 1))
    else {
        return false;
    };
    if inner.is_empty() || inner.parse::<std::net::Ipv6Addr>().is_err() {
        return false;
    }
    let rest = &value[close + 1..];
    if rest.is_empty() {
        return true;
    }
    rest.strip_prefix(':').is_some_and(is_valid_port)
}

/// A sealed proxy origin: scheme, host, and port only.
pub fn is_proxy_origin(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && !value.contains(char::is_whitespace)
        && (value.starts_with("https://") || value.starts_with("http://"))
}

/// The record key the native core proxy protocol pins its verified measurement
/// under. A webview seed whose host matches the authority host of the proxy
/// origin updates this record as well, carrying an accepted digest change to
/// the native guard. Legacy router-host seeds do not match that authority host
/// and are preserved without mapping to this record; the first native core
/// verification writes it even when legacy records exist. Once this record
/// exists, a changed proxy origin fails closed.
pub const CORE_PIN_HOST: &str = "core-proxy";

/// One legacy browser pin record handed to native bootstrap.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyPinRecord {
    pub host: String,
    pub digest: String,
}

/// The read-only native legacy core record after canonicalization.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LegacyCoreRecord {
    pub origin: String,
    pub digest: String,
}

/// The pin file, one JSON object keyed by router host, plus this install's
/// owned release floor store. Both live beside each other under app data.
pub struct TrustPins {
    path: PathBuf,
    floors: std::sync::Arc<ReleaseFloors>,
}

impl TrustPins {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let floor_path = path
            .parent()
            .map(|dir| dir.join("release-floors.json"))
            .unwrap_or_else(|| PathBuf::from("release-floors.json"));
        Self {
            path,
            floors: std::sync::Arc::new(ReleaseFloors::new(floor_path)),
        }
    }

    /// The install's durable release floor store; every native and webview
    /// admission shares this one owner.
    pub fn release_floors(&self) -> &ReleaseFloors {
        &self.floors
    }

    /// Canonical origins owned by native configuration (the build's configured
    /// proxy origin plus the native-owned server settings file). JavaScript and
    /// remote-control input can never expand this set.
    pub fn allowed_origins(&self) -> Result<Vec<String>, ReleaseError> {
        let mut allowed = Vec::new();
        if let Ok(url) = crate::agent::provider::configured_proxy_url() {
            if let Ok(origin) = crate::agent::provider::proxy_origin(&url) {
                if let Some(canonical) = canonical_origin(&origin) {
                    if !allowed.contains(&canonical) {
                        allowed.push(canonical);
                    }
                }
            }
        }
        let settings_path = self
            .path
            .parent()
            .map(|dir| dir.join("native-servers.json"))
            .unwrap_or_else(|| PathBuf::from("native-servers.json"));
        let bytes = match std::fs::read(&settings_path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(allowed),
            Err(_) => return Err(ReleaseError::storage("native server settings unreadable")),
        };
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| ReleaseError::storage("native server settings utf8"))?;
        let value: serde_json::Value = serde_json::from_str(text)
            .map_err(|_| ReleaseError::storage("native server settings shape"))?;
        let object = value
            .as_object()
            .ok_or_else(|| ReleaseError::storage("native server settings shape"))?;
        if object.len() != 2 || object.get("version").and_then(|v| v.as_u64()) != Some(1) {
            return Err(ReleaseError::storage("native server settings shape"));
        }
        let origins = object
            .get("origins")
            .and_then(|v| v.as_array())
            .ok_or_else(|| ReleaseError::storage("native server settings shape"))?;
        for value in origins {
            let raw = value
                .as_str()
                .ok_or_else(|| ReleaseError::storage("native server settings origin"))?;
            let canonical = canonical_origin(raw)
                .filter(|canonical| canonical == raw)
                .ok_or_else(|| ReleaseError::storage("native server settings origin"))?;
            if !allowed.contains(&canonical) {
                allowed.push(canonical);
            }
        }
        Ok(allowed)
    }

    /// Read the legacy native `CORE_PIN_HOST` record read-only, validating the
    /// stored origin and digest shape. Unreadable storage fails closed.
    pub fn native_legacy_core_record(&self) -> Result<Option<LegacyCoreRecord>, ReleaseError> {
        let pins = self
            .read()
            .map_err(|_| ReleaseError::storage("legacy native pins unreadable"))?;
        let Some(record) = pins.get(CORE_PIN_HOST) else {
            return Ok(None);
        };
        let Some(origin) = canonical_origin(&record.proxy_origin) else {
            return Err(ReleaseError::storage("legacy native origin not canonical"));
        };
        if !is_code_digest(&record.digest) {
            return Err(ReleaseError::storage("legacy native digest shape"));
        }
        Ok(Some(LegacyCoreRecord {
            origin,
            digest: record.digest.clone(),
        }))
    }

    /// Bootstrap step 1: validate browser legacy pins and the native legacy
    /// `CORE_PIN_HOST` record for the proxy's canonical origin, and durably
    /// store them as pending migration constraints. Does not mark import
    /// complete; admission stays closed until [`Self::mark_legacy_import_complete`].
    pub fn import_legacy_pins(
        &self,
        proxy_url: &str,
        browser: &[LegacyPinRecord],
    ) -> Result<(), ReleaseError> {
        let origin = proxy_canonical_origin(proxy_url)?;
        let authority = proxy_authority_host(proxy_url);
        let mut digests = Vec::new();
        for record in browser {
            if !is_host(&record.host) || record.host.eq_ignore_ascii_case(CORE_PIN_HOST) {
                return Err(ReleaseError::storage("legacy pin host shape"));
            }
            if !is_code_digest(&record.digest) {
                return Err(ReleaseError::storage("legacy pin digest shape"));
            }
            // Only records for this proxy's authority host are legacy core
            // pins; router-host pins are unrelated and keep their behavior.
            if authority
                .as_deref()
                .is_some_and(|host| host.eq_ignore_ascii_case(&record.host))
            {
                digests.push(record.digest.clone());
            }
        }
        if let Some(native) = self.native_legacy_core_record()? {
            if native.origin == origin {
                digests.push(native.digest);
            }
        }
        self.floors.store_pending_constraints(&origin, &digests)
    }

    /// Bootstrap step 2: mark the legacy import complete for the proxy's
    /// canonical origin. Native admission stays closed until this is durable.
    pub fn mark_legacy_import_complete(&self, proxy_url: &str) -> Result<(), ReleaseError> {
        let origin = proxy_canonical_origin(proxy_url)?;
        self.floors.mark_import_complete(&origin)
    }

    /// Require `proxy_url` to be the configured proxy origin before a
    /// bootstrap command accepts it.
    pub fn authorize_proxy_url(&self, proxy_url: &str) -> Result<String, ReleaseError> {
        let origin = proxy_canonical_origin(proxy_url)?;
        self.authorize_origin(&origin)
    }

    /// Record the host if it has no pin, otherwise require the digest and the
    /// proxy to match. Test-only helper; production core admission uses the
    /// release floor store instead.
    #[cfg(test)]
    pub fn pin_or_check(
        &self,
        proxy_origin: &str,
        host: &str,
        digest: &str,
    ) -> Result<(), PinError> {
        validate(proxy_origin, host, digest)?;
        let mut pins = self.read()?;
        match pins.get(host) {
            Some(record) if record.digest == digest && record.proxy_origin == proxy_origin => {
                Ok(())
            }
            Some(_) => Err(PinError::Changed),
            None if !pins.is_empty() => Err(PinError::Changed),
            None => {
                pins.insert(host.to_string(), record(proxy_origin, host, digest));
                self.write(&pins)
            }
        }
    }

    /// Require `host` to be pinned to `digest` through `proxy_origin`.
    #[cfg(test)]
    pub fn check(&self, proxy_origin: &str, host: &str, digest: &str) -> Result<(), PinError> {
        validate(proxy_origin, host, digest)?;
        let pins = self.read()?;
        match pins.get(host) {
            Some(record) if record.digest == digest && record.proxy_origin == proxy_origin => {
                Ok(())
            }
            Some(_) => Err(PinError::Changed),
            None => Err(PinError::Unreadable),
        }
    }

    /// Seed a pin from the webview, replacing the digest one the person
    /// accepted before.
    ///
    /// The proxy is not replaceable: a record for this host that was accepted
    /// through another proxy is a change of trust, not a re-pin, even when the
    /// webview asks. Only the digest may move, and only for the same proxy.
    ///
    /// Seeds store unrelated host pins only; they never write the synthetic
    /// [`CORE_PIN_HOST`] record, which is legacy read-only migration input.
    pub fn seed(&self, proxy_origin: &str, host: &str, digest: &str) -> Result<(), PinError> {
        validate(proxy_origin, host, digest)?;
        let mut pins = self.read()?;
        if let Some(existing) = pins.get(host) {
            if existing.proxy_origin != proxy_origin {
                return Err(PinError::Changed);
            }
        }
        // New seeds never write or update the synthetic core digest record;
        // release admission owns core trust now. Unrelated host pins keep their
        // existing behavior.
        pins.insert(host.to_string(), record(proxy_origin, host, digest));
        self.write(&pins)
    }

    /// The accepted record for a host, if one is stored.
    #[cfg(test)]
    pub fn record_for(&self, host: &str) -> Result<Option<PinRecord>, PinError> {
        Ok(self.read()?.get(host).cloned())
    }

    /// The host this install accepted through `proxy_origin`, if one is stored.
    ///
    /// A call asks this to name the enclave to the proxy without doing its own
    /// discovery: the host it sends audio to is the one the chat path already
    /// verified and pinned. An empty set is `Ok(None)`, and a store that cannot
    /// be read is an error, never first use.
    #[cfg(test)]
    pub fn accepted_host(&self, proxy_origin: &str) -> Result<Option<String>, PinError> {
        if !is_proxy_origin(proxy_origin) {
            return Err(PinError::InvalidProxy);
        }
        Ok(self
            .read()?
            .into_values()
            .find(|record| record.host != CORE_PIN_HOST && record.proxy_origin == proxy_origin)
            .map(|record| record.host))
    }

    /// Authorize an exact canonical origin for webview admission. Returns the
    /// stored canonical origin only when it is already owned by native build
    /// configuration or native settings; alternative textual forms reject.
    pub fn authorize_origin(&self, origin: &str) -> Result<String, ReleaseError> {
        let Some(canonical) = canonical_origin(origin) else {
            return Err(ReleaseError::mismatch("origin not canonical"));
        };
        if canonical != origin {
            return Err(ReleaseError::mismatch("origin not exact canonical"));
        }
        if !self
            .allowed_origins()?
            .iter()
            .any(|allowed| allowed == &canonical)
        {
            return Err(ReleaseError::mismatch("origin not configured"));
        }
        Ok(canonical)
    }

    fn read(&self) -> Result<BTreeMap<String, PinRecord>, PinError> {
        match std::fs::read(&self.path) {
            Ok(bytes) => parse(&bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(_) => Err(PinError::Unreadable),
        }
    }

    fn write(&self, pins: &BTreeMap<String, PinRecord>) -> Result<(), PinError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|_| PinError::Write)?;
        }
        let body = serde_json::to_vec_pretty(pins).map_err(|_| PinError::Write)?;
        let temporary = self.path.with_extension("json.tmp");
        write_private(&temporary, &body).map_err(|_| PinError::Write)?;
        std::fs::rename(&temporary, &self.path).map_err(|_| PinError::Write)
    }
}

/// Canonical origin of an absolute http/https proxy URL, rejecting credentials,
/// queries, fragments, and non-canonical origins.
fn proxy_canonical_origin(proxy_url: &str) -> Result<String, ReleaseError> {
    let url =
        reqwest::Url::parse(proxy_url.trim()).map_err(|_| ReleaseError::storage("proxy url"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(ReleaseError::storage("proxy url"));
    }
    let serialized = url.origin().ascii_serialization();
    canonical_origin(&serialized).ok_or_else(|| ReleaseError::storage("proxy origin"))
}

/// The host:port authority a browser URL exposes for `proxyUrl`.
fn proxy_authority_host(proxy_url: &str) -> Option<String> {
    let url = reqwest::Url::parse(proxy_url.trim()).ok()?;
    let raw = url.host_str()?;
    let host = if raw.contains(':') && !raw.starts_with('[') {
        format!("[{raw}]")
    } else {
        raw.to_string()
    };
    match url.port() {
        Some(port) => Some(format!("{host}:{port}")),
        None => Some(host),
    }
}

fn validate_proxy_digest(proxy_origin: &str, digest: &str) -> Result<(), PinError> {
    if !is_proxy_origin(proxy_origin) {
        return Err(PinError::InvalidProxy);
    }
    if !is_code_digest(digest) {
        return Err(PinError::InvalidDigest);
    }
    Ok(())
}

fn validate(proxy_origin: &str, host: &str, digest: &str) -> Result<(), PinError> {
    validate_proxy_digest(proxy_origin, digest)?;
    if !is_host(host) || host.eq_ignore_ascii_case(CORE_PIN_HOST) {
        return Err(PinError::InvalidHost);
    }
    Ok(())
}

fn record(proxy_origin: &str, host: &str, digest: &str) -> PinRecord {
    PinRecord {
        proxy_origin: proxy_origin.to_string(),
        host: host.to_string(),
        digest: digest.to_string(),
    }
}

fn parse(bytes: &[u8]) -> Result<BTreeMap<String, PinRecord>, PinError> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| PinError::Unreadable)?;
    let object = value.as_object().ok_or(PinError::Unreadable)?;
    let mut pins = BTreeMap::new();
    for (host, value) in object {
        let record: PinRecord =
            serde_json::from_value(value.clone()).map_err(|_| PinError::Unreadable)?;
        if record.host != host.as_str() || !is_host(&record.host) {
            return Err(PinError::Unreadable);
        }
        if !is_code_digest(&record.digest) || !is_proxy_origin(&record.proxy_origin) {
            return Err(PinError::Unreadable);
        }
        pins.insert(host.clone(), record);
    }
    Ok(pins)
}

#[cfg(unix)]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    // An existing temp file keeps the mode it was created with, so the mode
    // is applied after opening as well as at creation.
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(body)?;
    file.sync_all()
}

#[cfg(not(unix))]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)?;
    file.write_all(body)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROXY: &str = "https://proxy.example";
    const OTHER_PROXY: &str = "https://other.example";

    fn digest(byte: u8) -> String {
        format!("{byte:02x}").repeat(32)
    }

    fn store() -> (tempfile::TempDir, TrustPins) {
        let dir = tempfile::tempdir().unwrap();
        let pins = TrustPins::new(dir.path().join("trust-pins.json"));
        (dir, pins)
    }

    #[test]
    fn first_use_writes_the_pin_and_later_use_matches() {
        let (_dir, pins) = store();
        pins.pin_or_check(PROXY, "router.example", &digest(0xab))
            .expect("first use pins");
        let record = pins.record_for("router.example").unwrap().unwrap();
        assert_eq!(record.digest, digest(0xab));
        assert_eq!(record.proxy_origin, PROXY);
        assert_eq!(record.host, "router.example");

        pins.pin_or_check(PROXY, "router.example", &digest(0xab))
            .expect("the same digest matches");
        pins.check(PROXY, "router.example", &digest(0xab))
            .expect("a stored pin matches");
    }

    #[test]
    fn a_changed_digest_fails_closed() {
        let (_dir, pins) = store();
        pins.pin_or_check(PROXY, "router.example", &digest(0x01))
            .unwrap();
        assert_eq!(
            pins.pin_or_check(PROXY, "router.example", &digest(0x02)),
            Err(PinError::Changed)
        );
        assert_eq!(
            pins.check(PROXY, "router.example", &digest(0x02)),
            Err(PinError::Changed)
        );
    }

    #[test]
    fn a_changed_proxy_for_the_same_host_fails_closed() {
        let (_dir, pins) = store();
        pins.pin_or_check(PROXY, "router.example", &digest(0x01))
            .unwrap();
        assert_eq!(
            pins.pin_or_check(OTHER_PROXY, "router.example", &digest(0x01)),
            Err(PinError::Changed)
        );
        assert_eq!(
            pins.check(OTHER_PROXY, "router.example", &digest(0x01)),
            Err(PinError::Changed)
        );
    }

    #[test]
    fn a_new_host_does_not_join_a_pinned_set() {
        let (_dir, pins) = store();
        pins.pin_or_check(PROXY, "one.example", &digest(0x01))
            .unwrap();
        assert_eq!(
            pins.pin_or_check(PROXY, "two.example", &digest(0x02)),
            Err(PinError::Changed)
        );
        assert_eq!(
            pins.check(PROXY, "two.example", &digest(0x02)),
            Err(PinError::Unreadable)
        );
    }

    #[test]
    fn an_unreadable_store_is_not_first_use() {
        let (dir, pins) = store();
        std::fs::write(dir.path().join("trust-pins.json"), b"{not json").unwrap();
        assert_eq!(
            pins.pin_or_check(PROXY, "router.example", &digest(0x01)),
            Err(PinError::Unreadable)
        );

        let (dir, pins) = store();
        std::fs::write(
            dir.path().join("trust-pins.json"),
            br#"{"router.example":{"proxyOrigin":"https://proxy.example","host":"router.example","digest":"not-a-digest"}}"#,
        )
        .unwrap();
        assert_eq!(
            pins.check(PROXY, "router.example", &digest(0x01)),
            Err(PinError::Unreadable)
        );
    }

    #[test]
    fn the_store_is_keyed_by_host_and_private() {
        let (dir, pins) = store();
        pins.pin_or_check(PROXY, "one.example", &digest(0x01))
            .unwrap();

        let body = std::fs::read_to_string(dir.path().join("trust-pins.json")).unwrap();
        let parsed: BTreeMap<String, PinRecord> = serde_json::from_str(&body).unwrap();
        let record = parsed.get("one.example").unwrap();
        assert_eq!(record.digest, digest(0x01));
        assert_eq!(record.proxy_origin, PROXY);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("trust-pins.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn writing_tightens_an_existing_file() {
        let (dir, _pins) = store();
        let path = dir.path().join("pins.tmp");
        std::fs::write(&path, b"old").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
            write_private(&path, b"new").unwrap();
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        assert_eq!(std::fs::read(&path).unwrap(), b"new");
    }

    #[test]
    fn the_store_reports_the_host_it_accepted_for_a_proxy() {
        let (_dir, pins) = store();
        assert_eq!(pins.accepted_host(PROXY), Ok(None), "nothing pinned yet");
        pins.pin_or_check(PROXY, "router.example", &digest(0x01))
            .unwrap();
        assert_eq!(
            pins.accepted_host(PROXY),
            Ok(Some("router.example".to_string()))
        );
        assert_eq!(
            pins.accepted_host(OTHER_PROXY),
            Ok(None),
            "a host is not reused for another proxy"
        );
        assert_eq!(
            pins.accepted_host("not a proxy"),
            Err(PinError::InvalidProxy)
        );
    }

    #[test]
    fn seeding_replaces_a_pin_the_person_accepted() {
        let (_dir, pins) = store();
        pins.seed(PROXY, "router.example", &digest(0x03)).unwrap();
        pins.check(PROXY, "router.example", &digest(0x03)).unwrap();
        assert_eq!(
            pins.seed(PROXY, "router.example", "nope"),
            Err(PinError::InvalidDigest)
        );
        assert_eq!(
            pins.seed(PROXY, "bad host", &digest(0x03)),
            Err(PinError::InvalidHost)
        );
        assert_eq!(
            pins.seed("proxy.example", "router.example", &digest(0x03)),
            Err(PinError::InvalidProxy)
        );
    }

    #[test]
    fn legacy_native_and_browser_core_pins_are_combined_for_migration() {
        let (dir, pins) = store();
        let browser_digest = digest(0x21);
        let native_digest = digest(0x22);
        let legacy = format!(
            r#"{{"{}":{{"proxyOrigin":"https://core.example","host":"{}","digest":"{}"}}}}"#,
            CORE_PIN_HOST, CORE_PIN_HOST, native_digest
        );
        std::fs::write(dir.path().join("trust-pins.json"), legacy).unwrap();
        pins.import_legacy_pins(
            "https://core.example/",
            &[LegacyPinRecord {
                host: "core.example".to_string(),
                digest: browser_digest.clone(),
            }],
        )
        .unwrap();
        pins.mark_legacy_import_complete("https://core.example/")
            .unwrap();
        let pending = pins
            .release_floors()
            .pending_digests("https://core.example")
            .unwrap();
        assert!(pending.contains(&browser_digest));
        assert!(pending.contains(&native_digest));
        // Legacy records stay untouched and readable.
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            native_digest
        );
    }

    #[test]
    fn unreadable_native_or_bad_browser_legacy_import_fails_closed() {
        let (dir, pins) = store();
        std::fs::write(dir.path().join("trust-pins.json"), b"{broken").unwrap();
        assert_eq!(
            pins.import_legacy_pins("https://proxy.example/", &[])
                .unwrap_err()
                .code,
            crate::core_proxy::ReleaseErrorCode::Storage
        );
        let (_dir2, pins2) = store();
        assert_eq!(
            pins2
                .import_legacy_pins(
                    "https://proxy.example/",
                    &[LegacyPinRecord {
                        host: "proxy.example".to_string(),
                        digest: "not-a-digest".to_string(),
                    }],
                )
                .unwrap_err()
                .code,
            crate::core_proxy::ReleaseErrorCode::Storage
        );
    }

    #[test]
    fn only_native_owned_exact_canonical_origins_are_authorized() {
        let (dir, pins) = store();
        let settings = dir.path().join("native-servers.json");
        std::fs::write(
            &settings,
            br#"{"version":1,"origins":["https://core.example"]}"#,
        )
        .unwrap();
        assert_eq!(
            pins.authorize_origin("https://core.example").unwrap(),
            "https://core.example"
        );
        for bad in [
            "https://Core.example",
            "https://core.example/",
            "https://core.example:443",
            "https://other.example",
            "https://core.example/v1",
        ] {
            assert!(pins.authorize_origin(bad).is_err(), "accepted {bad}");
        }
        assert_eq!(
            pins.authorize_proxy_url("https://core.example/").unwrap(),
            "https://core.example"
        );
        for bad in [
            "https://other.example/",
            "not a url",
            "https://user@core.example/",
            "https://core.example/?q=1",
            "https://core.example/#fragment",
        ] {
            assert!(
                pins.authorize_proxy_url(bad).is_err(),
                "bootstrap accepted {bad}"
            );
        }
    }

    #[test]
    fn seeding_cannot_replace_the_accepted_proxy() {
        let (_dir, pins) = store();
        pins.seed(PROXY, "router.example", &digest(0x01)).unwrap();

        // A re-pin through another proxy is a change of trust, not an update.
        assert_eq!(
            pins.seed(OTHER_PROXY, "router.example", &digest(0x02)),
            Err(PinError::Changed)
        );
        let record = pins.record_for("router.example").unwrap().unwrap();
        assert_eq!(record.proxy_origin, PROXY);
        assert_eq!(record.digest, digest(0x01));

        // The digest may move for the proxy that was accepted.
        pins.seed(PROXY, "router.example", &digest(0x02)).unwrap();
        let record = pins.record_for("router.example").unwrap().unwrap();
        assert_eq!(record.digest, digest(0x02));
        assert_eq!(record.proxy_origin, PROXY);
        pins.check(PROXY, "router.example", &digest(0x02)).unwrap();
    }
    #[test]
    fn seeding_never_writes_the_synthetic_core_pin_and_preserves_other_hosts() {
        let (_dir, pins) = store();
        pins.seed(PROXY, "proxy.example", &digest(0x0a)).unwrap();
        assert!(pins.record_for(CORE_PIN_HOST).unwrap().is_none());
        pins.seed(PROXY, "router.example", &digest(0x0c)).unwrap();
        assert_eq!(
            pins.record_for("proxy.example").unwrap().unwrap().digest,
            digest(0x0a)
        );
        assert_eq!(
            pins.record_for("router.example").unwrap().unwrap().digest,
            digest(0x0c)
        );
    }

    #[test]
    fn seeding_fails_closed_on_a_malformed_or_unreadable_store() {
        let (dir, pins) = store();
        std::fs::write(dir.path().join("trust-pins.json"), b"{broken").unwrap();
        assert_eq!(
            pins.seed(PROXY, "proxy.example", &digest(0x01)),
            Err(PinError::Unreadable)
        );

        let (dir, pins) = store();
        std::fs::create_dir(dir.path().join("trust-pins.json")).unwrap();
        assert_eq!(
            pins.seed(PROXY, "proxy.example", &digest(0x01)),
            Err(PinError::Unreadable)
        );
    }

    #[test]
    fn seeding_ipv6_loopback_hosts_keeps_them_as_unrelated_pins() {
        for (origin, host) in [
            ("http://[::1]", "[::1]"),
            ("http://[::1]", "[::1]"),
            ("http://[::1]:8080", "[::1]:8080"),
        ] {
            let (_dir, pins) = store();
            pins.seed(origin, host, &digest(0x10)).unwrap();
            assert!(pins.record_for(CORE_PIN_HOST).unwrap().is_none());
            assert_eq!(pins.record_for(host).unwrap().unwrap().digest, digest(0x10));
        }
    }

    #[test]
    fn host_validation_accepts_bracketed_ipv6_authorities_and_rejects_malformed() {
        for good in [
            "[::1]",
            "[::1]:8080",
            "[0:0:0:0:0:0:0:1]:443",
            "proxy.example",
            "proxy.example:8443",
            "127.0.0.1:8080",
        ] {
            assert!(is_host(good), "{good} should be a valid host authority");
        }
        for bad in [
            "[::1",
            "::1]",
            "::1",
            "[]",
            "[::1]:",
            "[::1]:abc",
            "[::1]:65536",
            "[::1]:-1",
            "[::1]:8080:90",
            "[not-ipv6]",
            "[::1]extra",
            "proxy.example:",
            "proxy.example:abc",
            "proxy.example:65536",
            "proxy.example:80:90",
        ] {
            assert!(!is_host(bad), "{bad} should be rejected");
        }
    }

    #[test]
    fn public_seed_cannot_write_the_reserved_core_pin() {
        let (dir, pins) = store();
        let accepted = digest(0x21);
        let attempt = digest(0x22);
        let legacy = format!(
            r#"{{"{}":{{"proxyOrigin":"https://proxy.example","host":"{}","digest":"{}"}}}}"#,
            CORE_PIN_HOST, CORE_PIN_HOST, accepted
        );
        std::fs::write(dir.path().join("trust-pins.json"), legacy).unwrap();
        assert_eq!(
            pins.seed(PROXY, CORE_PIN_HOST, &attempt),
            Err(PinError::InvalidHost)
        );
        assert_eq!(
            pins.seed(OTHER_PROXY, "CORE-PROXY", &attempt),
            Err(PinError::InvalidHost)
        );
        assert_eq!(
            pins.pin_or_check(OTHER_PROXY, CORE_PIN_HOST, &attempt),
            Err(PinError::InvalidHost)
        );
        let core = pins.record_for(CORE_PIN_HOST).unwrap().unwrap();
        assert_eq!(core.digest, accepted);
        assert_eq!(core.proxy_origin, PROXY);
    }
}
