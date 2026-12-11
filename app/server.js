#!/usr/bin/env node
/**
 * 视频壁纸 —— 飞牛 fnOS 应用服务端
 *
 * 运行身份：应用专用用户（由 cmd/main 通过 runuser 降权启动）
 * 监听：$WALLPAPER_APPDEST/web.sock（飞牛统一网关）+ 可选 TCP 端口
 *
 * 鉴权模型：
 *   - 走统一网关时，飞牛会注入 X-Trim-Userid / X-Trim-Isadmin / X-Trim-Username
 *   - 仅当请求来自 Unix socket 监听器时，才信任这些头
 *   - 写操作要求管理员；直连 TCP 端口只能做只读访问
 *
 * v1.0.4 变更：
 *   1. 新增 POST /action/set，真正"设为当前"指定片段（旧版只有随机 next）
 *   2. 新增 GET /wait 长轮询，状态一变立刻推给桌面，切换延迟从 30s 降到毫秒级
 *   3. 海报改为异步队列生成（旧版 execFileSync 会阻塞事件循环最长 60s）
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

// ---------------------------------------------------------------- 环境与路径

const VAR = process.env.WALLPAPER_VAR || '/var/apps/wallpaper/var';
// 新安装的默认壁纸目录：应用自己的空目录。以前这里写死了某个用户的具体路径
// （/vol1/1000/NetDisk/壁纸），别人装完会直接看到一堆不属于自己的文件。
const MEDIA_DIR_DEFAULT = process.env.WALLPAPER_MEDIA_DIR_DEFAULT || path.join(VAR, 'media');
const APPDEST = process.env.WALLPAPER_APPDEST || '/var/apps/wallpaper/target';
const NODE_BIN = process.env.WALLPAPER_NODE || process.execPath;
const FFMPEG = process.env.WALLPAPER_FFMPEG || '';
const PREFIX = (process.env.WALLPAPER_GATEWAY_PREFIX || '/app/wallpaper').replace(/\/+$/, '');
const APPNAME = process.env.WALLPAPER_APPNAME || 'wallpaper';
const APPVER = process.env.WALLPAPER_APPVER || '';

const SOCKET_PATH = path.join(APPDEST, 'web.sock');
const CONFIG_FILE = path.join(VAR, 'config.json');
const STATE_FILE = path.join(VAR, 'state.json');
const POSTER_DIR = path.join(VAR, 'posters');
const LOG_FILE = path.join(VAR, 'app.log');
const MOUNT_STATUS_FILE = path.join(VAR, 'mount-status.json');
const WANT_MOUNT_FILE = path.join(VAR, 'want-mount');
const MOUNT_TRIGGER = path.join(VAR, 'mount-trigger');
// 「画面适配默认值」的一次性迁移标记（旧配置里落盘的是旧默认 contain）
const FIT_MIGRATE_FLAG = path.join(VAR, 'fit-default-migrated');
const PID_FILE = path.join(VAR, 'server.pid');
const WWW_DIR = path.join(APPDEST, 'www');

const ACCESSIBLE_PATHS = (process.env.WALLPAPER_ACCESSIBLE_PATHS || '')
    .split(':')
    .map(s => s.trim())
    .filter(Boolean);

// 特权形态：run-as=root 仅用于生命周期脚本与看护进程做 bind mount（特权准备），
// 本进程由 servicectl.sh 用 runuser 降权到应用专用用户运行。
// 因此不存在「需要用户手工执行一次授权命令」的环节，ready 恒为 true。
// mount-status.json 里的 privilege 字段才是挂载是否真的生效的真相来源。
const LOCAL_PRIV = path.join(APPDEST, 'bin', 'wp-priv');
// 历史版本（1.0.12/1.0.13）留下的 root 助手与 sudoers，仅用于诊断展示，不再依赖
const HELPER = '/usr/local/lib/wallpaper/wp-priv';
const SUDOERS = '/etc/sudoers.d/wallpaper';
const RUN_UID = typeof process.getuid === 'function' ? process.getuid() : -1;
const RUN_USER = (function () {
    try { return os.userInfo().username; } catch (e) { return ''; }
})();

function privState() {
    let localPriv = false;
    try { localPriv = fs.statSync(LOCAL_PRIV).isFile(); } catch (e) { /* 缺文件 */ }
    let legacyHelper = false;
    let owner = null;
    try {
        const st = fs.statSync(HELPER);
        legacyHelper = st.isFile();
        owner = st.uid;
    } catch (e) { /* 历史安装未装助手 */ }
    let sudoers = false;
    try { sudoers = fs.statSync(SUDOERS).isFile(); } catch (e) { /* 未写入 */ }
    return {
        runUid: RUN_UID,
        runUser: RUN_USER,
        runAsPackage: RUN_UID !== 0,
        mode: 'root-lifecycle',
        helper: LOCAL_PRIV,
        helperInstalled: localPriv,
        legacyHelper: legacyHelper && owner === 0,
        sudoers: sudoers,
        ready: true,
        needSetup: false,
        setupCmd: ''
    };
}

// ---------------------------------------------------------------- 配置

