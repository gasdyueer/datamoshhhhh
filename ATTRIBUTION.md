# 归属与修改说明

## 上游项目

- 原名：Supermosh — The first browser-based datamosh editor
- 作者：Nino Filiu — https://ninofiliu.com
- 仓库：https://github.com/supermosh/supermosh.github.io
- 许可证：GNU General Public License v3.0

本项目（datamoshhhhh）是它的修改版本，依据 GPL-3.0 第 5 条分发。
原始 `LICENSE` 文件完整保留，未作修改。

## 修改内容

本次 fork 相对于上游 `main` 分支（提交 `31c759f`，2025-12-02 "SPA better"）的改动：

### 1. 依赖修复

- `package.json`：`mediabunny` 从作者本机的私有路径依赖 `link:..\mediabunny`
  改为 npm 正式版 `^1.66.5`
- `src/scratch/convert.ts`：`fullCodecString` 字段加 `as any`，兼容新版 mediabunny 的类型定义，运行时行为不变

### 2. 界面重做（仅样式与文案，渲染逻辑未改）

| 文件 | 改动 |
| --- | --- |
| `src/index.css` | 设计变量、按钮、输入框、导航、首页样式整体替换为浅色极简风 |
| `src/v3/V3.css` | 编辑器三栏布局、卡片、状态色重写 |
| `src/components/Section.css` | 旧版面板外框样式 |
| `src/App.tsx`、`src/Home.tsx` | 首页与导航结构 |
| `src/v2/*.tsx`、`src/v3/V3.tsx` | 文案汉化、面板结构调整、自定义文件选择器 |
| `index.html` | 标题与 `lang="zh-CN"` |

### 3. 新增功能

- `flow_dmosh/`（全新，本仓库作者编写）：基于 SIGGRAPH Asia 2023 论文
  *Datamoshing with Optical Flow* 的光流 datamosh 后端，Python + Practical-RIFE
- `src/v3/flowApi.ts`（全新）：前端与光流后端的通信
- `src/v3/V3.tsx`：时间线新增第四种效果「光流推移」
- `vite.config.ts`：配置 COOP/COEP 响应头，以及光流后端的开发代理
- `一键启动.bat`、`启动光流后端.bat`：Windows 一键启动脚本

### 4. 仓库清理

- 移除 `docs/`（上游的 GitHub Pages 构建产物，非源码）
- 补充 `.gitignore`（Python 缓存、`docs/`）

## 素材说明

以下文件来自上游仓库，版权归原作者：

- `cover.png`、`s3/*.mp4`、`s3/cover.jpg` —— 演示素材
- `public/favicon.ico` —— 站点图标
- `public/ffmpeg-core.js`、`public/ffmpeg-core.wasm` —— `@ffmpeg/core` 构建产物（LGPL/MIT）

新增的 `flow_dmosh/` 代码由本仓库作者编写，以 GPL-3.0 授权。
