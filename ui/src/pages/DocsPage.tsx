import { Skeleton } from "@/ui/components/ui/knowns/skeleton";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import {
	ArrowLeft,
	BookOpen,
	Brain,
	Pencil,
	Check,
	X,
	Copy,
	FileText,
	Folder,
	Maximize2,
	Minimize2,
	Menu,
	History,
	PanelLeftClose,
	PanelLeftOpen,
	PanelRightClose,
	PanelRightOpen,
	Play,
	Plus,
	ScrollText,
	Search,
	Square,
	Terminal,
} from "lucide-react";
import { MDEditor } from "../components/editor";
import { Button } from "../components/ui/button";
import { Input as KnInput } from "@/ui/components/ui/knowns/input";
import { Select as KnSelect } from "@/ui/components/ui/knowns/select";
import { Badge, type BadgeTone } from "@/ui/components/ui/knowns/badge";
import { StatusDot } from "@/ui/components/ui/knowns/status-dot";
import { formatWorkerTitle, getAgentDisplayName } from "../components/organisms/workerHelpers";
import {
	api,
	hubApi,
	updateDoc,
	type HubKnowledgeItem,
	type HubKnowledgeKind,
	type HubKnowledgeResponse,
} from "../api/client";
import { useGlobalTask } from "../contexts/GlobalTaskContext";
import { useDocsOptional } from "../contexts/DocsContext";
import { useHubOptional } from "../contexts/HubContext";
import { useSSEEvent } from "../contexts/SSEContext";
import { useWorkersOptional } from "../contexts/WorkersContext";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { DocsNavSidebar, buildDocsSections, type DocsNavFilter } from "../components/organisms/DocsNavSidebar";
import { selectVisibleSidebarProjects } from "../components/organisms/hubHelpers";
import { SpecContextInspector } from "../components/organisms/SpecContextInspector";
import {
	formatCrossProjectSubtitle,
	isSpecDocument,
	normalizeSpecPath,
	resolveDefaultTargetProjectId,
	toggleSpecAcceptanceCriterion,
} from "../components/organisms/specInspectorHelpers";
import { TaskDetailSheet } from "../components/organisms/TaskDetail/TaskDetailSheet";
import { toDisplayPath, normalizePathForAPI, type Doc } from "../lib/utils";
import { cn, writeClipboard } from "@/ui/lib/knowns/utils";
import { navigateTo } from "../lib/navigation";
import type { Task } from "@/ui/models/task";
import { DocsTOC } from "../components/molecules/DocsTOC";
import { TaskPreviewDialog } from "../components/organisms/TaskDetail/TaskPreviewDialog";
import { Sheet, SheetContent, SheetTitle } from "../components/ui/sheet";
import { toast } from "../components/ui/sonner";

import { DocsDocHeader } from "./docs/DocsDocHeader";
import { DocsCreateView } from "./docs/DocsCreateView";
import { PageError, PageLoading } from "../components/templates/PageShell";
const DocMiniGraph = lazy(() =>
	import("./docs/DocMiniGraph").then((m) => ({ default: m.DocMiniGraph })),
);
import { DocHistorySheet } from "./docs/DocHistorySheet";
import { MDRenderWithHighlight } from "../components/editor/MDRenderWithHighlight";

import { AnnotationProvider, useAnnotationContext } from "../contexts/AnnotationContext";
import { AnnotationSelectionToolbar } from "../components/annotations/AnnotationSelectionToolbar";
import { AnnotationHighlighter } from "../components/annotations/AnnotationHighlighter";
import { AnnotationBubble } from "../components/annotations/AnnotationBubble";
import { NoResults } from "@/ui/components/ui/knowns/illustrations/empty-states";

/** The header's previous / next arrows, routed in the app. */
function PagerLink({ href, children, ...rest }: { href: string; children?: ReactNode; className?: string; rel?: string; "aria-label"?: string }) {
	const handleClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
		event.preventDefault();
		void navigateTo(href);
	};
	return (
		<a href={href} onClick={handleClick} {...rest}>
			{children}
		</a>
	);
}

const toolbarButton = "h-8 gap-1.5 px-2 text-muted-foreground hover:text-foreground";
const ALL_KNOWLEDGE_PROJECTS = "__all_projects__";

const KNOWLEDGE_KIND_TABS: Array<{ kind: Exclude<HubKnowledgeKind, "decisions">; label: string }> = [
	{ kind: "all", label: "All" },
	{ kind: "docs", label: "Docs" },
	{ kind: "specs", label: "Specs" },
	{ kind: "memory", label: "Memory" },
];

const KNOWLEDGE_KIND_META: Record<
	HubKnowledgeItem["kind"],
	{ label: string; tone: BadgeTone; icon: typeof FileText }
> = {
	doc: { label: "Doc", tone: "neutral", icon: FileText },
	spec: { label: "Spec", tone: "info", icon: BookOpen },
	decision: { label: "Decision", tone: "success", icon: ScrollText },
	memory: { label: "Memory", tone: "warning", icon: Brain },
};

function knowledgeScopeTitle(kind: HubKnowledgeKind): string {
	switch (kind) {
		case "docs":
			return "All docs";
		case "specs":
			return "Specs";
		case "memory":
			return "Memory";
		default:
			return "All docs";
	}
}

function formatKnowledgeDate(iso: string | undefined): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return new Intl.DateTimeFormat(undefined, {
		month: "short",
		day: "numeric",
		year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
	}).format(date);
}

function normalizeFetchedDoc(raw: unknown, fallbackPath: string): Doc {
	const rec = (raw ?? {}) as Record<string, unknown>;
	const rawMeta = (rec.metadata ?? {}) as Record<string, unknown>;
	const path = typeof rec.path === "string" && rec.path ? rec.path : fallbackPath;
	const parts = path.split("/");
	const filename = typeof rec.filename === "string" ? rec.filename : (parts[parts.length - 1] ?? path);
	const folder = typeof rec.folder === "string" ? rec.folder : parts.slice(0, -1).join("/");
	const tags = Array.isArray(rawMeta.tags)
		? (rawMeta.tags as string[])
		: Array.isArray(rec.tags)
			? (rec.tags as string[])
			: [];
	return {
		filename,
		path,
		folder,
		content: typeof rec.content === "string" ? rec.content : "",
		isImported: Boolean(rec.isImported),
		source: typeof rec.source === "string" ? rec.source : undefined,
		canonicalHash: typeof rec.canonicalHash === "string" ? rec.canonicalHash : undefined,
		metadata: {
			title:
				(typeof rawMeta.title === "string" && rawMeta.title) ||
				(typeof rec.title === "string" && rec.title) ||
				filename.replace(/\.md$/i, ""),
			description:
				(typeof rawMeta.description === "string" ? rawMeta.description : undefined) ??
				(typeof rec.description === "string" ? rec.description : undefined),
			createdAt:
				(typeof rawMeta.createdAt === "string" ? rawMeta.createdAt : undefined) ??
				(typeof rec.createdAt === "string" ? rec.createdAt : ""),
			updatedAt:
				(typeof rawMeta.updatedAt === "string" ? rawMeta.updatedAt : undefined) ??
				(typeof rec.updatedAt === "string" ? rec.updatedAt : ""),
			tags,
			type: typeof rawMeta.type === "string" ? rawMeta.type : undefined,
			status: typeof rawMeta.status === "string" ? rawMeta.status : undefined,
		},
	};
}

