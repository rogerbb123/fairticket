# 02 系統架構

> 版本 2026-11-12（C-1～C-22 已實作並併入）。依程式現況撰寫；與程式不一致時以程式為準並回頭修這份文件。
> 給隊員看的圖文導覽在《FairTicket 系統架構.pdf》（2026-11-10），這份是它的工程版：多了信任模型、失效模式、部署拓樸與容量限制。

## 1. 一句話

**一個真人、一張票、只能原價轉**，由 ME Network 上的合約自動執行；鏈下服務只負責「把真人身分翻譯成合約看得懂的通行證」與「讓操作更方便」。

## 2. 系統情境

```mermaid
flowchart TB
  fan["粉絲（手機）"] --> web
  org["主辦方（電腦）"] --> web
  gate["驗票人員（手機）"] --> web
  public["一般大眾"] --> web

  subgraph site["web/ React＋Vite（靜態網站）"]
    web["15 條路由：粉絲、主辦方、驗票、公開驗證、幕後"]
  end

  web -- "/pass：通行證、RPC 轉發、代付、申訴、活動資訊" --> pass
  web -- "/ai：風險分數、貼文比對（主辦方簽章）" --> ai

  subgraph backend["後端"]
    pass["pass-service/ Node.js＋Express"]
    ai["ai/ Python＋FastAPI"]
  end

  pass -- "查 KYC 等級" --> hub["ME Hub REST（官方）"]
  pass -- "JSON-RPC（讀取、轉發已簽交易、keeper／relay 交易）" --> chain
  ai -- "JSON-RPC（事件、逐塊資金轉帳）" --> chain
  ai -- "claude -p 或 Anthropic API" --> llm["Claude"]

  subgraph chain["ME Network EVM（chain 400）"]
    core["FairTicket（主合約，唯一對外地址）"]
    sales["FairTicketSales"]
    relay["FairTicketRelay"]
    core -. delegatecall .-> sales -. delegatecall .-> relay
  end

  pass --> db[("Supabase PostgreSQL")]
  ai --> db
```

瀏覽器不直接連鏈：測試網 RPC 只有 http，一律經 `pass-service` 的 `POST /v1/rpc` 轉發。

## 3. 元件與職責

| 元件 | 技術 | 擁有的資料 | 對外介面 | 規格 |
| --- | --- | --- | --- | --- |
| 合約 | Solidity 0.8.24、evm `paris`、OZ 5.0.2 | 票券歸屬、款項、候補順序、抽選結果、入場紀錄、取消原因 | 合併 ABI（`deployments/FairTicket.abi.json`） | [03-contracts.md](03-contracts.md) |
| 身分驗證服務 | Node.js 20＋、Express、ethers 6 | 通行證簽章私鑰、匿名代號鹽值、平台錢包（keeper／relay） | REST `/v1/*` | [04-services.md](04-services.md) |
| AI 服務 | Python 3.11＋、FastAPI、scikit-learn、networkx | 鏈上事件快取、風險分數、關係圖、貼文比對結果 | REST `/v1/*` | [04-services.md](04-services.md) |
| 網頁 | React 18、Vite 5、ethers 6 | 無（錢包金鑰只在瀏覽器） | 路由見 [05-web.md](05-web.md) | [05-web.md](05-web.md) |
| 資料庫 | Supabase（PostgreSQL＋RLS） | 活動介紹、申訴、分數備份、通行證紀錄 | 只有後端用 secret key 存取 | [04-services.md](04-services.md) 第 4 節 |

## 4. 信任模型

PDF 寫「合約是唯一需要信任的地方、其他服務停掉最多少了方便功能」。這句話對**票券與款項**成立，對**身分**與**可用性**不成立。正確的說法如下，簡報與問答請以這張表為準。

