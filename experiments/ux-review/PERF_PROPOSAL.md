# datamoshhhhh 创作过程性能 / 稳定性审计与改进提案

- **范围**：`src/v3/V3.tsx`、`src/v3/flowApi.ts`、`src/scratch/` 渲染/转码相关文件、`src/v2/` 遗留 ffmpeg.wasm 路径，以及本地小样本实测。
- **约束**：只调研与写提案，未修改 `src/`、`flow_dmosh/`、`package.json` 及已有实验目录，未提交 git。实测脚本与原始结果在 `experiments/ux-review/perf/`。
- **先说结论**：
  1. **V3 主链路不经过 ffmpeg.wasm**，实际是 mediabunny + WebCodecs（`Conversion` → `EncodedPacketSink` → `EncodedPacket[]` → `EncodedVideoPacketSource`）。ffmpeg.wasm 只存在于旧版 `src/v2/` 和 `src/scratch/` 实验脚本，因此“浏览器编辑器里 ffmpeg.wasm 内存峰值”的担忧主要针对旧版，不是 V3。
  2. 当前最影响「本机长时间创作」的不是单点吞吐，而是 **导出时每个包都 setState 触发全页重渲染（叠加时间线预览的渲染期副作用）**、**取消/互斥缺失与异步竞态**、**素材帧数据全量常驻内存且没有释放**、**完全没有持久化**。
  3. 最值得先做的是：**导出/时间线重渲染治理（P1）→ 异步竞态与陈旧对象修复（P2）→ 可取消/互斥/光流缓存（P3）→ 轻量持久化与离开提醒（P4）→ Blob URL 释放与关键帧缓存（P5）**。

---

## 1. 实测摘要（小样本，仅作方向性证据）

### 1.1 环境与脚本

- 环境：Windows，Chrome（Playwright 指定本机 `chrome.exe`），headless，Vite dev server `http://127.0.0.1:5200`（5199 被另一并行线程占用，故用 5200 且 `--strictPort`；实测后已关闭）。
- 样本：`ffmpeg` 生成的 640×360 / 30fps / H.264 baseline 测试视频
  - `perf/sample_5s.mp4`：557,256 字节，150 帧
  - `perf/sample_20s.mp4`：2.2MB，600 帧
- 操作：进入 `/v3` → 点「480p」（16:9 换算为 854×480）→ 导入 → 添加片段 → 拖动滑条 / 导出 → 刷新。
- 脚本：`perf/measure.py`、`perf/timeline_scale.py`、`perf/measure_memory.py`；原始结果：`perf/measure.json`、`perf/timeline_scale.json`、`perf/memory.json`。
- **局限**：headless Chrome 往往是软件编解码，样本很小、不是 1080p/12 分钟素材；耗时不能外推到真实长素材，但内存增长、重渲染次数、长任务和持久化缺失是结构性问题，代码层面可直接确认。

### 1.2 关键数据

| 项目 | 实测结果 |
|---|---|
| 5s 素材导入（480p） | 约 1.1~1.2s，150 帧；强制 GC 后 JS 堆 16.0→19.6MB（+3.6MB） |
| 20s 素材导入（480p） | 约 1.1s，600 帧；堆 19.6→23.3MB（+3.7MB） |
| 删除 20s 素材后 | 强制 GC 后堆仍为 23.3MB，刷新后才回到约 19.8MB（是否有外部内存/框架保留待 heap snapshot 确认，但代码无主动释放路径） |
| 30 个时间线片段 | 生成 30 个 `<video>` 元素；30 次 pointer 拖动事件约 0.48s、无 long task（headless 小样本，不证明大数据量安全） |
| 单片段导出 | 约 0.67s，1 个 long task（93ms）；未强制 GC 时堆 21.8→39.1MB，强制 GC 后 20.4MB（说明先前增长主要是可回收垃圾） |
| 30 片段导出（约 4500 包） | 约 1.57s，**6 个 long task，最大 229ms，合计 588ms**；进度区 DOM 变化 45 次 |
| 连续两次导出 | `videoSrc` 更换为新 blob URL；强制 GC 后堆 20.4→20.5MB；**旧 blob URL 从未 revoke**（浏览器外部内存可能延后释放） |
| 刷新页面 | 素材卡片 0、时间线片段 0；无任何恢复（全项目无 IndexedDB/localStorage） |

---

## 2. 提案清单（按「影响 / 成本」排序）

> 成本：S ≈ 半天内；M ≈ 1~3 天；L ≈ 需要多天或跨模块。影响按本机短视频创作场景评估。

