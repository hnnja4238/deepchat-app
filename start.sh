#!/usr/bin/env bash
# 一键启动：缺依赖时先安装，然后读取同目录 .env 运行
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "首次启动，安装依赖…"
  npm install --omit=dev --no-audit --no-fund
fi

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

exec node server.js