| 角色 | 能做什麼 | 不能做什麼 | 如果被入侵或作惡 |
| --- | --- | --- | --- |
| 合約 | 執行所有規則 | 不可升級、沒有管理者提款 | 程式錯誤無法修補，只能重新部署 |
| 管理者（`DEFAULT_ADMIN_ROLE`） | `setPassSigner` 更換通行證簽章者 | 不能動票、不能動款 | 換成自己的簽章者 → 等同控制身分驗證服務 |
| **身分驗證服務**（`PASS_SIGNER_KEY`、`SECRET_SALT`） | 決定「誰是哪個匿名代號」；看得到錢包 ↔ ME ID 的對應 | 不能動票、不能動款、不能改抽選結果 | **可以任意簽發匿名代號＝無限人頭，一人一票失效**；鹽值外洩可由 ME ID 反推各場匿名代號 |
| 平台錢包（`KEEPER_KEY`） | 付結算與代付的手續費；體驗模式發測試幣 | 不能影響結算結果（亂數來自鏈上）；代付款項只會記給簽章者 | 錢包被掏空 → 自動結算與代付停擺（粉絲可自己送交易） |
| 主辦方 | 建立活動、開獎、取消票券（需原因碼、全額退款）、開退票期、結算票款 | 不能換種子、不能在活動開始前拿走票款、不能加價 | 可拒絕公開種子（結果是活動取消、全員退款） |
| 驗票人員 | 核銷、離線補送（6 小時內） | 不能偽造持票人簽章 | 可放行不該進場的人（鏈下行為，合約管不到） |
| 出塊者 | 有限度影響開獎／批次錨定區塊雜湊 | 不知道主辦方種子（抽選） | 分批搶購沒有 commit-reveal，理論上可挑選雜湊 |
| AI 服務 | 標記 | 不能處分 | 分數錯誤只影響主辦方的判斷；看得到錢包關係圖 |

設計結論：

1. **身分驗證服務是信任根之一**，金鑰管理要比照合約部署金鑰：測試網與本機分開產生、不進版本控制、外洩時 `setPassSigner` 並公告。
2. 規則的「不可竄改」只涵蓋合約內的狀態；「一人一票」的強度 = 合約 × 身分驗證服務 × ME Hub 的 KYC。

## 5. 關鍵流程

### 5.1 取得通行證（所有付款操作的前置）

```mermaid
sequenceDiagram
  participant W as 網頁
  participant P as 身分驗證服務
  participant H as ME Hub
  participant C as 合約
  W->>W: 錢包簽 passAuthMessage v2（綁定錢包、部署、合約及期限；同部署可重用）
  W->>P: POST /v1/pass {address, eventId, auth, access?}
  P->>P: 驗本人簽章 → 限流（每地址每分鐘 5 次）
  P->>C: getEventInfo（活動存在？）
  P->>H: 查子帳戶 → 查不到再查主帳戶
  H-->>P: did、kycLevel、status
  P->>P: 驗 ME ID／KYC 與所需無障礙資格，成功才簽發
  P->>P: nullifier = keccak(SALT, did, eventId)；expiry = 鏈上時間 + 600
  P-->>W: {nullifier, expiry, pass}
  W->>C: register／registerZones／order／joinQueue／acceptFriendOffer（附 pass＋票價）
  C->>C: 驗簽章者 == passSigner、期限 ≤ 10 分鐘、綁定 msg.sender＋活動＋鏈＋合約
```

### 5.2 抽選

`Created →（regStart）→ Registering →（closeRegistration，任何人）→ Closed →（revealSeed，主辦方，drawBlock 之後且 256 塊內）→ Drawing →（draw 分批，任何人）→ Drawn`。逾期未公開 → `cancelIfNotRevealed`（任何人）→ `Cancelled`。細節見 [03-contracts.md](03-contracts.md) 第 3 節。

### 5.3 分批搶購

開賣即視為 `Drawn`。`order` 預付全額並記入批次 → 批次結束後 `settleBatch`：錨定區塊 → 下一塊取雜湊 → 批內洗牌、依序配位或退款。keeper 每 3 秒試算一次，會成功才送。

### 5.4 入場

```mermaid
sequenceDiagram
  participant F as 持票人手機
  participant G as 驗票手機
  participant C as 合約
  F->>F: 每 30 秒簽 FT1（錢包）或 FT2（入場金鑰，授權 ≤ 15 分鐘）
  F-->>G: QR code
  G->>G: 本機驗簽、比對鏈上持有人、時間窗、是否已入場
  alt 線上
    G->>C: checkIn／checkInDelegated（驗票錢包送）
  else 離線
    G->>G: 用事先下載的名單放行，排入待補送（localStorage）
    G->>C: 恢復連線後 checkInLate／checkInLateDelegated（6 小時內）
  end
```

