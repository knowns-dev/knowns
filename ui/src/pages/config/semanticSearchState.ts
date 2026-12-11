import type { Config } from "@/ui/contexts/ConfigContext";

export interface RagConfigState {
	enabled: boolean;
	apiBase: string;
	apiKey: string;
	model: string;
	dimensions: string;
}

export const DEFAULT_RAG_STATE: RagConfigState = {
	enabled: false,
	apiBase: "",
	apiKey: "",
	model: "",
	dimensions: "",
};

/** Legacy pre-v0.37 configs (Ollama, local ONNX, managed Qdrant) auto-disable until explicitly re-enabled. */
export function isLegacySemanticConfig(semantic: Config["semanticSearch"]): boolean {
	if (!semantic) return false;
	const raw = semantic as Record<string, unknown>;
	const provider = typeof raw.provider === "string" ? raw.provider.trim().toLowerCase() : "";
	const vectorStore = raw.vectorStore as Record<string, unknown> | undefined;
	const backend = typeof vectorStore?.backend === "string" ? vectorStore.backend.trim().toLowerCase() : "";
	const hf = typeof raw.huggingFaceId === "string" ? raw.huggingFaceId.trim() : "";
	return provider === "ollama" || provider === "local" || backend === "qdrant" || hf !== "";
}

/** Reads opt-in RAG settings from project config, defaulting to disabled (OFF) including legacy Ollama/Qdrant configs. */
export function ragStateFromConfig(config: Config): RagConfigState {
	const semantic = config.semanticSearch;
	if (!semantic) return { ...DEFAULT_RAG_STATE };
	const legacy = isLegacySemanticConfig(semantic);
	return {
		enabled: !legacy && semantic.enabled === true,
		apiBase: typeof semantic.apiBase === "string" ? semantic.apiBase : "",
		apiKey: typeof semantic.apiKey === "string" ? semantic.apiKey : "",
		model: legacy ? "" : typeof semantic.model === "string" ? semantic.model : "",
		dimensions:
			!legacy &&
			typeof semantic.dimensions === "number" &&
			Number.isInteger(semantic.dimensions) &&
			semantic.dimensions > 0
				? String(semantic.dimensions)
				: "",
	};
}

/** Parses optional positive integer dimensions from input text; returns undefined when blank or invalid. */
export function parseOptionalDimensions(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (!/^\d+$/.test(trimmed)) return undefined;
	const parsed = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Builds the `semanticSearch` config patch for opt-in OpenAI-compatible Embedding API + local SQLite RAG. */
export function buildSemanticSearchPatch(
	current: Config["semanticSearch"],
	next: RagConfigState,
): NonNullable<Config["semanticSearch"]> {
	const dimensions = parseOptionalDimensions(next.dimensions);
	const apiBase = next.apiBase.trim();
	const apiKey = next.apiKey.trim();
	const model = next.model.trim();

	const cleanCurrent = { ...(current ?? {}) } as Record<string, unknown>;
	delete cleanCurrent.huggingFaceId;
	const vs = cleanCurrent.vectorStore as Record<string, unknown> | undefined;
	if (typeof vs?.backend === "string" && vs.backend.toLowerCase() === "qdrant") {
		delete cleanCurrent.vectorStore;
	}

	const patch: NonNullable<Config["semanticSearch"]> = {
		...cleanCurrent,
		enabled: next.enabled,
		provider: "api",
		apiBase,
		apiKey,
		model,
	};

	if (dimensions !== undefined) {
		patch.dimensions = dimensions;
	} else {
		delete patch.dimensions;
	}

	return patch;
}

/** Manual rebuild requires RAG semantic search to be enabled. */
export function canRebuildRagIndex(state: RagConfigState): boolean {
	return state.enabled;
}
