//! SSH host discovery from the user's OpenSSH config.
//!
//! The app reads the aliases `~/.ssh/config` declares, and appends a host block
//! only when the reader explicitly adds one in Hosts. It never resolves a host
//! itself: `ssh` receives the alias and applies `HostName`, `User`, `Port`,
//! and every directive this module does not model.
//!
//! Parsing is deliberately small and literal. Keys are case-insensitive, a
//! `Host` line starts a block and may name several aliases, and a later block
//! replaces the earlier values for the aliases it repeats. Wildcard blocks,
//! `Match` blocks, and `Include` are skipped in v1: an alias the user can type
//! is the only thing that is offered. A line is a comment only when `#` is the
//! first non-whitespace character; inline comments are not stripped, matching
//! OpenSSH. On a `Host` line, arguments after a `#` token are dropped so a
//! stray note does not become an alias.
//!
//! Every alias is validated before it is returned: a pattern (`*`, `?`), an
//! exclusion (`!corp`), a control character, or anything else `ssh` cannot take
//! as a destination is skipped rather than surfaced.
//!
//! # Display metadata is best effort
//!
//! `hostname`, `user`, and `port` describe the block that declared the alias;
//! they are hints for the picker, not a resolution of the connection. OpenSSH
//! merges directives from every matching block, including `Host *` defaults,
//! first value winning, while this parser keeps only the last literal block and
//! drops wildcard-only blocks. Connections are unaffected because
//! [`SshHost::ssh_target`] hands `ssh` the alias and `ssh` applies the real
//! config; the metadata can lag behind `ssh -G` for wildcard or duplicate
//! blocks. Do not gate behaviour on it.

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};

/// The port `ssh` uses when a block names none.
pub const DEFAULT_PORT: u16 = 22;

/// One connectable host block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SshHost {
    /// The name the user typed and `ssh` receives.
    pub alias: String,
    /// The `HostName` value, when the block sets one.
    ///
    /// A display hint only; `ssh` resolves the alias itself.
    pub hostname: Option<String>,
    /// The `User` value, when the block sets one.
    ///
    /// A display hint only; `ssh` resolves the alias itself.
    pub user: Option<String>,
    /// The `Port` value, or [`DEFAULT_PORT`].
    ///
    /// A display hint only; `ssh` resolves the alias itself.
    pub port: u16,
}

impl SshHost {
    /// The single host argument `ssh` receives.
    ///
    /// The alias, not the hostname: `ssh` resolves it through the same config
    /// this module read, so user, port, proxy, and identity files all apply.
    #[cfg(test)]
    pub fn ssh_target(&self) -> &str {
        &self.alias
    }
}

/// Why the config could not be loaded or an alias refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostError {
    /// A `Port` directive is not a number this build can use.
    InvalidPort {
        /// The 1-based line that carries the directive.
        line: usize,
    },
    /// A value is not safe to hand to `ssh` as a host argument.
    InvalidAlias,
    /// The config exists but could not be read.
    Read {
        /// The file that failed.
        path: PathBuf,
        /// The operating system message.
        message: String,
    },
}

impl fmt::Display for HostError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPort { line } => write!(
                formatter,
                "line {line}: Port must be a number from 1 to 65535"
            ),
            Self::InvalidAlias => formatter.write_str(
                "invalid SSH host alias: use letters, digits, '.', '_' or '-' and do not start with '-'",
            ),
            Self::Read { path, message } => {
                write!(formatter, "could not read {}: {message}", path.display())
            }
        }
    }
}

impl std::error::Error for HostError {}

/// The default config path: `$HOME/.ssh/config`.
pub fn default_ssh_config() -> PathBuf {
    match std::env::var_os("HOME") {
        Some(home) if !home.is_empty() => PathBuf::from(home).join(".ssh").join("config"),
        _ => PathBuf::from(".ssh").join("config"),
    }
}

/// Reads and parses one config file.
///
/// A missing file is not an error: a fresh install has no config, and the host
/// list is simply empty. Any other read failure is reported so a permissions
/// problem is visible instead of looking like an empty config.
pub fn load_ssh_config(path: &Path) -> Result<Vec<SshHost>, HostError> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(HostError::Read {
                path: path.to_path_buf(),
                message: error.to_string(),
            })
        }
    };
    parse_ssh_config(&text)
}

