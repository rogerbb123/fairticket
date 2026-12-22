# FairTicket 防黃牛實名票券系統

建立在 ME Network 上的防黃牛票券：**一個真人、一張票、只能原價轉**，由合約自動執行。
MetaEarth Hackathon 2026: BEACON · 主賽道 4「消費級產品與支付」

| 防線 | 做法 | 程式位置 |
| --- | --- | --- |
| 售票方式由主辦方選 | **抽選**：commit-reveal 種子＋開獎區塊雜湊，分批 Fisher–Yates 洗牌；多票區時依第一、第二志願配位<br>**分批搶購**：開賣後每 N 秒一批，早一批優先、同批用區塊雜湊洗牌；多票區＋電腦配位 | `contracts/contracts/` |
| ME ID 限購 | 每場不同的匿名代號（nullifier），換錢包也無效；KYC 等級查 ME Hub | `pass-service/` ＋ 合約 `register` |
| AI 黃牛偵測 | 規則＋孤立森林＋關係圖群組，LLM 寫中文說明、解析轉賣貼文 | `ai/` |
| 原價候補池 | 釋出的票自動以原價配給候補下一位，不能指定買家；搶購售完後也能排候補 | 合約 `releaseToPool`、`joinQueue` |
| 入場門 | 持票人每 30 秒簽出動態 QR code；可授權手機金鑰代簽；離線也能驗票 | `web/src/pages/EntryCode.jsx`、`GateScan.jsx` |

### 對應民眾對現有售票平台的抱怨（2026-11 網路聲量整理）

| 抱怨 | FairTicket 的做法 |
| --- | --- |
| 開賣當機、刷卡付款卡住 | 付款與出票同一筆交易；分批搶購不用拼毫秒 |
| 手動重新整理太快被當外掛停權（拓元 2026-05 約 2.5 萬帳號） | 不靠行為判斷停權：限購由 ME ID、搶票靠分批；AI 只標記，取消要主辦方選原因並全額退款；**被取消可申訴**，**透明度報告**公開取消件數與原因 |
| 實名資料填錯票就失效、偽造證件 | ME ID 認證一次；入場靠簽章動態碼 |
| 視線遮蔽沒有事先揭露（消基會） | 票區可標「視線部分受限」並寫明原因，購買前必須勾選確認，入場碼也會標示 |
| 活動變更或取消後退款困難 | 票款由合約代管到活動開始；主辦方可開放**退票期**（開了只能放寬），持票人自己退、款項直接從代管款退回 |
| 臉書讓票社團假票詐騙 | **票券查詢頁**：不用登入就能查真偽、原價、能否入場；**轉讓連結**：錢與票同一筆交易交換 |
| 身障席規則不一、超賣 | **無障礙席**：需無障礙資格通行證、本人＋1 位陪同、與一般票同時開賣；合約保證不超賣 |
| 抽選大家都填好位子、低價區沒人選 | **多票區抽選＋第一、第二志願**，配到較便宜的票區退差額 |
| 一般人錢包沒有手續費 | **手續費代付**：領票、釋出、轉讓、退票、提領只要簽名，平台付手續費 |

## 評審 5 分鐘體驗

公開網址：<https://fairticket.kevinlinlab.com>（部署在 ME 測試網）。網頁右上角可切換兩種模式：

- **體驗模式**（建議評審先用）：不需要 ME Pass 或錢包，在右上角「選擇帳號」按「＋ 粉絲錢包」，就會建立體驗錢包並自動發測試幣。
- **真實模式**：需要 ME Pass 的測試網 ME ID（進階認證），並用 MetaMask 等瀏覽器錢包；網站會自動在錢包加入 ME 測試網（Chain ID 400）。

**公開網址（體驗模式）**：先在右上角「選擇帳號」按「＋ 粉絲錢包」，約 10 秒後測試幣到帳就能買票。

| 想看什麼 | 去哪裡 | 看點 |
| --- | --- | --- |
| 全部攻擊一頁看完 | `/redteam` 紅隊攻防牆 | 18 張精選攻擊：擋下 14、AI 標記 2、擋不住 2（主動說明）；「搶票起跑線」可以重播 |
| 買一張票 | `/e/8` → 選票區 → 購買 | 同一批次內隨機配位，配位結果在畫面上揭曉；票在「我的票券」，入場碼每 30 秒換一次 |
| 抽籤沒有作弊 | `/verify/9` | 用鏈上公開資料在你的瀏覽器重算抽選結果 |
| 鏈上即時動態 | `/live` | 剛才的購買幾秒內出現在事件列，每一筆都能點到 ME 區塊瀏覽器 |
| AI 找出人頭集團 | 右上角「選擇帳號」→「＋ 主辦方錢包」 → `/org/new` 建一場抽選活動 → 風險頁「開始演練」 | 現場用真交易建 5 個人頭，約 10 秒後 AI 標成高風險；換「交易所入金」抓不到（已知盲點） |

**本機 demo**（照下一節在自己的電腦跑）：右上角「選擇帳號」切換角色，有預先建好的粉絲、主辦方與黃牛帳號。

