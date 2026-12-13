import { useEffect, useMemo, useState } from "react";
import { integrationsApi } from "@/ui/api/client";
import { OnboardingChecklist } from "@/ui/components/ui/knowns/blocks/onboarding/onboarding-checklist";
import { useUiMode } from "@/ui/contexts/UiModeContext";
import { useActivities } from "@/ui/hooks/useActivities";
import { navigateTo } from "../../lib/navigation";
import { onboardingSteps, readDismissed, STEP_ROUTES, writeDismissed } from "../../lib/onboarding";

interface OnboardingCardProps {
	tasks: number;
	/** Null while the doc inventory is still loading: nothing shows until the facts are known. */
	docs: number | null;
	semanticSearch: boolean;
}

/** First-run checklist for the Dashboard. Per-browser: "Dismiss" is remembered, "Remind me later" lasts the page view. */
export function OnboardingCard({ tasks, docs, semanticSearch }: OnboardingCardProps) {
	const { isSimpleMode } = useUiMode();
	const [dismissed, setDismissed] = useState(readDismissed);
	const [snoozed, setSnoozed] = useState(false);
	const [integrationConnected, setIntegrationConnected] = useState(false);
	const { rawActivities } = useActivities(50);
	const agentSeen = rawActivities.some((a) => (a.author ?? "").startsWith("mcp:"));

	useEffect(() => {
		if (!isSimpleMode || dismissed || snoozed || agentSeen) return;
		let cancelled = false;
		integrationsApi
			.list()
			.then((data) => {
				if (!cancelled && (data.integrations ?? []).some((tool) => tool.connected)) {
					setIntegrationConnected(true);
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [isSimpleMode, dismissed, snoozed, agentSeen]);

	const steps = useMemo(() => {
		const all = onboardingSteps(
			{ tasks, docs: docs ?? 0, agentSeen: agentSeen || (isSimpleMode && integrationConnected), semanticSearch },
			(id) => navigateTo(isSimpleMode && id === "agent" ? "/integrations" : STEP_ROUTES[id]),
		);
		if (!isSimpleMode) return all;
		// Simple Mode works out of the box with local keyword search: do not prompt for Ollama/Qdrant semantic search.
		return all
			.filter((step) => step.id !== "semantic")
			.map((step) =>
				step.id === "agent"
					? {
							...step,
							title: "Connect your AI tool",
							description: "Link Cursor, Claude, Codex, Antigravity, or Windsurf in one click.",
							cta: { label: "Open AI Connect", onClick: () => navigateTo("/integrations") },
							how: undefined,
						}
					: step,
			);
	}, [tasks, docs, agentSeen, integrationConnected, semanticSearch, isSimpleMode]);
	if (docs === null) return null;
	const allDone = steps.every((s) => s.done);
	// Once a project already has tasks, docs, and an agent/tool connected, don't block the Dashboard with a "You are all set" banner.
	if (allDone) return null;
	return (
		<OnboardingChecklist
			aria-label="Get started"
			title="Get started with Knowns"
			description={
				isSimpleMode
					? "Three quick steps to set up your project."
					: "Four steps to a project your agents can work in."
			}
			steps={steps}
			dismissed={dismissed || snoozed}
			onSnooze={allDone ? undefined : () => setSnoozed(true)}
			onDismiss={() => {
				writeDismissed();
				setDismissed(true);
			}}
			completeTitle="You are all set"
			completeDescription={
				isSimpleMode
					? "Your project has Tasks, docs, and a connected AI tool."
					: "Your project has Tasks, docs, an agent and semantic search."
			}
			className="mb-5"
		/>
	);
}
