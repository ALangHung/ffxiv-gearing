// 由 bot 在指定頻道發出回報統計面板（見 ../src/index.ts 的 panelMessage）；發出後可釘選常駐，管理員點擊「查詢」即以最新統計更新面板。
// 以 bot 直接發訊息，而不是以斜線指令回覆，是因為指令的回覆會一直顯示「某人已使用 /指令」。
//
// 用法（在 worker/ 目錄執行）：npm run panel:post            發到 DISCORD_PANEL_CHANNEL_ID 指定的頻道
//                              npm run panel:post -- <頻道 ID> 發到指定的頻道
// 需要環境變數 DISCORD_BOT_TOKEN 與 DISCORD_PANEL_CHANNEL_ID（與 register-commands.mjs 相同，可寫在專案根目錄的 .env.local），
// 且 bot 已加入伺服器並可在該頻道檢視與傳送訊息（邀請網址見 README）。
// 面板的統計在第一次點擊「查詢」時才會填入（這支腳本不連資料庫）。

const { DISCORD_BOT_TOKEN, DISCORD_PANEL_CHANNEL_ID } = process.env;
const channelId = process.argv[2] ?? DISCORD_PANEL_CHANNEL_ID;
if (!channelId || !/^\d{17,20}$/.test(channelId)) {
  console.error('需要頻道 ID：設定環境變數 DISCORD_PANEL_CHANNEL_ID，或執行 npm run panel:post -- <頻道 ID>（在頻道名稱上按右鍵 → 複製頻道 ID）');
  process.exit(1);
}
if (!DISCORD_BOT_TOKEN) {
  console.error('需要環境變數 DISCORD_BOT_TOKEN');
  process.exit(1);
}

const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
  method: 'POST',
  headers: { 'Authorization': `Bot ${DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    content: '📊 回報統計\n按下「查詢」取得日本時間最近一次週二 10:00 起的回報筆數與資料庫大小。',
    components: [ {
      type: 1, // ACTION_ROW
      // custom_id 須與 ../src/index.ts 的 PANEL_REFRESH 相同
      components: [ { type: 2, style: 1, label: '查詢', emoji: { name: '🔄' }, custom_id: 'stats-refresh' } ],
    } ],
    allowed_mentions: { parse: [] },
  }),
});
if (!res.ok) {
  // 50001：bot 不在伺服器或看不到頻道；50013：缺少傳送訊息的權限
  console.error(`發出面板失敗（${res.status}）：${await res.text()}`);
  process.exit(1);
}
const message = await res.json();
console.log(`已發出面板（訊息 ID ${message.id}），可在 Discord 中釘選此訊息`);
