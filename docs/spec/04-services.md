# 04 後端服務與資料模型

> 版本 2026-11-12（C-7～C-18、C-22 已實作並併入）。對應 `pass-service/src/`、`ai/fairticket_ai/`、`supabase/schema.sql`。本文件描述**目前的程式**。

## 1. 共通約定

- 錯誤格式：`{ "error": { "code": "…", "message": "繁體中文白話訊息", "detail"?: … } }`（AI 服務包在 FastAPI 的 `detail` 裡，前端 `request()` 兩種都認）。
- **錢包簽章登入**（主辦方、驗票人員、申訴）：三個 header `X-FT-Address`、`X-FT-Timestamp`、`X-FT-Signature`；EIP-191 簽下表的訊息；時間與伺服器真實時間相差 ≤ 300 秒。訊息文字前後端各有一份，改一邊要改另一邊。
- 時間：通行證期限、代付期限用**鏈上時間**；簽章登入的時效用伺服器真實時間。
- 隱私：ME ID 明文不寫入日誌、資料庫、LLM 提示詞；日誌只記匿名代號前 8 碼。

| 用途 | 訊息（`\n` 換行） |
| --- | --- |
| 申請通行證的本人證明 | `FairTicket 申請購票通行證 v2\n部署：{deploymentId}\n合約：{小寫合約地址}\n錢包：{小寫錢包地址}\n有效到：{until}\n（只用來證明是本人申請，不會花費任何款項）`（放在 body 的 `auth`，前端效期 30 分鐘、服務上限 1 小時） |
| 活動資訊 | `FairTicket 活動資訊\n活動:{id}\n時間:{ts}\n內容:{keccak(JSON.stringify(meta))}` |
| 驗票同步 | `FairTicket 驗票同步\n活動:{id}\n時間:{ts}` |
| 提出申訴 | `FairTicket 申訴\n活動:{id}\n票號:{tokenId}\n時間:{ts}\n內容:{keccak(message)}` |
| 回覆申訴 | `FairTicket 申訴回覆\n活動:{id}\n票號:{tokenId}\n時間:{ts}\n內容:{keccak(reply)}` |
| 主辦方看申訴 | `FairTicket 申訴管理\n活動:{id}\n時間:{ts}` |
| 我的申訴 | `FairTicket 我的申訴\n時間:{ts}` |
| 紅隊演練 | `FairTicket 紅隊演練\n活動:{id}\n時間:{ts}` |
| 風險儀表板（AI） | `FairTicket 風險儀表板\n部署:{deploymentId}\n操作:{operation}\n活動:{id}\n時間:{ts}`；部署代號取自 AI 服務 `/v1/health` 的 `deployment`，操作是 `view`／`recompute`／`review`／`post-check`／`post-list`／`post-samples` 之一（G-9） |

活動資訊、驗票與申訴等既有簽章仍有跨部署重用風險。同一把錢包在兩個部署有相同活動編號時，這些簽章可在允許的時間窗內重用。

## 2. 身分驗證服務（`pass-service`，預設 8787）

`createApp({ cfg, identity, store, chain, chainNow, relayer, sponsor, now, log })` 可注入所有相依物件供測試。

### 2.1 端點

