// 配裝最佳化問題回報的接收端（Cloudflare Worker）。前端見 ../../src/optimizerReport.ts，資料表見 ../schema.sql。
//
// 只提供 POST /reports 新增回報，不提供讀取；重播腳本（../../test/optimizer/replay.ts）以 D1 的 REST API 唯讀取回。
// 免費方案每次請求只有 10 ms CPU 時間，而計算輸入可達數百 KB，因此 Worker 不解析回報內容：
// 原始 JSON 直接交給 D1，以 JSON 函式拆成各欄位，內容是否合法由資料表的 CHECK 約束判斷（等待 D1 的時間不計入 CPU 時間）。
//
// 通知（由 bot 發到 DISCORD_NOTIFY_CHANNEL_ID 頻道；設定 DISCORD_BOT_TOKEN 這個 secret 且頻道 ID 不為空字串才會啟用）：
// - 新增回報後資料庫大小超過 SIZE_ALERT_MB 的門檻時，每個門檻每天最多通知一次；
// - 寫入失敗（回應 500，例如資料庫已滿）時，每小時最多通知一次；
// - 每週摘要：排程（wrangler.jsonc 的 triggers，日本時間每週二 10:00）通知過去一週的回報筆數與資料庫大小。
// 通知在回應送出後才執行（waitUntil），不會延遲回報請求。
//
// Discord 斜線指令（設定 DISCORD_PUBLIC_KEY 才會啟用，指令以 ../scripts/register-commands.mjs 註冊）：
// Discord 將指令與按鈕點擊送到 POST /interactions。統計內容為日本時間最近一次週二 10:00（即上次每週摘要）起的回報筆數與資料庫大小：
// - /stats 回覆統計，只有下指令的人看得到；
// - 面板：由 bot 在頻道發出帶「查詢」按鈕的訊息，管理員點擊後以最新統計更新面板本身；
// - /panel 刪除目前的面板，在下指令的頻道重新發出（面板位置記錄在 discord_panel 資料表）。
//   面板由 bot 直接發出，不當作指令的回覆，是因為指令的回覆會一直顯示「某人已使用 /指令」；/panel 本身的回覆只有下指令的人看得到，成功時會刪除。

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
  /** Discord bot 的 Token（secret），用於主動發出通知；未設定時不通知 */
  DISCORD_BOT_TOKEN?: string,
  /** 通知發送的頻道 ID；空字串時不通知 */
  DISCORD_NOTIFY_CHANNEL_ID: string,
  /** Discord Application 的 Public Key（十六進位），用於驗證斜線指令的簽章；空字串時不受理斜線指令 */
  DISCORD_PUBLIC_KEY: string,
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

