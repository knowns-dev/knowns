import { useEffect, useMemo, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Globe, Monitor, Search, Settings, SlidersHorizontal, Workflow } from "lucide-react";
import { SettingsLayout, type SettingsNavItem } from "@/ui/components/ui/knowns/blocks/settings/settings-layout";
import { useUiMode } from "@/ui/contexts/UiModeContext";
import { isDesktopApp } from "@/ui/lib/desktop";
import { AccessSection } from "./config/AccessSection";
import { AdvancedSection } from "./config/AdvancedSection";
import { DesktopSection } from "./config/DesktopSection";
import { GeneralSection } from "./config/GeneralSection";
import { SearchCodeSection } from "./config/SearchCodeSection";
import { useConfigDraft } from "./config/useConfigDraft";
import { WorkflowSection } from "./config/WorkflowSection";

type SectionId = "general" | "desktop" | "workflow" | "search-code" | "access" | "advanced";

const ALL_SECTIONS: SettingsNavItem[] = [
	{ id: "general", label: "General", icon: <Settings /> },
	{ id: "desktop", label: "Desktop App", icon: <Monitor /> },
	{ id: "workflow", label: "Workflow", icon: <Workflow /> },
	{ id: "search-code", label: "Search & Code", icon: <Search /> },
	{ id: "access", label: "Access", icon: <Globe /> },
	{ id: "advanced", label: "Advanced", icon: <SlidersHorizontal /> },
];

/** Older deep links (/config?category=code) still land on the right section. */
const CATEGORY_ALIASES: Record<string, SectionId> = { code: "search-code" };

function sectionFromCategory(category: unknown, isSimpleMode: boolean, desktop: boolean): SectionId {
	const value = typeof category === "string" ? category : "";
	const resolved = ALL_SECTIONS.some((section) => section.id === value)
		? (value as SectionId)
		: (CATEGORY_ALIASES[value] ?? "general");
	if (isSimpleMode && resolved === "search-code") return "advanced";
	if (!desktop && resolved === "desktop") return "general";
	return resolved;
}

/**
 * Project settings. Every control autosaves through PATCH /api/config (see useConfigDraft); the
 * layout's Save bar is not used. Keys with no control here stay valid in config.json.
 */
export default function ConfigPage() {
	const draft = useConfigDraft();
	const { isSimpleMode } = useUiMode();
	const desktop = isDesktopApp();
	const category = useRouterState({ select: (state) => (state.location.search as Record<string, unknown>).category });
	const sections = useMemo(
		() =>
			ALL_SECTIONS.filter((section) => {
				if (isSimpleMode && section.id === "search-code") return false;
				if (!desktop && section.id === "desktop") return false;
				return true;
			}),
		[isSimpleMode, desktop],
	);
	const [active, setActive] = useState<SectionId>(() => sectionFromCategory(category, isSimpleMode, desktop));

	// A link to /config?category=... while Settings is already open switches the section too.
	useEffect(() => {
		setActive(sectionFromCategory(category, isSimpleMode, desktop));
	}, [category, isSimpleMode, desktop]);

	// Keep the selected tab valid if the user switches from Pro Mode back to Simple Mode.
	useEffect(() => {
		if (isSimpleMode && active === "search-code") {
			setActive("advanced");
		}
	}, [isSimpleMode, active]);

	if (draft.loading) {
		return (
			<div className="flex h-64 items-center justify-center p-6">
				<div className="text-lg text-muted-foreground">Loading configuration...</div>
			</div>
		);
	}

	return (
		<div className="flex h-full min-w-0 flex-col overflow-hidden">
			<div className="mx-auto min-h-0 w-full min-w-0 max-w-5xl flex-1 overflow-y-auto px-4 py-5 sm:px-6">
				<SettingsLayout
					title="Settings"
					description={`Project ${draft.config.name || "Unknown"}. Changes save automatically.`}
					sections={sections}
					active={active}
					onActiveChange={(id) => setActive(id as SectionId)}
				>
					{active === "general" && <GeneralSection draft={draft} />}
					{active === "desktop" && desktop && <DesktopSection />}
					{active === "workflow" && <WorkflowSection draft={draft} />}
					{active === "search-code" && !isSimpleMode && <SearchCodeSection draft={draft} />}
					{active === "access" && <AccessSection />}
					{active === "advanced" && <AdvancedSection draft={draft} />}
				</SettingsLayout>
			</div>
		</div>
	);
}
