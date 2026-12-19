# -*- coding: utf-8 -*-
"""Phase 1 MVP 自动走查：节点式 datamosh 编辑器（真实浏览器，Playwright + 本机 Chrome）。

运行前需要 dev server：npx --no-install vite --host --port 5199
"""
import json
import os
import shutil
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
SHOTS = HERE
URL = "http://127.0.0.1:5199/v3"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
NORMAL = str(ROOT / "experiments/ux-review/perf/sample_5s.mp4")

report = {
    "steps": [],
    "shots": [],
    "page_errors": [],
    "console_errors": [],
    "console_errors_expected_offline_health": [],
    "beforeunload_dialogs": 0,
    "flow_payloads": [],
    "failed": [],
}


def shot(page, name, full_page=True):
    page.wait_for_timeout(120)
    page.screenshot(path=str(SHOTS / name), full_page=full_page)
    report["shots"].append(name)


def check(name, cond, detail=""):
    if cond:
        report["steps"].append(f"PASS {name}")
    else:
        report["steps"].append(f"FAIL {name} {detail}")
        report["failed"].append(f"{name} {detail}")
        raise AssertionError(f"{name} {detail}")


def main():
    td = tempfile.mkdtemp(prefix="datamosh-mvp-")
    bad = os.path.join(td, "坏文件_损坏.mp4")
    with open(bad, "wb") as f:
        f.write(b"this is not a video file")
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
            page = ctx.new_page()
            # 本页模拟不支持 WebGPU 的浏览器，继续覆盖光流阻断/降级路径
            page.add_init_script("""(() => {
              try { Object.defineProperty(Navigator.prototype, 'gpu', { get() { return undefined; }, configurable: true }); } catch (e) {}
              try { Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true }); } catch (e) {}
            })();""")

            def on_console(msg):
                if msg.type == "error":
                    text = msg.text
                    if "502 (Bad Gateway)" in text or "Failed to load resource" in text:
                        report["console_errors_expected_offline_health"].append(text)
                    else:
                        report["console_errors"].append(text)

            def on_dialog(d):
                if d.type == "beforeunload":
                    report["beforeunload_dialogs"] += 1
                d.accept()

            page.on("console", on_console)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page.on("dialog", on_dialog)

            # ---------- 1. 空态 ----------
            page.goto(URL, wait_until="networkidle")
            page.evaluate("localStorage.clear()")
            page.reload(wait_until="networkidle")
            page.wait_for_timeout(400)
            body_text = page.locator("body").inner_text()
            check("空态三步引导", page.locator(".empty-card .steps .step").count() == 3)
            check("空态无 Error:/HTTP 502 文案", "Error:" not in body_text and "HTTP 502" not in body_text, body_text[:120])
            check("空态光流胶囊非红字", page.locator(".flow-pill.down").count() == 1)
            shot(page, "01-empty.png")

            # ---------- 2. 导入（含坏文件） ----------
            page.set_input_files('input[type="file"] >> nth=0', [NORMAL, bad])
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.wait_for_selector(".media-card.is-error", timeout=60000)
            page.wait_for_timeout(200)
            check("导入 1 正常 + 1 坏文件均出卡", page.locator(".media-card").count() == 2)
            check("坏素材只标记不可用", page.locator(".media-card.is-error").count() == 1)
            normal_card = page.locator(".media-card").filter(has_text="sample_5s.mp4")
            bad_card = page.locator(".media-card.is-error")
            check("坏素材不阻塞好素材接到链尾", normal_card.locator(".btn.primary", has_text="接到链尾").is_enabled())
            check("坏素材自身没有添加按钮", bad_card.locator("button", has_text="接到链尾").count() == 0)
            bad_text = bad_card.inner_text()
            check("坏素材错误文案为中文且无 Error: 前缀", "Error:" not in bad_text and ("无法识别" in bad_text or "转换失败" in bad_text), bad_text)
            shot(page, "02-import-ready-and-error.png")

            # ---------- 3. 链：添加 / 插入 / 排序 / 复制 ----------
            normal_card.locator(".btn.primary", has_text="接到链尾").click()
            page.wait_for_selector(".clip-node")
            check("接到链尾添加第一个片段", page.locator(".clip-node").count() == 1)

            page.locator(".conn-insert").first.click()  # 连接线上「在此插入」
            page.wait_for_timeout(150)
            check("连接线插入片段", page.locator(".clip-node").count() == 2)

            normal_card.locator("button", has_text="插入所选后").click()
            page.wait_for_timeout(150)
            check("素材卡插入所选后", page.locator(".clip-node").count() == 3)

            ids_before = page.locator(".clip-node").evaluate_all("els => els.map(e => e.dataset.clipId)")
            last_node = page.locator(".clip-node").nth(2)
            last_node.locator('button[aria-label="上移片段"]').click()
            page.wait_for_timeout(120)
            ids_after = page.locator(".clip-node").evaluate_all("els => els.map(e => e.dataset.clipId)")
            check("↑ 上移排序生效", ids_after[1] == ids_before[2] and ids_after[2] == ids_before[1], f"{ids_before} -> {ids_after}")
            last_node = page.locator(".clip-node").nth(1)
            last_node.locator('button[aria-label="下移片段"]').click()
            page.wait_for_timeout(120)
            ids_after2 = page.locator(".clip-node").evaluate_all("els => els.map(e => e.dataset.clipId)")
            check("↓ 下移排序恢复", ids_after2 == ids_before, f"{ids_after2}")
            check("成片总时长已显示", "秒" in page.locator(".output-node .total-time").inner_text())
            shot(page, "03-node-chain.png")

            # ---------- 4. 效果 / 参数边界 / clamp ----------
            first = page.locator(".clip-node").first
            first.click(position={"x": 380, "y": 28})
            page.wait_for_timeout(120)
            check("点击卡片选中并出现在检查器", "片段 1" in page.locator(".inspector-panel").inner_text())

            first.locator(".effect-chip", has_text="滞留帧").click()
            page.wait_for_timeout(150)
            param_rows = first.locator(".param")
            labels = param_rows.locator(".param-head label").all_inner_texts()
            check("滞留帧默认冻结帧数 45", labels[1] == "冻结帧数" and param_rows.nth(1).locator('input[type="number"]').input_value() == "45", str(labels))
            dur_num = param_rows.nth(1).locator('input[type="number"]')
            dur_num.click()
            dur_num.fill("999")
            dur_num.blur()
            page.wait_for_timeout(120)
            check("滞留帧越界输入 clamp 到 300 并提示", dur_num.input_value() == "300" and "已调整到 300" in param_rows.nth(1).inner_text())
            check("越界参数块高亮", param_rows.nth(1).get_attribute("class").find("is-clamped") >= 0)

            # 半开区间 to 上限 = frames
            first.locator(".effect-chip", has_text="复制帧").click()
            page.wait_for_timeout(150)
            labels2 = first.locator(".param-head label").all_inner_texts()
            check("复制帧 to 文案为终点帧（不含）", any("终点帧（不含）" in x for x in labels2), str(labels2))
            to_param = first.locator(".param").filter(has=page.locator('label', has_text="终点帧（不含）"))
            to_input = to_param.locator('input[type="number"]')
            max_attr = to_input.get_attribute("max")
            check("to 上限等于素材总帧数 150", max_attr == "150", f"max={max_attr}")
            to_input.click()
            to_input.fill("999")
            to_input.blur()
            page.wait_for_timeout(120)
            check("to 越界 clamp 到 150 并提示", to_input.input_value() == "150" and "已调整到 150" in to_param.inner_text())
            shot(page, "04-param-clamp.png")

            # ---------- 5. 光流离线提示 / 三处一致 / 降级 ----------
            first.locator(".effect-chip", has_text="光流推移").click()
            page.wait_for_timeout(200)
            check("flow 片段节点内出现阻断提示", page.locator(".clip-node .callout.warn").count() == 1)
            check("检查器出现阻断提示", page.locator(".inspector-panel .callout.warn").count() == 1)
            check("输出节点出现阻断提示", page.locator(".output-node .callout.warn").count() >= 1)
            render_btn = page.locator(".output-node .render-row button", has_text="渲染视频")
            check("光流离线时渲染按钮被阻断", render_btn.is_disabled())
            check("阻断旁写明原因", "光流" in page.locator(".output-node .render-row .hint").inner_text())
            shot(page, "05-flow-offline.png")

            page.locator(".flow-pill").click()
            page.wait_for_timeout(200)
            pop_text = page.locator(".popover").inner_text()
            check("光流弹层说明 WebGPU 要求与重新检测", "WebGPU" in pop_text and "重新检测" in pop_text, pop_text[:200])
            shot(page, "06-flow-popover.png")
            page.locator(".flow-pill").click()

            first.locator(".callout.warn button", has_text="先改成滞留帧").click()
            page.wait_for_timeout(150)
            check("一键降级为滞留帧", page.locator(".clip-node").first.locator(".effect-chip.active").inner_text().strip() == "滞留帧")
            check("降级后可渲染", page.locator(".output-node .render-row button", has_text="渲染视频").is_enabled())

            # ---------- 6. 真实渲染（滞留帧）+ 取消/保留旧成片 ----------
            # 把冻结帧设为 30（非关键帧，按既有 keyframe 过滤规则会得到 45 帧左右）
            glide_from = first.locator(".param").nth(0).locator('input[type="number"]')
            glide_from.click()
            glide_from.fill("30")
            glide_from.press("Enter")
            page.wait_for_timeout(150)
            # 第二、三个片段改成较小的复制区间，避免太长
            for idx in (1, 2):
                node = page.locator(".clip-node").nth(idx)
                node.locator(".effect-chip", has_text="复制帧").click()
                page.wait_for_timeout(100)
                to_i = node.locator(".param").filter(has=page.locator('label', has_text="终点帧（不含）")).locator('input[type="number"]')
                to_i.click()
                to_i.fill("60")
                to_i.press("Enter")
                page.wait_for_timeout(100)
            page.locator(".output-node .render-row button", has_text="渲染视频").click()
            page.wait_for_selector(".output-node .result-card", timeout=60000)
            page.wait_for_timeout(250)
            result_text = page.locator(".output-node .result-card").inner_text()
            check("滞留帧 + 复制帧真实渲染成功", "成片 v1" in result_text and "帧" in result_text, result_text[:160])
            check("成片有下载链接", page.locator(".result-card a", has_text="下载视频").count() == 1)
            meta_parts = page.locator(".result-meta").inner_text()
            report["first_render_meta"] = meta_parts
            shot(page, "07-rendered.png")

            # 把重复调大、复制区间拉回全段，让渲染足够长以便点取消；取消后旧成片仍保留
            for idx in (0, 1, 2):
                node = page.locator(".clip-node").nth(idx)
                if idx in (1, 2):
                    to_fix = node.locator(".param").filter(has=page.locator('label', has_text="终点帧（不含）")).locator('input[type="number"]')
                    to_fix.click()
                    to_fix.fill("150")
                    to_fix.press("Enter")
                    page.wait_for_timeout(80)
                rep = node.locator(".param").filter(has=page.locator('label', has_text="整段重复")).locator('input[type="number"]')
                rep.click()
                rep.fill("10")
                rep.press("Enter")
                page.wait_for_timeout(80)
            page.locator(".output-node .render-row button", has_text="渲染视频").click()
            page.wait_for_selector("[data-render-progress] button", timeout=15000)
            page.locator("[data-render-progress] button", has_text="取消渲染").click()
            page.wait_for_function("document.querySelector('.output-node .output-body')?.innerText.includes('已取消渲染')", timeout=20000)
            page.wait_for_timeout(200)
            check("取消渲染后状态提示", "已取消渲染" in page.locator(".output-node .output-body").inner_text())
            check("取消后保留旧成片 v1", page.locator(".result-card").count() == 1 and "成片 v1" in page.locator(".result-card").inner_text())
            check("取消后旧成片仍可下载", page.locator(".result-card a", has_text="下载视频").count() == 1)
            shot(page, "09-cancel-retained-old-result.png")

            # 再渲染一次，截取渲染中进度（视口截图更快）；完成后或取消都清理掉
            page.locator(".output-node .render-row button", has_text="渲染视频").click()
            page.wait_for_selector("[data-render-progress]", timeout=15000)
            page.screenshot(path=str(SHOTS / "08-rendering.png"), full_page=False)
            report["shots"].append("08-rendering.png")
            cancel_now = page.locator("[data-render-progress] button", has_text="取消渲染")
            if cancel_now.count():
                try:
                    cancel_now.click(timeout=2000)
                except Exception:
                    pass
            page.wait_for_function("!document.querySelector('[data-render-progress]')", timeout=30000)
            page.wait_for_timeout(200)

            # ---------- 7. 分辨率不一致一键重新处理 ----------
            page.select_option("#resolutionSelect", "854x480")
            page.wait_for_timeout(250)
            out_text = page.locator(".output-node .output-body").inner_text()
            check("分辨率不一致输出节点提示", "尺寸与导出分辨率不一致" in out_text and "重新处理" in out_text)
            check("素材卡标记需重新处理", page.locator(".media-card .badge.warn", has_text="需重新处理").count() == 1)
            check("尺寸不一致时禁用渲染", page.locator(".output-node .render-row button", has_text="渲染视频").is_disabled())
            shot(page, "10-resolution-mismatch.png")
            page.locator(".output-node .callout button", has_text="重新处理").click()
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.wait_for_timeout(300)
            check("一键重新处理后素材恢复可用", "854×480" in page.locator(".media-card").filter(has_text="sample_5s.mp4").inner_text())
            check("重新处理后渲染可用", "光流" not in page.locator(".output-node .render-row .hint").inner_text() and page.locator(".output-node .render-row button", has_text="渲染视频").is_enabled())

            # ---------- 8. 删除被引用素材确认 ----------
            page.locator(".media-card").filter(has_text="sample_5s.mp4").locator("button", has_text="删除").click()
            page.wait_for_selector(".modal")
            modal_text = page.locator(".modal").inner_text()
            check("删除被引用素材弹确认框", "正被链上的 3 个片段使用" in modal_text, modal_text)
            shot(page, "11-delete-source-confirm.png")
            page.locator(".modal button", has_text="取消").click()
            page.wait_for_timeout(100)
            check("取消删除后素材和片段仍在", page.locator(".media-card").filter(has_text="sample_5s.mp4").count() == 1 and page.locator(".clip-node").count() == 3)

            # ---------- 9. 刷新草稿恢复 + 重新绑定 ----------
            page.wait_for_timeout(800)
            draft_raw = page.evaluate("localStorage.getItem('datamoshhhhh:v3:draft:v1')")
            check("草稿写入 localStorage", bool(draft_raw) and '"clips"' in draft_raw)
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(1000)
            check("刷新时触发 beforeunload 提醒", report["beforeunload_dialogs"] >= 1)
            banner = page.locator(".draft-banner")
            check("刷新后恢复草稿并有提示", banner.count() == 1 and "已恢复上次草稿" in banner.inner_text())
            check("刷新后保留 1 素材 3 片段", page.locator(".media-card").count() == 1 and page.locator(".clip-node").count() == 3)
            check("刷新后素材等待重新绑定", page.locator(".media-card .badge.warn", has_text="需重新绑定").count() == 1)
            check("未重新绑定时阻断渲染", page.locator(".output-node .render-row button", has_text="渲染视频").is_disabled())
            shot(page, "12-draft-restored.png")

            with page.expect_file_chooser() as fc:
                page.locator(".draft-banner button", has_text="重新绑定文件").click()
            fc.value.set_files([NORMAL])
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.wait_for_timeout(400)
            check("重新绑定后素材就绪", page.locator(".media-card .badge.ok").count() == 1)
            check("重新绑定后片段保持", page.locator(".clip-node").count() == 3)
            check("重新绑定后可渲染", page.locator(".output-node .render-row button", has_text="渲染视频").is_enabled())
            shot(page, "13-draft-rebound.png")

            # 确认删除被引用素材（真正确认）
            page.locator(".media-card button", has_text="删除").click()
            page.wait_for_selector(".modal")
            page.locator(".modal button", has_text="删除素材和 3 个片段").click()
            page.wait_for_timeout(250)
            check("确认删除后素材与引用片段一起移除", page.locator(".media-card").count() == 0 and page.locator(".clip-node").count() == 0)

            # ---------- 10. 草稿损坏时明确告知 ----------
            if page.locator("button", has_text="清空项目").count():
                page.locator("button", has_text="清空项目").click()
                page.wait_for_selector(".modal")
                page.locator(".modal button", has_text="清空项目").click()
                page.wait_for_timeout(200)
            page.evaluate("localStorage.setItem('datamoshhhhh:v3:draft:v1', '{broken json')")
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(600)
            corrupt = page.locator(".draft-banner.corrupt")
            check("草稿损坏时明确告知无法恢复", corrupt.count() == 1 and "已损坏，无法恢复" in corrupt.inner_text())
            shot(page, "14-draft-corrupt.png")

            # ---------- 11. 光流后端（mock 在线）：payload 半开区间 + 缓存签名 ----------
            page2 = ctx.new_page()
            page2.on("console", on_console)
            page2.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page2.goto(URL, wait_until="networkidle")
            page2.evaluate("localStorage.clear()")
            page2.reload(wait_until="networkidle")
            page2.wait_for_timeout(400)
            page2.wait_for_selector(".flow-pill.up", timeout=15000)
            page2.set_input_files('input[type="file"] >> nth=0', [NORMAL])
            page2.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page2.locator(".media-card .btn.primary", has_text="接到链尾").first.click()
            page2.wait_for_selector(".clip-node")
            page2.locator(".clip-node .effect-chip", has_text="光流推移").click()
            page2.wait_for_timeout(150)
            from_i = page2.locator(".clip-node .param").nth(0).locator('input[type="number"]')
            from_i.click(); from_i.fill("10"); from_i.press("Enter")
            to_i = page2.locator(".clip-node .param").nth(1).locator('input[type="number"]')
            to_i.click(); to_i.fill("20"); to_i.press("Enter")
            page2.wait_for_timeout(150)

            def render_and_record(page, target_version, timeout=60000):
                page.evaluate("""() => {
                  window.__stageLog = [];
                  const grab = () => {
                    const el = document.querySelector('.output-node .progress-meta span');
                    if (!el) return;
                    const t = el.innerText;
                    if (t && !window.__stageLog.includes(t)) window.__stageLog.push(t);
                  };
                  window.__stageGrab = grab;
                  const root = document.querySelector('.output-node');
                  window.__stageObs && window.__stageObs.disconnect();
                  window.__stageObs = new MutationObserver(grab);
                  window.__stageObs.observe(root, {subtree: true, childList: true, characterData: true, attributes: true});
                }""")
                page.locator(".output-node .render-row button", has_text="渲染视频").click()
                t0 = time.time()
                while time.time() - t0 < timeout / 1000.0:
                    page.evaluate("window.__stageGrab && window.__stageGrab()")
                    if page.locator(".output-node .result-card").count() > 0:
                        title = page.locator(".result-title").inner_text()
                        if f"成片 v{target_version}" in title:
                            page.evaluate("window.__stageObs && window.__stageObs.disconnect()")
                            return page.evaluate("window.__stageLog || []")
                    if page.locator(".output-node .callout.err").count() > 0:
                        raise AssertionError(page.locator(".output-node .callout.err").inner_text())
                    page.wait_for_timeout(50)
                raise AssertionError(f"render timeout waiting v{target_version}")

            stages1 = render_and_record(page2, 1)
            page2.wait_for_timeout(150)
            check("光流本地 WebGPU 渲染成功", page2.locator(".result-card").count() == 1)
            check("首次光流渲染经过模型加载/推理/合成阶段",
                  any(("光流推理" in x or "加载光流模型" in x or "生成光流素材" in x) for x in stages1),
                  str(stages1[:8]))
            check("光流生成 1 个中间产物", page2.locator(".media-gen").count() == 1)
            gen1 = page2.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")

            # 同一参数重渲 -> 命中缓存，复用同一个中间产物
            t2 = time.time()
            stages2 = render_and_record(page2, 2)
            dt2 = time.time() - t2
            gen2 = page2.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
            check("光流缓存签名命中：未改参数二次渲染复用同一个中间产物",
                  gen2 == gen1 and page2.locator(".media-gen").count() == 1,
                  f"{gen1} -> {gen2}")
            check("复用缓存渲染明显更快", dt2 < 4.0, f"{dt2:.2f}s")

            # 改推移倍率 -> 缓存失效，重新推理，旧中间产物被清理
            scale_i = page2.locator(".clip-node .param", has_text="推移倍率").locator('input[type="number"]')
            scale_i.click(); scale_i.fill("0.7"); scale_i.press("Enter")
            page2.wait_for_timeout(150)
            stages3 = render_and_record(page2, 3)
            gen3 = page2.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
            check("光流缓存签名失效：改参数重新计算并替换中间产物",
                  gen3 != gen1 and page2.locator(".media-gen").count() == 1,
                  f"{gen1} -> {gen3}")
            report["flow_payloads"] = [{"stages": stages1[:4], "cached_stages": stages2[:4], "recalc_stages": stages3[:4], "gen_ids": [gen1, gen2, gen3]}]
            shot(page2, "15-flow-online-mock.png")

            # 第四种效果：变速拉伸真实渲染（rate=0.5，[10,20) -> floor(10/0.5)=20 帧 + 首片段补关键帧）
            page2.locator(".clip-node .effect-chip", has_text="变速拉伸").click()
            page2.wait_for_timeout(150)
            page2.locator(".output-node .render-row button", has_text="渲染视频").click()
            page2.wait_for_function("document.querySelector('.result-title')?.innerText.includes('v4')", timeout=60000)
            stretch_meta = page2.locator(".result-meta").inner_text()
            check("变速拉伸真实渲染成功", "帧" in stretch_meta and "1920×1080" in stretch_meta, stretch_meta)
            shot(page2, "16-stretch-rendered.png")
            page2.close()

            browser.close()
    finally:
        shutil.rmtree(td, ignore_errors=True)

    check("无 pageerror", len(report["page_errors"]) == 0, str(report["page_errors"]))
    check("无非预期的控制台错误", len(report["console_errors"]) == 0, str(report["console_errors"]))
    report["ok"] = len(report["failed"]) == 0
    (HERE / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"ok": report["ok"], "steps": len(report["steps"]), "shots": len(report["shots"]), "expected_offline_health_console": len(report["console_errors_expected_offline_health"])}, ensure_ascii=False))


if __name__ == "__main__":
    main()
