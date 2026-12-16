import { appCreds, type Cfg, getCfg, getSecret, logEvent, raiseAlert, resolveAlert, sql } from "./db.ts";
import { graph, GraphError, redact, RETRYABLE_SUBCODES, sleep } from "./graph.ts";
import { bootstrap } from "./bootstrap.ts";

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
interface Ctx {
  v: string;
  igId: string;
  token: string;
}
type MediaItem = { url: string; type: "image" | "video" };

const BUDGET_MS = 110_000; // stay well inside the edge-function wall clock

/** Postpone a post without consuming a retry attempt. */
class Defer extends Error {
  constructor(readonly seconds: number, reason: string) {
    super(reason);
  }
}
/** A post-level failure with an explicit retry decision. */
class PostError extends Error {
  constructor(message: string, readonly retry: boolean) {
    super(message);
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function authorized(req: Request): Promise<boolean> {
  const given = req.headers.get("x-ig-key") ?? "";
  const expected = await getSecret("ig_cron_key");
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!(await authorized(req))) return json({ error: "unauthorized" }, 401);
  const body = await req.json().catch(() => ({}));
  try {
    switch (body.action) {
      case "tick":
        return json(await tick());
      case "health":
        return json(await health());
      case "sync":
        return json(await sync());
      case "bootstrap":
        return json(await bootstrap(body));
      default:
        return json({ error: "unknown action", actions: ["tick", "health", "sync", "bootstrap"] }, 400);
    }
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e));
    console.error("ig-publisher error:", msg);
    return json({ error: msg }, 500);
  }
});

// ------------------------------------------------------------------ context
async function context(): Promise<{ cfg: Cfg; ctx?: Ctx; skip?: string }> {
  const cfg = await getCfg();
  if (!cfg.ig_user_id) {
    await raiseAlert("not_configured", "warn", "Instagram account not configured. Run the bootstrap action.");
    return { cfg, skip: "not_configured" };
  }
  if (cfg.token_status === "invalid") return { cfg, skip: "token_invalid" };
  const token = await getSecret("meta_page_token");
  if (!token) {
    await raiseAlert("not_configured", "warn", "No Page token in Vault. Run the bootstrap action.");
    return { cfg, skip: "no_token" };
  }
  return { cfg, ctx: { v: cfg.api_version, igId: cfg.ig_user_id, token } };
}

// --------------------------------------------------------------------- tick
async function tick() {
  const started = Date.now();
  const { cfg, ctx, skip } = await context();
  if (skip) return { status: skip };
  if (cfg.publishing_paused) return { status: "paused" };

  const results: Row[] = [];
  while (Date.now() - started < BUDGET_MS) {
    const [post] = await sql`select * from ig.claim_due_posts(1)`;
    if (!post) break;
    results.push(await processPost(ctx!, post, started + BUDGET_MS));
  }
  return { status: "ok", processed: results.length, results };
}

async function processPost(ctx: Ctx, post: Row, deadline: number): Promise<Row> {
  try {
    if (!post.container_id) {
      await ensureQuota(ctx);
      const id = await createContainer(ctx, post);
      await sql`update ig.posts set container_id = ${id}, child_container_ids = null where id = ${post.id}`;
      post.container_id = id;
      await logEvent(post.id, "container_created", { container_id: id });
    }

    const st = await waitFinished(ctx, post.container_id, deadline);
    switch (st.status_code) {
      case "FINISHED":
        break;
      case "PUBLISHED":
        return await recover(ctx, post);
      case "IN_PROGRESS":
        throw new Defer(60, "media still processing");
      case "EXPIRED":
        await sql`update ig.posts set container_id = null where id = ${post.id}`;
        throw new Defer(5, "container expired; recreating");
      default:
        await sql`update ig.posts set container_id = null where id = ${post.id}`;
        throw new PostError(`Instagram rejected the media: ${st.status ?? st.status_code}`, false);
    }

    // Record intent BEFORE publishing so a crash mid-call can be reconciled by `recover`.
    await sql`update ig.posts set publish_requested_at = now() where id = ${post.id}`;
    post.publish_requested_at = new Date();
    const r = await graph<{ id: string }>(ctx.v, "POST", `${ctx.igId}/media_publish`, ctx.token, {
      creation_id: post.container_id,
    });
    return await finalize(ctx, post, r.id);
  } catch (e) {
    return await handleFailure(post, e);
  }
}