const CONFIG_DEFAULTS = {
    mediaDir: MEDIA_DIR_DEFAULT,
    rotateMinutes: 20,
    order: 'random',
    // 新装默认不接管桌面：注入关闭，由用户在设置里手动打开
    enabled: false,
    volume: 0,
    muted: true,
    exclude: [],
    tcpPort: 0,
    posterOnDemand: true,
    // 画面适配：cover = 裁剪填满（默认），contain = 完整显示（比例不一致时留黑边）
    fitMode: 'cover',
    // 是否在飞牛桌面右下角生成一个快捷开关（点击暂停/恢复壁纸显示）
    desktopToggle: false,
    // 桌面快捷开关的当前状态：true = 已暂停（注入层仍在，只是不显示媒体）
    paused: false
};

const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS);

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

function writeJson(file, data) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
}

function sanitizeConfig(input) {
    const out = {};
    for (const k of CONFIG_KEYS) {
        if (input == null || input[k] === undefined) continue;
        const v = input[k];
        switch (k) {
            case 'mediaDir':
                if (typeof v === 'string' && v.trim()) out.mediaDir = v.trim();
                break;
            case 'rotateMinutes':
                out.rotateMinutes = Math.max(0, Math.min(10080, Math.floor(Number(v) || 0)));
                break;
            case 'order':
                out.order = v === 'sequence' ? 'sequence' : 'random';
                break;
            case 'enabled':
                out.enabled = !!v;
                break;
            case 'volume':
                out.volume = Math.max(0, Math.min(100, Math.floor(Number(v) || 0)));
                break;
            case 'muted':
                out.muted = !!v;
                break;
            case 'exclude':
                out.exclude = Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 5000) : [];
                break;
            case 'tcpPort':
                out.tcpPort = Math.max(0, Math.min(65535, Math.floor(Number(v) || 0)));
                break;
            case 'posterOnDemand':
                out.posterOnDemand = !!v;
                break;
            case 'fitMode':
                out.fitMode = v === 'cover' ? 'cover' : 'contain';
                break;
            case 'desktopToggle':
                out.desktopToggle = !!v;
                break;
            case 'paused':
                out.paused = !!v;
                break;
            default:
                break;
        }
    }
    return out;
}

function loadConfig() {
    const raw = readJson(CONFIG_FILE, {});
    const cfg = Object.assign({}, CONFIG_DEFAULTS, sanitizeConfig(raw));
    // 默认「画面适配」由完整显示改为裁剪填满，但老配置里已经落盘的是旧默认值
    // contain，只改默认值不会影响已有设备。用一次性标记文件迁移，
    // 之后用户手动切回「完整显示」不会在重启时被再改回去。
    if (!fs.existsSync(FIT_MIGRATE_FLAG)) {
        cfg.fitMode = 'cover';
        try {
            writeJson(CONFIG_FILE, cfg);
            fs.writeFileSync(FIT_MIGRATE_FLAG, String(Date.now()));
        } catch (e) { /* 数据目录可能还没建好，下次启动再迁移 */ }
    }
    return cfg;
}

function saveConfig(cfg) {
    writeJson(CONFIG_FILE, cfg);
    cfgCache = cfg;
}

let cfgCache = loadConfig();

// --seed：安装 / 升级时补默认值，绝不覆盖用户已改过的项
function seedConfig() {
    const exists = fs.existsSync(CONFIG_FILE);
    const raw = exists ? readJson(CONFIG_FILE, {}) : {};
    const merged = Object.assign({}, CONFIG_DEFAULTS, sanitizeConfig(raw));

    if (!exists) {
        const seedDir = (process.env.WALLPAPER_SEED_MEDIA_DIR || '').trim();
        if (seedDir) merged.mediaDir = seedDir;
        const seedPort = Number(process.env.WALLPAPER_SEED_TCP_PORT || 0);
        merged.tcpPort = seedPort === 3456 ? 3456 : 0;
    }

    fs.mkdirSync(VAR, { recursive: true });
    fs.mkdirSync(POSTER_DIR, { recursive: true });
    // 默认目录是应用私有的空目录，确保它存在（用户改过的目录不在这里创建）
    try { fs.mkdirSync(path.join(VAR, 'media'), { recursive: true }); } catch (e) { /* ignore */ }
    writeJson(CONFIG_FILE, merged);
    log(`seed: config ${exists ? 'merged' : 'created'} mediaDir=${merged.mediaDir} tcpPort=${merged.tcpPort}`);
    return merged;
}

// ---------------------------------------------------------------- 日志

const ring = [];
function log(msg) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    ring.push(line);
    if (ring.length > 400) ring.shift();
    process.stdout.write(line + '\n');
    try {
        fs.appendFileSync(LOG_FILE, line + '\n');
    } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------- 状态

function loadState() {
    const s = readJson(STATE_FILE, {});
    return {
        file: typeof s.file === 'string' ? s.file : '',
        time: Number(s.time) || 0,
        order: Number(s.order) || 0
    };
}

function saveState(st) {
    try {
        writeJson(STATE_FILE, st);
        // 注入版 index.html 里内联的首帧封面来自 state.json。看护进程平时 15 秒才兜底
        // 巡检一次，换片后的这段时间里 HTML 还是上一张的封面 —— 此时按 F5 会闪一下旧画面。
        // 这里立刻踢一脚 trigger，让 HTML 与 state.json 同一秒内对齐（前端另有兜底校验）。
        try { fs.writeFileSync(MOUNT_TRIGGER, String(Date.now())); } catch (e2) { /* 忽略 */ }
    } catch (e) {
        log('state 写入失败: ' + e.message);
    }
}

// ---------------------------------------------------------------- 媒体扫描

const MEDIA_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v']);

function mediaDir() {
    return cfgCache.mediaDir || MEDIA_DIR_DEFAULT;
}

