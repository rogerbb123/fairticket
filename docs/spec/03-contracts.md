# 03 合約規格

> 版本 2026-11-12（C-1～C-6 已實作並併入）。對應 `contracts/contracts/*.sol`。標「⚠」的是已知缺陷（見 [../review-2026-11-11.md](../review-2026-11-11.md)）。本文件描述的是**目前的程式**。

## 1. 組成

| 檔案 | 部署 | 內容 |
| --- | --- | --- |
| `FairTicketBase.sol` | 否（abstract） | 型別、常數、**所有狀態變數**、事件、錯誤、通行證驗證、`_matchPool`、記帳工具；鎖住 ERC-721 標準轉帳 |
| `FairTicketActions.sol` | 否（abstract） | 粉絲操作的邏輯，以「行為人」參數取代 `msg.sender`：領票、退出候補、釋出、提出／取消轉讓、提領、退票 |
| `FairTicket.sol` | 是（對外地址） | 登記、開獎、加入候補、接受轉讓、入場、取消票券；`fallback` → Sales |
| `FairTicketSales.sol` | 是 | 建立與管理活動、取消後退款、結算票款、退票期、分批搶購、基本查詢；`fallback` → Relay |
| `FairTicketRelay.sol` | 是 | EIP-712 代付 `execute`、`refundReturnFee`、`matchPool`（2026-11-23 從主合約搬來）、`restoreEligibility`、分頁查詢 |

規則：

- 狀態變數只能宣告在 `FairTicketBase`。Sales 與 Relay 的寫入函式只能經主合約 delegatecall（`address(this) == _self` 時 revert）。
- 部署、測試、腳本一律用 `contracts/lib/deploy.js`（`deployFairTicket`、`attachFairTicket`、`mergedAbi`）。
- 編譯：0.8.24、`evmVersion: paris`、optimizer 200、`viaIR`。OpenZeppelin 固定 **5.0.2**。
- 大小上限 24,576 bytes：主合約 23,345、Sales 22,554、Relay 19,910（2026-11-23 實測 deployedBytecode，`matchPool` 已搬到 Relay）。**新功能一律放 Relay。** `FairTicketBase`／`FairTicketActions` 的程式會同時進三個合約。
- 合約不可升級，沒有管理者提款或暫停功能。

## 2. 資料模型

| 名稱 | 鍵 | 內容 |
| --- | --- | --- |
| `EventInfo` | `eventId` | 主辦方、售票方式、每人上限、抽成、轉讓次數、一人一張入場、票區數、批次秒數、四個時間點、種子承諾、開獎區塊、亂數、排序進度、中籤數、`firstWait`、狀態、退票期限與手續費 |
| `Zone` | `eventId, zone` | 票價、張數、已配座號數 `issued`、是否無障礙、抽選配出名額 `allocated` |
| `Entry[]` | lane | 登記／候補：匿名代號、錢包、已退出、已結算、第一／第二志願、配到的票區 |
| `Order[]` | `eventId` | 搶購訂單：匿名代號、錢包、票區、張數、批次、狀態（結算時批內就地洗牌，索引不固定） |
| `Ticket` | `tokenId` | 活動、持有人匿名代號、已入場、在池中、已退款、票區、座號、陪同票 |
| `FriendOffer` | `tokenId` | 指定對象、價格 |
| `Settlement` | `eventId` | 批次結算游標、段尾、錨定區塊、亂數 |

**lane** = `eventId << 8 | zone`。候補名單、候補池、`joined`、`unsold` 都以 lane 為鍵。抽選的登記名單固定在票區 0 的 lane；抽選的候補池仍依票區分開。

計數器（都以 `eventId, 匿名代號` 為鍵）：`held` 目前持有、`bought` 自己買到、還算在額度裡的張數（決定分票次數；不超過 `maxPerPerson`；只在退票期內退票、釋出後被別人接手時減 1）、`pendingQty` 未結算訂購、`transfersUsed` 已用轉讓次數、`entered` 已入場。

