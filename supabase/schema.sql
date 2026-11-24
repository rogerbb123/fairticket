-- FairTicket 鏈下資料模型（規格書第 15 節）
-- 用法：貼到 Supabase Dashboard → SQL Editor 執行。可重複執行。
--
-- 原則：鏈下只存「不需要信任」或「不該公開」的資料；票券歸屬與款項一律以鏈上為準。
-- 存取權限：
--   events_meta  公開可讀（前端用 publishable key 讀取）；寫入只經由身分驗證服務（驗主辦方簽章）
--   其他資料表   只有後端服務（secret key，繞過 RLS）能讀寫；publishable key 完全讀不到
--   risk_scores  主辦方透過 AI 服務以錢包簽章取得，不直接開放給前端

create table if not exists public.events_meta (
  event_id        bigint primary key,           -- 對應鏈上活動編號
  title           text not null check (char_length(title) <= 80),
  description     text not null default '' check (char_length(description) <= 2000),
  poster_url      text not null default '' check (poster_url = '' or poster_url like 'https://%'),
  venue           text not null default '' check (char_length(venue) <= 120),
  organizer_name  text not null default '' check (char_length(organizer_name) <= 60),
  created_at      timestamptz not null default now()
);

create table if not exists public.pass_requests (
  id                bigint generated always as identity primary key,
  address           text not null,
  event_id          bigint not null,
  nullifier_prefix  text,                       -- 只存前 8 碼（ID-5）；不存 ME ID
  result            text not null,
  requested_at      timestamptz not null default now()
);
create index if not exists pass_requests_addr_time on public.pass_requests (address, requested_at desc);

create table if not exists public.chain_events (
  tx_hash       text not null,
  log_index     integer not null,
  event_name    text not null,
  event_id      bigint,
  token_id      bigint,
  nullifier     text,
  wallet        text,
  block_number  bigint not null,
  block_time    timestamptz not null,
  payload       jsonb not null default '{}'::jsonb,
  primary key (tx_hash, log_index)
);
create index if not exists chain_events_event on public.chain_events (event_id, event_name);

create table if not exists public.funding_edges (
  from_wallet  text not null,
  to_wallet    text not null,
  amount       numeric(78, 0) not null,          -- 最小單位
  block_time   timestamptz not null
);
create index if not exists funding_edges_to on public.funding_edges (to_wallet, block_time);

create table if not exists public.risk_scores (
  event_id     bigint not null,
  nullifier    text not null,
  risk_score   integer not null check (risk_score between 0 and 100),
  level        text not null check (level in ('low', 'medium', 'high')),
  cluster_id   integer,
  top_reasons  jsonb not null default '[]'::jsonb,
  explanation  text not null default '',
  reviewed     boolean not null default false,
  computed_at  timestamptz not null default now(),
  primary key (event_id, nullifier)
);

create table if not exists public.social_posts (      -- P1
  id                bigint generated always as identity primary key,
  raw_text          text not null,
  parsed_json       jsonb,
  matched_token_id  bigint,
  created_at        timestamptz not null default now()
);

create table if not exists public.gate_sessions (
  event_id          bigint not null,
  gate_wallet       text not null,
  device_id         text not null,
  started_at        timestamptz not null default now(),
  pending_checkins  jsonb not null default '[]'::jsonb,
  primary key (event_id, gate_wallet, device_id)
);

-- ── Row Level Security ──
alter table public.events_meta    enable row level security;
alter table public.pass_requests  enable row level security;
alter table public.chain_events   enable row level security;
alter table public.funding_edges  enable row level security;
alter table public.risk_scores    enable row level security;
alter table public.social_posts   enable row level security;
alter table public.gate_sessions  enable row level security;

drop policy if exists "events_meta 公開可讀" on public.events_meta;
create policy "events_meta 公開可讀" on public.events_meta for select to anon, authenticated using (true);
-- 其他資料表不建立任何 policy：anon / authenticated 一律拒絕，只有 secret key（service role）可存取。

-- ── 2026-11-07 第二版：已執行過舊版也可以直接重跑整份 ──
-- AI-6 轉賣貼文依活動查詢
alter table public.social_posts add column if not exists event_id bigint;
create index if not exists social_posts_event on public.social_posts (event_id, created_at desc);
-- 資金轉帳以交易雜湊去重（AI 背景同步會重複送出）
alter table public.funding_edges add column if not exists tx_hash text;
create unique index if not exists funding_edges_tx on public.funding_edges (tx_hash);
-- CK-5 驗票離線模式：記錄最後同步時間
alter table public.gate_sessions add column if not exists updated_at timestamptz not null default now();

-- ── 2026-11-09 第三版：售票方式（抽選／分批搶購）與多票區 ──
-- 票區的價格與張數以鏈上為準；這裡只存顯示用的名稱與顏色，以及主辦方寫的購票須知
alter table public.events_meta add column if not exists zones jsonb not null default '[]'::jsonb;
alter table public.events_meta add column if not exists notice text not null default '' check (char_length(notice) <= 2000);

