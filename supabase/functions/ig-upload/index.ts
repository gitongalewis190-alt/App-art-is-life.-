import postgres from "npm:postgres@3.4.5";

// Upload-only endpoint for the ig-media bucket. Guarded by its own Vault key (ig_upload_key),
// separate from the publisher key, so it can only ever write media files.
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 20 });
const SB = Deno.env.get("SUPABASE_URL")!;
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MAX_BYTES = 20 * 1024 * 1024;
const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", mp4: "video/mp4" };

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });

async function authorized(req: Request): Promise<boolean> {
  const given = req.headers.get("x-ig-upload-key") ?? "";
  const [r] = await sql`select ig.secret_get('ig_upload_key') as v`;
  const expected = (r?.v as string | null) ?? "";
  if (!expected || given.length !== expected.length) return false;
  let d = 0;
  for (let i = 0; i < given.length; i++) d |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!(await authorized(req))) return json({ error: "unauthorized" }, 401);

  const path = new URL(req.url).searchParams.get("path") ?? "";
  const m = /^[a-z0-9][a-z0-9\-_\/]{0,100}\.(jpe?g|mp4)$/.exec(path);
  if (!m || path.includes("..") || path.includes("//")) return json({ error: "bad path (a-z 0-9 - _ /, .jpg or .mp4)" }, 400);

  const body = new Uint8Array(await req.arrayBuffer());
  if (body.length === 0 || body.length > MAX_BYTES) return json({ error: "empty or too large (max 20 MB)" }, 413);
  const contentType = TYPES[m[1]];
  // Cheap magic-byte check so a mislabelled file can't reach Instagram.
  const isJpeg = body[0] === 0xff && body[1] === 0xd8;
  const isMp4 = body.length > 8 && String.fromCharCode(...body.slice(4, 8)) === "ftyp";
  if ((contentType === "image/jpeg" && !isJpeg) || (contentType === "video/mp4" && !isMp4)) {
    return json({ error: "file content does not match its extension" }, 415);
  }

  const res = await fetch(`${SB}/storage/v1/object/ig-media/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SR}`, apikey: SR, "Content-Type": contentType, "x-upsert": "true", "cache-control": "max-age=31536000" },
    body,
  });
  if (!res.ok) return json({ error: "storage rejected the upload", status: res.status }, 502);
  return json({ path, bytes: body.length, url: `${SB}/storage/v1/object/public/ig-media/${path}` });
});
