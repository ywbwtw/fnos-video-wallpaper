'use strict';

// 从脚本自身地址推导应用基础路径（网关前缀），例如 /app/wallpaper
var BASE = '/app/wallpaper';
(function () {
    try {
        var self = document.currentScript && document.currentScript.src;
        if (self) {
            var u = new URL(self, location.href);
            BASE = u.pathname.replace(/\/app\.js.*$/, '') || BASE;
        }
    } catch (e) { /* 用默认前缀 */ }
})();

var state = { status: null, list: [], filter: '' };
// 「已开启但尚未挂载」的起始时刻：用来区分「看护进程正在处理」和「真的失败了」
var mountPendingSince = 0;

function $(id) { return document.getElementById(id); }

function api(path, options) {
    return fetch(BASE + path, Object.assign({
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }
    }, options || {})).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
            if (!r.ok) {
                var err = new Error(body && body.message ? body.message : ('HTTP ' + r.status));
                err.status = r.status;
                err.body = body;
                throw err;
            }
            return body;
        });
    });
}

function notice(msg, kind) {
    var el = $('notice');
    if (!msg) { el.classList.add('hidden'); return; }
    el.textContent = msg;
    el.style.borderColor = kind === 'error' ? 'var(--danger)' : '';
    el.style.color = kind === 'error' ? 'var(--danger)' : '';
    el.classList.remove('hidden');
}

function fmtBytes(n) {
    if (!n && n !== 0) return '—';
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? n : n.toFixed(1)) + ' ' + u[i];
}

function fmtTime(iso) {
    if (!iso) return '—';
    if (iso === 'every-request') return '每次刷新';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var diff = d.getTime() - Date.now();
    if (diff <= 0) return '即将轮换';
    var m = Math.floor(diff / 60000);
    if (m < 60) return m + ' 分钟后';
    return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分钟后';
}

function fmtUptime(s) {
    if (!s && s !== 0) return '—';
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟';
    return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分钟';
}

function posterUrl(item) {
    var q = item && item.mtime ? '?v=' + item.mtime : '';
    return BASE + (item && item.video ? '/poster/' : '/static/') + encodeURIComponent(item.name) + q;
}

// ------------------------------------------------------------------ 渲染

