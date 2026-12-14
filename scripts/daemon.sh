#!/bin/bash
# LibreTV 守护脚本 —— 不依赖 launchd 的用户态保活方案
#
# 用途：在无法执行 launchctl 的环境（如 IDE 内置终端，沙箱会拦截 launchd 写入型 IPC）
#       中提供「崩溃自动拉起 + 开机后自动恢复」的能力。
#
# 工作方式：以独立会话常驻，每 10 秒检查一次服务端口，异常则重新拉起。
#
# 启动（脱离当前终端会话）：
#   nohup /Users/zhangpan/Project/service/LibreTV/scripts/daemon.sh >> /tmp/libretv-daemon.log 2>&1 &
#
# 停止：
#   pkill -f "scripts/daemon.sh"

set -uo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8080}"
CHECK_INTERVAL=10

echo "[daemon] 启动于 $(date '+%Y-%m-%d %H:%M:%S')，监控端口 $PORT"

while true; do
  if ! lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[daemon] $(date '+%H:%M:%S') 检测到服务未运行，正在拉起..."

    # 继承本脚本的干净环境（无 NODE_OPTIONS 等 IDE 注入）
    cd "$APP_DIR" || continue

    # 先清掉宿主/IDE 注入的出网代理变量（IDE 注入的 HTTP_PROXY 指向沙箱临时端口，
    # 会话结束即失效，会导致上游请求 "ECONNREFUSED 127.0.0.1:<随机端口>"）。
    # 注意：必须在 source .env 之前清除——若放在 source 之后，会把 .env 里部署者
    # 显式配置的 HTTPS_PROXY 也一并抹掉，导致应用直连、被墙上游 TLS 握手被 RST。
    unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
    unset NO_PROXY no_proxy

    set -a
    # shellcheck disable=SC1091
    source ./.env 2>/dev/null || true
    set +a
    export NEXT_TELEMETRY_DISABLED=1
    export HOSTNAME="${HOSTNAME:-0.0.0.0}"

    if [[ ! -f .next/BUILD_ID ]]; then
      echo "[daemon] 构建产物缺失，先执行构建"
      npm run build >> /tmp/libretv-daemon.log 2>&1
    fi

    # setsid 让子进程完全脱离本守护脚本的会话，避免相互牵连
    if command -v setsid >/dev/null 2>&1; then
      setsid node_modules/.bin/next start -p "$PORT" >> /tmp/libretv.log 2>&1 &
    else
      nohup node_modules/.bin/next start -p "$PORT" >> /tmp/libretv.log 2>&1 &
    fi
    echo "[daemon] 已拉起 (PID $!)"
  fi
  sleep "$CHECK_INTERVAL"
done
