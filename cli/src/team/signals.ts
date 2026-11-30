// Assigned-issue signals (D5, FR-23) for the Knowns Guidance prompt hook.
//
// The hook reads a cached list at team/signals/<projectId>.json. When the cache is older than
// SIGNALS_MAX_AGE_MS it refreshes it with `GET /api/link/signals` and `If-None-Match`, capped at
// SIGNALS_REFRESH_TIMEOUT_MS; any failure keeps the cached list and adds nothing to the prompt.
// Nothing here ever throws, and an unlinked project never reaches it (the hook checks teamLinked()).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../storage/core/util.ts";
import { TeamClient } from "./client.ts";
import type { HookSignal } from "./contract/link.ts";
import * as store from "./store.ts";

export const SIGNALS_MAX_AGE_MS = 60_000;
export const SIGNALS_REFRESH_TIMEOUT_MS = 300;

export interface SignalCache {
  etag?: string;
  fetchedAt: string;
  signals: HookSignal[];
}

export const signalsPath = (projectId: string): string =>
  join(store.teamDir(), "signals", `${projectId}.json`);

export function readSignalCache(projectId: string): SignalCache | undefined {
  try {
    const text = readFileSync(signalsPath(projectId), "utf8");
    const parsed = JSON.parse(text) as SignalCache;
    return Array.isArray(parsed.signals) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface RefreshOptions {
  now?: Date;
  /** Refresh even when the cache is fresh (team status). */
  force?: boolean;
  timeoutMs?: number;
}

/** The cached list, refreshed first when stale. Never throws. */
export async function refreshSignals(
  link: store.ResolvedLink,
  opts: RefreshOptions = {},
): Promise<SignalCache | undefined> {
  const now = opts.now ?? new Date();
  const cached = readSignalCache(link.projectId);
  try {
    const age = cached ? now.getTime() - Date.parse(cached.fetchedAt) : Number.POSITIVE_INFINITY;
    if (!opts.force && age < SIGNALS_MAX_AGE_MS) return cached;
    // A revoked token is not retried on every prompt.
    if (store.readState(link.projectId).paused) return cached;
    const token = store.readToken(link.projectId);
    if (!token) return cached;
    const client = new TeamClient({
      serverUrl: link.link.serverUrl,
      token,
      timeoutMs: opts.timeoutMs ?? SIGNALS_REFRESH_TIMEOUT_MS,
    });
    const answer = await client.signals(link.link.projectKey, cached?.etag);
    const next: SignalCache = {
      fetchedAt: now.toISOString(),
      signals: answer.modified ? answer.signals : (cached?.signals ?? []),
      ...(answer.etag !== undefined && { etag: answer.etag }),
    };
    atomicWrite(signalsPath(link.projectId), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } catch {
    // Unreachable or refused: keep the cached list, and back off for a full max age so a Team
    // outage costs one capped attempt per minute, not one per prompt.
    try {
      const kept: SignalCache = { ...(cached ?? { signals: [] }), fetchedAt: now.toISOString() };
      atomicWrite(signalsPath(link.projectId), `${JSON.stringify(kept, null, 2)}\n`);
    } catch {
      // Nothing to do: the hook must stay silent.
    }
    return cached;
  }
}

/** Signals for issues not yet bound on this machine. */
export function unboundSignals(link: store.ResolvedLink, cache: SignalCache | undefined) {
  if (!cache) return [];
  const bound = new Set(Object.values(store.readBindings(link.projectId)).map((b) => b.issueKey));
  return cache.signals.filter((s) => s.type === "issue-assigned" && !bound.has(s.issueKey));
}

/** The prompt block for the hook, or "" when there is nothing to say. Never throws. */
export async function teamSignalBlock(
  knowledgeRoot: string,
  opts: RefreshOptions = {},
): Promise<{ text: string; signals: HookSignal[] }> {
  try {
    const link = store.findLink(knowledgeRoot);
    if (!link) return { text: "", signals: [] };
    const signals = unboundSignals(link, await refreshSignals(link, opts));
    if (signals.length === 0) return { text: "", signals: [] };
    let text = "Knowns Team\n";
    for (const s of signals) {
      text += `- ${s.issueKey} "${s.title}" is assigned to you (v${s.version}). To take it: MCP team({ action: "pull", issueKey: "${s.issueKey}" }) or \`knowns team pull ${s.issueKey}\`.\n`;
    }
    return { text, signals };
  } catch {
    return { text: "", signals: [] };
  }
}
