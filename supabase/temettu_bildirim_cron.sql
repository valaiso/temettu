-- Temettü bildirimini (.github/workflows/bildirim.yml) Supabase'den zamanında tetikler.
--
-- NEDEN: GitHub'ın kendi zamanlayıcısı 19.10.2026'dan beri zamanlanmış çalışmaların çoğunu düşürüyor. Analiz'deki
-- gibi Supabase'deki pg_cron saatinde GitHub'a "şu işi şimdi çalıştır" (workflow_dispatch) der. GitHub'ın kendi
-- zamanlayıcısı da yedek olarak çalışır; gün bir kez işlenir (iş akışındaki işaret), çift bildirim gelmez.
--
-- ÖNKOŞUL: Analiz deposundaki supabase/github-cron.sql daha önce çalıştırılmış olmalı (ops.github_dispatch
-- fonksiyonu ve kasadaki github_dispatch_token oradan gelir).
--
-- KURULUM (bir kez):
--   1) GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Supabase'de kullanılan
--      anahtarı (Analiz ve tefas-quant'a erişen) aç → Repository access listesine valaiso/temettu'yu ekle → Update.
--      Anahtarın değeri değişmez; Supabase'e yeniden girmen gerekmez.
--   2) Bu dosyanın tamamını Supabase SQL Editor'de çalıştır.
--   3) Kontrol: select jobname, schedule, active from cron.job where jobname like 'temettu-%' order by jobname;
--      Son istekler: select id, status_code, created from net._http_response order by created desc limit 10;
--      (204 = GitHub isteği kabul etti)
--
-- İş adları "gh-" ile başlamaz: Analiz'in github-cron.sql dosyası yeniden çalıştırılınca "gh-%" işlerini siler.
-- Saatler UTC'dir (Türkiye = UTC+3, yaz saati yok).

do $$
declare j record;
begin
  for j in select jobname from cron.job where jobname like 'temettu-bildirim-%' loop
    perform cron.unschedule(j.jobname);
  end loop;
end $$;

-- 08:50 TR hazırlık (09:00'a kadar bekler), 09:25 ve 11:35 TR yedek (gün işlendiyse bir şey yapmaz).
select cron.schedule('temettu-bildirim-0850', '50 5 * * 1-5',
  $$select ops.github_dispatch('temettu', 'bildirim.yml', '{"mod": "otomatik"}')$$);
select cron.schedule('temettu-bildirim-0925', '25 6 * * 1-5',
  $$select ops.github_dispatch('temettu', 'bildirim.yml', '{"mod": "otomatik"}')$$);
select cron.schedule('temettu-bildirim-1135', '35 8 * * 1-5',
  $$select ops.github_dispatch('temettu', 'bildirim.yml', '{"mod": "otomatik"}')$$);
