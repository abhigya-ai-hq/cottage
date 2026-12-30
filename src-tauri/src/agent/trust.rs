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

/// The pin file, one JSON object keyed by router host.
pub struct TrustPins {
    path: PathBuf,
}

impl TrustPins {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// Record the host if it has no pin, otherwise require the digest and the
    /// proxy to match. This is the only path that writes, and it writes on
    /// first use only: once any host is pinned, a new host does not join the
    /// set silently.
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
            // A pin the webview seeded for another host is the accepted set;
            // discovery choosing a different host is a re-route, not first use.
            None if !pins.is_empty() => Err(PinError::Changed),
            None => {
                pins.insert(host.to_string(), record(proxy_origin, host, digest));
                self.write(&pins)
            }
        }
    }

    /// Require `host` to be pinned to `digest` through `proxy_origin`. A host
    /// without a pin after the first use is unreadable, not first use.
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

    /// Record or check the verified core measurement. This is the native core
    /// proxy pin: it is keyed under [`CORE_PIN_HOST`], never shares a record
    /// with a legacy router host, and lets a legacy-only store migrate on the
    /// first verified core use without discarding the legacy records. A
    /// matching proxy-host webview seed also writes this record. An unreadable
    /// store fails closed, and a changed digest or proxy origin is `Changed`.
    pub fn pin_or_check_core(&self, proxy_origin: &str, digest: &str) -> Result<(), PinError> {
        validate_proxy_digest(proxy_origin, digest)?;
        let mut pins = self.read()?;
        match pins.get(CORE_PIN_HOST) {
            Some(record) if record.digest == digest && record.proxy_origin == proxy_origin => {
                Ok(())
            }
            Some(_) => Err(PinError::Changed),
            None => {
                pins.insert(
                    CORE_PIN_HOST.to_string(),
                    record(proxy_origin, CORE_PIN_HOST, digest),
                );
                self.write(&pins)
            }
        }
    }

    /// Seed a pin from the webview, replacing the digest one the person
    /// accepted before.
    ///
    /// The proxy is not replaceable: a record for this host that was accepted
    /// through another proxy is a change of trust, not a re-pin, even when the
    /// webview asks. Only the digest may move, and only for the same proxy.
    ///
    /// When `host` is the authority host of `proxy_origin` (the same host:port
    /// form a browser URL exposes, including a non-default port), the native
    /// [`CORE_PIN_HOST`] record is also validated and updated, so a changed
    /// measurement accepted by the webview reaches the native guard. Unrelated
    /// legacy router-host seeds never touch the core record.
    pub fn seed(&self, proxy_origin: &str, host: &str, digest: &str) -> Result<(), PinError> {
        validate(proxy_origin, host, digest)?;
        let mut pins = self.read()?;
        if let Some(existing) = pins.get(host) {
            if existing.proxy_origin != proxy_origin {
                return Err(PinError::Changed);
            }
        }
        let seeds_core = proxy_authority_host(proxy_origin)
            .is_some_and(|authority| authority.eq_ignore_ascii_case(host));
        if seeds_core {
            if let Some(existing) = pins.get(CORE_PIN_HOST) {
                if existing.proxy_origin != proxy_origin {
                    return Err(PinError::Changed);
                }
            }
        }
        pins.insert(host.to_string(), record(proxy_origin, host, digest));
        if seeds_core {
            pins.insert(
                CORE_PIN_HOST.to_string(),
                record(proxy_origin, CORE_PIN_HOST, digest),
            );
        }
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

/// The host:port authority a browser URL exposes for `proxy_origin`.
///
/// A default scheme port is omitted, matching `URL.host`; any non-default port
/// is retained. Returns `None` when the origin cannot be parsed as a URL.
fn proxy_authority_host(proxy_origin: &str) -> Option<String> {
    let url = reqwest::Url::parse(proxy_origin).ok()?;
    let raw = url.host_str()?;
    // Browser URL.host keeps brackets around IPv6 authorities; normalize a
    // bare IPv6 host string to that same bracketed form.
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
    fn a_legacy_router_pin_migrates_to_a_core_record_and_then_locks_it() {
        let (_dir, pins) = store();
        pins.seed(PROXY, "router.example", &digest(0x01))
            .expect("the webview seeds a legacy router pin");

        // The first native core verification pins its own record even though
        // the legacy set is non-empty; the legacy record is preserved.
        pins.pin_or_check_core(PROXY, &digest(0xaa))
            .expect("first core verification pins");
        assert_eq!(
            pins.record_for("router.example").unwrap().unwrap().digest,
            digest(0x01)
        );
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            digest(0xaa)
        );

        pins.pin_or_check_core(PROXY, &digest(0xaa))
            .expect("the same measurement matches");
        assert_eq!(
            pins.pin_or_check_core(PROXY, &digest(0xbb)),
            Err(PinError::Changed),
            "a changed core measurement blocks"
        );
        assert_eq!(
            pins.pin_or_check_core(OTHER_PROXY, &digest(0xaa)),
            Err(PinError::Changed),
            "a changed proxy origin blocks"
        );
    }

    #[test]
    fn an_unreadable_store_blocks_core_pinning() {
        let (dir, pins) = store();
        std::fs::write(dir.path().join("trust-pins.json"), b"{broken").unwrap();
        assert_eq!(
            pins.pin_or_check_core(PROXY, &digest(0x01)),
            Err(PinError::Unreadable)
        );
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
    fn seeding_the_proxy_host_updates_the_core_pin_and_unrelated_seeds_do_not() {
        let (_dir, pins) = store();
        let first = digest(0x0a);
        let changed = digest(0x0b);
        pins.seed(PROXY, "proxy.example", &first).unwrap();
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            first
        );
        pins.pin_or_check_core(PROXY, &first)
            .expect("the seeded proxy-host pin allows the core guard digest");

        // The webview later accepts a changed measurement for the same proxy.
        pins.seed(PROXY, "proxy.example", &changed).unwrap();
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            changed
        );
        pins.pin_or_check_core(PROXY, &changed)
            .expect("the re-seeded digest reaches the core guard");

        // Seeding another host leaves the core pin unchanged.
        pins.seed(PROXY, "router.example", &digest(0x0c)).unwrap();
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            changed
        );
    }

    #[test]
    fn seeding_a_proxy_host_matches_url_host_with_a_non_default_port() {
        let (_dir, pins) = store();
        let origin = "https://proxy.example:8443";
        let value = digest(0x0d);
        assert_eq!(
            proxy_authority_host(origin).as_deref(),
            Some("proxy.example:8443")
        );
        pins.seed(origin, "proxy.example", &value).unwrap();
        assert_eq!(
            pins.record_for(CORE_PIN_HOST)
                .unwrap()
                .map(|record| record.digest),
            None,
            "a bare host must not match a non-default port origin"
        );
        pins.seed(origin, "proxy.example:8443", &value).unwrap();
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            value
        );
        assert_eq!(
            proxy_authority_host("https://proxy.example:443").as_deref(),
            Some("proxy.example")
        );
    }

    #[test]
    fn seeding_the_proxy_host_rejects_a_changed_core_proxy_origin() {
        let (_dir, pins) = store();
        pins.pin_or_check_core(PROXY, &digest(0x0e)).unwrap();
        assert_eq!(
            pins.seed(OTHER_PROXY, "other.example", &digest(0x0f)),
            Err(PinError::Changed)
        );
        assert_eq!(
            pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
            digest(0x0e)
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
    fn seeding_ipv6_loopback_proxy_host_updates_core_pin() {
        for (origin, host) in [
            ("http://[::1]", "[::1]"),
            ("http://[::1]:8080", "[::1]:8080"),
        ] {
            let (_dir, pins) = store();
            assert_eq!(proxy_authority_host(origin).as_deref(), Some(host));
            let first = digest(0x10);
            let changed = digest(0x11);
            pins.seed(origin, host, &first).unwrap();
            assert_eq!(
                pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
                first
            );
            pins.pin_or_check_core(origin, &first)
                .expect("the IPv6 proxy-host seed reaches the core pin");
            pins.seed(origin, host, &changed).unwrap();
            assert_eq!(
                pins.record_for(CORE_PIN_HOST).unwrap().unwrap().digest,
                changed
            );
            pins.pin_or_check_core(origin, &changed)
                .expect("the IPv6 re-seed reaches the core pin");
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
    fn public_seed_cannot_overwrite_the_reserved_core_pin() {
        let (_dir, pins) = store();
        let accepted = digest(0x21);
        let attempt = digest(0x22);
        pins.pin_or_check_core(PROXY, &accepted).unwrap();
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
        pins.pin_or_check_core(PROXY, &accepted)
            .expect("internal core pin load/store still works");
    }
}
