import type { IntegrationInfo, IntegrationStatus, WorkspaceProject } from "@/ui/api/client";
import type { RecentProjectPayload } from "./desktop";

const STATUS_RANK: Record<IntegrationStatus, number> = {
	connected: 0,
	ready: 1,
	not_installed: 2,
};

/**
 * Sorts integrations so connected tools appear first, followed by detected/ready tools,
 * and finally not-installed tools, preserving original relative order inside each group.
 */
export function sortIntegrations(list: readonly IntegrationInfo[]): IntegrationInfo[] {
	return list
		.map((item, index) => ({ item, index }))
		.sort((a, b) => {
			const rankDiff = STATUS_RANK[a.item.status] - STATUS_RANK[b.item.status];
			if (rankDiff !== 0) return rankDiff;
			return a.index - b.index;
		})
		.map(({ item }) => item);
}

/**
 * Turns server or JSON parse errors from integration connect/disconnect into calm,
 * actionable messages with no stack traces.
 */
export function formatFriendlyIntegrationError(err: unknown, toolName?: string): string {
	const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
	const cleaned = raw.split("\n")[0]?.trim() || "";
	const lower = cleaned.toLowerCase();
	const target = toolName || "this AI tool";

	if (
		lower.includes("invalid json") ||
		lower.includes("malformed") ||
		lower.includes("unexpected token") ||
		lower.includes("json")
	) {
		return `The configuration file for ${target} contains invalid JSON. Fix the syntax in that file and try connecting again.`;
	}

	if (lower.includes("permission") || lower.includes("eacces") || lower.includes("eperm")) {
		return `Knowns does not have permission to update the configuration file for ${target}. Check file permissions and try again.`;
	}

	if (cleaned && !lower.includes("at ") && cleaned.length < 220) {
		return cleaned;
	}

	return `Could not update the configuration for ${target}. Check that the config file is readable and try again.`;
}

/**
 * Extracts a clean folder name from either POSIX or Windows paths.
 */
export function extractFolderName(folderPath: string): string {
	const trimmed = folderPath.trim().replace(/[\\/]+$/, "");
	if (!trimmed) return "this folder";
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] || trimmed;
}

const OPTIONAL_RUNTIME_PATTERNS = [
	"ollama",
	"qdrant",
	"docker",
	"lsp",
	"language server",
	"semantic",
	"embed",
];

/**
 * Returns true if a runtime service name corresponds to an optional dependency
 * (Ollama, Qdrant, Docker, LSP) whose absence must not trigger warnings in Simple Mode.
 */
export function isOptionalRuntimeService(serviceName: string): boolean {
	const lower = serviceName.toLowerCase();
	return OPTIONAL_RUNTIME_PATTERNS.some((pattern) => lower.includes(pattern));
}

export interface BlockedFolderCheck {
	blocked: boolean;
	message?: string;
}

function blockedMessage(label: string): BlockedFolderCheck {
	return {
		blocked: true,
		message: `This folder (${label}) is a system or top-level personal folder and cannot be initialized as a Knowns project. Choose or create a specific project subfolder instead.`,
	};
}

/**
 * Fast client-side pre-check mirroring the server's blocked system directory guardrail.
 * The server remains authoritative on POST /api/workspaces/init.
 */