款項：`escrow[eventId]` 代管總額、`revenue[eventId]` 其中屬於已售出票款、`credits[address]` 待提領、`totalCredits`、`returnFees[eventId][address]` 已付退票手續費與轉讓抽成（活動取消時退回）；`_revoked[eventId][nullifier]` 被主辦方取消、尚未恢復資格的票數（`revocations` 查詢）。

## 3. 狀態機

```mermaid
stateDiagram-v2
  [*] --> Created
  Created --> Registering: 抽選：到 regStart（依時間推算）
  Created --> Drawn: 搶購：到 regStart（依時間推算）
  Registering --> Closed: closeRegistration（regEnd 後，任何人）
  Created --> Closed: 沒人登記也可結束
  Closed --> Drawing: revealSeed（主辦方）
  Drawing --> Drawn: draw 排完
  Closed --> Cancelled: cancelIfNotRevealed（逾期，任何人）
  Created --> Cancelled: cancelEvent（startTime 前，主辦方）
  Registering --> Cancelled: cancelEvent
  Closed --> Cancelled: cancelEvent
  Drawing --> Cancelled: cancelEvent
  Drawn --> Cancelled: cancelEvent
```

`_statusOf` 是「依時間推算」的狀態：儲存值為 `Created` 且已到 `regStart` 時，抽選回 `Registering`、搶購回 `Drawn`。

公開種子逾期 = `block.timestamp > revealDeadline` **或** `block.number > drawBlock + 256`（區塊雜湊消失）。

## 4. 函式

「通行證」欄：P＝一般通行證（`FT_PASS`）、A＝票區為無障礙席時改驗無障礙通行證（`FT_ACCESS`）。

### 4.1 活動（Sales）

| 函式 | 誰 | 前置條件 | 效果 |
| --- | --- | --- | --- |
| `createEvent(params, zones[], seedCommit)` | 任何人（成為主辦方） | 票區：分批搶購 1–254 個（票區編號是 uint8，255 保留給「無」）、抽選 1–16 個；每人上限 1–10、抽成 ≤ 10%、`regEnd > regStart` 且未過；抽選：`revealDeadline > regEnd`、`startTime ≥ revealDeadline`、有種子承諾、不得有無障礙席；搶購：批次 1–3600 秒、`startTime ≥ regEnd` | 建立活動 |
| `updateEventParams(id, zone, price, supply, maxPerPerson)` | 主辦方 | `regStart` 前 | 改某票區票價、張數與每人上限 |
| `setGate(id, gate, allowed)` | 主辦方 | 未取消 | 授權驗票錢包 |
| `cancelEvent(id)` | 主辦方 | `startTime` 前、未取消 | → `Cancelled` |
| `settleRevenue(id)` | 主辦方 | `Drawn` 且已到 `startTime` | `revenue` 全數轉入主辦方 `credits` |
| `openRefundWindow(id, until, feeBps, reason)` | 主辦方 | `Drawn`、`until ≤ startTime`、手續費 ≤ 10%；已開放時只能延後期限、調低手續費 | 開放退票期 |
| `setPassSigner(addr)` | 管理者 | — | 更換通行證簽章者 |

### 4.2 抽選（主合約）

| 函式 | 誰 | 通行證 | 前置條件 | 效果 |
| --- | --- | --- | --- | --- |
| `register(id, nullifier, expiry, pass)` | 粉絲 | P | `Registering`、`regEnd` 前、付票區 0 票價、此代號未登記過 | 進登記名單 |
| `registerZones(id, pref1, pref2, …)` | 粉絲 | P | 同上；付兩個志願中較高的票價；`pref2 = 255` 表示不選 | 同上 |
| `closeRegistration(id)` | 任何人 | — | 抽選、`regEnd` 後 | `drawBlock = 現在 + 5` |
| `revealSeed(id, seed)` | 主辦方 | — | `Closed`、`block.number > drawBlock`、未逾期、`keccak(seed) == seedCommit` | `randomness = keccak(seed, blockhash(drawBlock))` |
| `draw(id, maxSteps)` | 任何人 | — | `Drawing` | 分批 Fisher–Yates：位置 `i` 與 `i + keccak(r, i) % (n − i)` 交換，同時 `_allocate`（第一志願有名額就配，否則第二志願，否則候補） |
| `cancelIfNotRevealed(id)` | 任何人 | — | `Closed` 且逾期 | → `Cancelled` |
| `claim(id, position)` | 中籤者；`startTime` 之後任何人都能代領 | — | `Drawn`、未處理、中籤者未達每人上限（`held + pendingQty`） | 鑄票、退志願差額、票價轉入 `revenue`。票、差額與事件裡的錢包一律是中籤者 |

