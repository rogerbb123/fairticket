# FairTicket 官方窗口待確認事項

以下依公開來源與團隊紀錄整理。未取得正式答覆的項目保留為問題。

| 主題 | 官方文件已確認 | 團隊文件記載 | 待官方回答 |
|---|---|---|---|
| ME ID 與 DID | ME Pass 官方 App 說明將 ME ID 描述為用於身分授權的 ZK-DID。 | [服務規格](spec/04-services.md)記載 FairTicket 如何用 DID 與 KYC 判定資格。 | 哪個 API 欄位可作為穩定的身分識別值？重新發證、撤銷或更換錢包後是否維持相同？ |
| KYC Level 2 | 所列公開來源尚無可引用的 Level 2 定義。 | [專案 README](../README.md)記載專案的 KYC 門檻。 | 請提供等級定義及 API enum，包含待審、撤銷與過期的狀態值。 |
| EVM 子帳戶 | 官方帳戶文件與 SDK 記載 ETH 衍生地址。 | FairTicket 依查得的 DID 產生 Nullifier。同 DID 測試使用合成資料。 | 同一 ME ID 下的不同 EVM 地址能否解析成相同 DID？是否要先綁定子帳戶？有無官方測試資料？ |
| ME Pass 手機 DApp | 官方 iOS App 說明記載多鏈錢包與內建應用生態。 | FairTicket Web 使用 EVM provider 與錢包簽章。 | iOS 與 Android 支援哪些 DApp 連線方式？請提供 provider、personal_sign 與鏈切換範例。 |
| ME Hub API | 官方 SDK 可作為開發參考。 | [服務規格](spec/04-services.md)記載團隊的身分查詢流程。 | 測試與正式環境的身分查詢端點、授權方式、IP 白名單、配額與限流回應為何？ |
| ME Testnet RPC | 官方 SDK 可作為網路設定參考。 | [專案 README](../README.md)記載團隊使用的測試網設定。 | 請提供推薦的 HTTPS EVM RPC、Chain ID、Explorer，以及歷史 logs 查詢的限制。 |
| Faucet 與測試 MEC | 官方 Faucet 頁面提供測試網選項，列明每地址每日一次、每次 2 MEC，UTC 00:00 重置。 | 團隊使用測試 MEC 驗證交易流程。 | EVM 測試地址應如何取得和使用 MEC？是否有供 CI 或團隊批量測試的官方管道？ |

## 主辦方已回覆（2026-11-28）

| 問題 | 回覆 | 對專案的影響 |
|---|---|---|
| KYC 等級怎麼判斷 | 以 `kycLevel` 為準：`KYC_LEVEL_ONE`＝真人認證、`KYC_LEVEL_TWO`＝進階認證；`hasMeId: true` 不代表完成進階認證。查詢 `GET https://beta-hub-1317.explorer-testnet.me/metaearth/kyc/DID?address=me1…`。一級升二級：官方水龍頭切「測試網 ME ID」→ 同一位址選「進階認證」。ME Pass App 的主網認證和測試網分開 | 門檻 `KYC_LEVEL_TWO` 正確，程式不用改；官方查詢與我們的子帳戶／主帳戶查詢回傳一致（隊員地址實測）。上表「KYC Level 2」一列的等級定義已解決，待審、撤銷狀態值仍未回答 |
| ME Pass 擴充功能能否做 EVM 簽章 | 目前不提供 `window.ethereum`／EIP-1193，ethers.js 無法透過它連線或簽交易 | 維持 MetaMask＋體驗錢包；簡報 Q&A 已加一題 |
| 有沒有 HTTPS EVM RPC | 有：`https://beta-hub-8545.explorer-testnet.me`，Chain ID 400 | 服務、腳本、`render.yaml`、`.env.example` 預設改用 HTTPS（REST 也改 `https://beta-hub-1317.explorer-testnet.me`）；舊 IP 是同一條鏈，可當備用 |
| 單筆交易上限 | 交易大小 1 MB 以內；手續費額度上限 300,000,000 | 代付服務上限 2,500 萬（`pass-service/src/gas.js`），遠低於上限 |