export function checkBlockedSystemFolder(folderPath: string): BlockedFolderCheck {
	const raw = folderPath.trim();
	if (!raw) {
		return { blocked: false };
	}

	// Windows-style paths (drive roots, Windows system roots, user home/personal roots)
	if (/^[a-zA-Z]:[\\/]/.test(raw) || /^[a-zA-Z]:$/.test(raw)) {
		const win = raw.replace(/\//g, "\\").replace(/\\+$/, "");
		const lower = win.toLowerCase();
		if (/^[a-z]:$/.test(lower)) return blockedMessage(`${win}\\`);
		if (/^[a-z]:\\windows($|\\)/.test(lower)) return blockedMessage("Windows system folder");
		if (/^[a-z]:\\program files($|\\)/.test(lower)) return blockedMessage("Program Files");
		if (/^[a-z]:\\program files \(x86\)($|\\)/.test(lower)) return blockedMessage("Program Files (x86)");
		if (/^[a-z]:\\programdata($|\\)/.test(lower)) return blockedMessage("ProgramData");
		if (/^[a-z]:\\users$/.test(lower)) return blockedMessage("Users folder");
		if (/^[a-z]:\\users\\[^\\]+$/.test(lower)) return blockedMessage("your home folder");
		const personalMatch = lower.match(/^[a-z]:\\users\\[^\\]+\\(desktop|downloads|documents)$/);
		if (personalMatch?.[1]) {
			const folderLabel = personalMatch[1].charAt(0).toUpperCase() + personalMatch[1].slice(1);
			return blockedMessage(`your ${folderLabel} folder`);
		}
		return { blocked: false };
	}

	const normalized = raw.replace(/\/+$/, "") || "/";
	const lower = normalized.toLowerCase();

	if (normalized === "/") return blockedMessage("the root folder");
	if (normalized === "~") return blockedMessage("your home folder");

	const tildePersonal = lower.match(/^~\/(desktop|downloads|documents)$/);
	if (tildePersonal?.[1]) {
		const folderLabel = tildePersonal[1].charAt(0).toUpperCase() + tildePersonal[1].slice(1);
		return blockedMessage(`your ${folderLabel} folder`);
	}

	if (lower === "/users" || lower === "/home") return blockedMessage("the Users folder");
	if (/^\/(users|home)\/[^/]+$/.test(lower)) return blockedMessage("your home folder");

	const unixPersonal = lower.match(/^\/(users|home)\/[^/]+\/(desktop|downloads|documents)$/);
	if (unixPersonal?.[2]) {
		const folderLabel = unixPersonal[2].charAt(0).toUpperCase() + unixPersonal[2].slice(1);
		return blockedMessage(`your ${folderLabel} folder`);
	}

	const blockedSubtrees: [string, string][] = [
		["/applications", "Applications"],
		["/system", "System"],
		["/library", "Library"],
		["/usr", "/usr"],
		["/etc", "/etc"],
		["/private/etc", "/etc"],
		["/bin", "/bin"],
		["/sbin", "/sbin"],
	];
	for (const [prefix, label] of blockedSubtrees) {
		if (lower === prefix || lower.startsWith(`${prefix}/`)) {
			return blockedMessage(label);
		}
	}

	if (lower === "/var" || lower === "/private/var") return blockedMessage("/var");
	if (lower === "/tmp" || lower === "/private/tmp") return blockedMessage("/tmp");

	return { blocked: false };
}

/**
 * Returns true when `workspaceApi.switchByPath` failed because the folder does not
 * contain a `.knowns/` directory yet and can be offered for 1-click initialization.
 */
export function isNotInitializedSwitchError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
	const lower = msg.toLowerCase();
	return lower.includes("no .knowns") || lower.includes("not initialized");
}

/**
 * Prepares up to 5 recent projects for the Desktop tray menu, placing the active
 * project first and sorting the rest by most recently used.
 */
export function buildTrayRecentProjects(
	projects: readonly WorkspaceProject[],
	activeProjectPath?: string,
): RecentProjectPayload[] {
	const normalizedActive = activeProjectPath?.replace(/[\\/]+$/, "");
	return [...projects]
		.sort((a, b) => {
			const aActive = normalizedActive ? a.path.replace(/[\\/]+$/, "") === normalizedActive : false;
			const bActive = normalizedActive ? b.path.replace(/[\\/]+$/, "") === normalizedActive : false;
			if (aActive !== bActive) return aActive ? -1 : 1;
			return new Date(b.lastUsed).getTime() - new Date(a.lastUsed).getTime();
		})
		.slice(0, 5)
		.map((p) => ({
			id: p.id,
			name: p.name,
			path: p.path,
			active: normalizedActive ? p.path.replace(/[\\/]+$/, "") === normalizedActive : false,
		}));
}
