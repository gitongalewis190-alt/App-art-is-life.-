import { appCreds, getCfg, raiseAlert, resolveAlert, setSecret, sql } from "./db.ts";
import { graph } from "./graph.ts";

// One-time (re-runnable) token bootstrap:
//   short-lived user token -> long-lived user token -> Page token + IG user id.
// Reads META_APP_ID / META_APP_SECRET / META_SHORT_TOKEN from edge-function secrets.
// Returns only non-secret facts.
export async function bootstrap(body: { ig_username?: string; short_token?: string }) {
  const { id: appId, secret: appSecret } = await appCreds();
  const shortToken = body.short_token ?? Deno.env.get("META_SHORT_TOKEN");
  if (!appId || !appSecret || !shortToken) {
    throw new Error("Missing credentials: need app id + secret (Vault or env) and a short_token.");
  }
  const cfg = await getCfg();
  const v = cfg.api_version;

  // 1. Long-lived user token.
  const ex = await graph<{ access_token: string; expires_in?: number }>(v, "GET", "oauth/access_token", null, {
    grant_type: "fb_exchange_token",
    client_id: appId,
    client_secret: appSecret,
    fb_exchange_token: shortToken,
  });
  const userToken = ex.access_token;

  // 2. Pages the user manages, with their Page tokens and linked IG accounts.
  const pages = await graph<{
    data: Array<{
      id: string;
      name: string;
      access_token: string;
      instagram_business_account?: { id: string; username?: string };
    }>;
  }>(v, "GET", "me/accounts", userToken, {
    fields: "id,name,access_token,instagram_business_account{id,username}",
    limit: 100,
  });

  const linked = pages.data.filter((p) => p.instagram_business_account);
  if (linked.length === 0) {
    throw new Error(
      `No Page with a linked Instagram professional account was returned. Pages seen: [${
        pages.data.map((p) => p.name).join(", ")
      }]. The token needs pages_show_list + instagram_basic, and the Page must be selected when authorising.`,
    );
  }
  const wanted = body.ig_username?.toLowerCase();
  const page = wanted
    ? linked.find((p) => p.instagram_business_account?.username?.toLowerCase() === wanted)
    : linked.length === 1
    ? linked[0]
    : undefined;
  if (!page) {
    throw new Error(
      `Could not pick an account. Linked Instagram accounts: [${
        linked.map((p) => p.instagram_business_account?.username).join(", ")
      }]. Pass ig_username.`,
    );
  }
  const ig = page.instagram_business_account!;

  // 3. Persist: tokens go to Vault, ids to config.
  await setSecret("meta_user_token", userToken);
  await setSecret("meta_page_token", page.access_token);

  // 4. Inspect the Page token (scopes, expiry).
  const dbg = await graph<{
    data: { is_valid: boolean; expires_at?: number; data_access_expires_at?: number; scopes?: string[] };
  }>(v, "GET", "debug_token", `${appId}|${appSecret}`, { input_token: page.access_token });
  const d = dbg.data;
  const expiresAt = d.expires_at ? new Date(d.expires_at * 1000) : null;
  const dataAccess = d.data_access_expires_at ? new Date(d.data_access_expires_at * 1000) : null;

  await sql`
    update ig.config set
      page_id = ${page.id},
      page_name = ${page.name},
      ig_user_id = ${ig.id},
      ig_username = ${ig.username ?? null},
      token_status = ${d.is_valid ? "valid" : "invalid"},
      token_expires_at = ${expiresAt},
      data_access_expires_at = ${dataAccess},
      granted_scopes = ${sql.array(d.scopes ?? [])},
      last_health_at = now()
    where id`;

  if (d.is_valid) {
    await resolveAlert("not_configured");
    await resolveAlert("auth_failure");
    await resolveAlert("token_invalid");
  } else {
    await raiseAlert("token_invalid", "critical", "Token was issued but debug_token reports it invalid.");
  }

  return {
    page: { id: page.id, name: page.name },
    instagram: { id: ig.id, username: ig.username ?? null },
    token: {
      valid: d.is_valid,
      expires_at: expiresAt,
      never_expires: expiresAt === null,
      data_access_expires_at: dataAccess,
      user_token_expires_in_seconds: ex.expires_in ?? null,
    },
    scopes: d.scopes ?? [],
    missing_for_insights_and_comments: ["instagram_manage_insights", "instagram_manage_comments"].filter((s) =>
      !(d.scopes ?? []).includes(s)
    ),
  };
}