| 方法與路徑 | 驗證 | 說明 |
| --- | --- | --- |
| `GET /v1/health` | — | 成功時回 `ok: true`、`chainId`、`latestBlock`、`chainTime`、`contract`、`identityMode`、`store`。有平台錢包時另回 `platformLow`。檢查失敗回 HTTP 502、`ok: false` 與 `CHAIN_UNAVAILABLE`。 |
| `GET /v1/config` | — | 前端設定包含 `network`、`chainId`、`contract`、`deployBlock`、`abi`、`deploymentId`、`modules: {sales, relay}`、`relay`、`demoAccounts`、`explorer`、`identityMode`、`demoTools`、`faucet`。缺少部署識別或個別模組地址時對應值為 `null`。僅本機鏈 31337 可能回傳 demo 帳號；平台錢包低於保留額度時 `relay` 為 `false`。 |
| `POST /v1/pass` | 本人證明 | body `{address, eventId, access?, auth:{until, sig}}` → `{nullifier, expiry, pass}`。驗證本人簽章後才計限流（每地址每分鐘 5 次），接著確認活動存在，再查 ME ID／KYC。缺少 ME ID、KYC 未達標或無障礙資格不足時，分別回 `NO_ME_ID`、`KYC_INCOMPLETE`、`NOT_ACCESSIBLE`。 |
| `POST /v1/rpc` | — | 轉發 JSON-RPC（單筆或 ≤ 50 筆批次）。只放行 `net_version`、`web3_clientVersion`、`eth_*`（排除節點代簽與 `eth_accounts`）。讀取重試 3 次，`eth_sendRawTransaction` 不重試。依來源 IP 限流：固定 60 秒視窗、批次裡每筆算 1 次、上限 `RPC_RATE_PER_MIN`（預設 600，`0` 不限），超過時整個請求回 `429 RATE_LIMITED`、一筆都不轉發。實測一個人開首頁＋活動頁＋我的票券共 154 筆（2026-11-12） |
| `GET /v1/explorer/tx/:hash` | — | 轉址（302）到 ME 區塊瀏覽器的交易頁。瀏覽器只認外層（ME Hub）交易編號，不能用 `0x` 交易編號查；服務由交易收據找到區塊、對區塊裡每筆交易原始位元組做 SHA-256 得到外層編號（多筆時比對 `ethereum_tx` 事件的 `ethereumTxHash`），對不上時轉到區塊頁。結果快取。沒有瀏覽器（本機鏈）回 `404 NO_EXPLORER`，還沒上鏈回 `404 TX_NOT_FOUND`。注意：合約拒絕的交易在瀏覽器上外層仍是「Status: Success」，拒絕紀錄在 Log 的 `ethereumTxFailed`（2026-11-24 實測，`src/explorer.js`） |
| `GET /v1/events`、`GET /v1/events/:id` | — | 鏈下活動資訊 |
| `PUT /v1/events/:id` | 主辦方簽章 | body `{meta}`；欄位長度：標題 80、介紹 2000、地點 120、主辦名稱 60、海報網址與座位圖網址各 500（https、本服務的 `/v1/images/…`，或網站內建示範座位圖 `/seatmaps/<名稱>.svg|png|webp`）、購票須知 2000；票區 ≤ 254（名稱 ≤ 20、顏色 `#RRGGBB`、`obstructed` 時附 ≤ 80 字說明；`tier` ≤ 20 字＝「粉絲挑區」時所屬的價位；`areas` ＝「系統配區」時依序配到的小區 `[{name ≤ 20, seats 整數 ≥ 1}]`，一個票區最多 300 個、整場最多 2000 個，張數加總由前端建立時對齊鏈上張數）；分段介紹 `sections` ≤ 6 段（標題 ≤ 20、純文字 ≤ 3000、圖片網址 ≤ 4 張）；分類 `category` 為 `concert`／`theatre`／`exhibition`／`sports`／`talk`／`other` 或空字串；活動相簿 `gallery` ≤ 12 個圖片網址（規則同海報） |
| `POST /v1/events/:id/images` | 主辦方簽章 | 請求內容是圖片本身（`image/jpeg`、`png`、`webp`，≤ 5MB）；簽章訊息 `FairTicket 上傳圖片\n活動:\n時間:\n檔案:<keccak256>`。以檔頭判斷格式，與 `content-type` 不符回 `400 IMAGE_INVALID`；每位主辦方 10 分鐘 40 張。有 Supabase 時存進公開的 `event-images` bucket，回傳 https 網址；記憶體模式存在服務裡，由 `GET /v1/images/:name` 提供（重啟消失） |
| `POST /v1/relay` | EIP-712 | body `{action, sig}`；`kind` 1–8；期限須在鏈上時間之後 1 小時內；每簽章者每分鐘 10 次；先 `staticCall`。平台錢包低於保留額度時回 `503 RELAY_DISABLED`（前端自動改由自己送出） |
| `POST /v1/appeals/:eventId/:tokenId` | 本人簽章 | 鏈上須有此票、錢包相符的 `TicketRevoked`（掃完所有區段，取本人最後一次）；申訴以 `(部署, 活動, 票號, 錢包)` 為單位；≤ 500 字；主辦方回覆前可修改 |
| `POST /v1/appeals/mine` | 本人簽章 | 自己的申訴與回覆 |
| `GET /v1/appeals/:eventId/stats` | — | 公開件數 `{total, replied}` |
| `GET /v1/appeals/:eventId` | 主辦方簽章 | 申訴內容 |
| `POST /v1/appeals/:eventId/:tokenId/reply` | 主辦方簽章 | body `{reply, wallet}`：回覆指定錢包的申訴（≤ 500 字），之後不可再改申訴。沒帶 `wallet` 時，這張票只有一筆申訴就回覆那一筆，超過一筆回 `BAD_REQUEST` |
| `POST /v1/gate/:eventId/session` | 驗票人員簽章 | 備份待補送清單 `{deviceId, pending:[{tokenId, scannedAt}]}`（≤ 2000 筆） |
| `POST /v1/demo/faucet` | —（僅體驗模式） | 餘額不到一半才發；每地址 10 分鐘 1 次、每 IP 每小時 10 次、全站每天 300 次。平台錢包低於保留額度時視同關閉（`METHOD_NOT_ALLOWED`），紅隊演練同樣 |
| `POST /v1/demo/link` | 主帳號標頭簽章＋小號在 body 簽同一段文字（僅體驗模式） | `{ alt, altSig }`：黃牛攻擊實驗室把小號綁到主帳號的 ME ID（模擬在 ME Pass 綁子帳戶，只存在記憶體）；之後小號申請的通行證拿到相同匿名代號，合約依代號擋下超買。訊息 `linkMessage`（`app.js` 與 `web/src/lib/api.js` 相同）；每個主帳號 10 分鐘 10 次。`/v1/config` 的 `demoLink` 表示是否開放 |
| `POST /v1/demo/sybils/:eventId` | 主辦方簽章（僅體驗模式） | `{ count, tactic }`：在登記中的抽選活動現場建立 3–15 個人頭登記（多票區抽選時都只填第一志願「票區 0」、付票區 0 的票價），`tactic` 同 `redteam.py` 的六種手法（預設 `baseline`）。資金路徑：`baseline` 平台→金主→人頭（剛好票價）；`slow_ring` 平台→金主→3 個中間錢包→人頭（金額不固定）；其他手法由平台錢包（視為交易所）直接入金、金額不固定；`sweep_ring` 登記後把餘額轉回同一個回收錢包。開獎後中籤者自動領票，`exchange_noise`／`sweep_ring` 隨即釋出、`offchain_mules` 以 0 元指定轉讓給新錢包。一場只演練一種手法：已有人頭時換手法回 `SYBIL_TACTIC_USED`（409），同手法可以再加人頭。人頭名單存在 `deployments/sybil-crews.<網路>.json`（不含私鑰：人頭與買家的私鑰由 `PASS_SIGNER_KEY` 依部署、活動、序號推導；部署代號不同就不沿用），服務重開後繼續處理；每個人頭依階段前進（領票→釋出／指定轉讓→接受），失敗的步驟下一輪重試，3 次後標為失敗 |
| `GET /v1/demo/sybils/:eventId` | —（僅體驗模式） | 這場的演練進度 `{ drill: null | { tactic, state, count, won, lost, done, failed, funder, collector, txs } }`；`state`：`waiting`（等開獎）、`processing`（開獎後處理中）、`done`、`cancelled`；還沒處理完時另附 `eventStatus`（當下的鏈上狀態，4＝已開獎），開在別的分頁的風險頁靠它得知已經開獎。風險頁依此顯示進度，處理中或已開獎但還沒開始處理時停用「重新分析」，狀態改變時重新讀活動與票券 |
| `POST /v1/dev/time-travel`、`/v1/dev/mine` | —（僅 31337） | 本機鏈快轉與出塊 |

