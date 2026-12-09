#!/bin/bash
# 公共变量与工具函数，供 cmd/* 与 app/bin/* 引用

APPNAME="wallpaper"
GATEWAY_PREFIX="/app/wallpaper"

APPDEST="${TRIM_APPDEST:-/var/apps/$APPNAME/target}"
VAR="${TRIM_PKGVAR:-/var/apps/$APPNAME/var}"
ETC="${TRIM_PKGETC:-/var/apps/$APPNAME/etc}"

SERVER_PID_FILE="$VAR/server.pid"
WATCH_PID_FILE="$VAR/watch.pid"
SERVER_LOG="$VAR/server.log"
WATCH_LOG="$VAR/watch.log"
INSTALL_LOG="$VAR/install.log"
CONFIG_FILE="$VAR/config.json"
STATE_FILE="$VAR/state.json"
WANT_MOUNT_FILE="$VAR/want-mount"
MOUNT_STATUS_FILE="$VAR/mount-status.json"

REAL_WWW="/usr/trim/www"
REAL_INDEX="$REAL_WWW/index.html"
SNAP_DIR="$VAR/www-real"
GEN_INDEX="$VAR/index-injected.html"
SNAP_ID_FILE="$VAR/www-real.id"
HASH_FILE="$VAR/real-index.sha256"

# 特权操作（bind mount / umount）的落地方式：
#   按飞牛《应用权限》的规定，run-as=root 只用于生命周期脚本做特权准备，
#   长期对外提供访问的服务进程必须降权到应用专用用户。
#   因此：
#     - cmd/*、mount-watch.sh 以 root 运行，直接调应用目录内的 wp-priv 完成挂载
#     - server.js 由 servicectl.sh 用 runuser 降权到应用专用用户后启动
#   不再需要安装 sudoers、也不需要用户手工授权。
HELPER_DIR="/usr/local/lib/wallpaper"
HELPER="$HELPER_DIR/wp-priv"
LOCAL_PRIV="$APPDEST/bin/wp-priv"

# 新安装的默认壁纸目录：应用自己的空目录（不预设任何用户的具体路径）
MEDIA_DIR_DEFAULT="$VAR/media"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >>"$INSTALL_LOG"; }

# 定位 node 运行时：优先使用依赖应用 nodejs_v22 自带的二进制
resolve_node() {
    local c cands
    cands="/usr/local/bin/node"
    [ -n "${TRIM_APPDEST_VOL:-}" ] && cands="$cands ${TRIM_APPDEST_VOL}/@appcenter/nodejs_v22/bin/node"
    cands="$cands /vol1/@appcenter/nodejs_v22/bin/node /vol2/@appcenter/nodejs_v22/bin/node /vol3/@appcenter/nodejs_v22/bin/node"
    cands="$cands /vol1/@appcenter/nodejs_v24/bin/node /vol2/@appcenter/nodejs_v24/bin/node"
    for c in $cands; do
        [ -x "$c" ] && { echo "$c"; return 0; }
    done
    c=$(command -v node 2>/dev/null)
    [ -n "$c" ] && { echo "$c"; return 0; }
    return 1
}

resolve_ffmpeg() {
    local c
    # 抽查顺序按"最可能先命中"排：系统自带 /usr/bin → 飞牛 mediasrv 内置 →
    # 第三方 ffmpeg fpk 装的 /usr/local/bin → 其余 PATH。
    for c in /usr/bin/ffmpeg /usr/trim/lib/mediasrv/ffmpeg /usr/local/bin/ffmpeg /usr/trim/bin/ffmpeg; do
        [ -x "$c" ] && { echo "$c"; return 0; }
    done
    c=$(command -v ffmpeg 2>/dev/null)
    [ -n "$c" ] && { echo "$c"; return 0; }
    return 1
}

read_pid() { [ -r "$1" ] && head -n 1 "$1" | tr -d '[:space:]'; }

pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

is_running() {
    local p
    p=$(read_pid "$1")
    if pid_alive "$p"; then
        return 0
    fi
    [ -f "$1" ] && rm -f "$1"
    return 1
}

# 特权是否就绪：当前是 root（正常形态），或历史安装留下的 root 助手可用
helper_ready() {
    if [ "$(id -u)" = "0" ] && [ -f "$LOCAL_PRIV" ]; then
        return 0
    fi
    [ -x "$HELPER" ] || return 1
    [ "$(stat -c '%u' "$HELPER" 2>/dev/null)" = "0" ] || return 1
    return 0
}

# 应用专用用户（服务进程降权目标）。
# run-as=root 时 TRIM_USERNAME 仍指向包用户；取不到就退回应用目录属主，再退回 appname。
app_user() {
    local u="${TRIM_USERNAME:-}"
    if [ -z "$u" ] || [ "$u" = "root" ]; then
        u=$(stat -c '%U' "$APPDEST" 2>/dev/null)
    fi
    if [ -z "$u" ] || [ "$u" = "root" ] || [ "$u" = "UNKNOWN" ]; then
        u="$APPNAME"
    fi
    id -u "$u" >/dev/null 2>&1 || { echo ""; return 1; }
    echo "$u"
}

# 特权操作统一入口。全应用只有 mount/umount 会走到这里。
#   - root（生命周期脚本 / 看护进程）：直接执行应用目录内的 wp-priv，不经 sudo
#   - 非 root（历史 package 安装且装过助手）：走 sudo -n 兜底
#   - 其余返回 127
priv() {
    if [ "$(id -u)" = "0" ]; then
        if [ -f "$LOCAL_PRIV" ]; then
            bash "$LOCAL_PRIV" "$@" >/dev/null 2>&1
            return $?
        fi
        if [ -x "$HELPER" ]; then
            "$HELPER" "$@" >/dev/null 2>&1
            return $?
        fi
        return 127
    fi
    if [ -x "$HELPER" ] && [ "$(stat -c '%u' "$HELPER" 2>/dev/null)" = "0" ]; then
        sudo -n "$HELPER" "$@" >/dev/null 2>&1
        return $?
    fi
    return 127
}

# 旧方案（systemd 单元）的清理已收进 wp-priv install，非 root 下不再尝试
cleanup_legacy() {
    if [ "$(id -u)" = "0" ]; then
        priv off
    fi
    return 0
}
