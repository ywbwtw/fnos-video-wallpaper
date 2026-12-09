#!/bin/bash
# servicectl.sh —— 服务运行控制（start / stop / restart / status）
#
# 为什么放在 app/bin 而不是 cmd/main：
#   fnOS 的 $TRIM_APPDEST 指向 /volN/@appcenter/<appname>，而 cmd/ 目录**不在**它下面
#   （实测 TRIM_APPDEST 下只有 bin/ config/ ui/ www/ 等 app/ 内容）。
#   也就是说 `$TRIM_APPDEST/cmd/main` 这个路径是错的，生命周期脚本不能依赖它。
#   app/bin/ 始终位于 $TRIM_APPDEST/bin/，所以运行控制放在这里才可靠，
#   同时也能在设备上直接热更新（cmd/ 位于系统分区，CLI 无法写入）。
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=common.sh
. "$SELF_DIR/common.sh"

LOG_FILE="$SERVER_LOG"

wait_pidfile() {
    local f="$1" n="${2:-40}" i=0
    while [ $i -lt "$n" ]; do
        is_running "$f" && return 0
        sleep 0.25
        i=$((i + 1))
    done
    is_running "$f"
}

# run-as=root 时本脚本以 root 执行，创建出来的日志/状态文件会带 root 属主，
# 而降权后的 node 进程写不进去。这里统一把「服务进程需要写的」文件交还应用用户。
ensure_var_owner() {
    [ "$(id -u)" = "0" ] || return 0
    local au
    au="$(app_user || true)"
    [ -n "$au" ] || return 0
    chown "$au":"$au" "$VAR" 2>/dev/null
    local f
    for f in "$SERVER_LOG" "$WATCH_LOG" "$INSTALL_LOG" "$WANT_MOUNT_FILE" \
             "$STATE_FILE" "$CONFIG_FILE" "$MOUNT_STATUS_FILE" "$SERVER_PID_FILE"; do
        [ -e "$f" ] && chown "$au":"$au" "$f" 2>/dev/null
    done
    # 网关 socket（web.sock）建在应用目录下，目录本身也要可写
    chown "$au":"$au" "$APPDEST" 2>/dev/null
    # 服务进程要写的子目录（封面缓存、默认媒体目录）一并交还，避免历史上 root 创建的目录卡住
    local d
    for d in "$VAR/posters" "$VAR/media"; do
        [ -d "$d" ] && chown -R "$au":"$au" "$d" 2>/dev/null
    done
    return 0
}