| 编号 | 提案 | 影响 | 成本 | 建议 |
|---|---|---|---|---|
| P1 | 导出进度每包 setState + 时间线预览渲染期副作用 | 高 | S/M | 先做 |
| P2 | 异步竞态：陈旧对象、按文件名取消、同名覆盖、flow 缓存失效 | 高 | M | 先做 |
| P3 | 导出/光流可取消、导出与转码互斥、失败清理与上传缓存 | 高 | M | 先做 |
| P4 | 无持久化与崩溃/刷新恢复 | 高 | S（轻量）/ L（完整） | 先做轻量 |
| P5 | 内存模型：EncodedPacket 全量常驻、整文件 Buffer、旧 Blob URL 未释放 | 中高 | S（URL/提示）/ M-L（完整） | 先做 S |
| P6 | 时间线预览：N 个 `<video>`、关键帧每次全扫、全量 clone | 中 | M | 紧接着做 |
| P7 | 光流阶段：fps 硬编码、进度回退、重复上传、无超时 | 中 | M | 随后做 |
| P8 | 导入队列稳定性：超时未中止、取消检查点、resize 无反馈 | 中 | S/M | 随手做 |
| P9 | 旧版 v2 / scratch 的 ffmpeg.wasm 远程加载与内存 | 低~中（旧版） | S | 单独标注/处理 |
| P10 | 零碎项：健康检查不刷新、VFR 时长、卸载清理、未使用代码 | 低 | S | 收尾做 |

---

### P1. 导出进度每包 setState + 时间线预览在 render 阶段写 DOM

**现状**
- `src/v3/V3.tsx:780-787`：导出写入循环里**每写一个包**就 `setRenderProgress(i / repkts.length)`，而 `renderProgress` 是 `V3` 顶层 state（`V3.tsx:313`），每次更新都会重渲染整个编辑器（素材卡片 + 全部时间线卡片 + 导出面板）。
- `src/v3/V3.tsx:868-875`：`reEncode` 同样每帧 `setRenderProgress(i / nbSamples)`。
- `src/v3/V3.tsx:253-259`：`TimedVideo` 在**函数组件 render 阶段**直接执行 `elt.currentTime = time`；时间线每个片段一个 `<TimedVideo>`（`V3.tsx:1179-1186`）。导出每包触发重渲染时，30 个片段就会重复对 30 个 `<video>` 赋值 `currentTime`，额外触发 seek/解码。
- 实测：30 片段导出出现 6 个 long task（最大 229ms），远超导出本身 1.57s 的平滑预算；进度区 DOM 在导出中发生 45 次变化。

**影响**
- 长片段/多片段导出时主线程被整页重渲染与预览 seek 抢占，进度条卡顿、页面交互变钝；高码率素材下预览 `<video>` 的 seek 代价更大。
- `TimedVideo` 在 render 期间写 DOM 属于副作用，React 并发渲染/严格模式下行为不可控。

**建议改法**
1. 导出进度更新降到 rAF 节流或 `>= 0.5%~1%` 阈值更新（现有 `nbSamples` 已知道总帧数，可在循环内仅在整数百分比变化时 setState）；或把进度放进独立组件/`useSyncExternalStore` 小 store，避免带动整个 `V3` 树。
2. `TimedVideo` 改为 `useEffect(() => { if (elt && !isNaN(time)) elt.currentTime = time; }, [time, elt])`，并避免重复设置相同时间；最好再补 `loadedmetadata` 后才设置。
3. 用 `React.memo` 抽离素材卡片、时间线卡片，回调稳定化；导出进行中可暂时隐藏/冻结时间线预览（或只保留当前选中片段）。
4. 导出期间进度文案更新不要触发 `<select>` / 卡片列表重算。

**成本 / 风险**
- 成本：S~M（仅 P1 节流+effect 是 S；抽离 memo 组件是 M）。
- 风险：低。进度条更新频率降低后可能看起来“跳”，可保留当前百分比取整与平滑过渡文案。

---

### P2. 异步竞态与陈旧闭包：同名素材、按文件名取消、陈旧对象、flow 缓存失效

