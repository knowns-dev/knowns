---
id: doc-b9f2d0d8c240160367509a52539f04cf
title: hybrid-rust-read-fast-path
description: Phase 2B specification for deadlock-free lock sharding, history temp/lock junk cleanup, and native Rust Hub read-only MCP fast-path with stat-validated caching.
createdAt: '2026-12-08T18:09:31.302Z'
updatedAt: '2026-12-08T18:23:07.717Z'
tags:
  - spec
  - runtime
  - rust
  - mcp
  - performance
  - storage
  - locks
  - draft
  - review-required
---

# Hybrid Rust Read-Only Fast-Path & Lock/History Hygiene (Phase 2B)

## Overview

Phase 2A (`@doc/specs/2026-12-08/hybrid-rust-runtime-daemon`) introduced the unified Rust launcher + persistent MCP Hub daemon (`crates/knowns-mcp-proxy`) that auto-sleeps the Bun engine to `0 MB` after 2 minutes idle. However:

1. **Every MCP request still wakes Bun (`~311 MB` WS)** — even trivial reads (`initialize`, `tools/list`, `ping`, `tasks.list/get/board`, `docs.list/get`, `memory.list/get`, `decision.list/get`, keyword `search`, `project.current/detect/set/status`). Opening a new AI agent session immediately wakes Bun before any mutation happens.
2. **`.knowns/history/` accumulates unbounded lock & temp-file junk:**
   - `cli/src/storage/core/locks.ts` creates one permanent zero-byte `.lock` file per entity/path under `.knowns/history/locks/` (and two per doc: `doc-<id>.lock` plus `doc-<sha256("mutation:<path>")>.lock`) and never deletes them (observed: **765 `.lock` files** in this workspace).
   - `cli/src/domain/reconcile/persist.ts` (`writeFileDurable`) and legacy Go runs leave orphaned `.lifecycle-durable-*.tmp` / `.manifest-*.tmp` files in `.knowns/history/state/` whenever a process is killed or Windows blocks cleanup in `finally` (observed: **9 leaked `.tmp` files**, up to 174.5 KB).

Phase 2B fixes Lock/History junk first (bounded sharded locks + orphan `.tmp`/legacy-lock sweep), then activates the `rpc::dispatch_request` fast-path seam inside the Rust Hub so cold-start agent connections and hot read-only MCP calls complete in `< 5 ms` without ever waking the Bun engine.

## Locked Decisions

- D1: Fix Lock/History junk first (bounded 4-tier fixed lock sharding + orphan `.tmp` & legacy lock cleanup), then implement Phase 2B Rust read-only fast-path for core read operations: `tasks` (`get`, `list`, `board`), `docs` (`get`, `list`), `memory` (`get`, `list`), `decision` (`get`, `list`), `search` (`action="search"` keyword & degraded-hybrid), `project` (`current`, `detect`, `set`, `status`), plus MCP lifecycle (`initialize`, `notifications/initialized`, `ping`, `tools/list`).
- D2: Rust Hub reads `.knowns/` directly from disk with an on-demand per-project cache validated via directory/file `mtime` + size on each call (re-parsing only modified files), zero background OS file watchers on Windows, and automatic idle TTL eviction (`KNOWNS_HUB_CACHE_TTL_MS`, default `120_000 ms`).
- D3: Maximize 0-Bun-wake boundary: Rust Hub natively serves `initialize`, `notifications/initialized`, `ping`, version-keyed cached `tools/list`, and `search` (`mode="keyword"` + degraded `mode="hybrid"` when `semanticSearch.enabled` is false), while transparently forwarding mutations, semantic/active-hybrid search, `retrieve`/`resolve`, `code`, `validate`, `initial`, `help`, and complex `docs.get` flags to Bun. Lock shards live in `.knowns/.search/locks/history/` (and `~/.knowns/.search/locks/memories/`) so `.knowns/history/` contains zero lock files.

## System Decision Impact

- Impact: existing
- Decision: @decision/20261208-1950-use-a-unified-rust-launcher-and-mcp-hub-daemon-with-on-demand-auto-sleeping-bun-engine
- Notes: Extends Phase 2A with Phase 2B native Rust read fast-path and bounded tiered history lock sharding.

## Functional Requirements

### Part 1 — Lock Sharding & History State Hygiene

