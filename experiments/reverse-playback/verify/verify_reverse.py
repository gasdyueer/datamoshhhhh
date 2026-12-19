# -*- coding: utf-8 -*-
"""倒放（逆向时间）端到端验证。

运行前需要 dev server：npx --no-install vite --host --port 5199
覆盖：
  1. 节点卡片「倒放」开关存在、样式/aria 状态、区间与检查器方向提示；
  2. 源区间半开 [from, to) 语义、终点帧/最后一帧 clamp 与切换开关不破坏区间；
  3. 复制帧渲染正向 vs 倒放帧序、帧数对比；切开关后成片缓存失效需重渲染；
  4. 变速拉伸倒放帧数与逆序采样；
  5. 工程保存/加载包含 reverse；旧工程/旧草稿缺 reverse 字段默认正向；
  6. 光流：flowSignature 随 reverse 变化、UI 缓存失效/复用、真实 WebGPU
     小样本 onRawFrame 验证逆序帧输入（若 WebGPU 不可用则记录 skipped）。
"""
import base64
import copy
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
URL = "http://127.0.0.1:5199/v3"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
N_FRAMES = 10
GRAYS = [20 + 22 * i for i in range(N_FRAMES)]
VIDEO = HERE / "gray_frames_10fps05.mp4"
DRAFT_KEY = "datamoshhhhh:v3:draft:v1"

report = {
    "steps": [],
    "failed": [],
    "shots": [],
    "page_errors": [],
    "console_errors": [],
    "renders": [],
    "flow": {},
}


def check(name, cond, detail=""):
    if cond:
        report["steps"].append(f"PASS {name}")
    else:
        report["steps"].append(f"FAIL {name} {detail}")
        report["failed"].append(f"{name} {detail}")
        raise AssertionError(f"{name} {detail}")


def shot(page, name, full_page=True):
    page.wait_for_timeout(120)
    page.screenshot(path=str(HERE / name), full_page=full_page)
    report["shots"].append(name)


def make_video():
    td = tempfile.mkdtemp(prefix="datamosh-reverse-")
    raw = os.path.join(td, "frames.rgb")
    w, h = 320, 180
    with open(raw, "wb") as f:
        for g in GRAYS:
            f.write(bytes([g, g, g]) * (w * h))
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", "0.5",
        "-i", raw,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast",
        "-g", "1", "-bf", "0", "-crf", "12",
        str(VIDEO),
    ]
    subprocess.check_call(cmd)
    return td


def decode_indices(path):
    """把成片每个输出帧中心像素灰度映射回测试源帧号。"""
    out = subprocess.check_output(
        [
            "ffmpeg", "-v", "error", "-i", str(path),
            "-vf", "scale=1:1:flags=area",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ]
    )
    count = len(out) // 3
    vals = [sum(out[i * 3 : i * 3 + 3]) / 3.0 for i in range(count)]
    indices = []
    for v in vals:
        idx = min(range(N_FRAMES), key=lambda i: abs(v - GRAYS[i]))
        indices.append(idx)
    return indices, [round(v, 1) for v in vals]


def wait_render_done(page, version, timeout=120000):
    t0 = time.time()
    while time.time() - t0 < timeout / 1000:
        if page.locator(".output-node .result-card").count() > 0:
            title = page.locator(".result-title").inner_text()
            status = page.locator(".output-node").inner_text()
            if f"成片 v{version}" in title and "正在生成新版本" not in status:
                return
        if page.locator(".output-node .callout.err").count() > 0:
            raise AssertionError(page.locator(".output-node .callout.err").inner_text())
        page.wait_for_timeout(60)
    raise AssertionError(f"render timeout waiting v{version}")


def render_to(page, version, name):
    page.locator(".output-node .render-row button", has_text="渲染视频").click()
    wait_render_done(page, version)
    page.wait_for_timeout(150)
    with page.expect_download(timeout=15000) as dl:
        page.locator(".result-card a", has_text="下载视频").click()
    path = HERE / name
    dl.value.save_as(str(path))
    return path


def param(page_or_node, label_text):
    return page_or_node.locator(".param").filter(
        has=page_or_node.locator("label", has_text=label_text)
    ) or page_or_node.locator(".param").filter(has_text=label_text)