-- ── 2026-11-09 第四版：活動資訊依「部署」區分 ──
-- 本機鏈每次重開、或測試網重新部署，活動編號都從 1 重來；不區分的話會讀到上一次部署的活動名稱。
-- deployment 由部署腳本產生（鏈 ID:合約地址:部署區塊雜湊前 8 碼），身分驗證服務讀 deployments/<network>.json。
-- 舊資料的 deployment 為空字串，新部署讀不到它們（不會刪除）。
alter table public.events_meta add column if not exists deployment text not null default '';
do $$
begin
  if not exists (
    select 1 from information_schema.key_column_usage
    where table_schema = 'public' and table_name = 'events_meta' and constraint_name = 'events_meta_pkey' and column_name = 'deployment'
  ) then
    alter table public.events_meta drop constraint if exists events_meta_pkey;
    alter table public.events_meta add constraint events_meta_pkey primary key (deployment, event_id);
  end if;
end $$;

-- ── 2026-11-10 第五版：被取消票券的申訴（透明度） ──
-- 只有被主辦方取消票券的原持票錢包能申訴（身分驗證服務會查鏈上 TicketRevoked 確認）；內容只有本人與主辦方看得到，公開的只有件數。
create table if not exists public.appeals (
  deployment   text not null,
  event_id     bigint not null,
  token_id     bigint not null,
  wallet       text not null,                   -- 小寫地址
  reason_code  integer not null,                -- 鏈上的取消原因代碼
  message      text not null check (char_length(message) <= 500),
  status       text not null default 'open' check (status in ('open', 'replied')),
  reply        text check (reply is null or char_length(reply) <= 500),
  created_at   timestamptz not null default now(),
  replied_at   timestamptz,
  primary key (deployment, event_id, token_id)
);
create index if not exists appeals_wallet on public.appeals (deployment, wallet);
alter table public.appeals enable row level security;

-- ── C-7 第六版：鏈下資料依部署區分；保留舊資料 ──
alter table public.risk_scores add column if not exists deployment text not null default '';
alter table public.gate_sessions add column if not exists deployment text not null default '';
alter table public.social_posts add column if not exists deployment text not null default '';
alter table public.pass_requests add column if not exists deployment text not null default '';
do $$
begin
  if not exists (
    select 1 from information_schema.key_column_usage
    where table_schema = 'public' and table_name = 'risk_scores' and constraint_name = 'risk_scores_pkey' and column_name = 'deployment'
  ) then
    alter table public.risk_scores drop constraint if exists risk_scores_pkey;
    alter table public.risk_scores add constraint risk_scores_pkey primary key (deployment, event_id, nullifier);
  end if;
end $$;
do $$
begin
  if not exists (
    select 1 from information_schema.key_column_usage
    where table_schema = 'public' and table_name = 'gate_sessions' and constraint_name = 'gate_sessions_pkey' and column_name = 'deployment'
  ) then
    alter table public.gate_sessions drop constraint if exists gate_sessions_pkey;
    alter table public.gate_sessions add constraint gate_sessions_pkey primary key (deployment, event_id, gate_wallet, device_id);
  end if;
end $$;
do $$
begin
  if not exists (
    select 1 from information_schema.key_column_usage
    where table_schema = 'public' and table_name = 'appeals' and constraint_name = 'appeals_pkey' and column_name = 'wallet'
  ) then
    alter table public.appeals drop constraint if exists appeals_pkey;
    alter table public.appeals add constraint appeals_pkey primary key (deployment, event_id, token_id, wallet);
  end if;
end $$;
create index if not exists social_posts_deployment_event on public.social_posts (deployment, event_id, created_at desc);
create index if not exists pass_requests_deployment_time on public.pass_requests (deployment, requested_at desc);

-- ── 第七版（2026-11-23）：活動圖片、座位圖、分段介紹 ──
-- 主辦方在後台上傳的圖片（海報、座位圖、介紹用圖）由身分驗證服務驗證錢包簽章後，用 secret key 存進公開的 event-images bucket；
-- 粉絲只讀公開網址，不能直接上傳。sections 是 KKTIX 式的分段文案：[{ title, text, images: [https 網址] }]，純文字不含 HTML。
alter table public.events_meta add column if not exists seatmap_url text not null default '' check (seatmap_url = '' or seatmap_url like 'https://%');
alter table public.events_meta add column if not exists sections jsonb not null default '[]'::jsonb;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('event-images', 'event-images', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

-- ── 第八版（2026-11-24）：座位圖可以用網站內建的示範圖 ──
-- 票區在座位圖上的框選位置存在 zones[].area（{ x, y, w, h } 百分比），不需要新欄位。
-- 本機 demo 的示範座位圖放在網站的 /seatmaps/（web/public/seatmaps/），這裡放寬檢查讓它也能存。
alter table public.events_meta drop constraint if exists events_meta_seatmap_url_check;
alter table public.events_meta add constraint events_meta_seatmap_url_check
  check (seatmap_url = '' or seatmap_url like 'https://%' or seatmap_url ~ '^/seatmaps/[a-z0-9-]{1,40}\.(svg|png|webp)$');

-- ── 第九版（2026-11-24）：活動分類與活動相簿 ──
-- category：演唱會 concert、戲劇 theatre、展覽 exhibition、運動 sports、講座 talk、其他 other，空字串＝未分類（與 pass-service sanitizeMeta 一致）。
-- gallery：活動相簿的圖片網址陣列（最多 12 張；網址規則同海報，由身分驗證服務檢查）。
alter table public.events_meta add column if not exists category text not null default ''
  check (category in ('', 'concert', 'theatre', 'exhibition', 'sports', 'talk', 'other'));
alter table public.events_meta add column if not exists gallery jsonb not null default '[]'::jsonb
  check (jsonb_typeof(gallery) = 'array' and jsonb_array_length(gallery) <= 12);