補送是**驗票手機自己送交易**；`POST /v1/gate/:eventId/session` 只備份「票號＋掃描時間」讓主辦方知道哪個入口有離線紀錄。

### 5.5 手續費代付

粉絲簽 EIP-712 `Action` → `POST /v1/relay` → 服務回推簽章者、檢查期限（≤ 1 小時）與限流（每簽章者每分鐘 10 次）→ `staticCall` 試算成功才由平台錢包送 `execute`。只代送 7 種不涉及付款的操作。

### 5.6 AI 風險分析

背景執行緒每 15 秒同步事件與逐塊資金轉帳到本機快取 → 主辦方簽章後按「重新分析」→ 特徵 → 規則＋孤立森林＋關係圖 → 合成分數 → LLM 寫說明（失敗退回模板）→ 存檔。AI 只標記；處分一律由主辦方在後台選原因碼送 `revokeTicket`。

## 6. 資料放哪裡

| 類別 | 位置 | 原因 |
| --- | --- | --- |
| 票券歸屬、座號、款項、候補順序、抽選種子與結果、入場、取消原因碼 | 鏈上 | 需要任何人可驗證、無人可改 |
| 匿名代號（每場不同） | 鏈上 | 限購的依據；無法反推 ME ID、無法跨場串連 |
| ME ID 明文 | **不落地**（只在身分驗證服務的記憶體） | 隱私 |
| 活動名稱、介紹、海報、票區名稱與顏色、視線受限說明 | Supabase `events_meta`（公開可讀） | 不影響規則 |
| 申訴內容與回覆 | Supabase `appeals`（只有本人與主辦方） | 不該公開 |
| 風險分數與說明 | AI 本機檔案為主、Supabase `risk_scores` 備份 | 只給該場主辦方 |
| 關係圖（含錢包地址） | AI 本機檔案 | 不進資料庫 |
| 通行證申請紀錄 | Supabase `pass_requests`（地址＋代號前 8 碼） | 稽核 |
| 錢包私鑰、入場金鑰、驗票待補送清單 | 瀏覽器（session／localStorage） | 不送出 |

## 7. 部署拓樸

| 環境 | 鏈 | 身分 | 服務 | 用途 |
| --- | --- | --- | --- | --- |
| 本機 | Hardhat 31337（每次重建） | mock | `npm run dev` 一鍵啟動；keeper＝Hardhat #19 | 開發、demo 備援 |
| 測試網・真實模式 | ME 測試網 400，`deployments/metestnet.json` | mehub | pass-service＋ai 各一份 | 展示真的 ME ID |
| 測試網・體驗模式 | ME 測試網 400，`deployments/metestnetdemo.json`（另一份合約） | mock＋水龍頭＋紅隊演練 | pass-service＋ai 各一份 | 評審點開就能玩 |

- 網頁是一份靜態檔，依 `VITE_*` 與 `localStorage` 的模式切到兩組後端。
- 兩個模式的合約、通行證簽章者、鹽值必須**各自獨立**，體驗用的模擬身分才無法在真實活動登記。
- 部署紀錄必須含三個合約地址（主合約、售票、代付）與 `deploymentId`。

## 8. 失效模式

| 壞掉的東西 | 影響 | 降級方式 |
| --- | --- | --- |
| 身分驗證服務 | **網頁讀不到鏈、買不了票、線上驗票停擺**（RPC 轉發與通行證都經過它） | 驗票改離線模式；無其他備援 → 這是單點，見第 9 節 |
| ME Hub | 發不出新通行證（已發的 10 分鐘內仍有效） | 回 `CHAIN_UNAVAILABLE`，不會誤判成「沒有 ME ID」 |
| 測試網 RPC | 同身分驗證服務 | 讀取重試 3 次；切到本機鏈 demo |
| keeper 錢包沒錢或服務停 | 批次不會自動結算、沒有代付 | 網頁出現「立即配位」，粉絲自己送 |
| AI 服務 | 沒有風險儀表板 | 不影響售票與入場 |
| LLM | 沒有 AI 文字說明 | 自動退回模板與規則解析 |
| Supabase | 活動資訊、驗票備份與申訴可能無法讀寫 | 已設定 Supabase 時，這些儲存錯誤會回報給呼叫端。未設定 Supabase 時使用本機記憶體模式。 |
| 主辦方失聯 | 抽選無法開獎 | 逾期任何人可取消，全員退款 |

