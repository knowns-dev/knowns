import { createBrowserHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import AppShell from "./AppShell";
import { DocsProvider } from "./contexts/DocsContext";
import { HubProvider } from "./contexts/HubContext";
import { WorkersProvider } from "./contexts/WorkersContext";

const EmptyRoute = () => null;

const rootRoute = createRootRoute({
	component: () => (
		<HubProvider>
			<DocsProvider>
				<WorkersProvider>
					<AppShell />
				</WorkersProvider>
			</DocsProvider>
		</HubProvider>
	),
});

const indexRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/",
	component: EmptyRoute,
});

const dashboardRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/dashboard",
	component: EmptyRoute,
});

const agentsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agents",
	component: EmptyRoute,
});

const inboxRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/inbox",
	component: EmptyRoute,
});

const welcomeRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/welcome",
	component: EmptyRoute,
});

const kanbanRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/kanban",
	component: EmptyRoute,
});

const kanbanTaskRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/kanban/$taskId",
	component: EmptyRoute,
});

const tasksRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/tasks",
	component: EmptyRoute,
});

const taskDetailRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/tasks/$taskId",
	component: EmptyRoute,
});

const docsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/docs",
	component: EmptyRoute,
});

const docsPathRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/docs/$",
	component: EmptyRoute,
});

const importsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/imports",
	component: EmptyRoute,
});

const graphRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/graph",
	component: EmptyRoute,
});


const memoryRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/memory",
	component: EmptyRoute,
});

const memoryReviewRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/memory/review",
	component: EmptyRoute,
});

const memoryHistoryRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/memory/history",
	component: EmptyRoute,
});

const memoryDetailRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/memory/$memoryId",
	component: EmptyRoute,
});

const decisionsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/decisions",
	component: EmptyRoute,
});

const decisionsReviewRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/decisions/review",
	component: EmptyRoute,
});

const decisionsHistoryRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/decisions/history",
	component: EmptyRoute,
});

const decisionDetailRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/decisions/$decisionId",
	component: EmptyRoute,
});

const auditRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/audit",
	component: EmptyRoute,
});

const contextRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/context",
	component: EmptyRoute,
});

const runtimeRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/runtime",
	component: EmptyRoute,
});

const integrationsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/integrations",
	component: EmptyRoute,
});

const configRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/config",
	component: EmptyRoute,
});

const fallbackRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/$",
	component: EmptyRoute,
});

const routeTree = rootRoute.addChildren([
	indexRoute,
	dashboardRoute,
	agentsRoute,
	inboxRoute,
	welcomeRoute,
	kanbanRoute,
	kanbanTaskRoute,
	tasksRoute,
	taskDetailRoute,
	docsRoute,
	docsPathRoute,
	importsRoute,
	graphRoute,
	memoryRoute,
	memoryReviewRoute,
	memoryHistoryRoute,
	memoryDetailRoute,
	decisionsRoute,
	decisionsReviewRoute,
	decisionsHistoryRoute,
	decisionDetailRoute,
	auditRoute,
	contextRoute,
	runtimeRoute,
	integrationsRoute,
	configRoute,
	fallbackRoute,
]);

export const router = createRouter({
	routeTree,
	history: createBrowserHistory(),
});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}
