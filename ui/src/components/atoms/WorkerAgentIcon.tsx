import { Terminal } from "lucide-react";
import { IntegrationIcon } from "./IntegrationIcon";
import { cn } from "@/ui/lib/utils";

interface WorkerAgentIconProps {
	agent: string;
	className?: string;
}

/** Brand vector icon for each supported local worker CLI agent. */
export function WorkerAgentIcon({ agent, className }: WorkerAgentIconProps) {
	const iconClass = cn("size-4 shrink-0", className);
	switch (agent) {
		case "claude":
		case "claude-code":
			return <IntegrationIcon id="claude-code" className={iconClass} />;
		case "codex":
			return <IntegrationIcon id="codex" className={iconClass} />;
		case "agy":
		case "antigravity":
			return <IntegrationIcon id="antigravity" className={iconClass} />;
		default:
			return <Terminal className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
	}
}