**现状（真实代码）**
1. **陈旧对象导致错误吞掉**：`V3.tsx:440-447` 的 `addMediaFromBlob` 中，`media` 是 `createMedia` 的原始对象；`prepareMedia`/`convert` 通过 `updateMedia` 在 `V3.tsx:290-293` **替换成新对象**。因此 `if (media.conversionError)`（446 行）读到的永远是初始空字符串，光流转码失败的素材不会在此抛错，直到后续渲染才发现无包可用。
2. **按文件名取消 + 同名重导入竞态**：取消集合是 `Set<string>`（`V3.tsx:314`），键是 `media.name`。
   - `importFiles` 会对新文件执行 `pendingConversionCancels.current.delete(name)`（`V3.tsx:383`）。删除正在转码的 `a.mp4` 后立刻重新导入 `a.mp4` 时，`uniqueMediaName` 会复用 `a.mp4`（旧素材已从列表移除），新导入清掉旧任务的取消标记，旧任务继续跑；两个同名任务并发，旧任务完成时 `updateMedia(name)` 可能把旧 `pkts` 写进新素材。
   - 删除按钮只在 `if (media.isConverting)` 时登记取消（`V3.tsx:1138-1139`）。但 `resize` 只是 `enqueue(() => convert(media))`（`V3.tsx:806-814`），**排队中的重转任务在开始前 `isConverting` 还是 false**；此时删除素材不会登记取消，队列轮到它仍会完整跑一次转码/提取（`updateMedia` 找不到名字变成 no-op，但 CPU/内存白烧）。
3. **flow 缓存只看 `generatedName`**：`V3.tsx:660-667` 只要生成素材还在就直接命中，不校验源素材、`from/to`、`flowScale/flowAnchor/flowWindow` 是否改过；`V3.tsx:1219-1221` 改素材源也不清 `generatedName`。界面文案（`V3.tsx:124`）写“改参数会重算”，实际不会。
4. `prepareMedia` 读取封面时若被取消，取消标记不会打断 `readVideoInfo`（`V3.tsx:454-482` 中只在进入 `convert` 时检查一次）；删除素材后封面读取仍可能继续直到 15s 超时。

**影响**
- 用户高频操作（转码中删除、删了马上重导同名文件、改光流参数再渲染）下会出现“结果错乱/旧帧覆盖新素材/改了参数不生效”，且失败被静默吞掉，很难从 UI 判断。
- 浪费转码时间与 GPU/内存，尤其长素材。

**建议改法**
1. 给 `Media` 增加稳定内部 `id`（不是文件名），`updateMedia`、取消集合、删除都按 `id`；导入同名文件不再依赖名字做任务键。
2. 删除素材时无条件按其 `id` 登记取消；`convert` 每个阶段入口（读封面后、转码前、提取循环）检查取消；排队任务在开始时若已取消直接退出并释放引用。
3. `addMediaFromBlob` 从 `mediasRef.current` 按 `name`/`id` 取最新对象判断 `conversionError`，或让 `prepareMedia` 返回明确成功/失败结果。
4. `generatedName` 改为带签名缓存：`{name, sourceName, sourceSize, sourceLastModified, from, to, width, height, fps, flowScale, flowAnchor, flowWindow}`；源/参数变化时清空或另建缓存键。修改 `clip.name` 时清空 `generatedName`。

**成本 / 风险**
- 成本：M（涉及多处状态读写和删除/重导入路径，需回归测试）。
- 风险：中低。改内部 id 影响面较大，但可先只给“任务/取消键”加 id，逐步迁移 UI 引用。

---

### P3. 导出/光流不可取消、导出与转码不互斥、失败残留与重复上传

**现状**
- `render()`（`V3.tsx:695-804`）没有取消标志，也没有 `AbortController`；点击后只能等结束。`precomputeFlowClips` 的 `uploadForFlow` / `runFlowDatamosh`（`src/v3/flowApi.ts:34-43, 63-73`）直接 `fetch`，没有 `signal` 或超时。
- 「渲染视频」按钮 `disabled` 只判断 `isRendering || 时间线为空 || 素材尺寸不一致`（`V3.tsx:1500-1504`），**没有判断 `medias.some(m => m.isConverting)` 或是否有重转队列**。因此：
  - `resize` 正在重转/排队时，素材仍保留旧 `pkts`，`width/height` 可能已匹配，用户可以同时点渲染；两边同时用 WebCodecs 编码器/旧包。
  - `resize` 按钮没有 busy 状态，可以连点多次，同一素材被 enqueue 多次重复转码。
- 光流预计算在失败前已经 `addMediaFromBlob` 加入新素材并直接改 `clip.generatedName`（`V3.tsx:682-688`，直接原地 mutate，无 `updateTimeline`）；中途失败会留下半成品素材，且 `generatedName` 不是通过 state 更新。
- **缓存命中前先上传**：`V3.tsx:648-654` 在检查 `generatedName` 缓存（660-667）之前，先把所有 flow 片段源文件逐个 `uploadForFlow(media.file)`；即使已缓存，第二次渲染仍重新上传整份源视频。后端上传落在 `_TMP`（`flow_dmosh/server.py:176-187`），同一文件名 hash 覆盖写，重复上传既慢又放大内存/磁盘 IO。
- 光流阶段进度 `setRenderProgress(done / flowClips.length * 0.5)`（690 行），随后进入包写入循环立即 `setRenderProgress(i / repkts.length)` 从 0 开始（783 行），进度条会**回退**；光流阶段本身只有粗粒度 50%，没有单片段上传/计算进度。
- 渲染错误 catch（797-803）清空 `videoSrc`，**上次成功导出的预览/下载链接丢失**；`renderError` 只显示文本，无重试/保留结果。

