# 交接：身分驗證服務與 AI（2026-11-18）

2026-11-18 新分工後，原本由同一人負責的「身分驗證服務」與「AI」分別交給：

- **第 1 項：身分與通行證**（`pass-service/`、真實模式與體驗模式）
- **第 6 項：AI 黃牛偵測**（`ai/`）

原負責人改做第 5 項（入場驗票＋紅隊測試總表），有問題可以找他。待辦事項同時開成 GitHub issue。

## 給第 1 項：身分與通行證

### 已經做好、驗證過的

| 項目 | 狀態 | 在哪裡 |
| --- | --- | --- |
| 身分驗證服務接上真的 ME Hub | 2026-11-12 實測：二級帳號通過，一級帳號、隨機地址都被擋 | `FT_NETWORK=metestnet IDENTITY_MODE=mehub` 啟動；`pass-service/src/identity.js` |
| `/v1/rpc` 轉發到 ME 測試網 | 可用（手機 https 網頁要靠它） | `pass-service/src/app.js` |
| Render 上線設定 | 寫好 4 個服務（真實、體驗 × 身分驗證、AI） | 根目錄 `render.yaml` |
| 上線步驟、測試 MEC 預算（約 4.5 MEC）、測試網實測參數 | | [部署-後端服務.md](部署-後端服務.md) |
| 合約地址、鏈上目前的簽章者、要換成哪個 | 全隊以這頁為準 | [deployments.md](deployments.md) |
| 通行證流程五個步驟各在哪個檔案、評審可能問的題目 | | [身分驗證與AI筆記.md](身分驗證與AI筆記.md) |
| 測試 | 44/44（PR #6 合併後，含網頁入口分流規則） | `npm --prefix pass-service test` |

### 還沒做的

1. **等 Kevin 換簽章者**：真實合約 `0xE1928373e2592cb68309a1cBCa125E2ABb9381a1` 現在認的是 `0xe1BE…19b9`，要換成組長 `.env` 的 `0xb7E0d82098BAEdB0281b6f842AB0a4D2087fE6b2`。換好前，測試網上的登記都會被拒。
2. **決定體驗模式的簽章者**：體驗合約 `0x2ed16710584638158149904BA4d720471De8b814` 現在認的是 `0x1fa1…0ec5`（Kevin 部署時產生），組長的 `.env` 只有真實模式一組。
3. **在 Render 建立服務**，把網址填進 [deployments.md](deployments.md)，並交給負責網頁的組員。
4. **收集「真的用 ME ID」的證據**（簡報要用）：隊員登記成功的交易連結、同一個 ME ID 換錢包被拒（`AlreadyJoined`）、沒有 ME ID 被擋的截圖。清單見 [身分驗證與AI筆記.md](身分驗證與AI筆記.md) 第 4 節。
5. **KYC 門檻**：目前要二級（`ME_KYC_MIN_LEVEL=KYC_LEVEL_TWO`）。有隊員在 App 完成進階驗證，測試網卻還是一級，已在問官方。如果 Demo Day 前還卡住，把它改成 `KYC_LEVEL_ONE` 即可，不用改程式。

### 注意

- 全隊共用組長的 `.env`：**不要兩個人同時對測試網啟動身分驗證服務**。代付與自動結算共用 `KEEPER_KEY` 錢包，流水號會互撞。本機 `npm run dev` 不受影響。
- `SECRET_SALT` 全隊一致，有人登記過之後就不能再換。

## 給第 6 項：AI 黃牛偵測

### 已經做好的

| 項目 | 在哪裡 |
| --- | --- |
| 評估報告：四種方法比較、誤判案例、紅隊評估、中文說明檢查、貼文比對，都有實測數字 | [AI評估報告.md](AI評估報告.md) |
| **ME 測試網真實交易重跑**（2026-11-18）：Kevin 實跑的活動 #2，集團 12/12 都抓到、正常人 0 個高風險；小規模的活動 #1 有誤判，原因已寫明 | 報告第 9 節 |
| 只讀的鏈上報告指令（不送交易），可對任何網路的合約重跑 | `python -m fairticket_ai.chain_report`，用法見報告「如何重現」 |
| 中文說明 50 字以內，不會出現「0 秒」「0 小時」 | `ai/fairticket_ai/explain.py` |
| 風險分數只給該場主辦方（沒簽章、別的錢包、冒充、過期簽章都拒絕） | `ai/tests/test_api_auth.py`（PR #5／#6） |
| 測試 92 項（PR #6 合併後；Windows） | `node scripts/run-py.js -m pytest -q tests` |

### 還沒做的

1. 全隊用真實 ME ID 在測試網登記之後，用 `chain_report` 重跑，更新報告第 9 節。
2. **審查 Kevin 的 `redteam-testnet` 分支**：他改了 `ai/`（多層注資偵測、小集團門檻等）。Windows 上只有 `ai/tests/test_redteam_emit.py` 第 67 行要改成 `read_text(encoding="utf-8")`，其他都過。
3. 上線前，AI 服務的 `KNOWN_EXCHANGE_WALLETS` 要填發測試幣與資金來源的錢包，否則人少時所有人會經由它連成同一群。

## 給組長

- 大家統一用組長的 `.env` 之後，本機 `npm run dev` 的測試資料也會寫進共用的 Supabase。有部署代號區分，不會和正式資料混在一起。
- `DEPLOYER_KEY` 是管理者權限，建議只有組長與 Kevin 用它送交易。
