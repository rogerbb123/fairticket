#!/usr/bin/env bash
# 更新到 main 最新版：拉程式、裝套件、建置網頁、重啟四個服務。用法：sudo /opt/fairticket/deploy/vps/update.sh
set -euo pipefail
cd /opt/fairticket
# repo 是私人的：借用執行 sudo 那位使用者的 gh 登入拉程式（權杖只放環境變數，不出現在指令列）
GH_TOKEN=$(sudo -u "${SUDO_USER:?請用 sudo 執行}" gh auth token) sudo -u fairticket --preserve-env=GH_TOKEN \
  git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' pull --ff-only
sudo -u fairticket npm ci --prefix pass-service --omit=dev
sudo -u fairticket .venv/bin/pip install -q -r ai/requirements.txt
sudo -u fairticket bash -c 'set -a; . /etc/fairticket/web.env; set +a; npm ci --prefix web && npm --prefix web run build'
# 只重啟已 enable 的服務：切換前身分驗證服務不要 enable（和 Render 共用代付錢包，不能兩邊同時跑）
declare -A PORT=([fairticket-pass@real]=8401 [fairticket-pass@demo]=8402 [fairticket-ai@real]=8411 [fairticket-ai@demo]=8412)
for u in "${!PORT[@]}"; do systemctl is-enabled -q "$u" && systemctl restart "$u"; done
sleep 10 # AI 服務啟動要載入 pandas 等套件
for u in "${!PORT[@]}"; do
  systemctl is-enabled -q "$u" || continue
  printf '%s ' "$u"; curl -fsS -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:${PORT[$u]}/v1/health" || echo 失敗
done