// dir 是否等于 base 或位于 base 之下（兼容 / 与 \ 两种分隔符）
function underDir(dir, base) {
    const b = String(base || '').replace(/[\\/]+$/, '');
    if (!b) return false;
    return dir === b || dir.startsWith(b + '/') || dir.startsWith(b + '\\');
}

function mediaDirState() {
    const dir = mediaDir();
    let readable = false;
    let reason = '';
    try {
        fs.accessSync(dir, fs.constants.R_OK);
        readable = true;
    } catch (e) {
        reason = 'not-readable';
    }
    // 应用自己的数据目录不需要额外授权，别让默认目录触发"未授权"警告
    const inVar = underDir(dir, VAR);
    const under = inVar || ACCESSIBLE_PATHS.some(p => underDir(dir, p));
    return { dir, readable, underAuthorizedPath: under, accessiblePaths: ACCESSIBLE_PATHS, reason };
}

function scanMedia() {
    const dir = mediaDir();
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        return [];
    }
    const exclude = new Set(cfgCache.exclude || []);
    return entries
        .filter(d => !d.name.startsWith('.'))
        .filter(d => {
            try {
                return d.isFile() || d.isSymbolicLink();
            } catch (e) {
                return false;
            }
        })
        .map(d => d.name)
        .filter(n => MEDIA_EXT.has(path.extname(n).toLowerCase()))
        .filter(n => !exclude.has(n))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function listMedia() {
    const dir = mediaDir();
    const exclude = new Set(cfgCache.exclude || []);
    const out = [];
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        return out;
    }
    for (const d of entries) {
        if (d.name.startsWith('.')) continue;
        const full = path.join(dir, d.name);
        let st;
        try {
            st = fs.statSync(full);
        } catch (e) {
            continue;
        }
        if (!st.isFile()) continue;
        const ext = path.extname(d.name).toLowerCase();
        if (!MEDIA_EXT.has(ext)) continue;
        out.push({
            name: d.name,
            size: st.size,
            mtime: Math.floor(st.mtimeMs),
            video: VIDEO_EXT.has(ext),
            enabled: !exclude.has(d.name),
            excluded: exclude.has(d.name),
            hasPoster: fs.existsSync(path.join(POSTER_DIR, d.name + '.webp'))
        });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
}

// ---------------------------------------------------------------- 海报（异步队列）
//
// v1.0.3 用 execFileSync 抽帧，最长阻塞事件循环 60 秒 —— 这会把 /pick、/status
// 以及新加的长轮询全部卡住，正是"点了切换要等好几秒"的隐藏原因之一。
// 这里改成异步队列：并发 2，按需排队，绝不阻塞。

// 封面分辨率决定"第一帧"的清晰度：960 宽铺到 2K 屏上会明显发虚，
// 而第一帧正是浏览器冷启动时唯一能看到的东西，所以这里按 2560 宽出图。
// 质量取 65：清晰度靠分辨率，不靠码率，这个组合体积可控（约 200KB/张）。
const POSTER_MAX_W = 2560;
const POSTER_QUALITY = 65;
const POSTER_VER = '2';            // 改分辨率/质量就 +1，启动时把旧封面全部重生成

const POSTER_CONCURRENCY = 2;
const posterJobs = new Map();     // name -> Promise<path|null>
const posterQueue = [];
let posterActive = 0;
let lastPosterSync = 0;          // /status 触发的补抽帧节流时间戳

function posterPathFor(name) {
    return path.join(POSTER_DIR, name + '.webp');
}

function drainPosters() {
    while (posterActive < POSTER_CONCURRENCY && posterQueue.length) {
        const job = posterQueue.shift();
        posterActive++;
        // ffmpeg 靠扩展名推断封装格式，临时文件必须保留 .webp 后缀
        const tmp = path.join(POSTER_DIR, job.name + '.tmp.webp');
        execFile(FFMPEG, ['-y', '-i', job.src, '-frames:v', '1',
            '-vf', 'scale=' + POSTER_MAX_W + ':-2:flags=lanczos',
            '-quality', String(POSTER_QUALITY), tmp],
            { timeout: 60000 }, (err) => {
                posterActive--;
                let result = null;
                if (err) {
                    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
                    log('海报生成失败 ' + job.name + ': ' + err.message);
                } else {
                    try {
                        fs.renameSync(tmp, job.out);
                        result = job.out;
                        log('海报已生成 ' + job.name);
                    } catch (e) {
                        result = null;
                        log('海报落盘失败 ' + job.name + ': ' + e.message);
                    }
                }
                posterJobs.delete(job.name);
                try { job.resolve(result); } catch (e) { /* ignore */ }
                drainPosters();
            });
    }
}

function ensurePoster(name) {
    const out = posterPathFor(name);
    if (fs.existsSync(out)) return Promise.resolve(out);
    if (!VIDEO_EXT.has(path.extname(name).toLowerCase())) return Promise.resolve(null);
    if (!FFMPEG || !fs.existsSync(FFMPEG)) return Promise.resolve(null);
    if (posterJobs.has(name)) return posterJobs.get(name);
    try {
        fs.mkdirSync(POSTER_DIR, { recursive: true });
    } catch (e) { /* ignore */ }

    let resolveFn;
    const p = new Promise((resolve) => { resolveFn = resolve; });
    posterJobs.set(name, p);
    posterQueue.push({ name, src: path.join(mediaDir(), name), out, resolve: resolveFn });
    drainPosters();
    return p;
}

