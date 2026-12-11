// inject.js —— 飞牛桌面视频壁纸注入脚本（应用版 v1.0.6）
// 由「视频壁纸」应用的统一网关路径提供，与桌面同源，无需额外端口
//
// v1.0.21（修复"切完壁纸按 F5，先闪一下上一张"）
//   首帧缓存（内联封面 / localStorage 的上一帧）原来只按"有没有"挑，不校验属于哪一张：
//     · 内联封面是 index.html 生成那一刻的片段，而看护进程最多 15 秒才巡检一次，
//       切完壁纸的窗口里 HTML 里塞的还是上一张的封面；
//     · localStorage 的帧在刚切完、新画面还没播出来时，也还是上一张的。
//   于是 F5 时先把上一张亮一帧，再被新海报/视频顶掉。
//   改法：帧与片段名 + 切换时刻（state.time）绑定，内联 HTML 里一并内联该时间戳；
//   谁的 time 大谁才是当前，旧的直接丢弃 —— 宁可黑底一两百毫秒等新海报，也不闪错图。
//   切换瞬间顺带清掉旧片段的帧缓存，并预取新片段封面补上首帧。
//
// v1.0.6（修复"打开桌面时能清楚看到原桌面壁纸、过一会儿才变成视频"）
//   三个原因叠加：
//     1) 媒体地址每次都拼了 ?_t=<时间戳>，浏览器缓存彻底失效 —— 每次打开都要
//        把整段视频重新下一遍，体积大的片段就是好几秒；
//     2) 只有等令牌就绪后才建元素、才压掉飞牛自己的壁纸，令牌到达前整屏都是原壁纸；
//     3) 视频 readyState<2 之前 opacity=0，若 MP4 的 moov 在文件尾，得下完才出首帧。
//   改法：媒体/海报改用稳定地址（服务端本来就发 max-age=86400 + Range，能吃缓存）；
//   上一帧海报转成 dataURL 存进 localStorage，冷启动脚本一解析就同步画到桌面上；
//   一知道"该有壁纸"就先压掉飞牛壁纸，不再等令牌；媒体层改 position:fixed inset:0，
//   不依赖 .desktop 的盒子尺寸，杜绝容器比视口小一点而露边。
//
// v1.0.5（修复"关掉浏览器重新打开，桌面要刷新一次才显示壁纸"）
//   根因：这个脚本原来是以外链 script 标签引进来的（/app/wallpaper/inject.js）。
//   飞牛的 nginx 网关对 /app/<应用>/* 一律校验令牌，而令牌是桌面 SPA 启动时
//   调 /app/token 拿到的（浏览器新开时该令牌还没有）。于是新开浏览器的那一次
//   加载拿回来的不是 JS 而是纯文本 "invalid token"，script 标签解析失败、整段
//   代码一个字都没执行 —— 所以既没有壁纸、也没有样式注入；刷新时令牌已就位，
//   才恢复正常。这就是"必须刷新一次"的真正原因。
//   改法有两层：
//     1) inject-html.js 把本文件**内联**进 index.html，不再有网络请求，
//        解析阶段必然执行（index.html 本身是匿名可取的）；
//     2) 脚本启动先探 /health（返回 ok 才算令牌就绪），未就绪就每 200~500ms
//        重试，就绪后再拉数据、建媒体元素；媒体元素若因令牌未就绪而报错，
//        会自动退避重建，不会永久黑屏。
//
// v1.0.4 修复的三处（保留）：
//   · 700ms 幂等看护，元素被桌面重绘挤掉就原地挂回，不重新加载视频；
//   · 视频 preload=auto + opacity 淡入，不再 display:none 干等 canplay；
//   · /wait 长轮询，切换延迟从最多 30 秒降到毫秒级。
(function () {
    'use strict';

    if (window.__fnosWallpaperLoaded) return;
    window.__fnosWallpaperLoaded = true;

    // 从脚本自身地址推导应用基础路径；内联注入时由 HTML 里的 __fnosWallpaperBase 给出
    var API_BASE = '/app/wallpaper';
    try {
        if (window.__fnosWallpaperBase) {
            API_BASE = String(window.__fnosWallpaperBase);
        } else {
            var self = document.currentScript && document.currentScript.src;
            if (self) {
                var u = new URL(self, location.href);
                API_BASE = u.pathname.replace(/\/inject\.js.*$/, '') || API_BASE;
            }
        }
    } catch (e) { /* 用默认前缀 */ }
    API_BASE = API_BASE.replace(/\/+$/, '');

    var STORAGE_KEY = 'fnos-wallpaper-state';
    var VOLUME_KEY = 'fnos-wallpaper-volume';
    var FRAME_KEY = 'fnos-wallpaper-frame';
    var FRAME_MAX_W = 2560;            // 本地兜底帧也按 2560 存，别比内联封面糊
    var DESKTOP_SEL = '.desktop.z-0.flex-1';
    var START_AT = Date.now();
    var PLACEHOLDER_TIMEOUT = 15000;   // 迟迟拿不到令牌/数据时，别一直压着桌面

    // 当前应该显示什么（服务端为准）
    var cur = { file: '', url: '', poster: '', video: false, time: 0 };
    // 已经建出来的 DOM
    var mediaEl = null;
    var posterEl = null;
    var phEl = null;              // 首帧占位 <img>（本地缓存/内联封面）
    var builtSig = '';
    var builtDesktop = null;      // 建媒体元素时挂靠的桌面容器，用来发现桌面重绘

    // ---- 显示层配置（服务端下发，随 /wait 长轮询实时更新，不涉及挂载） ----
    var fitMode = 'cover';        // cover = 裁剪填满（默认），contain = 完整显示（比例不一致时留边）
    var desktopToggle = false;    // 是否在桌面右下角显示快捷开关
    var paused = false;           // 快捷开关的暂停状态：只隐藏媒体层，注入本身不卸载
    // 卡顿看门狗：playing 状态下 currentTime 迟迟不前进就重建
    var stall = { at: 0, t: 0 };

    var lastTime = 0;
    var waitFails = 0;
    var usePoll = false;
    var desiredMuted = true;
    var desiredVolume = 0.3;
    var userMuted = false;        // 桌面右下角按钮的临时静音（只在本次页面生命周期内有效）
    var lastVolume = -1;          // 上一次从服务端收到的音量，用来判断"设置页改了音量"

    // 上一帧海报（dataURL）。冷启动时不需要任何网络请求就能画出来，
    // 这样飞牛自己的壁纸连一帧都露不出来。
    // 注意：帧是"某个片段"的帧，必须和片段名一起存、一起校验 —— 见下方首帧选择逻辑。
    var frameCache = { file: '', data: '' };
    // 上一次由服务端确认过的片段名与切换时刻（存在 localStorage）。
    // 刷新时用它判断内联封面 / 本地帧缓存到底是不是"当前这张"，不是就不能上屏。
    var lastKnownFile = '';
    var lastKnownTime = 0;
    var placeholder = { gaveUp: false, painted: false, el: null };

    // 网关令牌状态：没有令牌时 /app/<应用>/* 只会返回 "invalid token"
    var auth = { ready: false, tries: 0, timer: null, busy: false };
    // 媒体元素加载失败后的重建退避
    var retry = { count: 0, at: 0 };

    try {
        var saved = localStorage.getItem(STORAGE_KEY);
        if (saved) {
            var parsed = JSON.parse(saved);
            cur.file = parsed.file || '';
            cur.poster = parsed.poster || parsed.posterUrl || '';
            cur.video = false;              // 先用海报占位，等服务端数据到了再换视频
            lastKnownFile = parsed.file || '';
            lastKnownTime = Number(parsed.time) || 0;
        }
        // 旧版在这里读 localStorage 的 VOLUME_KEY，但设置页从没写过它，
        // 结果永远是"静音"；现在音量完全以服务端配置为准（见 applyPayload）。
        try { localStorage.removeItem(VOLUME_KEY); } catch (e2) { /* ignore */ }
    } catch (e) { /* ignore */ }

    // 首帧来源按"清晰度 + 时效性"排优先级：
    //   1) 服务端生成 index.html 时内联进来的封面（2560 宽，且对应当前片段）
    //   2) 上次运行时浏览器缓存的帧（分辨率更低）
    // 早期版本把本地缓存排在前面，结果拿 1280 的旧帧去铺 2K 屏，第一帧就是糊的。
    //
    // 但"内联封面"是 index.html 生成那一刻的片段。切壁纸只会让 mountctl 重写
    // index.html，浏览器若命中缓存（F5 也不一定回源），拿到的仍是上一张的封面；
    // 本地帧缓存同理，刚切完还没播出新画面时它还是上一张的帧。
    // 这就是"切完壁纸按 F5，先闪一下上一张"的根因 —— 帧和片段名必须配对使用。
    var inlineFrame = null;
    if (window.__fnosWallpaperFrame) {
        inlineFrame = {
            file: String(window.__fnosWallpaperFrameFile || ''),
            time: Number(window.__fnosWallpaperFrameTime) || 0,
            data: String(window.__fnosWallpaperFrame)
        };
    }
    var localFrame = null;
    try {
        var fj = JSON.parse(localStorage.getItem(FRAME_KEY) || 'null');
        if (fj && fj.data) localFrame = { file: fj.file || '', time: Number(fj.time) || 0, data: fj.data };
    } catch (e) { /* ignore */ }

    // 一帧能不能拿去上屏：判据是"片段的切换时刻"（服务端 state.time）。
    //   · 内联封面带的是生成 index.html 那一刻的 state.time
    //   · 本地缓存带的是桌面上次收到的时间
    //   看护进程最长 15 秒才巡检一次，切完壁纸的这个窗口里 index.html 内联的
    //   还是上一张 —— 谁的 time 大谁才是新的，旧的坚决不上屏。
    //   （time 都缺时退回用片段名比对，兼容老数据）
    function frameFresh(f, refFile, refTime) {
        if (!f || !f.data) return false;
        if (f.time && refTime) return f.time >= refTime;
        if (!refFile || !f.file) return true;
        return f.file === refFile;
    }

    if (frameFresh(inlineFrame, lastKnownFile, lastKnownTime)) {
        frameCache = inlineFrame;
    } else if (frameFresh(localFrame, lastKnownFile, lastKnownTime)) {
        frameCache = localFrame;
    } else {
        if (inlineFrame || localFrame) {
            console.log('[壁纸] 首帧属于其它片段，跳过（当前 ' + (lastKnownFile || '未知') + ' / 内联 ' +
                (inlineFrame ? inlineFrame.file : '-') + ' / 缓存 ' + (localFrame ? localFrame.file : '-') + '）');
        }
        frameCache = { file: '', data: '' };
    }
    cur.time = lastKnownTime;

    function desktopEl() {
        return document.querySelector(DESKTOP_SEL);
    }

    function injectStyle() {
        if (document.getElementById('fnos-wallpaper-style')) return;
        var style = document.createElement('style');
        style.id = 'fnos-wallpaper-style';
        style.textContent = [
            '.desktop.z-0.flex-1{position:relative !important;overflow:hidden !important}',
            // 压掉飞牛自己的桌面壁纸（首帧占位是 .wallpaper-image 元素，不靠背景图）
            '.desktop.z-0.flex-1.wp-on{background-color:#000 !important;background-image:none !important}',
            // 用 fixed + 100vw/100vh 铺满整个视口：F11 全屏、窗口化、缩放都按视口算，
            // 不再依赖 .desktop 的盒子尺寸（容器比视口小一点就不会露边）。
            // object-fit 这里不写死 —— 由 fitMode 通过 inline style 设置，
            // 默认 cover（裁剪填满），用户可在设置里切 contain。
            '.wallpaper-image,.wallpaper-video{position:fixed !important;top:0 !important;left:0 !important;' +
            'right:0 !important;bottom:0 !important;width:100vw !important;height:100vh !important;' +
            'max-width:none !important;max-height:none !important;margin:0 !important;padding:0 !important;' +
            'border:0 !important;object-position:center center !important;pointer-events:none !important}',
            '.wallpaper-image{z-index:0 !important;background:#000}',
            // translateZ(0) 把视频单独提成一个合成层：桌面 DOM 一有变动（图标重绘、
            // 侧栏动画）就不会带着整块视频重绘，避免看起来像幻灯片。
            '.wallpaper-video{z-index:1 !important;opacity:0;transition:opacity .25s ease;background:#000;' +
            'transform:translateZ(0);will-change:opacity;backface-visibility:hidden}',
            '.wallpaper-video.is-ready{opacity:1}',
            '.desktop.z-0.flex-1 > *:not(.wallpaper-image):not(.wallpaper-video){position:relative !important;z-index:2 !important}',
            '[class*="sidebar"]{background-image:none !important}'
        ].join('');
        (document.head || document.documentElement).appendChild(style);
    }

    // 画面适配写在内联样式上：切换 fitMode 时只改一个 CSS 属性，
    // 不重建媒体元素、不重新拉流，画面不会闪。
    function applyFit(el) {
        if (!el) return;
        el.style.objectFit = (fitMode === 'cover') ? 'cover' : 'contain';
    }

    // 把"目标音量/静音"落到元素上
    function applyVolume(video) {
        if (!video) return;
        try {
            video.volume = desiredVolume;
        } catch (e) { /* ignore */ }
        if (video.muted !== desiredMuted) video.muted = desiredMuted;
        // 取消静音会让 Chrome 把播放暂停掉（自动播放策略），这里立刻补一次
        if (!desiredMuted) tryPlay(video);
    }

    function tryPlay(video) {
        if (!video || video.tagName !== 'VIDEO') return;
        if (video.readyState < 2) return;
        if (!video.paused && !video.ended) return;
        var p = video.play();
        if (p && p.catch) {
            p.catch(function () {
                // 带声播放被自动播放策略拒绝（页面还没有过用户手势）：
                // 先静音让画面动起来，等用户点一下桌面再由 onUserGesture 恢复音量
                if (!desiredMuted) video.muted = true;
                var p2 = video.play();
                if (p2 && p2.catch) p2.catch(function () { /* 交给下一轮看护重试 */ });
            });
        }
    }

    // 页面里任何一次点击/按键都能解除自动播放限制：把"本该有声"的状态补回去
    function onUserGesture() {
        var v = document.querySelector('.wallpaper-video');
        if (!v) return;
        if (v.muted !== desiredMuted || Math.abs((v.volume || 0) - desiredVolume) > 0.01) {
            applyVolume(v);
        }
        if (v.paused) tryPlay(v);
    }

    function signature() {
        return cur.file + '|' + (cur.video ? 'v' : 'i');
    }

    // 媒体拉取失败（多半是令牌还没就绪 / 网络抖动）：退避后重建，最多 8 次
    function scheduleRetry() {
        retry.count++;
        if (retry.count > 8) return;
        retry.at = Date.now() + Math.min(15000, 700 * retry.count);
    }

    function disposeMedia() {
        if (mediaEl) {
            try {
                if (mediaEl.tagName === 'VIDEO') {
                    mediaEl.pause();
                    mediaEl.removeAttribute('src');
                    mediaEl.load();
                }
            } catch (e) { /* ignore */ }
            if (mediaEl.parentNode) mediaEl.parentNode.removeChild(mediaEl);
            mediaEl = null;
        }
        if (posterEl) {
            if (posterEl.parentNode) posterEl.parentNode.removeChild(posterEl);
            posterEl = null;
        }
        builtSig = '';
        // 注意：这里不再撤掉 wp-on / 上一帧背景。
        // 重建是常态（切片段、重试），撤掉就会在重建的那一瞬把原壁纸露出来。
    }

    // 清扫所有"不该还在"的壁纸节点。
    // 飞牛桌面是 SPA，路由切换/桌面重绘会整块替换 .desktop，旧 <video> 被摘出文档树
    // 却仍在解码。同时跑两个 4K 视频，两个都掉帧 —— 这就是"刷新后有概率像幻灯片"。
    function sweepStrays(keep) {
        var nodes = document.querySelectorAll('.wallpaper-video, .wallpaper-image');
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            if (n === keep || n === mediaEl || n === posterEl || n === phEl) continue;
            if (n.tagName === 'VIDEO') {
                try {
                    n.pause();
                    n.removeAttribute('src');
                    n.load();
                } catch (e) { /* ignore */ }
            }
            if (n.parentNode) n.parentNode.removeChild(n);
        }
    }

    // ---------------------------------------------------------------- 占位与首帧缓存

    // 把上一次的画面（dataURL）作为 <img> 直接挂进桌面：同步、零请求。
    // 不用 CSS background-image —— 浏览器对超长 url() 没有限制，但没必要赌解析器；
    // 走 <img> 还能和海报共用同一套 cover 样式。
    function paintPlaceholder(desktop) {
        if (placeholder.gaveUp || !desktop || !frameCache.data) return;
        // 运行期兜底：这帧要么属于别的片段、要么比服务端给的时间戳更旧 —— 都不能画。
        // （切换壁纸后、刷新前的那几百毫秒最容易出现这种错配）
        if (!frameFresh(frameCache, cur.file, cur.time)) return;
        if (phEl && phEl.parentNode === desktop && phEl.getAttribute('src') === frameCache.data) {
            placeholder.painted = true;
            placeholder.el = desktop;
            return;
        }
        if (!phEl) {
            phEl = document.createElement('img');
            phEl.className = 'wallpaper-image wp-placeholder';
            phEl.alt = '';
            phEl.draggable = false;
        }
        if (phEl.getAttribute('src') !== frameCache.data) phEl.src = frameCache.data;
        if (phEl.parentNode !== desktop) desktop.insertBefore(phEl, desktop.firstChild);
        placeholder.painted = true;
        placeholder.el = desktop;
    }

    function clearPlaceholder() {
        placeholder.gaveUp = true;
        placeholder.painted = false;
        placeholder.el = null;
        if (phEl && phEl.parentNode) phEl.parentNode.removeChild(phEl);
        var d = desktopEl();
        if (!d) return;
        d.classList.remove('wp-on');
    }

    // 把一帧画面（海报 img 或正在播的 video）转 dataURL 存起来，供下次冷启动秒用
    function captureFrame(src, file) {
        if (!src || !file) return;
        if (frameCache.file === file && frameCache.data) return;   // 同一片段只存一次
        try {
            var w = src.naturalWidth || src.videoWidth || 0;
            var h = src.naturalHeight || src.videoHeight || 0;
            if (!w || !h) return;
            var scale = Math.min(1, FRAME_MAX_W / w);
            var cv = document.createElement('canvas');
            cv.width = Math.max(1, Math.round(w * scale));
            cv.height = Math.max(1, Math.round(h * scale));
            var ctx = cv.getContext('2d');
            if (!ctx) { console.warn('[壁纸] 首帧缓存失败：拿不到 2d 上下文'); return; }
            ctx.drawImage(src, 0, 0, cv.width, cv.height);
            // 优先 webp（同清晰度下体积小很多），不支持就退回 jpeg
            var data = cv.toDataURL('image/webp', 0.8);
            if (!data || data.indexOf('data:image/webp') !== 0) data = cv.toDataURL('image/jpeg', 0.85);
            if (!data || data.length < 2000) { console.warn('[壁纸] 首帧缓存失败：编码结果为空'); return; }
            frameCache = { file: file, time: (file === cur.file ? cur.time : 0), data: data };
            try {
                localStorage.setItem(FRAME_KEY, JSON.stringify(frameCache));
                console.log('[壁纸] 首帧已缓存 ' + Math.round(data.length / 1024) + 'KB (' + file + ')');
            } catch (e) {
                console.warn('[壁纸] 首帧写入 localStorage 失败（多半是配额）: ' + e.message);
                try { localStorage.removeItem(FRAME_KEY); } catch (e2) { /* ignore */ }
            }
        } catch (e) {
            console.warn('[壁纸] 首帧缓存失败: ' + e.message);
        }
    }

    // 切换片段后立刻把新片段的封面取下来转成帧缓存。
    // 目的：切完壁纸马上按 F5 也有"这一张"的首帧可画 —— 既不会黑一下，也不会闪上一张。
    // 地址是稳定地址（服务端 max-age=86400），与海报 <img> 共用同一份 HTTP 缓存，几乎零成本。
    function primeFrameFromPoster(file, posterUrl) {
        if (!file || !posterUrl) return;
        if (frameCache.file === file && frameCache.data) return;
        try {
            var im = new Image();
            im.onload = function () {
                if (cur.file !== file) return;   // 加载期间又切走了，丢弃，别写错片段
                captureFrame(im, file);
            };
            im.onerror = function () { /* 封面还没生成好：交给 build 里的 poster <img> 兜底 */ };
            im.src = posterUrl;
        } catch (e) { /* ignore */ }
    }

    // 媒体地址：默认给稳定地址，浏览器才能命中服务端的 max-age=86400 缓存。
    // 只有重建重试时才追加一次参数，避免拿到失败的响应缓存。
    function mediaUrl(url) {
        if (!url) return url;
        if (!retry.count) return url;
        return url + (url.indexOf('?') >= 0 ? '&' : '?') + '_r=' + retry.count;
    }

    // 按 cur 建/重建媒体元素
    function build() {
        var desktop = desktopEl();
        if (!desktop || !cur.file) return;
        if (!auth.ready) return;             // 令牌没就绪就先不建，免得拿到一坨错误响应

        injectStyle();
        disposeMedia();
        sweepStrays(null);

        if (cur.video) {
            if (cur.poster) {
                posterEl = document.createElement('img');
                posterEl.className = 'wallpaper-image';
                posterEl.alt = '';
                posterEl.draggable = false;
                posterEl.addEventListener('load', function () { captureFrame(posterEl, cur.file); });
                posterEl.addEventListener('error', scheduleRetry);
                applyFit(posterEl);
                posterEl.src = mediaUrl(cur.poster);
                desktop.insertBefore(posterEl, desktop.firstChild);
            }

            var video = document.createElement('video');
            video.className = 'wallpaper-video';
            video.preload = 'auto';
            video.autoplay = true;
            video.loop = true;
            video.muted = true;
            video.playsInline = true;
            video.setAttribute('muted', '');
            video.setAttribute('playsinline', '');
            video.disablePictureInPicture = true;

            // 只要真正出画面就淡入，不再等单一的 canplay
            var reveal = function () {
                video.classList.add('is-ready');
                applyVolume(video);
                tryPlay(video);
                // 海报没拿到/拿不到时，用视频首帧兜底缓存
                captureFrame(video, cur.file);
            };
            video.addEventListener('loadeddata', reveal);
            video.addEventListener('canplay', reveal);
            video.addEventListener('playing', reveal);
            video.addEventListener('stalled', function () { tryPlay(video); });
            video.addEventListener('suspend', function () { tryPlay(video); });
            video.addEventListener('ended', function () {
                video.currentTime = 0;
                tryPlay(video);
            });
            video.addEventListener('error', function () {
                // 视频拉不下来（含令牌未就绪）：保留海报占位，退避后重建
                console.warn('[壁纸] 视频加载失败，稍后重试');
                video.classList.remove('is-ready');
                scheduleRetry();
            });

            // 先入 DOM 再给 src：元素一挂上就开始预加载，不用等下一次样式计算
            mediaEl = video;
            desktop.insertBefore(video, desktop.firstChild);
            applyFit(video);
            applyVolume(video);
            video.src = mediaUrl(cur.url);
        } else {
            var img = document.createElement('img');
            img.className = 'wallpaper-image';
            img.alt = '';
            img.draggable = false;
            img.addEventListener('load', function () { captureFrame(img, cur.file); });
            img.addEventListener('error', scheduleRetry);
            mediaEl = img;
            desktop.insertBefore(img, desktop.firstChild);
            applyFit(img);
            img.src = mediaUrl(cur.poster || cur.url);
        }

        desktop.classList.add('wp-on');
        builtSig = signature();
        builtDesktop = desktop;
        stall.at = 0;
        stall.t = -1;
    }

    // 幂等看护：元素被飞牛桌面重绘挤掉就原地挂回，不重新加载
    function ensure() {
        var desktop = desktopEl();
        if (!desktop) return;

        // 暂停：撤掉媒体层与首帧占位，把 wp-on 也去掉 —— 桌面立刻回到飞牛原样。
        // 只动显示层，注入挂载本身不动，所以右下角开关始终在，点一下就能恢复。
        if (paused) {
            disposeMedia();
            if (phEl && phEl.parentNode) phEl.parentNode.removeChild(phEl);
            phEl = null;
            if (desktop.classList.contains('wp-on')) desktop.classList.remove('wp-on');
            return;
        }

        // 只要知道"这里本该有壁纸"，就先压住飞牛自己的壁纸：黑底 + 上一帧。
        // 这一步不等令牌、不等网络，所以冷启动不会再先露一段原桌面壁纸。
        // （首次打开时 localStorage 里没有记录，但内联的封面同样能顶上）
        if ((cur.file || frameCache.data) && !placeholder.gaveUp) {
            if (!desktop.classList.contains('wp-on')) desktop.classList.add('wp-on');
            paintPlaceholder(desktop);
        }

        // 令牌/数据迟迟不来（应用被停用、片段被清空等），别一直压着桌面当黑屏
        if (!auth.ready) {
            if (!placeholder.gaveUp && Date.now() - START_AT > PLACEHOLDER_TIMEOUT) clearPlaceholder();
            return;
        }

        if (!cur.file) return;

        if (retry.at && Date.now() >= retry.at) {
            retry.at = 0;
            disposeMedia();
            build();
            return;
        }

        if (!mediaEl || builtSig !== signature()) {
            build();
            return;
        }

        // 飞牛桌面被整块替换（路由切换、桌面重绘）：旧 <video> 成了孤儿节点，
        // 已经从文档树摘掉却还在解码，和新播放器抢解码器 → 两个都像幻灯片。
        if (builtDesktop && builtDesktop !== desktop) {
            console.warn('[壁纸] 桌面容器已更换，重建媒体元素并清扫孤儿节点');
            disposeMedia();
            sweepStrays(null);
            build();
            return;
        }

        if (mediaEl.parentNode !== desktop) {
            desktop.insertBefore(mediaEl, desktop.firstChild);
        }
        if (posterEl && posterEl.parentNode !== desktop) {
            desktop.insertBefore(posterEl, mediaEl);
        }
        if (!desktop.classList.contains('wp-on')) desktop.classList.add('wp-on');

        if (cur.video && mediaEl.tagName === 'VIDEO') {
            if (!mediaEl.classList.contains('is-ready') && mediaEl.readyState >= 2) {
                mediaEl.classList.add('is-ready');
            }
            tryPlay(mediaEl);

            // 卡顿看门狗：paused=false 但 currentTime 三秒不前进，说明取流/解码卡死。
            // 重建一次通常立刻恢复；连续卡则交给 retry 退避，不会无限重建。
            var now = Date.now();
            var ct = mediaEl.currentTime;
            if (mediaEl.paused) {
                stall.at = 0;
                stall.t = -1;
            } else if (ct !== stall.t) {
                stall.t = ct;
                stall.at = now;
            } else if (stall.at && now - stall.at > 3000 && retry.count <= 3) {
                console.warn('[壁纸] 播放停滞（currentTime 停在 ' + ct.toFixed(2) + 's），重建媒体元素');
                retry.count++;
                stall.at = 0;
                stall.t = -1;
                disposeMedia();
                sweepStrays(null);
                build();
                return;
            }
        }
    }

    // ---------------------------------------------------------------- 数据同步

    function applyPayload(data) {
        if (!data) return;
        if (typeof data.time === 'number' && data.time) lastTime = data.time;

        // ---- 显示层配置：与"有没有媒体"无关，先应用 ----
        var fitChanged = false;
        if (data.fitMode !== undefined) {
            var fm = (data.fitMode === 'cover') ? 'cover' : 'contain';
            if (fm !== fitMode) { fitMode = fm; fitChanged = true; }
        }
        if (data.desktopToggle !== undefined) desktopToggle = !!data.desktopToggle;
        var pauseChanged = false;
        if (data.paused !== undefined && !!data.paused !== paused) {
            paused = !!data.paused;
            pauseChanged = true;
        }
        if (fitChanged) {
            // 只改 object-fit，不重建元素，视频不重新拉流
            applyFit(mediaEl);
            applyFit(posterEl);
        }
        if (pauseChanged) {
            console.log('[壁纸] 桌面快捷开关 -> ' + (paused ? '暂停' : '恢复'));
            ensure();
        }

        if (!data.file || !data.url) {
            ensureVolumeButton();
            ensureToggleButton();
            return;
        }

        if (typeof data.volume === 'number') {
            var vol = Math.max(0, Math.min(100, Math.round(data.volume)));
            // 设置页一动滑块，就以滑块为准：清掉桌面按钮留下的临时静音
            if (vol !== lastVolume) {
                lastVolume = vol;
                userMuted = false;
            }
            desiredVolume = vol / 100;
            desiredMuted = vol === 0 || userMuted;
        }

        var changed = data.file !== cur.file;
        cur.file = data.file;
        cur.url = data.url;
        cur.poster = data.posterUrl || '';
        cur.video = !!data.video;
        if (typeof data.time === 'number' && data.time) cur.time = data.time;
        lastKnownFile = cur.file;
        lastKnownTime = cur.time;

        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ file: cur.file, poster: cur.poster, time: cur.time }));
        } catch (e) { /* ignore */ }

        if (changed) {
            console.log('[壁纸] 切换 ->', cur.file);
            retry.count = 0;
            retry.at = 0;
            // 旧片段的首帧立刻作废（内存 + localStorage）。留着它，下一次刷新就会
            // 先把上一张亮一帧 —— 这正是要修的现象。新片段的帧由 primeFrame 补。
            if (frameCache.file && frameCache.file !== cur.file) {
                frameCache = { file: '', data: '' };
                try { localStorage.removeItem(FRAME_KEY); } catch (e) { /* ignore */ }
            }
            primeFrameFromPoster(cur.file, cur.poster);
        }

        // 暂停期间只记录"该显示哪个片段"，不建元素；恢复时按最新的 cur 建
        if (paused) {
            ensureVolumeButton();
            ensureToggleButton();
            return;
        }

        if (changed || builtSig !== signature()) build();
        else if (cur.video && mediaEl && mediaEl.tagName === 'VIDEO') applyVolume(mediaEl);

        ensureVolumeButton();
        ensureToggleButton();
    }

    // 长轮询：服务端一有变化立刻返回；失败两次后退回 3 秒短轮询
    function loop() {
        var url = usePoll
            ? API_BASE + '/pick?t=' + Date.now()
            : API_BASE + '/wait?since=' + (lastTime || 0) + '&t=' + Date.now();
        var started = Date.now();

        fetch(url, { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            })
            .then(function (data) {
                waitFails = 0;
                applyPayload(data);
                // 正常情况下 /wait 会挂 20 秒才回；万一服务端立刻返回（被网关挡掉、
                // 报错页等），这里留 300ms 间隔，避免把事件循环打满、页面卡死。
                var gap = usePoll ? 3000 : Math.max(0, 300 - (Date.now() - started));
                setTimeout(loop, gap);
            })
            .catch(function () {
                waitFails++;
                if (!usePoll && waitFails >= 2) {
                    usePoll = true;                 // 网关不支持长连接时自动降级
                    console.warn('[壁纸] 长轮询不可用，改用 3 秒轮询');
                }
                setTimeout(loop, usePoll ? 3000 : 1200);
            });
    }

    // ---------------------------------------------------------------- 鉴权探测

    // /health 匿名访问会被网关拦成 "invalid token"，只有令牌就绪才回 "ok"
    function probeAuth() {
        auth.timer = null;
        if (auth.ready || auth.busy) return;
        auth.busy = true;
        fetch(API_BASE + '/health?t=' + Date.now(), {
            credentials: 'same-origin',
            cache: 'no-store'
        })
            .then(function (r) { return r.text(); })
            .then(function (t) {
                auth.busy = false;
                if (t && t.trim() === 'ok') onAuthReady();
                else scheduleProbe();
            })
            .catch(function () {
                auth.busy = false;
                scheduleProbe();
            });
    }

    function scheduleProbe() {
        if (auth.ready) return;
        auth.tries++;
        if (auth.tries > 1200) return;          // 约 10 分钟后放弃（下次页面加载再来）
        var delay = auth.tries < 12 ? 200 : auth.tries < 40 ? 500 : 1500;
        if (auth.timer) clearTimeout(auth.timer);
        auth.timer = setTimeout(probeAuth, delay);
    }

    function onAuthReady() {
        if (auth.ready) return;
        auth.ready = true;
        if (auth.timer) { clearTimeout(auth.timer); auth.timer = null; }
        console.log('[壁纸] 网关令牌就绪，开始加载');
        injectStyle();
        loop();
    }

    // ---------------------------------------------------------------- 音量按钮

    var volBtn = null;

    function volumeIcon(on) {
        return on
            ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>'
            : '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>';
    }

    function ensureVolumeButton() {
        if (volBtn && document.body && volBtn.parentNode) return;
        if (!document.body) return;

        volBtn = document.createElement('div');
        volBtn.id = 'wallpaper-volume-btn';
        volBtn.title = '壁纸音量';
        volBtn.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:9999;width:36px;height:36px;' +
            'border-radius:50%;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;' +
            'cursor:pointer;opacity:0.4;transition:opacity .2s;pointer-events:auto;user-select:none';

        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'white');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.innerHTML = volumeIcon(!desiredMuted);
        volBtn.appendChild(svg);
        document.body.appendChild(volBtn);

        volBtn.addEventListener('mouseenter', function () { volBtn.style.opacity = '1'; });
        volBtn.addEventListener('mouseleave', function () { volBtn.style.opacity = '0.4'; });
        volBtn.addEventListener('click', function () {
            // 临时静音开关：不改服务端配置，只在本次页面生命周期内生效。
            // 设置页一动滑块（音量变化）会自动把它复位，避免"滑块没反应"的错觉。
            userMuted = !desiredMuted;
            desiredMuted = userMuted || lastVolume === 0;
            var v = document.querySelector('.wallpaper-video');
            if (v) applyVolume(v);
            if (v) tryPlay(v);
            svg.innerHTML = volumeIcon(!desiredMuted);
        });
    }

    // ---------------------------------------------------------------- 桌面快捷开关
    //
    // 点击只切 paused（隐藏/恢复媒体层），不卸载注入挂载。
    // 原因很实际：一旦 umount，注入页本身就没了，连这个按钮也会一起消失，
    // 那就成了"能一键关、不能一键开"。保持注入在、只隐藏画面，才是真正可逆的一键开关。
    // 彻底关闭注入仍在应用设置页的「桌面注入」开关里。

    var toggleBtn = null;
    var toggleIconState = null;   // 上一次真正写进 DOM 的图标状态，避免无变化时重复写

    function toggleIcon() {
        // 暂停中 -> 显示"播放"三角（点击恢复）；播放中 -> 显示"暂停"双竖线
        return paused
            ? '<polygon points="6 4 20 12 6 20 6 4" fill="white" stroke="none"></polygon>'
            : '<line x1="9" y1="5" x2="9" y2="19"></line><line x1="15" y1="5" x2="15" y2="19"></line>';
    }

    function syncToggleIcon() {
        if (!toggleBtn) return;
        // 关键：只在状态真的翻转时才写 innerHTML。
        // 每次 tick 无条件写 innerHTML 会产生 childList mutation，
        // 配合 subtree 的 MutationObserver 就是无限循环，直接把页面跑死。
        var state = paused ? 'paused' : 'playing';
        if (toggleIconState !== state) {
            var svg = toggleBtn.querySelector('svg');
            if (svg) svg.innerHTML = toggleIcon();
            toggleIconState = state;
        }
        var title = paused ? '壁纸已暂停，点击恢复' : '点击暂停壁纸';
        if (toggleBtn.title !== title) toggleBtn.title = title;
        var op = paused ? '1' : '0.4';
        if (toggleBtn.style.opacity !== op) toggleBtn.style.opacity = op;
    }

    function ensureToggleButton() {
        // 设置页里没打开这个功能，就确保按钮不存在
        if (!desktopToggle) {
            if (toggleBtn && toggleBtn.parentNode) toggleBtn.parentNode.removeChild(toggleBtn);
            toggleBtn = null;
            return;
        }
        if (toggleBtn && document.body && toggleBtn.parentNode) {
            syncToggleIcon();
            return;
        }
        if (!document.body) return;

        toggleBtn = document.createElement('div');
        toggleBtn.id = 'wallpaper-toggle-btn';
        toggleBtn.style.cssText = 'position:fixed;bottom:16px;right:60px;z-index:9999;width:36px;height:36px;' +
            'border-radius:50%;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;' +
            'cursor:pointer;opacity:0.4;transition:opacity .2s;pointer-events:auto;user-select:none';

        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'white');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.innerHTML = toggleIcon();
        toggleBtn.appendChild(svg);
        document.body.appendChild(toggleBtn);
        toggleIconState = paused ? 'paused' : 'playing';   // 上面已写过一次，别重复写

        toggleBtn.addEventListener('mouseenter', function () { toggleBtn.style.opacity = '1'; });
        toggleBtn.addEventListener('mouseleave', function () { syncToggleIcon(); });
        toggleBtn.addEventListener('click', function (ev) {
            // 桌面自己有全局点击处理（取消选中、右键菜单），别让它顺带触发
            ev.stopPropagation();
            if (ev.preventDefault) ev.preventDefault();

            paused = !paused;
            syncToggleIcon();
            ensure();                      // 本地立即生效，不等服务端往返

            fetch(API_BASE + '/config', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paused: paused })
            }).then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
            }).catch(function () {
                // 写失败就回滚，避免"看着关了、刷新又回来"的错位
                paused = !paused;
                syncToggleIcon();
                ensure();
                console.warn('[壁纸] 暂停状态保存失败，已回滚');
            });
        });
        syncToggleIcon();
    }

    // ---------------------------------------------------------------- 启动

    // 飞牛桌面是异步挂载的。只靠 300ms 轮询，最少也要等一个间隔才贴上占位，
    // 那一小段就是"慢半拍"里能看见原壁纸的部分。用 MutationObserver 在 .desktop
    // 出现的同一个任务里就贴上去（微任务先于渲染），做到零帧延迟。
    // 桌面节点一出现就立刻压住飞牛原壁纸 + 贴上首帧。
    // 必须跑在 MutationObserver 的微任务里（先于本次渲染），否则按 F5 时会先露出
    // 飞牛原桌面壁纸一瞬 —— 这正是把 observer 回调改成 setTimeout 后引入的回归。
    // 这里只做幂等写入：值没变就不碰 DOM，不会产生新的 mutation，不会重入成死循环。
    var quickStamped = null;

    function quickPaint() {
        if (paused) return;
        var desktop = desktopEl();
        if (!desktop) return;
        if (!(cur.file || frameCache.data) || placeholder.gaveUp) return;
        // 同一个桌面节点已经贴好就不再重复处理（桌面重绘频繁时避免反复写 DOM）
        if (quickStamped === desktop && phEl && phEl.parentNode === desktop) return;
        if (!desktop.classList.contains('wp-on')) desktop.classList.add('wp-on');
        paintPlaceholder(desktop);
        quickStamped = desktop;
    }

    function watchDom() {
        if (typeof MutationObserver !== 'function' || !document.documentElement) return;
        try {
            var pending = false;
            var mo = new MutationObserver(function () {
                // 1) 微任务里同步贴：.desktop 插入的同一帧就压黑 + 首帧占位，零帧不露原壁纸
                quickPaint();
                // 2) 完整协调仍然合并执行：tick() 自己会改 DOM，同步调它会形成
                //    observer -> tick -> 改 DOM -> observer 的无限微任务循环（1.0.18 卡死事故）
                if (pending) return;
                pending = true;
                setTimeout(function () { pending = false; tick(); }, 120);
            });
            mo.observe(document.documentElement, { childList: true, subtree: true });
        } catch (e) { /* 老浏览器就继续靠轮询 */ }
    }

    var ticking = false;

    function tick() {
        // 防重入：observer 的定时回调、300ms 轮询、resize/pageshow 事件可能叠加触发，
        // 保证同一时刻只有一层在跑，避免 DOM 写入被反复触发。
        if (ticking) return;
        ticking = true;
        try {
            // 令牌就绪前也要跑：占位层（黑底 + 上一帧）不依赖网关令牌
            ensure();
            if (auth.ready) {
                ensureVolumeButton();
                ensureToggleButton();
            }
        } finally {
            ticking = false;
        }
    }

    injectStyle();
    probeAuth();                      // 解析阶段就开始探令牌，桌面一出来就能挂上
    tick();
    setInterval(tick, 300);
    watchDom();

    document.addEventListener('DOMContentLoaded', tick);

    // 用户只要在桌面上点过任何地方，浏览器就允许带声播放了 —— 之前因为自动播放
    // 策略被强制静音的壁纸，在一次手势之后自动恢复音量。
    ['pointerdown', 'keydown', 'touchstart'].forEach(function (type) {
        try {
            document.addEventListener(type, onUserGesture, { capture: true, passive: true });
        } catch (e) { /* 老浏览器不支持 options */ }
    });

    document.addEventListener('visibilitychange', function () {
        if (document.hidden) return;
        if (!auth.ready) {
            if (!auth.timer && !auth.busy) probeAuth();
            return;
        }
        ensure();
    });
    window.addEventListener('pageshow', function () { tick(); });
    window.addEventListener('resize', function () { tick(); });
})();
