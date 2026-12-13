import { Bot } from "lucide-react";
import type { ReactNode } from "react";
import { IntegrationIcon } from "@/ui/components/atoms/IntegrationIcon";
import { modelIcon } from "@/ui/lib/knowns/icons/model-icons";
import type { WorkedBy } from "@/ui/models/task";

const ClineIcon = () => (
	<svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true" className="size-full">
		<path d="M17.035 3.991c2.75 0 4.98 2.24 4.98 5.003v1.667l1.45 2.896a1.01 1.01 0 01-.002.909l-1.448 2.864v1.668c0 2.762-2.23 5.002-4.98 5.002H7.074c-2.751 0-4.98-2.24-4.98-5.002V17.33l-1.48-2.855a1.01 1.01 0 01-.003-.927l1.482-2.887V8.994c0-2.763 2.23-5.003 4.98-5.003h9.962zM8.265 9.6a2.274 2.274 0 00-2.274 2.274v4.042a2.274 2.274 0 004.547 0v-4.042A2.274 2.274 0 008.265 9.6zm7.326 0a2.274 2.274 0 00-2.274 2.274v4.042a2.274 2.274 0 104.548 0v-4.042A2.274 2.274 0 0015.59 9.6z" />
		<path d="M12.054 5.558a2.779 2.779 0 100-5.558 2.779 2.779 0 000 5.558z" />
	</svg>
);

const RooCodeIcon = () => (
	<svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true" className="size-full">
		<path d="M20.113 5.5l-.442 1.557a.157.157 0 01-.196.106l-7.414-2.157a.16.16 0 00-.143.028l-7.342 5.74a.159.159 0 01-.074.032l-4.37.656a.154.154 0 00-.132.162l.02.245c.005.078.071.14.152.141l5.074.128.058.002 3.75-1.953a.16.16 0 01.164.01l2.657 1.847a.152.152 0 01.066.125l-.023 2.45c0 .032.01.063.028.089l3.737 5.227c.03.04.077.065.129.065h1.182a.153.153 0 00.14-.224l-2.664-4.919a.15.15 0 01.005-.152l1.389-2.169a.156.156 0 01.062-.055l4.965-2.456a.16.16 0 01.158.01l1.418.921a.16.16 0 00.087.026h1.289c.125 0 .2-.136.13-.237l-3.578-5.29c-.074-.109-.246-.082-.282.044z" />
	</svg>
);

const CopilotIcon = () => (
	<svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true" className="size-full">
		<path d="M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z" />
	</svg>
);

const AmpIcon = () => (
	<svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true" className="size-full">
		<path d="M15.087 23.18L12.03 24l-2.097-7.823-5.738 5.738-2.251-2.251 5.718-5.719-7.769-2.082.82-3.057 11.294 3.08 3.08 11.295z" />
		<path d="M19.505 18.762l-3.057.82-2.564-9.573-9.572-2.564.819-3.057 11.295 3.079 3.08 11.295z" />
		<path d="M23.893 14.374l-3.057.82-2.565-9.572L8.7 3.057 9.52 0l11.295 3.08 3.079 11.294z" />
	</svg>
);

const ZedIcon = () => (
	<svg viewBox="0 0 24 24" fill="#084CCF" aria-hidden="true" className="size-full">
		<path d="M2.25 1.5a.75.75 0 0 0-.75.75v16.5H0V2.25A2.25 2.25 0 0 1 2.25 0h20.095c1.002 0 1.504 1.212.795 1.92L10.764 14.298h3.486V12.75h1.5v1.922a1.125 1.125 0 0 1-1.125 1.125H9.264l-2.578 2.578h11.689V9h1.5v9.375a1.5 1.5 0 0 1-1.5 1.5H5.185L2.562 22.5H21.75a.75.75 0 0 0 .75-.75V5.25H24v16.5A2.25 2.25 0 0 1 21.75 24H1.655C.653 24 .151 22.788.86 22.08L13.19 9.75H9.75v1.5h-1.5V9.375A1.125 1.125 0 0 1 9.375 8.25h5.314l2.625-2.625H5.625V15h-1.5V5.625a1.5 1.5 0 0 1 1.5-1.5h13.19L21.438 1.5z" />
	</svg>
);

/** Display name and logo for the MCP client slugs the server records in Task.workedBy (KN-4FQN0P). */
const AGENTS: Record<string, { name: string; icon: () => ReactNode | null }> = {
	"claude-code": { name: "Claude Code", icon: () => <IntegrationIcon id="claude-code" className="size-full" /> },
	claude: { name: "Claude", icon: () => modelIcon("claude") },
	codex: { name: "Codex", icon: () => <IntegrationIcon id="codex" className="size-full" /> },
	antigravity: { name: "Antigravity", icon: () => <IntegrationIcon id="antigravity" className="size-full" /> },
	agy: { name: "Antigravity", icon: () => <IntegrationIcon id="antigravity" className="size-full" /> },
	"gemini-cli": { name: "Gemini CLI", icon: () => modelIcon("gemini") },
	cursor: { name: "Cursor", icon: () => <IntegrationIcon id="cursor" className="size-full" /> },
	opencode: { name: "OpenCode", icon: () => <IntegrationIcon id="opencode" className="size-full" /> },
	windsurf: { name: "Windsurf", icon: () => <IntegrationIcon id="windsurf" className="size-full" /> },
	cline: { name: "Cline", icon: () => <ClineIcon /> },
	"roo-code": { name: "Roo Code", icon: () => <RooCodeIcon /> },
	copilot: { name: "GitHub Copilot", icon: () => <CopilotIcon /> },
	zed: { name: "Zed", icon: () => <ZedIcon /> },
	kiro: { name: "Kiro", icon: () => <IntegrationIcon id="kiro" className="size-full" /> },
	amp: { name: "Amp", icon: () => <AmpIcon /> },
	pi: { name: "Pi", icon: () => <IntegrationIcon id="pi" className="size-full" /> },
	grok: { name: "Grok Bot", icon: () => <IntegrationIcon id="grok" className="size-full" /> },
	devin: { name: "Devin", icon: () => <IntegrationIcon id="devin" className="size-full" /> },
};

const titleCase = (slug: string) => slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export function agentName(client: string): string {
	return AGENTS[client]?.name ?? titleCase(client);
}

/** The agent's logo, or a generic bot glyph for a client without one. */
export function agentIcon(client: string): ReactNode {
	return AGENTS[client]?.icon() ?? <Bot aria-hidden />;
}

/** "Claude Code", or "Claude Code 2.1" when the client sent a version. */
export function agentLabel(w: Pick<WorkedBy, "client" | "version">): string {
	return agentName(w.client);
}

/** Whole minutes since the claim, as "3m" / "2h 5m". */
export function agentSince(since: string, now = Date.now()): string {
	const mins = Math.max(0, Math.floor((now - new Date(since).getTime()) / 60000));
	if (mins < 1) return "just now";
	if (mins < 60) return `${mins}m`;
	const h = Math.floor(mins / 60);
	return mins % 60 === 0 ? `${h}h` : `${h}h ${mins % 60}m`;
}
