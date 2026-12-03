# FairTicket：給 Claude Code 的專案說明

完整規格在 `docs/spec/`（01 產品與需求目錄、02 架構、03 合約、04 服務與資料、05 前端、06 測試；01–06 描述目前的程式；07 是 2026-11-12 已全部實作的變更 C-1～C-22 的紀錄，保留決策理由與測試案例表，現況以 01–06 為準）；待辦與優先序在 `docs/plan.md`，已知問題在 `docs/review-2026-11-11.md`。需求編號（EV-1、LT-4、T-08、R-01…）以 `docs/spec/01-product.md` 為準，提交與註解都引用編號；改了行為要同步改規格。原《產品與技術規格書》不在 repo，與它不同的設計決定列在 README「與規格書不同的設計決定」，修改前先讀。

## 回覆語言
所有說明、註解、錯誤訊息一律使用繁體中文。

## 指令
- `npm run setup`／`npm run dev`：安裝／一鍵啟動本機 demo（鏈、部署、種子、三個服務）
- `npm test`：合約＋身分驗證服務＋AI 測試；改合約後一定要重跑
- `npm run e2e`：端對端測試（需先 `npm run dev`）
- `npm run rush:testnet`：W2c 體驗測試網真實時間搶票；`RUSH_RESUME=1` 接續、`RUSH_REFUND_ONLY=1` 回收（詳見 06-testing）。
- `npm run rush`：搶票模擬（需先 `npm run dev`）：建立活動、模擬腳本與真人同時搶，印出中選率
- `node web/scripts/screens.mjs`：Playwright 走過所有畫面截圖到 `web/screens/`，並列出瀏覽器錯誤；改前端後用它自己看畫面
- `npm run dev:phone`：HTTPS 版（手機相機需要）；`npm run check-meid -- <地址>`：查 ME 測試網的 KYC 等級
- 單一模組：`npm --prefix contracts test`、`npm --prefix pass-service test`、`node scripts/run-py.js -m pytest -q tests`（工作目錄是 `ai/`）

- 測試網：`npm run check-testnet -- metestnet`／`npm run check-real -- <eventId> <地址…>` 為只讀檢查；`npm run attack:testnet` 僅可在體驗合約重播，`npm run attack:live-local` 為真實時間本機排練（詳見 06-testing）。

## 網路參數（規格書 16.1）
- ME Network 測試網 EVM RPC `https://beta-hub-8545.explorer-testnet.me`、chain ID `400`；ME Hub REST `https://beta-hub-1317.explorer-testnet.me`（主辦方 2026-11-28 提供的 HTTPS 版；舊的 `http://118.175.0.249:8545`／`:1317` 是同一條鏈，可當備用）。瀏覽器仍一律走 `pass-service` 的 `/v1/rpc`（逾時、重試、快取都在那裡）。單筆交易上限 1 MB、手續費額度 3 億
- **付款金額的最小單位是 10^10 wei（0.00000001 MEC）**：交易附帶的金額不是它的整數倍，節點直接拒絕（`tx value … is not divisible by 10000000000`，2026-11-15 實測）；合約內部轉出的金額不受限（以估算驗證）。前端的票價與轉讓價格輸入已檢查，腳本送錢前要先進位。本機鏈沒有這個限制，測不出來
- 合約：Solidity 0.8.24、evmVersion `paris`、OpenZeppelin **5.0.2**（5.1 以上用到 `mcopy`，與 paris 不相容）

