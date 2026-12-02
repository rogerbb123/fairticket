#!/usr/bin/env bash
# 更新到 main 最新版：拉程式、裝套件、建置網頁、重啟四個服務。用法：sudo /opt/fairticket/deploy/vps/update.sh
set -euo pipefail
cd /opt/fairticket
sudo -u fairticket git pull --ff-only
sudo -u fairticket npm ci --prefix pass-service --omit=dev
sudo -u fairticket .venv/bin/pip install -q -r ai/requirements.txt
sudo -u fairticket bash -c 'set -a; . /etc/fairticket/web.env; set +a; npm ci --prefix web && npm --prefix web run build'
systemctl restart fairticket-pass@real fairticket-pass@demo fairticket-ai@real fairticket-ai@demo
sleep 10 # AI 服務啟動要載入 pandas 等套件
for p in 8401 8402 8411 8412; do printf '%s ' "$p"; curl -fsS -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$p/v1/health" || echo 失敗; done
