# 视频壁纸（wallpaper）

飞牛 fnOS 桌面视频壁纸应用源码。让飞牛桌面播放你收藏的视频：多片段轮换、切换间隔可调、播放顺序与音量可控，并在桌面注册独立图标与设置窗口。

当前版本：**1.0.21** · 架构：**all（x86 / ARM 通用）** · 最低系统：**fnOS 1.2.0**

## 工作原理

- **页面访问**：不占独立 TCP 端口。服务端 `app/server.js` 监听 `$APPDEST/web.sock`，由飞牛统一网关转发，地址沿用网关端口（HTTP 5666 / HTTPS 5667），即 `https://NAS地址:5667/app/wallpaper/`。可选在设置里填写「备用端口」开启直连监听（默认 0 = 关闭，直连仅允许只读）。
- **桌面注入**：`app/bin/mount-watch.sh` 以 root 运行，通过 `app/bin/wp-priv` 将注入后的 `index.html` bind mount 到 `/usr/trim/www/index.html`，桌面由此加载 `app/inject.js` 播放视频。卸载/关闭注入时干净 umount，桌面回到原样。
- **鉴权**：走统一网关时飞牛注入 `X-Trim-Userid / X-Trim-Isadmin / X-Trim-Username`，仅当请求来自 Unix socket 监听器时才信任这些头；写操作要求管理员。
- **海报/封面**：系统自带 ffmpeg 抽首帧，异步队列生成，不阻塞事件循环。

## 进程与权限

| 角色 | 身份 | 说明 |
| --- | --- | --- |
| 生命周期脚本 `cmd/*`、`mount-watch.sh` | root（`config/privilege` 的 `defaults.run-as`） | 只做特权准备：bind mount / umount |
| 服务进程 `server.js` | 应用专用用户 `wallpaper` | 由 `bin/servicectl.sh` 用 runuser 降权启动 |

## 目录结构

```
.
├── manifest                 # fpk 元数据（appname/version/platform 等）
├── ICON.PNG  ICON_256.PNG   # 64 / 256 图标
├── cmd/                     # 生命周期脚本：install / upgrade / config / main / uninstall
├── config/
│   ├── privilege            # 运行用户与 run-as
│   └── resource             # 资源声明（本应用为空）
└── app/                     # 打包进 app.tgz 的运行时内容
    ├── server.js            # HTTP 服务（网关 socket + 可选 TCP）
    ├── inject.js            # 注入到飞牛桌面的播放脚本
    ├── bin/                 # common.sh / servicectl.sh / mountctl.sh / mount-watch.sh / wp-priv / inject-html.js
    ├── ui/                  # 桌面图标入口配置与图片
    ├── www/                 # 设置页面前端（index.html / app.js / style.css）
    └── config/              # 应用内 config 副本
```

## 依赖

- **Node.js v22**（在飞牛应用中心安装，脚本会自动探测 `/usr/local/bin/node` 或 `/vol*/@appcenter/nodejs_v22/bin/node`）
- **ffmpeg**：飞牛默认内置，用于抽首帧与缩略图；缺失只影响封面，不影响播放

## 打包

fpk 就是一个 tar.gz，内部约定：

```
manifest
ICON.PNG
ICON_256.PNG
cmd/...
config/{privilege,resource}
app.tgz          # app/ 目录的 tar.gz
META-INF/        # 签名与校验（由飞牛开发者工具生成）
```

生成 `app.tgz`：

```bash
./build-app-tgz.sh
```

`META-INF/`（`developer.crt`、`signature.json`、`checksums.json`）和 `manifest` 里的 `checksum` 字段必须由飞牛官方打包/签名工具重新生成，本仓库不包含签名产物。

## 安装

**方式一：直接下载安装包**

下载 [wallpaper_1.0.21_all.fpk](https://github.com/ywbwtw/fnos-video-wallpaper/releases/download/v1.0.21/wallpaper_1.0.21_all.fpk) → 飞牛应用中心 → 左下角「手动安装」→ 从电脑上传。

国内网络下不来就把链接前面加上 `https://gh-proxy.com/`。

校验：

```text
SHA256  b1d7b4011d8dcf1cf859dc9d68024454bf85180d43640df6acea37ffebce22b6
大小    65869 字节
```

**方式二：通过 FnDepot 源**

添加 `https://github.com/ywbwtw/FnDepot` 后在商店里直接安装。

## 版本历史

| 版本 | 变更 |
| --- | --- |
| 1.0.21 | 新增「画面适配」（裁剪填满 / 完整显示，默认裁剪填满，老配置自动迁移）；新增桌面右下角快捷开关，一键暂停 / 恢复壁纸显示；修复切完壁纸刷新桌面时先闪一下上一张封面（首帧缓存与切换时刻绑定校验）。 |
| 1.0.16 | 多片段轮换、切换间隔 / 播放顺序 / 音量可调，桌面注册独立图标与设置窗口。 |

## 相关仓库

- FnDepot 应用源：[ywbwtw/FnDepot](https://github.com/ywbwtw/FnDepot)
