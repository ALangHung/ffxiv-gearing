// 註冊 Worker 處理的 Discord 斜線指令（見 ../src/index.ts 的 handleInteraction）；修改指令定義後重新執行即可。
//
// 用法（在 worker/ 目錄執行）：npm run commands:register
// 需要環境變數 DISCORD_APP_ID、DISCORD_GUILD_ID、DISCORD_BOT_TOKEN，可寫在專案根目錄的 .env.local（不納入版本控制）。
// 指令註冊在指定的伺服器（guild），立即生效，且不會出現在其他伺服器；會以下列定義取代此伺服器中本 Application 的所有指令。

const commands = [
  {
    name: 'stats',
    description: '回報筆數（日本時間最近一次週二 10:00 起）與資料庫大小',
    // 預設只有管理員可用，可在伺服器設定 → 整合中開放給其他身分組
    default_member_permissions: '0',
  },
  {
    name: 'panel',
    // 實際動作：在此頻道發出新的面板，再刪除舊的面板（見 ../src/index.ts 的 repostPanel）
    description: '重新置底回報統計面板',
    default_member_permissions: '0',
  },
];

const { DISCORD_APP_ID, DISCORD_GUILD_ID, DISCORD_BOT_TOKEN } = process.env;
if (!DISCORD_APP_ID || !DISCORD_GUILD_ID || !DISCORD_BOT_TOKEN) {
  console.error('需要環境變數 DISCORD_APP_ID、DISCORD_GUILD_ID、DISCORD_BOT_TOKEN');
  process.exit(1);
}

const res = await fetch(`https://discord.com/api/v10/applications/${DISCORD_APP_ID}/guilds/${DISCORD_GUILD_ID}/commands`, {
  method: 'PUT',
  headers: { 'Authorization': `Bot ${DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(commands),
});
if (!res.ok) {
  console.error(`註冊失敗（${res.status}）：${await res.text()}`);
  process.exit(1);
}
console.log(`已註冊：${(await res.json()).map(command => `/${command.name}`).join(' ')}`);