**影响**
- 长导出或光流渲染一旦点错无法中止，只能刷新（又丢全部进度，见 P4）。
- 光流二次渲染仍重复上传大文件，速度明显变慢；失败后素材列表变脏，用户不知道哪些是半成品。
- 导出与重转并发可能造成编码失败、读出旧分辨率素材或页面卡死。

**建议改法**
1. 引入任务 token（`useRef<number>` 或 `AbortController`）：`render`/`reEncode`/`precomputeFlowClips` 每阶段检查；导出循环每 50~100 包检查并 `output.cancel()`/丢弃；`fetch` 传 `signal`，加超时。
2. 导出/重转统一互斥：`isRendering` 或 `isBusy` 期间禁用「渲染视频」「重新处理」「重新编码」；`medias.some(m => m.isConverting)` 时也禁用渲染；`resize` 按钮加 busy 且在队列里按 `(media.name, targetWidth, targetHeight)` 去重。
3. 导出失败时保留上一次成功的 `videoSrc`（新结果成功后再替换并 revoke 旧 URL）；错误提示旁给“重试/取消”入口。
4. 光流：先计算缓存键/命中列表，只上传未命中的源文件；按 `media.name + file.lastModified/size` 缓存上传返回的路径（或后端返回可复用路径），参数签名变化才重新算；进度统一分阶段（上传/计算/转码/写包）加权，禁止回退。
5. 失败时把本次新增的生成素材标注为“光流中间产物”或回滚（至少状态里记录，下次重新计算可识别）；`clip.generatedName` 通过不可变状态更新。

**成本 / 风险**
- 成本：M。
- 风险：中。取消路径要确保 mediabunny 的 `Output`/`Conversion` 正确 `cancel/finalize` 且关闭 `VideoSample`，否则可能滞留编码器或锁住资源；保留上次成功结果需核对 React state 与 blob URL 生命周期。

---

### P4. 无持久化与崩溃/刷新恢复

**现状**
- 全项目搜索无 `IndexedDB`、`localStorage`、`sessionStorage` 使用（`grep` 无命中）；所有 `medias`、`timeline`、`decoderConfig`、`videoSrc` 都在 `V3` 组件内存中（`V3.tsx:273-318`）。
- 实测刷新后素材卡片 0、时间线片段 0。
- 没有 `beforeunload` 提醒；关闭标签/刷新/崩溃/Vite 重启即全部丢失。
- `URL.createObjectURL(media.url)`（`V3.tsx:354`）与 `poster`（199 行）只在删除单个素材时 revoke（1146-1148），组件卸载无清理；`videoSrc` 新 blob URL（793、877 行）从不 revoke 旧值。
- 已有本地版说明记录：12 分钟 1080×2400 素材导入约 76 秒；一次误刷新就白等 76 秒且时间线全丢。

**影响**
- 本机创作中刷新、误关闭、OOM 崩溃、开发服务器重启都造成全量返工，是稳定性的最大单点风险之一。
- blob URL 不释放导致连续导出后外部内存（Blob 存储）可能一直驻留到页面关闭；实测 JS 堆强制 GC 后稳定（20.4→20.5MB），但浏览器 blob 存储不计入 JS 堆，代码层面确实没有 revoke。

**建议改法（分两步）**
1. **低成本先行（S）**：
   - 有素材/时间线时加 `beforeunload` 提醒（仅当有未导出改动或素材未保存时，避免骚扰）。
   - `localStorage` 防抖保存时间线配置（clip 字段）+ 素材元数据（文件名、大小、目标分辨率），刷新后提示“恢复时间线，请重新选择/拖入这些文件”；不保存二进制。
   - 退出/卸载/替换 `videoSrc` 时 revoke 旧 blob URL：`useEffect` 清理 + 每次 `setVideoSrc` 前 revoke 旧值；转换中途新增的 poster 也纳入统一清理。
   - 每次渲染/导出状态变化不要持久化大数组，存版本号+配置即可。
2. **完整体验（M~L）**：
   - IndexedDB 保存原始 `File`/`Blob` + 时间线 + 导入配置（注意配额与写放大；请求 `navigator.storage.persist()` 并做容量上限/LRU）。
   - 转换后的 `pkts` 或 mediabunny 输出缓存到 IndexedDB/OPFS，键含源文件签名+目标分辨率+编码参数；刷新后可直接复用，避免 76 秒重转。需要配额失败回退与清理策略。
   - 崩溃恢复：定时快照 + 启动时检测未完成会话，参考已存出的 `videoSrc` 或素材草稿提示恢复。

