// Public surface of the search library. No CLI code is imported here and project storage is
// reached only through the wired `Storage` of createStorage.
//
//   keyword search      new Engine({ storage }).search(...)           BM25, no network
//   runtime search      searchWithRuntime(storage, env, opts)         BM25 default; opt-in SQLite RAG
//   retrieval           retrieveWithRuntime(storage, env, opts)       candidates + context pack
export * from "./chunker.ts";
export * from "./config.ts";
export * from "./embedder.ts";
export * from "./engine.ts";
export * from "./errors.ts";
export { fma, fusedMultiplyAddEnabled, mulAdd, setFusedMultiplyAdd } from "./fma.ts";
export * from "./hash.ts";
export { float32ArrayJson, float32Json, goJson } from "./json.ts";
export * from "./lexical.ts";
export * from "./readiness.ts";
export * from "./runtime.ts";
export * from "./sqlite-store.ts";
export * from "./types.ts";