### 4.3 分批搶購（Sales）

| 函式 | 誰 | 通行證 | 前置條件 | 效果 |
| --- | --- | --- | --- | --- |
| `order(id, zone, qty, …)` | 粉絲 | A | 開賣期間、票區未售完、付全額、`held + pendingQty + qty ≤ maxPerPerson`；無障礙席每筆 ≤ 2 | 批次 = `(now − regStart) / batchSecs` |
| `settleBatch(id, maxSteps)` | 任何人 | — | 有未結算訂單、該批已結束 | 第一次：錨定目前區塊。之後：`rand = keccak(blockhash(anchor), id, batch)`，批內位置 `k` 與 `k + keccak(rand, k) % 剩餘` 交換並配位；錨定超過 256 塊則重新錨定；只有一筆不洗牌；活動已取消則逐筆退款 |

配位：剩餘張數（新座號＋池中票）≥ 訂購張數、不超過每人上限、未到 `startTime` → 整筆成交（先用池中票），否則整筆退款。無障礙席同一筆的第 2 張標為陪同票。

### 4.4 候補池與轉讓

| 函式 | 誰 | 通行證 | 前置條件 | 效果 |
| --- | --- | --- | --- | --- |
| `joinQueue(id, zone, …)` | 粉絲 | A | `Drawn`、`startTime` 前、付該票區票價；抽選：未登記過且未持票；搶購：該票區已售完，或已過停售時間 `regEnd`；`quota < maxPerPerson` | 排到候補尾端並立即嘗試配對 |
| `leaveQueue(id, zone, position)` | 本人 | — | `Drawn`、未處理；中籤名額在 `startTime` 之後不能放棄（`WrongStatus`），除非中籤者已達每人上限而領不到票 | 全額退款；放棄中籤時該名額以原始票進候補池 |
| `releaseToPool(tokenId)` | 持票人 | — | 未入場、`Drawn`、`startTime` 前 | 票進該票區候補池並嘗試配對；`tickets[tokenId].holder` 保留釋出者的匿名代號 |
| `reclaimFromPool(tokenId, poolIndex)` | 釋出者（`poolSeller`） | — | 票在池中、`Drawn`、`poolIndex` 是這張票在 `getPool` 陣列中的位置（不小於 `poolHead`）、釋出者 `held + pendingQty < maxPerPerson`；**沒有時間限制** | 從池中移除（與最後一格交換後 `pop`）、票過戶回釋出者、`held += 1`；`bought`、`transfersUsed`、`revenue` 不變；`TicketReclaimed`。在 `FairTicketRelay` |
| `matchPool(id, zone, maxSteps)` | 任何人 | — | `Drawn` | 手動推進配對（在 Relay；keeper 定時呼叫） |
| `offerToFriend(tokenId, to, price)` | 持票人 | — | 同釋出；非無障礙席；`price ≤ 票區原價`；還有轉讓次數 | 建立指定轉讓 |
| `cancelFriendOffer(tokenId)` | 持票人 | — | — | 取消 |
| `acceptFriendOffer(tokenId, …)` | 被指定者 | P | 付剛好 `price`；不同匿名代號；接手者未達上限 | 過戶；款項扣抽成記給原持有人；抽成留在 `revenue`（見下方「抽成」） |
| `returnTicket(tokenId)` | 持票人 | — | 退票期內、`startTime` 前、未入場 | 退原價扣手續費；票以原始票進候補池 |

