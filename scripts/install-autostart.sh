#!/bin/bash
# LibreTV 开机自启注册脚本（请在「系统自带 Terminal.app」中运行，不要在 IDE 内置终端运行）
#
# 用法：
#   bash /Users/zhangpan/Project/service/LibreTV/scripts/install-autostart.sh
#
# 背景：IDE 内置终端无法与 launchd 的用户域通信，执行 launchctl bootstrap 会报
# "Bootstrap failed: 5: Input/output error"（连 launchctl print 只读查询同样失败），
# 因此必须由系统自带终端来执行注册动作。
set -euo pipefail

LABEL="com.libretv.server"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> 检查运行位置"
if [[ "${TERM_PROGRAM:-}" == *"CodeBuddy"* || "${CODEBUDDY_IDE_SESSION:-}" != "" ]]; then
  echo "    ⚠️  当前疑似 IDE 内置终端，launchctl 可能失败。"
  echo "    如报错，请改用系统自带 Terminal.app（应用程序 → 实用工具 → 终端）重新执行本脚本。"
fi

echo "==> 检查 plist"
if [[ ! -f "$PLIST" ]]; then
  echo "    ✗ 未找到 $PLIST" >&2
  exit 1
fi
plutil -lint "$PLIST"

echo "==> 检查启动脚本"
if [[ ! -x "$APP_DIR/scripts/start.sh" ]]; then
  echo "    ✗ 启动脚本不可执行：$APP_DIR/scripts/start.sh" >&2
  exit 1
fi

echo "==> 检查 .env"
if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "    ✗ 缺少 $APP_DIR/.env（需包含 PASSWORD）" >&2
  exit 1
fi

echo "==> 卸载旧实例（如有）"
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true

echo "==> 注册服务"
if launchctl bootstrap "gui/$(id -u)" "$PLIST"; then
  echo "    ✓ 注册成功"
else
  echo "    ✗ 注册失败。若报 'Input/output error'，说明当前不是系统原生终端会话。" >&2
  echo "      请用 Terminal.app 打开后重试本脚本。" >&2
  exit 1
fi

sleep 3

echo "==> 验证"
if launchctl list | grep -q "${LABEL}"; then
  echo "    ✓ 服务已注册："
  launchctl list | grep "${LABEL}"
else
  echo "    ✗ 服务未出现在 launchctl 列表中" >&2
  exit 1
fi

if lsof -nP -iTCP:8080 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "    ✓ 端口 8080 正在监听"
  curl -s -m 10 http://127.0.0.1:8080/api/status && echo
else
  echo "    ⚠️ 端口 8080 未监听，请查看日志："
  echo "       tail -f $HOME/Library/Logs/LibreTV.err.log"
fi

echo
echo "完成。服务已设置为开机自启，崩溃会自动重启。"
echo "查看日志： tail -f $HOME/Library/Logs/LibreTV.out.log"
echo "停止服务： launchctl bootout gui/$(id -u)/${LABEL}"
echo "卸载自启： rm $PLIST && launchctl bootout gui/$(id -u)/${LABEL}"
