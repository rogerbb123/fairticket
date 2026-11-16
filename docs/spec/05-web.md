# 05 前端規格

> 版本 2026-11-12（C-19、C-20 已實作並併入）。對應 `web/src/`。視覺設計以現有畫面為準（`node web/scripts/screens.mjs` 會截出所有畫面到 `web/screens/`；本機 demo 的網頁聽在 `127.0.0.1`，必要時設 `FT_WEB_URL=http://127.0.0.1:5173`）。

## 1. 路由

| 路由 | 代號 | 檔案 | 對象 | 內容 |
| --- | --- | --- | --- | --- |
| `/` | F1 | `Home.jsx` | 粉絲 | 價值主張、一人一票示意動畫、活動列表 |
| `/e/:id` | F1–F3 | `EventPage.jsx` | 粉絲 | 依售票方式分 `LotteryFlow`（登記、志願）與 `BatchSale`（選票區、張數、倒數、候補）；身分檢查；購票須知。可買張數 = `每人上限 − max(持有, 累計買到) − 未結算`；售完或停售後（活動開始前）顯示「加入候補」 |
| `/me` | F4 | `MyTickets.jsx` | 粉絲 | 登記、訂單、候補、持有的票與座位；釋出中的票可「取回」（活動開始後顯示「沒有配對成功，請取回後入場」）；中籤卡片提示活動開始前要領票或放棄 |
| `/ticket/:tokenId` | F5 | `EntryCode.jsx` | 粉絲 | 每 30 秒更新的入場碼；可授權手機入場金鑰 |
| `/ticket/:tokenId/manage` | F6 | `ManageTicket.jsx` | 粉絲 | 釋出（這個票區沒有人候補時提醒「等待期間可以隨時取回」）、轉給朋友（分票）、退票、申訴 |
| `/wallet` | F7 | `WalletPage.jsx` | 粉絲 | 餘額、待提領、提領 |
| `/org` | O1 | `OrgEvents.jsx` | 主辦方 | 我的活動 |
| `/org/new` | O2 | `OrgCreate.jsx` | 主辦方 | 建立活動 |
| `/org/:id` | O3 | `OrgManage.jsx` | 主辦方 | 結束登記、開獎、驗票人員、取消、退票期、結算、回覆申訴（指定申訴人的錢包）；活動開始後還有未領的中籤名額時顯示人數與「代為領票」 |
| `/org/:id/risk` | O4 | `OrgRisk.jsx` | 主辦方 | 風險排行、關係圖與路徑說明、轉讓與釋出概況、說明、貼文比對、取消票券（活動開始後停用並說明原因） |
| `/gate` | G1–G2 | `GateScan.jsx` | 驗票人員 | 掃碼、全螢幕綠／紅、離線模式 |
| `/verify/:id` | P1 | `VerifyDraw.jsx` | 公開 | 重算抽選或批次配位、透明度報告 |
| `/check`、`/check/:tokenId` | — | `CheckTicket.jsx` | 公開 | 查票真偽；轉讓連結的落地頁 |
| `/live` | — | `Live.jsx` | 公開 | 幕後：服務狀態、最新區塊、即時鏈上事件；三個合約地址與部署代號；平台錢包餘額偏低時的提醒 |

首頁與活動頁直接打包，其餘頁面延後載入。`web/src/stageshow/` 是首頁示意動畫用的第三方元件（各有授權檔），不要修改。

## 2. 核心模組

| 檔案 | 內容 |
| --- | --- |
| `lib/app.jsx` | `AppProvider`：執行時設定、provider（經 `/v1/rpc`）、帳號與簽章者、鏈上時間、`send`、`act`、通知；`useLoad`、`useNow` |
| `lib/chain.js` | `loadEvent`（含票區）、`loadAllEvents`、`loadTickets`、`loadQueue`、`waitlistRank`、`saleState`、`seatLabel`、`zoneInfo`、`queryLogs`、格式化工具 |
| `lib/signing.js` | 入場碼編解碼與驗證、`shuffle`、`allocate`、`batchRandomness`、`shuffleBatch`、`passAuthMessage` |
| `lib/relay.js` | EIP-712 `Action` |
| `lib/api.js` | 兩個後端的 API 與簽章登入 |
| `lib/errors.js` | 合約錯誤 → 白話訊息 |
| `lib/config.js` | 後端網址、體驗／真實模式、狀態與原因碼文字 |