`_matchPool(id, zone, maxSteps)`：`startTime` 後不動作。依序看候補名單，跳過已退出、已結算、已中籤、志願不含此票區的人；已達上限者自動退款出隊；其餘配到池中票（付原價給賣家、扣抽成）或未售出庫存（票價轉 `revenue`），配到較便宜志願退差額。自動觸發時最多 20 步；前面跳過的人太多時票會留在池中，由 keeper 呼叫 `matchPool` 補上。

**抽成（2026-11-23）**：轉售（`_matchPool`、`_fillOrder` 用到池中票）與指定轉讓的抽成都經 `_paySeller`：賣家拿原價扣抽成；抽成不直接記給主辦方，而是加進 `revenue` 並記在 `returnFees[id][賣家]`。活動照常舉行時隨票款由 `settleRevenue` 結算給主辦方；活動取消時由 `refundReturnFee` 退回賣家，與退票手續費相同。理由：取消時受讓者拿回原價，若抽成已給主辦方，賣家會永遠損失抽成、主辦方在取消的活動上賺錢。

**申訴成功（2026-11-23）**：`restoreEligibility(id, nullifier)`（主辦方、`Drawn` 且活動開始前、`_revoked > 0`）把 `_revoked` 減 1、歸還一張額度（`bought − 1`），抽選活動另外清除 `joined`，讓對方能重新候補；發出 `EligibilityRestored`。被取消的那張票不會回來。

轉讓次數上限 = `transferLimit + max(bought − 1, 0)`。`bought ≤ maxPerPerson` 且 `transfersUsed` 永不減少，所以每人每場最多轉出 `transferLimit + maxPerPerson − 1` 次（INV-9）。

**每人上限（C-1）**：`quota = max(held, bought) + pendingQty`。`order` 要求 `quota + qty ≤ maxPerPerson`；`joinQueue`、`_matchPool` 要求 `quota < maxPerPerson`（配對時超過的人自動退款出隊）；`_fillOrder` 以 `max(held, bought) + qty` 再檢查一次。`claim` 與 `acceptFriendOffer` 仍用 `held + pendingQty`：受讓不算買入，但受讓來的票會占額度。額度返還（`bought − 1`，已是 0 就不動）：退票期內退票、釋出的票被別人接手；被主辦方取消、指定轉讓、釋出後還沒人接手都不還。

### 4.5 入場（主合約）

| 函式 | 入場碼 | 時間窗 |
| --- | --- | --- |
| `checkIn(tokenId, window, holderSig)` | FT1 | `window ∈ [now/30 − 1, now/30 + 1]` |
| `checkInDelegated(tokenId, window, entryKey, validUntil, holderAuth, keySig)` | FT2 | 同上；`now ≤ validUntil ≤ now + 15 分鐘` |
| `checkInLate(…)` | FT1 | 掃描時間在 6 小時內且不在未來 |
| `checkInLateDelegated(…)` | FT2 | 同上；授權期限以掃描當時判斷 |

共同條件：呼叫者是該場驗票錢包、`Drawn`、未入場、不在池中；簽章者必須是目前的 `ownerOf(tokenId)`。開啟「一人一張入場」時同一匿名代號只能核銷一張（陪同票除外）。

### 4.6 管理與款項

| 函式 | 誰 | 效果 |
| --- | --- | --- |
| `revokeTicket(tokenId, reasonCode)` | 主辦方 | 原因碼不可為 0；只能在 `startTime` 之前（之後 `WrongStatus`）；持有人退回票區原價；票以原始票進候補池；不返還額度 |
| `withdraw()` | 任何人 | 提領自己的 `credits`（`nonReentrant`） |
| `refundCancelled(id, zone, position)` | 任何人代為觸發 | 活動取消後退登記／候補的預付款 |
| `refundCancelledTicket(tokenId)` | 任何人代為觸發 | 活動取消後退持票人（或池中票的釋出者）原價 |
| `refundReturnFee(id, wallet)` | 任何人代為觸發 | 活動取消後退回當初的退票手續費與轉讓抽成 |
| `execute(Action, sig)` | 任何人（平台錢包） | 以簽章者身分執行 8 種操作 |

