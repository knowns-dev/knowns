// Port of internal/doctor/online.go: the checks that probe a network endpoint. They run in every
// doctor invocation, every probe is bounded, and an unreachable network is a warning so offline
// and air-gapped runs stay usable.
import { join } from "node:path";
import { resolveApiKey } from "../../search/config.ts";
import {
  EmbeddingSettingsStore,
  getModel,
  getProvider,
  providerWithDefaults,
} from "../../storage/stores/embedding-settings-store.ts";
import { VERSION } from "../../version.ts";
import { lookPath as lookPathEnv, userHomeDir } from "../setup/env.ts";
import { compareVersions } from "../update/version.ts";
import type { DoctorProject } from "./foundation.ts";
import type { Checker, CheckOutcome, Evidence } from "./model.ts";

export const DEFAULT_VERSION_ENDPOINT = "https://registry.npmjs.org/knowns/latest";
const ONLINE_CHECK_TIMEOUT_MS = 3000;
const CLIENT_TIMEOUT_MS = 2500;

export interface ProviderTarget {
  id: string;
  kind: string;
  model: string;
  apiBase: string;
  apiKey: string;
}

export interface OnlineDeps {
  fetch: typeof fetch;
  versionUrl: string;
  /** undefined: not configured. Throws: settings incomplete. */
  loadProvider: () => ProviderTarget | undefined;
  lookPath: (name: string) => string | undefined;
}

export function defaultOnlineDeps(
  project: DoctorProject | undefined,
  env: Record<string, string | undefined>,
): OnlineDeps {
  return {
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      fetch(input, init)) as typeof fetch,
    versionUrl: DEFAULT_VERSION_ENDPOINT,
    lookPath: (name) => lookPathEnv(name, env),
    loadProvider: () => {
      if (!project) return undefined;
      const semantic = project.storage.config.load().settings.semanticSearch;
      if (!semantic?.enabled || (semantic.model ?? "").trim() === "") {
        return undefined;
      }
      const settings = new EmbeddingSettingsStore(
        join(userHomeDir(env), ".knowns", "settings.json"),
      ).load();
      const inlineBase = (semantic.apiBase ?? "").trim();
      let regModel: ReturnType<typeof getModel> | undefined;
      try {
        regModel = getModel(settings, semantic.model);
      } catch {
        regModel = undefined;
      }
      if (regModel) {
        const provider = getProvider(settings, regModel.provider);
        const apiBase = inlineBase || providerWithDefaults(provider).apiBase;
        return {
          id: regModel.provider,
          kind: semantic.provider || "api",
          model: regModel.model,
          apiBase,
          apiKey: resolveApiKey(semantic.apiKey || provider.apiKey, env),
        };
      }
      const fallbackProvider =
        settings.providers[semantic.provider || "api"] ?? settings.providers.api;
      const apiBase = inlineBase || (fallbackProvider?.apiBase ?? "").trim();
      if (apiBase === "") {
        throw new Error(`embedding model "${semantic.model}" is missing provider configuration`);
      }
      return {
        id: semantic.provider || "api",
        kind: semantic.provider || "api",
        model: semantic.model,
        apiBase,
        apiKey: resolveApiKey(semantic.apiKey || fallbackProvider?.apiKey, env),
      };
    },
  };
}

/** One request bounded by its own timer (and the runner's signal); the caller classifies failures. */
async function request(
  deps: OnlineDeps,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parent: AbortSignal,
): Promise<{ res: Response } | { code: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.min(timeoutMs, CLIENT_TIMEOUT_MS),
  );
  const onParent = () => controller.abort();
  parent.addEventListener("abort", onParent, { once: true });
  try {
    const res = await deps.fetch(url, { ...init, redirect: "manual", signal: controller.signal });
    return { res };
  } catch {
    if (timedOut) return { code: "network_timeout" };
    if (parent.aborted) return { code: "network_timeout" };
    return { code: "network_request_failed" };
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", onParent);
  }
}

const onlineWarning = (
  summary: string,
  code: string,
  description: string,
  command: string,
): CheckOutcome => ({
  status: "warn",
  summary,
  evidence: { errorCode: code },
  remediation: { description, command },
});

const SAFE_PROVIDER_ID = /^[A-Za-z0-9._-]+$/;
const SENSITIVE_ID = /(secret|token|password|credential|bearer|api[_-]?key|sk[_-])/i;
const SAFE_VERSION = /^v?[0-9]+(?:\.[0-9]+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/;

function providerRemediation(id: string): CheckOutcome["remediation"] {
  const r: NonNullable<CheckOutcome["remediation"]> = {
    description: "Verify the configured embedding provider and its credentials.",
  };
  if (SAFE_PROVIDER_ID.test(id) && !SENSITIVE_ID.test(id)) r.command = `knowns provider test ${id}`;
  return r;
}

function providerFailure(
  id: string,
  summary: string,
  code: string,
  statusCode: number,
): CheckOutcome {
  const evidence: Evidence = { configured: true, errorCode: code, reachable: false };
  if (statusCode > 0) {
    evidence.statusCode = statusCode;
    evidence.reachable = true;
  }
  return { status: "fail", summary, evidence, remediation: providerRemediation(id) };
}
const providerWarning = (
  id: string,
  summary: string,
  code: string,
  statusCode: number,
): CheckOutcome => ({
  ...providerFailure(id, summary, code, statusCode),
  status: "warn",
});

function parseHttpUrl(raw: string): URL | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (u.host === "" || (u.protocol !== "http:" && u.protocol !== "https:")) return undefined;
  if (u.username !== "" || u.password !== "") return undefined;
  return u;
}