/// One validated host block ready to append to an SSH config.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostBlock {
    /// The validated alias.
    pub alias: String,
    /// The trimmed hostname.
    pub hostname: String,
    /// The trimmed user, when one was supplied and non-empty.
    pub user: Option<String>,
    /// The validated port.
    pub port: u16,
}

/// Validates and normalizes one host block before any file is touched.
///
/// Values are checked so no whitespace, control character, or shell
/// metacharacter can reach the config file. The returned fields are the exact
/// values [`append_ssh_host`] writes.
pub fn validate_host_block(
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    port: u16,
) -> Result<HostBlock, &'static str> {
    validate_alias(alias).map_err(|_| "host-alias-invalid")?;
    let hostname = hostname.trim();
    let hostname_ok = !hostname.is_empty()
        && hostname.len() <= 253
        && !hostname.starts_with('-')
        && hostname
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'));
    if !hostname_ok {
        return Err("host-hostname-invalid");
    }
    let user = user.map(str::trim).filter(|value| !value.is_empty());
    if let Some(user) = user {
        let user_ok = user.len() <= 64
            && !user.starts_with('-')
            && user
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !user_ok {
            return Err("host-user-invalid");
        }
    }
    if port == 0 {
        return Err("host-port-invalid");
    }
    Ok(HostBlock {
        alias: alias.to_owned(),
        hostname: hostname.to_owned(),
        user: user.map(str::to_owned),
        port,
    })
}

/// A host block the reader asked Hosts to add to their SSH config.
///
/// The write is append-only behind a fixed marker. Values are validated first
/// so no whitespace, control character, or shell metacharacter can reach the
/// config file, and an alias already declared by the file is refused rather
/// than duplicated.
pub fn append_ssh_host(
    path: &Path,
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    port: u16,
) -> Result<SshHost, &'static str> {
    use std::io::Write as _;

    let block_fields = validate_host_block(alias, hostname, user, port)?;
    let existing = load_ssh_config(path).map_err(|_| "host-config-read")?;
    if existing
        .iter()
        .any(|host| host.alias.eq_ignore_ascii_case(&block_fields.alias))
    {
        return Err("host-exists");
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "host-config-write")?;
    }
    let needs_newline = match std::fs::read_to_string(path) {
        Ok(text) => !text.is_empty() && !text.ends_with('\n'),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => return Err("host-config-read"),
    };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|_| "host-config-write")?;
    let mut block = String::new();
    if needs_newline {
        block.push('\n');
    }
    block.push_str("\n# Cottage host: ");
    block.push_str(&block_fields.alias);
    block.push_str("\nHost ");
    block.push_str(&block_fields.alias);
    block.push_str("\n    HostName ");
    block.push_str(&block_fields.hostname);
    if let Some(user) = &block_fields.user {
        block.push_str("\n    User ");
        block.push_str(user);
    }
    block.push_str(&format!("\n    Port {}\n", block_fields.port));
    file.write_all(block.as_bytes())
        .map_err(|_| "host-config-write")?;
    Ok(SshHost {
        alias: block_fields.alias,
        hostname: Some(block_fields.hostname),
        user: block_fields.user,
        port: block_fields.port,
    })
}

/// Checks a host argument before it reaches `ssh`.
///
/// The alias must be non-empty, must not start with `-` (which `ssh` would read
/// as an option), and must use only letters, digits, `.`, `_`, or `-`. That
/// admits every alias OpenSSH can declare and rules out whitespace and shell
/// metacharacters.
pub fn validate_alias(alias: &str) -> Result<(), HostError> {
    let allowed = alias
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-'));
    if alias.is_empty() || alias.len() > 128 || alias.starts_with('-') || !allowed {
        return Err(HostError::InvalidAlias);
    }
    Ok(())
}

/// One `Host` block while it is being read.
struct Block {
    aliases: Vec<String>,
    hostname: Option<String>,
    user: Option<String>,
    port: u16,
}