## 主辦方已回覆（2026-12-04 公告整理）

| 主題 | 內容 | 對專案的影響 |
|---|---|---|
| 繳交 | 12/6 23:59 前由隊長透過官方連結提交，每隊一件。5 項：① 專案說明（目標使用者、待解問題、核心功能、ME 使用方式）② 程式碼倉庫（連結＋指定 commit；README 要有依賴、設定、啟動步驟）③ Demo 影片 3～5 分鐘 ④ 體驗方式（線上網址或本機執行說明）⑤ ME 使用證據 | 繳交清單見 `docs/presentation.md` 第 2 節 |
| ME 使用證據 | 測試網合約地址、交易 hash、區塊瀏覽器連結都可以，但要寫清楚每筆對應什麼功能；合約在測試網即可，不用上主網 | 證據表逐筆寫「功能 → 交易連結」 |
| 必要整合 | 不強制使用 ME ID、CosmWasm、RollApp（會不會加分尚未回答） | 維持現狀 |
| 程式碼權限 | 私有 GitHub 可以，但要開權限給評審；官方建議另開一個評審專用 repo | 繳交前決定是否另開評審 repo |
| 參賽資格 | 在台就學或台灣居民，領獎時複查 | — |
| ME Pass 邀請碼 | 要綁官方邀請碼 `r1v4yydi` 或 `nhs1sdqu`，沒綁的私訊官方補綁（測試網不用） | 隊員自行確認 |
| Demo Day | **12/24 11:00～12:00 線上 Google Meet**；只有晉級的 4 組上台，每組 8 分鐘，每隊 1～2 人演示，影片或 PPT 都可以；連結前一週寄到隊長報名信箱；11:00 一定要準時進場；當天沒演示＝沒有領獎資格、不遞補；得獎名單 12/30 公布 | 不是實體會場，不用為共用 IP 調高 `RPC_RATE_PER_MIN` |
| ME ID 與 KYC | ME ID 是 `getMeIdBySubAccount` 回傳的 `info.did`（字串）；`hasMeId: true` 只代表查得到 ME ID、不代表做過進階認證；一人只能有一個 ME ID，換證件也不能再申請；合約直接查 KYC 只有 CosmWasm 可以，EVM 不行 | 維持「身分驗證服務查 KYC、發通行證」的做法；上表「ME ID 與 DID」一列的穩定識別值已回答（`info.did`） |
| ME Pass | 電腦網頁用 ME Pass 瀏覽器擴充功能連錢包、簽章；手機要向 ME Pass 開放平台申請，做成小程式 | 與 11/28 回覆一併考量：擴充功能不提供 EIP-1193，網頁仍用 MetaMask＋體驗錢包 |
| 測試網 | EVM RPC `http://118.175.0.249:8545`（公告只列 http；11/28 另提供 HTTPS `https://beta-hub-8545.explorer-testnet.me`）、EVM chain ID 400、Hub chain ID `mechain_400-1`、瀏覽器 https://www.explorer-testnet.me/zh-TW/home 、文件 https://docs.mec.me/ | 不用改設定 |
| MEC 精度與水龍頭 | EVM 18 位、Hub 8 位（1 MEC = 10^18 wei = 10^8 umec，合約照 ETH 用 `parseEther`）；水龍頭每地址每天 2 MEC，台灣時間早上 8 點重置 | 與現行程式一致 |

## 官方來源

- [Meta Earth JS SDK](https://github.com/openmetaearth/meta-earth-js-sdk)
- [Meta Earth 帳戶說明](https://github.com/openmetaearth/me-docs/blob/main/docs/getting-started-for-developers/account-details.md)
- [ME Pass 官方 iOS App](https://apps.apple.com/us/app/me-pass-meta-earth-pass/id6475705957)
- [Meta Earth 測試網 Faucet](https://www.mec.me/zh-TW/faucet)
- [Meta Earth 開發文件](https://docs.mec.me/)