async function ensureQuota(ctx: Ctx) {
  try {
    const r = await graph<{ data: Array<{ quota_usage: number; config?: { quota_total: number } }> }>(
      ctx.v,
      "GET",
      `${ctx.igId}/content_publishing_limit`,
      ctx.token,
      { fields: "quota_usage,config" },
    );
    const q = r.data?.[0];
    const total = q?.config?.quota_total ?? 100;
    if (q && q.quota_usage >= total) throw new Defer(1800, `publishing quota reached (${q.quota_usage}/${total})`);
  } catch (e) {
    if (e instanceof Defer) throw e;
    if (e instanceof GraphError && e.kind === "auth") throw e;
    // Quota lookup is best-effort; Instagram enforces the limit itself.
  }
}

/** Fetch the media before asking Instagram to, so a bad file fails fast with a clear reason. */
async function preflight(m: MediaItem, kind: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(m.url, { headers: m.type === "image" ? {} : { range: "bytes=0-1023" }, signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new PostError(`Media not reachable: ${m.url}`, true);
  }
  if (!res.ok && res.status !== 206) throw new PostError(`Media URL returned HTTP ${res.status}: ${m.url}`, res.status >= 500);
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (m.type === "video") {
    await res.body?.cancel();
    if (!ct.startsWith("video/")) throw new PostError(`Video URL served as ${ct || "unknown"}: ${m.url}`, false);
    return;
  }
  if (!ct.startsWith("image/jpeg")) throw new PostError(`Image must be JPEG, served as ${ct || "unknown"}: ${m.url}`, false);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > 8 * 1024 * 1024) throw new PostError(`Image over 8 MB (${bytes.length} bytes): ${m.url}`, false);
  const dim = jpegSize(bytes);
  if (!dim) throw new PostError(`Unreadable JPEG: ${m.url}`, false);
  const ratio = dim.w / dim.h;
  const story = kind === "story_image";
  if (story ? Math.abs(ratio - 9 / 16) > 0.02 : ratio < 0.8 - 0.005 || ratio > 1.91 + 0.005) {
    throw new PostError(
      `Bad aspect ratio ${dim.w}x${dim.h} for ${kind} (${story ? "need 9:16" : "need 4:5 to 1.91:1"}): ${m.url}`,
      false,
    );
  }
}

/** Read width/height from the JPEG start-of-frame marker. */
function jpegSize(b: Uint8Array): { w: number; h: number } | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const mk = b[i + 1];
    if (mk === 0xff) {
      i++;
      continue;
    }
    if (mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) {
      return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    }
    i += 2 + len;
  }
  return null;
}