錯誤碼：`BAD_REQUEST 400`、`AUTH_INVALID 401`、`NO_ME_ID 403`、`KYC_INCOMPLETE 403`、`NOT_ACCESSIBLE 403`、`NOT_ORGANIZER 403`、`NOT_GATE 403`、`NOT_REVOKED 403`、`METHOD_NOT_ALLOWED 403`、`EVENT_NOT_FOUND 404`、`APPEAL_NOT_FOUND 404`、`APPEAL_CLOSED 409`、`RATE_LIMITED 429`、`RELAY_REJECTED 400`、`CHAIN_UNAVAILABLE 502`、`RELAY_DISABLED 503`。

**資格驗證流程**：錢包簽署新版授權 → `POST /v1/pass` 驗證簽章 → 後端確認 ME ID／KYC → 通過後核發 Pass → 前端才繼續登記或交易。簽章綁定錢包地址、`deploymentId`、合約地址與有效期限。Web 從 `/v1/config` 取得部署識別及合約地址，並依錢包與部署設定分開快取未到期的授權。

**版本切換**：公開 `GET /v1/identity/:address` 已移除，舊格式 Pass 授權不再支援。Web 與 Pass Service 須同步切換至相容版本。

**Supabase 前置條件**：`events_meta`、`pass_requests`、`gate_sessions` 與 `appeals` 都須有 `deployment` 欄位。`events_meta` 的複合鍵是 `(deployment, event_id)`，`gate_sessions` 是 `(deployment, event_id, gate_wallet, device_id)`，`appeals` 是 `(deployment, event_id, token_id, wallet)`。服務固定依部署查寫，舊 schema 缺少必要欄位或鍵時會發生儲存錯誤。

