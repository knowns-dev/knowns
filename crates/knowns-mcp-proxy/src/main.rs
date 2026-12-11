mod bridge;
mod engine;
mod engine_mgr;
mod fast_path;
mod hub;
mod paths;
mod protocol;
mod rpc;
#[cfg(unix)]
mod server_unix;
#[cfg(windows)]
mod server_windows;
mod store;
mod transport;
#[cfg(unix)]
mod transport_unix;
#[cfg(windows)]
mod transport_windows;

use std::env;
use std::process;

use bridge::{connect_or_start_daemon, run_bridge, ProxyConfig};
use hub::HubConfig;

#[derive(Debug, PartialEq, Eq)]
enum Mode {
    Proxy {
        project: String,
        pinned_version: Option<String>,
        explicit_engine: Option<String>,
    },
    HubDaemon {
        pinned_version: Option<String>,
        explicit_engine: Option<String>,
    },
    LauncherHandoff(Vec<String>),
    ShowVersion,
    ShowHelp,
}

fn invoked_as_launcher() -> bool {
    let Some(exe) = env::current_exe().ok() else {
        return false;
    };
    let stem = exe
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(stem.as_str(), "knowns" | "kn")
}

fn parse_mode(args: Vec<String>, as_launcher: bool) -> Result<Mode, String> {
    let default_version = env::var("KNOWNS_PROXY_VERSION")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(first) = args.first().map(String::as_str) {
        if matches!(first, "--daemon" | "__hub") {
            let mut pinned_version = default_version;
            let mut explicit_engine = None;
            let mut iter = args.into_iter().skip(1);
            while let Some(arg) = iter.next() {
                match arg.as_str() {
                    "--engine-version" => {
                        pinned_version = Some(
                            iter.next()
                                .ok_or_else(|| "--engine-version requires a version".to_string())?,
                        );
                    }
                    "--engine" => {
                        explicit_engine = Some(
                            iter.next()
                                .ok_or_else(|| "--engine requires a binary path".to_string())?,
                        );
                    }
                    other => {
                        if let Some(v) = other.strip_prefix("--engine-version=") {
                            pinned_version = Some(v.to_string());
                        } else if let Some(v) = other.strip_prefix("--engine=") {
                            explicit_engine = Some(v.to_string());
                        } else {
                            return Err(format!("unrecognized --daemon argument: {other}"));
                        }
                    }
                }
            }
            return Ok(Mode::HubDaemon {
                pinned_version,
                explicit_engine,
            });
        }
    }

    // D10 launcher mode: when installed as `knowns` / `kn`, anything other than
    // `mcp --stdio [--project ...]` hands off transparently to `knowns-engine`.
    if as_launcher {
        if let Some((project, pinned_version, explicit_engine)) =
            try_parse_mcp_stdio(&args, default_version.clone())
        {
            return Ok(Mode::Proxy {
                project,
                pinned_version,
                explicit_engine,
            });
        }
        return Ok(Mode::LauncherHandoff(args));
    }

    // Standalone `knowns-mcp-proxy` invocation.
    let mut project = String::new();
    let mut pinned_version = default_version;
    let mut explicit_engine = None;

    let mut iter = args.into_iter().peekable();
    if iter.peek().map(String::as_str) == Some("mcp") {
        let _ = iter.next();
    }

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--stdio" => {}
            "--version" | "-V" => return Ok(Mode::ShowVersion),
            "--help" | "-h" => return Ok(Mode::ShowHelp),
            "--project" => {
                project = iter
                    .next()
                    .ok_or_else(|| "--project requires a directory path".to_string())?;
            }
            "--engine-version" => {
                pinned_version = Some(
                    iter.next()
                        .ok_or_else(|| "--engine-version requires a version string".to_string())?,
                );
            }
            "--engine" => {
                explicit_engine = Some(
                    iter.next()
                        .ok_or_else(|| "--engine requires a binary path".to_string())?,
                );
            }
            other => {
                if let Some(v) = other.strip_prefix("--project=") {
                    project = v.to_string();
                } else if let Some(v) = other.strip_prefix("--engine-version=") {
                    pinned_version = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--engine=") {
                    explicit_engine = Some(v.to_string());
                } else {
                    return Err(format!("unrecognized argument: {other}"));
                }
            }
        }
    }

    if project.is_empty() {
        if let Ok(p) = env::var("KNOWNS_PROJECT") {
            project = p;
        }
    }

    Ok(Mode::Proxy {
        project,
        pinned_version,
        explicit_engine,
    })
}

fn try_parse_mcp_stdio(
    args: &[String],
    mut pinned_version: Option<String>,
) -> Option<(String, Option<String>, Option<String>)> {
    if args.first().map(String::as_str) != Some("mcp") {
        return None;
    }
    let mut stdio = false;
    let mut project = String::new();
    let mut explicit_engine = None;
    let mut i = 1;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--stdio" {
            stdio = true;
        } else if a == "--project" && i + 1 < args.len() {
            i += 1;
            project = args[i].clone();
        } else if let Some(v) = a.strip_prefix("--project=") {
            project = v.to_string();
        } else if a == "--engine-version" && i + 1 < args.len() {
            i += 1;
            pinned_version = Some(args[i].clone());
        } else if let Some(v) = a.strip_prefix("--engine-version=") {
            pinned_version = Some(v.to_string());
        } else if a == "--engine" && i + 1 < args.len() {
            i += 1;
            explicit_engine = Some(args[i].clone());
        } else {
            let v = a.strip_prefix("--engine=")?;
            explicit_engine = Some(v.to_string());
        }
        i += 1;
    }
    if !stdio {
        return None;
    }
    if project.is_empty() {
        if let Ok(p) = env::var("KNOWNS_PROJECT") {
            project = p;
        }
    }
    Some((project, pinned_version, explicit_engine))
}

