// Local search runtime: BM25 lexical + @doc/@task graph traversal by default (zero dependencies,
// zero external calls), with opt-in hybrid search via APIEmbedder + embedded SQLiteVectorStore
// when semantic search is explicitly enabled and indexed.
import { join } from "node:path";
import { SEMANTIC_VECTOR_BACKEND_SQLITE } from "../models/config.ts";
import type { RetrievalOptions, RetrievalResponse, SearchResult } from "../models/search.ts";
import type { Storage } from "../storage/adapters.ts";
import {
  assertRuntimeEnabled,
  environmentOf,
  loadSemanticRuntimeConfig,
  resolveEffectiveVectorStore,
  type SearchEnvironment,
  type SemanticRuntimeConfig,
  semanticRuntimeEnabled,
} from "./config.ts";
import { APIEmbedder } from "./embedder.ts";
import {
  Engine,
  effectiveMode,
  type MemorySemanticStore,
  typeFilterFromSources,
} from "./engine.ts";
import {
  errorChainHas,
  errorMessage,
  SemanticNotConfiguredError,
  SemanticRuntimeDisabledError,
} from "./errors.ts";
import { semanticIndexReadinessSqlite } from "./readiness.ts";
import { shapeRuntime, shapeSearchResult } from "./results.ts";
import { SQLiteVectorStore } from "./sqlite-store.ts";
import type { ChunkType, EmbedderProvider, SearchOptions, VectorStore } from "./types.ts";

export interface RuntimeMetadata {
  degraded?: boolean;
  warming?: boolean;
  bootstrapQueued?: boolean;
  mode?: string;
  reason?: string;
  message?: string;
}

export interface RuntimeSearchResponse {
  results: SearchResult[];
  runtime?: RuntimeMetadata;
  /** The effective search mode actually executed ("keyword", "hybrid", or "semantic"). */
  mode?: string;
}

/** A semantic session: the OpenAI-compatible API embedder and embedded SQLite vector store. */
export class SemanticSession {
  constructor(
    readonly embedder: EmbedderProvider,
    readonly vecStore: VectorStore,
  ) {}

  engine(
    storage: Storage,
    env: SearchEnvironment,
    extra: Partial<ConstructorParameters<typeof Engine>[0]> = {},
  ): Engine {
    return new Engine({
      storage,
      embedder: this.embedder,
      vecStore: this.vecStore,
      memorySemantic: () => openMemorySemanticStores(storage, env),
      now: env.now,
      ...extra,
    });
  }

  async close(): Promise<void> {
    this.embedder.close();
    await this.vecStore.close();
  }
}

/** OpenSession: APIEmbedder from project/machine config + embedded SQLiteVectorStore. */
export function openSemanticSession(storage: Storage, env: SearchEnvironment): SemanticSession {
  assertRuntimeEnabled(environmentOf(env));
  const cfg = loadSemanticRuntimeConfig(storage, env);
  const embedder = new APIEmbedder(cfg.apiConfig, { fetch: env.fetch, sleep: env.sleep });
  const vecStore = openRuntimeVectorStore(storage, cfg);
  return new SemanticSession(embedder, vecStore);
}

function openRuntimeVectorStore(storage: Storage, cfg: SemanticRuntimeConfig): VectorStore {
  const store = new SQLiteVectorStore(
    join(storage.store.root, ".search"),
    cfg.modelId,
    cfg.dimensions,
  );
  try {
    store.load();
  } catch (err) {
    throw new Error(`load vector store: ${(err as Error).message}`);
  }
  return store;
}

/** Open semantic sessions for the project store and, when wired, the global memory store. */
export async function openMemorySemanticStores(
  projectStorage: Storage,
  env: SearchEnvironment,
): Promise<MemorySemanticStore[]> {
  const stores: MemorySemanticStore[] = [];
  const add = (storage: Storage, memoryLayer: string, storeName: string) => {
    try {
      const session = openSemanticSession(storage, env);
      stores.push({
        engine: new Engine({
          storage,
          embedder: session.embedder,
          vecStore: session.vecStore,
          now: env.now,
        }),
        memoryLayer,
        storeName,
        close: () => session.close(),
      });
    } catch {
      // a store without a usable session simply contributes nothing
    }
  };
  add(projectStorage, "project", "project-store");
  const global = env.globalStorage?.();
  if (global) add(global, "global", "global-store");
  return stores;
}

