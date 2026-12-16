// Minimal Graph API client for the Instagram API with Facebook Login (graph.facebook.com).

export type Params = Record<string, string | number | boolean | null | undefined>;

const AUTH_CODES = new Set([102, 190, 10]);
const RATE_CODES = new Set([4, 17, 32, 613, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014]);
// Media not ready / transient media-fetch failures: worth retrying.
export const RETRYABLE_SUBCODES = new Set([2207027, 2207003, 2207052]);

export type ErrorKind = "auth" | "rate" | "transient" | "permanent";

export class GraphError extends Error {
  readonly kind: ErrorKind;
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    readonly subcode: number | undefined,
    isTransient: boolean,
    message: string,
  ) {
    super(redact(message));
    this.kind = classify(status, code, subcode, isTransient);
  }
}

function classify(status: number, code?: number, subcode?: number, isTransient = false): ErrorKind {
  if (code !== undefined && (AUTH_CODES.has(code) || (code >= 200 && code <= 299))) return "auth";
  if (code !== undefined && RATE_CODES.has(code)) return "rate";
  if (subcode !== undefined && RETRYABLE_SUBCODES.has(subcode)) return "transient";
  if (isTransient || code === 1 || code === 2 || status >= 500 || status === 0) return "transient";
  return "permanent";
}

/** Strip anything token-shaped from text before it is logged or stored. */
export function redact(text: string): string {
  return text
    .replace(/(access_token|client_secret|fb_exchange_token|input_token)=[^&\s"']+/gi, "$1=[redacted]")
    .replace(/\b\d{6,}\|[A-Za-z0-9_-]{10,}\b/g, "[redacted-app-token]")
    .replace(/\bEA[A-Za-z0-9]{40,}\b/g, "[redacted-token]");
}

// deno-lint-ignore no-explicit-any
export async function graph<T = any>(
  version: string,
  method: "GET" | "POST",
  path: string,
  token: string | null,
  params: Params = {},
): Promise<T> {
  const url = new URL(`https://graph.facebook.com/${version}/${path.replace(/^\//, "")}`);
  const body = new URLSearchParams();
  const target = method === "GET" ? url.searchParams : body;
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) target.set(k, String(v));
  }
  if (token) target.set("access_token", token);

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      body: method === "POST" ? body : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    // Network errors can embed the request URL (and so the token): sanitise.
    throw new GraphError(0, undefined, undefined, true, `network error calling Graph API: ${(e as Error).name}`);
  }

  const text = await res.text();
  // deno-lint-ignore no-explicit-any
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch { /* non-JSON body */ }

  if (!res.ok || json?.error) {
    const e = json?.error ?? {};
    throw new GraphError(
      res.status,
      e.code,
      e.error_subcode,
      Boolean(e.is_transient),
      e.error_user_msg ?? e.message ?? `HTTP ${res.status}`,
    );
  }
  return json as T;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
