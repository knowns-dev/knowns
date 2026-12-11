// The two middlewares in front of every route: trustedOriginMiddleware (server.go) and rs/cors
// configured as AllowOriginFunc=true, credentials, the Go method and header lists, MaxAge 300.
import { httpError } from "./http.ts";

const ALLOWED_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"];
const ALLOWED_HEADERS = new Set([
  "accept",
  "authorization",
  "content-type",
  "x-csrf-token",
  "x-knowns-project",
  "origin",
]);

/** Exact WebView origins used by Tauri v2 on macOS (tauri://) and Windows (http(s)://tauri.localhost). */
export const TAURI_ORIGINS = [
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
] as const;

const TAURI_ORIGIN_SET = new Set<string>(TAURI_ORIGINS);

export interface TrustedOriginOptions {
  desktopMode?: boolean;
}

export function isDesktopMode(): boolean {
  return process.env.KNOWNS_DESKTOP_MODE === "1";
}

function isTrustedTauriOrigin(origin: string): boolean {
  return TAURI_ORIGIN_SET.has(origin.toLowerCase());
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  if (h.toLowerCase() === "localhost") return true;
  if (/^127(\.\d{1,3}){3}$/.test(h)) return true;
  return h === "::1" || h.toLowerCase() === "0:0:0:0:0:0:0:1";
}

function requestHostOf(hostHeader: string): string {
  // net.SplitHostPort, else Trim "[]".
  const m = /^\[([^\]]*)\]:\d+$/.exec(hostHeader) ?? /^([^:]*):\d+$/.exec(hostHeader);
  return m ? (m[1] as string) : hostHeader.replace(/^\[|\]$/g, "");
}

/** The port a Host header names, or "" when it names none. */
function requestPortOf(hostHeader: string): string {
  const m = /^\[[^\]]*\]:(\d+)$/.exec(hostHeader) ?? /^[^:]*:(\d+)$/.exec(hostHeader);
  return m ? (m[1] as string) : "";
}

const DEFAULT_PORT: Record<string, string> = { "http:": "80", "https:": "443" };

/**
 * Returns a 403 response for a cross-site or untrusted-host request. `allowedOrigins` are exact
 * origins (scheme://host:port) trusted on top of the server's own, from KNOWNS_ALLOWED_ORIGINS:
 * the Vite dev UI runs on its own port and calls the API cross-origin.
 */
export function trustedOrigin(
  req: Request,
  allowPublicHost: () => boolean,
  allowedOrigins: readonly string[] = [],
  opts?: TrustedOriginOptions,
): Response | undefined {
  const requestHost = requestHostOf(req.headers.get("host") ?? new URL(req.url).host);
  if (!isLoopbackHost(requestHost) && !allowPublicHost()) {
    return httpError(403, "untrusted request host");
  }
  const origin = req.headers.get("origin") ?? "";
  if (origin === "") return undefined;
  const desktopMode = opts?.desktopMode ?? isDesktopMode();
  if (desktopMode && isLoopbackHost(requestHost) && isTrustedTauriOrigin(origin)) {
    return undefined;
  }
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return httpError(403, "untrusted request origin");
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname === "") {
    return httpError(403, "untrusted request origin");
  }
  const originHost = u.hostname.replace(/^\[|\]$/g, "");
  if (
    originHost.toLowerCase() !== requestHost.toLowerCase() &&
    !(isLoopbackHost(originHost) && isLoopbackHost(requestHost))
  ) {
    return httpError(403, "untrusted request origin");
  }
  // Approved divergence (D12, TSR-X86JV4): the origin must also name the server's own port. 0.34.1
  // compared host names only, so any page on another localhost port (a dev server, a local app)
  // could read and write the knowledge base, which needs no auth without a password. Loopback
  // aliases (localhost, 127.0.0.1, ::1) still count as one host, but only on the same port. A
  // Host header without a port (the tunnel's public name) accepts its default-port origin.
  if (allowedOrigins.includes(u.origin)) return undefined;
  const hostHeader = req.headers.get("host") ?? new URL(req.url).host;
  const requestPort = requestPortOf(hostHeader);
  const originPort = u.port !== "" ? u.port : (DEFAULT_PORT[u.protocol] ?? "");
  if (requestPort !== "" ? originPort !== requestPort : u.port !== "") {
    return httpError(403, "untrusted request origin");
  }
  return undefined;
}

const PREFLIGHT_VARY = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";

/** An OPTIONS request carrying Access-Control-Request-Method is answered here, never routed. */
export function corsPreflight(req: Request): Response | undefined {
  if (req.method !== "OPTIONS" || !req.headers.has("access-control-request-method"))
    return undefined;
  const headers = new Headers({ Vary: PREFLIGHT_VARY });
  const origin = req.headers.get("origin") ?? "";
  const reqMethod = req.headers.get("access-control-request-method") ?? "";
  const reqHeaders = req.headers.get("access-control-request-headers") ?? "";
  const tokens = reqHeaders
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
  if (
    origin !== "" &&
    ALLOWED_METHODS.includes(reqMethod.toUpperCase()) &&
    tokens.every((t) => ALLOWED_HEADERS.has(t))
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", reqMethod);
    if (tokens.length > 0) headers.set("Access-Control-Allow-Headers", reqHeaders);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Max-Age", "300");
  }
  return new Response(null, { status: 204, headers });
}

/** Adds the actual-request headers rs/cors writes before calling the next handler. */
export function applyCors(req: Request, res: Response): void {
  res.headers.append("Vary", "Origin");
  const origin = req.headers.get("origin") ?? "";
  if (origin === "") return;
  if (!ALLOWED_METHODS.includes(req.method.toUpperCase())) return;
  res.headers.set("Access-Control-Allow-Origin", origin);
  res.headers.set("Access-Control-Allow-Credentials", "true");
  res.headers.set("Access-Control-Expose-Headers", "Link");
}
