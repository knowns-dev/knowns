---
id: doc-18c44b3a18c151319e49bab40d3d31e6
title: Hybrid Rust Runtime Daemon
description: 'Specification for Hybrid Rust Runtime Daemon (Phase 2A): unified native Rust launcher/MCP hub holding agent connections at < 20 MB while lazily waking and auto-sleeping the Bun engine to 0 MB after idle'
createdAt: '2026-12-08T11:09:35.879Z'
updatedAt: '2026-12-08T12:50:22.376Z'
tags:
  - spec
  - approved
  - runtime
  - rust
  - mcp
  - performance
---

## Overview

Introduce a **Hybrid Rust Runtime Daemon (Phase 2A)** that separates long-lived, always-on background connectivity from the heavy TypeScript/Bun business engine (`~107k LOC`).

Measured on Windows 11 (2026-12-08), a Bun-compiled `__runtime run` daemon floors at ~165–360 MB Working Set (and creeps up to ~789 MB WS / ~1.84 GB Private overnight due to JSC heap retention and worker threads), even when every connected AI coding agent is completely idle. Meanwhile, our native Rust stdio proxy (`crates/knowns-mcp-proxy`) runs at **330 KB** binary size and **~4.2 MB WS / ~0.83 MB Private** per agent.

In Phase 2A, one unified native Rust binary serves both:
1. **Stdio proxy mode (`mcp --stdio`)**: connects each agent session to the local Hub over Windows Named Pipe / Unix Domain Socket using `proxy_protocol: 1` (@doc/specs/2026-11-16/mcp-thin-proxy).
2. **Persistent Rust Hub daemon mode (`--daemon` / `__hub`)**: owns the per-user MCP endpoint, holds all agent connections open 24/7 at **< 20 MB total RAM**, spawns the Bun engine (`knowns-engine __runtime run`) lazily on demand, puts Bun to sleep (`0 MB`) after an idle window (default 2 minutes), and transparently wakes and re-hydrates agent MCP sessions on the next request without ever dropping the agent's connection.

All existing TypeScript domain, storage, MCP handler, search, LSP, and server logic remains untouched in `knowns-engine`. Native Rust read-only fast-paths (`tasks.list`, `docs.list/get`, BM25 `search`, `status`, `memory.list`) are intentionally deferred to a separate **Phase 2B** specification once Phase 2A is verified in production.

## Locked Decisions

Decisions extracted during Phase 0 exploring with the owner (2026-12-08):
- D1: Scope Phase 2A strictly to the **Rust MCP Hub + on-demand Bun engine lifecycle manager** (auto-sleeping Bun to `0 MB` when idle) with 100% wire compatibility with `proxy_protocol: 1` (@doc/specs/2026-11-16/mcp-thin-proxy). Defer native Rust read-only fast-paths (BM25 search, `tasks.list`, `docs.list/get`, `status`, `memory.list`) to a separate Phase 2B spec while preserving clean routing hooks inside the Rust Hub.
- D2: Ship **one unified multi-mode Rust binary** (evolving `crates/knowns-mcp-proxy` into the unified Rust launcher + hub, fulfilling @doc/specs/2026-11-16/mcp-thin-proxy D10 in Rust) that handles `mcp --stdio`, `--daemon` / `__hub`, and engine handoff, progressively retiring the Go launcher in `proxy/` so the repository standardizes on Rust as its single native stack (shared with `desktop/src-tauri`). Keep `KNOWNS_MCP_PROXY=0` as an unconditional opt-out that runs `knowns-engine mcp --stdio` directly.
- D3: Put the Bun engine to sleep cleanly after **2 minutes of inactivity** (configurable via `KNOWNS_ENGINE_IDLE_MS`, default `120000`, `0` disables) whenever there are zero in-flight MCP calls, zero active web UI listeners/SSE clients, and zero running/pending runtime queue jobs — **even while agent MCP sessions stay connected**. The Rust Hub holds all agent connections open, tracks each session's `initialize` params, `notifications/initialized` state, and last successful `project` switch, and transparently wakes Bun + replays session context on the next MCP request without ever breaking the client or replaying writes twice.