/** 以 bot 身分呼叫 Discord API（path 為 /api/v10 之後的部分）；失敗時拋出含錯誤內容的例外 */
async function discordApi(env: Env, method: string, path: string, body?: unknown): Promise<Response> {
  const res = await fetch(`https://discord.com/api/v10${path}`, {
    method,
    headers: {
      'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}`,
      ...body !== undefined ? { 'Content-Type': 'application/json' } : {},
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  // 50001：bot 不在伺服器或看不到頻道；50013：缺少權限；10008：訊息不存在
  if (!res.ok) throw new Error(`Discord 回應 ${res.status}：${await res.text()}`);
  return res;
}

/** 以 bot 身分在通知頻道發出訊息；bot 需能在該頻道檢視與傳送訊息（邀請網址見 README） */
async function sendDiscord(env: Env, content: string): Promise<void> {
  // 不解析訊息中的 @everyone 等提及，避免回報內容（錯誤訊息）觸發
  await discordApi(env, 'POST', `/channels/${env.DISCORD_NOTIFY_CHANNEL_ID}/messages`,
    { content, allowed_mentions: { parse: [] } });
}

/** 同一個 key 只通知一次：搶先在 notifications 寫入 key 的請求才送出，送出失敗時移除 key 以便之後重試 */
async function notifyOnce(env: Env, key: string, content: () => Promise<string>): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN || env.DISCORD_NOTIFY_CHANNEL_ID === '') return;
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

/** 指定時間（毫秒）之後的回報筆數，以及目前的資料庫大小（位元組） */
async function statsSince(env: Env, since: number): Promise<{ count: number, size: number }> {
  const { results: [ stats ], meta } = await env.DB.prepare(
    'select count(*) as count from optimizer_reports where created_at >= ?1')
    .bind(new Date(since).toISOString()).run<{ count: number }>();
  return { count: stats.count, size: meta.size_after };
}

/** 每週摘要：過去一週（排程時間往前 7 天）的回報筆數與目前的資料庫大小 */
async function weeklySummary(env: Env, scheduledTime: number): Promise<void> {
  // 以排程日期為 key，排程重複執行時也只通知一次
  await notifyOnce(env, `weekly-${new Date(scheduledTime).toISOString().slice(0, 10)}`, async () => {
    const { count, size } = await statsSince(env, scheduledTime - 7 * 24 * 3600_000);
    return [
      '📊 每週回報摘要',
      `過去一週收到 ${count} 筆回報`,
      formatSize(size),
    ].join('\n');
  });
}

// ---- Discord 斜線指令

/** 日本時間與 UTC 的時差（日本沒有日光節約時間） */
const JST_OFFSET = 9 * 3600_000;

/** 最近一個已經過去（含此刻）的日本時間週二 10:00，與每週摘要的排程時間相同 */
function lastTuesday10Jst(now: number): number {
  const jst = new Date(now + JST_OFFSET);
  const daysSince = (jst.getUTCDay() - 2 + 7) % 7;
  const time = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() - daysSince, 10) - JST_OFFSET;
  // 今天是週二但還沒到 10:00 時，改取前一週
  return time > now ? time - 7 * 24 * 3600_000 : time;
}

/**
 * Discord 的時間標記：由 Discord 依檢視者的語言與時區顯示，例如 f 為「2026年12月1日 10:00」、R 為「3 分鐘前」（會自動更新）。
 * 格式見 Discord 文件的 Message Formatting。
 */
const discordTime = (time: number, style: 'f' | 'R') => `<t:${Math.floor(time / 1000)}:${style}>`;

const hexToBytes = (hex: string) => new Uint8Array(hex.match(/../g)!.map(byte => parseInt(byte, 16)));

/** 驗證請求確實來自 Discord（Ed25519 簽署「時間戳記 + 內容」）；Discord 設定 Endpoint 時會以錯誤的簽章測試，必須拒絕 */
async function verifyDiscord(request: Request, body: string, publicKey: string): Promise<boolean> {
  const signature = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  if (signature === null || timestamp === null || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hexToBytes(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hexToBytes(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

/** 只用到的欄位；完整格式見 Discord 的 Interaction 文件 */
interface Interaction {
  /** 1 為 PING（設定 Endpoint 時的測試），2 為斜線指令，3 為按鈕等訊息元件 */
  type: number,
  application_id: string,
  /** 用於事後更新回覆，有效 15 分鐘 */
  token: string,
  guild_id?: string,
  /** 指令或按鈕所在的頻道 */
  channel_id?: string,
  /** 斜線指令為 name，按鈕為 custom_id */
  data?: { name?: string, custom_id?: string },
  /** 在伺服器中才有；permissions 為點擊者在該頻道的權限（十進位字串的位元旗標） */
  member?: { permissions: string },
  /** 按鈕所在的訊息 */
  message?: { id: string },
}

/** 管理員權限（ADMINISTRATOR）的位元，與斜線指令的 default_member_permissions: '0' 一致 */
const ADMINISTRATOR = 1n << 3n;

/** 面板按鈕的 custom_id；改變時，先前發出的面板按鈕會失效，須以 /panel 重新發出 */
const PANEL_REFRESH = 'stats-refresh';

/** 回報統計的訊息內容：日本時間最近一次週二 10:00 起的回報筆數與目前的資料庫大小 */
async function statsContent(env: Env, now: number): Promise<string[]> {
  const since = lastTuesday10Jst(now);
  const { count, size } = await statsSince(env, since);
  return [
    '📊 回報統計',
    `${discordTime(since, 'f')} 起收到 ${count} 筆回報`,
    formatSize(size),
  ];
}

/** 面板：統計內容、更新時間與查詢按鈕 */
async function panelMessage(env: Env) {
  const now = Date.now();
  return {
    content: [
      ...await statsContent(env, now),
      `最後更新：${discordTime(now, 'f')}（${discordTime(now, 'R')}）`,
    ].join('\n'),
    components: [ {
      type: 1, // ACTION_ROW
      components: [ { type: 2, style: 1, label: '查詢', emoji: { name: '🔄' }, custom_id: PANEL_REFRESH } ], // 按鈕
    } ],
    allowed_mentions: { parse: [] },
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** 記錄目前的面板；ifNone 時只在還沒有紀錄時寫入 */
const savePanel = (env: Env, channelId: string, messageId: string, ifNone = false) => env.DB.prepare(ifNone ?
  'insert or ignore into discord_panel (id, channel_id, message_id) values (1, ?1, ?2)' :
  'insert into discord_panel (id, channel_id, message_id) values (1, ?1, ?2) ' +
  'on conflict (id) do update set channel_id = ?1, message_id = ?2').bind(channelId, messageId).run();

/**
 * /panel：在下指令的頻道發出新的面板，再刪除舊的面板。
 * 先發出新的再刪除舊的，發出失敗時保留舊的面板。bot 需能在該頻道檢視與傳送訊息；刪除自己發出的訊息不需權限。
 * 指令的回覆（只有下指令的人看得到）在完成後刪除；只有需要處理的情況才改為顯示說明。
 */
async function repostPanel(env: Env, interaction: Interaction): Promise<void> {
  const channelId = interaction.channel_id!;
  const notes: string[] = [];
  try {
    const { results: [ old ] } = await env.DB.prepare('select channel_id, message_id from discord_panel where id = 1')
      .run<{ channel_id: string, message_id: string }>();
    const res = await discordApi(env, 'POST', `/channels/${channelId}/messages`, await panelMessage(env));
    const { id } = await res.json() as { id: string };
    await savePanel(env, channelId, id);

    if (old === undefined) {
      notes.push('ℹ️ 已發出新的面板，但沒有舊面板的紀錄；頻道中若還有舊的面板，請手動刪除');
    } else {
      try {
        await discordApi(env, 'DELETE', `/channels/${old.channel_id}/messages/${old.message_id}`);
      } catch (error) {
        // 10008：舊的面板已被手動刪除，不需處理
        if (!errorText(error).includes('10008')) notes.push(`⚠️ 已發出新的面板，但刪除舊的面板失敗：${errorText(error)}`);
      }
    }
  } catch (error) {
    console.error('重新發出面板失敗', error);
    notes.push(`❌ 發出面板失敗，舊的面板保留不變：${errorText(error)}`);
  }

  // 以 interaction token 刪除或更新延遲的回覆，不需 bot token
  const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  const res = notes.length === 0 ?
    await fetch(url, { method: 'DELETE' }) :
    await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: notes.join('\n'), allowed_mentions: { parse: [] } }),
    });
  if (!res.ok) console.error('處理 /panel 的回覆失敗', res.status, await res.text());
}

/** 回覆互動：只有操作的人看得到（ephemeral），且不解析訊息中的提及 */
const ephemeralReply = (content: string) => json(200, {
  type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
  data: { content, flags: 64, allowed_mentions: { parse: [] } },
}, {});

async function handleInteraction(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== 'POST') return json(405, { message: '只接受 POST' }, { 'Allow': 'POST' });
  const body = await request.text();
  if (!await verifyDiscord(request, body, env.DISCORD_PUBLIC_KEY)) return json(401, { message: '簽章錯誤' }, {});

  const interaction = JSON.parse(body) as Interaction;
  switch (interaction.type) {
    case 1: // PING
      return json(200, { type: 1 }, {}); // PONG

    case 2: // 斜線指令（是否可用由註冊時的 default_member_permissions 決定）
      if (interaction.data?.name === 'stats') return ephemeralReply((await statsContent(env, Date.now())).join('\n'));
      if (interaction.data?.name === 'panel') {
        if (!env.DISCORD_BOT_TOKEN) return ephemeralReply('Worker 未設定 DISCORD_BOT_TOKEN，無法發出面板');
        // 呼叫多次 Discord API 可能超過 3 秒的回應期限：先回應「處理中」（只有下指令的人看得到），完成後刪除或更新（見 repostPanel）
        ctx.waitUntil(repostPanel(env, interaction));
        return json(200, { type: 5, data: { flags: 64 } }, {}); // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
      }
      return ephemeralReply(`不支援的指令：${interaction.data?.name}`);

    case 3: { // 按鈕：看得到頻道的人都能點，因此自行檢查是否為管理員
      if (interaction.data?.custom_id !== PANEL_REFRESH) return ephemeralReply('不支援的操作');
      if (interaction.member === undefined || (BigInt(interaction.member.permissions) & ADMINISTRATOR) === 0n) {
        return ephemeralReply('只有伺服器管理員可以查詢');
      }
      // 還沒有面板紀錄時（例如加入 /panel 之前發出的面板），以被點擊的面板作為目前的面板，之後 /panel 才能刪除它
      if (interaction.channel_id !== undefined && interaction.message !== undefined) {
        ctx.waitUntil(savePanel(env, interaction.channel_id, interaction.message.id, true)
          .catch(error => console.error('記錄面板失敗', error)));
      }
      return json(200, { type: 7, data: await panelMessage(env) }, {}); // UPDATE_MESSAGE：更新面板本身
    }

    default:
      return json(400, { message: '不支援的互動類型' }, {});
  }
}

// ---- 請求處理

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Discord 的請求不帶 Origin，以簽章驗證來源
    if (new URL(request.url).pathname === '/interactions' && env.DISCORD_PUBLIC_KEY !== '') {
      return handleInteraction(request, env, ctx);
    }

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