| 想看什麼 | 去哪裡 | 看點 |
| --- | --- | --- |
| 只能原價轉 | 小安：`/me` →「期末音樂會（候補示範）」→ 釋出到候補池；換小貝：`/me`（小恩沒有票，可以在活動頁自己按「加入候補」再接著示範） | 票自動以原價給候補第一位，沒有人能挑買家或加價 |
| 抽籤沒有作弊 | `/verify/1` | 220 人登記搶 80 張的抽選，在瀏覽器重算結果 |
| AI 找出人頭集團 | 主辦方（學生會）：`/org/1/risk` →「簽章並查看分數」 | 資金關係圖、每個帳號的中文說明、貼上轉賣貼文對到票號 |

完整的 60 種攻擊與測試網交易連結在 [docs/紅隊測試總表.md](docs/紅隊測試總表.md)。

## ME Network 使用證據

### 合約地址（ME 測試網，Chain ID 400，2026-11-25 部署）

| 合約 | 真實模式（查真的 ME ID） | 體驗模式（模擬身分，給評審試玩） |
| --- | --- | --- |
| 主合約 FairTicket | `0x9f4bF153E44e8f8dc6726874B6469549038c08AA` | `0xecd7ed4e6f56944EB6f39bD86d9528C726616a16` |
| 售票模組 FairTicketSales | `0x4aF22788Ace919140737e86873349C1e91d7C52e` | `0x6aDcDA301375c7e3F3844697759CFcaa53d6B300` |
| 代付與查詢模組 FairTicketRelay | `0x97d50159ec781A1fF21CC54F0aC891B861a52aad` | `0x454276C753369bFACA8C292cf91b76769E40A543` |
| 部署交易（主合約） | [391FFCC7…](https://www.explorer-testnet.me/zh_TW/transactions/391FFCC7E4975F58911681B3B72E7EAEDDFAFB0CF42F0011F27604ACE39DAB9C?netType=hub)（區塊 5509181） | [92C9A3FA…](https://www.explorer-testnet.me/zh_TW/transactions/92C9A3FA52FDFE1E0A4065C3D1D20B152BAFC2B782E2DB6828609E2C21592CFC?netType=hub)（區塊 5509184） |

- 部署者兼管理者：`0x219920cefB4E3f39c0a784847F926dDB59756Cc6`（ME 位址 `me1yxvjpnhmfclnns98sjz8lyndmdvh2mxxsr437g`，同一個帳戶）
- 區塊瀏覽器：<https://www.explorer-testnet.me>；部署紀錄：[deployments/metestnet.json](deployments/metestnet.json)、[deployments/metestnetdemo.json](deployments/metestnetdemo.json)、[docs/deployments.md](docs/deployments.md)

### 交易紀錄（目前合約上的實際使用，2026-12-06 從鏈上事件整理）

到 2026-12-06，真實模式合約上已有 15 場活動、18 筆訂單、4 次入場核銷；體驗模式合約上有 10 場活動、46 筆抽選登記、21 筆訂單。每一類各挑第一筆：

| 動作 | 模式 | 瀏覽器連結 |
| --- | --- | --- |
| 主辦方建立活動 | 真實 | [862C07D2…](https://www.explorer-testnet.me/zh_TW/transactions/862C07D2148784BE03BF59AD874BF13C36C312FE727E25E52B3A69F26D9C7702?netType=hub) |
| 粉絲帶 ME ID 通行證下單 | 真實 | [39B5A2E1…](https://www.explorer-testnet.me/zh_TW/transactions/39B5A2E170CF9CFFCB729A6FFE343686CB814FE8E8B706C265B0284331B77713?netType=hub) |
| 分批搶購自動結算、出票 | 真實 | [F7795768…](https://www.explorer-testnet.me/zh_TW/transactions/F7795768F399CB356E7B1FA76F3C8F86BE89C1D842E020F1EBC7EDDFA02CE97E?netType=hub) |
| 抽選登記（ME ID 通行證） | 真實 | [A5A652BC…](https://www.explorer-testnet.me/zh_TW/transactions/A5A652BCCAFA7DE650F82005160CAA550DC43A0C077FFAA53C0C64E13B0CBEB2?netType=hub) |
| 原價指定轉讓（錢與票同一筆交換） | 真實 | [3CE260D2…](https://www.explorer-testnet.me/zh_TW/transactions/3CE260D2B8C56474307A7FFFF21E2BCF4C898EC449CE3A9FD0D511BEB32B3778?netType=hub) |
| 釋出到候補池 | 真實 | [2CECA14B…](https://www.explorer-testnet.me/zh_TW/transactions/2CECA14B1855444B1181225D1D0C4FDC5F099202B76D78CC750C63FD34A2D886?netType=hub) |
| 入場驗票核銷 | 真實 | [302E970D…](https://www.explorer-testnet.me/zh_TW/transactions/302E970D1A5F96C347B11DD3D188A440D96C7704B9E2B458F3003E27C57001E6?netType=hub) |
| 抽選開獎（公開種子＋區塊雜湊） | 體驗 | [E3539578…](https://www.explorer-testnet.me/zh_TW/transactions/E3539578F268C5CE0117074D4C17D4CC01CBDBDAC73327CB8CAA997E07CC73E2?netType=hub) |
| 候補以原價自動配到釋出的票 | 體驗 | [F59A1E5D…](https://www.explorer-testnet.me/zh_TW/transactions/F59A1E5D50F1D215F53928B35DCC0C231E5FED49EF1E50D31C2256DF04A12816?netType=hub) |
| 主辦方取消票券、全額退款 | 體驗 | [4CA5C195…](https://www.explorer-testnet.me/zh_TW/transactions/4CA5C195BE87CE0D69064152439D458FA90AE7544C2752E771F560B139EE0189?netType=hub) |

ME 的 EVM 交易在鏈上會被包成一筆 ME Hub 交易，瀏覽器只認外層編號，所以上面連結用的是外層編號（換算方式見 [pass-service/src/explorer.js](pass-service/src/explorer.js)）。攻擊被合約拒絕的鏈上紀錄（如 `TransferDisabled`、`PriceAboveFace`、`TicketUsed`）在 [docs/紅隊測試總表.md](docs/紅隊測試總表.md) 的「ME 測試網實測」各節；那幾節是在 11-25 重新部署前的舊版合約上跑的，各節開頭寫明了合約地址。

### ME Hub 串接（ME ID 與 KYC）

- 粉絲申請通行證時，身分驗證服務向 ME Hub REST（`https://beta-hub-1317.explorer-testnet.me`）查詢錢包綁定的 ME ID 與 KYC 等級：先查子帳戶 `/metaearth/kyc/QuerySubAccountDidResponse`，查不到再查主帳戶 `/metaearth/did/did`。程式在 [pass-service/src/identity.js](pass-service/src/identity.js)。
- 只有 `KYC_LEVEL_TWO`（進階認證）才會發通行證；合約用「每場不同的匿名代號」限制一個 ME ID 的購買張數，換錢包也無效。ME ID 明文不上鏈、不寫日誌。
- 自己查任一位址的 KYC 等級：`npm run check-meid -- <位址>`。

## 快速開始（本機 demo）

需要 Node.js 20 以上、Python 3.11 以上。

```bash
npm run setup       # 安裝全部模組、建立 .env、編譯合約（只需一次）
npm run dev         # 啟動本機鏈 → 部署 → 種子資料 → 三個服務
npm run dev:phone   # 同上，但網頁改用 HTTPS，手機才能開相機掃碼（第一次開啟要略過自簽憑證警告）
```

開啟 <http://localhost:5173>，右上角「選擇帳號」切換角色。每次 `npm run dev` 都會重建一條全新的本機鏈。
網頁會把 `/pass`、`/ai` 轉發到兩個後端服務，所以手機只要連網頁這一個網址。

| 服務 | 網址 |
| --- | --- |
| 網頁（粉絲、主辦方、驗票、公開驗證） | http://localhost:5173 |
| 身分驗證服務（通行證、RPC 轉發、活動資訊） | http://localhost:8787 |
| AI 風險分數服務 | http://localhost:8100 |
| Hardhat 本機鏈 | http://127.0.0.1:8545 |

### Demo 帳號與活動

| 帳號 | 用途 |
| --- | --- |
| 主辦方（學生會） | 三場活動的主辦方：開獎、管理驗票人員、AI 儀表板 |
| 驗票人員 | 已被授權驗票所有活動 |
| 粉絲 小安～小恩 | 已持有 #3 的票，可直接展示入場碼 |
| 未綁定 ME ID／未完成進階認證 | 展示身分檢查（F2） |
| 黃牛 錢包 1～5 | 同一個 ME ID 綁 5 個錢包（紅隊 R-01） |
| 輪椅使用者 阿哲 | 已通過無障礙資格（模擬），可買無障礙席與陪同票 |

| 活動 | 狀態 | 用來展示 |
| --- | --- | --- |
| #1 資管系迎新晚會 | 已開獎；220 位登記者，其中 20 人是人頭集團 | AI 風險儀表板、轉賣貼文比對 |
| #2 校園演唱會 | 登記中，3 張票 | 從登記到開獎的完整流程 |
| #3 社團成果發表會 | 已開獎，demo 粉絲都持有票 | 入場碼、驗票（含離線模式）、釋出、轉讓 |
| #4 冬季星光演唱會 | 分批搶購販售中，四個票區；搖滾區已售完、有候補；看台區視線部分受限；無障礙席；小貝持有一般區 2 張 | 選票區購買、電腦配位、加入候補、分票、一人一張入場、視線揭露、無障礙席、退票期 |
| #5 跨年晚會 | 分批搶購，`npm run dev` 後約 5 分鐘開賣 | 開賣倒數 → 準時按下立即購買 |
| #6 畢業舞會 | 多票區抽選登記中（舞池區 3 張、座位區 5 張），10 人已填志願 | 第一、第二志願、開獎配位、公開驗證 |
| #7 系際籃球冠軍賽 | 分類「運動」，兩天後開賣（場邊主隊側／客隊側粉絲挑區、看台系統配區） | 瀏覽活動頁的分類與「即將開放」篩選 |
| #8 票務公平講座 | 分類「講座」，現在就能報名（單一票區 100 張） | 瀏覽活動頁的分類、搜尋 |

`npm run rush` 會另外建立一場「搶票模擬」：1 支搶票腳本、30 位手快的真人、8 位慢一點的真人同時搶 10 張票，印出結果並模擬 2000 次，比較腳本與真人的中選率（腳本約 32%、同批真人約 32%、晚一批 0%）。

開獎需要的種子檔放在 `deployments/seed-event-<編號>.localhost.json`，在主辦方管理頁上傳即可。
完整的 demo 腳本與簡報規劃見 [docs/presentation.md](docs/presentation.md)；隊友的安裝、操作與開發說明見 [docs/使用說明.md](docs/使用說明.md)。

## 測試

```bash
npm test                      # 合約 170 項＋身分驗證服務 117 項＋AI 181 項（2026-12-05）
npm run e2e                   # 端對端 22 項（需先 npm run dev；會改變 demo 狀態，重跑 dev 即可重置）
npm run rush                  # 搶票模擬（需先 npm run dev）：腳本與真人的中選率比較
npm run verify-draw -- 2      # LT-8：用鏈上公開資料重算活動 #2 的抽選
npm run check-meid -- 0x…     # 查一個錢包在 ME 測試網綁定的 ME ID 與 KYC 等級
node web/scripts/screens.mjs  # 自動走過所有畫面並截圖到 web/screens/（需先 npm run dev）
```

AI 評估（模擬資料，不代表真實世界的準確度）：

```bash
node scripts/run-py.js -m fairticket_ai.evaluate --seeds 10 --mode both   # 抽選與分批搶購各 10 組隨機情境：比較四種方法
node scripts/run-py.js -m fairticket_ai.evaluate --chain      # 讀本機鏈上的活動 #1
node scripts/run-py.js -m fairticket_ai.posts --eval 1        # AI-6：10 則假貼文的票號比對（驗收 ≥ 8）
```

10 組隨機情境的平均（2026-11-16 重跑）：

| 方法 | 精確率 | 召回率 | F1 |
| --- | --- | --- | --- |
| 只用規則 | 100% | 56% | 71.5% |
| 只用孤立森林 | 44.9% | 43.5% | 44.1% |
| 只用關係圖 | 61.5% | 96% | 75.0% |
| **三者合成** | **100%** | **96%** | **97.9%** |

分批搶購（10 組平均，2026-11-16 重跑）：開賣瞬間大家都在搶，**只看速度的規則一個都抓不到**；三者合成精確率 100%、召回率 97.0%、F1 98.4%，正常群體沒有人被標高風險（2026-11-10 時最差一組有 1 位公司福委會員工被標高風險，小集團與交易所的修正後消失）。

模擬中有四種「看起來可疑、其實正常」的群體：社團幹部統一儲值、朋友約好同時登記、**公司福委會補助票價**（同一金主＋同時登記＋剛好票價，騙過關係圖）、**熱血單人粉絲**（新錢包＋剛好票價＋秒登記，騙過孤立森林）。三者合成時兩群都不會被標成高風險。轉賣貼文比對：AI 解析 10／10、只用規則 8／10。

## 文件

| 文件 | 內容 |
| --- | --- |
| [docs/spec/01-product.md](docs/spec/01-product.md) | 產品規格與需求目錄（需求編號以此為準） |
| [docs/spec/02-architecture.md](docs/spec/02-architecture.md) | 系統架構、信任模型、失效模式、部署拓樸 |
| [docs/spec/03-contracts.md](docs/spec/03-contracts.md) | 合約：狀態機、函式、簽章格式、不變量 |
| [docs/spec/04-services.md](docs/spec/04-services.md) | 身分驗證服務、AI 服務、資料庫 |
| [docs/spec/05-web.md](docs/spec/05-web.md) | 前端路由、帳號、文案規則 |
| [docs/spec/06-testing.md](docs/spec/06-testing.md) | 測試層級、需求追溯、紅隊清單 |
| [docs/spec/07-changes.md](docs/spec/07-changes.md) | 2026-11-12 已全部實作的變更 C-1～C-22 紀錄（決策理由與測試案例；現況以 01–06 為準） |
| [docs/plan.md](docs/plan.md) | 到 12/6 的時程、決策結論、工作包與分工 |
| [docs/review-2026-11-11.md](docs/review-2026-11-11.md) | 審查報告（已知問題與處理狀態） |
| [docs/presentation.md](docs/presentation.md) | Demo Day、demo 影片與評審問答 |

## 專案結構

```text
fairticket/
├── contracts/      Hardhat：FairTicket.sol（主合約）→ FairTicketSales.sol（售票模組）→ FairTicketRelay.sol（代付與查詢），共用 FairTicketBase／FairTicketActions；測試、部署、種子與搶票模擬；lib/ 是共用的簽章、抽選、批次重算
├── pass-service/   身分驗證服務（Node.js＋Express）：通行證、ME Hub 查詢、RPC 轉發、驗票同步
├── ai/             AI（Python）：simulate → features → models → explain／posts → api；indexer 讀鏈
├── web/            React＋Vite：14 個畫面；scripts/screens.mjs 截圖檢查
├── supabase/       schema.sql（貼到 Supabase SQL Editor 執行，可重複執行）
├── scripts/        setup、dev、e2e、verify-draw、check-meid
├── docs/           spec/（完整規格）、plan.md（計畫）、review-2026-11-11.md（審查報告）、presentation.md（demo 腳本與簡報規劃）
└── deployments/    部署地址、ABI、本機種子產物（本機產物不進版本控制）
```

## 設定 Supabase

1. 到 Supabase Dashboard → SQL Editor，貼上 `supabase/schema.sql` **整份**執行。改版後再執行一次即可（只會補上新欄位）。
2. 在 `.env` 填入 `SUPABASE_SECRET_KEY`（Project Settings → API Keys → Secret keys）。這把金鑰只給後端用，絕不可放進前端或提交。
3. 重新 `npm run dev`。啟動訊息出現「儲存 supabase」就表示已接上。

| 資料表 | 誰寫入 | 內容 |
| --- | --- | --- |
| `events_meta` | 身分驗證服務 | 活動名稱、介紹、票區名稱與顏色、購票須知；依部署區分（唯一公開可讀的表，主辦方可在管理頁修改） |
| `pass_requests` | 身分驗證服務 | 通行證請求紀錄（只有匿名代號前 8 碼） |
| `risk_scores` | AI 服務 | 風險分數與說明 |
| `chain_events`、`funding_edges` | AI 服務背景同步 | 鏈上事件與資金轉帳的備份 |
| `social_posts` | AI 服務 | 轉賣貼文與比對結果 |
| `gate_sessions` | 身分驗證服務 | 驗票手機離線時的待補送清單（只有票號與時間） |
| `appeals` | 身分驗證服務 | 被取消票券的申訴與主辦方回覆（只有本人與主辦方看得到；設定 Supabase 時，缺表會回報錯誤） |

沒有 secret key 時，身分驗證服務改存記憶體，AI 改存 `ai/data/`，功能照常運作。

## 設定 AI（AI-4 說明、AI-6 貼文解析）

`.env` 的 `LLM_BACKEND` 決定由誰呼叫 Claude：

| 值 | 做法 | 適用 |
| --- | --- | --- |
| `claude-cli` | 呼叫本機 Claude Code（`claude -p`），使用登入的 Claude 訂閱 | 本機 demo |
| `api` | Anthropic API，需要 `ANTHROPIC_API_KEY` 與帳戶餘額 | 公開部署的服務 |
| `gemini` | Google Gemini API，需要 `GEMINI_API_KEY`（Google AI Studio 申請，有免費額度）；模型 `GEMINI_MODEL`，預設 `gemini-flash-latest` | 公開部署的服務（`render.yaml` 預設） |
| `template` | 說明用固定模板、貼文用規則解析 | 不需要任何帳號 |

用 `claude-cli` 前先安裝並登入一次：`npm i -g @anthropic-ai/claude-code`，然後執行 `claude` 登入。
呼叫時不給任何工具、不載入 MCP 伺服器、在空的暫存資料夾執行，並移除 `ANTHROPIC_API_KEY`（否則 Claude Code 會改用 API 金鑰計費）。
訂閱額度是給個人使用的，部署成給別人用的線上服務時請改用 `api` 或 `gemini`。任何一種方式失敗都會退回模板或規則，demo 不會中斷。

AI 服務啟動後會在背景同步鏈上事件與資金轉帳（快取在 `ai/data/chain-cache-*.json`），主辦方按「重新分析」時只需補抓新區塊。

## 部署到 ME Network 測試網

`npm run check-testnet -- metestnet` 檢查健康狀態；真人操作後用 `npm run check-real -- <eventId> <地址…>` 驗證。體驗合約可用 `npm run attack:testnet` 重播攻擊並回收測試幣（本機：`npm run attack:live-local`）；參數、接續與限制見 [測試網測試](docs/spec/06-testing.md)。

ME 測試網實測（2026-11）：約 4.9 秒一個區塊、`eth_getLogs` 一次最多 10,000 個區塊、只有 http；交易附帶的金額必須是 0.00000001 MEC（10^10 wei）的整數倍，否則節點拒絕。前端與 AI 都已改成分段查詢。

0. 測試 MEC：官方水龍頭 <https://www.mec.me/zh-TW/faucet>（選 Hub，每個地址每天 2 MEC）。ME 用 Ethermint 金鑰，`me1…` 和 `0x…` 是同一個帳戶的兩種寫法，Hub 上領到的錢在 EVM 也能用；1 MEC = 10^18 wei。
1. 在 `.env` 設定 `DEPLOYER_KEY`。每個測試網模式另建一個設定檔 `.env.metestnet`（真實）與 `.env.metestnetdemo`（體驗），各放**重新產生**的 `PASS_SIGNER_KEY`、`SECRET_SALT`（本機那組不要沿用，兩個模式也不要共用）以及該模式的 `FT_NETWORK`、`IDENTITY_MODE`。部署腳本依 `--network`、服務依 `FT_NETWORK` 先讀對應的檔案再讀 `.env`，同名變數以該模式的檔案為準；這些檔案同樣不進版本控制。ME Pass 不能匯出私鑰、只有助記詞時，推導路徑是 `m/44'/118'/0'/0/0`（不是 MetaMask 的 60），地址用 EVM 算法。`npm run dev` 一律用本機鏈、模擬身分與 Hardhat 帳號 #19 當 keeper，不受這些設定影響。
2. 確認自己的 ME ID：`npm run check-meid -- <0x 或 me1 地址>`，看到「達到登記門檻」才能取得通行證。先當 ETH 子帳戶查，查不到再當 ME ID 主帳戶查（ME Pass 的 ME ID 可能直接綁在這個地址上）。
3. `npm --prefix contracts run deploy:testnet`，然後到[區塊瀏覽器](https://www.explorer-testnet.me/)確認。
4. 把 `pass-service` 和 `ai` 部署到 Render 或 Railway（需 HTTPS），`LLM_BACKEND` 改成 `api` 或 `template`；前端的 `VITE_PASS_SERVICE_URL`、`VITE_AI_SERVICE_URL` 指向它們。
5. 分批搶購需要自動結算：在 `pass-service` 設定 `KEEPER_KEY`（一個有少量測試 MEC 的錢包，只用來付結算的手續費）。沒有設定時，粉絲要在網頁上自己按「立即配位」。測試網約 5 秒一個區塊，**每批建議 10～15 秒**。

### 公開網站：體驗模式與真實模式（方案 B）

同一個網站有兩種模式，各自連到**不同的合約與後端**，體驗用的模擬身分無法在真實活動登記：

| | 真實模式 | 體驗模式（網站預設） |
| --- | --- | --- |
| 合約 | `npm --prefix contracts run deploy:testnet` → `deployments/metestnet.json` | `npm --prefix contracts run deploy:testnet-demo` → `deployments/metestnetdemo.json` |
| 服務環境變數 | `FT_NETWORK=metestnet`、`IDENTITY_MODE=mehub` | `FT_NETWORK=metestnetdemo`、`IDENTITY_MODE=mock`、`DEMO_TOOLS=on`、`FAUCET_MEC=0.05` |
| 帳號 | ME Pass 錢包（真的 ME ID） | 瀏覽器自動建立「體驗錢包」，第一次使用自動領測試幣 |

- pass-service 與 ai 各部署兩份（真實、體驗），雲端平台上設 `PASS_HOST=0.0.0.0`；前端設 `VITE_PASS_SERVICE_URL`／`VITE_AI_SERVICE_URL`（真實）與 `VITE_DEMO_PASS_SERVICE_URL`／`VITE_DEMO_AI_SERVICE_URL`（體驗），用 `npm --prefix web run build` 產生靜態檔上傳。
- 體驗模式的 keeper 錢包（`KEEPER_KEY`）負責發測試幣、代付手續費、紅隊演練，需要定期到水龍頭補 MEC。
- **換通行證簽章者**：在 `contracts/` 執行 `NEW_PASS_SIGNER=<地址> npx hardhat run scripts/set-pass-signer.js --network metestnet`（或 `metestnetdemo`），`DEPLOYER_KEY` 必須是合約管理者。只需要新簽章者的地址；換完舊的通行證立即失效，腳本會更新 `deployments/<網路>.json`。
- **測試網部署紀錄不會被覆寫**：`deployments/metestnet.json`／`metestnetdemo.json` 是正式合約，部署腳本發現已存在就停止；確定要換新合約才加 `FORCE_DEPLOY=1`。
- **體驗模式的示範活動**：`npm --prefix contracts run seed:testnet-demo` 照真實時間建立一場抽選與一場分批搶購（登記到 2026-12-26），活動資訊寫進 `deployments/events-meta.metestnetdemo.json`（服務啟動時載入）；抽選種子存在 `deployments/seed-event-<編號>.metestnetdemo.json`，不可提交或分享。已經建立過就不會重複建立。
- **證明後台真的在跑**：上方「幕後」頁即時列出合約事件與服務狀態，每筆交易都連到區塊瀏覽器；AI 頁的「紅隊演練」可選六種黃牛手法，現場用真交易建立人頭錢包並登記，重新分析後看關係圖（本機各 10 個人頭實測：共同金主、資金回收 10/10 高風險，分層注資 10/10 中風險，交易所入金與賣入場金鑰抓不到，0 元轉票只到中風險；其他帳號 0 誤判）。

## 與規格書不同的設計決定

| 項目 | 規格書 | 實作 | 原因 |
| --- | --- | --- | --- |
| 指定轉讓 | 單一函式 `transferToFriend` | `offerToFriend` ＋ `acceptFriendOffer` 兩步 | 單一函式由賣家呼叫，接手者無法在同一筆交易付款，價格上限就無法在鏈上強制 |
| 開獎 | 第 9 節寫一筆交易、第 11 節寫分批 | 分批 `draw(eventId, maxSteps)` | 測試網 gas 上限未知 |
| 公開期限 | 只看時間 | 另外檢查「目前區塊 ≤ 開獎區塊 + 256」 | `blockhash` 超過 256 個區塊會變成 0，產生可預測的亂數 |
| 每人上限 | 欄位未列在資料結構 | C-1：`maxPerPerson` 限制每場累計；額度為 `max(held, bought) + pendingQty` | 指定轉讓的接手者需要上限檢查 |
| 未售出席次 | 未定義 | 抽選後計為庫存，候補者加入時才鑄造 | 避免一次鑄造大量票券超出 gas 上限 |
| 放棄中籤 | 未定義 | C-4：開始前可放棄並全額退款；開始後可由任何人代領，只有已達持有上限而不能領票者仍可放棄 | 否則中籤卻不能去的人只能領票再釋出 |
| 票款結算 | 未定義 | 主辦方在活動開始後才能 `settleRevenue` | 確保活動取消時所有人都能全額退款 |
| 取消可疑票券 | 退款給持有人 | C-5：活動開始前可取消並退款，席次回到候補池；開始後禁止取消 | 讓真粉絲拿到被收回的票 |
| OpenZeppelin | 未指定版本 | 5.0.2 | 5.1 以上使用 `mcopy`，與 evmVersion `paris` 不相容 |
| 入場碼 | 持票人錢包每 30 秒簽一次 | 另有 `checkInDelegated`：錢包在驗票口簽一次授權給手機臨時金鑰（**最長 15 分鐘**），由金鑰每 30 秒簽 | MetaMask 每 30 秒跳簽章視窗無法使用；授權綁定票號與持有人，票轉手即失效。原本 12 小時可以「前一天授權給買家手機」，等於鏈下轉賣入場資格（2026-11-10 安全檢查），縮短後人頭必須在入場當下配合 |
| 申請通行證 | 傳地址即可 | 要附錢包對 `passAuthMessage` 的簽章（30 分鐘內重複使用），通過後才計入限流 | 否則任何人都能用別人的地址狂送申請，把對方的限流次數用完（搶票時讓對手拿不到通行證） |
| 活動取消時的退票手續費 | 未定義 | 記在 `returnFees`，取消後 `refundReturnFee` 退回給當初退票的人 | 手續費留在票款裡，取消後主辦方不能結算，不退就永遠卡在合約；取消應全額退款 |
| 轉讓抽成何時給主辦方 | 轉讓時立即入帳 | 留在票款，活動開始後隨票款結算；活動取消時退回賣家（同樣記在 `returnFees`） | 取消時受讓者拿回原價，抽成若已給主辦方，賣家會永遠損失、主辦方在取消的活動上賺錢（2026-11-23） |
| 申訴成功的補救 | 未定義 | 主辦方可 `restoreEligibility` 歸還一張購票額度 | 被取消不還額度（防黃牛馬上再買），誤判時要有補救（2026-11-23） |
| 修改票價 | 只有單一票價 | `updateEventParams` 指定票區（開賣前） | 多票區活動原本只能改第一個票區 |
| AI 風險分數 | 三種方法加權 | 加權後再與群組風險取較大值；**高風險只給所屬群組 ≥ 3 人的帳號**，個人最高中風險；分批搶購不使用登記時間訊號；孤立森林百分位乘上「原始異常分數門檻」 | 紅隊評估（`fairticket_ai/redteam.py`）：個人把票 0 元轉出和「送朋友」在鏈上一樣；搶購時大家都秒下單；沒有黃牛時原本也會硬標出一批人 |
| 離線驗票（CK-5） | 「事後批次核銷」 | `checkInLate`：驗票人員補送時，入場碼時間窗放寬為 6 小時 | 一般核銷只接受 ±30 秒，離線放行後無法補送 |
| KYC 判斷 | `hasMeId` | ME Hub `kycLevel ≥ KYC_LEVEL_TWO` 且 ME ID 啟用中（`ME_KYC_MIN_LEVEL` 可調） | 實測查詢結果有 `kycLevel`；測試網只出現一、二級 |
| 金額指紋 | 未定義 | 只連「從交易所入金的孤兒錢包」，且每群只接一個既有群組 | 避免同時段匯票價的正常團體被串進人頭集團 |
| 售票方式 | 只有抽選 | 主辦方每場選「抽選」或「分批搶購」（`EventParams.mode`） | 貼近真實售票網站；搶購用「每 N 秒一批、同批隨機」抹平腳本的毫秒優勢，同時讓準時按下的人優先 |
| 純先搶先贏 | — | 不提供 | 鏈上同一區塊內的順序取決於手續費出價與網路延遲，等於讓腳本和出高價的人贏 |
| 多票種、座位 | P2（demo 只做單一票種、自由入座） | 分批搶購每場最多 254 個票區（粉絲自己挑區，大型體育場也放得下）、抽選最多 16 個票區（價位）；電腦配位（票區內座號）；不做單一座位的自行選位 | 真實售票網站的基本功能；自行選位留待未來 |
| 候補與釋出 | 只有抽選 | C-2、C-3：搶購售完或停售後可加入該票區候補；未配對的釋出票可由釋出者隨時取回；停售後不再販售未發行座號 | 不放回去讓人「撿票」，避免撿票程式又佔優勢 |
| 指定轉讓次數 | 每人每場 1 次 | 主辦方設定（0～255 次）＋買多張可「分票」（張數 − 1 次） | 主辦方開放一人買多張時，多的票要能分給朋友 |
| 一人一張入場 | 未定義 | 主辦方可開啟：同一匿名代號只能核銷一張（`HolderEntered`） | 防止一人買多張後把多的入場碼賣掉 |
| 合約結構 | 單一合約 | 主合約 `FairTicket` → 售票模組 `FairTicketSales` → 代付與查詢模組 `FairTicketRelay`，找不到的函式依序 delegatecall，共用儲存（`FairTicketBase`）；對外一個地址、合併 ABI | 單一合約超過 24KB 部署上限 |
| 抽選多票區 | 單一票價 | `registerZones` 填第一、第二志願，預付較高票價；開獎時洗牌同時配位，配到較便宜的票區退差額；候補依志願配對 | 低價區沒人選、分配困難（天下雜誌） |
| 退票 | 只有釋出到候補池 | `openRefundWindow`：主辦方開放退票期（手續費上限 10%，開了只能延長、只能降手續費），持票人 `returnTicket` | 活動變更（換場地、取消演出）時消費者要能退款 |
| 無障礙席 | 未定義 | 票區可設 `accessible`：需無障礙資格通行證（`FT_ACCESS`）、每筆最多 2 張（第 2 張為陪同票，不受一人一張入場限制）、不能指定轉讓 | 身障團體的訴求；ME ID 沒有身障欄位，資格目前由身分驗證服務決定 |
| 手續費 | 粉絲自付 | 不涉及付款的 8 種操作（C-3 含取回）可用 EIP-712 簽名，平台錢包代送（`execute`，流水號＋期限防重送） | 一般人錢包沒有手續費就無法操作 |

## 已知限制與待辦

- **C-1～C-5 合約修補已實作**：每場累計限購、停售後候補、未配對票取回、開始後代領中籤票與禁止取消票券；F-01～F-04 已改為 `contracts/test/` 回歸測試，F-05 保留現任持有人退款測試。既有部署不會自動更新。
- **「二級＝進階認證」已確認**（主辦方 2026-11-28 回覆）：`KYC_LEVEL_ONE` 是真人認證、`KYC_LEVEL_TWO` 是進階認證，`hasMeId: true` 不代表完成進階認證。還在一級的隊員：到官方水龍頭切「測試網 ME ID」→ 同一個位址選「進階認證」送出，再跑 `npm run check-meid` 確認。ME Pass App 的主網認證和測試網分開。
- **ME Pass 尚未開放網頁簽章**（主辦方 2026-11-28 確認擴充功能沒有 `window.ethereum` 介面）：本機用 demo 帳號；測試網可連 MetaMask 或匯入測試子帳戶私鑰（只存在該分頁）。MetaMask 已改用「授權手機入場金鑰」，只需簽一次。
- **人頭即時代簽入場仍擋不住**：入場授權最長 15 分鐘，人頭必須在買家入場當下遠端按簽章。系統只能確認「是持票人的錢包簽的」，無法確認「站在門口的是本人」，要做到只能比對長相（人工或刷臉），本專案選擇不做人工作業。靠「一個 ME ID 每場只能入場一張」＋「每次都要人頭即時配合」讓它難以規模化。
- **離線驗票的重複入場**：兩個入口同時離線時看不到彼此的紀錄。在驗票頁設定「第幾號入口／共幾個入口」後，離線時每個入口只放行分配給自己的票號（2 個入口時 1 號放單號、2 號放雙號），同一張票就不會從兩個入口各進一次（E-11）；陪同票不分流，以免和本人分開。沒有設定時仍可能重複放行，恢復連線補送時第二筆會顯示「重複入場」警示。代價：離線時走錯門的人要被請到另一個入口。
- **分批搶購以「區塊時間」分批**：訂單屬於哪一批，看它被包進的區塊時間，所以批次尾端按下的人可能落到下一批；批次長度應為區塊時間的 2～3 倍以上。同一批的亂數取自結算時錨定的區塊雜湊，和抽選的開獎區塊一樣，理論上出塊者能有限度地影響。
- **自動結算靠身分驗證服務代付手續費**（`KEEPER_KEY`）。它不能影響結果（任何人都能呼叫、亂數來自鏈上），只是讓粉絲不用自己按；服務停掉時網頁會出現「立即配位」按鈕。
- **重跑 `supabase/schema.sql`**（2026-11-09 第四版）：活動資訊改成依「部署」區分（`events_meta.deployment`＝鏈 ID:合約地址:部署區塊雜湊）。本機鏈每次重開的合約地址都一樣，沒有這個欄位時，新鏈會讀到上一條鏈同編號活動的名稱。使用 Supabase 的環境須先具備部署欄位與複合鍵；缺少時活動操作會回報 schema 不相容。
- **無障礙資格目前是模擬的**：ME ID 沒有身心障礙證明的欄位，`mehub` 模式一律視為沒有資格。正式版需串接身障證明（衛福部）或主辦方人工審核後簽發。
- **手續費代付由平台錢包付錢**（與自動結算共用 `KEEPER_KEY`），每個簽章者每分鐘最多 10 次、只代送 8 種不涉及付款的操作（C-3 含取回）。買票、加入候補、接受轉讓仍要粉絲自己付票價。
- **Supabase 申訴需要 `appeals` 資料表**，複合鍵為 `(deployment, event_id, token_id, wallet)`。未設定 Supabase 的記憶體模式在重啟時會清除申訴。
- **AI 成效來自模擬資料**，簡報時必須說明。資金轉帳掃描範圍在測試網上限 6 萬個區塊（約 3.4 天），更早就有的錢包年齡會被視為「至少回溯上限」。
- **AI 只抓得到「留下鏈上關聯」的集團**（紅隊評估 `python -m fairticket_ai.redteam`，200 正常＋20 黃牛、5 組平均）：

  | 黃牛手法 | 高風險 | 中風險以上 | 正常人被標高風險 |
  | --- | --- | --- | --- |
  | 原本的人頭集團（共同金主、剛好注資、秒登記） | 97～98% | 97～98% | 0 |
  | 資金回收到同一錢包的集團 | 0% | 85～100% | 0 |
  | 從交易所入金、金額加隨機、時間分散 | 0% | 0% | 0 |
  | 同一金主經中間錢包多層注資、慢慢養錢包、隔幾天才釋出 | 0% | 100%（2026-11-13 加入「多層注資」訊號，原本 0%） | 0 |
  | 找真人當人頭、鏈下付錢、0 元轉讓給買家 | 0% | 1～4% | 0 |
  | 找真人當人頭、授權入場金鑰給買家 | 0% | 0% | 0 |

  後四種在鏈上和正常人沒有差別，AI 不可能抓到；防線是制度設計（一個 ME ID 限購、只能原價轉讓、一人一張入場、入場授權 15 分鐘）。資金回收不設成高風險：社員活動後把幹部代墊的錢還給幹部，在鏈上和集團回收一模一樣。
- **真人把手機和 ME ID 一起交給黃牛，技術上仍擋不住**；目標是讓它難以規模化。