## 不能破壞的約定
- **簽章格式各處一致**：`contracts/contracts/FairTicket.sol`（`passHash`、`checkInHash`、`entryKeyHash`）、`contracts/lib/signing.js`、`pass-service/src/signing.js`、`web/src/lib/signing.js`。改任何一處都要同步改，`pass-service/test/signing-web.test.js` 與 `contracts/test/EntryKey.test.js` 有交叉比對。入場碼格式 `FT1`（持票人簽）／`FT2`（手機入場金鑰簽）。
- **前端查鏈上事件一律用 `queryLogs`**：使用 `web/src/lib/chain.js` 的 `queryLogs(contract, filter, cfg.deployBlock)`，先整段查（pass-service 的鏈上紀錄快取會回答），被節點拒絕才每 9,000 塊分段；不要寫 `queryFilter(..., 0)`。快取預設開啟，`LOG_CACHE=0` 可關閉；瀏覽器仍一律走 `/v1/rpc`。公開抽選驗證的 `readLogs` 採相同回退方式；AI 用 `indexer.py` 的快取。
- **換行一律 LF**（`.gitattributes`）。用 Node 腳本做多行取代前先確認檔案不是 CRLF。
- **抽選重算**：`contracts/lib/lottery.js` 與 `web/src/lib/signing.js` 的 `shuffle` 必須與合約 `draw` 相同。
- **批次重算**：`contracts/lib/batch.js` 與 `web/src/lib/signing.js` 的 `batchRandomness`、`shuffleBatch` 必須與合約 `settleBatch` 相同（亂數 = keccak(錨定區塊雜湊, 活動, 批次)；洗牌用「批次內的位置」）。`BatchSale.test.js` 有第二批的重算測試。
- **合約拆成三個、共用儲存**：狀態變數只能宣告在 `FairTicketBase.sol`；`FairTicket`（主合約）找不到的函式 delegatecall 給 `FairTicketSales`，它再找不到就給 `FairTicketRelay`。粉絲操作的邏輯在 `FairTicketActions.sol`（以「行為人」參數取代 msg.sender，主合約與代付共用）。部署、測試、腳本一律用 `contracts/lib/deploy.js`（`deployFairTicket`、`attachFairTicket`、合併 ABI），不要直接 `getContractFactory("FairTicket")`。目前主合約 22,400 bytes、售票模組 22,583、代付與查詢模組 20,632（2026-11-24 實測，加了 `zoneQueues`／`positionsAll` 與分批搶購 254 區），上限 24,576：**新功能放 `FairTicketRelay`**；`FairTicketBase`／`FairTicketActions` 的程式會同時進三個合約，改完要重新量大小。
- **代付簽章格式一致**：EIP-712 `Action`（網域 name FairTicket、version 1、主合約地址）在 `contracts/lib/relay.js`、`web/src/lib/relay.js`、`pass-service/src/relay.js` 與合約 `FairTicketRelay` 必須相同。
- **志願配位一致**：`contracts/lib/lottery.js` 與 `web/src/lib/signing.js` 的 `allocate` 必須與合約 `_allocate` 相同。
- **申請通行證的本人證明**：`passAuthMessage` 在 `pass-service/src/signing.js` 與 `web/src/lib/signing.js` 必須相同（`signing-web.test.js` 交叉比對）；前端 `requestPass(signer, …)` 要傳簽章者，不是地址。
- **入場金鑰授權最長 15 分鐘**：合約 `MAX_ENTRY_KEY_TTL`、`contracts/lib/signing.js`、`web/src/lib/signing.js` 三處一致。不要再放寬：長時間授權等於讓人頭事先把入場資格交給買家（2026-11-10 安全檢查）。
- **AI 風險分數**：高風險只給所屬群組 ≥ 3 人（`MIN_HIGH_CLUSTER`），群組人數 3 人起算、5 人滿分（`SIZE_FLOOR`、`SIZE_FULL`）；發幣錢包要列在 `KNOWN_EXCHANGE_WALLETS`；多層注資的群組（`layered_funding`）至少中風險；個人行為（例如把票 0 元轉出）最高中風險。改模型後跑 `python -m fairticket_ai.redteam` 與 `tests/test_redteam.py`，任何手法都不能讓正常人被標高風險。
- **本機與測試網共用 .env**：`npm run dev` 會強制 `FT_NETWORK=localhost`、`IDENTITY_MODE=mock`、`KEEPER_KEY` 留空（Hardhat #19）；單獨啟動服務時才讀 `.env` 的測試網設定。測試網兩個模式各有一個 `.env.metestnet`／`.env.metestnetdemo`（簽章金鑰、鹽值、身分模式），Hardhat 依 `--network`、服務與 `check-testnet` 依 `FT_NETWORK` 先讀它再讀 `.env`（先讀到的優先）；啟動測試網服務用 `FT_NETWORK=metestnetdemo npm --prefix pass-service start`。
- **無障礙資格通行證**：`FT_ACCESS` 前綴，`accessPassHash` 在 `contracts/lib/signing.js`、`pass-service/src/signing.js` 與合約 `_verifyAccessPass` 必須一致（`server.test.js` 交叉比對）。
- **票區通道**：候補名單與候補池以 `lane = eventId << 8 | zone` 為單位；抽選固定票區 0。退款、轉讓上限、配對一律用「這張票所屬票區的價格」，不要用單一票價。
- **鏈下活動資訊依部署區分**：`events_meta` 主鍵是 `(deployment, event_id)`，`deployment` 來自 `deployments/<network>.json` 的 `deploymentId`（部署腳本產生）。不要只用 `event_id` 查。
- **本機鏈時間**：要指定區塊時間時用 `evm_setNextBlockTimestamp` 再 `evm_mine`；不要用 `evm_mine` 帶時間參數（不會校正 Hardhat 的時鐘，之後 `eth_call` 的時間會和區塊不一致，入場碼時間窗就會錯）。
- **時間一律用鏈上時間**：通行證期限、入場碼時間窗、倒數都以區塊時間為準（本機鏈會被快轉，測試網也可能和伺服器時鐘不同）。
- **款項先記帳、後提領**：合約裡不在迴圈中轉帳；資金守恆 `balance == totalCredits + Σ escrow`（測試 T-19 的 `assertSolvent`）。
- **隱私**：鏈上、日誌、資料庫、LLM 提示詞都不得出現 ME ID 明文；日誌只記匿名代號前 8 碼。風險分數只給該場主辦方（錢包簽章驗證）。
- **LLM 呼叫**：一律經過 `ai/fairticket_ai/llm.py` 的 `call_json`，依 `LLM_BACKEND` 走 `claude -p`（本機訂閱）、`opencode`（本機 OpenCode，C-22）、Anthropic API（`api`）或 Google Gemini API（`gemini`）；任何失敗都退回模板。`claude -p` 必須維持不給工具、`--strict-mcp-config`、空資料夾執行、移除 `ANTHROPIC_API_KEY`。`opencode` 同樣必須維持：無工具代理、空的暫存資料夾、不繼承使用者的設定／MCP／外掛／全域指示（子程序的家目錄與設定目錄都指到暫存資料夾）、用完刪除；`claude -p` 只限本機 demo；`opencode` 可用在自架的公開部署（2026-12-02 決定：用量小、用自己的 OpenCode Go 額度），但一定要設 `LLM_DAILY_LIMIT`（每天呼叫上限，超過退回模板）；Render 等其他公開部署用 `api` 或 `gemini`（金鑰放標頭，失敗退回模板）。`opencode` 的旗標與設定格式已對 1.19.5 驗證（`llm.py` 的 `opencode_command`、`opencode_config`；升級 OpenCode 後用 `opencode run --help` 與 `opencode debug agent fairticket-json` 重新核對，後者要顯示所有工具都是停用）。建議模型 `opencode-go/claude-haiku-5-5`，金鑰放 `.env` 的 `OPENCODE_GO_API_KEY`。
- **AI 只標記不處分**：取消票券必須由主辦方在後台選原因代碼確認。
- 前端文案不出現「gas」「nonce」「雜湊」；涉及金額的按鈕寫出金額（規格書 14.4）。例外：公開驗證頁 `/verify/:id` 要讓人照著重算，保留「區塊雜湊」。
- **測試中的「現在」**：用 `helpers.js` 的 `createEvent`／`createBatch`，或先 `mine()` 再 `time.latest()`。`loadFixture` 還原後直接讀 `time.latest()` 會拿到快照當時的時間，機器慢時測試會失敗。