- **FR-1 (Deadlock-Free Tiered Lock Sharding):** Replace unbounded per-entity lock files in `cli/src/storage/core/locks.ts` with deterministic fixed lock shards under `.knowns/.search/locks/history/` partitioned by nesting tier so nested lock acquisitions can never collide:
  - Tier 0a (`rename-references`): `.knowns/.search/locks/history/rename-references.lock` (1 file)
  - Tier 0b (`__lifecycle__:*`): `.knowns/.search/locks/history/lifecycle-00.lock`..`lifecycle-0f.lock` (16 shards)
  - Tier 1 (`mutation:*` doc mutations): `.knowns/.search/locks/history/doc-mut-00.lock`..`doc-mut-0f.lock` (16 shards)
  - Tier 2 (entity history stream append/read): `.knowns/.search/locks/history/stream-00.lock`..`stream-1f.lock` (32 shards)
  - Global memories (`withMemoryMutationLock`): `~/.knowns/.search/locks/memories/shard-00.lock`..`shard-1f.lock` (32 shards)
  - Total lock files per project history directory is strictly bounded to `<= 65` forever (and `0` inside `.knowns/history/locks/`).
  - Multi-lock helpers (`withDocMutationLocks`, `withMemoryMutationLocks`) MUST deduplicate and sort by **resolved lock file path** before acquiring so two entities hashing to the same shard never self-deadlock or invert lock order.
- **FR-2 (Durable Write Cleanup & Orphan Sweep):**
  - Harden `writeFileDurable` (`cli/src/domain/reconcile/persist.ts`) and `atomicWrite` (`cli/src/storage/core/util.ts`) so `finally` cleanup retries transient Windows busy-file errors (`EBUSY`/`EPERM`/`EACCES`) and never masks the original write error.
  - Add a safe housekeeping function `sweepHistoryJunk(storeRoot)` (invoked non-blockingly on runtime startup and reconciler maintenance) that:
    1. Removes orphaned temp files in `.knowns/history/state/` matching `.lifecycle-durable-*.tmp`, `.manifest-*.tmp`, `.tmp-knowns-*` whose `mtime` is older than 5 minutes.
    2. Removes legacy `.knowns/history/locks/*.lock` files (and removes the empty `.knowns/history/locks/` directory once empty), skipping any file currently locked by another process.

### Part 2 — Rust Hub Read-Only Fast-Path

- **FR-3 (Zero-Wake MCP Lifecycle & Cached `tools/list`):**
  - Rust Hub answers `initialize`, `notifications/initialized`, and `ping` natively per connection without waking Bun, recording the client's `initialize` parameters so if a later call wakes Bun, Phase 2A session replay initializes Bun transparently.
  - Rust Hub caches the Bun engine's `tools/list` JSON response per engine version at `<runtimeDir>/tools-manifest-<engineVersion>.json`. When the cache exists for the active engine version, `tools/list` is served directly in `< 1 ms` without waking Bun; on first run after an upgrade (cache miss), Hub forwards once to Bun, caches the valid result atomically, and serves subsequent sessions from cache.
- **FR-4 (Per-Connection Project Context & `project` Fast-Path):**
  - Hub tracks per-connection active `project_root` (initialized from `--project` / handshake cwd / `.knowns` ancestor discovery) and serves `project` actions `current`, `detect`, `set`, `status` natively without waking Bun, while retaining the `project.set` replay frame for any future Bun wake.
- **FR-5 (Stat-Validated On-Demand Knowledge Cache):**
  - Implement a Rust `.knowns/` reader (`crates/knowns-mcp-proxy/src/store.rs`) parsing:
    - Tasks: `.knowns/tasks/*.md` (and `.knowns/archive/*.md` when `includeArchived`/archive lookups apply), frontmatter (`id`, `title`, `status`, `priority`, `assignee`, `labels`, `parent`, `spec`, `createdAt`, `updatedAt`, `timeSpent`), AC checkboxes (`<!-- AC:BEGIN -->`), and description/plan/notes sections.
    - Docs: `.knowns/docs/**/*.md`, frontmatter (`title`, `description`, `tags`, `createdAt`, `updatedAt`, `order`), path normalization, and raw markdown body.
    - Memories: project `.knowns/memory/*.md` + global `~/.knowns/memory/*.md` (respecting `layer`: `project`, `global`, `working`), frontmatter (`id`, `title`, `category`, `tags`, `status`, `createdAt`, `updatedAt`).
    - Decisions: `.knowns/decisions/*.md`, frontmatter (`id`, `title`, `status`, `tags`, `createdAt`, `updatedAt`).
    - Config: `.knowns/config.json` (project name, statuses, semantic search config).
  - Each project cache entry records `(path -> (mtime, size, parsed_entity))` and directory snapshots; on every request, Hub checks directory/file stats and re-parses only added/changed files while dropping deleted ones.
  - Background idle sweeper evicts cached project entries untouched for `KNOWNS_HUB_CACHE_TTL_MS` (default `120_000 ms`).