function syncPosters() {
    try {
        fs.mkdirSync(POSTER_DIR, { recursive: true });
    } catch (e) { /* ignore */ }

    // 封面规格升级：旧图是按 960 宽出的，留着就会一直用那张糊的当第一帧。
    // 用一个 .version 标记判断，只在规格变化时清一次，不会每次启动都重生成。
    const verFile = path.join(POSTER_DIR, '.version');
    let verNow = '';
    try { verNow = fs.readFileSync(verFile, 'utf8').trim(); } catch (e) { /* 首次运行 */ }
    if (verNow !== POSTER_VER) {
        let removed = 0;
        try {
            for (const pf of fs.readdirSync(POSTER_DIR)) {
                if (!pf.endsWith('.webp')) continue;
                try { fs.unlinkSync(path.join(POSTER_DIR, pf)); removed++; } catch (e) { /* ignore */ }
            }
        } catch (e) { /* ignore */ }
        try { fs.writeFileSync(verFile, POSTER_VER); } catch (e) { /* ignore */ }
        log(`封面规格升级 ${verNow || '0'} -> ${POSTER_VER}，清理旧封面 ${removed} 个`);
    }

    const names = scanMedia().filter(f => VIDEO_EXT.has(path.extname(f).toLowerCase()));
    let queued = 0;
    for (const name of names) {
        if (!fs.existsSync(posterPathFor(name))) {
            ensurePoster(name);
            queued++;
        }
    }
    try {
        for (const pf of fs.readdirSync(POSTER_DIR)) {
            if (!pf.endsWith('.webp')) continue;
            if (pf.endsWith('.tmp.webp')) {          // 上次中断留下的临时文件
                try { fs.unlinkSync(path.join(POSTER_DIR, pf)); } catch (e) { /* ignore */ }
                continue;
            }
            const src = pf.slice(0, -5);
            if (!fs.existsSync(path.join(mediaDir(), src))) {
                fs.unlinkSync(path.join(POSTER_DIR, pf));
            }
        }
    } catch (e) { /* ignore */ }
    if (queued) log(`海报同步：排入 ${queued} 个待生成`);
}

// 封面进度：前端靠它显示"正在生成封面 3/35"，生成完自动刷新缩略图
function posterStats() {
    let total = 0;
    let ready = 0;
    try {
        const names = scanMedia().filter(f => VIDEO_EXT.has(path.extname(f).toLowerCase()));
        total = names.length;
        for (const n of names) {
            if (fs.existsSync(posterPathFor(n))) ready++;
        }
    } catch (e) { /* ignore */ }
    return {
        total,
        ready,
        pending: Math.max(0, total - ready),
        active: posterActive,
        queued: posterQueue.length,
        ffmpeg: !!FFMPEG && fs.existsSync(FFMPEG)
    };
}

// ---------------------------------------------------------------- 长轮询订阅

const waiters = new Set();

function notifyWaiters() {
    if (!waiters.size) return;
    for (const w of Array.from(waiters)) {
        try { w.finish(false); } catch (e) { /* ignore */ }
    }
}

// ---------------------------------------------------------------- 选片与轮换

function pickWallpaper(force) {
    const files = scanMedia();
    if (files.length === 0) return null;

    const st = loadState();
    const now = Date.now();
    const rotate = cfgCache.rotateMinutes;
    let needNew;

    if (force === true) {
        needNew = true;
    } else if (rotate === 0) {
        needNew = true;                       // 0 = 每次请求都换
    } else if (!st.file || !files.includes(st.file)) {
        needNew = true;                       // 当前片段已被移走或排除
    } else {
        needNew = (now - st.time) / 60000 >= rotate;
    }

    if (!needNew) return st;

    let next;
    if (cfgCache.order === 'sequence') {
        const idx = files.indexOf(st.file);
        next = files[(idx + 1) % files.length];
        st.order = (idx + 1) % files.length;
    } else {
        if (files.length > 1 && st.file) {
            const others = files.filter(f => f !== st.file);
            next = others[Math.floor(Math.random() * others.length)];
        } else {
            next = files[Math.floor(Math.random() * files.length)];
        }
    }

    st.file = next;
    st.time = now;
    saveState(st);
    log('轮换到 ' + next);
    notifyWaiters();                          // 其它标签页也立即跟上
    return st;
}

// 把某个片段直接设为当前（不随机、不轮换）
function setCurrent(name, st) {
    const dir = mediaDir();
    const full = path.join(dir, name);
    let ok = false;
    try {
        ok = fs.statSync(full).isFile();
    } catch (e) {
        ok = false;
    }
    if (!ok) return null;

    // 被排除的片段也能设为当前：自动解除排除，否则下次轮换会把它换掉
    if ((cfgCache.exclude || []).includes(name)) {
        saveConfig(Object.assign({}, cfgCache, {
            exclude: cfgCache.exclude.filter(x => x !== name)
        }));
        log('设定为当前，同时解除排除: ' + name);
    }

    const cur = st || loadState();
    cur.file = name;
    cur.time = Date.now();
    saveState(cur);
    log('手动设为当前: ' + name);
    notifyWaiters();
    return cur;
}

// ---------------------------------------------------------------- HTTP 工具

function json(res, code, data) {
    const body = JSON.stringify(data);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
}