// --- preflight ----------------------------------------------------------------------------------------

function chunkTypesForRuntimePreflight(searchType: string | undefined): ChunkType[] {
  switch (searchType) {
    case "doc":
    case "task":
    case "decision":
    case "code":
      return [searchType];
    default:
      return [];
  }
}

function semanticIndexAvailableForType(
  storage: Storage,
  env: SearchEnvironment,
  cfg: SemanticRuntimeConfig,
  chunkTypes: ChunkType[],
): boolean {
  const expectation = { model: cfg.modelId, dimensions: cfg.dimensions };
  if (resolveEffectiveVectorStore(storage, env).backend !== SEMANTIC_VECTOR_BACKEND_SQLITE) {
    return false;
  }
  return semanticIndexReadinessSqlite(storage, expectation, chunkTypes).ready;
}

function memorySemanticIndexAvailable(
  storage: Storage | undefined,
  env: SearchEnvironment,
): boolean {
  if (!storage) return false;
  try {
    const cfg = loadSemanticRuntimeConfig(storage, env);
    return semanticIndexAvailableForType(storage, env, cfg, ["memory"]);
  } catch {
    return false;
  }
}

/** Throws SemanticNotConfiguredError when semantic search is off or opted out. */
export function semanticIndexAvailableForRuntime(
  storage: Storage,
  env: SearchEnvironment,
  searchType: string | undefined,
): boolean {
  const cfg = loadSemanticRuntimeConfig(storage, env);
  if (resolveEffectiveVectorStore(storage, env).optedOut) {
    throw new SemanticNotConfiguredError();
  }
  if (searchType !== "memory") {
    if (
      semanticIndexAvailableForType(storage, env, cfg, chunkTypesForRuntimePreflight(searchType))
    ) {
      return true;
    }
  }
  if (searchType === "memory" || !searchType || searchType === "all") {
    if (memorySemanticIndexAvailable(storage, env)) return true;
    if (memorySemanticIndexAvailable(env.globalStorage?.(), env)) return true;
  }
  return false;
}

// --- degraded metadata ----------------------------------------------------------------------------------

function runtimeReason(err: unknown): string {
  if (errorChainHas(err, SemanticRuntimeDisabledError)) return "disabled";
  if (errorChainHas(err, SemanticNotConfiguredError)) return "not_configured";
  return "unavailable";
}

export function degradedRuntimeMetadata(mode: string, err: unknown): RuntimeMetadata {
  let message = "semantic runtime unavailable; returned keyword results only";
  if (err !== undefined) message += `: ${errorMessage(err)}`;
  return { degraded: true, mode, reason: runtimeReason(err), message };
}

function attachRuntimeWarning(results: SearchResult[], meta: RuntimeMetadata): SearchResult[] {
  return results.map((r) => shapeSearchResult({ ...r, _runtime: shapeRuntime({ ...meta }) }));
}

// --- search ---------------------------------------------------------------------------------------------

async function keywordFallback(
  storage: Storage,
  env: SearchEnvironment,
  opts: SearchOptions,
): Promise<SearchResult[]> {
  return new Engine({ storage, now: env.now }).search({ ...opts, mode: "keyword" });
}

async function semanticUnavailableResponse(
  storage: Storage,
  env: SearchEnvironment,
  opts: SearchOptions,
  mode: string,
  err: unknown,
): Promise<RuntimeSearchResponse> {
  if (mode === "semantic") {
    throw new Error(`semantic runtime unavailable: ${errorMessage(err)}`, { cause: err });
  }
  const results = await keywordFallback(storage, env, opts);
  const meta = degradedRuntimeMetadata(mode, err);
  return {
    results: attachRuntimeWarning(results, meta),
    runtime: shapeRuntime(meta),
    mode: "keyword",
  };
}

/**
 * SearchWithRuntime:
 * - Keyword mode runs BM25 lexical search directly (zero network, zero SQLite).
 * - Default/hybrid mode runs BM25 + SQLite cosine vector when semantic search is explicitly
 *   enabled and indexed; when disabled or unindexed it falls back cleanly and silently to BM25
 *   lexical search with zero degraded warnings and zero background daemon spawning.
 * - Operational failures on an active, indexed semantic provider degrade cleanly to keyword
 *   results with a runtime notice (never auto-queuing Qdrant/Ollama bootstrap).
 */
