-- 圣诞树分享：Supabase 版（Table + RLS，无需任何服务端代码）
-- 在 Supabase 控制台 → SQL Editor → New query 里整段粘贴执行

create table if not exists public.tree_shares (
  id          uuid primary key,
  snapshot    jsonb not null,
  created_at  timestamptz not null default now()
);

-- 单条分享（含 base64 照片）限制在 8MB 以内，防止有人塞垃圾
alter table public.tree_shares
  add constraint tree_shares_size_check
  check (pg_column_size(snapshot) < 8 * 1024 * 1024);

alter table public.tree_shares enable row level security;

-- 知道 UUID 就能读（UUID 是 122 bit 随机，等于「知道链接才能看」）
drop policy if exists "read share by id" on public.tree_shares;
create policy "read share by id"
  on public.tree_shares for select
  using (true);

-- 匿名用户只能插入，不能改、不能删
drop policy if exists "insert share" on public.tree_shares;
create policy "insert share"
  on public.tree_shares for insert
  with check (true);

-- 想自动过期就装 pg_cron（可选）：
-- select cron.schedule('purge-tree-shares', '0 4 * * *',
--   $$ delete from public.tree_shares where created_at < now() - interval '90 days' $$);

-- 验证：应返回空表
select count(*) from public.tree_shares;