- **FR-6 (Native Core Read Handlers & Parity):**
  - `tasks`: `get` (by ID, tolerant of `task-<id>` / `<id>.md`), `list` (filters: `status`, `priority`, `assignee`, `label`, `parent`, `spec`, `limit`, `offset`), `board` (grouped by configured statuses with counts & task summaries).
  - `docs`: `list` (optional `tag` / folder filter), `get` (standard full-document retrieval when `smart`, `toc`, `info`, `includeHistory`, `section`, `line` are NOT set).
  - `memory`: `get` (by ID across layers), `list` (filters: `layer`, `category`, `tag`, `status`, `limit`).
  - `decision`: `get` (by ID), `list` (filters: `status`, `tag`, `limit`).
  - `search`: `action="search"` with `mode="keyword"` OR default `mode="hybrid"` when semantic search is not actively enabled/configured in `.knowns/config.json` — BM25/TF-IDF token scoring across requested `type` (`all`, `task`, `doc`, `memory`, `decision`) with `status`/`priority`/`assignee`/`label`/`tag`/`limit`/`includeHistorical` filters and MCP JSON payload parity (including `_runtime.degraded` metadata for hybrid fallback).
- **FR-7 (Transparent Fallback & Opt-Out):**
  - Any request not eligible for fast-path (all writes, `semantic` search, `hybrid` search when semantic is configured, `retrieve`, `resolve`, `code`, `validate`, `initial`, `help`, `templates`, `time`, complex `docs(get)` flags, `history`/`diff`, or any parse error inside Rust fast-path) returns `DispatchDecision::ForwardToEngine` and executes transparently on the Bun engine via Phase 2A wake/replay.
  - `KNOWNS_HUB_FAST_PATH=0` disables Phase 2B fast-path (reverting to Phase 2A forward-all behavior) for debugging or A/B parity testing.

## Non-Functional Requirements

- **NFR-1 (Latency):** Warm and stat-checked fast-path calls (`ping`, `tools/list`, `tasks.list/get/board`, `docs.list/get`, `memory.list/get`, `decision.list/get`, keyword `search`) complete in `< 10 ms` p95 (target `< 5 ms`) on a ~500-entity repo (`D:\Workspaces\knowns`) with **0 Bun engine spawns**.
- **NFR-2 (Memory):** Rust Hub working set stays `<= 25 MB` during active fast-path reads and returns to `<= 12 MB` WS (`<= 4 MB` Private) after idle cache TTL eviction.
- **NFR-3 (Correctness & Zero Stale Reads):** External file edits, creations, or deletions in `.knowns/` are reflected on the very next fast-path read call (no stale cache window).
- **NFR-4 (Cross-Platform Parity):** Both Windows and Unix lock sharding, orphan cleanup, and Rust fast-path pass unit + integration tests cleanly with zero `cargo clippy -D warnings` warnings and zero `biome`/`tsc` errors.

## Scenarios