export async function searchWithRuntime(
  storage: Storage,
  env: SearchEnvironment,
  input: SearchOptions,
): Promise<RuntimeSearchResponse> {
  const opts: SearchOptions = { ...input };
  let mode = opts.mode ?? "";
  if (mode === "") {
    mode = "hybrid";
    opts.mode = mode;
  }
  if (mode === "keyword") {
    return {
      results: await new Engine({ storage, now: env.now }).search(opts),
      mode: "keyword",
    };
  }

  if (!semanticRuntimeEnabled(environmentOf(env))) {
    if (mode === "semantic") {
      try {
        assertRuntimeEnabled(environmentOf(env));
      } catch (err) {
        throw new Error(`semantic runtime unavailable: ${errorMessage(err)}`, { cause: err });
      }
    }
    return {
      results: await keywordFallback(storage, env, opts),
      mode: "keyword",
    };
  }

  let available: boolean;
  try {
    available = semanticIndexAvailableForRuntime(storage, env, opts.type);
  } catch (err) {
    if (errorChainHas(err, SemanticNotConfiguredError)) {
      if (mode === "semantic") {
        throw new Error(`semantic runtime unavailable: ${errorMessage(err)}`, { cause: err });
      }
      return {
        results: await keywordFallback(storage, env, opts),
        mode: "keyword",
      };
    }
    return semanticUnavailableResponse(storage, env, opts, mode, err);
  }

  if (!available) {
    if (mode === "semantic") {
      throw new Error("semantic runtime unavailable: semantic index is empty or unavailable");
    }
    // Enabled but not yet indexed: fall back cleanly and silently to BM25 lexical.
    return {
      results: await keywordFallback(storage, env, opts),
      mode: "keyword",
    };
  }

  let session: SemanticSession;
  try {
    session = openSemanticSession(storage, env);
  } catch (err) {
    return semanticUnavailableResponse(storage, env, opts, mode, err);
  }
  try {
    const engine = session.engine(storage, env);
    const ready = await engine.semanticAvailableFor(opts.type ?? "all");
    if (mode === "semantic" && !ready) {
      throw new Error("semantic runtime unavailable: semantic index is empty or unavailable");
    }
    if (mode === "hybrid" && !ready) {
      return {
        results: await keywordFallback(storage, env, opts),
        mode: "keyword",
      };
    }
    let outcome: Awaited<ReturnType<Engine["searchWithDegradation"]>>;
    try {
      outcome = await engine.searchWithDegradation(opts);
    } catch (err) {
      return semanticUnavailableResponse(storage, env, opts, mode, err);
    }
    if (outcome.degraded) {
      const meta = degradedRuntimeMetadata(mode, outcome.degraded.err);
      return {
        results: attachRuntimeWarning(outcome.results, meta),
        runtime: shapeRuntime(meta),
        mode: "keyword",
      };
    }
    return { results: outcome.results, mode };
  } finally {
    await session.close();
  }
}

/** RetrieveWithRuntime: runtime-backed search, then candidates and the context pack. */
export async function retrieveWithRuntime(
  storage: Storage,
  env: SearchEnvironment,
  opts: RetrievalOptions,
): Promise<{ response: RetrievalResponse; runtime: RuntimeMetadata | undefined }> {
  const engine = new Engine({ storage, references: env.references, now: env.now });
  let searchOpts = engine.resolveTaskVisibility({
    query: opts.query,
    type: typeFilterFromSources(opts.sourceTypes),
    mode: opts.mode,
    status: opts.status,
    priority: opts.priority,
    assignee: opts.assignee,
    label: opts.label,
    tag: opts.tag,
    limit: opts.limit,
    includeHistorical: opts.includeHistorical,
    purpose: "ai-retrieval",
  });
  searchOpts = await engine.withTaskSnapshot(searchOpts);
  const searchResp = await searchWithRuntime(storage, env, searchOpts);
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 20;
  const { candidates, items } = engine.assembleRetrieval(
    searchResp.results,
    opts,
    searchOpts,
    limit,
  );
  const semanticUsed = searchResp.mode !== "keyword" && searchResp.runtime?.degraded !== true;
  return {
    response: {
      query: opts.query,
      mode: effectiveMode(opts.mode ?? "", semanticUsed),
      candidates,
      contextPack: { items, mode: "docs-first" },
    },
    runtime: searchResp.runtime,
  };
}