function text(res, code, body, type) {
    res.writeHead(code, {
        'Content-Type': type || 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function serveFile(req, res, filePath, mime, opts) {
    const options = opts || {};
    let st;
    try {
        st = fs.statSync(filePath);
    } catch (e) {
        text(res, 404, 'Not found');
        return;
    }
    if (!st.isFile()) {
        text(res, 404, 'Not found');
        return;
    }
    const total = st.size;
    const headers = {
        'Content-Type': mime || 'application/octet-stream',
        'Cache-Control': options.cache || 'no-cache',
        'Accept-Ranges': 'bytes',
        'Last-Modified': st.mtime.toUTCString()
    };
    const range = req.headers['range'];
    let code = 200;
    let start = 0;
    let end = total - 1;

    if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (m) {
            if (m[1] === '' && m[2] !== '') {
                start = Math.max(0, total - Number(m[2]));
                end = total - 1;
            } else {
                start = Number(m[1] || 0);
                end = m[2] === '' ? total - 1 : Number(m[2]);
            }
            if (isNaN(start) || isNaN(end) || start > end || start >= total) {
                res.writeHead(416, { 'Content-Range': 'bytes */' + total });
                res.end();
                return;
            }
            end = Math.min(end, total - 1);
            code = 206;
            headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
        }
    }

    headers['Content-Length'] = end - start + 1;
    if (req.method === 'HEAD') {
        res.writeHead(code, headers);
        res.end();
        return;
    }
    res.writeHead(code, headers);
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.end());
    stream.pipe(res);
}

const MIME = {
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.m4v': 'video/mp4',
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml'
};

function readBody(req, limit) {
    return new Promise((resolve) => {
        let data = '';
        let tooBig = false;
        req.on('data', (c) => {
            data += c;
            if (data.length > (limit || 65536)) {
                tooBig = true;
                req.destroy();
            }
        });
        req.on('end', () => resolve(tooBig ? null : data));
        req.on('error', () => resolve(null));
    });
}

function mountStatus() {
    const s = readJson(MOUNT_STATUS_FILE, null);
    const want = fs.existsSync(WANT_MOUNT_FILE)
        ? fs.readFileSync(WANT_MOUNT_FILE, 'utf8').trim() === '1'
        : false;
    return {
        enabled: want,
        mounted: !!(s && s.mounted),
        mode: s ? s.mode : 'unknown',
        message: s ? s.message : '尚未协调',
        updateTime: s ? s.updateTime : 0
    };
}

function setWantMount(on) {
    try {
        fs.writeFileSync(WANT_MOUNT_FILE, on ? '1' : '0');
        // 本进程已降权为应用专用用户，没有 mount 能力；挂载只能由 root 看护进程完成。
        // 写一个 trigger，让看护进程立刻协调一次，而不是等最多 15 秒的兜底巡检 ——
        // 否则用户刚点开开关时页面会先显示「注入异常」。
        try { fs.writeFileSync(MOUNT_TRIGGER, String(Date.now())); } catch (e) { /* 忽略 */ }
        return true;
    } catch (e) {
        return false;
    }
}

// ---------------------------------------------------------------- 壁纸载荷

function pickPayload(st) {
    if (!st || !st.file) return { file: '', url: '', error: 'no-media' };
    const ext = path.extname(st.file).toLowerCase();
    const isVideo = VIDEO_EXT.has(ext);
    let posterUrl = '';

    if (isVideo) {
        if (fs.existsSync(posterPathFor(st.file))) {
            posterUrl = PREFIX + '/poster/' + encodeURIComponent(st.file);
        } else if (cfgCache.posterOnDemand) {
            ensurePoster(st.file);               // 后台排队，不阻塞响应
            posterUrl = PREFIX + '/poster/' + encodeURIComponent(st.file);
        }
    } else {
        posterUrl = PREFIX + '/static/' + encodeURIComponent(st.file);
    }

    return {
        file: st.file,
        url: PREFIX + '/static/' + encodeURIComponent(st.file),
        posterUrl,
        video: isVideo,
        time: st.time,
        rotateMinutes: cfgCache.rotateMinutes,
        volume: cfgCache.muted ? 0 : cfgCache.volume,
        fitMode: cfgCache.fitMode,
        desktopToggle: !!cfgCache.desktopToggle,
        paused: !!cfgCache.paused
    };
}

// ---------------------------------------------------------------- 请求处理

function route(req, res, viaGateway) {
    const host = req.headers.host || 'localhost';
    let url;
    try {
        url = new URL(req.url, 'http://' + host);
    } catch (e) {
        return text(res, 400, 'Bad request');
    }

    let p = url.pathname;
    if (PREFIX && (p === PREFIX || p.startsWith(PREFIX + '/'))) {
        p = p.slice(PREFIX.length) || '/';
    }
    if (p.length > 1 && p.endsWith('/') && p !== '/') p = p.replace(/\/+$/, '');
    if (p === '') p = '/';

    const uid = viaGateway ? req.headers['x-trim-userid'] : undefined;
    const isAdmin = viaGateway && String(req.headers['x-trim-isadmin']) === 'true';
    const canWrite = isAdmin;

    const isGet = req.method === 'GET' || req.method === 'HEAD';

    // ---- 只读：桌面注入脚本
    if (p === '/inject.js' && isGet) {
        return serveFile(req, res, path.join(APPDEST, 'inject.js'),
            MIME['.js'], { cache: 'no-cache, no-store, must-revalidate' });
    }
    if (p === '/health') return text(res, 200, 'ok');

    // ---- 只读：当前壁纸
    if (p === '/pick' && isGet) {
        const st = pickWallpaper(false);
        if (!st || !st.file) return json(res, 200, { file: '', url: '', error: 'no-media' });
        return json(res, 200, pickPayload(st));
    }

    // ---- 只读：长轮询。桌面端挂在这里，状态一变立刻返回，平时最多等 20 秒
    if (p === '/wait' && isGet) {
        const sinceRaw = Number(url.searchParams.get('since') || 0);
        const since = isNaN(sinceRaw) ? 0 : sinceRaw;
        const tRaw = Number(url.searchParams.get('timeout') || 20);
        const timeoutMs = Math.max(3, Math.min(30, isNaN(tRaw) ? 20 : tRaw)) * 1000;

        let done = false;
        let timer = null;

        const w = {
            finish: function (doRotate) {
                if (done) return;
                done = true;
                waiters.delete(w);
                if (timer) clearTimeout(timer);
                if (doRotate && cfgCache.rotateMinutes > 0) {
                    pickWallpaper(false);         // 到点了就轮换，notifyWaiters 会叫醒其它标签页
                }
                try {
                    json(res, 200, pickPayload(loadState()));
                } catch (e) { /* 客户端可能已断开 */ }
            }
        };

        // 第一次连接（since=0）或状态已变化：立刻回，顺带处理 rotateMinutes=0 的"每次打开都换"
        const cur = loadState();
        if (!since || cur.time !== since) {
            if (!since) pickWallpaper(false);
            done = true;
            return json(res, 200, pickPayload(loadState()));
        }

        timer = setTimeout(function () { w.finish(true); }, timeoutMs);
        waiters.add(w);
        res.on('close', function () {
            if (done) return;
            done = true;
            waiters.delete(w);
            if (timer) clearTimeout(timer);
        });
        return;
    }

    // ---- 只读：列表与状态
    if (p === '/list' && isGet) return json(res, 200, listMedia());

    if (p === '/status' && isGet) {
        const items = listMedia();
        const st = loadState();
        const ds = mediaDirState();
        // 打开设置页时顺手补一次抽帧（30 秒节流）。
        // 新拷进来的视频不用等到 5 分钟定时器，刷新一下页面就开始生成。
        if (Date.now() - lastPosterSync > 30000) {
            lastPosterSync = Date.now();
            syncPosters();
        }
        const ps = posterStats();
        return json(res, 200, {
            app: { name: APPNAME, version: APPVER, prefix: PREFIX, gateway: viaGateway, uid: uid || null, admin: isAdmin },
            config: cfgCache,
            current: st.file,
            currentTime: st.time,
            count: items.length,
            videoCount: items.filter(i => i.video).length,
            nextRotate: cfgCache.rotateMinutes > 0
                ? new Date(st.time + cfgCache.rotateMinutes * 60000).toISOString()
                : 'every-request',
            media: ds,
            mount: mountStatus(),
            privilege: privState(),
            posters: ps,
            ffmpeg: ps.ffmpeg,
            ffmpegPath: FFMPEG || '',
            node: NODE_BIN,
            socket: SOCKET_PATH,
            tcpPort: cfgCache.tcpPort,
            uptime: Math.floor(process.uptime())
        });
    }

    // ---- 只读：媒体与海报
    if (p.startsWith('/static/') && isGet) {
        const name = decodeURIComponent(p.slice('/static/'.length));
        return serveMedia(req, res, name, false);
    }
    if (p.startsWith('/poster/') && isGet) {
        const name = decodeURIComponent(p.slice('/poster/'.length));
        return serveMedia(req, res, name, true);
    }
    if (p === '/poster-now' && isGet) {
        const st = loadState();
        if (st.file) return serveMedia(req, res, st.file, true);
        return text(res, 404, 'no current');
    }

    // ---- 只读：静态前端
    if (isGet && (p === '/' || p === '/index.html')) {
        return serveFile(req, res, path.join(WWW_DIR, 'index.html'), MIME['.html']);
    }
    if (isGet) {
        const rel = p.replace(/^\/+/, '');
        if (rel && !rel.includes('..') && !rel.startsWith('bin/')) {
            const full = path.join(WWW_DIR, rel);
            const ext = path.extname(full).toLowerCase();
            if (fs.existsSync(full) && fs.statSync(full).isFile()) {
                return serveFile(req, res, full, MIME[ext] || 'application/octet-stream',
                    { cache: ext === '.html' ? 'no-cache' : 'max-age=300' });
            }
        }
    }

    // ---- 鉴权：以下接口需要管理员
    if (!canWrite) {
        return json(res, 403, {
            error: 'forbidden',
            message: viaGateway
                ? '需要管理员权限（应用设置、轮换控制仅管理员可用）'
                : '该操作仅支持通过飞牛桌面（统一网关）访问'
        });
    }

    if (p === '/config' && isGet) {
        return json(res, 200, { config: cfgCache, accessiblePaths: ACCESSIBLE_PATHS, media: mediaDirState() });
    }

    if (p === '/config' && req.method === 'POST') {
        return readBody(req).then((body) => {
            if (body === null) return json(res, 413, { error: 'too-large' });
            let incoming;
            try {
                incoming = JSON.parse(body || '{}');
            } catch (e) {
                return json(res, 400, { error: 'bad-json' });
            }
            const next = Object.assign({}, cfgCache, sanitizeConfig(incoming));
            // 音量滑块就是"想不想出声"的唯一入口。
            // 旧逻辑里 muted 恒为 true（设置页从没写过它），服务端于是一直发 volume:0，
            // 桌面端就永远静音 —— 滑块看起来完全没反应。这里按音量反推静音状态。
            if (incoming && incoming.volume !== undefined) {
                next.volume = Math.max(0, Math.min(100, Math.floor(Number(next.volume) || 0)));
                next.muted = next.volume === 0;
            }
            // 设置页打开「桌面注入」时同样复位暂停状态
            if (incoming && incoming.enabled !== undefined && next.enabled) next.paused = false;

            const oldTcp = cfgCache.tcpPort;
            const oldMediaDir = mediaDir();
            saveConfig(next);
            // 只有显式改了「桌面注入」才动开关文件。
            // 桌面右下角快捷开关切换的是 paused（只影响显示层），不应该碰 want-mount，
            // 否则每点一次暂停都会让看护进程白跑一次挂载协调。
            if (incoming && incoming.enabled !== undefined) setWantMount(!!next.enabled);
            let portNote = '';
            if (next.tcpPort !== oldTcp) {
                portNote = applyTcpPort(next.tcpPort);
            }
            // 换目录必须立刻抽帧。原来只在启动和 5 分钟定时器里排任务，
            // 用户切到新目录后打开设置页看到一片空白缩略图，会以为抽帧坏了。
            const dirChanged = mediaDir() !== oldMediaDir;
            if (dirChanged) {
                syncPosters();
                // 当前片段如果不在新目录里，顺手换成新目录的第一段，
                // 免得桌面端拿着一个 404 的路径等下一次 /pick。
                const files = scanMedia();
                const st = loadState();
                if (files.length && (!st.file || !files.includes(st.file))) {
                    st.file = files[0];
                    st.time = Date.now();
                    saveState(st);
                    log('媒体目录变更，当前片段切到 ' + st.file);
                }
                notifyWaiters();
            }
            log('配置已更新: ' + JSON.stringify(next));
            notifyWaiters();                       // 间隔/顺序/音量改了，桌面端立即同步
            return json(res, 200, { ok: true, config: next, portNote, mount: mountStatus() });
        });
    }

    if (p === '/action/next' && req.method === 'POST') {
        const st = pickWallpaper(true);
        return json(res, 200, { ok: true, current: st ? st.file : '' });
    }

    // v1.0.4：真正把指定片段设为当前
    if (p === '/action/set' && req.method === 'POST') {
        return readBody(req).then((body) => {
            let incoming = {};
            try {
                incoming = JSON.parse(body || '{}');
            } catch (e) {
                return json(res, 400, { error: 'bad-json' });
            }
            const name = String(incoming.name || '').trim();
            if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
                return json(res, 400, { error: 'bad-name' });
            }
            const st = setCurrent(name, null);
            if (!st) return json(res, 404, { error: 'not-found', message: '片段不存在：' + name });
            return json(res, 200, { ok: true, current: st.file, time: st.time });
        });
    }

    if (p === '/action/exclude' && req.method === 'POST') {
        return readBody(req).then((body) => {
            let incoming = {};
            try {
                incoming = JSON.parse(body || '{}');
            } catch (e) {
                return json(res, 400, { error: 'bad-json' });
            }
            const name = String(incoming.name || '');
            if (!name) return json(res, 400, { error: 'bad-name' });
            const cur = new Set(cfgCache.exclude || []);
            if (incoming.excluded === false) cur.delete(name);
            else cur.add(name);
            cfgCache = Object.assign({}, cfgCache, { exclude: Array.from(cur) });
            saveConfig(cfgCache);
            notifyWaiters();
            return json(res, 200, { ok: true, exclude: cfgCache.exclude });
        });
    }

    if (p === '/action/rescan' && req.method === 'POST') {
        syncPosters();
        return json(res, 200, { ok: true, count: scanMedia().length });
    }

    if (p === '/action/mount' && req.method === 'POST') {
        return readBody(req).then((body) => {
            let on = true;
            try {
                const b = JSON.parse(body || '{}');
                if (b && b.enabled === false) on = false;
            } catch (e) { /* 默认开启 */ }
            // 重新开启注入时把「暂停」复位：否则桌面刚注入出来就是停着的，用户会以为坏了
            cfgCache = Object.assign({}, cfgCache, { enabled: on, paused: on ? false : cfgCache.paused });
            saveConfig(cfgCache);
            setWantMount(on);
            log('注入开关 -> ' + (on ? 'on' : 'off') + '（已写 trigger，由 root 看护进程执行）');
            // 注意：本进程已降权为应用专用用户，没有 mount 能力。
            // 这里不能再自己 execFile mountctl.sh —— 那样必然失败，还会把
            // mount-status.json 写成「挂载失败」，页面就会闪一下「注入异常」。
            // setWantMount 已写入 trigger，root 看护进程 1 秒内会协调。
            return json(res, 200, { ok: true, mount: mountStatus(), privilege: privState() });
        });
    }

    if (p === '/action/privilege' && req.method === 'POST') {
        // 1.0.14 起挂载由 root 生命周期脚本完成，不再需要用户授权。
        // 保留该端点：仅做一次状态复检并通知看护进程立即协调。
        return new Promise((resolve) => {
            try { fs.writeFileSync(MOUNT_TRIGGER, String(Date.now())); } catch (e) { /* 忽略 */ }
            const st = privState();
            log('特权状态复检：mode=' + st.mode + ' ready=' + st.ready);
            resolve(json(res, 200, { ok: true, privilege: st, mount: mountStatus() }));
        });
    }

    if (p === '/env' && isGet) {
        return json(res, 200, {
            appname: APPNAME,
            appver: APPVER,
            prefix: PREFIX,
            appdest: APPDEST,
            var: VAR,
            socket: SOCKET_PATH,
            node: NODE_BIN,
            ffmpeg: FFMPEG,
            platform: process.platform,
            arch: process.arch,
            nodeVersion: process.version,
            hostname: os.hostname(),
            accessiblePaths: ACCESSIBLE_PATHS,
            mediaDir: mediaDir(),
            mediaDirState: mediaDirState(),
            mount: mountStatus()
        });
    }

    if (p === '/logs' && isGet) {
        let tail = [];
        try {
            const txt = fs.readFileSync(LOG_FILE, 'utf8');
            tail = txt.split('\n').filter(Boolean).slice(-200);
        } catch (e) { /* ignore */ }
        return json(res, 200, { ring: ring.slice(-200), file: tail, path: LOG_FILE });
    }

    return text(res, 404, 'Not found');
}

