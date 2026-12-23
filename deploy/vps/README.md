# 自架部署：Ubuntu VPS（取代 Render）

一台機器跑全部：網頁（靜態檔）＋真實／體驗模式各一份的身分驗證服務與 AI 服務。Caddy 負責 HTTPS 與轉發，四個後端只聽本機。2026-12-02 依 Oracle Cloud ARM（Ubuntu 20.04、4 核、24 GB）撰寫。

| 網址 | 本機埠 | systemd 服務 |
| --- | --- | --- |
| `https://fairticket.kevinlinlab.com` | （靜態檔 `web/dist`） | caddy |
| `https://fairticket-test.kevinlinlab.com` | （靜態檔 `/opt/fairticket-test/web/dist`） | caddy（測試網站，見第 10 步） |
| `https://ft-pass.kevinlinlab.com` | 8401 | `fairticket-pass@real` |
| `https://ft-pass-demo.kevinlinlab.com` | 8402 | `fairticket-pass@demo` |
| `https://ft-ai.kevinlinlab.com` | 8411 | `fairticket-ai@real` |
| `https://ft-ai-demo.kevinlinlab.com` | 8412 | `fairticket-ai@demo` |

> **和 Render 只能有一邊在跑**：兩邊的身分驗證服務用同一把 `KEEPER_KEY` 送交易（自動結算、候補配對、代付），同時跑會互搶交易序號。VPS 驗證完再請組長在 Render 暫停四個後端（第 8 步）。

## 0. 先確認 80／443 沒被別的程式占用

```bash
sudo ss -tlnp '( sport = :80 or sport = :443 )'
```

沒有輸出才繼續。已有 nginx 等程式占用時，改用它轉發，不要裝 Caddy。

## 1. 開防火牆（Oracle 要開兩層）

1. Oracle 控制台 → Instance → Subnet → Security List → Add Ingress Rules：來源 `0.0.0.0/0`、TCP、目的埠 `80` 和 `443` 各一條。
2. VPS 內的 iptables（Oracle 的 Ubuntu 映像檔預設擋掉）：

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
sudo iptables -L INPUT --line-numbers   # 兩條 ACCEPT 要排在 REJECT 前面
```

## 2. 安裝 Node 22、uv（Python 3.11）、Caddy、OpenCode

```bash
sudo apt update && sudo apt install -y git curl debian-keyring debian-archive-keyring apt-transport-https
# Node 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
# uv：Ubuntu 20.04 內建 Python 3.8 太舊，用 uv 裝獨立的 Python 3.11
curl -LsSf https://astral.sh/uv/install.sh | sudo env UV_INSTALL_DIR=/usr/local/bin sh
# Caddy
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
# OpenCode：固定在已驗證的版本（CLAUDE.md「LLM 呼叫」；升級要重新核對旗標）
sudo npm install -g opencode-ai@1.19.5
node -v; uv --version; caddy version; opencode --version
```

## 3. 取得程式

```bash
sudo useradd -m -s /bin/bash fairticket
sudo git clone https://github.com/rogerbb123/fairticket.git /opt/fairticket
sudo chown -R fairticket: /opt/fairticket
cd /opt/fairticket
sudo -u fairticket uv venv --seed --python 3.11 .venv
```

## 4. 設定檔（金鑰只放這裡）

```bash
sudo mkdir -p /etc/fairticket
for f in pass-real pass-demo ai-real ai-demo web; do sudo cp deploy/vps/$f.env.example /etc/fairticket/$f.env; done
sudo chmod 600 /etc/fairticket/{pass,ai}-*.env
sudo nano /etc/fairticket/pass-real.env   # 逐一填空
```

- `PASS_SIGNER_KEY`、`SECRET_SALT`、`KEEPER_KEY`、Supabase：**和 Render 上對應服務的值一模一樣**，向組長拿，用安全管道傳，不要貼在聊天室。`SECRET_SALT` 換了，每個人的匿名代號都會變，一人限購就失效。
- `ai-*.env` 的 `OPENCODE_GO_API_KEY`：自己的 OpenCode Go 金鑰；`LLM_DAILY_LIMIT` 是每天上限，用完當天改用模板。
- `web.env` 的 Supabase 兩個值：和 Render 上 `fairticket-web` 相同。

## 5. 安裝套件、建置網頁、啟動服務

```bash
sudo cp deploy/vps/fairticket-pass@.service deploy/vps/fairticket-ai@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable fairticket-ai@real fairticket-ai@demo   # 身分驗證服務等第 8 步切換時才 enable
sudo deploy/vps/update.sh   # 第一次會順便安裝套件、建置網頁、啟動已 enable 的服務，最後印出 200
```

repo 是私人的：`update.sh` 拉程式時借用執行 `sudo` 那位使用者的 `gh` 登入，所以那位使用者要先 `gh auth login`，帳號要能讀這個 repo。

看紀錄：`journalctl -u fairticket-pass@real -f`（AI 第一次啟動要從部署區塊開始同步鏈上資料，會花一些時間；之後快取留在 `ai/data`，重開不用重來）。

## 6. Caddy

```bash
sudo cp deploy/vps/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
journalctl -u caddy -n 50   # 看到 certificate obtained successfully 代表 HTTPS 憑證拿到了
```

網頁存取紀錄（誰在什麼時間開了哪些頁）在 `/var/log/caddy/fairticket.log`、`fairticket-test.log`，每行一筆 JSON，每檔 20 MB、留 5 份。不要用 `sudo caddy validate` 檢查設定：它會先用 root 建出紀錄檔，Caddy 之後寫不進去、reload 失敗（舊設定照常運作）；真的建了就刪掉空檔再 reload。

官方節點自動切換（2026-12-23）：四個後端的 `ME_EVM_RPC_URL`、`ME_HUB_REST_URL` 指到本機的 `127.0.0.1:8545`、`127.0.0.1:1317`，由 Caddy 轉到官方 HTTPS 網址；連續 2 次（約 10 秒）沒回應就改走官方舊網址 `118.175.0.249`（同一條鏈），恢復後自動切回。目前是否切換：`journalctl -u caddy | grep health_checker`。

## 7. 驗證

- 打開 `https://fairticket.kevinlinlab.com`：體驗模式買一張票、真實模式頁面能載入。
- `curl https://ft-pass.kevinlinlab.com/v1/health`（四個網址都試）。
- 真實模式用 MetaMask 測一次購票驗證（確認 ME Hub 查詢與簽章金鑰正確）。