## 3. 帳號

| 種類 | 何時可用 | 金鑰存放 |
| --- | --- | --- |
| `demo` | 只有本機鏈（31337） | 由 Hardhat 公開助記詞推導，不存 |
| `burner`（體驗錢包） | 體驗模式 | `localStorage`（只有測試幣；第一次使用自動領水龍頭） |
| `key`（匯入私鑰） | 測試網 | `sessionStorage`，關分頁即消失 |
| `injected` | 有 `window.ethereum` | 錢包擴充功能 |

入場金鑰存在 `sessionStorage`，依網路、合約、票號、持有人區分。驗票待補送清單與離線名單存在 `localStorage`，依網路、合約、活動區分。

## 4. 交易與資料

- `send(fn)`：用自己的錢包送交易，顯示處理中 → 完成（附區塊瀏覽器連結）或白話錯誤，完成後 `refresh()`。
- `act(kind, params, direct)`：不涉及付款的 8 種操作（含取回）。服務有開代付時簽 EIP-712 交給 `/v1/relay`；沒開、或服務回 `RELAY_DISABLED`（平台暫停代付）時改用 `send(direct)`，不顯示錯誤。
- 連續送多筆交易（例如主辦方「代為領票」）時每筆之間等 300ms：連線對相同查詢有 250ms 快取，本機鏈出塊太快會拿到舊的交易序號。
- 申請通行證：`requestPass(signer, eventId, {access})` 傳**簽章者**；本人證明存在分頁內重複使用。
- 鏈上時間：每 15 秒由 `/v1/health` 校正偏移，`chainNow()` 給所有倒數與時間窗使用。
- 查事件一律 `queryLogs(contract, filter, cfg.deployBlock)`（每 9,000 塊一段）。
- 已知限制：`loadTickets` 與 `loadAllEvents` 讀全站資料，活動與票數多時會變慢。

## 5. 文案規則

1. 全部繁體中文。
2. 不出現「gas」「nonce」「雜湊」。**例外**：`/verify/:id` 公開驗證頁需要讓人照著重算，保留「區塊雜湊」這個詞。
3. 涉及金額的按鈕寫出金額。
4. 錯誤訊息要告訴使用者下一步。
5. 售票狀態用 `saleState()` 的白話標籤，不直接顯示合約狀態名稱。

## 6. 檢查方式

- `node web/scripts/screens.mjs`（需先 `npm run dev`）：走過所有畫面截圖並列出瀏覽器錯誤。改前端後必跑。
- `npm --prefix web run build`：確認可以打包。
- 目前沒有前端單元測試；簽章與重算函式由 `pass-service/test/signing-web.test.js` 交叉比對。

## 7. 資金關係圖（O4，`components/RiskGraph.jsx`）

目的是讓主辦方不用懂區塊鏈也看得出「錢怎麼走、票去了哪裡」，取消票券前有依據。

- **版面**：每個群組一個框，欄位由左到右固定是上游金主 → 資金來源 → 登記者 → 買家 → 回收錢包（沒有的欄不畫）。登記者依資金來源分組，其他欄對齊自己連到的節點，避免連線交叉。
- **不算關係但要看得到的**：交易所入金用灰線接到框內的「交易所」節點（AI 不把它當關係）；只給一位登記者的個人錢包預設不畫，圖例可勾選畫出。
- **票的狀態**：登記者右上角的小方塊，實心＝票在手上，虛線＝已釋出或全部轉出，沒有方塊＝沒拿到票。
- **單獨把票轉出的帳號**：彼此沒有資金關係，集中在最後一個框「各自把票轉給別人」，一人一條線接到買家。
- **路徑說明**：圖下方的文字，針對目前聚焦的群組（沒有聚焦時是排在最前面的群組），依序列出上游、入金、登記、票的去向、回收，每一步有人數、筆數、金額與時間，最後是 AI 最常標記的三個理由（代碼換成中文）。數字全部由 `graph` 與 `accounts` 算出，不經過 LLM。
- 連線的「筆數 · 金額」標籤在群組連線 ≤ 8 條或聚焦時顯示；滑過節點看完整地址、進出金額與票的狀態。