### 2.2 身分來源（`identity.js`）

| 模式 | 行為 |
| --- | --- |
| `mock` | 讀 `deployments/mock-identities.json`；名單外的地址在 `MOCK_DEFAULT_KYC=true` 時視為獨立且已 KYC 的真人 |
| `mehub` | 0x 轉 me1 → 查子帳戶 `/metaearth/kyc/QuerySubAccountDidResponse`，查不到再查主帳戶 `/metaearth/did/did`。通過條件：`DID_STATUS_ACTIVE` 且 `kycLevel ≥ ME_KYC_MIN_LEVEL`（預設二級）。查無此人 → 沒有 ME ID；連不上或 5xx → `CHAIN_UNAVAILABLE`。無障礙資格一律 false |

### 2.3 背景工作

- **keeper**（`keeper.js`）：每 3 秒，對每個分批搶購活動 `staticCall settleBatch`，會成功才送，每場每輪最多 5 步、每步 40 筆訂單。每 10 輪（約 30 秒）檢查所有 `Drawn` 且未開始的活動：某票區池中有票（或抽選有未售出席次）而且 `queueHead < queueLength`，就呼叫 `matchPool(id, zone, 100)`（自動配對只看 20 位，前面有一長串已退出的人時票會卡在池中）。
- **錯誤處理**：`createApp` 把所有 async 路由的錯誤轉給最後的錯誤處理（Express 4 接不住，會讓服務結束）；請求格式錯誤回 400，其餘回 502 `CHAIN_UNAVAILABLE`。
- **relayer**（`relay.js`）：與 keeper 共用同一個 `NonceManager`。
- **手續費額度**（`gas.js`）：keeper、relayer 與紅隊演練送合約交易時，額度＝估計值 × 1.5（上限 2,500 萬）。ME 測試網實測（2026-11-25）：同一批多一筆訂單，用量就超過估計值，交易用光額度後失敗。`test/gas-chain.test.js` 在獨立 Hardhat 節點上檢查自動結算與代付的額度 ≥ 用量 × 1.4。
- 本機鏈每 5 秒出一塊，讓鏈上時間跟上真實時間。

### 2.4 設定