function serveMedia(req, res, name, poster) {
    if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) {
        return text(res, 403, 'Forbidden');
    }
    const dir = mediaDir();
    const ext = path.extname(name).toLowerCase();

    if (!poster) {
        return serveFile(req, res, path.join(dir, name), MIME[ext] || 'application/octet-stream',
            { cache: 'max-age=86400' });
    }

    // 海报请求：视频取 ffmpeg 抽帧，图片直接回源
    if (!VIDEO_EXT.has(ext)) {
        return serveFile(req, res, path.join(dir, name), MIME[ext] || 'image/webp', { cache: 'max-age=86400' });
    }
    const pp = posterPathFor(name);
    if (fs.existsSync(pp)) {
        return serveFile(req, res, pp, 'image/webp', { cache: 'max-age=86400' });
    }
    // 封面还没生成时不能给可缓存的 404：浏览器会把 404 缓存住，
    // 等抽帧完成后同一 URL 仍然拿旧结果，缩略图就永远不出现。
    const noPoster = () => {
        try { res.setHeader('Cache-Control', 'no-store'); } catch (e) { /* ignore */ }
        return text(res, 404, 'no poster');
    };
    if (!cfgCache.posterOnDemand) return noPoster();

    // 等异步任务出图（最多 25 秒），期间不阻塞其它请求
    const guard = new Promise((resolve) => setTimeout(() => resolve(null), 25000));
    Promise.race([ensurePoster(name), guard]).then((pth) => {
        if (pth && fs.existsSync(pth)) {
            return serveFile(req, res, pth, 'image/webp', { cache: 'max-age=86400' });
        }
        noPoster();
    }).catch(() => {
        noPoster();
    });
}