**成本 / 风险**
- 成本：S（提醒+时间线草稿+URL 清理）/ L（素材/帧缓存持久化）。
- 风险：低（轻量）；中~高（完整持久化：浏览器配额、隐私、多标签页写冲突、IndexedDB 大 Blob 性能）。建议先上轻量版，完整版单独设计。

---

### P5. 内存模型：EncodedPacket 全量常驻、整文件 Buffer、缺少释放/计量

**现状**
- 每个素材 `convert` 时先把整段转码结果写入 `BufferTarget`（`V3.tsx:519-522`），再建 `Input` 解析所有包到 `EncodedPacket[]`（576-594），最后整个数组存进 `Media.pkts` 并留在 React state/ref（596-603）。**素材即使不在时间线也永久常驻**，没有卸载/释放入口。
- `render` 一次把时间线展开成完整 `repkts` 数组（`V3.tsx:710-767`，包含 `EncodedPacket` 新建副本），再写入另一个 `BufferTarget` 整文件（773-796）；`stretch` 的 `rate` 可低至 0.01（`V3.tsx:1345-1351` NumberInput `min={0.01}`）、`repeat` 无上限（`V3.tsx:1393-1400`），任意大重复会直接放大内存（glide 的 `duration` 在 `V3.tsx:1286-1291` 也无上限）。
- `reEncode`（`V3.tsx:845-885`）同样整文件进 `BufferTarget`。
- 实测：5s 480p 素材导入后强制 GC 堆 +3.6MB；20s 素材只再 +3.7MB（小样本、非线性，不能换算 12 分钟真实素材，但结构上文件/包数量随素材线性增长）；删除 20s 素材后 GC 堆未立即回落（23.3MB），需要 heap snapshot 进一步定位，但代码没有任何显式释放/取消引用逻辑。
- 页面没有内存估算或上限提示；默认分辨率为 1920×1080（`V3.tsx:268-269`），用户若不手动切 480p，长素材的包内存会显著更大。

**影响**
- 长素材/多素材/1080p 或 4K 下 js 堆 + 浏览器 blob 外部内存持续上涨，低内存机器容易 OOM/标签崩溃；结合 P4 无持久化，崩溃即全丢。
- 导出峰值 = 所有素材 pkts + repkts 副本 + 输出 Buffer + 旧 videoSrc blob，导出大时间线时风险最高。

**建议改法**
1. 立刻可做：所有 URL 生命周期统一清理（P4 的 S 项）；在素材卡片显示估算帧数据大小（例如 `pkts.reduce(data.byteLength)` 缓存值）与总占用警告。
2. 渲染流式化：不要先构造完整 `repkts` 数组；先计算总帧数/每段索引范围，循环中按需从 `pktsByName` 取包并 `source.add`，避免第二份全量包副本。`stretch/glide/repeat` 在 UI 上限制最大值或给出预计输出帧数/内存提示。
3. 增加“释放帧数据/仅保留源文件”操作：移除 `pkts`（保留 `file` 与转换参数），需要时再提取；或对不在时间线的素材做 LRU 释放。
4. 长期：考虑用 OPFS/IndexedDB 缓存转换产物、或 File System Access API 流式写导出文件，避免整文件 `BufferTarget`；但需浏览器兼容与配额处理。
5. 导入默认分辨率策略：长素材首次默认 480p/720p 或显示预计内存，避免默认 1080p 直接吃满。

**成本 / 风险**
- 成本：S（URL 清理/内存显示/限值）；M~L（流式导出、释放/重提取、持久化缓存）。
- 风险：低（S 项）；中~高（释放后重提取的状态一致性、流式写盘兼容性）。

---

### P6. 时间线预览：N 个 `<video>` 同时存在、关键帧全量扫描、全量 clone