fn print_help() {
    println!(
        "knowns-mcp-proxy {} — unified Rust MCP thin proxy & hybrid hub daemon (proxy_protocol 1)\n\
         \n\
         Usage:\n\
           knowns-mcp-proxy [mcp] [--stdio] [--project <dir>] [--engine <bin>] [--engine-version <ver>]\n\
           knowns-mcp-proxy --daemon [--engine <bin>] [--engine-version <ver>]\n\
         \n\
         Environment:\n\
           KNOWNS_MCP_PROXY=0       Bypass proxy/hub and run `knowns mcp --stdio` directly\n\
           KNOWNS_ENGINE_IDLE_MS    Auto-sleep Bun engine after idle ms (default 120000; 0 disables)\n\
           KNOWNS_HUB_IDLE_MS       Exit empty Hub after idle ms (default 600000; 0 disables)\n\
           KNOWNS_PROJECT=<dir>     Default project root if --project is omitted\n\
           KNOWNS_RUNTIME_ROOT      Override runtime root directory (default ~/.knowns/runtime)\n\
           KNOWNS_ENGINE_BIN        Explicit path to knowns engine binary\n\
           KNOWNS_PROXY_VERSION     Pin daemon descriptor version (default: auto-discover)",
        env!("CARGO_PKG_VERSION")
    );
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mode = match parse_mode(args, invoked_as_launcher()) {
        Ok(m) => m,
        Err(msg) => {
            eprintln!("knowns-mcp-proxy: {msg}");
            process::exit(2);
        }
    };

    match mode {
        Mode::ShowHelp => {
            print_help();
        }
        Mode::ShowVersion => {
            println!("knowns-mcp-proxy {}", env!("CARGO_PKG_VERSION"));
        }
        Mode::HubDaemon {
            pinned_version,
            explicit_engine,
        } => {
            let code = hub::run_hub(HubConfig {
                explicit_engine,
                pinned_version,
            });
            process::exit(code);
        }
        Mode::LauncherHandoff(raw_args) => {
            match engine::find_engine(None) {
                Some(bin) => process::exit(engine::handoff_to_engine(&bin, &raw_args)),
                None => {
                    eprintln!("knowns: knowns-engine binary was not found");
                    process::exit(127);
                }
            }
        }
        Mode::Proxy {
            project,
            pinned_version,
            explicit_engine,
        } => {
            let cwd = match paths::current_abs_cwd() {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("knowns-mcp-proxy: {e}");
                    process::exit(1);
                }
            };

            let disabled = env::var("KNOWNS_MCP_PROXY")
                .map(|v| v.trim() == "0")
                .unwrap_or(false);

            if disabled {
                match engine::find_engine(explicit_engine.as_deref()) {
                    Some(bin) => process::exit(engine::run_fallback_stdio(&bin, &project, &cwd)),
                    None => {
                        eprintln!(
                            "knowns-mcp-proxy: KNOWNS_MCP_PROXY=0 set but knowns engine binary was not found"
                        );
                        process::exit(127);
                    }
                }
            }

            let cfg = ProxyConfig {
                cwd: cwd.clone(),
                project: project.clone(),
                pinned_version,
                explicit_engine: explicit_engine.clone(),
            };

            match connect_or_start_daemon(&cfg) {
                Ok(session) => {
                    let code = run_bridge(session);
                    process::exit(code);
                }
                Err(err) => {
                    eprintln!(
                        "knowns-mcp-proxy: shared engine unavailable ({}), falling back to in-process server",
                        err.detail()
                    );
                    match engine::find_engine(explicit_engine.as_deref()) {
                        Some(bin) => {
                            process::exit(engine::run_fallback_stdio(&bin, &project, &cwd))
                        }
                        None => {
                            eprintln!(
                                "knowns-mcp-proxy: cannot find knowns engine binary for fallback"
                            );
                            process::exit(127);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proxy_hub_and_launcher_modes() {
        let p = parse_mode(
            vec!["mcp".into(), "--stdio".into(), "--project".into(), "D:\\repo".into()],
            false,
        )
        .unwrap();
        assert!(matches!(p, Mode::Proxy { project, .. } if project == "D:\\repo"));

        let h = parse_mode(
            vec!["--daemon".into(), "--engine-version=0.36.2".into()],
            false,
        )
        .unwrap();
        assert!(matches!(
            h,
            Mode::HubDaemon {
                pinned_version: Some(v),
                ..
            } if v == "0.36.2"
        ));

        let l = parse_mode(vec!["task".into(), "list".into()], true).unwrap();
        assert!(matches!(l, Mode::LauncherHandoff(a) if a == vec!["task", "list"]));

        let lm = parse_mode(vec!["mcp".into(), "--stdio".into()], true).unwrap();
        assert!(matches!(lm, Mode::Proxy { .. }));
    }
}
