import postgres from "npm:postgres@3.4.5";

// Direct connection: the `ig` schema is deliberately not exposed through PostgREST.
export const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  max: 2,
  prepare: false, // safe behind the pooler
  idle_timeout: 20,
  connect_timeout: 15,
});

export interface Cfg {
  api_version: string;
  page_id: string | null;
  page_name: string | null;
  ig_user_id: string | null;
  ig_username: string | null;
  token_status: "unconfigured" | "valid" | "invalid";
  token_expires_at: Date | null;
  data_access_expires_at: Date | null;
  granted_scopes: string[];
  publishing_paused: boolean;
}

export async function getCfg(): Promise<Cfg> {
  const [c] = await sql`select * from ig.config where id`;
  return c as unknown as Cfg;
}

export async function getSecret(name: string): Promise<string | null> {
  const [r] = await sql`select ig.secret_get(${name}) as v`;
  return (r?.v as string | null) ?? null;
}

/** App credentials: edge-function env first, then Vault (meta_app_id / meta_app_secret). */
export async function appCreds(): Promise<{ id: string | null; secret: string | null }> {
  return {
    id: Deno.env.get("META_APP_ID") ?? await getSecret("meta_app_id"),
    secret: Deno.env.get("META_APP_SECRET") ?? await getSecret("meta_app_secret"),
  };
}

export async function setSecret(name: string, value: string): Promise<void> {
  await sql`select ig.secret_set(${name}, ${value})`;
}

export async function raiseAlert(code: string, level: "info" | "warn" | "critical", message: string) {
  await sql`select ig.raise_alert(${code}, ${level}, ${message})`;
}

export async function resolveAlert(code: string) {
  await sql`select ig.resolve_alert(${code})`;
}

export async function logEvent(postId: string, kind: string, detail: Record<string, unknown> = {}) {
  // deno-lint-ignore no-explicit-any
  await sql`insert into ig.post_events (post_id, kind, detail) values (${postId}, ${kind}, ${sql.json(detail as any)})`;
}