## 8. 切換

1. 組長在 Render 把 `fairticket-pass`、`fairticket-pass-demo`、`fairticket-ai`、`fairticket-ai-demo` 按 **Suspend**（不要刪除，出問題時按 Resume 就能切回去）。
   **確定 Render 暫停之後**才啟動 VPS 的身分驗證服務：`sudo systemctl enable --now fairticket-pass@real fairticket-pass@demo`，再 `curl http://127.0.0.1:8401/v1/health`、`:8402` 確認 200。
2. 通知大家改用 `https://fairticket.kevinlinlab.com`。Render 上的舊網站之後可關掉或改成導向新網址。

## 9. 之後更新

main 有新提交時：

```bash
sudo /opt/fairticket/deploy/vps/update.sh
```

## 10. 測試網站（可選）

另一份程式只用來建置網頁，給組長看還沒合併的畫面；後端共用正式站（另開後端會和正式站搶同一個代付錢包），所以後端的修改要在本機測。

```bash
sudo install -d -o fairticket -g fairticket /opt/fairticket-test
sudo -u fairticket git clone https://github.com/rogerbb123/fairticket.git /opt/fairticket-test   # 私人 repo：用 gh 登入的權杖（同 update.sh 的作法）
# 四個後端的 CORS_ORIGINS 加上測試網址（逗號分隔），再重啟
sudo bash -c 'sed -i "s#^CORS_ORIGINS=.*#&,https://fairticket-test.kevinlinlab.com#" /etc/fairticket/{pass,ai}-*.env'   # 只做一次
sudo systemctl restart fairticket-pass@real fairticket-pass@demo fairticket-ai@real fairticket-ai@demo
sudo cp deploy/vps/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy
sudo /opt/fairticket/deploy/vps/update-test.sh redteam-testnet   # 之後換分支或更新都用這行
```