// ---------------------------------------------------------------- 启动

// 备用 TCP 通道：可在设置里随时开或关，无需重启进程
let tcpServer = null;

function applyTcpPort(port) {
    if (tcpServer) {
        try { tcpServer.close(); } catch (e) { /* ignore */ }
        tcpServer = null;
    }
    if (!port || port <= 0) return '备用端口已关闭';
    tcpServer = http.createServer((req, res) => {
        try {
            route(req, res, false);   // 直连不具备网关身份头，只允许只读接口
        } catch (e) {
            try { json(res, 500, { error: 'internal' }); } catch (e2) { /* ignore */ }
        }
    });
    tcpServer.listen(port, '0.0.0.0', () => log(`备用端口已监听 0.0.0.0:${port}`));
    tcpServer.on('error', (e) => log(`备用端口 ${port} 监听失败: ` + e.message));
    return `备用端口 ${port}`;
}

function boot() {
    fs.mkdirSync(VAR, { recursive: true });
    fs.mkdirSync(POSTER_DIR, { recursive: true });
    try { fs.mkdirSync(path.join(VAR, 'media'), { recursive: true }); } catch (e) { /* ignore */ }
    fs.writeFileSync(PID_FILE, String(process.pid));

    const gw = http.createServer((req, res) => {
        try {
            route(req, res, true);
        } catch (e) {
            log('请求异常: ' + e.stack);
            try { json(res, 500, { error: 'internal', message: e.message }); } catch (e2) { /* ignore */ }
        }
    });

    try {
        if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
    } catch (e) { /* ignore */ }

    gw.listen(SOCKET_PATH, () => {
        try {
            fs.chmodSync(SOCKET_PATH, 0o666);
        } catch (e) { /* ignore */ }
        log(`网关 socket 已监听 ${SOCKET_PATH}`);
    });
    gw.on('error', (e) => log('socket 监听失败: ' + e.message));

    applyTcpPort(cfgCache.tcpPort);

    const ds = mediaDirState();
    log(`启动完成 mediaDir=${ds.dir} readable=${ds.readable} files=${scanMedia().length} node=${process.version}`);

    setWantMount(!!cfgCache.enabled);
    syncPosters();
    setInterval(syncPosters, 5 * 60 * 1000);

    const shutdown = () => {
        log('收到退出信号，正在关闭');
        setWantMount(!!cfgCache.enabled);
        try { fs.unlinkSync(PID_FILE); } catch (e) { /* ignore */ }
        try { fs.unlinkSync(SOCKET_PATH); } catch (e) { /* ignore */ }
        process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

if (process.argv.includes('--seed')) {
    seedConfig();
    process.exit(0);
}

boot();
