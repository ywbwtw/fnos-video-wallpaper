#!/bin/bash
# 单次协调：生成注入版 index.html，并让 bind mount 与期望状态一致
#
# 运行身份：应用专用用户（run-as=package）。本脚本本身不需要任何 root 权限，
# 只有真正需要 mount(2) 的两步（快照挂载、注入挂载）通过 sudo 调 wp-priv 助手完成。
# 稳态下（已经挂载且内容没变）不会产生任何 sudo 调用。
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=common.sh
. "$SELF_DIR/common.sh"

# 注入方式：把 inject.js 内联进 index.html。
# 不能用 <script src="/app/wallpaper/inject.js">，因为网关对 /app/* 校验令牌，
# 浏览器新开时令牌还没产生，脚本会拿到 "invalid token" 而整段不执行。
INLINE_MARK="fnos-wallpaper-inline"
INJECT_JS="$APPDEST/inject.js"
# 注入版本戳：inject.js / inject-html.js / 当前片段(state.json) / 封面目录 任一变化，
# 都要重新生成 index.html —— 因为封面是内联进 HTML 当第一帧用的，换片就得跟着换。
INJECT_VER="$(stat -c '%Y' "$INJECT_JS" 2>/dev/null || echo 0)-$(stat -c '%Y' "$SELF_DIR/inject-html.js" 2>/dev/null || echo 0)-$(stat -c '%Y' "$STATE_FILE" 2>/dev/null || echo 0)-$(stat -c '%Y' "$VAR/posters" 2>/dev/null || echo 0)"
NOW=$(date +%s)
# ready / need-setup / error
PRIV_STATE="ready"

write_status() {
    local mounted="$1" want="$2" hash="$3" mode="$4" msg="$5" priv="${6:-$PRIV_STATE}"
    cat >"$MOUNT_STATUS_FILE" 2>/dev/null <<EOF
{"mounted":$mounted,"want":"$want","realHash":"$hash","mode":"$mode","message":"$msg","privilege":"$priv","updateTime":$NOW,"realIndex":"$REAL_INDEX","generated":"$GEN_INDEX","snapshot":"$SNAP_DIR"}
EOF
    chmod 644 "$MOUNT_STATUS_FILE" 2>/dev/null
}

is_mounted() { mountpoint -q "$REAL_INDEX" 2>/dev/null; }
is_snap() { mountpoint -q "$SNAP_DIR" 2>/dev/null; }

# 期望状态：want-mount 文件，缺省为关闭
WANT="0"
[ -r "$WANT_MOUNT_FILE" ] && WANT=$(tr -d '[:space:]' <"$WANT_MOUNT_FILE")
[ -z "$WANT" ] && WANT="0"

if [ ! -d "$REAL_WWW" ]; then
    write_status false "$WANT" "" "error" "未找到系统目录 $REAL_WWW" "error"
    exit 0
fi

# 期望关闭：解除注入
if [ "$WANT" != "1" ]; then
    if is_mounted || is_snap; then
        priv off || PRIV_STATE="need-setup"
        log "已按开关解除注入挂载"
    fi
    # 快照的 bind mount 必须一起卸载。
    # 应用数据目录里留着一个挂载点时，应用中心在升级/卸载阶段清理该目录会因 EBUSY 失败。
    if is_mounted || is_snap; then
        write_status false "$WANT" "" "off" "需要一次性授权才能解除桌面注入" "need-setup"
    else
        write_status false "$WANT" "" "off" "注入已关闭" "ready"
    fi
    exit 0
fi

# 快照 bind：给系统目录做一个旁路视图，用来读取未被注入的真实 index.html
CUR_ID=$(stat -c '%d:%i' "$REAL_WWW" 2>/dev/null || echo "")
SNAP_ID=""
[ -r "$SNAP_ID_FILE" ] && SNAP_ID=$(cat "$SNAP_ID_FILE" 2>/dev/null)
if ! is_snap || { [ -n "$CUR_ID" ] && [ "$CUR_ID" != "$SNAP_ID" ]; }; then
    if ! priv snapshot; then
        PRIV_STATE="need-setup"
    fi
fi

SRC_INDEX="$REAL_INDEX"
if is_snap && [ -f "$SNAP_DIR/index.html" ]; then
    SRC_INDEX="$SNAP_DIR/index.html"
fi

if [ ! -f "$SRC_INDEX" ]; then
    write_status "$(is_mounted && echo true || echo false)" "$WANT" "" "error" "未找到 $SRC_INDEX"
    exit 0
fi

REAL_HASH=$(sha256sum "$SRC_INDEX" 2>/dev/null | awk '{print $1}')
GEN_HASH=""
[ -r "$HASH_FILE" ] && GEN_HASH=$(cat "$HASH_FILE" 2>/dev/null)
MODE="unchanged"

if [ "$REAL_HASH" != "$GEN_HASH" ] || [ ! -s "$GEN_INDEX" ] || ! grep -qF "$INLINE_MARK:$INJECT_VER" "$GEN_INDEX" 2>/dev/null; then
    NODE_BIN=$(resolve_node || true)
    if [ -n "$NODE_BIN" ]; then
        # 注意：inject-html.js 是原地覆写 GEN_INDEX（同一个 inode）。
        # 这一点很重要 —— 已经 bind mount 出去的还是这个 inode，
        # 换片后不用重新 mount（也就不会因此多一次特权调用）。
        if "$NODE_BIN" "$SELF_DIR/inject-html.js" "$SRC_INDEX" "$GEN_INDEX" "$GATEWAY_PREFIX" "$INJECT_JS" "$INJECT_VER" "$VAR" >>"$WATCH_LOG" 2>&1; then
            MODE="generated"
        else
            MODE="failed"
        fi
    else
        MODE="no-node"
    fi
    [ -s "$GEN_INDEX" ] && { echo "$REAL_HASH" >"$HASH_FILE"; chmod 644 "$GEN_INDEX" 2>/dev/null; }
fi

if [ -s "$GEN_INDEX" ]; then
    if ! is_mounted; then
        priv apply || PRIV_STATE="need-setup"
    fi
    if is_mounted; then
        write_status true "$WANT" "$REAL_HASH" "$MODE" "注入生效" "ready"
    elif [ "$PRIV_STATE" = "need-setup" ]; then
        write_status false "$WANT" "$REAL_HASH" "$MODE" "需要一次性授权后才能接管桌面" "need-setup"
    else
        write_status false "$WANT" "$REAL_HASH" "$MODE" "挂载失败" "$PRIV_STATE"
    fi
else
    write_status "$(is_mounted && echo true || echo false)" "$WANT" "$REAL_HASH" "$MODE" "注入文件生成失败"
fi
exit 0
