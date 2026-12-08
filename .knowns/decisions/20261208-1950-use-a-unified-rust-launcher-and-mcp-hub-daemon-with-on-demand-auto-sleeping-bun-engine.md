---
id: 20261208-1950-use-a-unified-rust-launcher-and-mcp-hub-daemon-with-on-demand-auto-sleeping-bun-engine
title: Use a unified Rust launcher and MCP hub daemon with on-demand auto-sleeping Bun engine
status: draft
supersedes: []
supersededBy: []
tags:
  - runtime
  - rust
  - mcp
  - architecture
  - performance
sources:
  - '@doc/specs/2026-12-08/hybrid-rust-runtime-daemon'
  - '@task-KN-C44WPK'
  - '@task-KN-1RBR9R'
  - '@task-KN-4GCDGC'
  - crates/knowns-mcp-proxy/src/hub.rs
  - crates/knowns-mcp-proxy/src/engine_mgr.rs
  - cli/src/runtime/mcp-endpoint.ts
relatedDocs:
  - specs/2026-12-08/hybrid-rust-runtime-daemon
  - specs/2026-11-16/mcp-thin-proxy
relatedTasks:
  - KN-C44WPK
  - KN-1RBR9R
  - KN-4GCDGC
verification: []
reviewState: needs_evidence
reviewBlockers:
  - 'linked task "KN-1RBR9R" is "in-progress"; all linked tasks must be done before accepting candidate'
reviewMatches: []
reviewAllowedResolutions: []
reviewEvaluatedHash: 'c6d4bdbe8bf3b6983e75222cf14d71c4d1664b3ff478de2bfe88afad43f1cd6d'
reviewEvaluatedAt: '2026-12-08T12:50:00.084Z'
createdAt: '2026-12-08T12:50:00.085Z'
updatedAt: '2026-12-08T12:50:00.085Z'
---

## Context

Measured on Windows 11 (2026-12-08), keeping the Bun-compiled `__runtime run` daemon awake 24/7 holds 165–360 MB Working Set (creeping up to ~789 MB WS / ~1.84 GB Private overnight) even when every connected MCP agent is idle. At the same time, the repository already relies on Rust for Knowns Desktop (`desktop/src-tauri`) and the 330 KB thin MCP proxy (`crates/knowns-mcp-proxy`). Maintaining a separate Go launcher (`proxy/`) adds a second native toolchain without solving the always-on Bun daemon memory floor.

## Decision

Standardize Knowns' native runtime shell on a single unified Rust binary (`crates/knowns-mcp-proxy`, < 1 MB release) that serves three modes:\n1. Stdio thin proxy (`mcp --stdio`) speaking `proxy_protocol: 1` over Overlapped Windows Named Pipes and mode-0600 Unix Domain Sockets.\n2. Persistent per-user Rust Hub daemon (`--daemon` / `__hub`) that owns `endpoint-<version>.json`, holds all agent MCP connections open at ~5–6 MB WS, spawns the Bun engine (`knowns-engine __runtime run`) lazily on demand behind an isolated internal backend endpoint (`KNOWNS_MCP_ENDPOINT_PREFIX=backend`, `KNOWNS_HUB_MANAGED=1`), puts Bun cleanly to sleep (0 MB) after `KNOWNS_ENGINE_IDLE_MS` (default 120000 ms) whenever there are zero in-flight MCP calls, zero active UI listeners, and zero actionable queue jobs, and transparently replays per-session `initialize` / `notifications/initialized` / `project` state on wake (returning JSON-RPC `-32603` without replay for in-flight writes on crash).\n3. D10 launcher handoff to `knowns-engine` for non-MCP CLI commands, progressively retiring the Go launcher in `proxy/` while keeping `KNOWNS_MCP_PROXY=0` as an unconditional direct-engine opt-out.

## Alternatives Considered

1. Keep the Go launcher (`proxy/`) and always-on Bun `__runtime run` daemon — rejected because the Bun daemon retains 165–789 MB WS (350–1,840 MB Private) even when all agents are idle, and maintaining both Go (`proxy/`) and Rust (`desktop/src-tauri`) splits native tooling across two languages.\n2. Rewrite the entire ~107k LOC TypeScript domain/storage/MCP engine in Rust — rejected for the same maintainability and review-velocity reasons recorded in @decision/20261103-1709-knowns-runtime-is-typescript-compiled-with-bun.

## Consequences

- Idle Windows footprint for 5 open MCP agent sessions drops from ~4.87 GB WS (Bun stdio + always-on daemon) and ~300–380 MB WS (proxy + always-on Bun daemon) to **28.2 MB WS / 5.9 MB Private** (Rust Hub 5.3 MB + 5x Rust proxies 4.6 MB each + Bun asleep at 0 MB).\n- Waking Bun from idle sleep adds ~1.0–1.5 s on the first tool call after 2 minutes of inactivity while keeping steady-state overhead at ~11 ms.\n- Consolidates native binaries onto a single Rust stack alongside `desktop/src-tauri` and establishes a clean Phase 2B dispatch seam (`rpc::dispatch_request`) for future native read-only fast-paths.