| 變數 | 說明 |
| --- | --- |
| `FT_NETWORK` | `localhost`／`metestnet`／`metestnetdemo`，決定讀哪個 `deployments/<network>.json` |
| `PASS_SIGNER_KEY`、`SECRET_SALT` | 信任根。測試網必須重新產生；鹽值上線後不可更換。真實與體驗模式各一組，放在 `.env.<FT_NETWORK>`（先於 `.env` 讀取） |
| `IDENTITY_MODE`、`MOCK_DEFAULT_KYC`、`ME_HUB_REST_URL`、`ME_KYC_MIN_LEVEL` | 身分來源 |
| `KEEPER_KEY`、`KEEPER`、`RELAY` | 平台錢包；`off` 可分別關閉自動結算與代付 |
| `PASS_HOST`、`PASS_SERVICE_PORT`、`CORS_ORIGINS` | 預設只聽 127.0.0.1 |
| `TRUST_PROXY` | 部署在反向代理後面時設定（例如 `1`），限流才看得到真實來源 IP |
| `RPC_RATE_PER_MIN` | `/v1/rpc` 每來源 IP 每 60 秒的呼叫上限，預設 `600`，`0` 不限。Demo Day 會場可能共用一個對外 IP，當天調高或設 `0` |
| `PLATFORM_RESERVE_MEC` | 平台錢包保留額度，預設 `0`（不啟用）。餘額低於它時停代付、水龍頭與紅隊演練，**自動結算不受影響**；餘額查詢快取 30 秒。數值在部署時決定：實測一次批次結算的手續費 × 500 |
| `ME_HUB_CACHE_SEC` | `mehub` 模式的查詢快取秒數，預設 `60`，`0` 關閉；最多 5,000 筆；**只快取「有 ME ID 且通過」的結果**，只在記憶體 |
| `DEMO_TOOLS`、`FAUCET_MEC` | 體驗模式 |
| `SUPABASE_URL`、`SUPABASE_SECRET_KEY` | 沒設定時改存記憶體 |
| `CONTRACT_ADDRESS`、`DEPLOYMENT_ID`、`DEPLOY_BLOCK`、`DEPLOY_DIR`、`EXPLORER_URL`、`RPC_TIMEOUT_MS` | 覆寫部署資訊 |

## 3. AI 服務（`ai`，預設 8100）

### 3.1 端點（全部需要該場主辦方簽章，`/v1/health` 除外）

| 方法與路徑 | 說明 |
| --- | --- |
| `GET /v1/health` | LLM 後端、Supabase、鏈上同步進度 |
| `GET /v1/risk/:eventId` | 上次的分數與關係圖 |
| `POST /v1/risk/:eventId/recompute` | 重新分析：算完分數、存好模板說明就回應（約 10 秒），回應的 `explaining: true` 表示 LLM 說明在背景撰寫，寫好後依 `computed_at` 覆蓋同一次分析的說明（期間又重新分析就丟棄）；`GET /v1/risk/:eventId` 也帶 `explaining`，前端每 8 秒重讀到 `false` 為止（2026-12-22）。同一場活動距離上次成功分析不到 `RECOMPUTE_COOLDOWN_SEC`（預設 30，`0` 關閉）時回 `429 RATE_LIMITED` |
| `POST /v1/risk/:eventId/review` | 標記已人工審查 `{nullifier, reviewed}` |
| `POST /v1/posts/:eventId` | 解析一則轉賣貼文（1–2000 字）並比對票券 |
| `GET /v1/posts/:eventId`、`GET /v1/posts/:eventId/samples` | 歷史紀錄、自製範例貼文（前面是轉賣貼文，最後 `negatives` 則是不該抓的反例：收票、原價讓票、假票號） |

### 3.2 流程

`indexer`（讀鏈＋快取）→ `features`（一列＝一場活動的一個匿名代號）→ `models`（三種方法＋合成）→ `explain`（LLM 或模板）→ `pipeline`（輸出格式）→ `store`。