start_app() {
    mkdir -p "$VAR" "$VAR/posters"
    chmod +x "$APPDEST/bin/"*.sh "$APPDEST/bin/wp-priv" 2>/dev/null
    touch "$SERVER_LOG" "$WATCH_LOG" "$INSTALL_LOG" 2>/dev/null

    # 开关文件缺失时按"新装默认关闭注入"处理
    [ -f "$WANT_MOUNT_FILE" ] || echo 0 >"$WANT_MOUNT_FILE"
    mkdir -p "$VAR/media" 2>/dev/null
    [ -f "$STATE_FILE" ] || echo '{"file":"","time":0,"order":0}' >"$STATE_FILE"

    # root 下刚创建的文件属主是 root，必须先交还应用用户，否则降权后的服务写不进去
    ensure_var_owner

    # 网关 socket 建在应用目录下，必须是降权后的服务用户可写
    if [ "$(id -u)" != "0" ] && [ ! -w "$APPDEST" ]; then
        echo "应用目录不可写（$APPDEST），请卸载后重新安装本应用。" >"${TRIM_TEMP_LOGFILE:-/dev/null}"
        log "启动失败：$APPDEST 不可写，当前用户 $(id -un 2>/dev/null || echo '?')"
        return 1
    fi

    local node_bin ffmpeg_bin
    node_bin="$(resolve_node || true)"
    if [ -z "$node_bin" ]; then
        echo "未找到 Node.js 运行时，请先在应用中心安装 Node.js v22。" >"${TRIM_TEMP_LOGFILE:-/dev/null}"
        log "启动失败：未找到 node"
        return 1
    fi
    ffmpeg_bin="$(resolve_ffmpeg || true)"

    # 1) 看护进程：负责桌面注入的挂载与自愈（应用专用用户，无 root）
    if ! is_running "$WATCH_PID_FILE"; then
        setsid nohup bash "$APPDEST/bin/mount-watch.sh" >>"$WATCH_LOG" 2>&1 </dev/null &
        wait_pidfile "$WATCH_PID_FILE" 40 || true
    fi

    # 2) 服务进程：run-as=root 时本脚本是 root，必须降权到应用专用用户再起 node。
    #    这是飞牛《应用权限》对 Root 模式的硬要求：长期对外提供访问的进程不得是 root。
    if ! is_running "$SERVER_PID_FILE"; then
        local runner="" myuid au
        myuid=$(id -u)
        if [ "$myuid" = "0" ]; then
            au="$(app_user || true)"
            if [ -z "$au" ]; then
                echo "未找到应用专用用户，已拒绝以 root 身份运行 Web 服务。" >"${TRIM_TEMP_LOGFILE:-/dev/null}"
                log "启动失败：root 下无法解析应用专用用户，按最小权限原则拒绝启动"
                return 1
            fi
            if command -v runuser >/dev/null 2>&1; then
                runner="runuser -u $au --"
            elif command -v setpriv >/dev/null 2>&1; then
                local auid agid
                auid=$(id -u "$au" 2>/dev/null)
                agid=$(id -g "$au" 2>/dev/null)
                if [ -n "$auid" ] && [ -n "$agid" ]; then
                    runner="setpriv --reuid=$auid --regid=$agid --clear-groups"
                fi
            fi
            if [ -z "$runner" ]; then
                echo "系统缺少 runuser/setpriv，无法降权运行服务。" >"${TRIM_TEMP_LOGFILE:-/dev/null}"
                log "启动失败：无可用降权工具"
                return 1
            fi
            log "服务进程将以 $au 身份运行（$runner）"
        fi
        setsid nohup env \
            WALLPAPER_VAR="$VAR" \
            WALLPAPER_APPDEST="$APPDEST" \
            WALLPAPER_NODE="$node_bin" \
            WALLPAPER_FFMPEG="$ffmpeg_bin" \
            WALLPAPER_GATEWAY_PREFIX="$GATEWAY_PREFIX" \
            WALLPAPER_MEDIA_DIR_DEFAULT="$MEDIA_DIR_DEFAULT" \
            WALLPAPER_ACCESSIBLE_PATHS="${TRIM_DATA_ACCESSIBLE_PATHS:-}" \
            WALLPAPER_APPNAME="$APPNAME" \
            WALLPAPER_APPVER="${TRIM_APPVER:-}" \
            $runner "$node_bin" "$APPDEST/server.js" >>"$SERVER_LOG" 2>&1 </dev/null &
        wait_pidfile "$SERVER_PID_FILE" 48 || true
    fi

    bash "$APPDEST/bin/mountctl.sh" >/dev/null 2>>"$WATCH_LOG"

    if is_running "$SERVER_PID_FILE"; then
        log "启动完成 server=$(read_pid "$SERVER_PID_FILE") watch=$(read_pid "$WATCH_PID_FILE") node=$node_bin 特权身份=$(id -un 2>/dev/null || echo '?') 服务身份=$(app_user || echo '?') helper=$(helper_ready && echo ready || echo missing)"
        return 0
    fi
    echo "壁纸服务未能启动，请查看日志 $SERVER_LOG" >"${TRIM_TEMP_LOGFILE:-/dev/null}"
    log "启动失败，server 未运行"
    return 1
}

kill_pidfile() {
    local f="$1" p
    p=$(read_pid "$f")
    [ -n "$p" ] || { rm -f "$f"; return 0; }
    if pid_alive "$p"; then
        kill -TERM "$p" 2>/dev/null
        local i=0
        while [ $i -lt 20 ] && pid_alive "$p"; do
            sleep 0.25
            i=$((i + 1))
        done
        pid_alive "$p" && kill -KILL "$p" 2>/dev/null
    fi
    rm -f "$f"
    return 0
}

stop_app() {
    # 先停服务，再停看护，最后解除注入（含快照挂载），
    # 避免出现「桌面被注入但服务已死」或「数据目录残留挂载点」。
    kill_pidfile "$SERVER_PID_FILE"
    kill_pidfile "$WATCH_PID_FILE"
    echo 0 >"$WANT_MOUNT_FILE"
    bash "$APPDEST/bin/mountctl.sh" >/dev/null 2>>"$WATCH_LOG"
    log "已停止（注入与快照挂载已解除）"
    return 0
}

is_up() {
    is_running "$SERVER_PID_FILE" && is_running "$WATCH_PID_FILE"
}

case "${1:-}" in
start)
    start_app && exit 0
    exit 1
    ;;
stop)
    stop_app && exit 0
    exit 1
    ;;
restart)
    stop_app
    start_app && exit 0
    exit 1
    ;;
status)
    if is_up; then
        exit 0
    fi
    exit 3
    ;;
*)
    echo "usage: $0 {start|stop|restart|status}" >"${TRIM_TEMP_LOGFILE:-/dev/null}"
    exit 1
    ;;
esac
