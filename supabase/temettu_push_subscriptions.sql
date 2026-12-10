-- Temettü bildirim abonelikleri (sitedeki zil düğmesi yazar). Supabase → SQL Editor'de bir kez çalıştır.
-- Analiz'in push_subscriptions tablosundan ayrıdır: Analiz'in 18:00 portföy bildirimi bu cihazlara gitmez,
-- Temettü bildirimi de Analiz uygulamasına gitmez. Gönderen: scripts/temettu_push.py (servis anahtarıyla okur).
create table if not exists public.temettu_push_subscriptions (
  endpoint     text primary key,
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  subscription jsonb not null,
  updated_at   timestamptz not null default now()
);

alter table public.temettu_push_subscriptions enable row level security;
grant select, insert, update, delete on public.temettu_push_subscriptions to authenticated;

-- Herkes yalnızca kendi cihaz aboneliğini görür, ekler, günceller, siler.
drop policy if exists "kendi aboneligi" on public.temettu_push_subscriptions;
create policy "kendi aboneligi" on public.temettu_push_subscriptions
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
