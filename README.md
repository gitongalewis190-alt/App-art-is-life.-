# Instagram publishing pipeline

Publishes to Instagram through the Instagram API with Facebook Login (`graph.facebook.com`).
Runs entirely on Supabase: an isolated `ig` schema, one edge function, and `pg_cron`.

## Layout

| Path | Purpose |
| --- | --- |
| `supabase/migrations/20261216000001_ig_schema.sql` | `ig` schema: queue, alerts, insights, comments, Vault helpers, `ig-media` bucket |
| `supabase/migrations/20261216000002_ig_cron.sql` | `pg_cron` jobs: tick (5 min), health (daily), sync (6 h) |
| `supabase/functions/ig-publisher/` | Edge function. Actions: `tick`, `health`, `sync`, `bootstrap` |

The `ig` schema is not exposed through PostgREST. The function connects directly to the database.
Tokens live in Supabase Vault, never in a plain table. Callers authenticate with the `x-ig-key`
header, which is checked against a key generated in Vault.

## Queue

Insert into `ig.posts`. Only rows with `status = 'approved'` are published; `draft` never goes out.
`media` is `[{"url": "https://...", "type": "image" | "video"}]`. Kinds: `image`, `carousel`, `reel`,
`story_image`, `story_video`. Times are `timestamptz`; plan in `Africa/Nairobi` (UTC+3).

Publishing is idempotent: the container id is stored, `publish_requested_at` is recorded before
`media_publish`, and a retry after a crash checks the container status and locates the existing media
instead of posting twice. Transient errors back off, auth errors halt publishing and raise a critical alert,
and `content_publishing_limit` is checked before each new container.

## Alerts

`ig.alerts` (open rows have `resolved_at is null`): `auth_failure`, `token_invalid`, `token_expiring`,
`data_access_expiring`, `missing_scopes`, `account_unreachable`, `post_failed:<id>`, `not_configured`.

## Secrets

Never commit credentials. `META_APP_ID`, `META_APP_SECRET` and the short-lived token are supplied at
runtime (Vault / request body). See `.env.example` for names only.