impl Block {
    /// Starts a block from the `Host` arguments, keeping only usable aliases.
    ///
    /// Wildcard patterns are skipped in v1, arguments after a `#` token are
    /// dropped, one pair of surrounding quotes is removed, and every remaining
    /// alias must pass [`validate_alias`]. An invalid alias is simply absent
    /// from the host list.
    fn new(arguments: &str) -> Self {
        Self {
            aliases: arguments
                .split_whitespace()
                .take_while(|alias| !alias.starts_with('#'))
                .map(unquote)
                .filter(|alias| !alias.contains('*') && !alias.contains('?'))
                .filter(|alias| validate_alias(alias).is_ok())
                .map(str::to_owned)
                .collect(),
            hostname: None,
            user: None,
            port: DEFAULT_PORT,
        }
    }
}

fn parse_ssh_config(text: &str) -> Result<Vec<SshHost>, HostError> {
    let mut hosts: Vec<SshHost> = Vec::new();
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut block: Option<Block> = None;

    for (offset, raw) in text.lines().enumerate() {
        let line_number = offset + 1;
        let line = raw.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (keyword, arguments) = match line.split_once(char::is_whitespace) {
            Some((keyword, rest)) => (keyword, rest.trim()),
            None => (line, ""),
        };

        match keyword.to_ascii_lowercase().as_str() {
            "host" => {
                flush(&mut hosts, &mut positions, block.take());
                block = Some(Block::new(arguments));
            }
            // `Match` conditions are not modelled in v1, so the block is read
            // into a block with no aliases and discarded at the next `Host`.
            "match" => {
                flush(&mut hosts, &mut positions, block.take());
                block = Some(Block::new(""));
            }
            // `Include` is skipped in v1. The directive is ignored rather than
            // followed, so a host declared only in an included file is absent.
            "include" => {}
            "hostname" | "user" | "port" => {
                let Some(current) = block.as_mut() else {
                    continue;
                };
                match keyword.to_ascii_lowercase().as_str() {
                    "hostname" => current.hostname = first_argument(arguments),
                    "user" => current.user = first_argument(arguments),
                    _ => {
                        let value = first_argument(arguments).unwrap_or_default();
                        let port = value
                            .parse::<u16>()
                            .ok()
                            .filter(|port| *port > 0)
                            .ok_or(HostError::InvalidPort { line: line_number })?;
                        current.port = port;
                    }
                }
            }
            _ => {}
        }
    }

    flush(&mut hosts, &mut positions, block.take());
    Ok(hosts)
}

fn first_argument(arguments: &str) -> Option<String> {
    arguments
        .split_whitespace()
        .next()
        .map(unquote)
        .map(str::to_owned)
        .filter(|value| !value.is_empty())
}

/// Removes one pair of matching surrounding quotes, as OpenSSH allows.
///
/// A value is quoted only when the first and last character are the same quote
/// and the value is at least two characters long. Anything else is returned
/// unchanged, including a lone quote or mismatched pairs.
fn unquote(value: &str) -> &str {
    for quote in ['"', '\''] {
        if value.len() >= 2 && value.starts_with(quote) && value.ends_with(quote) {
            return &value[1..value.len() - 1];
        }
    }
    value
}

