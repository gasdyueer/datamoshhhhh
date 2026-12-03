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

![效果演示](./show.gif)

一段素材依次过四种效果：先是正常的行车画面，然后被冻结、拖出鬼影、慢放抖动，
最后用光流把画面整个推开——色彩全乱了，但运动还在。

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


## 光流后端（可选，只在本机跑）

「光流推移」效果需要一个 Python 进程配合——用 Practical-RIFE 算稠密光流，再用 ffmpeg 编码。

**不装这个也能用。** 另外三个效果完全正常，只是选「光流推移」时前端会提示「后端未启动」。

### 先说清楚：这不是一个能"部署"的服务

后端地址写死为 `127.0.0.1:5198`，只能跑在你自己电脑上，别人访问不了。

- 它不是给很多人共用的在线服务，而是你本地的一个辅助进程
- 想做成云服务，得改成带队列的 HTTP 接口、配 GPU 服务器——那是另一个项目

### 硬件要求：有 N 卡更好，纯 CPU 也能用

以下是实测速度（RTX 4060 Laptop / i7-12700H，纯推理耗时，不含 ffmpeg 编码和前端二次转换）：

| 分辨率 | 有 N 卡 | 纯 CPU |
| --- | --- | --- |
| 480p | 约 0.09 秒/帧 | 约 0.3–0.6 秒/帧 |
| 720p | 约 0.17 秒/帧 | 约 1.3 秒/帧 |

实际使用时，光流效果通常只作用在片段里 **1–3 秒（30–90 帧）** 的局部，整段 10 秒全用反而糊成一片。
按这个量级算：

| 分辨率 | 有 N 卡 | 纯 CPU |
| --- | --- | --- |
| 480p / 30 帧 | 约 3 秒 | 约 10–18 秒 |
| 480p / 90 帧 | 约 8 秒 | 约 30–55 秒 |
| 720p / 30 帧 | 约 5 秒 | 约 40 秒 |
| 720p / 90 帧 | 约 15 秒 | 约 2 分钟 |

纯 CPU 也在可以接受的范围内，只是调参时等得久一些。有 N 卡就基本是即时的。


### 安装步骤和三个坑

会 Python 的人大概 20 分钟，跟着走：

```bash
# 1. 装依赖（CPU 版 torch 约 200MB，CUDA 版 2.5GB+）
pip install -r flow_dmosh/requirements.txt

# 2. 拿 RIFE 代码和权重
git clone https://github.com/hzwer/Practical-RIFE
# 权重 flownet.pkl（24MB）不在仓库里，要去作者 Google Drive 下载
# 放到 Practical-RIFE/train_log/flownet.pkl

# 3. 装 ffmpeg，确保 `ffmpeg -version` 能跑
ffmpeg -version

# 4. 启动（前端会自动连上）
export SUPERMOSH_RIFE_DIR=/path/to/Practical-RIFE
python flow_dmosh/server.py --port 5198
```

Windows 用户双击 `启动光流后端.bat`，它会先检查 torch 装没装。

容易卡住的三处：

- **权重不在仓库里** —— `flownet.pkl` 要单独下载，忘了这步会报「未找到 RIFE 权重」
- **torch 版本选错** —— 有 N 卡要装 CUDA 版，装成 CPU 版会慢 7 倍且不报错
- **ffmpeg 不在 PATH** —— Windows 上最常见，或者用 `SUPERMOSH_FFMPEG` 指定完整路径

详细说明和算法原理见 [flow_dmosh/README.md](./flow_dmosh/README.md)。

## 技术栈

React 19 + TypeScript + Vite + WebCodecs + mediabunny + mp4box + ffmpeg.wasm

## 许可证

[GNU General Public License v3.0](./LICENSE) —— 和上游 Supermosh 一致。

你可以自由使用、修改、分发，甚至商用，但如果分发修改后的版本，必须同样以 GPL-3.0 开源，并保留原作者的版权声明。

原项目：https://github.com/supermosh/supermosh.github.io
原作者：Nino Filiu
