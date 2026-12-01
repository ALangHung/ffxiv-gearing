// 配裝最佳化問題回報的接收端（Cloudflare Worker）。前端見 ../../src/optimizerReport.ts，資料表見 ../schema.sql。
//
// 只提供 POST /reports 新增回報，不提供讀取；重播腳本（../../test/optimizer/replay.ts）以 D1 的 REST API 唯讀取回。
// 免費方案每次請求只有 10 ms CPU 時間，而計算輸入可達數百 KB，因此 Worker 不解析回報內容：
// 原始 JSON 直接交給 D1，以 JSON 函式拆成各欄位，內容是否合法由資料表的 CHECK 約束判斷（等待 D1 的時間不計入 CPU 時間）。
//
// 通知（設定 DISCORD_WEBHOOK_URL 這個 secret 才會啟用）：
// - 新增回報後資料庫大小超過 SIZE_ALERT_MB 的門檻時，每個門檻每天最多通知一次；
// - 寫入失敗（回應 500，例如資料庫已滿）時，每小時最多通知一次；
// - 每週摘要：排程（wrangler.jsonc 的 triggers，日本時間每週二 10:00）通知過去一週的回報筆數與資料庫大小。
// 通知在回應送出後才執行（waitUntil），不會延遲回報請求。

// 只用到 Workers 與 D1 的一小部分，自行宣告型別，不必為了型別檢查安裝 @cloudflare/workers-types
interface D1Result<T = Record<string, unknown>> {
  results: T[],
  meta: { changes: number, size_after: number },
}

interface D1PreparedStatement {
  bind: (...values: unknown[]) => D1PreparedStatement,
  run: <T = Record<string, unknown>>() => Promise<D1Result<T>>,
}

interface D1Database {
  prepare: (query: string) => D1PreparedStatement,
}

interface ExecutionContext {
  waitUntil: (promise: Promise<unknown>) => void,
}

interface ScheduledController {
  /** 排程預定執行的時間（毫秒） */
  scheduledTime: number,
}

interface Env {
  DB: D1Database,
  /** 允許的來源，以空白分隔；瀏覽器以外的請求沒有 Origin，不受此限制 */
  ALLOWED_ORIGINS: string,
  /** 資料庫大小的通知門檻（MB），以空白分隔 */
  SIZE_ALERT_MB: string,
  /** Discord 頻道的 Webhook 網址（secret），未設定時不通知 */
  DISCORD_WEBHOOK_URL?: string,
}

/** 請求內容上限（位元組）；各欄位的大小限制由資料表的 CHECK 約束判斷 */
const MAX_BODY_BYTES = 2_000_000;

/** D1 免費方案的單一資料庫容量上限（MB），只用於通知內容 */
const D1_FREE_LIMIT_MB = 500;

const MB = 1024 * 1024;

/** 目前的資料庫大小：1 MB 以上為「X / 500 MB」，未滿 1 MB 改以 KB 呈現，避免顯示為 0.0 */
const formatSize = (bytes: number) => bytes >= MB ?
  `目前 ${(bytes / MB).toFixed(1)} / ${D1_FREE_LIMIT_MB} MB` :
  `目前 ${Math.round(bytes / 1024)} KB / ${D1_FREE_LIMIT_MB} MB`;

// ?1 為原始 JSON。-> 取出 JSON 文字（物件欄位），->> 取出 SQL 值（純量欄位）；JSON null 一律視為未提供。
const INSERT_REPORT = `
insert into optimizer_reports (run_id, kind, elapsed_ms, error, app, client, result, input)
select ?1 ->> '$.run_id', ?1 ->> '$.kind', ?1 ->> '$.elapsed_ms', ?1 ->> '$.error',
  coalesce(nullif(?1 -> '$.app', 'null'), '{}'), coalesce(nullif(?1 -> '$.client', 'null'), '{}'),
  nullif(?1 -> '$.result', 'null'), nullif(?1 -> '$.input', 'null')
where json_valid(?1) and json_type(?1) = 'object'`;

