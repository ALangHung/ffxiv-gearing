# 最終幻想14配裝器

* 網站：https://alanghung.github.io/ffxiv-gearing/

本專案 fork 自 [Asvel/ffxiv-gearing](https://github.com/Asvel/ffxiv-gearing)，改為繁體中文介面，並加上配裝最佳化等功能。遊戲資料隨原作更新。

建議使用較新的瀏覽器。頁面資訊量大，建議在不太小的螢幕上使用。


## 本專案新增的功能

#### 繁體中文介面

介面文字與裝備來源皆為繁體中文，道具名稱優先採用繁中客戶端的資料。

#### 配裝最佳化

在目前的品級範圍、裝備來源篩選與食物品級上限內，自動選擇裝備、魔晶石與食物，找出每威力傷害期望最高的配置。

* 先以技速／詠速魔晶石達成 GCD 目標，剩下的孔洞再最佳化暴擊、信念、直擊的分配，不鑲嵌堅韌。
* 可限制每件裝備最多使用幾個禁斷孔（滿禁斷／禁斷+2／禁斷+1／不禁斷）。
* 幻境武器最終階段的屬性一併最佳化（兩大一小，坦克也會考慮堅韌）。
* 支援品級同步；同步後魔晶石失效的裝備，魔晶石會全部清除。
* 計算在背景執行，不會卡住頁面。品級範圍較寬且 GCD 目標較低時，可能需要數秒。

#### 魔晶石最佳化

* **戰鬥職業**：在已選取的裝備上，依增傷期望自動配置魔晶石，列出與最佳方案差距小於萬分之三的方案（最多 10 個）與各方案的增傷差距。
* **生產與採集職業**：依目標數值（含食物與藥品加成）自動配置魔晶石，提供兩種方案：
  * 「最少魔晶石」：達成全部目標所需魔晶石最少的組合，禁斷孔依成功率換算為期望消耗量。
  * 「最高數值」：達成目標後，在禁斷孔數量限制內全部鑲嵌、數值最高的組合。

#### 裝備來源篩選

依版本分組列出裝備來源，可勾選要顯示的來源；展開來源後也能逐件隱藏裝備。篩選結果同時套用到裝備列表與配裝最佳化。

#### 食物品級上限

食物只列出此品級以下的項目，配裝最佳化也只會從中挑選。

#### 配裝最佳化的問題回報

配裝最佳化計算失敗或超過 30 秒時，會自動回報本次計算的條件（候選裝備、魔晶石與設定）及瀏覽器資訊，用於改善演算法；啟用時介面上會提示。回報不包含任何個人資料或帳號資訊。


## 原作的功能

#### 易用的魔晶石鑲嵌

鑲嵌一件 5 孔裝備只需 6 次點擊，選取的魔晶石直接顯示在主畫面上，查看時不需額外操作。

#### 直觀的裝備資訊

以粗體顯示裝備的第一副屬性，一眼就能看出裝備的主副屬性與屬性上限；以不同顏色區分同部位的競爭裝備，在點數裝備與零式裝備混搭等情境下更容易辨識。

#### 屬性門檻與傷害期望

實戰中還有更多因素要考量，但利用這些數值，可以處理難以直觀判斷的「信念／直擊選擇」與部分「品級／副屬性選擇」問題。

#### 魔晶石用量預估

除了期望數量，也列出有 90%／99% 把握完成鑲嵌所需的數量，避免實際鑲嵌時才發現不夠。

#### 品級同步

搭配屬性門檻與傷害期望，可以為絕境戰、幻巧戰等情境配裝。

#### 分享與匯入

配裝可以產生分享連結，也支援從其他配裝器匯入配裝。


## 開發

需要 [Node.js](https://nodejs.org/) 22.18 以上（可直接執行 TypeScript 腳本；GitHub Actions 使用 24）。技術架構與實作細節見 [TECHNICAL.md](TECHNICAL.md)（沿用原作，為簡體中文）。

```bash
# 安裝相依套件
npm install

# 啟動開發伺服器（http://localhost:8714）
npm start

# 正式建置（輸出至 dist/）
npm run build

# 型別檢查（根目錄、src、test/optimizer、test/materia-target、worker 各有自己的 tsconfig，不要直接在根目錄執行 tsc）
npm run typecheck

# Lint
npm run lint

# 檢查打包後的資源大小
npm run analyze
```

#### 遊戲資料

```bash
# 下載遊戲資料（也可以自行解包後放入 data/in/）
npm run data-fetch

# 轉換遊戲資料（輸出至 data/out/）
npm run data-convert
```

裝備來源整理在 `data/in/sources.txt`，詳細流程見 [TECHNICAL.md](TECHNICAL.md) 的「只更新数据的详细流程」。

#### 測試與驗證

```bash
# 視覺回歸測試（Playwright）
npm test

# 配裝最佳化：以真實裝備資料的多種情境，與舊版演算法（test/optimizer/reference.ts）比對傷害期望
npm run test-optimizer

# 配裝最佳化：大量隨機情境與舊版、精確對照交叉驗證，並重算確認結果可行
npm run test-optimizer-fuzz

# 配裝最佳化：從 D1 取回使用者回報，存入 test/optimizer/field-cases/ 並重播新案例
npm run test-optimizer-replay

# 配裝最佳化：重播 field-cases/ 中的所有案例（回歸測試）
npm run test-optimizer-replay -- --cases

# 生產／採集職業魔晶石最佳化：與 test/materia-target/results.json 記錄的結果比對（確認結果正確後加 -- --update 更新記錄）
npm run test-materia-target

# 生產／採集職業魔晶石最佳化：隨機小型情境與暴力列舉比對（可加 -- <情境數> <亂數種子>）
npm run test-materia-target-fuzz
```

各腳本的完整參數說明見原始檔開頭的註解（例如 `test/optimizer/replay.ts`）。

#### 本機設定（`.env.local`）

在專案根目錄建立 `.env.local`（不納入版本控制），只在需要時設定：

| 變數 | 用途 |
|---|---|
| `REPORT_URL` | 回報接收端的網址。正式建置時才會啟用回報；開發模式要另外設定 `REPORT_IN_DEV=1` |
| `CLOUDFLARE_ACCOUNT_ID` | 重播腳本從 D1 取回回報時使用 |
| `CLOUDFLARE_D1_TOKEN` | 同上；在 Cloudflare 後台建立，只需「D1 讀取」權限 |


## 部署

#### 網站

推送到 `master` 後，GitHub Actions（`.github/workflows/pages.yml`）會自動建置並部署到 GitHub Pages。

要啟用問題回報，需在 GitHub 的 **Settings → Secrets and variables → Actions → Variables** 設定 `REPORT_URL`；未設定時建置出的網站不會送出回報。

#### 問題回報接收端（`worker/`）

回報由 Cloudflare Worker 接收並存入 D1。Worker 只提供新增回報，不提供讀取；重播腳本以只有讀取權限的 API Token 取回。資料表定義見 `worker/schema.sql`。

初次設定（在 `worker/` 目錄執行）：

```bash
npm install
npx wrangler login
npx wrangler d1 create ffxiv-gearing-reports   # 將輸出的 database_id 填入 wrangler.jsonc
npm run db:init:remote                         # 建立資料表
npm run deploy                                 # 部署 Worker，完成後會顯示網址
```

之後修改 Worker 程式或允許的來源（`wrangler.jsonc` 的 `ALLOWED_ORIGINS`）時，重新執行 `npm run deploy` 即可。本機測試可用 `npm run db:init` 與 `npm run dev`。

**Discord 通知**：資料庫大小超過門檻（`wrangler.jsonc` 的 `SIZE_ALERT_MB`，預設 250 MB 與 400 MB，免費方案上限 500 MB）時每天最多通知一次，寫入失敗時每小時最多通知一次；另外每週二 10:00（日本時間，`wrangler.jsonc` 的 `triggers`）通知過去一週的回報筆數與資料庫大小。通知由下方的 Discord bot 發到 `wrangler.jsonc` 的 `DISCORD_NOTIFY_CHANNEL_ID` 頻道（設定方式見下方）。

**Discord 查詢**：查詢日本時間最近一次週二 10:00（即上次每週摘要）起的回報筆數與目前的資料庫大小，只有伺服器管理員可用。

- `/stats` 斜線指令：回覆統計，只有下指令的人看得到。
- 統計面板：由 bot 在頻道發出帶「查詢」按鈕的訊息；點擊按鈕會以最新統計更新面板本身（頻道中的人都看得到）。
- `/panel` 斜線指令：刪除目前的面板，在下指令的頻道重新發出；成功時不留下回覆，失敗或需要處理時才回覆說明（只有下指令的人看得到）。面板的位置記錄在資料庫中；加入此指令前發出的面板，管理員點擊一次「查詢」後才會被記錄（之後 `/panel` 才能刪除它），或直接手動刪除。

設定方式：

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 建立 Application，將 **General Information** 的 Public Key 填入 `wrangler.jsonc` 的 `DISCORD_PUBLIC_KEY`，執行 `npm run deploy`。
2. 在同一頁把 **Interactions Endpoint URL** 設為 `https://<Worker 網址>/interactions` 並儲存（Discord 會先測試簽章驗證，通過才能儲存）。
3. 以 `https://discord.com/oauth2/authorize?client_id=<Application ID>&scope=bot+applications.commands&permissions=3072` 將 Application 與 bot 加入伺服器（3072 為檢視頻道與傳送訊息，用於通知與面板；刪除自己發出的舊面板不需額外權限）。私人頻道需另外讓 bot 能檢視與傳送訊息。
4. 在專案根目錄的 `.env.local` 設定 `DISCORD_APP_ID`、`DISCORD_GUILD_ID`（伺服器 ID）、`DISCORD_BOT_TOKEN`（**Bot** 頁面的 Token），在 `worker/` 目錄執行 `npm run commands:register` 註冊斜線指令。
5. 將同一個 bot Token 存成 Worker 的 secret（加密保存在 Cloudflare，不放在專案中），將通知頻道的 ID（在頻道名稱上按右鍵 → 複製頻道 ID）填入 `wrangler.jsonc` 的 `DISCORD_NOTIFY_CHANNEL_ID`，再執行 `npm run deploy`。

   ```bash
   npx wrangler secret put DISCORD_BOT_TOKEN   # 在 worker/ 目錄執行，依提示貼上 Token
   ```

   重設 Token 後，`.env.local` 與 Worker secret 都要更新。本機以 `npm run dev` 測試時，Token 寫在 `worker/.dev.vars`（`DISCORD_BOT_TOKEN=...`，已排除於版本控制）。
6. 在要放面板的頻道下 `/panel` 發出面板。


## 更新紀錄

* 遊戲資料與原作功能：[CHANGELOG.md](CHANGELOG.md)（沿用原作，為簡體中文）
* 本專案的改動：[提交紀錄](https://github.com/ALangHung/ffxiv-gearing/commits/master)


## 意見回饋

遇到問題或有建議，請在 GitHub 上[提交 issue](https://github.com/ALangHung/ffxiv-gearing/issues/new)。

原作的問題請回報至 [Asvel/ffxiv-gearing](https://github.com/Asvel/ffxiv-gearing)。


## License

Source code of this project is licensed under the [MIT license](LICENSE.txt).

FINAL FANTASY is a registered trademark of Square Enix Holdings Co., Ltd.

All FINAL FANTASY XIV contents and materials are copyrights of SQUARE ENIX, FINAL FANTASY XIV © 2010 - 2026 SQUARE ENIX CO., LTD. All Rights Reserved.
