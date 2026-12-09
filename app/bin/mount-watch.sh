#!/bin/bash
# 看护进程：周期性协调注入状态，并响应设置里的开关
#
# 运行身份：root。理由与飞牛《应用权限》的规定一致 —— bind mount(2) 需要
# CAP_SYS_ADMIN，只能在生命周期脚本这一侧完成特权准备。本进程不做任何
# 对外服务、不监听端口，只做「挂载/卸载一个自己生成的文件」这一件事。
# 对外提供访问的 server.js 由 servicectl.sh 用 runuser 降权到应用专用用户运行。
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=common.sh
. "$SELF_DIR/common.sh"

mkdir -p "$VAR"
echo $$ >"$WATCH_PID_FILE"
log "看护进程启动 pid=$$ user=$(id -un 2>/dev/null || echo '?') helper=$(helper_ready && echo ready || echo missing)"

trap 'log "看护进程退出 pid=$$"; rm -f "$WATCH_PID_FILE"; exit 0' TERM INT

# 触发文件：server.js 是降权后的包用户，自己不能 mount，只能在开关变化时
# 写一个 trigger 让本进程立刻协调一次。没有 trigger 时按 15 秒兜底巡检。
TRIGGER="$VAR/mount-trigger"

while :; do
    bash "$SELF_DIR/mountctl.sh" >/dev/null 2>>"$WATCH_LOG"
    rm -f "$TRIGGER" 2>/dev/null
    i=0
    while [ "$i" -lt 15 ]; do
        if [ -f "$TRIGGER" ]; then
            break
        fi
        sleep 1
        i=$((i + 1))
    done
done
