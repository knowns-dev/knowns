// Embedded SQLite semantic index readiness (.knowns/.search/index.db).
// Local file inspection only — zero network calls, zero external daemons.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SEMANTIC_VECTOR_BACKEND_NONE, SEMANTIC_VECTOR_BACKEND_SQLITE } from "../models/config.ts";
import type { Storage } from "../storage/adapters.ts";
import {
  loadSemanticRuntimeConfig,
  resolveEffectiveVectorStore,
  type SearchEnvironment,
} from "./config.ts";
import { CHUNK_VERSION, type ChunkType } from "./types.ts";

export interface SemanticIndexReadiness {
  enabled: boolean;
  optedOut?: boolean;
  backend?: string;
  mode?: string;
  ready: boolean;
  stale?: boolean;
  degraded?: boolean;
  model?: string;
  dimensions?: number;
  chunkVersion?: number;
  chunkCount?: number;
  indexedAt?: string;
  reason?: string;
}

export interface SemanticIndexExpectation {
  model: string;
  dimensions: number;
}

export function semanticIndexExpectationForStore(
  storage: Storage,
  env: SearchEnvironment,
): SemanticIndexExpectation {
  try {
    const cfg = loadSemanticRuntimeConfig(storage, env);
    return { model: cfg.modelId, dimensions: cfg.dimensions };
  } catch {
    // fall back to the raw project settings
  }
  try {
    const ss = storage.config.load().settings.semanticSearch;
    if (ss) return { model: ss.model, dimensions: ss.dimensions ?? 0 };
  } catch {
    // none
  }
  return { model: "", dimensions: 0 };
}

/**
 * Inspects `<store>/.search/index.db` read-only and reports whether it matches the configured
 * model, dimensions, and chunk version and contains indexed embeddings.
 */
export function semanticIndexReadinessSqlite(
  storage: Storage,
  expectation: SemanticIndexExpectation,
  chunkTypes: ChunkType[],
): SemanticIndexReadiness {
  const r: SemanticIndexReadiness = {
    backend: SEMANTIC_VECTOR_BACKEND_SQLITE,
    enabled: true,
    ready: false,
  };
  const dbPath = join(storage.store.root, ".search", "index.db");
  if (!existsSync(dbPath)) {
    r.degraded = true;
    r.reason = "sqlite semantic index not built yet";
    return r;
  }
  // Read-only, waiting briefly for a writer. A WAL database with no -shm file cannot be opened
  // read-only by bun:sqlite; open without create and never write.
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch {
    // Close the read-only handle before reopening, or every preflight leaks one on index.db.
    db?.close();
    db = new Database(dbPath, { readwrite: true, create: false });
  }
  try {
    db.run("PRAGMA busy_timeout=5000");
    const noTable = (err: unknown) => String((err as Error).message).includes("no such table");
    let rows: { key: string; value: string }[];
    try {
      rows = db
        .query(
          "SELECT key, value FROM metadata WHERE key IN ('model', 'dimensions', 'chunkVersion', 'indexedAt', 'chunkCount')",
        )
        .all() as { key: string; value: string }[];
    } catch (err) {
      if (!noTable(err)) throw err;
      rows = [];
    }
    let model = "";
    let dimensions = 0;
    let chunkVersion = 0;
    const atoi = (v: string) => (/^[+-]?\d+$/.test(v) ? Number.parseInt(v, 10) : 0);
    for (const row of rows) {
      switch (row.key) {
        case "model":
          model = row.value;
          break;
        case "dimensions":
          dimensions = atoi(row.value);
          break;
        case "chunkVersion":
          chunkVersion = atoi(row.value);
          break;
        case "indexedAt":
          if (!Number.isNaN(Date.parse(row.value))) r.indexedAt = row.value;
          break;
        case "chunkCount":
          r.chunkCount = atoi(row.value);
          break;
      }
    }
    r.model = model;
    r.dimensions = dimensions;
    r.chunkVersion = chunkVersion;
    r.chunkCount ??= 0;
    if (rows.length === 0) {
      r.degraded = true;
      r.reason = "sqlite index is empty or missing metadata";
      return r;
    }
    let count: number;
    try {
      let sql = "SELECT COUNT(*) AS n FROM chunks WHERE embedding IS NOT NULL";
      if (chunkTypes.length > 0) sql += ` AND type IN (${chunkTypes.map(() => "?").join(",")})`;
      count = (db.query(sql).get(...chunkTypes) as { n: number }).n;
    } catch (err) {
      if (!noTable(err)) throw err;
      r.degraded = true;
      r.reason = "sqlite index is empty or missing tables";
      return r;
    }
    r.chunkCount = count;
    if (expectation.model !== "" && model !== "" && model !== expectation.model) {
      r.stale = true;
      r.reason = `sqlite index model ${JSON.stringify(model)} != configured model ${JSON.stringify(expectation.model)}`;
    } else if (
      expectation.dimensions > 0 &&
      dimensions > 0 &&
      dimensions !== expectation.dimensions
    ) {
      r.stale = true;
      r.reason = `sqlite index dimensions ${dimensions} != configured dimensions ${expectation.dimensions}`;
    } else if (chunkVersion !== CHUNK_VERSION) {
      r.stale = true;
      r.reason = `sqlite index chunk version ${chunkVersion} != current chunk version ${CHUNK_VERSION}`;
    } else if (count <= 0) {
      r.degraded = true;
      r.reason = "sqlite semantic index has no indexed chunks";
    }
    if (r.stale || r.degraded) {
      r.ready = false;
      if (!r.reason) r.reason = "sqlite semantic index is not ready";
      return r;
    }
    r.ready = true;
    return r;
  } finally {
    db.close();
  }
}

export function resolveSemanticIndexReadiness(
  storage: Storage,
  env: SearchEnvironment,
): SemanticIndexReadiness {
  const res = resolveEffectiveVectorStore(storage, env);
  const base: SemanticIndexReadiness = {
    enabled: res.enabled,
    optedOut: res.optedOut || undefined,
    backend: res.backend,
    mode: res.mode,
    ready: false,
  };
  if (!res.enabled || res.backend === SEMANTIC_VECTOR_BACKEND_NONE) {
    base.reason =
      res.backend === SEMANTIC_VECTOR_BACKEND_NONE
        ? "semantic vector search disabled (backend none)"
        : res.optedOut
          ? "semantic vector search disabled"
          : "semantic vector search not configured";
    return base;
  }
  const expectation = semanticIndexExpectationForStore(storage, env);
  let r: SemanticIndexReadiness;
  try {
    if (res.backend === SEMANTIC_VECTOR_BACKEND_SQLITE) {
      r = semanticIndexReadinessSqlite(storage, expectation, []);
    } else {
      base.reason = `unsupported semantic backend ${JSON.stringify(res.backend)}`;
      return base;
    }
  } catch (err) {
    r = { ...base, ready: false, degraded: true, reason: (err as Error).message };
  }
  r.enabled = base.enabled;
  r.optedOut = base.optedOut;
  r.backend = base.backend;
  r.mode = base.mode;
  return r;
}