1. **Cold-start agent session with read-only workload:** Five new MCP clients connect (`initialize` -> `notifications/initialized` -> `tools/list` -> `tasks.list` -> `docs.get` -> `memory.list` -> `decision.list` -> `search(query, mode="keyword")`). Every call returns valid MCP JSON in `< 10 ms`; `knowns-engine` process count remains **0** throughout.
2. **Seamless upgrade from read-only to mutation:** On an active connection that started on the Rust fast-path (never woke Bun), the client sends `tasks(action="create", ...)`. Hub wakes Bun once, replays the connection's saved `initialize` + `notifications/initialized` + `project.set` frames, executes the mutation, returns the response, and subsequent `tasks.get` immediately sees the newly written task on the Rust fast-path.
3. **External edit freshness:** While the Rust Hub holds a warm cache for `.knowns/tasks/`, an external editor modifies a task's status on disk. The immediately following `tasks.get` detects the `mtime`/size delta, re-parses only that file, and returns the updated status.
4. **Lock sharding under concurrent doc & history writes:** Multiple parallel `withDocMutationLocks` + nested `HistoryStore.append` + `reconcileLifecycle` operations run simultaneously across 100 distinct docs/tasks; zero deadlocks occur, all lock tests (`locks.test.ts`, `writer-lock.test.ts`) pass, `.knowns/history/locks/` is never created, and `.knowns/.search/locks/history/` contains at most 65 files.
5. **Housekeeping sweeps legacy junk:** Running startup/housekeeping on a repo with 765 legacy `.knowns/history/locks/*.lock` files and 9 stale `.lifecycle-durable-*.tmp` files removes all unlocked legacy `.lock` files, deletes the empty `history/locks` folder, and removes stale `.tmp` files (`> 5m` old) while preserving active files (`manifest.json`, `lifecycle-intents.json`, fresh `.tmp` files).

## Acceptance Criteria

- [x] AC-1: `cli/src/storage/core/locks.ts` uses deadlock-free tiered fixed lock shards (`<= 65` files max in `.knowns/.search/locks/history/`, `<= 32` in `~/.knowns/.search/locks/memories/`), deduplicating and sorting multi-lock acquisitions by resolved shard path; `.knowns/history/locks/` is no longer written to.
- [x] AC-2: `writeFileDurable` / `atomicWrite` retry transient Windows busy errors on temp cleanup, and `sweepHistoryJunk` cleans stale `.tmp` orphans (`> 5m` old) in `.knowns/history/state/` plus unlocked legacy `.knowns/history/locks/*.lock` files without touching active state files.
- [x] AC-3: Rust Hub answers `initialize`, `notifications/initialized`, `ping`, cached `tools/list` (keyed by engine version), and `project` (`current`/`detect`/`set`/`status`) natively with 0 Bun spawns, while preserving replay frames for later engine wakes.
- [x] AC-4: Rust Hub implements stat-validated on-demand `.knowns/` cache with idle TTL eviction (`KNOWNS_HUB_CACHE_TTL_MS`, default 120s) and zero background file watchers; external edits on disk are visible on the very next read call.
- [x] AC-5: Rust Hub serves `tasks` (`get`, `list`, `board`), `docs` (`get` standard, `list`), `memory` (`get`, `list`), `decision` (`get`, `list`), and `search` (`action="search"`, `mode="keyword"` or degraded `mode="hybrid"`) natively in `< 10 ms` p95 with schema parity against Bun output and 0 Bun spawns.
- [x] AC-6: All mutating calls, semantic/active-hybrid search, `retrieve`/`resolve`, `code`, `validate`, `initial`, `help`, complex `docs.get` flags (`smart`/`toc`/`info`/`section`/`line`/`includeHistory`), and any Rust fast-path fallback error forward cleanly to the Bun engine with transparent session replay; `KNOWNS_HUB_FAST_PATH=0` disables fast-path completely.
- [x] AC-7: Automated Rust unit tests (`cargo test`, `cargo clippy --all-targets -- -D warnings`), CLI lock/reconcile tests (`locks.test.ts`, `writer-lock.test.ts`), and an end-to-end Windows verification script proving 0-Bun-wake reads, read->write seamless wake, freshness after external edit, and idle cache eviction all pass.
- [x] AC-8: Local workspace `.knowns/history/locks/` (765 legacy `.lock` files) and stale `.knowns/history/state/.lifecycle-durable-*.tmp` (9 files) are cleaned via the new housekeeping path, and `~/.knowns/bin/{knowns,kn,knowns-mcp-proxy}.exe` + `knowns-engine.exe` are rebuilt and smoke-tested.

## Task Links

- @task-KN-QX1RM1 — Tiered lock sharding and history junk cleanup (`AC-1`, `AC-2`)
- @task-KN-CB1089 — Rust Hub stat-validated cache and read fast-path handlers (`AC-4`, `AC-5`, `AC-6`)
- @task-KN-46MEJX — Zero-wake MCP lifecycle, E2E verification, and binary deployment (`AC-3`, `AC-7`, `AC-8`)