**退款對象（D5，2026-11-11 定案）**：取消票券、退票、活動取消後的退款，一律給**當下的持票錢包**（池中的票給釋出者），金額是票區原價（退票扣手續費），與當初實際付了多少無關。以 0 元受讓的人被取消時拿到的是原價。理由：現任持有人是鏈上唯一確定有權利的人，指定轉讓的鏈下金流合約看不到。

### 4.7 查詢

`getEventInfo`、`statusOf`、`getZones`、`passHash`、`checkInHash`、`entryKeyHash`、`checkInWindowValid`、`lateWindowValid`、`currentBatch`、`ordersLength`、`getOrders`、`ordersOf`、`transfersLeft`、`queueLength`、`queueHead`、`getQueue`、`positionsOf`、`positionsAll(eventId, wallet)`（所有票區的候補位置，回傳票區與位置兩個陣列）、`zoneQueues(eventId)`（一次回傳每區的候補人數、候補起點、池中待配對、未售出名額；網頁與自動配對用它，不用一區問一次）、`poolPending`、`getPool`、`getTickets(fromId, toId)`、`domainSeparator`、`actionDigest`，以及各 public mapping。

## 5. 簽章格式

改任何一處都要同步改所有實作，並跑交叉比對測試。

| 用途 | 內容（`abi.encodePacked` 後 keccak，EIP-191 簽） | 簽章者 | 實作位置 |
| --- | --- | --- | --- |
| 通行證 | `"FT_PASS", wallet, nullifier, eventId, uint64 expiry, chainid, 合約` | 身分驗證服務 | 合約 `_passHash`、`contracts/lib/signing.js`、`pass-service/src/signing.js` |
| 無障礙通行證 | 同上，前綴 `"FT_ACCESS"` | 身分驗證服務 | 合約 `_verifyAccessPass`、同上兩個 lib |
| 入場碼 | `"FT_CHECKIN", tokenId, window, chainid, 合約` | 持票人或入場金鑰 | 合約 `checkInHash`、`contracts/lib/signing.js`、`web/src/lib/signing.js` |
| 入場金鑰授權 | `"FT_ENTRYKEY", tokenId, entryKey, uint64 validUntil, chainid, 合約` | 持票人 | 合約 `entryKeyHash`、同上 |
| 代付 | EIP-712，網域 `{name: "FairTicket", version: "1", chainId, verifyingContract: 主合約}`，`Action(uint8 kind,uint256 a,uint256 b,uint256 c,address to,uint256 nonce,uint256 deadline)` | 粉絲 | 合約 `FairTicketRelay`、`contracts/lib/relay.js`、`web/src/lib/relay.js`、`pass-service/src/relay.js` |

通行證效期最長 600 秒。匿名代號 `nullifier = keccak256(bytes32 salt, string did, uint256 eventId)`。

入場碼字串：`FT1.<chainId>.<tokenId>.<window>.<持票人簽章>`、`FT2.<chainId>.<tokenId>.<window>.<入場金鑰>.<授權期限>.<持票人授權>.<金鑰簽章>`。

代付 `kind`：1 領票（a 活動、b 位置）、2 退出候補（a 活動、b 票區、c 位置）、3 釋出（a 票號）、4 提出轉讓（a 票號、to、c 價格）、5 取消轉讓、6 退票、7 提領、8 取回（a 票號、b 池中位置）。

必須與合約一致的鏈下重算：`contracts/lib/lottery.js` 與 `web/src/lib/signing.js` 的 `shuffle`、`allocate`；`contracts/lib/batch.js` 與 `web/src/lib/signing.js` 的 `batchRandomness`、`shuffleBatch`。

## 6. 不變量