def main():
    td = make_video()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=CHROME,
                headless=True,
                args=[
                    "--enable-unsafe-webgpu",
                    "--ignore-gpu-blocklist",
                    "--disable-background-timer-throttling",
                    "--disable-renderer-backgrounding",
                    "--disable-backgrounding-occluded-windows",
                ],
            )
            ctx = browser.new_context(
                viewport={"width": 1440, "height": 1000},
                device_scale_factor=1,
                accept_downloads=True,
            )
            init_script = """
                (() => {
                  for (const k of ['showSaveFilePicker', 'showOpenFilePicker']) {
                    try { delete window[k]; } catch (e) {}
                    try { Object.defineProperty(window, k, { value: undefined, configurable: true }); } catch (e) {}
                  }
                })();
                """
            ctx.add_init_script(init_script)
            page = ctx.new_page()

            def on_console(msg):
                if msg.type == "error":
                    text = msg.text
                    if "502 (Bad Gateway)" in text or "Failed to load resource" in text:
                        return
                    if "VerifyEachNodeIsAssignedToAnEp" in text:
                        return
                    report["console_errors"].append(text)

            page.on("console", on_console)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page.on("dialog", lambda d: d.accept())

            # ---------- 0. 模型层：倒序/签名/终点帧语义 ----------
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(400)
            page.evaluate("localStorage.clear()")
            page.wait_for_timeout(100)
            unit = page.evaluate(
                """async () => {
                  const m = await import('/src/v3/model.ts');
                  const src = {
                    id: 's1', name: 'src.mp4', originalName: 'src.mp4', url: '', poster: '',
                    pkts: Array.from({length: 10}, () => ({ duration: 2 })),
                    keyframes: [0], isConverting: false, conversionProgress: 1,
                    conversionError: '', conversionErrorDetail: '', stage: '', started: true,
                    status: 'ready', frames: 10, width: 320, height: 180,
                    nativeWidth: 320, nativeHeight: 180,
                    file: { name: 'src.mp4', size: 1, lastModified: 1 },
                  };
                  const clip = {
                    id: 'c1', mediaId: 's1', effect: 'copy', from: 2, to: 6,
                    rate: 0.5, duration: 45, flowScale: 0.65, flowAnchor: 1,
                    flowWindow: 2, repeat: 1, keepKeys: false, reverse: false,
                  };
                  return {
                    copyFwd: m.moshers.copy(2, 6, false),
                    copyRev: m.moshers.copy(2, 6, true),
                    copyLast: m.moshers.copy(0, 10, true)[0],
                    copySingle: m.moshers.copy(9, 10, true),
                    stretchFwd: m.moshers.stretch(2, 6, 0.5, false),
                    stretchRev: m.moshers.stretch(2, 6, 0.5, true),
                    stretchLenSame:
                      m.moshers.stretch(2, 6, 0.5, true).length ===
                      m.moshers.stretch(2, 6, 0.5, false).length,
                    sigDiff:
                      m.flowSignature(clip, src, 320, 180) !==
                      m.flowSignature({...clip, reverse: true}, src, 320, 180),
                    timelineDiff:
                      m.timelineSignature(320, 180, [clip]) !==
                      m.timelineSignature(320, 180, [{...clip, reverse: true}]),
                    normKeep: m.normalizeClip({...clip, reverse: true}, 10),
                    normClamp: m.normalizeClip({...clip, reverse: true, from: 9, to: 99}, 10),
                    defaultRev: m.defaultClip({id: 's1', frames: 10}).reverse,
                  };
                }"""
            )
            check("copy 正向/倒序帧序列正确", unit["copyFwd"] == [2, 3, 4, 5] and unit["copyRev"] == [5, 4, 3, 2], str(unit))
            check("倒放可选取最后一帧且单帧不越界", unit["copyLast"] == 9 and unit["copySingle"] == [9], str(unit))
            check("stretch 倒放帧数与正序一致且按逆序序列采样",
                  unit["stretchLenSame"] and unit["stretchFwd"] == [2, 2, 3, 3, 4, 4, 5, 5]
                  and unit["stretchRev"] == [5, 5, 4, 4, 3, 3, 2, 2], str(unit))
            check("flowSignature / timelineSignature 纳入 reverse",
                  unit["sigDiff"] and unit["timelineDiff"], str(unit))
            check("normalizeClip 保留合法区间并 clamp 越界终点",
                  unit["normKeep"]["from"] == 2 and unit["normKeep"]["to"] == 6
                  and unit["normClamp"]["from"] == 9 and unit["normClamp"]["to"] == 10
                  and unit["normKeep"]["reverse"] is True, str(unit))
            check("defaultClip 默认正向 reverse=false", unit["defaultRev"] is False, str(unit))

            # ---------- 1. 导入测试素材（0.5fps，转换后每帧都是关键帧） ----------
            page.set_input_files('input[type="file"] >> nth=0', [str(VIDEO)])
            page.wait_for_selector(".media-card", timeout=10000)
            page.wait_for_timeout(150)
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.wait_for_timeout(200)
            page.locator(".media-card .btn.primary", has_text="接到链尾").click()
            page.wait_for_selector(".clip-node")
            page.wait_for_timeout(150)
            page.select_option("#resolutionSelect", "854x480")
            page.wait_for_timeout(250)
            if page.locator(".output-node .callout button", has_text="重新处理").count():
                page.locator(".output-node .callout button", has_text="重新处理").click()
                page.wait_for_selector(".media-card .badge.ok", timeout=60000)
                page.wait_for_timeout(300)
            node = page.locator(".clip-node").first
            node.click(position={"x": 380, "y": 28})
            page.wait_for_timeout(120)
            node.locator(".checkbox-field input").check()
            page.wait_for_timeout(120)

            toggle = node.locator(".reverse-toggle")
            check("节点区域存在「倒放」开关按钮", toggle.count() == 1 and "倒放" in toggle.inner_text())
            check("倒放按钮默认关闭且 aria-pressed=false",
                  toggle.get_attribute("aria-pressed") == "false"
                  and toggle.get_attribute("data-reverse") == "off"
                  and "开" not in toggle.inner_text())

            # 设置区间 [2, 6)
            def set_node_param(label, value):
                inp = node.locator(".param").filter(has_text=label).locator('input[type="number"]')
                inp.click()
                inp.fill(str(value))
                inp.blur()
                page.wait_for_timeout(100)
                return inp

            set_node_param("起点帧", 2)
            set_node_param("终点帧（不含）", 6)
            check("正向时标签为起点帧/终点帧（不含）",
                  "起点帧" in node.locator(".param-head label").nth(0).inner_text()
                  and "终点帧（不含）" in node.locator(".param-head label").nth(1).inner_text())
            check("正向区间摘要 [2, 6)",
                  "[2, 6)" in page.locator(".inspector-panel").inner_text()
                  and "正向（源 2 → 5）" in page.locator(".inspector-panel").inner_text())
            shot(page, "01-forward-before-render.png")

            # ---------- 2. 正向渲染 v1 ----------
            p1 = render_to(page, 1, "render_forward_2_6.mp4")
            idx1, vals1 = decode_indices(p1)
            report["renders"].append({"name": "forward[2,6)", "indices": idx1, "grays": vals1})
            check("正向复制帧 [2,6) 输出帧序为 2,3,4,5",
                  idx1 == [2, 3, 4, 5], f"{idx1} grays={vals1}")

            # ---------- 3. 切换倒放：UI、终点帧显示、缓存失效 ----------
            node.click(position={"x": 380, "y": 28})
            page.wait_for_timeout(120)
            toggle.click()
            page.wait_for_timeout(200)
            check("点击后倒放开启 aria-pressed/data-reverse/样式",
                  toggle.get_attribute("aria-pressed") == "true"
                  and toggle.get_attribute("data-reverse") == "on"
                  and "active" in (toggle.get_attribute("class") or "")
                  and "开" in toggle.inner_text())
            labels_rev = node.locator(".param-head label").all_inner_texts()
            check("倒放后起点/终点标签随方向变化且仍含终点帧（不含）",
                  any("倒放末帧" in x for x in labels_rev)
                  and any("终点帧（不含" in x for x in labels_rev)
                  and any("倒放首帧+1" in x for x in labels_rev), str(labels_rev))
            check("倒放后区间条标明源帧倒序方向 5 → 2",
                  "倒放 5 → 2" in node.locator(".mini-range-labels").inner_text()
                  and "倒放输出：源帧 5 → 2" in node.locator(".reverse-info").inner_text())
            insp_text = page.locator(".inspector-panel").inner_text()
            check("检查器同步倒放方向与首帧预览",
                  "播放方向" in insp_text and "倒放（源 5 → 2）" in insp_text
                  and "倒放首帧 · 源帧 5" in insp_text)
            check("切换倒放不破坏合法区间（from/to 仍为 2/6）",
                  node.locator(".param").filter(has_text="起点帧").locator('input[type="number"]').input_value() == "2"
                  and node.locator(".param").filter(has_text="终点帧").locator('input[type="number"]').input_value() == "6")
            check("切换倒放后旧成片标记缓存失效",
                  "时间线已改动" in page.locator(".output-node .result-card").inner_text())
            shot(page, "02-reverse-on-stale.png")

            # ---------- 4. 倒放渲染 v2：帧数一致、帧序反转 ----------
            p2 = render_to(page, 2, "render_reverse_2_6.mp4")
            idx2, vals2 = decode_indices(p2)
            report["renders"].append({"name": "reverse[2,6)", "indices": idx2, "grays": vals2})
            check("倒放复制帧 [2,6) 帧数一致且帧序反转为 5,4,3,2",
                  len(idx2) == len(idx1) and idx2 == [5, 4, 3, 2],
                  f"{idx2} grays={vals2}")
            check("倒放与正向成片内容确实不同",
                  p1.read_bytes() != p2.read_bytes())

            # ---------- 5. 终点帧 clamp + 选到最后一帧 ----------
            node.click(position={"x": 380, "y": 28})
            page.wait_for_timeout(120)
            to_input = set_node_param("终点帧（不含）", 999)
            check("倒放下终点帧越界仍 clamp 到素材总帧数 10",
                  to_input.input_value() == str(N_FRAMES)
                  and to_input.get_attribute("max") == str(N_FRAMES)
                  and "已调整到 10" in node.locator(".param").filter(has_text="终点帧").inner_text())
            check("终点帧=10 时倒放首帧显示源帧 9（最后一帧）",
                  "倒放 9 → 2" in node.locator(".mini-range-labels").inner_text()
                  and "倒放（源 9 → 2）" in page.locator(".inspector-panel").inner_text())
            from_input = set_node_param("起点帧", 999)
            check("倒放下起点帧上限仍为 frames-1=9", from_input.input_value() == "9" and from_input.get_attribute("max") == "9")
            set_node_param("起点帧", 2)
            to_input = set_node_param("终点帧（不含）", N_FRAMES)
            shot(page, "03-reverse-endpoint-last-frame.png")

            toggle.click()
            page.wait_for_timeout(120)
            toggle.click()
            page.wait_for_timeout(120)
            check("正/倒放来回切换后合法区间 [2,10) 保持不变",
                  node.locator(".param").filter(has_text="起点帧").locator('input[type="number"]').input_value() == "2"
                  and node.locator(".param").filter(has_text="终点帧").locator('input[type="number"]').input_value() == str(N_FRAMES)
                  and toggle.get_attribute("aria-pressed") == "true")

            p3 = render_to(page, 3, "render_reverse_2_10.mp4")
            idx3, vals3 = decode_indices(p3)
            report["renders"].append({"name": "reverse[2,10)", "indices": idx3, "grays": vals3})
            check("倒放 [2,10) 输出 9,8,7,6,5,4,3,2（含最后一帧 9）",
                  idx3 == [9, 8, 7, 6, 5, 4, 3, 2], f"{idx3} grays={vals3}")

            # ---------- 6. 变速拉伸倒放 ----------
            node.locator(".effect-chip", has_text="变速拉伸").click()
            page.wait_for_timeout(150)
            set_node_param("起点帧", 2)
            set_node_param("终点帧（不含）", 6)
            rate_input = node.locator(".param").filter(has_text="变速倍率").locator('input[type="number"]')
            rate_input.click()
            rate_input.fill("0.5")
            rate_input.press("Enter")
            page.wait_for_timeout(120)
            p4 = render_to(page, 4, "render_reverse_stretch.mp4")
            idx4, vals4 = decode_indices(p4)
            report["renders"].append({"name": "reverse-stretch[2,6)@0.5", "indices": idx4, "grays": vals4})
            check("变速拉伸倒放帧数 8 且按逆序序列采样 5,5,4,4,3,3,2,2",
                  idx4 == [5, 5, 4, 4, 3, 3, 2, 2], f"{idx4} grays={vals4}")

            # ---------- 7. 工程保存 / 加载 / 旧工程缺字段兼容 ----------
            # 改回复制帧，保留倒放，保存工程
            node.locator(".effect-chip", has_text="复制帧").click()
            page.wait_for_timeout(150)
            set_node_param("起点帧", 2)
            set_node_param("终点帧（不含）", 6)
            with page.expect_download(timeout=15000) as dl:
                page.locator(".project-actions button", has_text="保存").click()
            saved_path = HERE / "reverse_project.dmproj.json"
            dl.value.save_as(str(saved_path))
            page.wait_for_timeout(250)
            saved = json.loads(saved_path.read_text(encoding="utf-8"))
            check("工程文件 schemaVersion 保持 1 且 clip 包含 reverse=true",
                  saved.get("schemaVersion") == 1
                  and saved["project"]["clips"][0].get("reverse") is True
                  and saved["project"]["clips"][0]["from"] == 2
                  and saved["project"]["clips"][0]["to"] == 6, str(saved["project"]["clips"][0]))

            def open_project_file(page, path):
                dirty = page.locator(".save-chip").get_attribute("data-save-state") == "dirty"
                if dirty:
                    page.locator(".project-actions button", has_text="打开").click()
                    page.wait_for_selector(".modal")
                    with page.expect_file_chooser() as fc:
                        page.locator(".modal button", has_text="继续打开").click()
                    fc.value.set_files(str(path))
                else:
                    with page.expect_file_chooser() as fc:
                        page.locator(".project-actions button", has_text="打开").click()
                    fc.value.set_files(str(path))
                page.wait_for_timeout(500)

            # 旧工程：删掉 reverse 字段，重新打开应默认正向
            old = copy.deepcopy(saved)
            old["project"]["clips"][0].pop("reverse", None)
            old_path = HERE / "old_project_no_reverse.dmproj.json"
            old_path.write_text(json.dumps(old, ensure_ascii=False, indent=2), encoding="utf-8")
            # 触发 dirty 后再打开走确认弹窗
            node.locator(".reverse-toggle").click()
            page.wait_for_timeout(150)
            open_project_file(page, old_path)
            node = page.locator(".clip-node").first
            check("旧工程缺 reverse 字段可加载并默认正向",
                  node.count() == 1
                  and node.locator(".reverse-toggle").get_attribute("aria-pressed") == "false"
                  and "终点帧（不含）" in node.locator(".param-head label").nth(1).inner_text()
                  and "起点帧（倒放末帧）" not in node.locator(".param-head label").nth(0).inner_text())

            # 加载刚才带 reverse=true 的工程，状态恢复
            open_project_file(page, saved_path)
            node = page.locator(".clip-node").first
            check("工程加载恢复 reverse=true 与倒放 UI",
                  node.locator(".reverse-toggle").get_attribute("aria-pressed") == "true"
                  and "倒放 5 → 2" in node.locator(".mini-range-labels").inner_text())

            # 旧草稿：写入不含 reverse 字段的草稿并刷新
            old_draft = copy.deepcopy(saved)
            old_draft["project"]["clips"][0].pop("reverse", None)
            page.evaluate(
                """([key, raw]) => {
                  localStorage.clear();
                  localStorage.setItem(key, raw);
                }""",
                [DRAFT_KEY, json.dumps(old_draft, ensure_ascii=False)],
            )
            # 用新页面读取注入的旧草稿（避免当前页面 beforeunload 回写覆盖）
            old_draft_page = ctx.new_page()
            old_draft_page.on("console", on_console)
            old_draft_page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            old_draft_page.on("dialog", lambda d: d.accept())
            old_draft_page.goto(URL, wait_until="domcontentloaded")
            old_draft_page.wait_for_timeout(900)
            old_node = old_draft_page.locator(".clip-node").first
            draft_ok = (
                old_node.count() == 1
                and old_node.locator(".reverse-toggle").get_attribute("aria-pressed") == "false"
            )
            check("旧草稿缺 reverse 字段恢复后默认正向", draft_ok,
                  f"count={old_node.count()} aria={old_node.locator('.reverse-toggle').get_attribute('aria-pressed') if old_node.count() else None} labels={old_node.locator('.param-head label').all_inner_texts() if old_node.count() else []}")
            old_draft_page.bring_to_front()
            old_draft_page.wait_for_timeout(150)
            shot(old_draft_page, "04-old-draft-default-forward.png")

            # ---------- 8. 光流：签名 + 真实 WebGPU 逆序帧输入 + UI 缓存 ----------
            flow_ctx = browser.new_context(
                viewport={"width": 1440, "height": 1000},
                device_scale_factor=1,
                accept_downloads=True,
            )
            flow_ctx.add_init_script(init_script)
            flow_page = flow_ctx.new_page()
            flow_page.on("console", on_console)
            flow_page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            flow_page.on("dialog", lambda d: d.accept())
            flow_page.goto(URL, wait_until="domcontentloaded")
            flow_page.wait_for_timeout(400)
            flow_page.evaluate("localStorage.clear()")
            flow_page.wait_for_timeout(100)

            video_b64 = base64.b64encode(VIDEO.read_bytes()).decode("ascii")
            flow_input = flow_page.evaluate(
                """async ([b64]) => {
                  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
                  const file = new File([bytes], 'gray_frames.mp4', { type: 'video/mp4' });
                  const eng = await import('/src/v3/flow/engine.ts');
                  const mapGray = (rgba, w, h) => {
                    const px = rgba[(Math.floor(h / 2) * w + Math.floor(w / 2))];
                    const r = px & 255, g = (px >> 8) & 255, b = (px >> 16) & 255;
                    return (r + g + b) / 3;
                  };
                  const run = async (reverse) => {
                    const grays = [];
                    const blob = await eng.runFlowDatamoshLocal({
                      file, inFrame: 2, outFrame: 6, reverse,
                      width: 160, height: 90, fps: 30,
                      warpScale: 0, anchor: 0, window: 1,
                      fill: 1, keepContent: 0,
                    }, {
                      onRawFrame: (i, rgba, w, h) => { grays.push(mapGray(rgba, w, h)); },
                    });
                    return { grays, bytes: blob.size };
                  };
                  try {
                    const fwd = await run(false);
                    const rev = await run(true);
                    return { ok: true, fwd, rev };
                  } catch (e) {
                    return { ok: false, error: String(e && e.message || e), detail: String(e && e.detail || '') };
                  }
                }""",
                [video_b64],
            )
            def map_grays_to_indices(vals):
                return [min(range(N_FRAMES), key=lambda i: abs(v - GRAYS[i])) for v in vals]
            if flow_input.get("ok"):
                fwd_idx = map_grays_to_indices(flow_input["fwd"]["grays"])
                rev_idx = map_grays_to_indices(flow_input["rev"]["grays"])
                report["flow"]["engine_forward"] = {"indices": fwd_idx, "grays": flow_input["fwd"]["grays"]}
                report["flow"]["engine_reverse"] = {"indices": rev_idx, "grays": flow_input["rev"]["grays"]}
                check("光流引擎真实 WebGPU：正向输入帧序为 2,3,4,5",
                      fwd_idx == [2, 3, 4, 5], f"{fwd_idx} {flow_input['fwd']}")
                check("光流引擎真实 WebGPU：倒放输入帧序为 5,4,3,2",
                      rev_idx == [5, 4, 3, 2], f"{rev_idx} {flow_input['rev']}")
            else:
                report["flow"]["engine_skipped"] = flow_input
                report["steps"].append(f"SKIP 光流引擎真跑 WebGPU 不可用：{flow_input}")
                check("flowSignature 已纳入 reverse（WebGPU 不可用时的回退验证）",
                      unit["sigDiff"] and unit["timelineDiff"])

            # UI 光流缓存签名与倒放产物
            flow_page.wait_for_timeout(300)
            flow_page.set_input_files('input[type="file"] >> nth=0', [str(VIDEO)])
            flow_page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            flow_page.wait_for_timeout(200)
            flow_page.locator(".media-card .btn.primary", has_text="接到链尾").click()
            flow_page.wait_for_selector(".clip-node")
            flow_page.wait_for_timeout(150)
            flow_page.select_option("#resolutionSelect", "854x480")
            flow_page.wait_for_timeout(250)
            if flow_page.locator(".output-node .callout button", has_text="重新处理").count():
                flow_page.locator(".output-node .callout button", has_text="重新处理").click()
                flow_page.wait_for_selector(".media-card .badge.ok", timeout=60000)
                flow_page.wait_for_timeout(300)
            fn = flow_page.locator(".clip-node").first
            fn.click(position={"x": 380, "y": 28})
            fn.locator(".effect-chip", has_text="光流推移").click()
            flow_page.wait_for_timeout(150)
            flow_ready = flow_page.locator(".flow-pill.up").count() == 1
            # 区间 [2, 6)，时窗 1，倒放
            def set_flow_param(label, value):
                inp = fn.locator(".param").filter(has_text=label).locator('input[type="number"]')
                inp.click(); inp.fill(str(value)); inp.blur()
                flow_page.wait_for_timeout(100)
            set_flow_param("起点帧", 2)
            set_flow_param("终点帧（不含）", 6)
            set_flow_param("时窗", 1)
            fn.locator(".reverse-toggle").click()
            flow_page.wait_for_timeout(150)
            check("光流片段节点显示倒放方向与计算帧数提示",
                  "倒放 5 → 2" in fn.locator(".mini-range-labels").inner_text()
                  and "倒放" in fn.locator(".node-foot").inner_text())
            if flow_ready:
                flow_page.locator(".output-node .render-row button", has_text="渲染视频").click()
                wait_render_done(flow_page, 1, timeout=180000)
                flow_page.wait_for_timeout(250)
                gen_rev = flow_page.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
                gen_name_rev = flow_page.locator(".media-card:has(.media-gen)").inner_text()
                report["flow"]["ui_reverse_gen"] = {"id": gen_rev, "name": gen_name_rev[:120]}
                check("光流倒放渲染成功并生成带「倒放」标记的中间产物",
                      flow_page.locator(".result-card").count() == 1
                      and flow_page.locator(".media-gen").count() == 1
                      and "倒放" in gen_name_rev, gen_name_rev[:160])
                shot(flow_page, "05-flow-reverse-rendered.png")

                # 同参数重渲 -> 命中倒放缓存
                flow_page.locator(".output-node .render-row button", has_text="渲染视频").click()
                wait_render_done(flow_page, 2, timeout=120000)
                flow_page.wait_for_timeout(200)
                gen_rev2 = flow_page.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
                check("光流倒放缓存签名命中：同参数重渲复用同一中间产物",
                      gen_rev2 == gen_rev, f"{gen_rev} -> {gen_rev2}")

                # 切回正向 -> 缓存签名失效，重新生成新产物
                fn.locator(".reverse-toggle").click()
                flow_page.wait_for_timeout(150)
                flow_page.locator(".output-node .render-row button", has_text="渲染视频").click()
                wait_render_done(flow_page, 3, timeout=180000)
                flow_page.wait_for_timeout(250)
                gen_fwd = flow_page.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
                gen_name_fwd = flow_page.locator(".media-card:has(.media-gen)").inner_text()
                report["flow"]["ui_forward_gen"] = {"id": gen_fwd, "name": gen_name_fwd[:120]}
                check("切换倒放后光流缓存失效并生成正向新产物",
                      gen_fwd != gen_rev and "倒放" not in gen_name_fwd,
                      f"{gen_rev} -> {gen_fwd}")
                shot(flow_page, "06-flow-forward-rendered.png")
            else:
                report["flow"]["ui_skipped"] = "flow-pill not up"
                report["steps"].append("SKIP WebGPU 光流 UI 渲染不可用（浏览器无 adapter）")
            flow_page.close()
            flow_ctx.close()

            check("无 pageerror", len(report["page_errors"]) == 0, str(report["page_errors"]))
            check("无非预期控制台错误", len(report["console_errors"]) == 0, str(report["console_errors"])[:400])
            browser.close()
    finally:
        import shutil
        shutil.rmtree(td, ignore_errors=True)

    report["ok"] = len(report["failed"]) == 0
    (HERE / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps({
        "ok": report["ok"],
        "steps": len(report["steps"]),
        "failed": report["failed"],
        "renders": [r["indices"] for r in report["renders"]],
        "flow": report.get("flow", {}),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