## System Decision Impact

- Impact: draft new
- Decision: @decision/20261208-1950-use-a-unified-rust-launcher-and-mcp-hub-daemon-with-on-demand-auto-sleeping-bun-engine
- Acceptance gate: All Phase 2A ACs pass on Windows and macOS/Linux, including measured idle RAM (< 45 MB total for Hub + 5 idle agents with Bun asleep), transparent session re-hydration tests, and zero regressions in existing `mcp-thin-proxy` compatibility checks.

## Requirements

### Functional Requirements
- FR-1: **Unified Multi-Mode Binary (D2)** — A single Rust binary operates in three modes:
  1. `mcp --stdio [--project <dir>]` (and standalone `knowns-mcp-proxy` invocation): acts as the stdio thin proxy connecting to the Rust Hub (auto-starting the Hub detached if absent).
  2. `__hub` / `--daemon`: runs the persistent per-user Rust Hub daemon serving the version-scoped `proxy_protocol: 1` endpoint (`endpoint-<version>.json` in `<runtimeRoot>/mcp/`).
  3. Any other subcommand (when invoked as `knowns` launcher per D10): hands off transparently to sibling `knowns-engine[.exe]` with `KNOWNS_LAUNCHER` set and forwards stdin/stdout/stderr, signals, and exit code.
- FR-2: **100% `proxy_protocol: 1` Compatibility (D1)** — The Rust Hub publishes the exact `EndpointDescriptor` schema (`proxy_protocol`, `version`, `kind`, `address`, `token`, `pid`, `started_at`), validates `hello` (`token` constant-time compare, `version`, absolute `cwd`), answers `welcome` / typed `error`, handles `ping`/`pong`, `close` (drain before closing), and `bye`, over Overlapped Windows Named Pipes (`\\.\pipe\knowns-mcp-...`, with `SECURITY_IDENTIFICATION` and server PID verification) and mode-`0600` Unix Domain Sockets.
- FR-3: **Per-Session State Tracking & Multiplexing (D3)** — The Rust Hub maintains an isolated session state record per connected proxy (`session_id`, `pid`, `cwd`, `project`, `client`, `init_params`, `initialized_seen`, `last_project_params`, `inflight_requests`). Multiple agents connected concurrently to different repositories never leak project selection, permissions, or responses across sessions.
- FR-4: **Lazy Bun Engine Wake-Up & Transparent Re-hydration (D3)** — When the Bun engine (`knowns-engine __runtime run`, listening on an internal backend endpoint `backend-<version>.json`) is asleep and an agent sends a JSON-RPC request:
  1. The Rust Hub queues the incoming request per session (single-flight engine startup so 5 simultaneous requests spawn at most 1 Bun engine).
  2. Once the Bun engine is ready, the Hub opens a per-session backend channel (`hello`/`welcome`), replays `initialize`, `notifications/initialized` (if seen), and the last successful `project` switch (if any) without forwarding synthetic replay responses to the agent.
  3. The queued request is forwarded and its response streams verbatim back to the agent.
- FR-5: **Bun Engine Auto-Sleep Policy (D3)** — The Rust Hub tracks an engine activity clock updated on every forwarded JSON-RPC frame, active backend call, active UI listener (via `live-report` / UI host heartbeat), or active/pending queue job. When idle time reaches `KNOWNS_ENGINE_IDLE_MS` (default `120000` ms; `0` disables sleep) AND `inflight == 0` AND `ui_listeners == 0` AND `pending_jobs == 0`, the Hub cleanly shuts down the Bun engine (`stop` / graceful termination), closes backend pipes, and keeps all front-end proxy connections open.
- FR-6: **Safe Crash Recovery & Write Non-Duplication** — If the Bun engine crashes mid-session while calls are in flight:
  - In-flight **read-only** calls may be retried once after waking a fresh engine (or failed cleanly if wake fails).
  - In-flight **mutating / unknown** calls MUST NEVER be replayed automatically; instead the Hub returns a JSON-RPC `-32603` error explaining the engine restarted and the caller should verify state before retrying (matching @doc/specs/2026-11-16/mcp-thin-proxy Scenario 3).