## 9. 容量與已知瓶頸

| 項目 | 現況 | 上線前要處理到什麼程度 |
| --- | --- | --- |
| RPC 轉發依來源 IP 限流（每分鐘 600 筆） | 會場共用一個對外 IP 時可能誤擋 | Demo Day 當天調高 `RPC_RATE_PER_MIN` 或設 `0` |
| 限流用 `req.ip` 但沒設定 `trust proxy` | 部署在雲端反向代理後，所有人共用同一個 IP → 水龍頭每小時全站只能領 10 次 | 已加 `TRUST_PROXY` 設定 |
| 限流狀態在記憶體 | 多副本或重啟就失效 | 黑客松單副本可接受 |
| 開賣瞬間每人都要查一次 ME Hub | ME Hub 吞吐量未知 | 測試網整合測試時量測；通過的結果已快取 60 秒 |
| 網頁一次讀全部票券與活動 | O(全站票數) | 活動多了要改成依活動查；黑客松可接受 |
| keeper 每 3 秒掃全部活動 | O(活動數) × 2 次 RPC | 黑客松可接受 |
| `eth_getLogs` 每次 10,000 塊 | 前端 `queryLogs`、AI 快取都已分段；申訴查 `TicketRevoked` 每次從部署區塊掃 | 部署久了會變慢（計畫 P2） |
| 合約大小 | 主合約 23,117／24,576 bytes（餘 1,459） | 新功能一律放 `FairTicketRelay` |

## 10. 架構決策紀錄

完整的「與原規格書不同的設計決定」在根目錄 README。影響架構的幾項：

| 決策 | 原因 | 代價 |
| --- | --- | --- |
| 三個合約以 delegatecall 串接、共用儲存 | 24KB 上限 | 狀態變數只能宣告在 `FairTicketBase`；不能用 Hardhat 預設的單一 factory |
| 合約不可升級 | 信任來自「連我們也改不了」 | 修 bug 要重新部署、鏈下資料以 `deploymentId` 區分 |
| 款項先記帳後提領 | 迴圈中不轉帳、防重入 | 使用者多一步「提領」（可代付） |
| 匿名代號 = keccak(鹽, did, 活動) | 換錢包無效、跨場不可串連 | 鹽值不可更換、身分驗證服務成為信任根 |
| 所有時間以區塊時間為準 | 本機鏈會快轉、測試網時鐘可能漂移 | 前端要同步鏈上時間 |
| 瀏覽器只連自己的後端 | 測試網 RPC 只有 http | 身分驗證服務成為可用性單點 |
| AI 只標記不處分；高風險只給 ≥ 3 人群組 | 個人行為在鏈上無法與正常人區分 | 抓不到沒有鏈上關聯的黃牛 |
| 每人上限是「每場累計買到的張數」（C-1） | 只限制同時持有，擋不住「買 → 轉 → 再買」的轉手漏斗 | 轉給朋友的票仍占額度；被主辦方取消的票不返還額度 |
| 釋出的票可隨時取回、搶購停售後可候補（C-2、C-3） | 使用者不應該因為按了釋出就同時失去票和錢 | 多一個合約函式與一種代付操作 |
| 活動開始後中籤即成交（C-4） | 不領票也不放棄會佔住名額，主辦方也收不到款 | 中籤者要在活動開始前決定 |
| 退款一律給現任持有人（D5） | 鏈上唯一確定有權利的人；鏈下金流合約看不到 | 0 元受讓的人被取消時拿到原價 |
| 平台錢包用保留額度而不是每日上限（C-13） | 要保護的是自動結算不能停；不需記帳、重啟不失效 | 不能限制單日花費速度 |
