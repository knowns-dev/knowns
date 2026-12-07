import {
  connectIntegration,
  disconnectIntegration,
  type IntegrationEnv,
  IntegrationError,
  listIntegrations,
} from "../../integrations/index.ts";
import type { App } from "../app.ts";
import { errMessage, jsonResponse, type Router, respondError } from "../http.ts";

export interface RegisterIntegrationsOptions {
  /** Optional hook for injecting a deterministic IntegrationEnv (used in tests). */
  resolveEnv?: () => Partial<IntegrationEnv>;
}

function handleIntegrationError(err: unknown): Response {
  if (err instanceof IntegrationError) {
    return respondError(err.status, err.message);
  }
  return respondError(500, errMessage(err));
}

export function registerIntegrations(
  r: Router,
  app: App,
  options: RegisterIntegrationsOptions = {},
): void {
  const getEnv = (): Partial<IntegrationEnv> => {
    const projectRoot = app.manager.getStore()?.projectRoot ?? app.projectRoot;
    if (options.resolveEnv) {
      return { projectRoot, ...options.resolveEnv() };
    }
    return { projectRoot };
  };

  r.get("/api/integrations", () => {
    try {
      return jsonResponse(200, listIntegrations(getEnv()));
    } catch (err) {
      return handleIntegrationError(err);
    }
  });

  r.post("/api/integrations/{id}/connect", (c) => {
    const id = c.params.id ?? "";
    try {
      return jsonResponse(200, connectIntegration(id, getEnv()));
    } catch (err) {
      return handleIntegrationError(err);
    }
  });

  r.post("/api/integrations/{id}/disconnect", (c) => {
    const id = c.params.id ?? "";
    try {
      return jsonResponse(200, disconnectIntegration(id, getEnv()));
    } catch (err) {
      return handleIntegrationError(err);
    }
  });
}
