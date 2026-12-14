#!/bin/bash
# LibreTV 启动脚本（macOS / 本机）
#
# 关键点：
# 1. 清除 IDE 注入的 NODE_OPTIONS（CodeBuddy 的 node-language-shim 会拦截
#    服务端出网请求，导致所有带 Cookie 的请求返回 500）；
# 2. 清除宿主环境的出网代理变量（IDE 注入的 HTTP_PROXY 指向沙箱临时端口，
#    IDE 会话结束后失效，上游请求会报 ECONNREFUSED 127.0.0.1:<随机端口>）。
# 其余环境变量从 .env 读取。
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"

# 移除会劫持网络请求的 Node 预加载钩子
unset NODE_OPTIONS
unset PYTHONPATH

# 加载 .env
if [[ ! -f .env ]]; then
  echo "错误：缺少 .env 文件，请先创建并设置 PASSWORD" >&2
  exit 1
fi
# 先清掉宿主/IDE 注入的出网代理（必须在 source .env 之前清除，否则会把
# .env 里部署者显式配置的 HTTPS_PROXY 也一并抹掉，导致应用直连被墙上游）
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
unset NO_PROXY no_proxy

set -a
# shellcheck disable=SC1091
source ./.env
set +a

export NEXT_TELEMETRY_DISABLED=1
export PORT="${PORT:-8080}"
export HOSTNAME="${HOSTNAME:-0.0.0.0}"

# 构建产物缺失时自动重建（launchd 开机自启时可能尚未构建过）
if [[ ! -f .next/BUILD_ID ]]; then
  echo "未找到构建产物，正在执行 npm run build ..." >&2
  npm run build
fi

exec node_modules/.bin/next start -p "$PORT"