## 機密
`.env` 含私鑰與金鑰，已在 `.gitignore`。不得把 `.env` 內容、種子檔（`seed-event-*.json`）或 `SUPABASE_SECRET_KEY` 寫進程式碼、提交、或貼到任何地方。`contracts/lib/demo-accounts.js` 用的是 Hardhat 公開測試金鑰，只能用在本機鏈。

## 模組地圖
- `contracts/`：`FairTicketBase.sol`（型別、狀態、事件）、`FairTicket.sol`（抽選、候補、轉讓、入場）、`FairTicketSales.sol`（建立活動、分批搶購、管理與款項、查詢）、`FairTicketActions.sol`（粉絲操作的共用邏輯）、`FairTicketRelay.sol`（代付、取消後退手續費、分頁查詢）；`test/helpers.js` 的 `deployFixture` 提供 `makePass`、`setupDrawn`、`createBatch`、`order`、`settleAll` 等工具；`scripts/seed-demo.js` 依 `ai/data/scenario.json` 在本機鏈重播並建立搶購活動 #4、#5、#7（運動）、#8（講座）、#9（候補示範：已售完，小貝、阿德在候補，小恩沒票可現場加入候補）；`scripts/rush-sim.js` 搶票模擬
- `pass-service/src/`：`app.js`（路由，`createApp` 可注入 identity／store／chain／relayer 供測試；含申訴與代付 API）、`identity.js`（mock／mehub）、`store.js`（Supabase／記憶體）、`keeper.js`（分批搶購自動結算、候補池定時配對）、`relay.js`（手續費代付；與 keeper 共用 `KEEPER_KEY` 錢包與 NonceManager）
- `ai/fairticket_ai/`：`simulate` → `features` → `models` → `explain` → `pipeline` → `api`；`indexer` 讀鏈（背景同步＋快取）；`llm` 共用的 Claude 呼叫；`posts` 轉賣貼文（AI-6）
- `web/src/`：`lib/app.jsx`（provider、帳號、`send` 交易、鏈上時間）、`lib/chain.js`（`loadEvent` 含票區、`saleState`、`seatLabel`）、`pages/`（F1–F7、O1–O4、G1–G2、P1；`EventPage` 依售票方式分 `LotteryFlow`／`BatchSale`）
- `docs/`：`spec/`（規格）、`plan.md`（計畫與工作包）、`review-2026-11-11.md`（審查）、`review-poc/`（合約問題的概念驗證，修好後改寫成回歸測試）、`presentation.md`（demo 與簡報）
