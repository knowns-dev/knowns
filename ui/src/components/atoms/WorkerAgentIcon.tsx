import { Terminal } from "lucide-react";
import { IntegrationIcon } from "./IntegrationIcon";
import { cn } from "@/ui/lib/utils";

interface WorkerAgentIconProps {
	agent: string;
	className?: string;
}

/** Brand vector icon for each supported local worker CLI harness. */
export function WorkerAgentIcon({ agent, className }: WorkerAgentIconProps) {
	const iconClass = cn("size-4 shrink-0", className);
	switch (agent) {
		case "claude":
		case "claude-code":
			return <IntegrationIcon id="claude-code" className={iconClass} />;
		case "claude-desktop":
			return <IntegrationIcon id="claude-desktop" className={iconClass} />;
		case "codex":
			return <IntegrationIcon id="codex" className={iconClass} />;
		case "agy":
		case "antigravity":
			return <IntegrationIcon id="antigravity" className={iconClass} />;
		case "opencode":
			return <IntegrationIcon id="opencode" className={iconClass} />;
		case "pi":
			return <IntegrationIcon id="pi" className={iconClass} />;
		case "kiro":
		case "kiro-cli":
			return <IntegrationIcon id="kiro" className={iconClass} />;
		case "grok":
		case "grok-cli":
			return <IntegrationIcon id="grok" className={iconClass} />;
		case "devin":
			return <IntegrationIcon id="devin" className={iconClass} />;
		case "cursor":
			return <IntegrationIcon id="cursor" className={iconClass} />;
		case "windsurf":
			return <IntegrationIcon id="windsurf" className={iconClass} />;
		default:
			return <Terminal className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
	}
}
