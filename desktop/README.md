# Knowns Desktop (Tauri v2 Shell)

Native macOS and Windows desktop shell for Knowns. It bundles the `knowns` CLI binary as a Tauri `externalBin` sidecar, syncs it to a deterministic per-user location for 1-click AI MCP setup, and hosts the Knowns React Web UI over a loopback-only ephemeral port.

## Architecture

- **Sidecar (`src-tauri/src/sidecar.rs`)**: Spawns `knowns browser --desktop-sidecar` with `KNOWNS_DESKTOP_MODE=1` and `KNOWNS_SYNCED_BIN`, waits for `KNOWNS_SERVER_URL=http://127.0.0.1:<port>`, verifies `GET /api/health`, navigates the main WebView to the server URL, and performs graceful `POST /api/shutdown` + process kill on exit.
- **Stable Binary Sync (`src-tauri/src/sync.rs`)**: Atomically copies the bundled `knowns` binary to `~/.knowns/bin/knowns` (macOS/Linux) or `%LOCALAPPDATA%\knowns\bin\knowns.exe` (Windows), guarded by a `.knowns-version` stamp and graceful Windows file-lock fallback.
- **Tray & Single-Instance (`src-tauri/src/tray.rs`, `src-tauri/src/lib.rs`)**: Enforces single-instance focus, hides to menu bar / system tray on window close, exposes up to 5 recent projects (emitting `knowns:switch-project`), and cleanly shuts down the sidecar on Quit.
- **IPC Commands (`src-tauri/src/commands.rs`, `src-tauri/src/update.rs`)**:
  - `get_desktop_info()` -> `{ serverUrl, syncedBinaryPath, appVersion, platform }`
  - `pick_project_folder()` -> `Option<String>`
  - `update_recent_projects(projects)` -> updates tray Recent Projects submenu (max 5)
  - `check_for_updates()` -> non-blocking GitHub Releases latest semver check
  - `open_external_url(url)` -> validated `http://` / `https://` opener

## Local Development & Testing

```bash
# Run Rust unit tests, type check, and clippy (creates a gitignored dev sidecar stub if absent)
cd desktop/src-tauri
cargo test
cargo check --all-targets
cargo clippy --all-targets -- -D warnings
```

To run the desktop shell against a locally compiled `knowns` binary (and optionally a live Vite UI dev server):

```bash
export KNOWNS_SIDECAR_BIN=/path/to/knowns
# Optional: point WebView at Vite dev server instead of the sidecar's embedded UI
# export KNOWNS_DEV_UI_URL=http://127.0.0.1:5173
cd desktop
bun install
bun run dev
```

## Packaging Sidecar Placement (CI)

Before running `bun run build` (`tauri build`), place the compiled `knowns` binary at:

```text
desktop/src-tauri/binaries/knowns-<target-triple>[.exe]
```

Examples:
- `desktop/src-tauri/binaries/knowns-aarch64-apple-darwin`
- `desktop/src-tauri/binaries/knowns-x86_64-apple-darwin`
- `desktop/src-tauri/binaries/knowns-x86_64-pc-windows-msvc.exe`

Set `KNOWNS_REQUIRE_SIDECAR=1` in release builds to fail fast if the compiled binary is missing.