export function onlineCheckers(deps: OnlineDeps): Checker[] {
  return [
    {
      id: "search.provider-endpoint",
      scope: "search",
      timeoutMs: 2 * ONLINE_CHECK_TIMEOUT_MS,
      check: async (signal): Promise<CheckOutcome> => {
        let target: ProviderTarget | undefined;
        try {
          target = deps.loadProvider();
        } catch {
          return {
            status: "warn",
            summary: "Configured embedding provider settings are incomplete",
            evidence: { configured: true, errorCode: "provider_settings_incomplete" },
            remediation: {
              description:
                "Register the configured embedding model and provider in Knowns settings.",
              command: "knowns settings",
            },
          };
        }
        if (!target) {
          return {
            status: "skip",
            summary: "No external embedding provider is configured",
            skipReason: "not_configured",
          };
        }
        const base = parseHttpUrl(target.apiBase);
        if (!base) {
          return providerWarning(
            target.id,
            "Configured embedding provider URL is invalid",
            "provider_url_invalid",
            0,
          );
        }

        const probe = new URL(base.toString());
        probe.search = "";
        probe.hash = "";
        const cleanPath = probe.pathname.replace(/\/+$/, "");
        probe.pathname = cleanPath.endsWith("/embeddings") ? cleanPath : `${cleanPath}/embeddings`;
        const headers: Record<string, string> = {};
        if (target.apiKey !== "") headers.Authorization = `Bearer ${target.apiKey}`;
        const r = await request(
          deps,
          probe.toString(),
          { method: "HEAD", headers },
          CLIENT_TIMEOUT_MS,
          signal,
        );
        if ("code" in r) {
          return providerWarning(
            target.id,
            "Configured embedding provider is unreachable",
            r.code,
            0,
          );
        }
        const code = r.res.status;
        if (code === 401 || code === 403) {
          return providerFailure(
            target.id,
            "Configured embedding provider rejected authentication",
            "provider_auth_rejected",
            code,
          );
        }
        if (code === 408) {
          return providerWarning(
            target.id,
            "Configured embedding provider timed out",
            "provider_timeout",
            code,
          );
        }
        if (code === 429) {
          return providerWarning(
            target.id,
            "Configured embedding provider is rate limited",
            "provider_rate_limited",
            code,
          );
        }
        if (code === 404) {
          return providerFailure(
            target.id,
            "Configured embedding provider endpoint is unavailable",
            "provider_endpoint_missing",
            code,
          );
        }
        if (code >= 500) {
          return providerFailure(
            target.id,
            "Configured embedding provider is unhealthy",
            "provider_server_error",
            code,
          );
        }
        if (code >= 300 && code < 400) {
          return providerWarning(
            target.id,
            "Configured embedding provider requires a redirect",
            "provider_redirect",
            code,
          );
        }
        return {
          status: "pass",
          summary: "Configured embedding provider is reachable",
          evidence: { provider: target.kind, reachable: true, statusCode: code },
        };
      },
    },
    {
      id: "online.version",
      scope: "online",
      timeoutMs: ONLINE_CHECK_TIMEOUT_MS,
      check: async (signal): Promise<CheckOutcome> => {
        const r = await request(
          deps,
          deps.versionUrl,
          { method: "GET", headers: { Accept: "application/json" } },
          CLIENT_TIMEOUT_MS,
          signal,
        );
        if ("code" in r) {
          return onlineWarning(
            "Version service is unreachable",
            r.code,
            "Retry the online diagnostic or run `knowns update` directly.",
            "knowns update",
          );
        }
        if (r.res.status !== 200) {
          const result = onlineWarning(
            "Version service returned an unexpected response",
            "version_unexpected_status",
            "Retry the online diagnostic or run `knowns update` directly.",
            "knowns update",
          );
          (result.evidence as Evidence).statusCode = r.res.status;
          return result;
        }
        const invalid = () =>
          onlineWarning(
            "Version service returned an invalid response",
            "version_invalid_response",
            "Run `knowns update` directly to check for an available release.",
            "knowns update",
          );
        let latest = "";
        try {
          const text = (await r.res.text()).slice(0, 64 * 1024);
          const payload = JSON.parse(text) as { version?: unknown };
          latest = typeof payload.version === "string" ? payload.version.trim() : "";
        } catch {
          return invalid();
        }
        if (latest === "" || latest.length > 64 || !SAFE_VERSION.test(latest)) return invalid();
        const evidence: Evidence = { currentVersion: VERSION, latestVersion: latest };
        if (compareVersions(latest, VERSION) > 0) {
          return {
            status: "warn",
            summary: "A newer Knowns version is available",
            evidence,
            remediation: {
              description: "Update Knowns to the latest available version.",
              command: "knowns update",
            },
          };
        }
        return { status: "pass", summary: "Knowns is up to date", evidence };
      },
    },
  ];
}
