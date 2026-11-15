# 部署資訊（全隊以這頁為準）

這頁只放可以公開的地址與網址；**私鑰、鹽值、API 金鑰一律不寫在這裡**。部署或換金鑰後，請同步更新這頁。

## ME 測試網

| 項目 | 值 |
| --- | --- |
| EVM RPC | `http://118.175.0.249:8545`（只有 http，瀏覽器一律走身分驗證服務的 `/v1/rpc`） |
| chain ID | `400` |
| ME Hub REST | `http://118.175.0.249:1317` |
| 區塊瀏覽器 | <https://www.explorer-testnet.me> |

## 通行證簽章地址（部署合約時填這個）

合約只接受這個地址簽的通行證。私鑰在身分驗證服務負責人的電腦（`.env.metestnet`），上線後放在 Render，不交給任何人。

| 用途 | 簽章地址 | 對應的合約 |
| --- | --- | --- |
| **真實模式**（查真的 ME ID） | `0x0079F4EfE9BD6d819400287607aE8AEEDCa6A59a` | `deployments/metestnet.json` |
| 體驗模式（模擬身分，給評審試玩） | `0x8EbfA0eB9A147355456DbE3296e92F4CBe39d4dD` | `deployments/metestnetdemo.json` |

部署方式見 [部署-後端服務.md](部署-後端服務.md) 第 1 節：部署腳本目前要求 `PASS_SIGNER_KEY`（私鑰），可以先用任意金鑰部署，再由管理者呼叫 `setPassSigner(上面的地址)`；或把腳本改成接受 `PASS_SIGNER_ADDRESS`。

## 合約

| 項目 | 地址 | 狀態 |
| --- | --- | --- |
| 主合約 | `0xC9A5B0F5dC22563629eCA11E931F0f82ee72673A` | **舊版，待重新部署**（沒有代付模組，簽章者也不是上面的地址） |
| 售票模組 | `0xB5794585faf665e0FAee4d0D6449925e7caFEe9E` | 同上 |
| 代付與查詢模組 | — | 舊版沒有 |
| 管理者（部署錢包） | `0x219920cefB4E3f39c0a784847F926dDB59756Cc6` | 有 ME ID（KYC_LEVEL_TWO） |

重新部署後請更新上表，並提交 `deployments/metestnet.json`、`metestnetdemo.json`。

## 後端服務網址

| 服務 | 網址 |
| --- | --- |
| 身分驗證服務（真實） | 待合約部署後在 Render 建立 |
| AI 服務（真實） | 同上 |
| 身分驗證服務（體驗） | 同上 |
| AI 服務（體驗） | 同上 |