async function createContainer(ctx: Ctx, post: Row): Promise<string> {
  const media = post.media as MediaItem[] & Array<{ alt?: string; user_tags?: unknown }>;
  for (const m of media) {
    if (!/^https:\/\//i.test(m.url)) throw new PostError(`Media URL must be https: ${m.url}`, false);
    await preflight(m, post.kind);
  }
  const caption = post.caption || undefined;
  const ai = post.is_ai_generated === true ? true : undefined;
  const tags = (v: unknown) => (Array.isArray(v) && v.length ? JSON.stringify(v) : undefined);
  const create = async (params: Record<string, string | boolean | undefined>) =>
    (await graph<{ id: string }>(ctx.v, "POST", `${ctx.igId}/media`, ctx.token, params)).id;

  switch (post.kind) {
    case "image":
      return await create({
        image_url: media[0].url,
        caption,
        alt_text: post.alt_text ?? undefined,
        user_tags: tags(post.user_tags ?? media[0].user_tags),
        is_ai_generated: ai,
      });
    case "reel":
      return await create({
        media_type: "REELS",
        video_url: media[0].url,
        caption,
        share_to_feed: post.share_to_feed,
        cover_url: post.cover_url ?? undefined,
        user_tags: tags(post.user_tags),
        is_ai_generated: ai,
      });
    case "story_image":
      return await create({ media_type: "STORIES", image_url: media[0].url, is_ai_generated: ai });
    case "story_video":
      return await create({ media_type: "STORIES", video_url: media[0].url, is_ai_generated: ai });
    case "carousel": {
      let kids: string[] = post.child_container_ids ?? [];
      if (kids.length === 0) {
        for (const m of media) {
          kids.push(
            await create(
              m.type === "video"
                ? { media_type: "VIDEO", video_url: m.url, is_carousel_item: true }
                : {
                  image_url: m.url,
                  is_carousel_item: true,
                  alt_text: m.alt ?? undefined,
                  user_tags: tags(m.user_tags),
                },
            ),
          );
        }
        await sql`update ig.posts set child_container_ids = ${sql.array(kids)} where id = ${post.id}`;
      }
      for (const k of kids) {
        const s = await graph(ctx.v, "GET", k, ctx.token, { fields: "status_code,status" });
        if (s.status_code === "ERROR" || s.status_code === "EXPIRED") {
          await sql`update ig.posts set child_container_ids = null where id = ${post.id}`;
          kids = [];
          throw new PostError(`Carousel item failed: ${s.status ?? s.status_code}`, s.status_code === "EXPIRED");
        }
        if (s.status_code !== "FINISHED") throw new Defer(60, "carousel items still processing");
      }
      return await create({ media_type: "CAROUSEL", children: kids.join(","), caption, is_ai_generated: ai });
    }
    default:
      throw new PostError(`Unsupported kind: ${post.kind}`, false);
  }
}

async function waitFinished(ctx: Ctx, id: string, deadline: number): Promise<Row> {
  for (;;) {
    const s = await graph(ctx.v, "GET", id, ctx.token, { fields: "status_code,status" });
    if (s.status_code !== "IN_PROGRESS") return s;
    if (Date.now() + 8_000 > deadline) return s;
    await sleep(5_000);
  }
}

/** Container already PUBLISHED but we never recorded it (crash/timeout): find the media, don't re-publish. */
async function recover(ctx: Ctx, post: Row): Promise<Row> {
  const since = new Date((post.publish_requested_at ? new Date(post.publish_requested_at).getTime() : Date.now()) - 120_000);
  const r = await graph<{ data: Array<{ id: string; timestamp: string }> }>(
    ctx.v,
    "GET",
    `${ctx.igId}/media`,
    ctx.token,
    { fields: "id,timestamp", limit: 10 },
  );
  const found = r.data.find((m) => new Date(m.timestamp) >= since);
  if (!found) {
    throw new PostError(
      "Container reports PUBLISHED but the media could not be located; check Instagram manually. Not retrying to avoid a duplicate.",
      false,
    );
  }
  return await finalize(ctx, post, found.id);
}

async function finalize(ctx: Ctx, post: Row, mediaId: string): Promise<Row> {
  let permalink: string | null = null;
  try {
    permalink = (await graph(ctx.v, "GET", mediaId, ctx.token, { fields: "permalink" })).permalink ?? null;
  } catch { /* permalink is cosmetic */ }
  await sql`
    update ig.posts set status = 'published', ig_media_id = ${mediaId}, permalink = ${permalink},
      published_at = now(), error = null, locked_at = null, next_attempt_at = null
    where id = ${post.id}`;
  await logEvent(post.id, "published", { ig_media_id: mediaId, permalink });
  await resolveAlert(`post_failed:${post.id}`);
  return { id: post.id, outcome: "published", ig_media_id: mediaId, permalink };
}

async function handleFailure(post: Row, e: unknown): Promise<Row> {
  const msg = redact(e instanceof Error ? e.message : String(e));

  if (e instanceof Defer) {
    await sql`
      update ig.posts set status = 'approved', locked_at = null,
        next_attempt_at = now() + (${e.seconds}::int * interval '1 second')
      where id = ${post.id}`;
    await logEvent(post.id, "deferred", { reason: msg, seconds: e.seconds });
    return { id: post.id, outcome: "deferred", reason: msg };
  }

  let retry = true;
  if (e instanceof GraphError) {
    if (e.kind === "auth") {
      await sql`update ig.config set token_status = 'invalid' where id`;
      await raiseAlert(
        "auth_failure",
        "critical",
        `Graph API auth/permission error (code ${e.code}): ${msg}. Publishing is halted until the token is fixed.`,
      );
      await sql`
        update ig.posts set status = 'approved', locked_at = null, error = ${msg},
          next_attempt_at = now() + interval '1 hour'
        where id = ${post.id}`;
      await logEvent(post.id, "halted_auth", { code: e.code, message: msg });
      return { id: post.id, outcome: "halted_auth" };
    }
    if (e.kind === "permanent" && !RETRYABLE_SUBCODES.has(e.subcode ?? 0)) retry = false;
  } else if (e instanceof PostError) {
    retry = e.retry;
  }

  const attempts = (post.attempts ?? 0) + 1;
  if (!retry || attempts >= post.max_attempts) {
    await sql`
      update ig.posts set status = 'failed', attempts = ${attempts}, error = ${msg}, locked_at = null
      where id = ${post.id}`;
    await logEvent(post.id, "failed", { attempts, message: msg });
    await raiseAlert(`post_failed:${post.id}`, "critical", `Post ${post.id} failed after ${attempts} attempt(s): ${msg}`);
    return { id: post.id, outcome: "failed", error: msg };
  }
  const delay = Math.min(2 ** attempts * 120, 3600);
  await sql`
    update ig.posts set status = 'approved', attempts = ${attempts}, error = ${msg}, locked_at = null,
      next_attempt_at = now() + (${delay}::int * interval '1 second')
    where id = ${post.id}`;
  await logEvent(post.id, "retry_scheduled", { attempts, delay_seconds: delay, message: msg });
  return { id: post.id, outcome: "retry_scheduled", attempts, delay_seconds: delay };
}

// ------------------------------------------------------------------- health
const REQUIRED_SCOPES = ["instagram_basic", "instagram_content_publish", "pages_show_list"];
const OPTIONAL_SCOPES = ["instagram_manage_insights", "instagram_manage_comments", "pages_read_engagement"];

async function health() {
  const cfg = await getCfg();
  const token = await getSecret("meta_page_token");
  const { id: appId, secret: appSecret } = await appCreds();
  if (!cfg.ig_user_id || !token) {
    await raiseAlert("not_configured", "warn", "Instagram account not configured. Run the bootstrap action.");
    return { status: "not_configured" };
  }
  if (!appId || !appSecret) throw new Error("META_APP_ID / META_APP_SECRET edge-function secrets are required for health checks.");

  const dbg = await graph<{
    data: { is_valid: boolean; expires_at?: number; data_access_expires_at?: number; scopes?: string[] };
  }>(cfg.api_version, "GET", "debug_token", `${appId}|${appSecret}`, { input_token: token });
  const d = dbg.data;
  const scopes = d.scopes ?? [];
  const expiresAt = d.expires_at ? new Date(d.expires_at * 1000) : null;
  const dataAccess = d.data_access_expires_at ? new Date(d.data_access_expires_at * 1000) : null;
  const daysLeft = (t: Date) => Math.floor((t.getTime() - Date.now()) / 86_400_000);

  await sql`
    update ig.config set token_status = ${d.is_valid ? "valid" : "invalid"},
      token_expires_at = ${expiresAt}, data_access_expires_at = ${dataAccess},
      granted_scopes = ${sql.array(scopes)}, last_health_at = now()
    where id`;

  if (!d.is_valid) {
    await raiseAlert("token_invalid", "critical", "Page token is invalid. Re-run bootstrap with a fresh token from Graph API Explorer.");
  } else {
    await resolveAlert("token_invalid");
    await resolveAlert("auth_failure");
  }

  if (expiresAt && daysLeft(expiresAt) <= 7) {
    await raiseAlert("token_expiring", "warn", `Token expires in ${daysLeft(expiresAt)} day(s).`);
  } else await resolveAlert("token_expiring");

  if (dataAccess && daysLeft(dataAccess) <= 14) {
    await raiseAlert(
      "data_access_expiring",
      "warn",
      `Data access expires in ${daysLeft(dataAccess)} day(s) (${dataAccess.toISOString().slice(0, 10)}). Re-authorise to renew.`,
    );
  } else await resolveAlert("data_access_expiring");

  const missingRequired = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
  if (missingRequired.length) {
    await raiseAlert("missing_scopes", "critical", `Missing required permissions: ${missingRequired.join(", ")}`);
  } else await resolveAlert("missing_scopes");

  let account: Row | null = null;
  try {
    account = await graph(cfg.api_version, "GET", cfg.ig_user_id, token, { fields: "username,media_count,followers_count" });
    await resolveAlert("account_unreachable");
  } catch (e) {
    await raiseAlert("account_unreachable", "critical", `Cannot read the Instagram account: ${redact((e as Error).message)}`);
  }

  return {
    status: d.is_valid ? "ok" : "invalid",
    account,
    token: { expires_at: expiresAt, never_expires: expiresAt === null, data_access_expires_at: dataAccess },
    scopes,
    missing_required: missingRequired,
    missing_optional: OPTIONAL_SCOPES.filter((s) => !scopes.includes(s)),
  };
}

// --------------------------------------------------------------------- sync
async function sync() {
  const { cfg, ctx, skip } = await context();
  if (skip) return { status: skip };
  const { v, igId, token } = ctx!;
  const scopes = cfg.granted_scopes;
  const out = { media: 0, account_metrics: 0, media_metrics: 0, comments: 0, replies_sent: 0, skipped: [] as string[] };

  // Media list (instagram_basic).
  const list = await graph<{ data: Row[] }>(v, "GET", `${igId}/media`, token, {
    fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count",
    limit: 50,
  });
  for (const m of list.data) {
    await sql`
      insert into ig.media (ig_media_id, caption, media_type, media_product_type, permalink, posted_at, like_count, comments_count, synced_at)
      values (${m.id}, ${m.caption ?? null}, ${m.media_type ?? null}, ${m.media_product_type ?? null}, ${m.permalink ?? null},
              ${m.timestamp ?? null}, ${m.like_count ?? null}, ${m.comments_count ?? null}, now())
      on conflict (ig_media_id) do update set caption = excluded.caption, media_type = excluded.media_type,
        media_product_type = excluded.media_product_type, permalink = excluded.permalink, posted_at = excluded.posted_at,
        like_count = excluded.like_count, comments_count = excluded.comments_count, synced_at = now()`;
    out.media++;
  }
  const recent = list.data
    .filter((m) => m.timestamp && Date.now() - new Date(m.timestamp).getTime() < 30 * 86_400_000)
    .slice(0, 25);

  // Insights (instagram_manage_insights).
  if (scopes.includes("instagram_manage_insights")) {
    const until = Math.floor(Date.now() / 1000);
    const since = until - 29 * 86_400;
    for (const metric of ["reach", "follower_count"]) {
      try {
        const r = await graph<{ data: Row[] }>(v, "GET", `${igId}/insights`, token, { metric, period: "day", since, until });
        for (const val of r.data?.[0]?.values ?? []) {
          await sql`
            insert into ig.account_insights (day, metric, value) values (${String(val.end_time).slice(0, 10)}, ${metric}, ${val.value})
            on conflict (day, metric) do update set value = excluded.value, fetched_at = now()`;
          out.account_metrics++;
        }
      } catch (e) {
        out.skipped.push(`account:${metric}: ${redact((e as Error).message)}`);
      }
    }
    try {
      const r = await graph<{ data: Row[] }>(v, "GET", `${igId}/insights`, token, {
        metric: "views,profile_views,accounts_engaged,total_interactions,likes,comments,shares,saves",
        metric_type: "total_value",
        period: "day",
        since: until - 86_400,
        until,
      });
      const today = new Date().toISOString().slice(0, 10);
      for (const m of r.data ?? []) {
        if (m.total_value?.value === undefined) continue;
        await sql`
          insert into ig.account_insights (day, metric, value) values (${today}, ${"total_" + m.name}, ${m.total_value.value})
          on conflict (day, metric) do update set value = excluded.value, fetched_at = now()`;
        out.account_metrics++;
      }
    } catch (e) {
      out.skipped.push(`account:totals: ${redact((e as Error).message)}`);
    }

    const metricsFor = (m: Row) => m.media_product_type === "STORY" ? [] : ["views", "reach", "saved", "shares", "total_interactions", "likes", "comments"];
    const store = async (id: string, data: Row[]) => {
      for (const x of data ?? []) {
        const value = x.values?.[0]?.value ?? x.total_value?.value;
        if (value === undefined) continue;
        await sql`
          insert into ig.media_insights (ig_media_id, metric, value) values (${id}, ${x.name}, ${value})
          on conflict (ig_media_id, metric) do update set value = excluded.value, fetched_at = now()`;
        out.media_metrics++;
      }
    };
    for (const m of recent) {
      const metrics = metricsFor(m);
      if (!metrics.length) continue;
      try {
        await store(m.id, (await graph<{ data: Row[] }>(v, "GET", `${m.id}/insights`, token, { metric: metrics.join(",") })).data);
      } catch {
        // A metric unsupported for this media type fails the whole call: retry one by one.
        for (const metric of metrics) {
          try {
            await store(m.id, (await graph<{ data: Row[] }>(v, "GET", `${m.id}/insights`, token, { metric })).data);
          } catch { /* unsupported for this media */ }
        }
      }
    }
  } else out.skipped.push("insights: instagram_manage_insights not granted");

  // Comments (instagram_manage_comments).
  if (scopes.includes("instagram_manage_comments")) {
    for (const m of recent) {
      try {
        const r = await graph<{ data: Row[] }>(v, "GET", `${m.id}/comments`, token, {
          fields: "id,text,username,timestamp,like_count,replies{id,text,username,timestamp,like_count}",
          limit: 50,
        });
        for (const c of r.data ?? []) {
          const rows = [{ ...c, parent: null as string | null }, ...(c.replies?.data ?? []).map((x: Row) => ({ ...x, parent: c.id }))];
          for (const x of rows) {
            await sql`
              insert into ig.comments (id, ig_media_id, parent_id, username, body, posted_at, like_count, synced_at)
              values (${x.id}, ${m.id}, ${x.parent}, ${x.username ?? null}, ${x.text ?? null}, ${x.timestamp ?? null}, ${x.like_count ?? null}, now())
              on conflict (id) do update set body = excluded.body, like_count = excluded.like_count, synced_at = now()`;
            out.comments++;
          }
        }
      } catch (e) {
        out.skipped.push(`comments:${m.id}: ${redact((e as Error).message)}`);
      }
    }
    // Send queued replies (reply_status = 'queued').
    const queued = await sql`select id, reply_text from ig.comments where reply_status = 'queued' and reply_text is not null limit 20`;
    for (const c of queued) {
      try {
        await graph(v, "POST", `${c.id}/replies`, token, { message: c.reply_text });
        await sql`update ig.comments set reply_status = 'sent', replied_at = now(), reply_error = null where id = ${c.id}`;
        out.replies_sent++;
      } catch (e) {
        await sql`update ig.comments set reply_status = 'failed', reply_error = ${redact((e as Error).message)} where id = ${c.id}`;
      }
    }
  } else out.skipped.push("comments: instagram_manage_comments not granted");

  await sql`update ig.config set last_sync_at = now() where id`;
  return { status: "ok", ...out };
}