export default function DocsPage() {
	return (
		<AnnotationProvider>
			<DocsPageInner />
		</AnnotationProvider>
	);
}

function DocsPageInner() {
	const location = useRouterState({ select: (state) => state.location });
	const { openTask } = useGlobalTask();
	const docsContext = useDocsOptional();
	const hub = useHubOptional();
	const workers = useWorkersOptional();

	if (!docsContext) {
		return (
			<div className="p-6 flex items-center justify-center h-64">
				<div className="text-lg text-muted-foreground">Loading documentation...</div>
			</div>
		);
	}

	const {
		docs, loading, walking, error, selectedDoc, bodyLoading, setSelectedDoc,
		isEditing, setIsEditing, editedContent, setEditedContent,
		linkedTasks, showSpecsOnly, setShowSpecsOnly,
		linkedTasksExpanded, setLinkedTasksExpanded,
		loadDocs, currentFolder, navigateToFolder,
	} = docsContext;

	const knowledgeScope = hub?.knowledgeScope ?? { kind: "project" as const, projectId: "" };
	const isCrossProject =
		knowledgeScope.kind !== "project" ||
		(Boolean(hub) && !knowledgeScope.projectId && !hub?.activeProjectId);
	const crossKnowledgeKind: HubKnowledgeKind =
		knowledgeScope.kind !== "project" ? knowledgeScope.kind : "all";
	const visibleProjects = useMemo(
		() => selectVisibleSidebarProjects(hub?.summary?.projects ?? [], true),
		[hub?.summary?.projects],
	);
	const defaultTargetProjectId = useMemo(
		() => resolveDefaultTargetProjectId(hub?.summary?.projects ?? [], hub?.activeProjectId),
		[hub?.summary?.projects, hub?.activeProjectId],
	);

	// Cross-project Knowledge Library state
	const [knowledgeItems, setKnowledgeItems] = useState<HubKnowledgeItem[]>([]);
	const [knowledgeCounts, setKnowledgeCounts] = useState<HubKnowledgeResponse["counts"]>({
		all: 0,
		docs: 0,
		specs: 0,
		decisions: 0,
		memory: 0,
	});
	const [knowledgeLoading, setKnowledgeLoading] = useState(false);
	const [knowledgeError, setKnowledgeError] = useState<string | null>(null);
	const [knowledgeSearch, setKnowledgeSearch] = useState("");
	const debouncedKnowledgeSearch = useDebouncedValue(knowledgeSearch.trim(), 200);
	const [knowledgeProjectFilter, setKnowledgeProjectFilter] = useState(ALL_KNOWLEDGE_PROJECTS);
	const [knowledgeRefreshTick, setKnowledgeRefreshTick] = useState(0);
	const knowledgeFetchGenRef = useRef(0);

	// Cross-project opened doc viewer state
	const [viewingCrossDoc, setViewingCrossDoc] = useState<{
		doc: Doc;
		projectId: string;
		projectName: string;
	} | null>(null);
	const [viewingCrossLoading, setViewingCrossLoading] = useState(false);
	const crossDocFetchGenRef = useRef(0);

	// Cross-project task sheet opened from a cross-project Spec's inspector or markdown links
	const [crossTaskSheet, setCrossTaskSheet] = useState<{
		task: Task;
		projectId: string;
		projectName?: string;
	} | null>(null);

	const [saving, setSaving] = useState(false);
	// A failed save shows its server message next to what was being saved,
	// e.g. a change that arrived through store sync after this version was read.
	const [saveError, setSaveError] = useState<string | null>(null);
	const [metaError, setMetaError] = useState<{ field: "title" | "description" | "tags"; message: string } | null>(null);
	const [showCreateView, setShowCreateView] = useState(false);
	const [pathCopied, setPathCopied] = useState(false);
	const [previewTaskId, setPreviewTaskId] = useState<string | null>(null);
	const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
	const [docSearchQuery, setDocSearchQuery] = useState("");
	const [lineHighlight, setLineHighlight] = useState<{ start: number; end: number } | null>(null);
	const [wideMode, setWideMode] = useState(() => localStorage.getItem("docs-wide-mode") === "true");
	const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("docs-sidebar-collapsed") === "true");
	const [specInspectorOpen, setSpecInspectorOpen] = useState(() => localStorage.getItem("docs-spec-inspector-open") !== "false");
	const [historyOpen, setHistoryOpen] = useState(false);
	const [metaTitle, setMetaTitle] = useState("");
	const [metaDescription, setMetaDescription] = useState("");
	const [metaTags, setMetaTags] = useState("");
	const [navFilter, setNavFilterState] = useState<DocsNavFilter>(() => (showSpecsOnly ? "specs" : "all"));
	const setNavFilter = (filter: DocsNavFilter) => {
		setNavFilterState(filter);
		setShowSpecsOnly(filter === "specs");
	};

	const activeDoc = isCrossProject ? (viewingCrossDoc?.doc ?? null) : selectedDoc;
	const activeDocProjectId = isCrossProject
		? viewingCrossDoc?.projectId
		: (hub?.activeProjectId ?? undefined);
	const activeDocProjectName = isCrossProject
		? viewingCrossDoc?.projectName
		: hub?.activeProject?.name;
	const activeBodyLoading = isCrossProject ? viewingCrossLoading : bodyLoading;
	const isActiveSpec = isSpecDocument(activeDoc);

	const triggerKnowledgeRefresh = useCallback(() => {
		setKnowledgeRefreshTick((tick) => tick + 1);
	}, []);

	// Reset cross-project viewer when scope switches
	useEffect(() => {
		setViewingCrossDoc(null);
		setIsEditing(false);
		setSaveError(null);
		setMetaError(null);
		if (!isCrossProject) {
			setKnowledgeProjectFilter(ALL_KNOWLEDGE_PROJECTS);
			setKnowledgeSearch("");
		}
	}, [knowledgeScope.kind, isCrossProject, setIsEditing]);

	// Load cross-project Knowledge Library items
	useEffect(() => {
		if (!isCrossProject) return;
		const controller = new AbortController();
		const gen = ++knowledgeFetchGenRef.current;
		setKnowledgeLoading(true);
		setKnowledgeError(null);

		hubApi
			.getKnowledge({
				kind: crossKnowledgeKind,
				project: knowledgeProjectFilter === ALL_KNOWLEDGE_PROJECTS ? undefined : knowledgeProjectFilter,
				q: debouncedKnowledgeSearch || undefined,
				signal: controller.signal,
			})
			.then((res) => {
				if (knowledgeFetchGenRef.current !== gen) return;
				const filteredItems = res.items.filter((item) => item.kind !== "decision");
				const decisionCount = res.counts.decisions ?? 0;
				setKnowledgeItems(filteredItems);
				setKnowledgeCounts({
					...res.counts,
					all: Math.max(0, (res.counts.all ?? 0) - decisionCount),
					decisions: 0,
				});
				setKnowledgeError(null);
			})
			.catch((err) => {
				if (err instanceof DOMException && err.name === "AbortError") return;
				if (knowledgeFetchGenRef.current !== gen) return;
				setKnowledgeError(err instanceof Error ? err.message : "Failed to load knowledge items");
			})
			.finally(() => {
				if (knowledgeFetchGenRef.current === gen) setKnowledgeLoading(false);
			});

		return () => controller.abort();
	}, [isCrossProject, crossKnowledgeKind, knowledgeProjectFilter, debouncedKnowledgeSearch, knowledgeRefreshTick]);

	useSSEEvent("docs:updated", () => {
		if (isCrossProject) triggerKnowledgeRefresh();
	}, [isCrossProject, triggerKnowledgeRefresh]);
	useSSEEvent("docs:refresh", () => {
		if (isCrossProject) triggerKnowledgeRefresh();
	}, [isCrossProject, triggerKnowledgeRefresh]);
	useSSEEvent("hub:refresh", () => {
		if (isCrossProject) triggerKnowledgeRefresh();
	}, [isCrossProject, triggerKnowledgeRefresh]);

	const openCrossProjectDoc = useCallback(async (docPath: string, projectId: string, projectName: string) => {
		const gen = ++crossDocFetchGenRef.current;
		setViewingCrossLoading(true);
		setIsEditing(false);
		setSaveError(null);
		setMetaError(null);
		try {
			const fetched = await api.getDoc(normalizePathForAPI(docPath), projectId);
			if (crossDocFetchGenRef.current !== gen) return;
			if (!fetched) {
				toast.error("Document not found", { description: `${docPath} (${projectName})` });
				return;
			}
			setViewingCrossDoc({
				doc: normalizeFetchedDoc(fetched, docPath),
				projectId,
				projectName,
			});
		} catch (err) {
			if (crossDocFetchGenRef.current !== gen) return;
			toast.error("Failed to open document", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			if (crossDocFetchGenRef.current === gen) setViewingCrossLoading(false);
		}
	}, [setIsEditing]);

	const handleKnowledgeItemClick = useCallback(
		async (item: HubKnowledgeItem) => {
			if (item.kind === "doc" || item.kind === "spec") {
				await openCrossProjectDoc(item.path ?? item.id, item.projectId, item.projectName);
				return;
			}
			if (item.projectId && item.projectId !== "global" && item.projectId !== hub?.activeProjectId) {
				try {
					await hub?.switchProject(item.projectId);
				} catch (err) {
					toast.error("Failed to switch project", {
						description: err instanceof Error ? err.message : String(err),
					});
					return;
				}
			}
			if (item.kind === "memory") {
				void navigateTo("/memory");
			}
		},
		[openCrossProjectDoc, hub],
	);

	const handleInspectorTaskClick = useCallback(
		(taskId: string, projectId?: string) => {
			if (projectId && projectId !== hub?.activeProjectId) {
				api
					.getTask(taskId, { projectId })
					.then((task) => {
						setCrossTaskSheet({ task, projectId, projectName: activeDocProjectName });
					})
					.catch((err) => {
						toast.error("Failed to open task", {
							description: err instanceof Error ? err.message : String(err),
						});
					});
				return;
			}
			openTask(taskId);
		},
		[hub?.activeProjectId, activeDocProjectName, openTask],
	);

	// Previous / next follow the sidebar's reading order: each folder's own docs, then its subfolders.
	const readingOrder = useMemo(
		() => buildDocsSections(docs).flatMap((section) => [...(section.pages ?? []), ...(section.categories ?? []).flatMap((category) => category.pages)]),
		[docs],
	);
	const pager = useMemo(() => {
		if (!selectedDoc) return { prev: null, next: null };
		const id = toDisplayPath(selectedDoc.path).replace(/^\/+/, "");
		const index = readingOrder.findIndex((page) => page.id === id);
		if (index < 0) return { prev: null, next: null };
		const link = (i: number) => {
			const page = readingOrder[i];
			return page ? { href: page.href, title: page.label } : null;
		};
		return { prev: link(index - 1), next: link(index + 1) };
	}, [readingOrder, selectedDoc]);

	// One layout for the whole Docs area: with no doc in the URL (/docs, or a folder path), open a
	// doc instead of a separate library page. A folder opens its first doc; otherwise the root
	// README, otherwise the first doc in reading order.
	const defaultDocHref = useMemo(() => {
		if (readingOrder.length === 0) return null;
		const folder = currentFolder?.replace(/^\/+|\/+$/g, "");
		const inFolder = folder ? readingOrder.find((page) => page.id.startsWith(`${folder}/`)) : undefined;
		const readme = readingOrder.find((page) => /^readme(\.md)?$/i.test(page.id));
		return (inFolder ?? readme ?? readingOrder[0])?.href ?? null;
	}, [readingOrder, currentFolder]);

	const markdownPreviewRef = useRef<HTMLDivElement>(null);
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const scrollPositions = useRef<Map<string, number>>(new Map());
	const scrollAnimationRef = useRef<number | null>(null);
	const lineHighlightRef = useRef<HTMLDivElement>(null);
	const docViewerRef = useRef<HTMLDivElement>(null);

	// Annotation context
	const annotationCtx = useAnnotationContext();

	// --- Scroll helpers ---
	const scrollToHeading = useCallback((headingId: string, behavior: ScrollBehavior = "smooth") => {
		const container = scrollContainerRef.current;
		if (!container) return false;
		const viewport = container.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]") || container;
		const escapedHeadingId = CSS.escape(headingId);
		const heading =
			viewport.querySelector<HTMLElement>(`#${escapedHeadingId}`) ||
			viewport.querySelector<HTMLElement>(`[data-heading-slug="${escapedHeadingId}"]`) ||
			viewport.querySelector<HTMLElement>(`[id$="-${escapedHeadingId}"]`);
		if (!heading) return false;

		const viewportRect = viewport.getBoundingClientRect();
		const headingRect = heading.getBoundingClientRect();
		const targetTop = viewport.scrollTop + (headingRect.top - viewportRect.top) - 20;

		if (scrollAnimationRef.current !== null) {
			window.cancelAnimationFrame(scrollAnimationRef.current);
			scrollAnimationRef.current = null;
		}

		if (behavior === "auto") {
			viewport.scrollTop = targetTop;
			return true;
		}

		const startTop = viewport.scrollTop;
		const distance = targetTop - startTop;
		const duration = 280;
		const startTime = performance.now();
		const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

		const animate = (now: number) => {
			const progress = Math.min((now - startTime) / duration, 1);
			viewport.scrollTop = startTop + distance * ease(progress);
			if (progress < 1) {
				scrollAnimationRef.current = window.requestAnimationFrame(animate);
			} else {
				scrollAnimationRef.current = null;
			}
		};
		scrollAnimationRef.current = window.requestAnimationFrame(animate);
		return true;
	}, []);

	const updateSectionHash = useCallback((headingId: string | null) => {
		const hash = headingId ? `#${encodeURIComponent(headingId)}` : "";
		window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${hash}`);
	}, []);

	const navigateToHeading = useCallback((headingId: string, behavior: ScrollBehavior = "smooth") => {
		if (scrollToHeading(headingId, behavior)) updateSectionHash(headingId);
	}, [scrollToHeading, updateSectionHash]);

	// --- Effects ---
	useEffect(() => { localStorage.setItem("docs-wide-mode", String(wideMode)); }, [wideMode]);
	useEffect(() => { localStorage.setItem("docs-sidebar-collapsed", String(sidebarCollapsed)); }, [sidebarCollapsed]);
	useEffect(() => { localStorage.setItem("docs-spec-inspector-open", String(specInspectorOpen)); }, [specInspectorOpen]);

	useEffect(() => {
		if (activeDoc) {
			setMetaTitle(activeDoc.metadata.title || "");
			setMetaDescription(activeDoc.metadata.description || "");
			setMetaTags(activeDoc.metadata.tags?.join(", ") || "");
		}
	}, [activeDoc?.path, activeDocProjectId]);

	const handleSaveMetadata = async (field: "title" | "description" | "tags") => {
		if (!activeDoc || activeDoc.isImported) return;
		const updates: { title?: string; description?: string; tags?: string[] } = {};
		if (field === "title" && metaTitle !== (activeDoc.metadata.title || "")) updates.title = metaTitle;
		else if (field === "description" && metaDescription !== (activeDoc.metadata.description || "")) updates.description = metaDescription;
		else if (field === "tags") {
			const newTags = metaTags.split(",").map(t => t.trim()).filter(t => t);
			if (JSON.stringify(newTags) !== JSON.stringify(activeDoc.metadata.tags || [])) updates.tags = newTags;
		}
		if (Object.keys(updates).length === 0) return;
		try {
			const updated = await updateDoc(
				normalizePathForAPI(activeDoc.path),
				{ ...updates, expectedHash: activeDoc.canonicalHash },
				isCrossProject ? activeDocProjectId : undefined,
			);
			setMetaError(null);
			if (isCrossProject && viewingCrossDoc) {
				setViewingCrossDoc({
					...viewingCrossDoc,
					doc: normalizeFetchedDoc(updated, activeDoc.path),
				});
				triggerKnowledgeRefresh();
			} else {
				loadDocs();
			}
			void hub?.refreshSummary();
		} catch (err) {
			console.error("Failed to save metadata:", err);
			setMetaError({ field, message: err instanceof Error ? err.message : String(err) });
			setMetaTitle(activeDoc.metadata.title || "");
			setMetaDescription(activeDoc.metadata.description || "");
			setMetaTags(activeDoc.metadata.tags?.join(", ") || "");
		}
	};

	// URL params
	useEffect(() => {
		if ((location.search as Record<string, unknown>).create === true || (location.search as Record<string, unknown>).create === "true") {
			setShowCreateView(true);
			navigateTo("/docs", { replace: true });
		}
	}, [(location.search as Record<string, unknown>).create]);

	useEffect(() => {
		const rawSearch = String(location.searchStr || "");
		const params = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch : `?${rawSearch}`);
		const lParam = params.get("L");
		if (!lParam) {
			setLineHighlight(null);
			return;
		}
		const rangeMatch = lParam.match(/^(\d+)-(\d+)$/);
		if (rangeMatch && rangeMatch[1] && rangeMatch[2]) {
			setLineHighlight({ start: +rangeMatch[1], end: +rangeMatch[2] });
		} else {
			const line = parseInt(lParam, 10);
			setLineHighlight(!isNaN(line) ? { start: line, end: line } : null);
		}
	}, [location.searchStr]);

	useEffect(() => {
		if (lineHighlight && lineHighlightRef.current) {
			requestAnimationFrame(() => lineHighlightRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
		}
	}, [lineHighlight]);

	// Scroll position restore
	useEffect(() => {
		if (selectedDoc && scrollContainerRef.current) {
			const activeHash = decodeURIComponent(window.location.hash.replace(/^#/, ""));
			const rawSearch = String(location.searchStr || "");
			const params = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch : `?${rawSearch}`);
			if (activeHash || params.has("L")) return;
			const saved = scrollPositions.current.get(selectedDoc.path) || 0;
			requestAnimationFrame(() => { if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = saved; });
		}
	}, [location.searchStr, selectedDoc?.path]);

	useEffect(() => {
		if (!selectedDoc) return;
		const id = decodeURIComponent(String(location.hash || "").replace(/^#/, ""));
		if (id) {
			window.setTimeout(() => scrollToHeading(id, "auto"), 80);
		}
	}, [location.hash, scrollToHeading, selectedDoc?.path]);

	useEffect(() => {
		const applyHash = () => {
			const id = decodeURIComponent(window.location.hash.replace(/^#/, ""));
			if (id) window.setTimeout(() => scrollToHeading(id, "auto"), 80);
		};
		window.addEventListener("hashchange", applyHash);
		return () => window.removeEventListener("hashchange", applyHash);
	}, [scrollToHeading]);

	useEffect(() => () => { if (scrollAnimationRef.current !== null) window.cancelAnimationFrame(scrollAnimationRef.current); }, []);

	// Handle markdown link clicks
	useEffect(() => {
		const handleLinkClick = (e: MouseEvent) => {
			let target = e.target as HTMLElement;
			while (target && target.tagName !== "A" && target !== markdownPreviewRef.current) {
				target = target.parentElement as HTMLElement;
			}
			if (target && target.tagName === "A") {
				const href = (target as HTMLAnchorElement).getAttribute("href");
				if (href?.startsWith("#")) {
					e.preventDefault();
					navigateToHeading(decodeURIComponent(href.slice(1)));
					return;
				}
				if (href && /^@?task-[\w.-]+(.md)?$/.test(href)) {
					e.preventDefault();
					const taskId = href.replace(/^@/, "").replace(/^task-/, "").replace(".md", "");
					handleInspectorTaskClick(taskId, isCrossProject ? activeDocProjectId : undefined);
					return;
				}
				if (href?.startsWith("@doc/")) {
					e.preventDefault();
					const targetPath = `${href.replace("@doc/", "")}.md`;
					if (isCrossProject && viewingCrossDoc) {
						void openCrossProjectDoc(targetPath, viewingCrossDoc.projectId, viewingCrossDoc.projectName);
					} else {
						navigateTo(`/docs/${targetPath}`);
					}
					return;
				}
				if (href && (href.endsWith(".md") || href.includes(".md#"))) {
					e.preventDefault();
					const normalized = href.replace(/^\.\//, "").replace(/^\//, "");
					const [docPath, hashPart] = normalized.split("#");
					if (isCrossProject && viewingCrossDoc) {
						void openCrossProjectDoc(docPath ?? normalized, viewingCrossDoc.projectId, viewingCrossDoc.projectName).then(() => {
							if (hashPart) window.setTimeout(() => navigateToHeading(decodeURIComponent(hashPart), "auto"), 80);
						});
					} else {
						void navigateTo(`/docs/${docPath ?? normalized}`).then(() => {
							if (hashPart) window.setTimeout(() => navigateToHeading(decodeURIComponent(hashPart), "auto"), 80);
						});
					}
				}
			}
		};
		const el = markdownPreviewRef.current;
		if (el) { el.addEventListener("click", handleLinkClick); return () => el.removeEventListener("click", handleLinkClick); }
	}, [docs, navigateToHeading, handleInspectorTaskClick, isCrossProject, activeDocProjectId, viewingCrossDoc, openCrossProjectDoc, activeDoc]);

	// --- Handlers ---
	const handleEdit = () => { if (activeDoc) { setEditedContent(activeDoc.content); setIsEditing(true); } };
	const handleCopyPath = () => {
		if (activeDoc) {
			void writeClipboard(`@doc/${toDisplayPath(activeDoc.path).replace(/\.md$/, "")}`)
				.then(() => {
					setPathCopied(true);
					setTimeout(() => setPathCopied(false), 2000);
				})
				.catch(() => {});
		}
	};
	const handleSave = async () => {
		if (!activeDoc) return;
		setSaving(true);
		try {
			const updated = await updateDoc(
				normalizePathForAPI(activeDoc.path),
				{ content: editedContent, expectedHash: activeDoc.canonicalHash },
				isCrossProject ? activeDocProjectId : undefined,
			);
			setSaveError(null);
			if (isCrossProject && viewingCrossDoc) {
				setViewingCrossDoc({
					...viewingCrossDoc,
					doc: normalizeFetchedDoc(updated, activeDoc.path),
				});
				triggerKnowledgeRefresh();
			} else {
				loadDocs();
			}
			void hub?.refreshSummary();
			setIsEditing(false);
		}
		catch (err) {
			console.error("Failed to save doc:", err);
			setSaveError(err instanceof Error ? err.message : String(err));
		}
		finally { setSaving(false); }
	};
	const handleToggleSpecCriterion = useCallback(
		async (index: number, nextChecked: boolean) => {
			if (!activeDoc || activeDoc.isImported || !activeDoc.content) return;
			const nextContent = toggleSpecAcceptanceCriterion(activeDoc.content, index, nextChecked);
			if (nextContent === activeDoc.content) return;
			try {
				const updated = await updateDoc(
					normalizePathForAPI(activeDoc.path),
					{ content: nextContent, expectedHash: activeDoc.canonicalHash },
					isCrossProject ? activeDocProjectId : undefined,
				);
				if (isCrossProject && viewingCrossDoc) {
					setViewingCrossDoc({
						...viewingCrossDoc,
						doc: normalizeFetchedDoc(updated, activeDoc.path),
					});
					triggerKnowledgeRefresh();
				} else {
					setSelectedDoc(normalizeFetchedDoc(updated, activeDoc.path));
					loadDocs();
				}
				void hub?.refreshSummary();
			} catch (err) {
				toast.error("Could not update acceptance criterion", {
					description: err instanceof Error ? err.message : String(err),
				});
			}
		},
		[activeDoc, isCrossProject, activeDocProjectId, viewingCrossDoc, triggerKnowledgeRefresh, loadDocs, hub],
	);

	const liveSpecWorker = useMemo(() => {
		if (!activeDoc || !isActiveSpec || !workers) return null;
		const activeNorm = normalizeSpecPath(activeDoc.path);
		if (!activeNorm) return null;
		return (
			workers.workers.find(
				(w) =>
					(w.state === "running" || w.state === "waiting_approval") &&
					w.specPath &&
					normalizeSpecPath(w.specPath) === activeNorm &&
					(!activeDocProjectId || w.projectId === activeDocProjectId),
			) ?? null
		);
	}, [activeDoc, isActiveSpec, workers, activeDocProjectId]);

	const handleCancel = () => { setIsEditing(false); setEditedContent(""); setSaveError(null); };
	const openCreateView = () => { setViewingCrossDoc(null); setShowCreateView(true); setMobileSidebarOpen(false); };
	const dismissLineHighlight = () => {
		setLineHighlight(null);
		window.history.replaceState(window.history.state, "", window.location.pathname + window.location.hash);
	};

	// Annotation handler
	const handleAnnotate = useCallback(
		(selectedText: string, type: "comment" | "replace" | "delete", content: string, contextBefore: string, contextAfter: string, startLine: number, startChar: number, endLine: number, endChar: number) => {
			if (!activeDoc) return;
			const docPath = toDisplayPath(activeDoc.path).replace(/\.md$/, "");
			annotationCtx.add(docPath, selectedText, type, content, contextBefore, contextAfter, startLine, startChar, endLine, endChar);
		},
		[activeDoc, annotationCtx],
	);

	const currentDocPath = activeDoc ? toDisplayPath(activeDoc.path).replace(/\.md$/, "") : "";
	const currentDocAnnotations = activeDoc ? annotationCtx.getByDoc(currentDocPath) : [];

	const sidebarContent = (
		<>
		<DocsNavSidebar
			docs={docs}
			selectedDocPath={selectedDoc?.path}
			filter={navFilter}
			onFilterChange={setNavFilter}
			searchQuery={docSearchQuery}
			onSearchQueryChange={setDocSearchQuery}
			onCreateDoc={openCreateView}
			onItemSelect={() => {
				setShowCreateView(false);
				setMobileSidebarOpen(false);
			}}
		/>
		{walking && !loading && (
			<div className="flex flex-col gap-2 px-3 pb-3" role="status" aria-busy="true" aria-label="Loading more docs">
				{[78, 64, 88].map((w, i) => (
					<Skeleton key={i} className="h-4" style={{ width: `${w}%` }} />
				))}
			</div>
		)}
		</>
	);

	const docReference = activeDoc ? `@doc/${toDisplayPath(activeDoc.path).replace(/\.md$/, "")}` : "";
	const breadcrumb = activeDoc
		? [
				...(isCrossProject && viewingCrossDoc
					? [
							{
								label: knowledgeScopeTitle(crossKnowledgeKind),
								onClick: () => setViewingCrossDoc(null),
							},
							{ label: viewingCrossDoc.projectName },
						]
					: [{ label: "Docs", onClick: () => navigateToFolder(null) }]),
				...toDisplayPath(activeDoc.path)
					.replace(/^\/+/, "")
					.split("/")
					.slice(0, -1)
					.map((segment, index, segments) => ({
						label: segment,
						...(isCrossProject ? {} : { onClick: () => navigateToFolder(segments.slice(0, index + 1).join("/")) }),
					})),
				{ label: activeDoc.metadata.title || "Untitled" },
			]
		: [];

	const opensDefaultDoc = !isCrossProject && !loading && !error && !selectedDoc && !showCreateView && Boolean(defaultDocHref);
	useEffect(() => {
		if (opensDefaultDoc && defaultDocHref) void navigateTo(defaultDocHref, { replace: true });
	}, [opensDefaultDoc, defaultDocHref]);

	const knowledgeProjectCount =
		knowledgeProjectFilter !== ALL_KNOWLEDGE_PROJECTS
			? 1
			: (hub?.summary?.totals.visibleProjects ?? visibleProjects.length);

	const showSpecInspector = Boolean(activeDoc && isActiveSpec && !isEditing && specInspectorOpen);

	return (
		<div className="h-full flex overflow-hidden bg-background">
			{!isCrossProject && !sidebarCollapsed && (
				<aside aria-label="Docs library" className="hidden w-[272px] shrink-0 border-r border-border/55 lg:flex">
					<div className="flex h-full w-full flex-col pt-4 pb-3 pl-3">{sidebarContent}</div>
				</aside>
			)}

			<div className="min-w-0 flex-1 flex flex-col overflow-hidden">
				{!isCrossProject && (
					<Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
						<SheetContent side="left" className="w-[88vw] max-w-none p-0 sm:max-w-sm">
							<div className="flex h-full flex-col">
								<div className="border-b border-border/55 px-4 py-3"><SheetTitle>Browse docs</SheetTitle></div>
								<div className="flex min-h-0 flex-1 flex-col pt-4 pb-3 pl-3">{sidebarContent}</div>
							</div>
						</SheetContent>
					</Sheet>
				)}

				{showCreateView ? (
					<DocsCreateView
						currentFolder={isCrossProject ? (crossKnowledgeKind === "specs" ? "specs" : null) : currentFolder}
						defaultTags={isCrossProject && crossKnowledgeKind === "specs" ? "spec" : ""}
						showProjectSelector={isCrossProject && visibleProjects.length > 0}
						projects={visibleProjects.map((project) => ({ id: project.id, name: project.name }))}
						defaultProjectId={defaultTargetProjectId}
						onClose={() => setShowCreateView(false)}
						onCreated={() => {
							setShowCreateView(false);
							setMobileSidebarOpen(false);
							if (isCrossProject) {
								triggerKnowledgeRefresh();
							} else {
								loadDocs();
							}
							void hub?.refreshSummary();
						}}
						onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
					/>
				) : activeDoc ? (
					<>
						{/* Toolbar */}
						<div className="flex h-12 shrink-0 items-center gap-1 border-b border-border/55 bg-background px-2 sm:px-4">
							{isCrossProject ? (
								<>
									<Button
										variant="ghost"
										size="sm"
										onClick={() => {
											setViewingCrossDoc(null);
											setIsEditing(false);
										}}
										className={toolbarButton}
									>
										<ArrowLeft className="size-4" />
										<span className="hidden sm:inline">Back</span>
									</Button>
									{activeDocProjectName && (
										<span
											data-testid="cross-doc-project-pill"
											className="inline-flex max-w-[140px] shrink-0 items-center gap-1 truncate rounded-md border border-border/60 bg-muted/45 px-2 py-0.5 text-[11.5px] font-medium text-muted-foreground"
										>
											<Folder className="size-3 shrink-0" aria-hidden="true" />
											<span className="truncate">{activeDocProjectName}</span>
										</span>
									)}
								</>
							) : (
								<>
									<Button variant="ghost" size="sm" onClick={() => setMobileSidebarOpen(true)} className={`${toolbarButton} lg:hidden`} aria-label="Browse docs">
										<Menu className="size-4" />
									</Button>
									<Button
										variant="ghost"
										size="sm"
										onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
										aria-pressed={sidebarCollapsed}
										aria-label={sidebarCollapsed ? "Show doc list" : "Hide doc list"}
										className={`${toolbarButton} hidden lg:inline-flex`}
										title={sidebarCollapsed ? "Show doc list" : "Hide doc list"}
									>
										{sidebarCollapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
									</Button>
								</>
							)}
							<button
								type="button"
								onClick={handleCopyPath}
								className="flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12px] text-muted-foreground outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
								title="Copy reference"
							>
								{pathCopied ? <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5 shrink-0" />}
								<span className="grid max-w-[200px] sm:max-w-[320px] lg:max-w-[420px]">
									<span className={cn("col-start-1 row-start-1 truncate font-mono", pathCopied && "invisible")}>{docReference}</span>
									<span aria-live="polite" className={cn("col-start-1 row-start-1 text-left text-emerald-700 dark:text-emerald-400", !pathCopied && "sr-only")}>
										{pathCopied ? "Copied" : ""}
									</span>
								</span>
							</button>
							<div className="flex-1" />
							{!isEditing && isActiveSpec && workers && (
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										workers.openLaunchDialog({
											projectId: activeDocProjectId ?? hub?.activeProjectId ?? undefined,
											specPath: activeDoc.path,
											specTitle: activeDoc.metadata.title || activeDoc.filename,
										});
									}}
									className="h-8 gap-1.5 border-border/60 text-xs font-medium"
									title="Run Spec with Worker"
								>
									<Play className="size-3.5" />
									<span className="hidden sm:inline">Run Spec</span>
								</Button>
							)}
							{!isEditing && isActiveSpec && (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => setSpecInspectorOpen((open) => !open)}
									aria-pressed={specInspectorOpen}
									aria-label={specInspectorOpen ? "Hide spec inspector" : "Show spec inspector"}
									className={cn(toolbarButton, "hidden lg:inline-flex", specInspectorOpen && "text-foreground")}
									title={specInspectorOpen ? "Hide spec inspector" : "Show spec inspector"}
								>
									{specInspectorOpen ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
									<span>Inspector</span>
								</Button>
							)}
							{!isEditing && (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => setWideMode(!wideMode)}
									aria-pressed={wideMode}
									aria-label={wideMode ? "Normal width" : "Full width"}
									className={`${toolbarButton} hidden md:inline-flex`}
									title={wideMode ? "Normal width" : "Full width"}
								>
									{wideMode ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
								</Button>
							)}
							{!isEditing && !isCrossProject && (
								<Button variant="ghost" size="sm" onClick={() => setHistoryOpen(true)} className={toolbarButton} title="Document history">
									<History className="size-4" /><span className="hidden sm:inline">History</span>
								</Button>
							)}
							{!isEditing ? (
								<Button size="sm" variant="outline" onClick={handleEdit} disabled={activeDoc.isImported || activeBodyLoading} className="ml-1 h-8 gap-1.5" title={activeDoc.isImported ? "Imported docs are read-only" : "Edit document"}>
									<Pencil className="size-3.5" /><span className="hidden sm:inline">Edit</span>
								</Button>
							) : (
								<>
									<Button size="sm" variant="outline" onClick={handleCancel} disabled={saving} className="h-8 gap-1.5">
										<X className="size-3.5" /><span className="hidden sm:inline">Cancel</span>
									</Button>
									<Button size="sm" onClick={handleSave} disabled={saving} className="ml-1 h-8 gap-1.5 sm:min-w-24">
										<Check className="size-3.5" /><span className="hidden sm:inline">{saving ? "Saving..." : "Save"}</span>
									</Button>
								</>
							)}
						</div>

						{isEditing ? (
							<div className="flex-1 min-h-0 overflow-hidden p-4 sm:p-6 flex flex-col gap-3">
								{saveError && (
									<div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-5 text-destructive">
										{saveError}
									</div>
								)}
								<div className="flex-1 min-h-0">
									<MDEditor markdown={editedContent} onChange={setEditedContent} placeholder="Write your documentation here..." height="100%" className="h-full" />
								</div>
							</div>
						) : (
							<div className="flex min-h-0 flex-1 overflow-hidden">
								<div className="flex-1 overflow-y-auto relative" ref={scrollContainerRef}>
									<div ref={docViewerRef} className="flex justify-center relative">
										<article key={`${activeDocProjectId ?? ""}:${activeDoc.path}`} className={`min-w-0 w-full px-5 sm:px-10 pt-8 pb-16 sm:pt-10 animate-kn-doc-in ${wideMode ? "max-w-[1080px]" : "max-w-[800px]"}`}>
											<DocsDocHeader
												selectedDoc={activeDoc}
												reference={docReference}
												breadcrumb={breadcrumb}
												prev={isCrossProject ? null : pager.prev}
												next={isCrossProject ? null : pager.next}
												pagerLinkAs={PagerLink}
												onOpenHistory={() => setHistoryOpen(true)}
												metaTitle={metaTitle} setMetaTitle={setMetaTitle}
												metaDescription={metaDescription} setMetaDescription={setMetaDescription}
												metaTags={metaTags} setMetaTags={setMetaTags}
												handleSaveMetadata={handleSaveMetadata}
												metaError={metaError}
												linkedTasks={isCrossProject ? [] : linkedTasks}
												linkedTasksExpanded={linkedTasksExpanded} setLinkedTasksExpanded={setLinkedTasksExpanded}
												openTask={(id) => handleInspectorTaskClick(id, isCrossProject ? activeDocProjectId : undefined)}
											/>
											{liveSpecWorker && (
												<div
													data-testid="spec-live-worker-banner"
													className="kn-stage-enter mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card px-4 py-3 shadow-[0_1px_2px_rgb(0_0_0/0.03)]"
												>
													<div className="flex min-w-0 items-center gap-2.5">
														<StatusDot
															state={liveSpecWorker.state === "waiting_approval" ? "blocked" : "busy"}
															tone={liveSpecWorker.state === "waiting_approval" ? "warning" : "success"}
															pulse
															label={false}
														/>
														<div className="min-w-0">
															<div className="flex items-center gap-2">
																<span className="truncate text-[13px] font-semibold text-foreground">
																	{formatWorkerTitle(liveSpecWorker)}
																</span>
																<Badge tone={liveSpecWorker.state === "waiting_approval" ? "warning" : "success"} size="sm">
																	{getAgentDisplayName(liveSpecWorker.agent, workers?.agents)}
																</Badge>
															</div>
															<p className="truncate text-[12px] text-muted-foreground">
																{liveSpecWorker.statusMessage || (liveSpecWorker.branch ? `Running in ${liveSpecWorker.branch}` : "Worker is executing this spec in an isolated worktree")}
															</p>
														</div>
													</div>
													<div className="flex shrink-0 items-center gap-1.5">
														<Button
															size="sm"
															variant="outline"
															onClick={() => navigateTo(`/agents?worker=${encodeURIComponent(liveSpecWorker.id)}`)}
															className="h-7 gap-1.5 text-xs"
														>
															<Terminal className="size-3.5" />
															Open live terminal
														</Button>
														{workers && (
															<Button
																size="sm"
																variant="ghost"
																onClick={() => void workers.stopWorker(liveSpecWorker.id)}
																className="h-7 gap-1 text-xs text-muted-foreground hover:text-destructive"
																title="Stop worker"
															>
																<Square className="size-3" />
															</Button>
														)}
													</div>
												</div>
											)}
											<div ref={markdownPreviewRef} className="prose-neutral dark:prose-invert relative">
												{activeBodyLoading && (
													<div className="space-y-3" role="status" aria-busy="true" aria-label="Loading document">
														{[92, 100, 84, 96, 60].map((w, i) => (
															<Skeleton key={i} className="h-4" style={{ width: `${w}%` }} />
														))}
													</div>
												)}
												<MDRenderWithHighlight
													ref={lineHighlightRef}
													content={activeDoc.content || ""}
													lineHighlight={lineHighlight}
													onDismissHighlight={lineHighlight ? dismissLineHighlight : undefined}
													onTaskLinkClick={(taskId) => {
														if (isCrossProject && activeDocProjectId) {
															handleInspectorTaskClick(taskId, activeDocProjectId);
														} else {
															setPreviewTaskId(taskId);
														}
													}}
													onDocLinkClick={(path) => {
														if (isCrossProject && viewingCrossDoc) {
															void openCrossProjectDoc(path, viewingCrossDoc.projectId, viewingCrossDoc.projectName);
														} else {
															navigateTo(`/docs/${path}`);
														}
													}}
													onHeadingAnchorClick={navigateToHeading}
													showHeadingAnchors
												/>
												{/* Annotation highlights */}
												<AnnotationHighlighter
													containerRef={markdownPreviewRef}
													annotations={currentDocAnnotations}
													docContent={activeDoc.content || ""}
													active={true}
													onEdit={(ann, changes) => {
														annotationCtx.update(ann.id, changes);
													}}
													onRemove={annotationCtx.remove}
												/>
												{/* Annotation selection toolbar */}
												<AnnotationSelectionToolbar
													containerRef={markdownPreviewRef}
													active={true}
													docContent={activeDoc.content || ""}
													onAnnotate={handleAnnotate}
												/>
											</div>
										</article>
										{!isEditing && !showSpecInspector && (
											<div className="w-60 shrink-0 pr-6 pt-10 max-xl:w-0 max-xl:p-0">
												<DocsTOC
													markdown={activeDoc.content || ""}
													scrollContainerRef={scrollContainerRef}
													onHeadingSelect={navigateToHeading}
													className="sticky top-10 hidden max-h-[calc(100dvh-9rem)] overflow-y-auto xl:flex"
												>
													{!isCrossProject && (
														<Suspense fallback={null}>
															<DocMiniGraph docPath={activeDoc.path} />
														</Suspense>
													)}
												</DocsTOC>
											</div>
										)}
										{/* Annotation bubble */}
										<AnnotationBubble
											containerRef={scrollContainerRef}
											onNavigateToDoc={(docPath) => {
												if (isCrossProject && viewingCrossDoc) {
													void openCrossProjectDoc(docPath, viewingCrossDoc.projectId, viewingCrossDoc.projectName);
												} else {
													navigateTo(`/docs/${docPath}`);
												}
											}}
										/>
									</div>
								</div>

								{/* Collapsible right-hand Spec Context Inspector */}
								{showSpecInspector && activeDoc && (
									<div className="hidden lg:flex h-full shrink-0">
										<SpecContextInspector
											doc={activeDoc}
											projectId={activeDocProjectId}
											projectName={activeDocProjectName}
											open={showSpecInspector}
											onClose={() => setSpecInspectorOpen(false)}
											onTaskClick={handleInspectorTaskClick}
											onToggleCriterion={activeDoc.isImported ? undefined : handleToggleSpecCriterion}
										/>
									</div>
								)}
							</div>
						)}
					</>
				) : isCrossProject ? (
					<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="cross-project-knowledge">
						{/* Cross-project Knowledge Library Header */}
						<div className="flex shrink-0 flex-col gap-3 border-b border-border/60 bg-background px-5 py-3.5 sm:px-6">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex min-w-0 items-baseline gap-2.5">
									<h1 className="truncate text-[16px] font-semibold tracking-tight text-foreground">
										{knowledgeScopeTitle(crossKnowledgeKind)}
									</h1>
									<span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">
										{knowledgeLoading && knowledgeItems.length === 0
											? "Loading..."
											: formatCrossProjectSubtitle(
													knowledgeItems.length,
													knowledgeProjectCount,
													"item",
													"items",
												)}
									</span>
								</div>
								<Button size="sm" onClick={openCreateView} className="h-8 shrink-0 gap-1.5 px-3 text-[13px] font-medium">
									<Plus className="size-3.5" /> New doc
								</Button>
							</div>

							{/* Single-row filter bar: search, kind pills, project filter */}
							<div className="flex flex-wrap items-center gap-2">
								<span className="w-full sm:w-64">
									<KnInput
										size="sm"
										type="search"
										icon={<Search className="size-3.5" />}
										placeholder="Search knowledge..."
										aria-label="Search knowledge"
										value={knowledgeSearch}
										onChange={(e) => setKnowledgeSearch(e.target.value)}
									/>
								</span>

								<div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Knowledge kind">
									{KNOWLEDGE_KIND_TABS.map((tab) => {
										const active = crossKnowledgeKind === tab.kind;
										const count = knowledgeCounts[tab.kind];
										return (
											<button
												key={tab.kind}
												type="button"
												role="tab"
												aria-selected={active}
												onClick={() => hub?.setKnowledgeScope({ kind: tab.kind })}
												className={cn(
													"inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) focus-visible:ring-2 focus-visible:ring-ring/50",
													active
														? "border-border bg-muted/70 text-foreground"
														: "border-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
												)}
											>
												<span>{tab.label}</span>
												<span className="text-[11px] tabular-nums text-muted-foreground">{count}</span>
											</button>
										);
									})}
								</div>

								{visibleProjects.length > 1 && (
									<div className="ml-auto">
										<KnSelect
											size="sm"
											aria-label="Filter knowledge by project"
											icon={<Folder className="size-3.5" />}
											value={knowledgeProjectFilter}
											onChange={(e) => setKnowledgeProjectFilter(e.target.value)}
											options={[
												{ value: ALL_KNOWLEDGE_PROJECTS, label: `All projects (${visibleProjects.length})` },
												...visibleProjects.map((project) => ({ value: project.id, label: project.name })),
											]}
											className="min-w-[156px]"
										/>
									</div>
								)}
							</div>
						</div>

						{/* Scannable Knowledge Library List */}
						<div className="kn-scroll-auto min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
							{viewingCrossLoading ? (
								<PageLoading label="Opening document" className="flex-1" />
							) : knowledgeError && knowledgeItems.length === 0 ? (
								<PageError description={knowledgeError} onRetry={triggerKnowledgeRefresh} className="flex-1" />
							) : knowledgeLoading && knowledgeItems.length === 0 ? (
								<div className="flex flex-col divide-y divide-border/60 rounded-xl border border-border/60 bg-card">
									{[0, 1, 2, 3, 4].map((idx) => (
										<div key={idx} className="flex flex-col gap-2 px-4 py-3">
											<Skeleton className="h-4 w-2/5" />
											<Skeleton className="h-3 w-3/5" />
										</div>
									))}
								</div>
							) : knowledgeItems.length === 0 ? (
								<div className="flex flex-1 items-center justify-center py-12">
									<NoResults
										title="No knowledge items found"
										description={
											debouncedKnowledgeSearch
												? "Try a different search term or switch kind filter."
												: "Create a new document to start capturing project knowledge."
										}
										action={
											<Button size="sm" onClick={openCreateView} className="h-8 gap-1.5">
												<Plus className="size-3.5" /> New doc
											</Button>
										}
									/>
								</div>
							) : (
								<div className="overflow-hidden rounded-xl border border-border/60 bg-card divide-y divide-border/60">
									{knowledgeItems.map((item) => {
										const meta = KNOWLEDGE_KIND_META[item.kind];
										const KindIcon = meta.icon;
										const monoRef = item.path || item.id;
										return (
											<button
												key={`${item.projectId}:${item.kind}:${item.path ?? item.id}`}
												type="button"
												onClick={() => void handleKnowledgeItemClick(item)}
												className="group flex w-full cursor-pointer items-start justify-between gap-4 px-4 py-3 text-left outline-none transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
											>
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-2">
														<Badge tone={meta.tone} size="sm" className="shrink-0 gap-1">
															<KindIcon className="size-3" aria-hidden="true" />
															{meta.label}
														</Badge>
														<span className="min-w-0 truncate text-[13.5px] font-medium text-foreground">
															{item.title}
														</span>
														{item.status && (
															<Badge variant="outline" size="sm" className="shrink-0 capitalize">
																{item.status}
															</Badge>
														)}
													</div>
													{item.description && (
														<p className="mt-1 line-clamp-1 text-[12.5px] text-muted-foreground">
															{item.description}
														</p>
													)}
													<div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
														<span
															data-testid="knowledge-item-project"
															className="inline-flex max-w-[132px] items-center gap-1 truncate rounded-md border border-border/60 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
														>
															<Folder className="size-2.5 shrink-0" aria-hidden="true" />
															<span className="truncate">{item.projectName}</span>
														</span>
														<span className="truncate font-mono text-[11px] text-muted-foreground/90">
															{monoRef}
														</span>
														{item.tags.slice(0, 3).map((tag) => (
															<span
																key={tag}
																className="rounded border border-border/50 px-1.5 py-0.5 text-[10.5px] text-muted-foreground"
															>
																{tag}
															</span>
														))}
													</div>
												</div>
												{item.updatedAt && (
													<time
														dateTime={item.updatedAt}
														className="shrink-0 pt-0.5 text-[11.5px] tabular-nums text-muted-foreground"
													>
														{formatKnowledgeDate(item.updatedAt)}
													</time>
												)}
											</button>
										);
									})}
								</div>
							)}
						</div>
					</div>
				) : error ? (
					<PageError description={error} onRetry={loadDocs} className="flex-1" />
				) : loading || opensDefaultDoc ? (
					<PageLoading label="Loading docs" className="flex-1" />
				) : (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
						<Button variant="ghost" size="sm" onClick={() => setMobileSidebarOpen(true)} className={`${toolbarButton} lg:hidden`} aria-label="Browse docs">
							<Menu className="size-4" />
						</Button>
						<NoResults
							title="No docs yet"
							description="Create the first doc in this project, or add one with `knowns doc create`."
							action={
								<Button size="sm" onClick={openCreateView} className="h-8 gap-1.5">
									<Pencil className="size-3.5" /> New doc
								</Button>
							}
						/>
					</div>
				)}
			</div>
			{!isCrossProject && selectedDoc && (
				<DocHistorySheet
					open={historyOpen}
					onOpenChange={setHistoryOpen}
					docPath={selectedDoc.path}
					docTitle={selectedDoc.metadata.title || selectedDoc.path}
					readOnly={selectedDoc.isImported}
					onRestored={() => {
						void loadDocs();
					}}
				/>
			)}
			<TaskPreviewDialog taskId={previewTaskId} open={!!previewTaskId} onOpenChange={(open) => { if (!open) setPreviewTaskId(null); }} />
			<TaskDetailSheet
				task={crossTaskSheet?.task ?? null}
				projectId={crossTaskSheet?.projectId}
				projectName={crossTaskSheet?.projectName}
				onClose={() => setCrossTaskSheet(null)}
				onUpdate={(updatedTask) => {
					setCrossTaskSheet((prev) => (prev ? { ...prev, task: updatedTask } : prev));
					void hub?.refreshSummary();
				}}
				onLifecycleChange={() => {
					void hub?.refreshSummary();
				}}
				onNavigateToTask={(nextId) => {
					if (crossTaskSheet) {
						handleInspectorTaskClick(nextId, crossTaskSheet.projectId);
					}
				}}
			/>
		</div>
	);
}