**现状**
- 每个时间线片段渲染一个 `<TimedVideo src={media.url}>`（`V3.tsx:1179-1186`）；实测 30 片段 = 30 个 `<video>` 元素。每个都是完整文件源，浏览器可能为每个元素分配解码器/缓冲。
- `TimedVideo` 在 render 阶段设置 `currentTime`（`V3.tsx:253-259`），拖动滑条时每次 onChange 都 `clip.previewFrame = ...; updateTimeline()`（`V3.tsx:1187-1212`）。
- `updateTimeline()`（`V3.tsx:816-843`）每次原地改 `timeline` 数组与 clip 对象，再 `setTimeline(timeline.map(c => ({...c})))`，所有片段全部换新引用；拖滑条 60fps 会触发整棵时间线重渲染，并让每个 `<TimedVideo>` 重新赋值 `currentTime`。
- 素材卡片每次渲染都调用 `keyframesAt(media.pkts).join(", ")`（`V3.tsx:1122`），`keyframesAt`（`V3.tsx:331-335`）遍历整个包数组；导入另一个素材时进度每 1% 更新一次（553-557 行），已经完成的长素材卡片也会被反复全量扫描，且关键帧字符串可能非常长。`render()` 首片段也会全量找关键帧（747 行）。
- 预览时间 `clip.previewFrame * media.pkts[0].duration`（1181 行）假设所有帧时长等于第一帧，VFR 或变速片段预览会偏；素材卡片时长 `pkts.length * pkts[0].duration`（1121 行）同理。
- 时间线是卡片列表，没有缩放/虚拟化；片段很多时 DOM 节点线性增长。

**影响**
- 片段越多，预览解码器/内存/主线程负担越大；拖动滑条和参数输入时容易掉帧；长视频的关键帧字符串会让界面变长且每次状态更新重复 O(pkts) 计算。
- 渲染期 DOM 副作用在并发渲染下可能错乱；VFR 素材预览不准确。

**建议改法**
1. 时间线卡片默认只显示封面/缩略图，**只保留一个共享预览 `<video>`**（当前选中片段），或使用 canvas 抽帧；最多懒加载可见区域的 video（IntersectionObserver）。
2. `TimedVideo` 改成 effect 同步 + 相同时间跳过 + seek 节流（例如 input 期间 rAF 合并，松开后再精确 seek）；或者 `previewFrame` 只影响选中片段。
3. `keyframesAt` 结果在 `convert` 完成时算一次并存入 `Media`（`keyframes: number[]`）；UI 只渲染前 N 个（如 50 个）+ “共 X 个”；`render()` 复用 `media.keyframes`。素材卡片组件 `React.memo`，避免兄弟素材进度更新带动它重算。
4. 用 `setTimeline(prev => ...)` 不可变更新，只替换变更片段；滑条 onInput 用 rAF 节流，数字输入在合法值/blur 时提交；避免在 render 内直接 mutate `timeline`。
5. 时长用实际首尾时间戳/累计 duration 计算，而非 `pkts[0].duration * count`（至少对 VFR 做提示）。

**成本 / 风险**
- 成本：M。
- 风险：中。共享预览会改变“每个片段同时有预览”的现有交互与截图验收，需要保留选中态/位置反馈；关键帧缓存较安全。

---

### P7. 光流阶段：fps 硬编码、进度回退、缓存前重复上传、无超时

**现状**
- `precomputeFlowClips` 中 `const fps = 30;`（`V3.tsx:656`），请求后端时直接传 30（671-681）。`clip.from/to` 是转换后素材的包索引；若源素材/转换后帧率不是 30（24/25/60fps），后端按 30fps 取帧会错位，输出帧数和画面不对。
- 进度回退：690 行设置 `renderProgress = done/flowClips.length*0.5`，随后包写入循环 783 行从 `i/repkts.length` 重新开始，进度条瞬间从 50% 掉回 0。
- 缓存检查在 660-667 行，但上传在 648-654 行之前执行：即使缓存命中，重新渲染仍逐个上传完整源文件。
- `flowApi.ts:63-73` 的 `runFlowDatamosh` 没有任何进度或超时；`checkFlowHealth` 只在挂载时调用一次（`V3.tsx:320-329`），后端晚启动时导出面板仍显示旧警告（渲染时 precompute 会重新检查，但 UI 文案不更新）。
- 光流生成的 mp4 经 `addMediaFromBlob` 转成普通素材（增加一个 `File` + 一次完整转码 + `EncodedPacket[]`，见 P5），生成结果与原素材/Blob 同时常驻内存。

**影响**
- 非 30fps 素材光流效果错位/失败；改参数缓存不重算（见 P2）；第二次渲染重复上传大文件，等待时间成倍；用户无法知道光流阶段是上传慢还是模型计算慢。

**建议改法**
1. 在 `convert` 时记录素材实际 fps（解析 track/包时间戳）到 `Media.fps`，flow 请求用它而不是 30；后端保持兼容（未传时再探测）。
2. 先构建缓存键/命中集合，再只上传未命中的源素材；上传路径按 `media.id + 文件签名` 缓存；参数签名变化才重算。
3. 进度分段统一：上传 0~10%、计算 10~50%、生成素材转码 50~90%、写包 90~100%（或按预计帧数加权），整体单调不回退；导出进度用节流器（同 P1）。
4. `fetch` 加 `AbortController` 与超时；`/health` 在 visibilitychange/渲染前更新状态；错误区分“未启动后端/上传失败/计算失败/超时”。
5. 光流结果可考虑直接生成与其它素材同源的包，避免二次 `convert` 的完整编码（需确认 SPS/PPS 一致性，当前注释说必须重转以统一 avcC，可先不冒险）。

