-- 配裝最佳化的問題回報（接收端見 src/index.ts，前端見 ../src/optimizerReport.ts，重播腳本見 ../test/optimizer/replay.ts）
-- 建立資料表：npm run db:init（本機開發用的 D1）／npm run db:init:remote（Cloudflare 上的 D1）；可重複執行。
--
-- 權限設計：
-- - Worker 只提供新增，不提供讀取、修改或刪除。
-- - 重播腳本以只有 D1 讀取權限的 API Token 透過 Cloudflare API 讀取，此 Token 只放在本機的 .env.local。
--
-- JSON 欄位以 TEXT 儲存。Worker 不解析回報內容（免費方案每次請求只有 10 ms CPU 時間），
-- 新增時由 D1 的 JSON 函式拆成各欄位，內容是否合法完全由下列 CHECK 約束判斷。

create table if not exists optimizer_reports (
  id integer primary key autoincrement,  -- 重播腳本以已保存的最大 id 作為取回進度，autoincrement 確保 id 不重複使用
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  run_id text not null,  -- 同一次計算的各筆回報相同（UUID）
  kind text not null,
  elapsed_ms integer,
  error text,
  app text not null default '{}',  -- { version, commit, patch }
  client text not null default '{}',  -- { userAgent, hardwareConcurrency, deviceMemory }
  result text,  -- done：{ damage, gcd, gcdUnmet }
  input text,  -- slow／error：計算輸入（格式見 ../src/optimizerReportFormat.ts）

  constraint optimizer_reports_run_id check (length(run_id) = 36 and ltrim(run_id, '0123456789abcdef-') = ''),
  constraint optimizer_reports_kind check (kind in ('slow', 'error', 'done', 'cancelled', 'abandoned')),
  -- slow 必須附輸入；error 可附可不附（已回報 slow 的計算失敗時不再重複附上）；其餘不附
  constraint optimizer_reports_input_kind check (
    (kind <> 'slow' or input is not null) and (kind in ('slow', 'error') or input is null)),
  constraint optimizer_reports_elapsed check (elapsed_ms is null or elapsed_ms between 0 and 86400000),
  constraint optimizer_reports_error_size check (error is null or length(error) <= 2000),
  constraint optimizer_reports_json check (
    json_valid(app) and json_type(app) = 'object' and
    json_valid(client) and json_type(client) = 'object' and
    (result is null or json_valid(result) and json_type(result) = 'object') and
    (input is null or json_valid(input) and json_type(input) = 'object')),
  constraint optimizer_reports_meta_size check (
    length(cast(app as blob)) <= 1000 and length(cast(client as blob)) <= 2000 and
    (result is null or length(cast(result as blob)) <= 1000)),
  -- 單一職業最寬的品級範圍約數百 KB；D1 單一資料列上限 2 MB，保留其他欄位的空間
  constraint optimizer_reports_input_size check (input is null or length(cast(input as blob)) <= 1900000)
) strict;

create index if not exists optimizer_reports_created_at on optimizer_reports (created_at);
create index if not exists optimizer_reports_run_id on optimizer_reports (run_id);

-- 已送出的通知（見 src/index.ts 的 notifyOnce）：同一個 key 只通知一次，key 含日期或小時，藉此限制通知頻率；
-- 以 insert or ignore 搶先寫入成功的請求才送出，同時有多個請求時也不會重複通知
create table if not exists notifications (
  key text primary key,
  sent_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) strict;

-- 目前的回報統計面板（見 src/index.ts 的 repostPanel）：只有一筆，/panel 重新發出面板時據此刪除舊的面板
create table if not exists discord_panel (
  id integer primary key check (id = 1),
  channel_id text not null,
  message_id text not null
) strict;

-- id 從 1001 開始：先前存在 Supabase 的回報（id 不到 1000）已存入 ../test/optimizer/field-cases，
-- 重播腳本以已保存的最大 id 作為取回進度，新資料庫的 id 必須接續在這之後。
-- 利用 autoincrement 不會產生小於曾用過最大 id 的特性：新增一筆 id 1000 的資料後立即刪除。
insert or ignore into optimizer_reports (id, run_id, kind) values (1000, '00000000-0000-0000-0000-000000000000', 'done');
delete from optimizer_reports where run_id = '00000000-0000-0000-0000-000000000000';
