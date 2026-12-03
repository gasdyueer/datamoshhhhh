# datamoshhhhh

浏览器里的 datamosh（数据摩西）视频编辑器。导入视频，加故障效果，导出。

纯前端运行，视频不上传服务器——所有解码、处理、编码都在你的浏览器里完成。

> **This is a modified fork of [Supermosh](https://github.com/supermosh/supermosh.github.io)
> by [Nino Filiu](https://ninofiliu.com), licensed under GPL-3.0.**
> See [ATTRIBUTION.md](./ATTRIBUTION.md) for the list of modifications.

---

## 做了什么

- **中文界面**：首页、编辑器、错误提示、按钮全部汉化，文件选择器也换成了自定义控件
- **浅色极简风**：替换了原来的暗色终端风格，暖白背景 + 细描边卡片
- **新增「光流推移」效果**：基于 SIGGRAPH Asia 2023 *Datamoshing with Optical Flow*，用稠密光流在真实像素上推移，没有宏块伪影（需要本地跑一个 Python 服务，见下文）
- **本地跑得起来**：`mediabunny` 从作者本机的私有 `link:` 依赖换成 npm 正式版，装完就能启动

## 效果

| 效果 | 原理 | 观感 |
| --- | --- | --- |
| 复制帧 | 重复 I 帧、丢弃 P 帧 | 画面冻结，然后突然跳变 |
| 滞留帧 | 保留运动矢量但丢弃新帧 | 主体拖出长长的鬼影 |
| 变速拉伸 | 拉长 P 帧的播放间隔 | 慢动作 + 抖动 |
| 光流推移 | 稠密光流重映射像素 | 内容被推着走，边缘干净 |

前三个改的是 MPEG 包的顺序，第四个是真的在像素上算。

## 快速开始

需要 Node.js 20+。

```bash
npm install          # 或者 pnpm install
npm run dev          # http://localhost:5199
```

Windows 用户可以直接双击 `一键启动.bat`，首次运行会自动装依赖并打开浏览器。

> **不能直接双击 `index.html`。** 这个项目要用 `SharedArrayBuffer`（ffmpeg 多线程），
> 浏览器要求页面带上 `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy`
> 两个响应头才允许。`vite.config.ts` 里已经配好了，走 `npm run dev` 就自动带上。

打包：

```bash
npm run build        # 产物在 dist/
```

> 注意：产物是纯静态文件，但服务器必须配上 `Cross-Origin-Opener-Policy: same-origin`
> 和 `Cross-Origin-Embedder-Policy: require-corp` 两个响应头，否则 `SharedArrayBuffer`
> 不可用，视频处理会直接失败。


## 光流后端（可选）

「光流推移」效果需要本机跑一个 Python 服务，用 Practical-RIFE 算光流、ffmpeg 编码。

**不装这个也能用**——编辑器里其他三个效果完全正常，只是光流那道会提示「后端未启动」。

```bash
pip install torch numpy opencv-python
git clone https://github.com/hzwer/Practical-RIFE
# 下载权重放到 Practical-RIFE/train_log/flownet.pkl

export SUPERMOSH_RIFE_DIR=/path/to/Practical-RIFE
python flow_dmosh/server.py --port 5198
```

Windows 用户双击 `启动光流后端.bat`。详细说明见 [flow_dmosh/README.md](./flow_dmosh/README.md)。

有 CUDA 显卡会快很多，纯 CPU 也能跑，就是慢。

## 技术栈

React 19 + TypeScript + Vite + WebCodecs + mediabunny + mp4box + ffmpeg.wasm

## 许可证

[GNU General Public License v3.0](./LICENSE) —— 和上游 Supermosh 一致。

你可以自由使用、修改、分发，甚至商用，但如果分发修改后的版本，必须同样以 GPL-3.0 开源，并保留原作者的版权声明。

原项目：https://github.com/supermosh/supermosh.github.io
原作者：Nino Filiu
