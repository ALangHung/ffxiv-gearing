// 配裝最佳化問題回報的接收端（Cloudflare Worker）。前端見 ../../src/optimizerReport.ts，資料表見 ../schema.sql。
//
// 只提供 POST /reports 新增回報，不提供讀取；重播腳本（../../test/optimizer/replay.ts）以 D1 的 REST API 唯讀取回。
// 免費方案每次請求只有 10 ms CPU 時間，而計算輸入可達數百 KB，因此 Worker 不解析回報內容：
// 原始 JSON 直接交給 D1，以 JSON 函式拆成各欄位，內容是否合法由資料表的 CHECK 約束判斷（等待 D1 的時間不計入 CPU 時間）。

// 只用到 D1 的一小部分，自行宣告型別，不必為了型別檢查安裝 @cloudflare/workers-types
interface D1Result {
  meta: { changes: number },
}

interface D1PreparedStatement {
  bind: (...values: unknown[]) => D1PreparedStatement,
  run: () => Promise<D1Result>,
}

interface D1Database {
  prepare: (query: string) => D1PreparedStatement,
}

interface Env {
  DB: D1Database,
  /** 允許的來源，以空白分隔；瀏覽器以外的請求沒有 Origin，不受此限制 */
  ALLOWED_ORIGINS: string,
}

/** 請求內容上限（位元組）；各欄位的大小限制由資料表的 CHECK 約束判斷 */
const MAX_BODY_BYTES = 2_000_000;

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 違反 CHECK、NOT NULL 或欄位型別（strict）的約束，或 JSON 格式錯誤：回報內容有誤
      if (/constraint|malformed JSON/i.test(message)) return json(400, { message }, cors);
      console.error('新增回報失敗', error);
      return json(500, { message: '新增回報失敗' }, cors);
    }
    return new Response(null, { status: 201, headers: cors });
  },
};
