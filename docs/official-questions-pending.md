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

## 官方來源

- [Meta Earth JS SDK](https://github.com/openmetaearth/meta-earth-js-sdk)
- [Meta Earth 帳戶說明](https://github.com/openmetaearth/me-docs/blob/main/docs/getting-started-for-developers/account-details.md)
- [ME Pass 官方 iOS App](https://apps.apple.com/us/app/me-pass-meta-earth-pass/id6475705957)
- [Meta Earth 測試網 Faucet](https://www.mec.me/zh-TW/faucet)
- [Meta Earth 開發文件](https://docs.mec.me/)