| 編號 | 不變量 | 測試 |
| --- | --- | --- |
| INV-1 | `address(this).balance == totalCredits + Σ escrow[eventId]`；`receive()` 拒收 | T-19 `assertSolvent` |
| INV-2 | `revenue[id] ≤ escrow[id]`；每張有效的已售出票在 `revenue` 中恰有一份票價，另加未退回的退票手續費與轉讓抽成（`Σ returnFees`） | 取消與退票期測試 |
| INV-3 | 每個票區 `issued ≤ supply`；抽選 `allocated ≤ supply` | 搶購超賣、無障礙席測試 |
| INV-4 | `held[id][n] + pendingQty[id][n] ≤ maxPerPerson`（同時持有），且 `bought[id][n] ≤ maxPerPerson`（每場累計） | R-01、R-11、C1-a～C1-i |
| INV-9 | 每人每場轉出次數 ≤ `transferLimit + maxPerPerson − 1` | R-12、C1-b、C1-i |
| INV-5 | 票只能經釋出、指定轉讓、取消、退票、配對換手；ERC-721 `transferFrom`／`approve` 一律 revert | R-05 |
| INV-6 | 指定轉讓價 ≤ 票區原價；抽成 ≤ 10% | R-06 |
| INV-7 | 迴圈中不對外轉帳；唯一的對外轉帳在 `_withdraw` | T-18 |
| INV-8 | 抽選與批次結果可由鏈上公開資料重算 | T-08、LotteryZones、BatchSale 重算測試 |

## 7. 常數

`DRAW_DELAY_BLOCKS 5`、`BLOCKHASH_WINDOW 256`、`PASS_MAX_TTL 600`、`CHECKIN_WINDOW 30`、`MAX_ENTRY_KEY_TTL 15 分鐘`、`OFFLINE_MAX_DELAY 6 小時`、`MAX_ROYALTY_BPS 1000`、`AUTO_MATCH_STEPS 20`、`MAX_ZONES 254`（分批搶購）、`MAX_LOTTERY_ZONES 16`（抽選，開獎完成時逐區處理，維持成本可控；254 區的建立活動實測約 661 萬 gas）、`MAX_PER_PERSON 10`、`MAX_BATCH_SECS 3600`、`MAX_REFUND_FEE_BPS 1000`、`MAX_ACCESSIBLE_QTY 2`。

## 8. 事件與錯誤

事件（AI 與前端依賴的欄位不可更動）：`EventCreated`、`EventParamsUpdated`、`GateUpdated`、`Registered`、`RegistrationClosed`、`SeedRevealed`、`DrawProgress`、`DrawCompleted`、`TicketClaimed`、`QueueJoined`、`QueueLeft`、`TicketReleased`、`TicketReclaimed`、`TicketMatched`、`FriendOfferCreated`、`FriendOfferCancelled`、`TicketTransferred`、`CheckedIn`、`TicketRevoked`、`EventCancelled`、`Refunded`、`RevenueSettled`、`Withdrawn`、`PassSignerUpdated`、`Ordered`、`BatchAnchored`、`BatchRandomness`、`OrderFilled`、`OrderRefunded`、`BatchSettled`、`RefundWindowOpened`、`TicketReturned`、`ActionRelayed`。

錯誤與前端白話訊息的對照在 `web/src/lib/errors.js`：`InvalidPass`、`AlreadyJoined`、`WrongStatus`、`WrongPayment`、`PriceAboveFace`、`NotWinner`、`NotHolder`、`TicketUsed`、`BadCheckIn`、`NotGate`、`TransferDisabled`、`SeedMismatch`、`InvalidParams`、`NotOrganizer`、`LimitReached`、`AlreadyClaimed`、`NothingToWithdraw`、`UnknownEvent`、`TransferFailed`、`SoldOut`、`HolderEntered`、`BadSignature`（前端尚無對照訊息）。

原因碼：取消票券 1 疑似人頭集團、2 加價轉賣證據、3 持票人要求、9 其他；退票期 1 一般、2 活動重大變更、3 視線或座位問題、9 其他。合約只要求非 0，語意由前端 `web/src/lib/config.js` 定義。
