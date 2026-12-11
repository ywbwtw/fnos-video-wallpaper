#!/usr/bin/env node
// 读取飞牛真实的 index.html，把 inject.js **内联**进去，输出注入版。
//
// 为什么不再用 <script src>：
//   飞牛网关对 /app/<应用>/* 一律校验令牌，令牌由桌面 SPA 启动后调 /app/token 获得。
//   浏览器新开时的首个请求还没有令牌，服务器回的是纯文本 "invalid token"，
//   script 标签解析失败 → 整段注入逻辑一个字都没跑，表现为"必须刷新一次才显示壁纸"。
//   内联进 index.html（该文档本身匿名可取）就不存在这个竞态。
//
// 幂等：先剥掉任何历史注入（旧的 <script src> 标签、上一版的内联块），再写一份新的。
// 这样即使读到的是"已经注入过"的文件，也能还原成干净内容，不会重复叠加。
//
// 用法: node inject-html.js <srcIndex> <outIndex> <gatewayPrefix> <injectJs> [ver] [appdata]
'use strict';
const fs = require('fs');
const path = require('path');

const [, , src, out, prefix, injectJs, ver0, appdata] = process.argv;
if (!src || !out || !injectJs) {
    console.error('usage: inject-html.js <srcIndex> <outIndex> <gatewayPrefix> <injectJs> [ver] [appdata]');
    process.exit(2);
}

const base = (prefix || '/app/wallpaper').replace(/\/+$/, '');
const ver = String(ver0 || 0);
const MARKER = 'fnos-wallpaper-inline:' + ver;

// 把当前片段的封面（服务端已经抽好的 webp）直接内联成 data URL。
// 这是"第一帧"唯一的可靠来源：海报接口同样要过网关令牌，浏览器新开时拿不到；
// 而 index.html 本身是匿名可取的，内联进来就与令牌无关了。
function buildFrame() {
    if (!appdata) return null;
    try {
        const st = JSON.parse(fs.readFileSync(path.join(appdata, 'state.json'), 'utf8'));
        const file = st && st.file;
        if (!file) return null;
        const p = path.join(appdata, 'posters', file + '.webp');
        const s = fs.statSync(p);
        if (!s.isFile() || s.size > 420 * 1024) return null;   // 太大就别塞进 HTML
        return {
            file: file,
            // 片段切换时刻：前端拿它和本地记录比对，判断这张封面是不是"上一张"。
            // 看护进程最长 15 秒才巡检，这个窗口里内联封面会落后于 state.json。
            time: Number(st.time) || 0,
            data: 'data:image/webp;base64,' + fs.readFileSync(p).toString('base64')
        };
    } catch (e) {
        return null;
    }
}

const frame = buildFrame();

let html = fs.readFileSync(src, 'utf8');

// 1) 剥掉历史注入
//    a. 带 data-fnos-wallpaper / data-fnos-wallpaper-inline 的 script（含旧外链与旧内联）
//    b. 兜底：任何指向 <prefix>/inject.js 的外链 script
html = html
    .replace(/<!--\s*fnos-wallpaper[\s\S]*?-->/gi, '')
    .replace(/<script\b[^>]*data-fnos-wallpaper[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(new RegExp('<script\\b[^>]*src="[^"]*' +
        base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/inject\\.js[^"]*"[^>]*>\\s*</script>', 'gi'), '')
    .replace(/<script\b[^>]*src="[^"]*\/inject\.js\?v=[^"]*"[^>]*>\s*<\/script>/gi, '');

// 2) 读注入代码
let code;
try {
    code = fs.readFileSync(injectJs, 'utf8');
} catch (e) {
    console.error('read inject.js failed: ' + e.message);
    process.exit(1);
}

// 3) 内联脚本里绝不能出现 script 标签字面量，否则 HTML 解析器会提前闭合这个块
//    （注：<\/script 与 <\u0073cript 在 JS 字符串里等价于原字符，语义不变）
code = code.replace(/<\/script/gi, '<\\/script').replace(/<script/gi, '<\\u0073cript');

const tag =
    '<script data-fnos-wallpaper-inline="' + ver + '"' +
    (frame ? ' data-fnos-wallpaper-frame="' + frame.data.length + '"' : '') + '>' +
    'window.__fnosWallpaperBase=' + JSON.stringify(base) + ';\n' +
    (frame ? 'window.__fnosWallpaperFrame=' + JSON.stringify(frame.data) + ';\n' : '') +
    (frame ? 'window.__fnosWallpaperFrameFile=' + JSON.stringify(frame.file) + ';\n' : '') +
    (frame ? 'window.__fnosWallpaperFrameTime=' + JSON.stringify(frame.time || 0) + ';\n' : '') +
    '/*' + MARKER + '*/\n' +
    code +
    '\n</script>';

let outHtml;
if (html.includes('</head>')) {
    outHtml = html.replace('</head>', tag + '</head>');
} else if (html.includes('<body')) {
    outHtml = html.replace('<body', tag + '<body');
} else {
    outHtml = tag + html;
}

fs.writeFileSync(out, outHtml);
console.log('inlined ' + code.length + ' bytes, frame ' +
    (frame ? Math.round(frame.data.length / 1024) + 'KB (' + frame.file + ')' : 'none') +
    ' -> ' + out + ' (ver ' + ver + ')');