- FR-7: **Zero-Leak Owner & Session Cleanup** — When an agent's stdin closes (proxy sends `close`) or a proxy process disappears (`pid` dead check every 15s), the Hub drains any in-flight call, tears down its backend channel, and releases session memory immediately. When the Hub itself has zero connected sessions and zero active Bun engine for an extended grace period (configurable, default 10 minutes), the Hub may exit cleanly and be auto-restarted on next use.
- FR-8: **Opt-Out & Direct Fallback (D2)** — Setting `KNOWNS_MCP_PROXY=0` bypasses both the Hub and proxy path and executes `knowns-engine mcp --stdio` directly. If the Rust Hub cannot bind or start (e.g., restricted sandbox), the proxy falls back cleanly to `knowns-engine mcp --stdio` with a single stderr diagnostic line.
- FR-9: **Version Coexistence & Diagnostics** — Endpoints remain version-scoped (`endpoint-<version>.json`) so an upgrade never disrupts existing agent sessions. `knowns runtime status` / `doctor` can inspect Hub PID, connected session count, and Bun engine state (`sleeping` vs `awake`, RSS, last wake timestamp) via the runtime live report.

### Non-Functional Requirements
- NFR-1: **Binary Size** — Stripped release binary (`opt-level = "z"`, fat LTO, `strip = true`) MUST be **< 2 MB** (target **< 1 MB**) across Windows x64, macOS arm64/x64, and Linux x64/arm64, with minimal dependencies (no heavy framework bloat).
- NFR-2: **Idle Memory Budget (Windows Working Set)** —
  - Each `mcp --stdio` proxy process: **< 8 MB WS** (target **~3–5 MB WS**, **< 1.5 MB Private**).
  - Rust Hub daemon holding 5 open idle MCP sessions (with Bun engine asleep): **< 20 MB WS** (**< 10 MB Private**).
  - **Combined idle footprint (Rust Hub + 5 open agent sessions + Bun asleep): < 45 MB WS total** (a >98% reduction vs ~4.87 GB pre-optimization and >85% reduction vs ~300–380 MB with Bun always awake).
- NFR-3: **Wake & Steady-State Latency** —
  - Steady-state forwarding overhead (Bun awake): **< 5 ms p95** added over direct daemon communication.
  - Cold wake-up from Bun sleep to first tool response: **< 2,500 ms** on Windows, **< 1,000 ms** on macOS/Linux.
  - Idle CPU usage (Hub + 5 idle sessions): **< 0.1% CPU**.
- NFR-4: **Security & Isolation** — Endpoint descriptors stay owner-only (`0600` on Unix; user-profile directory check on Windows), authentication tokens are 256-bit cryptographically random and compared in constant time, and Windows Named Pipes enforce `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` plus `GetNamedPipeServerProcessId` validation.
- NFR-5: **Clean Engine Termination on Windows** — Putting the Bun engine to sleep MUST leave zero orphaned `knowns-engine.exe` or Bun worker processes and zero leaked file locks on `.knowns/` or runtime queues.

## Acceptance Criteria