function json(status: number, body: unknown, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// ---- 通知

/** D1 無法使用（例如資料庫已滿）時，改以記憶體記錄已通知的 key；只在同一個 isolate 內有效，用於避免連續大量通知 */
const notifiedInMemory = new Set<string>();

async function sendDiscord(env: Env, content: string): Promise<void> {
  const res = await fetch(env.DISCORD_WEBHOOK_URL!, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 不解析訊息中的 @everyone 等提及，避免回報內容（錯誤訊息）觸發
    body: JSON.stringify({ username: '配裝器回報警示', content, allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) throw new Error(`Discord 回應 ${res.status}：${await res.text()}`);
}

/** 同一個 key 只通知一次：搶先在 notifications 寫入 key 的請求才送出，送出失敗時移除 key 以便之後重試 */
async function notifyOnce(env: Env, key: string, content: () => Promise<string>): Promise<void> {
  if (env.DISCORD_WEBHOOK_URL === undefined || env.DISCORD_WEBHOOK_URL === '') return;
  let claimedInDb = false;
  try {
    const { meta } = await env.DB.prepare('insert or ignore into notifications (key) values (?1)').bind(key).run();
    if (meta.changes === 0) return;
    claimedInDb = true;
  } catch {
    if (notifiedInMemory.has(key)) return;
  }
  notifiedInMemory.add(key);
  try {
    await sendDiscord(env, await content());
  } catch (error) {
    console.error('送出通知失敗', error);
    notifiedInMemory.delete(key);
    if (claimedInDb) await env.DB.prepare('delete from notifications where key = ?1').bind(key).run().catch(() => undefined);
  }
}

/** 資料庫大小超過門檻時通知（只通知超過的最高門檻） */
async function checkSize(env: Env, sizeBytes: number): Promise<void> {
  const thresholds = env.SIZE_ALERT_MB.split(/\s+/).map(Number).filter(n => n > 0).sort((a, b) => b - a);
  const threshold = thresholds.find(mb => sizeBytes >= mb * MB);
  if (threshold === undefined) return;
  const today = new Date().toISOString().slice(0, 10);
  await notifyOnce(env, `size-${threshold}MB-${today}`, async () => {
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const { results: [ stats ] } = await env.DB.prepare(`select count(*) as total,
      count(case when created_at >= ?1 then 1 end) as lastHour from optimizer_reports`).bind(hourAgo)
      .run<{ total: number, lastHour: number }>();
    // 最高的門檻以 🚨 標示，其餘以 ⚠️ 標示
    return [
      `${threshold === thresholds[0] ? '🚨' : '⚠️'} 資料庫已超過 ${threshold} MB`,
      formatSize(sizeBytes),
      `共 ${stats.total} 筆回報，最近一小時新增 ${stats.lastHour} 筆。`,
    ].join('\n');
  });
}

/** 寫入失敗時通知 */
async function reportFailure(env: Env, message: string): Promise<void> {
  const hour = new Date().toISOString().slice(0, 13);
  await notifyOnce(env, `error-${hour}`, async () => `❌ 回報寫入失敗\n${message.slice(0, 500)}`);
}

/** 每週摘要：過去一週（排程時間往前 7 天）的回報筆數與目前的資料庫大小 */
async function weeklySummary(env: Env, scheduledTime: number): Promise<void> {
  const since = new Date(scheduledTime - 7 * 24 * 3600_000).toISOString();
  // 以排程日期為 key，排程重複執行時也只通知一次
  await notifyOnce(env, `weekly-${new Date(scheduledTime).toISOString().slice(0, 10)}`, async () => {
    const { results: [ stats ], meta } = await env.DB.prepare(
      'select count(*) as count from optimizer_reports where created_at >= ?1').bind(since).run<{ count: number }>();
    return [
      '📊 每週回報摘要',
      `過去一週收到 ${stats.count} 筆回報`,
      formatSize(meta.size_after),
    ].join('\n');
  });
}

// ---- 請求處理

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = request.headers.get('Origin');
    if (origin !== null && !env.ALLOWED_ORIGINS.split(/\s+/).includes(origin)) {
      return json(403, { message: '不允許的來源' }, {});
    }
    const cors: Record<string, string> = origin !== null ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};

    if (new URL(request.url).pathname !== '/reports') return json(404, { message: '找不到此路徑' }, cors);
    // 前端以 text/plain 送出，屬於簡單請求不會預檢；仍回應預檢，以免日後加上標頭時失敗
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }
    if (request.method !== 'POST') return json(405, { message: '只接受 POST' }, { ...cors, 'Allow': 'POST, OPTIONS' });

    if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY_BYTES) {
      return json(413, { message: '回報內容過大' }, cors);
    }
    const body = await request.text();
    // 字元數不大於位元組數，超過時位元組數必定也超過
    if (body.length > MAX_BODY_BYTES) return json(413, { message: '回報內容過大' }, cors);

    try {
      const { meta } = await env.DB.prepare(INSERT_REPORT).bind(body).run();
      if (meta.changes !== 1) return json(400, { message: '回報內容不是 JSON 物件' }, cors);
      ctx.waitUntil(checkSize(env, meta.size_after));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 違反 CHECK、NOT NULL 或欄位型別（strict）的約束，或 JSON 格式錯誤：回報內容有誤
      if (/constraint|malformed JSON/i.test(message)) return json(400, { message }, cors);
      console.error('新增回報失敗', error);
      ctx.waitUntil(reportFailure(env, message));
      return json(500, { message: '新增回報失敗' }, cors);
    }
    return new Response(null, { status: 201, headers: cors });
  },

  /** 排程只有每週摘要一種（見 wrangler.jsonc 的 triggers） */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(weeklySummary(env, controller.scheduledTime));
  },
};
