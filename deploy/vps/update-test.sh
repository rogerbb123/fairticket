#!/usr/bin/env bash
# 更新測試網站 fairticket-test：把 /opt/fairticket-test 切到指定分支並建置網頁。
# 只換畫面，後端共用正式站（另開後端會和正式站搶同一個代付錢包）。
# 用法：sudo /opt/fairticket/deploy/vps/update-test.sh [分支，預設 redteam-testnet]
set -euo pipefail
BRANCH=${1:-redteam-testnet}
cd /opt/fairticket-test
# repo 是私人的：借用執行 sudo 那位使用者的 gh 登入（權杖只放環境變數）
GH_TOKEN=$(sudo -u "${SUDO_USER:?請用 sudo 執行}" gh auth token) sudo -u fairticket --preserve-env=GH_TOKEN \
  git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' fetch origin "$BRANCH"
sudo -u fairticket git checkout -f -B "$BRANCH" FETCH_HEAD # 這份只用來部署，不保留本機改動
sudo -u fairticket bash -c 'set -a; . /etc/fairticket/web.env; set +a; npm ci --prefix web && npm --prefix web run build'
echo "測試網站已更新到 $BRANCH（$(sudo -u fairticket git log --oneline -1)）"