function renderStatus() {
    var s = state.status;
    if (!s) return;

    var c = s.config || {};
    var m = s.mount || {};
    var pv = s.privilege || {};

    $('headSub').textContent = s.media && s.media.readable
        ? (s.count + ' 个片段 · 间隔 ' + (c.rotateMinutes === 0 ? '每次刷新' : c.rotateMinutes + ' 分钟'))
        : '壁纸目录当前不可读，请在应用设置里授权目录';

    var sb = $('badgeService');
    sb.textContent = '服务运行中';
    sb.className = 'badge on';

    var mb = $('badgeMount');
    // 「已开启但还没挂上」要给看护进程一点时间（它是 root，1 秒内响应 trigger），
    // 不能一读到旧状态就报「注入异常」。超过 20 秒仍未挂上才算真异常。
    if (!m.enabled) {
        mountPendingSince = 0;
        mb.textContent = '注入已关闭';
        mb.className = 'badge off';
    } else if (m.mounted) {
        mountPendingSince = 0;
        mb.textContent = '注入生效';
        mb.className = 'badge on';
    } else {
        if (!mountPendingSince) mountPendingSince = Date.now();
        var waiting = Date.now() - mountPendingSince < 20000;
        mb.textContent = waiting ? '正在接管' : '注入异常';
        mb.className = 'badge off';
    }

    $('nowFile').textContent = s.current || '—';
    $('statCount').textContent = s.count;
    $('statEnabled').textContent = s.count - (c.exclude ? c.exclude.length : 0);
    $('statNext').textContent = fmtTime(s.nextRotate);
    $('statRotate').textContent = c.rotateMinutes === 0 ? '每次刷新' : c.rotateMinutes + ' 分钟';

    var cur = state.list.filter(function (i) { return i.name === s.current; })[0];
    var img = $('poster');
    if (cur) {
        img.src = posterUrl(cur);
        img.classList.add('show');
        $('posterEmpty').style.display = 'none';
    } else if (s.current) {
        img.src = BASE + '/poster-now?v=' + Date.now();
        img.classList.add('show');
        $('posterEmpty').style.display = 'none';
    } else {
        img.classList.remove('show');
        $('posterEmpty').style.display = '';
    }
    img.onerror = function () {
        img.classList.remove('show');
        $('posterEmpty').style.display = '';
    };

    // 设置控件
    if (document.activeElement !== $('mediaDir')) $('mediaDir').value = c.mediaDir || '';
    if (document.activeElement !== $('rotate')) $('rotate').value = c.rotateMinutes;
    if (document.activeElement !== $('tcpPort')) $('tcpPort').value = c.tcpPort || 0;
    if (document.activeElement !== $('volume')) $('volume').value = c.volume || 0;
    $('volumeVal').textContent = (c.volume || 0) === 0 ? '静音' : (c.volume + '%');
    $('enabled').checked = !!c.enabled;
    $('mountHint').textContent = !c.enabled
        ? '已关闭：桌面保持飞牛原样，打开开关后才会接管'
        : (m.mode === 'error'
            ? ('注入协调异常：' + (m.message || ''))
            : (m.mounted
                ? '桌面已注入，壁纸随刷新自动生效'
                : ((Date.now() - mountPendingSince) < 20000
                    ? '正在接管桌面，稍等一两秒…'
                    : (m.message || '注入未生效'))));

    $('desktopToggle').checked = !!c.desktopToggle;

    Array.prototype.forEach.call($('orderSeg').children, function (b) {
        b.classList.toggle('active', b.dataset.order === (c.order || 'random'));
    });
    Array.prototype.forEach.call($('fitSeg').children, function (b) {
        b.classList.toggle('active', b.dataset.fit === (c.fitMode || 'cover'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('.chip[data-rotate]'), function (b) {
        b.classList.toggle('active', Number(b.dataset.rotate) === Number(c.rotateMinutes));
    });

    // 目录授权状态
    var media = s.media || {};
    var hint = $('dirHint');
    if (!media.dir) hint.textContent = '';
    else if (!media.readable) {
        hint.textContent = '当前用户读取不了这个目录。请到「应用中心 → 视频壁纸 → 应用设置 → 授权目录」把 ' +
            media.dir + ' 加进去，然后重启应用。';
    } else if (!media.underAuthorizedPath) {
        hint.textContent = '目录可读，但不在应用的授权目录列表里，重启或系统策略收紧后可能失效，建议加入授权目录。';
    } else {
        hint.textContent = '目录可读，且已在应用授权范围内。';
    }

    var chips = $('dirChips');
    chips.innerHTML = '';
    (media.accessiblePaths || []).forEach(function (p) {
        var b = document.createElement('button');
        b.className = 'chip';
        b.textContent = p;
        b.onclick = function () { $('mediaDir').value = p; saveConfig({ mediaDir: p }); };
        chips.appendChild(b);
    });

    // 诊断
    var diag = $('diag');
    diag.innerHTML = '';
    [
        ['应用版本', s.app.version || '—'],
        ['访问方式', s.app.gateway ? '飞牛统一网关（管理员：' + (s.app.admin ? '是' : '否') + '）' : '备用端口直连'],
        ['服务进程', (pv.runUser || '应用专用用户') + '（非特权用户运行）'],
        ['桌面接管', '由应用后台自动完成，不需要手动执行任何命令'],
        ['Node', s.node],
        ['首帧封面', (function () {
            var p = s.posters || {};
            if (!p.total) return '目录里没有视频';
            if (!p.ffmpeg) return '未生成（缺 ffmpeg，不影响播放）';
            return p.pending > 0
                ? ('生成中 ' + p.ready + '/' + p.total + (p.queued ? '（排队 ' + p.queued + '）' : ''))
                : ('全部就绪 ' + p.ready + '/' + p.total);
        })()],
        ['ffmpeg', s.ffmpeg ? ('可用（' + (s.ffmpegPath || '') + '）') : '未找到——只影响首帧封面，不影响播放；可在应用中心装「FFmpeg for fnOS」，或把 ffmpeg 放到 /usr/local/bin 并 chmod +x 后重启本应用'],
        ['网关 socket', s.socket],
        ['备用端口', s.tcpPort ? s.tcpPort + '（开启）' : '未开启'],
        ['已运行', fmtUptime(s.uptime)],
        ['注入方式', (s.mount || {}).mode || '—']
    ].forEach(function (row) {
        var d = document.createElement('div');
        var dt = document.createElement('dt');
        dt.textContent = row[0];
        var dd = document.createElement('dd');
        dd.textContent = row[1];
        d.appendChild(dt);
        d.appendChild(dd);
        diag.appendChild(d);
    });

    $('foot').textContent = '视频壁纸 v' + (s.app.version || '') + ' · ' + (s.media ? s.media.dir : '');
}

function renderList() {
    var host = $('list');
    host.innerHTML = '';
    var f = state.filter.toLowerCase();
    var items = state.list.filter(function (i) {
        return !f || i.name.toLowerCase().indexOf(f) >= 0;
    });
    $('listCount').textContent = '(' + items.length + '/' + state.list.length + ')';

    if (!items.length) {
        var empty = document.createElement('p');
        empty.className = 'hint';
        empty.textContent = state.list.length ? '没有匹配的片段' : '目录里还没有视频或图片';
        host.appendChild(empty);
        return;
    }

    items.forEach(function (item) {
        var row = document.createElement('div');
        row.className = 'item' + (item.enabled ? '' : ' off');

        var thumb = document.createElement('img');
        thumb.className = 'thumb';
        thumb.loading = 'lazy';
        thumb.src = posterUrl(item);
        thumb.onerror = function () { thumb.style.visibility = 'hidden'; };
        row.appendChild(thumb);

        var meta = document.createElement('div');
        meta.className = 'meta';
        var name = document.createElement('div');
        name.className = 'name';
        name.textContent = item.name;
        var dim = document.createElement('div');
        dim.className = 'dim';
        dim.textContent = (item.video ? '视频' : '图片') + ' · ' + fmtBytes(item.size) + (item.enabled ? '' : ' · 已排除');
        meta.appendChild(name);
        meta.appendChild(dim);
        row.appendChild(meta);

        var play = document.createElement('button');
        play.className = 'btn';
        play.textContent = '设为当前';
        if (state.status && state.status.current === item.name) play.textContent = '当前';
        play.onclick = function () {
            play.disabled = true;
            // v1.0.4：旧版这里错调 /action/next（随机挑一个），所以选谁都不对；
            // 现在直接告诉服务端要哪一个。
            api('/action/set', { method: 'POST', body: JSON.stringify({ name: item.name }) })
                .then(function () {
                    notice('已切换到「' + item.name + '」');
                    return refresh();
                })
                .catch(function (e) {
                    notice('切换失败：' + (e.message || e), 'error');
                })
                .then(function () { play.disabled = false; });
        };
        row.appendChild(play);

        var sw = document.createElement('label');
        sw.className = 'switch';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = item.enabled;
        cb.onchange = function () {
            sw.style.opacity = '.5';
            api('/action/exclude', {
                method: 'POST',
                body: JSON.stringify({ name: item.name, excluded: !cb.checked })
            }).then(function () {
                item.enabled = cb.checked;
                item.excluded = !cb.checked;
                renderList();
                return loadStatus();
            }).catch(function (e) {
                notice(e.message, 'error');
                cb.checked = !cb.checked;
            }).then(function () { sw.style.opacity = ''; });
        };
        var sp = document.createElement('span');
        sw.appendChild(cb);
        sw.appendChild(sp);
        row.appendChild(sw);

        host.appendChild(row);
    });
}

// ------------------------------------------------------------------ 数据

function loadStatus() {
    return api('/status').then(function (s) {
        state.status = s;
        renderStatus();
    });
}

function loadList() {
    return api('/list').then(function (l) {
        state.list = l || [];
        renderList();
    });
}

function refresh() {
    return Promise.all([loadStatus(), loadList()]).catch(function (e) {
        if (e.status === 403) notice(e.message || '没有权限', 'error');
        else notice('读取失败：' + e.message, 'error');
    });
}

var posterPollTimer = null;

// 换目录后封面是一张张抽出来的，前端轮询进度：
// 每出几张就重画一次列表，缩略图随之补齐，而不是停在"一片空白"。
function pollPosters() {
    var tries = 0;
    if (posterPollTimer) { clearTimeout(posterPollTimer); posterPollTimer = null; }
    (function tick() {
        refresh().then(function () {
            var p = (state.status && state.status.posters) || {};
            if (p.pending > 0 && tries < 90) {
                notice('正在生成首帧封面 ' + p.ready + ' / ' + p.total + ' …');
                tries++;
                posterPollTimer = setTimeout(tick, 2000);
            } else {
                posterPollTimer = null;
                if (p.pending > 0) notice('封面还在后台生成，稍后刷新页面即可');
                else notice('');
            }
        }).catch(function () { posterPollTimer = null; });
    })();
}

function saveConfig(patch) {
    return api('/config', { method: 'POST', body: JSON.stringify(patch) })
        .then(function () {
            notice('');
            var r = refresh();
            if (patch && patch.mediaDir !== undefined) {
                r = r.then(function () { pollPosters(); });
            }
            return r;
        })
        .catch(function (e) {
            notice('保存失败：' + (e.message || e), 'error');
        });
}

var mountPollTimer = null;

// 开关切换后，真正执行 mount 的是 root 看护进程（server.js 已降权，没有 mount 能力）。
// 这里短轮询几次，让页面从「正在接管」自然过渡到「注入生效」，
// 而不是在第一次 refresh 时读到旧状态、闪一下「注入异常」。
function pollMount(maxMs) {
    var t0 = Date.now();
    if (mountPollTimer) { clearInterval(mountPollTimer); mountPollTimer = null; }
    mountPollTimer = setInterval(function () {
        refresh().then(function () {
            var m = (state.status && state.status.mount) || {};
            var done = !m.enabled || m.mounted || (Date.now() - t0 > maxMs);
            if (done) {
                clearInterval(mountPollTimer);
                mountPollTimer = null;
                if (m.enabled && m.mounted) notice('桌面已接管，壁纸随刷新生效');
            }
        }).catch(function () {
            clearInterval(mountPollTimer);
            mountPollTimer = null;
        });
    }, 800);
}
// ------------------------------------------------------------------ 交互

function init() {
    $('btnNext').onclick = function () {
        var b = $('btnNext');
        b.disabled = true;
        api('/action/next', { method: 'POST', body: '{}' })
            .then(function (r) {
                notice('已切换到「' + (r && r.current ? r.current : '新片段') + '」，桌面即时生效');
                return refresh();
            })
            .catch(function (e) { notice(e.message, 'error'); })
            .then(function () { b.disabled = false; });
    };

    $('btnRescan').onclick = function () {
        var b = $('btnRescan');
        b.disabled = true;
        api('/action/rescan', { method: 'POST', body: '{}' })
            .then(function () { notice('已重新扫描'); return refresh(); })
            .catch(function (e) { notice(e.message, 'error'); })
            .then(function () { b.disabled = false; });
    };

    $('rotate').onchange = function () {
        saveConfig({ rotateMinutes: Number($('rotate').value) });
    };
    Array.prototype.forEach.call(document.querySelectorAll('.chip[data-rotate]'), function (b) {
        b.onclick = function () { saveConfig({ rotateMinutes: Number(b.dataset.rotate) }); };
    });

    Array.prototype.forEach.call($('orderSeg').children, function (b) {
        b.onclick = function () { saveConfig({ order: b.dataset.order }); };
    });

    Array.prototype.forEach.call($('fitSeg').children, function (b) {
        b.onclick = function () { saveConfig({ fitMode: b.dataset.fit }); };
    });

    $('desktopToggle').onchange = function () {
        var on = this.checked;
        // saveConfig 内部会先 notice('') 再由这里补一条，所以放在 then 里
        saveConfig({ desktopToggle: on }).then(function () {
            notice(on
                ? '桌面快捷开关已开启：刷新桌面页（Ctrl+F5）后，右下角会出现圆形按钮'
                : '桌面快捷开关已关闭：刷新桌面页后按钮消失');
        });
    };

    $('volume').oninput = function () {
        var v = Number($('volume').value);
        $('volumeVal').textContent = v === 0 ? '静音' : (v + '%');
    };
    $('volume').onchange = function () { saveConfig({ volume: Number($('volume').value) }); };

    $('enabled').onchange = function () {
        var on = $('enabled').checked;
        $('enabled').disabled = true;
        api('/action/mount', { method: 'POST', body: JSON.stringify({ enabled: on }) })
            .then(function (r) {
                notice(on ? '正在接管桌面…' : '正在解除注入…');
                pollMount(on ? 12000 : 6000);
            })
            .catch(function (e) { notice(e.message, 'error'); $('enabled').checked = !on; })
            .then(function () { $('enabled').disabled = false; });
    };

    $('btnSaveDir').onclick = function () { saveConfig({ mediaDir: $('mediaDir').value.trim() }); };
    $('mediaDir').onkeydown = function (e) {
        if (e.key === 'Enter') saveConfig({ mediaDir: $('mediaDir').value.trim() });
    };

    $('btnSavePort').onclick = function () { saveConfig({ tcpPort: Number($('tcpPort').value) }); };

    $('search').oninput = function () {
        state.filter = $('search').value;
        renderList();
    };

    $('btnLogs').onclick = function () {
        var pre = $('logs');
        if (!pre.classList.contains('hidden')) {
            pre.classList.add('hidden');
            $('btnLogs').textContent = '查看日志';
            return;
        }
        $('btnLogs').textContent = '收起日志';
        pre.textContent = '加载中…';
        pre.classList.remove('hidden');
        api('/logs').then(function (d) {
            pre.textContent = (d.ring || []).slice(-160).join('\n') || '(暂无日志)';
            pre.scrollTop = pre.scrollHeight;
        }).catch(function (e) {
            pre.textContent = '读取失败：' + e.message;
        });
    };

    refresh();
    setInterval(loadStatus, 15000);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