| 階段 | 重點 |
| --- | --- |
| 讀鏈 | 事件每 10,000 塊查一次；資金轉帳逐塊批次讀（一次 100 塊、4 執行緒），快取 `ai/data/chain-cache-*.json`；往前最多 60,000 塊 |
| 特徵 | 開放後登記秒數、共同金主資助人數、錢包年齡、是否剛好注資票價（容許 0.002）、領票後多久釋出、是否用過指定轉讓、票是否全部轉出、轉讓折價、資金回收錢包、群組人數、群組登記時間離散 |
| 關係圖 | 節點＝錢包；邊＝資金轉帳（排除注資對象 > 50 的熱錢包與 `KNOWN_EXCHANGE_WALLETS`）、指定轉讓、資金回收（≥ 3 人轉到同一錢包）、金額指紋。輸出給後台的圖（`graph`）另外帶：每條邊的筆數、金額與最早／最晚時間（`firstAt`、`lastAt`）；登記者從交易所入金的筆數、金額、時間（`exchange`，只供顯示，不當作關係）；單獨一人但把票轉給別人的帳號與買家（`clusterId = -1`），讓票的去向看得到 |
| 規則 | R1 集中注資且秒登記、R2 新錢包剛好注資、R3 票全部低價轉出、R4 大群組同步登記、R6 群組成員領票後一天內釋出；分批搶購不使用登記時間 |
| 孤立森林 | 300 棵；分數＝百分位 × 原始異常分數門檻 |
| 群組風險 | 人數分數 ×（六個行為訊號中最明顯的三個平均） |
| 合成 | `max(0.4 × 孤立森林 + 0.4 × 群組 + 0.2 × 規則, 群組)` × 100；≥ 80 高、50–79 中 |
| **硬性規則** | 高風險只給所屬群組 ≥ 3 人（`MIN_HIGH_CLUSTER`）的帳號；個人最高 79 |
| 說明 | 只送特徵數值給 LLM，不送地址與匿名代號；≤ 50 字（`MAX_LEN`）：模板放不下的特徵整句省略，LLM 回傳超過 50 字的那一則改用模板，都不截斷句子；超過 2 分鐘的時間以分鐘顯示；任何失敗退回模板 |

改模型後必跑：`python -m fairticket_ai.redteam` 與 `tests/test_redteam.py`（任何手法都不能讓正常人被標高風險）。

### 3.3 LLM 後端（`llm.py`）

| `LLM_BACKEND` | 做法 | 限制 |
| --- | --- | --- |
| `claude-cli` | `claude -p`，不給工具、`--strict-mcp-config`、不留紀錄、空暫存資料夾、移除 `ANTHROPIC_API_KEY` | 只限本機 demo |
| `api` | Anthropic API，結構化 JSON 輸出 | 公開部署用；`test_llm_api.py` 以假的 client 涵蓋（成功、拒答、例外、JSON 壞掉） |
| `gemini` | Google Gemini API（`generateContent`，`responseJsonSchema` 結構化輸出），金鑰 `GEMINI_API_KEY` 放標頭、模型 `GEMINI_MODEL`（預設 `gemini-flash-latest`）；輸出逐欄檢查 schema | 公開部署可用（`render.yaml` 預設）；沒填金鑰或任何失敗退回模板；`test_llm_gemini.py` 以假的回應涵蓋。免費方案的內容可能被 Google 用於改進模型，送出的只有特徵數值（地址與匿名代號已隱去） |
| `opencode` | `opencode run`，無工具代理、空暫存資料夾、子程序的家目錄與設定目錄都指到暫存資料夾（不繼承使用者的設定、MCP、外掛、全域指示）、用完刪除；輸出逐欄檢查 schema。設定 `OPENCODE_MODEL`（`provider/model`，必填）、`OPENCODE_CLI_PATH` | 本機 demo；自架的公開部署也可用（2026-12-02 決定），但必須設 `LLM_DAILY_LIMIT`（每天 UTC 的呼叫上限，超過退回模板，所有 LLM 後端共用，`test_llm_opencode.py` 有測）。旗標與設定格式已對 opencode 1.19.5 驗證（2026-11-12）：`opencode run --pure --model … --agent … --format json`，關掉標準輸入；`opencode debug agent` 顯示這個代理 12 個工具全部停用。不繼承使用者的登入，只吃環境變數裡的供應商金鑰（OpenCode Go 用 `OPENCODE_GO_API_KEY`，經設定檔的 `{env:…}` 引用，金鑰不落地）。建議模型 `opencode-go/claude-haiku-5-5`。失敗一律退回模板 |
| `template` | 不呼叫 LLM | 永遠可用的退路 |

