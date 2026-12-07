import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/ui/components/ui/knowns/button";
import { Input } from "@/ui/components/ui/knowns/input";
import { Switch } from "@/ui/components/ui/knowns/switch";
import {
	SettingsRow,
	SettingsSection,
} from "@/ui/components/ui/knowns/blocks/settings/settings-layout";
import { toast } from "@/ui/components/ui/sonner";
import { rebuildSearchIndex } from "@/ui/api/client";
import type { ConfigDraft } from "./useConfigDraft";
import {
	buildSemanticSearchPatch,
	canRebuildRagIndex,
	DEFAULT_RAG_STATE,
	ragStateFromConfig,
	type RagConfigState,
} from "./semanticSearchState";

export function SemanticSearchSettings({ draft }: { draft: ConfigDraft }) {
	const { config, update, initialized } = draft;
	const [rag, setRag] = useState<RagConfigState>(() =>
		initialized ? ragStateFromConfig(config) : { ...DEFAULT_RAG_STATE },
	);
	const hydratedRef = useRef(initialized);
	const [rebuilding, setRebuilding] = useState(false);

	useEffect(() => {
		if (!initialized || hydratedRef.current) return;
		hydratedRef.current = true;
		setRag(ragStateFromConfig(config));
	}, [initialized, config]);

	const commit = (next: RagConfigState) => {
		setRag(next);
		update({
			semanticSearch: buildSemanticSearchPatch(config.semanticSearch, next),
		});
	};

	const handleRebuild = async () => {
		if (!canRebuildRagIndex(rag) || rebuilding) return;
		setRebuilding(true);
		try {
			const result = await rebuildSearchIndex();
			const detail =
				typeof result.indexed === "number"
					? `${result.indexed} items indexed in local SQLite store.`
					: result.message || "Search index rebuilt in .knowns/.search/index.db.";
			toast.success("Index rebuilt", { description: detail });
		} catch (err) {
			toast.error("Failed to rebuild index", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setRebuilding(false);
		}
	};

	return (
		<SettingsSection
			id="settings-search"
			title="Semantic Search (Optional RAG)"
			description="Keyword BM25 and graph search always work offline with zero setup. Enable RAG only if you want vector similarity search using your own OpenAI-compatible embedding API."
			footer={
				<>
					<span>
						Vectors are stored locally in{" "}
						<code className="font-mono text-[12px] text-foreground">
							.knowns/.search/index.db
						</code>{" "}
						(SQLite, no external vector DB required).
					</span>
					<Button
						size="sm"
						variant="secondary"
						icon={<RefreshCw className="size-3.5" />}
						loading={rebuilding}
						disabled={!canRebuildRagIndex(rag)}
						onClick={() => void handleRebuild()}
					>
						Rebuild index
					</Button>
				</>
			}
		>
			<SettingsRow
				label="Enable RAG semantic search"
				description="Off by default. Keyword BM25 and graph search remain active whether this is enabled or not."
				htmlFor="settings-rag-enabled"
			>
				<Switch
					id="settings-rag-enabled"
					aria-label="Enable RAG semantic search"
					checked={rag.enabled}
					onCheckedChange={(checked) => commit({ ...rag, enabled: checked })}
				/>
			</SettingsRow>

			{rag.enabled && (
				<div className="mt-3 divide-y divide-border/50 border-t border-border/60 pt-3">
					<SettingsRow
						label="API Base URL"
						description="OpenAI-compatible embeddings endpoint"
						htmlFor="settings-rag-api-base"
					>
						<Input
							id="settings-rag-api-base"
							className="sm:w-72"
							value={rag.apiBase}
							onChange={(e) => commit({ ...rag, apiBase: e.target.value })}
							placeholder="https://api.openai.com/v1"
						/>
					</SettingsRow>

					<SettingsRow
						label="API Key"
						description="Direct key or environment variable (e.g. $OPENAI_API_KEY)"
						htmlFor="settings-rag-api-key"
					>
						<Input
							id="settings-rag-api-key"
							className="sm:w-72"
							type="password"
							autoComplete="off"
							value={rag.apiKey}
							onChange={(e) => commit({ ...rag, apiKey: e.target.value })}
							placeholder="sk-... or $OPENAI_API_KEY"
						/>
					</SettingsRow>

					<SettingsRow
						label="Model"
						description="Embedding model identifier sent in requests"
						htmlFor="settings-rag-model"
					>
						<Input
							id="settings-rag-model"
							className="sm:w-72"
							value={rag.model}
							onChange={(e) => commit({ ...rag, model: e.target.value })}
							placeholder="text-embedding-3-small"
						/>
					</SettingsRow>

					<SettingsRow
						label="Dimensions"
						description="Optional vector size override (leave blank to use model default)"
						htmlFor="settings-rag-dimensions"
					>
						<Input
							id="settings-rag-dimensions"
							className="tabular-nums sm:w-36"
							type="number"
							inputMode="numeric"
							min={1}
							step={1}
							value={rag.dimensions}
							onChange={(e) => commit({ ...rag, dimensions: e.target.value })}
							placeholder="1536"
						/>
					</SettingsRow>
				</div>
			)}
		</SettingsSection>
	);
}