**成本 / 风险**
- 成本：M。
- 风险：中。fps 采集要处理 VFR/旋转/时间戳基准；后端 `flow_dmosh/server.py` 的 `handle_datamosh` 会按传入 fps 写输出，前端需与包索引对齐并验证。

---

### P8. 导入队列稳定性：超时未中止、取消检查点、resize 无反馈

**现状**
- `withTimeout`（`V3.tsx:209-215`）只是 `Promise.race`，超时后 `readVideoInfo` 的底层解码/输入并未取消，仍可能在后台占用内存/解码器；`prepareMedia` 调用处 467-475 行只捕获并 `console.warn`，UI 无提示。
- 读封面失败后继续 `convert`（474-482 行），这是有意的降级，但用户看不到“封面/尺寸读取失败”。
- `conversion.onProgress` 中取消才 `await conversion.cancel()`（547-551 行）；若在转换开始阶段/长时间无 progress 事件时点取消，响应可能延迟；`convert` 的取消检查点只有 onProgress 和提取循环（585 行），没有在每个阶段入口统一检查（`prepareMedia` 入口有 455 行，但 `readVideoInfo` 期间取消要等它结束）。
- `resize`（806-814 行）串行 `await enqueue(() => convert(media))`，没有整体进度、没有取消入口、没有 busy 防重入；在队列里点击删除，如果任务尚未开始（`media.isConverting` 为 false）不会登记取消（P2）。
- 队列完全串行是刻意的（295 行注释：避免多个 WebCodecs 编码器抢 GPU），对稳定性有利，但长素材会阻塞后面的所有文件，用户只能逐个取消或等待；没有“当前/排队中”队列位置或预计剩余提示（只有 `stage: 排队中…`）。

**影响**
- 坏文件/异常容器超时后仍可能后台耗资源；长素材后排队等待时间长；取消/重转体验不完整。
- resize 后素材尺寸不一致可能导致导出按钮被禁用，但用户不知道进度。

**建议改法**
1. 可中止的超时：给 `readVideoInfo`/`Conversion` 传 `AbortSignal` 或在超时回调中 `conversion.cancel()`、关闭 `VideoSample`；若 mediabunny 当前接口不支持取消 `SampleSink`，至少在超时后阻止后续阶段并显式丢弃引用。
2. 每次 await 前后加取消/存在性检查（按 id）；准备阶段失败在卡片上显示可重试原因（封面失败不阻塞转码但标注）。
3. `resize` 增加整体进度（第 i/N 个）、取消按钮、队列去重与 busy 禁用；明确提示“转换使用点击时的目标分辨率”。
4. 可选：允许用户选择并发数（默认 1），但需先做 GPU/内存实测再开放；队列显示“正在处理 1 / 共 N”。

**成本 / 风险**
- 成本：S~M。
- 风险：低~中（依赖 mediabunny 取消能力；不支持的路径需避免留下未关闭的 decoder/sample）。

---

### P9. 旧版 v2 / scratch 的 ffmpeg.wasm：远程加载与内存峰值（非 V3 主路径）

**现状**
- `src/v2/V2.tsx:28-38` 从 `https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm` 动态加载 core/wasm；而 `package.json` 已依赖 `@ffmpeg/core@^0.12.10`，`public/` 下也有 `ffmpeg-core.js`、`ffmpeg-core.wasm`。离线/外网不稳定/COEP 下可能卡在“正在加载 ffmpeg…”。
- `src/v2/lib.ts:36-42` 每次转码都把输入写入 ffmpeg FS、执行 `exec`、读回 `Uint8Array`，WASM 线性内存与输出拷贝峰值高；但这是旧版编辑器（`/v2`）。
- `src/scratch/*` 是 Vite 实验入口（`ffmpeg_and_render.ts`、`ffmpeg_and_write.ts`、`convert2.ts` 等），用 `baseURL = ""` 加载 public 文件，不参与 V3 构建页面；V3 只从 `src/scratch/lib.ts` 引了 `x` 工具函数（`V3.tsx:25`）。
- 任务背景中提到的“ffmpeg.wasm 导出阶段内存峰值”在 V3 中不存在；V3 对应的是 P5 的 WebCodecs/mediabunny 包与 Buffer 峰值。

**影响**
- 只影响进入旧版 `/v2` 或运行 scratch 脚本的用户/开发者；但会误导对主编辑器的性能判断，也可能在离线环境让旧版不可用。

