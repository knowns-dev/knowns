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

/** Reads opt-in RAG settings from project config, defaulting to disabled (OFF). */
export function ragStateFromConfig(config: Config): RagConfigState {
	const semantic = config.semanticSearch;
	if (!semantic) return { ...DEFAULT_RAG_STATE };
	return {
		enabled: semantic.enabled === true,
		apiBase: typeof semantic.apiBase === "string" ? semantic.apiBase : "",
		apiKey: typeof semantic.apiKey === "string" ? semantic.apiKey : "",
		model: typeof semantic.model === "string" ? semantic.model : "",
		dimensions:
			typeof semantic.dimensions === "number" && Number.isInteger(semantic.dimensions) && semantic.dimensions > 0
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

	const patch: NonNullable<Config["semanticSearch"]> = {
		...(current ?? {}),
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
