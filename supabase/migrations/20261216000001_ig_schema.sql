-- Instagram publishing pipeline: isolated `ig` schema.
-- Nothing here touches `public`. The schema is NOT exposed through PostgREST;
-- only the `ig-publisher` edge function (direct DB connection) reads and writes it.

create schema if not exists ig;
revoke all on schema ig from public, anon, authenticated;

create type ig.post_kind as enum ('image', 'carousel', 'reel', 'story_image', 'story_video');
create type ig.post_status as enum ('draft', 'approved', 'publishing', 'published', 'failed', 'cancelled');

-- ---------------------------------------------------------------- config
create table ig.config (
  id boolean primary key default true check (id),
  api_version text not null default 'v24.0',
  page_id text,
  page_name text,
  ig_user_id text,
  ig_username text,
  token_status text not null default 'unconfigured'
    check (token_status in ('unconfigured', 'valid', 'invalid')),
  token_expires_at timestamptz,            -- null = never expires
  data_access_expires_at timestamptz,
  granted_scopes text[] not null default '{}',
  publishing_paused boolean not null default false,
  last_health_at timestamptz,
  last_sync_at timestamptz,
  updated_at timestamptz not null default now()
);
insert into ig.config (id) values (true);

-- ----------------------------------------------------------------- posts
-- media: [{"url": "https://...", "type": "image" | "video"}]
-- Only status = 'approved' is ever published. 'draft' needs a human approval.
create table ig.posts (
  id uuid primary key default gen_random_uuid(),
  kind ig.post_kind not null,
  caption text not null default '' check (char_length(caption) <= 2200),
  media jsonb not null
    check (jsonb_typeof(media) = 'array' and jsonb_array_length(media) between 1 and 10),
  cover_url text,
  share_to_feed boolean not null default true,
  alt_text text,
  publish_at timestamptz not null,
  status ig.post_status not null default 'draft',
  attempts int not null default 0,
  max_attempts int not null default 5,
  next_attempt_at timestamptz,
  locked_at timestamptz,
  child_container_ids text[],
  container_id text,
  publish_requested_at timestamptz,
  ig_media_id text,
  permalink text,
  error text,
  approved_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (kind = 'carousel' or jsonb_array_length(media) = 1),
  check (kind <> 'carousel' or jsonb_array_length(media) >= 2)
);
create index posts_due_idx on ig.posts (publish_at) where status in ('approved', 'publishing');

create table ig.post_events (
  id bigserial primary key,
  post_id uuid not null references ig.posts (id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null,
  detail jsonb not null default '{}'
);
create index post_events_post_idx on ig.post_events (post_id, at);

-- ---------------------------------------------------------------- alerts
create table ig.alerts (
  id bigserial primary key,
  code text not null,
  level text not null check (level in ('info', 'warn', 'critical')),
  message text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  notified_at timestamptz
);
create unique index alerts_open_code_idx on ig.alerts (code) where resolved_at is null;

-- -------------------------------------------------- insights and comments
create table ig.media (
  ig_media_id text primary key,
  caption text,
  media_type text,
  media_product_type text,
  permalink text,
  posted_at timestamptz,
  like_count int,
  comments_count int,
  synced_at timestamptz not null default now()
);

create table ig.media_insights (
  ig_media_id text not null,
  metric text not null,
  value numeric not null,
  fetched_at timestamptz not null default now(),
  primary key (ig_media_id, metric)
);

create table ig.account_insights (
  day date not null,
  metric text not null,
  value numeric not null,
  fetched_at timestamptz not null default now(),
  primary key (day, metric)
);

create table ig.comments (
  id text primary key,
  ig_media_id text not null,
  parent_id text,
  username text,
  body text,
  posted_at timestamptz,
  like_count int,
  reply_status text not null default 'none' check (reply_status in ('none', 'queued', 'sent', 'failed')),
  reply_text text,
  reply_error text,
  replied_at timestamptz,
  synced_at timestamptz not null default now()
);
create index comments_media_idx on ig.comments (ig_media_id, posted_at desc);
create index comments_reply_idx on ig.comments (reply_status) where reply_status = 'queued';

-- Defence in depth: RLS on, no policies, schema not exposed.
alter table ig.config enable row level security;
alter table ig.posts enable row level security;
alter table ig.post_events enable row level security;
alter table ig.alerts enable row level security;
alter table ig.media enable row level security;
alter table ig.media_insights enable row level security;
alter table ig.account_insights enable row level security;
alter table ig.comments enable row level security;

-- --------------------------------------------------------------- helpers
create function ig.touch() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger posts_touch before update on ig.posts
  for each row execute function ig.touch();
create trigger config_touch before update on ig.config
  for each row execute function ig.touch();

-- Moving a post to 'approved' stamps approved_at once.
create function ig.stamp_approval() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status = 'approved' and new.approved_at is null then
    new.approved_at := now();
  end if;
  return new;
end $$;
create trigger posts_stamp_approval before insert or update on ig.posts
  for each row execute function ig.stamp_approval();

-- Atomically claim the next due post. SKIP LOCKED makes overlapping ticks safe;
-- rows stuck in 'publishing' for >10 minutes (crashed run) are reclaimed.
create function ig.claim_due_posts(p_limit int default 1)
returns setof ig.posts
language sql security definer set search_path = '' as $$
  update ig.posts p
     set status = 'publishing', locked_at = now()
   where p.id in (
     select id from ig.posts
      where (status = 'approved'
             and publish_at <= now()
             and coalesce(next_attempt_at, now()) <= now())
         or (status = 'publishing' and locked_at < now() - interval '10 minutes')
      order by publish_at
      limit p_limit
      for update skip locked)
  returning p.*;
$$;

create function ig.raise_alert(p_code text, p_level text, p_message text) returns void
language sql security definer set search_path = '' as $$
  insert into ig.alerts (code, level, message) values (p_code, p_level, p_message)
  on conflict (code) where resolved_at is null
  do update set level = excluded.level, message = excluded.message;
$$;

create function ig.resolve_alert(p_code text) returns void
language sql security definer set search_path = '' as $$
  update ig.alerts set resolved_at = now() where code = p_code and resolved_at is null;
$$;

-- Vault wrappers: tokens live encrypted in Supabase Vault, never in a plain table.
create function ig.secret_set(p_name text, p_value text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then
    perform vault.create_secret(p_value, p_name);
  else
    perform vault.update_secret(v_id, p_value);
  end if;
end $$;

create function ig.secret_get(p_name text) returns text
language sql security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = p_name;
$$;

revoke execute on all functions in schema ig from public, anon, authenticated;

-- Shared key pg_cron uses to call the edge function (generated here, never leaves the DB
-- except in the x-ig-key header of the cron request).
select ig.secret_set('ig_cron_key', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
where not exists (select 1 from vault.secrets where name = 'ig_cron_key');

-- -------------------------------------------------------- media storage
-- Public-read bucket so Instagram can fetch media by URL. Writes: service role only.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('ig-media', 'ig-media', true, 104857600,
        array['image/jpeg', 'image/png', 'video/mp4', 'video/quicktime'])
on conflict (id) do nothing;
