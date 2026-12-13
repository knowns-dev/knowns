import type { DecisionEntry, HubProjectSummary, HubTask } from "@/ui/api/client";
import type { Task } from "@/ui/models/task";

export interface SpecDocLike {
	path?: string;
	tags?: readonly string[];
	type?: string;
	metadata?: {
		tags?: readonly string[];
		type?: string;
	};
}

export interface SpecAcceptanceCriterionItem {
	id?: string;
	text: string;
	checked: boolean;
}

export interface SpecAcceptanceCriteriaSummary {
	total: number;
	checked: number;
	percent: number;
	items: SpecAcceptanceCriterionItem[];
}

/**
 * Normalizes a document or spec path for reliable comparison:
 * strips leading `@doc/` or `/`, converts backslashes, removes trailing `.md`.
 */
export function normalizeSpecPath(raw: string | undefined): string {
	if (!raw) return "";
	return raw
		.trim()
		.replace(/^@doc\//i, "")
		.replace(/\\/g, "/")
		.replace(/^\/+/, "")
		.replace(/\.md$/i, "")
		.trim();
}

/**
 * Returns true when a document lives under `specs/`, carries a `spec` tag,
 * or declares `type: "spec"` in frontmatter metadata.
 */
export function isSpecDocument(doc: SpecDocLike | null | undefined): boolean {
	if (!doc) return false;
	const normalizedPath = normalizeSpecPath(doc.path).toLowerCase();
	if (normalizedPath.startsWith("specs/") || normalizedPath === "specs") {
		return true;
	}
	const tags = [...(doc.tags ?? []), ...(doc.metadata?.tags ?? [])];
	if (tags.some((tag) => tag.trim().toLowerCase() === "spec")) {
		return true;
	}
	const docType = (doc.type ?? doc.metadata?.type ?? "").trim().toLowerCase();
	return docType === "spec";
}

function stripFencedCodeBlocks(content: string): string {
	const lines = content.split(/\r?\n/);
	const kept: string[] = [];
	let inFence = false;
	let fenceChar = "";
	for (const line of lines) {
		const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
		if (fenceMatch && fenceMatch[1]) {
			const marker = fenceMatch[1][0] ?? "";
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
				continue;
			}
			if (marker === fenceChar) {
				inFence = false;
				fenceChar = "";
				continue;
			}
		}
		if (!inFence) kept.push(line);
	}
	return kept.join("\n");
}

