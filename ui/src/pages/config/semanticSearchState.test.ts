import { describe, expect, test } from "bun:test";
import {
	buildSemanticSearchPatch,
	canRebuildRagIndex,
	DEFAULT_RAG_STATE,
	parseOptionalDimensions,
	ragStateFromConfig,
} from "./semanticSearchState";

describe("opt-in RAG semantic search config state", () => {
	test("defaults to disabled (OFF) with empty API fields when semanticSearch is absent", () => {
		expect(ragStateFromConfig({})).toEqual(DEFAULT_RAG_STATE);
		expect(ragStateFromConfig({}).enabled).toBe(false);
		expect(canRebuildRagIndex(DEFAULT_RAG_STATE)).toBe(false);
	});

	test("reads existing OpenAI-compatible RAG API fields from config", () => {
		const state = ragStateFromConfig({
			semanticSearch: {
				enabled: true,
				provider: "api",
				apiBase: "https://api.openai.com/v1",
				apiKey: "$OPENAI_API_KEY",
				model: "text-embedding-3-small",
				dimensions: 1536,
			},
		});

		expect(state).toEqual({
			enabled: true,
			apiBase: "https://api.openai.com/v1",
			apiKey: "$OPENAI_API_KEY",
			model: "text-embedding-3-small",
			dimensions: "1536",
		});
		expect(canRebuildRagIndex(state)).toBe(true);
	});

	test("parses optional positive integer dimensions cleanly", () => {
		expect(parseOptionalDimensions("")).toBeUndefined();
		expect(parseOptionalDimensions("   ")).toBeUndefined();
		expect(parseOptionalDimensions("0")).toBeUndefined();
		expect(parseOptionalDimensions("-128")).toBeUndefined();
		expect(parseOptionalDimensions("1536.5")).toBeUndefined();
		expect(parseOptionalDimensions("1536")).toBe(1536);
	});

	test("builds clean semanticSearch patch with provider=api and omits blank dimensions", () => {
		const enabledPatch = buildSemanticSearchPatch(
			{ provider: "ollama", model: "nomic-embed-text", dimensions: 768 },
			{
				enabled: true,
				apiBase: " https://api.openai.com/v1 ",
				apiKey: " sk-test ",
				model: " text-embedding-3-small ",
				dimensions: "1536",
			},
		);

		expect(enabledPatch).toEqual({
			enabled: true,
			provider: "api",
			apiBase: "https://api.openai.com/v1",
			apiKey: "sk-test",
			model: "text-embedding-3-small",
			dimensions: 1536,
		});

		const clearedDimensionsPatch = buildSemanticSearchPatch(enabledPatch, {
			enabled: false,
			apiBase: "https://api.openai.com/v1",
			apiKey: "sk-test",
			model: "text-embedding-3-small",
			dimensions: "",
		});

		expect(clearedDimensionsPatch.enabled).toBe(false);
		expect(clearedDimensionsPatch.provider).toBe("api");
		expect("dimensions" in clearedDimensionsPatch).toBe(false);
	});

	test("auto-disables legacy Ollama/Qdrant/local configs and strips legacy fields on re-enable", () => {
		const legacyState = ragStateFromConfig({
			semanticSearch: {
				enabled: true,
				provider: "ollama",
				model: "qwen3-embedding:0.6b",
				dimensions: 1024,
				vectorStore: { backend: "qdrant", mode: "managed" },
			} as never,
		});
		expect(legacyState.enabled).toBe(false);
		expect(legacyState.model).toBe("");

		const reenabled = buildSemanticSearchPatch(
			{
				enabled: true,
				provider: "ollama",
				huggingFaceId: "Xenova/gte-small",
				vectorStore: { backend: "qdrant", mode: "managed" },
			} as never,
			{
				enabled: true,
				apiBase: "https://api.openai.com/v1",
				apiKey: "$OPENAI_API_KEY",
				model: "text-embedding-3-small",
				dimensions: "1536",
			},
		) as Record<string, unknown>;
		expect(reenabled.enabled).toBe(true);
		expect(reenabled.provider).toBe("api");
		expect("vectorStore" in reenabled).toBe(false);
		expect("huggingFaceId" in reenabled).toBe(false);
	});
});
