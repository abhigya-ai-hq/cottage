//! The `cottage-agent` binary: `serve`, `attach --stdio`, and `version`.

use std::path::PathBuf;
use std::process::ExitCode;

#[cfg(unix)]
const USAGE: &str = "\
cottage-agent <command>

Commands:
  serve    [--socket PATH]          Run the daemon in the foreground
  attach   --stdio [--socket PATH]  Bridge stdin and stdout to the daemon
  version                           Print the crate and protocol versions
  help                              Print this message
";

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Serve { socket: Option<PathBuf> },
    Attach { socket: Option<PathBuf> },
    Version,
    Help,
}

#[cfg(unix)]
fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = match parse(&args) {
        Ok(command) => command,
        Err(message) => {
            eprintln!("cottage-agent: {message}");
            eprint!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    match command {
        Command::Help => {
            print!("{USAGE}");
            ExitCode::SUCCESS
        }
        Command::Version => {
            println!("{}", cottage_agent::attach::version_line());
            ExitCode::SUCCESS
        }
        Command::Serve { socket } => {
            init_tracing();
            let runtime = match runtime() {
                Ok(runtime) => runtime,
                Err(error) => {
                    eprintln!("cottage-agent: {error}");
                    return ExitCode::FAILURE;
                }
            };
            match runtime.block_on(cottage_agent::serve(socket)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("cottage-agent: {error}");
                    ExitCode::FAILURE
                }
            }
        }
        Command::Attach { socket } => {
            let socket = match socket.map(Ok).unwrap_or_else(default_socket) {
                Ok(socket) => socket,
                Err(error) => {
                    eprintln!("cottage-agent: {error}");
                    return ExitCode::FAILURE;
                }
            };
            let runtime = match runtime() {
                Ok(runtime) => runtime,
                Err(error) => {
                    eprintln!("cottage-agent: {error}");
                    return ExitCode::FAILURE;
                }
            };
            let outcome = runtime.block_on(cottage_agent::attach::attach(&socket));
            // The bridge is done. A stdin read still parked on the blocking
            // pool must not keep the process alive after the daemon closed;
            // output was flushed before the bridge returned.
            runtime.shutdown_timeout(std::time::Duration::ZERO);
            match outcome {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!(
                        "cottage-agent: cannot attach to '{}': {error}",
                        socket.display()
                    );
                    ExitCode::FAILURE
                }
            }
        }
    }
}

#[cfg(not(unix))]
fn main() -> ExitCode {
    eprintln!(
        "cottage-agent: the daemon runs on Linux and macOS only; \
         this build target is unsupported"
    );
    ExitCode::from(2)
}

#[cfg(unix)]
fn default_socket() -> Result<PathBuf, String> {
    cottage_agent::RuntimePaths::default_paths()
        .map(|paths| paths.socket)
        .map_err(|error| error.to_string())
}

#[cfg(unix)]
fn runtime() -> Result<tokio::runtime::Runtime, std::io::Error> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
}

/// Logs go to stderr so stdout stays a clean JSON-RPC channel for `attach`.
#[cfg(unix)]
fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}

#[cfg(unix)]
fn parse(args: &[String]) -> Result<Command, String> {
    let Some((first, rest)) = args.split_first() else {
        return Ok(Command::Help);
    };
    match first.as_str() {
        "serve" => {
            let (_, socket) = parse_flags(rest, false)?;
            Ok(Command::Serve { socket })
        }
        "attach" => {
            let (stdio, socket) = parse_flags(rest, true)?;
            if !stdio {
                return Err("attach requires --stdio".to_owned());
            }
            Ok(Command::Attach { socket })
        }
        "version" if rest.is_empty() => Ok(Command::Version),
        "version" => Err("version takes no arguments".to_owned()),
        "help" | "--help" | "-h" if rest.is_empty() => Ok(Command::Help),
        other => Err(format!("unknown command '{other}'")),
    }
}

/// Parses `--stdio` (attach only) and `--socket PATH` in any order.
#[cfg(unix)]
fn parse_flags(args: &[String], allow_stdio: bool) -> Result<(bool, Option<PathBuf>), String> {
    let mut stdio = false;
    let mut socket = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--stdio" if allow_stdio => stdio = true,
            "--stdio" => return Err("--stdio is only valid for attach".to_owned()),
            "--socket" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--socket needs a path".to_owned())?;
                if value.is_empty() {
                    return Err("--socket needs a non-empty path".to_owned());
                }
                socket = Some(PathBuf::from(value));
            }
            other => return Err(format!("unexpected argument '{other}'")),
        }
        index += 1;
    }
    Ok((stdio, socket))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn no_arguments_prints_help() {
        assert_eq!(parse(&[]).expect("help"), Command::Help);
    }

    #[test]
    fn serve_takes_an_optional_socket() {
        assert_eq!(
            parse(&args(&["serve"])).expect("serve"),
            Command::Serve { socket: None }
        );
        assert_eq!(
            parse(&args(&["serve", "--socket", "/tmp/agent.sock"])).expect("serve"),
            Command::Serve {
                socket: Some(PathBuf::from("/tmp/agent.sock"))
            }
        );
    }

    #[test]
    fn attach_requires_stdio() {
        assert_eq!(
            parse(&args(&["attach", "--stdio"])).expect("attach"),
            Command::Attach { socket: None }
        );
        assert!(parse(&args(&["attach"])).is_err());
        assert!(parse(&args(&["attach", "--stdio", "--socket"])).is_err());
    }

    #[test]
    fn flags_are_rejected_where_they_do_not_belong() {
        assert!(parse(&args(&["serve", "--stdio"])).is_err());
        assert!(parse(&args(&["serve", "--unknown"])).is_err());
        assert!(parse(&args(&["version", "extra"])).is_err());
        assert!(parse(&args(&["bogus"])).is_err());
    }

    #[test]
    fn version_and_help_parse_without_extra_arguments() {
        assert_eq!(
            parse(&args(&["version"])).expect("version"),
            Command::Version
        );
        assert_eq!(parse(&args(&["help"])).expect("help"), Command::Help);
    }
}