- [x] AC-1: Single Rust release binary builds cleanly (`cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo build --release`) under **< 2 MB** (target < 1 MB) on Windows x64 and macOS/Linux.
- [x] AC-2: Rust Hub serves `proxy_protocol: 1` (`hello` -> `welcome`, `ping`/`pong`, `close`, `bye`, typed `error`) over Windows Named Pipe and Unix Domain Socket, passing end-to-end MCP calls (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`) from 5 concurrent `knowns-mcp-proxy` clients isolated across distinct projects.
- [x] AC-3: After `KNOWNS_ENGINE_IDLE_MS` (tested with short value e.g. `3000` ms and default `120000` ms) with zero in-flight calls, zero UI listeners, and zero pending jobs, the Rust Hub cleanly terminates the Bun engine (`knowns-engine.exe` process count drops to `0`) while all 5 agent proxy connections remain open and healthy.
- [x] AC-4: Sending a new MCP tool call (`tools/list` or `tools/call`) over an already-open session while Bun is asleep transparently wakes a single Bun engine, replays `initialize` + `notifications/initialized` + last successful `project` switch without leaking replay responses to stdout, and returns the exact requested tool result.
- [x] AC-5: Measured on Windows PC with 5 open idle MCP sessions after Bun sleeps: Rust Hub WS **< 20 MB**, each proxy WS **< 8 MB**, and combined total WS (Hub + 5 proxies + Bun asleep) **< 45 MB**.
- [x] AC-6: If the Bun engine is force-killed while a mutating MCP tool call is in flight, the Rust Hub returns a JSON-RPC `-32603` error for the in-flight write (never replaying it twice), keeps the agent session alive, and serves subsequent requests after waking a fresh engine.
- [x] AC-7: While a web UI listener (`knowns browser`) is active or a runtime queue job is running/pending, the Hub does NOT put the Bun engine to sleep; once both become idle for `KNOWNS_ENGINE_IDLE_MS`, Bun sleeps cleanly.
- [x] AC-8: `KNOWNS_MCP_PROXY=0` bypasses the Hub and runs `knowns-engine mcp --stdio` directly; stdin EOF on a proxy sends `close`, drains any in-flight answer, and exits with code `0` leaving zero leaked processes.
- [x] AC-9: Existing `cli/` runtime and MCP test suites pass with zero regressions, and Knowns Desktop (`desktop/src-tauri`) + `cli/src/integrations/` resolve the unified binary cleanly without breaking `knowns` CLI commands.

## Scenarios

### Scenario 1: Happy Path — 5 Idle Agents Drop to < 45 MB, Then Wake Transparently
**Given** 5 AI coding agents are connected via `knowns mcp --stdio` to the Rust Hub and each has completed `initialize`, `notifications/initialized`, and a `project` call  
**When** all 5 agents stay idle with no tool calls, no open web UI tabs, and no pending queue jobs for `KNOWNS_ENGINE_IDLE_MS` (default 2 minutes)  
**Then** the Rust Hub gracefully stops the Bun engine (0 MB Bun RAM), holds all 5 agent connections open at < 45 MB total Working Set, and when Agent #3 sends `tools/call(tasks, list)` 10 minutes later, the Hub wakes one Bun engine, replays Agent #3's `initialize` + `project`, and returns the task list seamlessly without Agent #3 seeing any disconnect or error.

### Scenario 2: Mid-Call Engine Crash (Write Safety Edge Case)
**Given** Agent #1 has an active MCP session through the Rust Hub and sends a mutating call `tools/call(tasks, create)`  
**When** the Bun engine crashes or is killed before returning a response  
**Then** the Rust Hub does NOT replay `tasks.create`, emits a JSON-RPC `-32603` error for that request ID telling the agent to check state before retrying, keeps Agent #1's stdio connection alive, and wakes a fresh Bun engine cleanly on Agent #1's next request.

### Scenario 3: Active Web UI or Queue Job Prevents Premature Sleep
**Given** `knowns browser` has an open UI tab (or a background queue job is pending/running in `~/.knowns/runtime/queues/`) while all MCP agents are idle  
**When** `KNOWNS_ENGINE_IDLE_MS` elapses  
**Then** the Rust Hub detects the active UI listener / pending queue work and keeps the Bun engine awake until the UI tab closes (after its grace window) and the queue drains, at which point Bun sleeps cleanly.

### Scenario 4: Thundering Herd Wake-Up (5 Simultaneous Calls While Sleeping)
**Given** 5 agent sessions are connected to the Rust Hub while the Bun engine is asleep  
**When** all 5 agents send an MCP `tools/call` within the same 50 ms window  
**Then** the Rust Hub performs single-flight startup spawning exactly **1** Bun engine process, establishes 5 isolated backend sessions with per-session replay, and delivers every response to the matching agent without cross-session leakage.

### Scenario 5: Opt-Out & Fallback Safety
**Given** a user sets `KNOWNS_MCP_PROXY=0` (or runs in an environment where Named Pipes / Unix sockets are blocked)  
**When** an agent invokes `knowns mcp --stdio`  
**Then** the binary immediately runs `knowns-engine mcp --stdio` directly with inherited stdio and exits with the engine's exact exit code, with zero dependency on the Rust Hub.

## Technical Notes

### Architecture Overview
```
[Agent 1..N] --(stdio)--> [Rust proxy (~4 MB)] --(Named Pipe / UDS, proxy_protocol 1)-->
  [Rust Hub Daemon (~10-15 MB, 24/7)]
     |-- holds sessions 1..N + replay cache (init_params, project_params)
     |-- watches backend activity + UI live-report + queue dir
     |-- on demand (lazy) --(internal backend pipe/UDS)--> [Bun knowns-engine __runtime run]
     |-- after 2m idle (0 inflight, 0 UI, 0 jobs) -------> cleanly stops Bun (0 MB!)
```

### Key Implementation Details
- **Crate evolution:** Evolve `crates/knowns-mcp-proxy` into a Cargo workspace or unified crate (`crates/knowns-runtime` / binary `knowns` + compatibility alias `knowns-mcp-proxy`) keeping zero heavy dependencies (`std` threads + minimal `serde_json` + raw `kernel32` overlapped Named Pipe server/client on Windows + `UnixListener`/`UnixStream` on Unix, or a lightweight single-threaded poll/thread-per-connection model since `DEFAULT_MAX_SESSIONS = 64` fits comfortably in < 15 MB with small 64 KiB thread stacks).
- **Internal backend channel:** When the Rust Hub spawns `knowns-engine __runtime run`, pass `KNOWNS_MCP_ENDPOINT_PREFIX=backend` (or a dedicated `KNOWNS_BACKEND_MCP_DIR`) so the Bun engine publishes its internal descriptor separately from the public `endpoint-<version>.json` owned by the Rust Hub — guaranteeing proxies always connect to the Rust Hub, never directly to the sleeping Bun engine!
- **Read-only vs mutating classification for crash safety:** Port the compact top-level JSON-RPC classifier from `proxy/rpc.go` (`classify()` / `scanObject()`) so `initialize`, `tools/list`, `resources/list`, and read-only tool actions (`get`, `list`, `search`, `board`, `status`) are distinguished from mutating calls.
- **Phase 2B Seam (not implemented in 2A):** Structure the Hub's request dispatcher with a `dispatch_request(session, frame) -> DispatchDecision { HandleNative | ForwardToEngine }` hook so Phase 2B can later plug in native Rust BM25 search, `tasks.list`, `docs.list/get`, and `status` without changing the proxy protocol, session table, or auto-sleep engine lifecycle.
- **Compatibility with Step 1:** Preserves all Step 1 memory hygiene improvements (`cli/src/runtime/memory-hygiene.ts`, shared `RunnerWorker`, `cli/src/integrations/env.ts` proxy resolution) so even while Bun is awake it stays bounded under ~250–350 MB.

## Task Generation

- Task Prefix:

## Task Links

- @task-KN-C44WPK — Support internal backend MCP endpoint prefix in Bun runtime daemon (`done`)
- @task-KN-1RBR9R — Implement unified Rust Hub daemon with lazy Bun wake and idle auto-sleep (`done`)
- @task-KN-4GCDGC — E2E Windows verification, <45MB idle benchmark, and SDD review for Rust Hub (`done`)

## Open Questions

- [ ] None — D1 (Phase 2A vs 2B boundary), D2 (unified Rust binary converging native stack), and D3 (2-minute idle Bun auto-sleep with transparent session re-hydration) are all locked with the owner.