function extractAcceptanceCriteriaSection(content: string): string | null {
	const cleaned = stripFencedCodeBlocks(content);
	const headingMatch = /(?:^|\n)#{2,3}\s+Acceptance Criteria\s*(?:\n|$)/i.exec(cleaned);
	if (!headingMatch) return null;
	const start = headingMatch.index + headingMatch[0].length;
	const rest = cleaned.slice(start);
	const nextSectionMatch = /\n(?:#{1,2}\s+|---\s*(?:\n|$))/.exec(rest);
	return nextSectionMatch ? rest.slice(0, nextSectionMatch.index) : rest;
}

/**
 * Extracts checked (`- [x]`) and unchecked (`- [ ]`) acceptance criteria items from spec markdown.
 * Prefers the `## Acceptance Criteria` section when present so checklists under unrelated headings
 * (such as `## Open Questions`) are not miscounted.
 */
export function parseSpecAcceptanceCriteria(content: string | undefined): SpecAcceptanceCriteriaSummary {
	if (!content) {
		return { total: 0, checked: 0, percent: 0, items: [] };
	}

	const section = extractAcceptanceCriteriaSection(content);
	const target = section !== null ? section : stripFencedCodeBlocks(content);
	const items: SpecAcceptanceCriterionItem[] = [];
	const lineRe = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/;

	for (const line of target.split(/\r?\n/)) {
		const match = lineRe.exec(line);
		if (!match) continue;
		const checked = (match[1] ?? "").toLowerCase() === "x";
		const rawText = (match[2] ?? "").trim();
		if (!rawText) continue;
		const idMatch = /^(AC-\d+)\b/i.exec(rawText);
		items.push({
			...(idMatch?.[1] ? { id: idMatch[1].toUpperCase() } : {}),
			text: rawText,
			checked,
		});
	}

	const total = items.length;
	const checked = items.reduce((acc, item) => acc + (item.checked ? 1 : 0), 0);
	const percent = total > 0 ? Math.round((checked / total) * 100) : 0;

	return { total, checked, percent, items };
}

/**
 * Toggles the N-th acceptance criterion checkbox in spec markdown (matching the exact indexing of
 * `parseSpecAcceptanceCriteria`: prefers the `## Acceptance Criteria` section and skips fenced code blocks).
 */
export function toggleSpecAcceptanceCriterion(
	content: string,
	targetIndex: number,
	nextChecked: boolean,
): string {
	if (!content || targetIndex < 0) return content;

	const lines = content.split(/\r?\n/);
	const eol = content.includes("\r\n") ? "\r\n" : "\n";
	const fenceRe = /^\s*(`{3,}|~{3,})/;
	const acHeadingRe = /^#{2,3}\s+Acceptance Criteria\s*$/i;
	const nextSectionRe = /^(?:#{1,2}\s+|---\s*$)/;
	const itemRe = /^(\s*[-*]\s+\[)([ xX])(\]\s+.+?\s*)$/;

	let acStart = -1;
	let acEnd = lines.length;
	let inFence = false;
	let fenceChar = "";
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const fm = fenceRe.exec(line);
		if (fm?.[1]) {
			const marker = fm[1][0] ?? "";
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
				continue;
			}
			if (marker === fenceChar) {
				inFence = false;
				fenceChar = "";
				continue;
			}
		}
		if (inFence) continue;
		if (acStart === -1) {
			if (acHeadingRe.test(line)) acStart = i + 1;
		} else if (nextSectionRe.test(line)) {
			acEnd = i;
			break;
		}
	}

	const rangeStart = acStart === -1 ? 0 : acStart;
	const rangeEnd = acStart === -1 ? lines.length : acEnd;

	let seen = 0;
	inFence = false;
	fenceChar = "";
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const fm = fenceRe.exec(line);
		if (fm?.[1]) {
			const marker = fm[1][0] ?? "";
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
				continue;
			}
			if (marker === fenceChar) {
				inFence = false;
				fenceChar = "";
				continue;
			}
		}
		if (inFence || i < rangeStart || i >= rangeEnd) continue;
		const match = itemRe.exec(line);
		if (!match) continue;
		if (seen === targetIndex) {
			lines[i] = `${match[1]}${nextChecked ? "x" : " "}${match[3]}`;
			return lines.join(eol);
		}
		seen += 1;
	}
	return content;
}

/**
 * Extracts unique `@decision/<id>` references from spec markdown while preserving appearance order.
 */
export function extractReferencedDecisions(content: string | undefined): string[] {
	if (!content) return [];
	const seen = new Set<string>();
	const ids: string[] = [];
	const refRe = /@decision\/([A-Za-z0-9][A-Za-z0-9._-]*)/g;
	let match: RegExpExecArray | null;
	while ((match = refRe.exec(content)) !== null) {
		const rawId = (match[1] ?? "").replace(/[.,;:!?)]+$/, "");
		if (!rawId) continue;
		const key = rawId.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		ids.push(rawId);
	}
	return ids;
}

/**
 * Filters tasks belonging to a project whose `task.spec` matches `docPath`
 * (normalized with or without leading `@doc/`, leading `/`, or trailing `.md`).
 */
export function filterLinkedSpecTasks<T extends Pick<Task, "spec">>(
	tasks: readonly T[],
	docPath: string,
): T[] {
	const target = normalizeSpecPath(docPath).toLowerCase();
	if (!target) return [];
	return tasks.filter((task) => {
		const taskSpec = normalizeSpecPath(task.spec).toLowerCase();
		return taskSpec !== "" && taskSpec === target;
	});
}

function normalizeDecisionId(id: string | undefined): string {
	return (id ?? "").trim().replace(/^@decision\//i, "").replace(/^decision-/i, "").toLowerCase();
}

const RELATED_DECISION_STATUS_ORDER: Record<string, number> = {
	accepted: 0,
	draft: 1,
};

/**
 * Filters accepted/draft System Decisions matching either an explicit `@decision/<id>` reference
 * in the spec markdown or a linked path in `relatedDocs` / `sources`.
 */
export function filterRelatedSpecDecisions(
	decisions: readonly DecisionEntry[],
	docPath: string,
	content: string | undefined,
): DecisionEntry[] {
	const targetPath = normalizeSpecPath(docPath).toLowerCase();
	const referencedIds = new Set(extractReferencedDecisions(content).map(normalizeDecisionId));

	const matched = decisions.filter((decision) => {
		if (decision.status !== "accepted" && decision.status !== "draft") {
			return false;
		}
		if (referencedIds.has(normalizeDecisionId(decision.id))) {
			return true;
		}
		if (!targetPath) return false;
		const docRefs = [...(decision.relatedDocs ?? []), ...(decision.sources ?? [])];
		return docRefs.some((ref) => normalizeSpecPath(ref).toLowerCase() === targetPath);
	});

	return matched.sort((a, b) => {
		const statusDiff =
			(RELATED_DECISION_STATUS_ORDER[a.status] ?? 9) -
			(RELATED_DECISION_STATUS_ORDER[b.status] ?? 9);
		if (statusDiff !== 0) return statusDiff;
		const timeDiff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
		if (timeDiff !== 0) return timeDiff;
		return a.title.localeCompare(b.title);
	});
}

// --- Cross-project view helpers ---

export type CrossProjectLifecycleFilter = "current" | "active" | "done" | "archived" | "all";

export interface CrossProjectTaskFilterInput {
	lifecycleFilter: CrossProjectLifecycleFilter;
	assigneeFilter: string;
	allAssigneesValue: string;
	unassignedValue: string;
	projectFilter?: string;
	searchQuery?: string;
}

/**
 * Applies local lifecycle, assignee, project, and search filters to aggregated Hub tasks.
 */
export function filterCrossProjectTasks(
	tasks: readonly HubTask[],
	input: CrossProjectTaskFilterInput,
): HubTask[] {
	const needle = (input.searchQuery ?? "").trim().toLowerCase();
	const projectFilter = (input.projectFilter ?? "").trim();

	return tasks.filter((task) => {
		const archived = Boolean(task.archived || task.lifecycleState === "archived");
		const done = task.status === "done" || task.lifecycleState === "done";

		if (input.lifecycleFilter === "current" && archived) return false;
		if (input.lifecycleFilter === "active" && (archived || done)) return false;
		if (input.lifecycleFilter === "done" && (archived || !done)) return false;
		if (input.lifecycleFilter === "archived" && !archived) return false;

		if (projectFilter && task.projectId !== projectFilter) return false;

		if (input.assigneeFilter === input.unassignedValue) {
			if ((task.assignee ?? "").trim() !== "") return false;
		} else if (input.assigneeFilter !== input.allAssigneesValue) {
			if ((task.assignee ?? "").trim() !== input.assigneeFilter) return false;
		}

		if (needle) {
			const hit =
				task.id.toLowerCase().includes(needle) ||
				task.title.toLowerCase().includes(needle) ||
				task.projectName.toLowerCase().includes(needle) ||
				(task.assignee ?? "").toLowerCase().includes(needle) ||
				(task.labels ?? []).some((label) => label.toLowerCase().includes(needle));
			if (!hit) return false;
		}

		return true;
	});
}

const PRIORITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

/**
 * Deterministic client-side sorting for cross-project task tables.
 */
export function sortCrossProjectTasks(
	tasks: readonly HubTask[],
	sortId: string,
	desc: boolean,
	statuses: readonly string[],
): HubTask[] {
	const dir = desc ? -1 : 1;
	return [...tasks].sort((a, b) => {
		let cmp = 0;
		switch (sortId) {
			case "id":
				cmp = a.id.localeCompare(b.id);
				break;
			case "title":
				cmp = a.title.localeCompare(b.title);
				break;
			case "project":
				cmp = a.projectName.localeCompare(b.projectName);
				break;
			case "status": {
				const ia = statuses.indexOf(a.status);
				const ib = statuses.indexOf(b.status);
				cmp = (ia < 0 ? statuses.length : ia) - (ib < 0 ? statuses.length : ib);
				break;
			}
			case "priority":
				cmp = (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1);
				break;
			case "assignee":
				cmp = (a.assignee ?? "").localeCompare(b.assignee ?? "");
				break;
			case "spec":
				cmp = (a.spec ?? "").localeCompare(b.spec ?? "");
				break;
			case "progress": {
				const aTotal = a.acceptanceCriteria?.length ?? 0;
				const bTotal = b.acceptanceCriteria?.length ?? 0;
				const aRatio = aTotal === 0 ? -1 : a.acceptanceCriteria.filter((c) => c.completed).length / aTotal;
				const bRatio = bTotal === 0 ? -1 : b.acceptanceCriteria.filter((c) => c.completed).length / bTotal;
				cmp = aRatio - bRatio;
				break;
			}
			default: {
				const aTime = new Date(a.updatedAt).getTime() || 0;
				const bTime = new Date(b.updatedAt).getTime() || 0;
				cmp = aTime - bTime;
				break;
			}
		}
		if (cmp !== 0) return cmp * dir;
		return a.id.localeCompare(b.id);
	});
}

/**
 * Builds the concise subtitle for cross-project Work views (e.g., "33 tasks across 4 projects").
 */
export function formatCrossProjectSubtitle(
	itemCount: number,
	projectCount: number,
	singularNoun = "task",
	pluralNoun = "tasks",
): string {
	const itemLabel = `${itemCount} ${itemCount === 1 ? singularNoun : pluralNoun}`;
	if (projectCount <= 0) return itemLabel;
	return `${itemLabel} across ${projectCount} ${projectCount === 1 ? "project" : "projects"}`;
}

/**
 * Picks the default target project ID for cross-project Task / Doc creation forms.
 * Defaults to `preferredProjectId` (typically `activeProjectId`) when it exists in visible projects.
 */
export function resolveDefaultTargetProjectId(
	projects: readonly Pick<HubProjectSummary, "id" | "hidden" | "isActive">[],
	preferredProjectId?: string | null,
): string {
	const visible = projects.filter((project) => !project.hidden);
	if (visible.length === 0) return preferredProjectId ?? "";
	if (preferredProjectId && visible.some((project) => project.id === preferredProjectId)) {
		return preferredProjectId;
	}
	const active = visible.find((project) => project.isActive);
	return active?.id ?? visible[0]?.id ?? "";
}