/// Adds a finished block, replacing an alias an earlier block already declared.
fn flush(hosts: &mut Vec<SshHost>, positions: &mut HashMap<String, usize>, block: Option<Block>) {
    let Some(block) = block else {
        return;
    };
    for alias in block.aliases {
        // `Block::new` already filtered, but a hand-built block must not be
        // able to put a string into the list that `ssh` would refuse.
        if validate_alias(&alias).is_err() {
            continue;
        }
        let host = SshHost {
            alias: alias.clone(),
            hostname: block.hostname.clone(),
            user: block.user.clone(),
            port: block.port,
        };
        match positions.get(&alias) {
            Some(position) => hosts[*position] = host,
            None => {
                positions.insert(alias, hosts.len());
                hosts.push(host);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Vec<SshHost> {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("config");
        std::fs::write(&path, text).expect("write config");
        load_ssh_config(&path).expect("config")
    }

    #[test]
    fn reads_a_block_with_several_aliases() {
        let hosts = parse("Host web db\n  HostName example.com\n  User deploy\n  Port 2222\n");
        assert_eq!(hosts.len(), 2);
        for host in &hosts {
            assert_eq!(host.hostname.as_deref(), Some("example.com"));
            assert_eq!(host.user.as_deref(), Some("deploy"));
            assert_eq!(host.port, 2222);
        }
        assert_eq!(hosts[0].alias, "web");
        assert_eq!(hosts[1].alias, "db");
        assert_eq!(hosts[0].ssh_target(), "web");
    }

    #[test]
    fn defaults_the_port_and_leaves_unknown_fields_empty() {
        let hosts = parse("Host web\n");
        assert_eq!(
            hosts,
            vec![SshHost {
                alias: "web".into(),
                hostname: None,
                user: None,
                port: DEFAULT_PORT,
            }]
        );
    }

    #[test]
    fn ignores_comments_and_blank_lines() {
        let hosts = parse("# a comment\n\n   # indented\nHost web\n\tHostName  example.com\n\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].hostname.as_deref(), Some("example.com"));
    }

    #[test]
    fn skips_wildcard_aliases_but_keeps_literal_ones() {
        let hosts = parse("Host *.example.com\n  User skipped\nHost web *.internal\n  User kept\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "web");
        assert_eq!(hosts[0].user.as_deref(), Some("kept"));
    }

    #[test]
    fn skips_match_and_include_blocks() {
        let hosts = parse(
            "Host web\n  User deploy\nMatch host internal\n  User ignored\nHost db\n  User other\nInclude other.conf\n",
        );
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[1].user.as_deref(), Some("other"));
    }

    #[test]
    fn reads_keys_without_regard_to_case() {
        let hosts = parse("HOST web\nHOSTNAME example.com\nUSER deploy\nPORT 2200\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].hostname.as_deref(), Some("example.com"));
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[0].port, 2200);
    }

    #[test]
    fn a_later_block_replaces_an_earlier_one() {
        let hosts =
            parse("Host web\n  HostName old.example.com\n  Port 1111\nHost web\n  User deploy\n");
        assert_eq!(
            hosts,
            vec![SshHost {
                alias: "web".into(),
                hostname: None,
                user: Some("deploy".into()),
                port: DEFAULT_PORT,
            }]
        );
    }

    #[test]
    fn strips_one_pair_of_quotes_from_aliases_and_values() {
        let hosts =
            parse("Host \"web\"\n  HostName \"example.com\"\n  User \"deploy\"\n  Port \"2222\"\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "web");
        assert_eq!(hosts[0].hostname.as_deref(), Some("example.com"));
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[0].port, 2222);

        let hosts = parse("Host 'db'\n  Port '2200'\n");
        assert_eq!(hosts[0].alias, "db");
        assert_eq!(hosts[0].port, 2200);

        // A mismatched pair is not a quoted value, so the alias stays invalid.
        assert!(parse("Host \"web\n").is_empty());
        assert!(parse("Host web\"\n").is_empty());
    }

    #[test]
    fn rejects_aliases_that_ssh_cannot_take() {
        let hosts = parse(concat!(
            "Host * !corp\n  User skipped\n",
            "Host web # note\n  User kept\n",
            "Host $bad `tick`\n  User skipped\n",
            "Host ok\n",
        ));
        assert_eq!(
            hosts
                .iter()
                .map(|host| host.alias.as_str())
                .collect::<Vec<_>>(),
            vec!["web", "ok"]
        );
        assert_eq!(hosts[0].user.as_deref(), Some("kept"));
    }

    #[test]
    fn rejects_control_and_ansi_aliases() {
        let hosts = parse("Host web\u{1b}[31m\nHost good\nHost \u{7}bell\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "good");
    }

    #[test]
    fn wildcard_blocks_do_not_supply_display_defaults() {
        // Pinned: metadata is best effort, not a resolution of `ssh -G`.
        let hosts = parse("Host *\n  Port 2222\n  User root\nHost web\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "web");
        assert_eq!(hosts[0].port, DEFAULT_PORT);
        assert_eq!(hosts[0].user, None);
    }

    #[test]
    fn a_missing_file_is_an_empty_list() {
        let directory = tempfile::tempdir().expect("tempdir");
        let hosts = load_ssh_config(&directory.path().join("absent")).expect("missing is empty");
        assert!(hosts.is_empty());
    }

    #[test]
    fn an_invalid_port_fails_the_file() {
        let error = parse_err("Host web\n  Port 70000\n");
        assert_eq!(error, HostError::InvalidPort { line: 2 });

        let error = parse_err("Host web\n\n  Port not-a-number\n");
        assert_eq!(error, HostError::InvalidPort { line: 3 });
    }

    #[test]
    fn validates_aliases() {
        for alias in ["web", "build-host", "db_1", "10.0.0.4", "a"] {
            assert!(validate_alias(alias).is_ok(), "accepts {alias}");
        }
        let longest = "x".repeat(128);
        assert!(
            validate_alias(&longest).is_ok(),
            "the longest alias is accepted"
        );
        let too_long = "x".repeat(129);
        for alias in [
            "",
            " web",
            "web ",
            "-oProxyCommand=x",
            "web;rm",
            "$(id)",
            "web/two",
            "ü",
            too_long.as_str(),
        ] {
            assert_eq!(validate_alias(alias), Err(HostError::InvalidAlias));
        }
    }

    #[test]
    fn appends_a_new_host_block_and_keeps_existing_config() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join(".ssh").join("config");
        std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir");
        std::fs::write(&path, "Host web\n  User kept\n").expect("seed config");

        let added = append_ssh_host(&path, "prod", "prod.example.com", Some("deploy"), 2222)
            .expect("added");
        assert_eq!(added.alias, "prod");
        assert_eq!(added.hostname.as_deref(), Some("prod.example.com"));
        assert_eq!(added.user.as_deref(), Some("deploy"));
        assert_eq!(added.port, 2222);

        let hosts = load_ssh_config(&path).expect("parse appended");
        assert_eq!(
            hosts.iter().map(|h| h.alias.as_str()).collect::<Vec<_>>(),
            vec!["web", "prod"]
        );
        assert_eq!(hosts[0].user.as_deref(), Some("kept"));
        assert_eq!(hosts[1].hostname.as_deref(), Some("prod.example.com"));
        assert_eq!(hosts[1].port, 2222);
        let text = std::fs::read_to_string(&path).expect("read");
        assert!(text.contains("# Cottage host: prod"));
    }

    #[test]
    fn append_refuses_duplicate_and_unsafe_values() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("config");
        std::fs::write(&path, "Host Web\n  HostName web.example.com\n").expect("seed");
        assert_eq!(
            append_ssh_host(&path, "web", "prod.example.com", None, DEFAULT_PORT),
            Err("host-exists")
        );
        assert_eq!(
            append_ssh_host(&path, "bad name", "prod.example.com", None, DEFAULT_PORT),
            Err("host-alias-invalid")
        );
        assert_eq!(
            append_ssh_host(&path, "prod", "-oProxyCommand=x", None, DEFAULT_PORT),
            Err("host-hostname-invalid")
        );
        assert_eq!(
            append_ssh_host(
                &path,
                "prod",
                "prod.example.com",
                Some("de ploy"),
                DEFAULT_PORT
            ),
            Err("host-user-invalid")
        );
        assert_eq!(
            append_ssh_host(&path, "prod", "prod.example.com", None, 0),
            Err("host-port-invalid")
        );
        let text = std::fs::read_to_string(&path).expect("read");
        assert!(!text.contains("Cottage host"));
    }

    #[test]
    fn validates_and_normalizes_a_host_block_without_writing() {
        let block = validate_host_block("prod", "  prod.example.com  ", Some("  deploy  "), 2222)
            .expect("valid block");
        assert_eq!(
            block,
            HostBlock {
                alias: "prod".into(),
                hostname: "prod.example.com".into(),
                user: Some("deploy".into()),
                port: 2222,
            }
        );

        let no_user = validate_host_block("prod", "prod.example.com", Some("   "), 22)
            .expect("blank user is omitted");
        assert_eq!(no_user.user, None);

        assert_eq!(
            validate_host_block("bad name", "prod.example.com", None, 22),
            Err("host-alias-invalid")
        );
        assert_eq!(
            validate_host_block("prod", "-oProxyCommand=x", None, 22),
            Err("host-hostname-invalid")
        );
        assert_eq!(
            validate_host_block("prod", "prod.example.com", Some("de ploy"), 22),
            Err("host-user-invalid")
        );
        assert_eq!(
            validate_host_block("prod", "prod.example.com", None, 0),
            Err("host-port-invalid")
        );
    }

    fn parse_err(text: &str) -> HostError {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("config");
        std::fs::write(&path, text).expect("write config");
        load_ssh_config(&path).expect_err("config must be refused")
    }
}