## 4. 資料庫（Supabase）

所有資料表開啟 RLS；只有 `events_meta` 有公開讀取 policy，其餘只有 secret key 能存取。第七版（2026-11-23）加了 `events_meta.seatmap_url`、`events_meta.sections`（jsonb）與公開讀取的 Storage bucket `event-images`；只有身分驗證服務（secret key）能上傳。資料庫還沒跑第七版時，服務照常運作，只是不存座位圖與分段介紹（啟動時提醒一次）。第八版（2026-11-24）放寬 `seatmap_url` 檢查，接受網站內建的 `/seatmaps/…` 示範座位圖；還沒跑第八版時，種子活動改存空的座位圖（活動頁畫自動示意圖）並提醒。第九版（2026-11-24）加了 `events_meta.category`（固定清單）與 `events_meta.gallery`（jsonb 陣列，≤ 12 張）；還沒跑第九版時，服務不存分類與相簿（啟動時提醒一次）。

| 資料表 | 主鍵 | 寫入者 | 依部署區分 |
| --- | --- | --- | --- |
| `events_meta` | `(deployment, event_id)` | 身分驗證服務 | 是 |
| `appeals` | `(deployment, event_id, token_id, wallet)` | 身分驗證服務 | 是 |
| `pass_requests` | 流水號 | 身分驗證服務 | 是（第六版） |
| `gate_sessions` | `(deployment, event_id, gate_wallet, device_id)` | 身分驗證服務 | 是（第六版） |
| `risk_scores` | `(deployment, event_id, nullifier)` | AI 服務 | 是（第六版） |
| `social_posts` | 流水號 | AI 服務 | 是（第六版） |
| `chain_events` | `(tx_hash, log_index)` | AI 服務 | 交易雜湊本身唯一 |
| `funding_edges` | `tx_hash` 唯一 | AI 服務 | 同上 |

`deployment` = `鏈 ID:合約地址:部署區塊雜湊前 8 碼`，來自 `deployments/<network>.json` 的 `deploymentId`。

所有表都依部署區分（schema 第六版，2026-11-12）。**資料庫還沒執行第六版 `schema.sql` 之前，兩個模式各用一個 Supabase 專案**；執行之後可以共用。升級方式：在 Supabase SQL Editor 執行整份 `supabase/schema.sql`（可重複執行，舊資料保留、`deployment` 是空字串，新程式讀不到它們），再重啟兩個服務。資料庫還沒升級時服務照舊版方式寫入並提醒一次。

AI 服務以本機檔案為準（`ai/data/{risk|graph|posts}-{部署代號雜湊前 8 碼}-{活動}.json`），Supabase 只是備份。換了部署（例如重啟本機鏈）或雲端平台的檔案系統不持久時，分數不會自動還原，風險頁顯示「尚未分析」，主辦方按一次「重新分析」；唯一會從 Supabase 補回的是人工審查標記。

### 鏈上紀錄快取

`/v1/rpc` 在方法白名單與流量計數之後，對單筆或整批皆為 `eth_getLogs` 的請求優先查記憶體快取；全部可回答才回傳對應 id 的結果，否則整包轉發節點。混合其他方法的批次照舊轉發。

有合約地址時預設啟用，`LOG_CACHE=0` 可關閉（本機鏈也預設開啟）。背景從部署區塊每 9,000 塊依序同步全部合約日誌，每 4 秒補到最新高度減 12 塊；未確認尾段不存入快取。距已確認高度不超過一段時可開始回答，查詢尾段再向節點補查；尾段超過一段、起點早於部署區塊、其他地址或指定 `blockHash` 時交回節點。同步失敗至少等下一輪再試。`/v1/health` 啟用時附 `logCache: { ready, from, syncedTo, count }`。快取只存在記憶體，重啟後重新同步。