**建议改法**
- 在文档/界面明确 `/v2` 为旧版遗留；若要保留，把 ffmpeg core/wasm 改为从本地 `public/` 加载（版本与 JS API 需验证），补加载超时与错误提示。
- `scratch/` 脚本保持开发用途并加注释说明非 V3 运行路径，不必纳入本次性能改造。

**成本 / 风险**
- 成本：S。
- 风险：低（本地 core 0.12.10 与 `@ffmpeg/ffmpeg` 0.12.x 的路径/导出格式需验证）。

---

### P10. 零碎小项（低成本收尾）

| 项 | 现状 | 建议 | 成本 | 风险 |
|---|---|---|---|---|
| 健康检查不刷新 | `flowHealth` 只在挂载时查一次（`V3.tsx:320-329`） | 渲染前/窗口重新可见时刷新；成功后清除旧警告 | S | 低 |
| 卸载清理 | 组件卸载没有 revoke 所有 `media.url`/`poster`/`videoSrc`，也没有取消进行中任务 | `useEffect` cleanup 统一释放；卸载时标记取消 | S | 低 |
| VFR/时长显示 | 时长用 `pkts.length * pkts[0].duration`（`V3.tsx:1121`），预览用 `previewFrame * pkts[0].duration`（1181） | 用素材实际时间戳/总时长；VFR 时提示 | S | 低 |
| 时间线原地修改 | `updateTimeline` 直接 mutate `timeline` 与 clip（818-842 行），且按钮操作也 `timeline.splice`（1419 行等） | 改为按 id 不可变更新，配合 P6 | S/M | 低~中 |
| 渲染期直接改 DOM | `TimedVideo` 在 render 中写 `currentTime`（258 行） | 挪进 effect（P1） | S | 低 |
| 光流参数缓存 | 改参数/换源不重算（P2） | 加签名键 | S/M | 低~中 |

---

## 3. 推荐先做的 3~5 项（按顺序）

1. **P1（导出进度节流 + TimedVideo 移除渲染期副作用）**  
   成本低、立即降低导出/进度更新时的主线程长任务；实测 30 片段导出已有最大 229ms 长任务，是创作过程最直接的可感知卡顿。
2. **P2（按 id 取消/更新、修复陈旧对象与同名竞态、flow 缓存签名）**  
   这些是“偶发但会导致结果错误/白转码”的稳定性问题；改动集中在 V3.tsx 的状态键与回调，先修能显著降低用户困惑和返工。
3. **P3（导出/光流可取消 + 导出/重转互斥 + 仅上传未命中 flow 源）**  
   长导出/光流一旦发生，用户需要能中止；互斥避免导出和 resize 互抢；缓存前上传的调整直接减少二次光流渲染等待。
4. **P4 轻量版（beforeunload + localStorage 时间线草稿 + 全量 blob URL revoke/卸载清理）**  
   成本 S，立刻降低“误刷新全丢”和连续导出 blob 驻留风险；完整素材持久化（IndexedDB/OPFS）可单独立项，不必阻塞本轮。
5. **P5 的 S 项（内存估算/上限提示 + 输出帧数限制提示）+ P6 的 keyframes 缓存**  
   在不动整体预览交互的前提下，先把最容易被长素材放大的 O(n) 扫描和内存黑洞暴露给用户；P6 的共享预览改造可作为下一轮中等项目。

> 如果只能做两件事：先做 **P1 + P4 轻量版**（用户体验提升最快、风险最低）；如果目标是“敢让人长时间投入创作”，则 **P1 + P2 + P3 + P4** 一起排进下一迭代。

---

## 4. 附：本次实测文件与复现

- `experiments/ux-review/perf/sample_5s.mp4`、`sample_20s.mp4`：ffmpeg 生成的测试素材（不涉及仓库已有 sample）。
- `experiments/ux-review/perf/measure.py`：导入/时间线拖动/导出/刷新基础测量（输出 `measure.json`）。
- `experiments/ux-review/perf/timeline_scale.py`：30 片段拖动与导出长任务/DOM 变更（输出 `timeline_scale.json`）。
- `experiments/ux-review/perf/measure_memory.py`：强制 GC 下 5s/20s 导入/删除/两次导出堆内存（输出 `memory.json`）。
- 复现方式（需 Playwright + 本机 Chrome；脚本内 `executable_path` 按本机路径写死，其他机器需调整）：
  ```bash
  npx --no-install vite --host --port 5200 --strictPort
  python experiments/ux-review/perf/measure.py http://127.0.0.1:5200
  ```
- 实测服务器已在完成后关闭；未改动 `src/`、`flow_dmosh/`、`package.json`、`experiments/onnx-flow/`、`experiments/webgpu-flow/`，未触碰并行的 `UX_PROPOSAL.md`。
