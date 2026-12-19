# -*- coding: utf-8 -*-
"""End-to-end verification for the browser-local WebGPU flow pipeline.

Covers:
  1. WebGPU available: lazy model load, import -> flow clip -> edit params -> render
     (staged progress, output download, cache reuse), cancel keeps previous result.
  2. WebGPU unavailable (mocked by removing navigator.gpu): UI blocking + downgrade.
  3. Screenshots + report saved next to this script.
"""
from __future__ import annotations

import json, time
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
URL = "http://127.0.0.1:5199/v3"
VIDEO = ROOT / "experiments/ux-review/perf/sample_5s.mp4"

report = {
    "steps": [],
    "failed": [],
    "shots": [],
    "page_errors": [],
    "console_errors": [],
    "model_requests": [],
    "stages": {},
    "downloads": [],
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


def setup_stage_observer(page):
    page.evaluate("""() => {
      window.__stageLog = [];
      const grab = () => {
        const els = document.querySelectorAll('.output-node .progress-meta span');
        if (els.length) {
          const t = els[0].innerText;
          if (t && !window.__stageLog.includes(t)) window.__stageLog.push(t);
        }
      };
      window.__stageGrab = grab;
      const root = document.querySelector('.output-node') || document.body;
      window.__stageObs && window.__stageObs.disconnect();
      window.__stageObs = new MutationObserver(grab);
      window.__stageObs.observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true});
    }""")


def wait_render_done(page, version, timeout=90000):
    t0 = time.time()
    while time.time() - t0 < timeout / 1000:
        page.evaluate("window.__stageGrab && window.__stageGrab()")
        if page.locator(".output-node .result-card").count() > 0:
            title = page.locator(".result-title").inner_text()
            status = page.locator(".output-node").inner_text()
            if f"成片 v{version}" in title and "正在生成新版本" not in status:
                page.evaluate("window.__stageObs && window.__stageObs.disconnect()")
                return page.evaluate("window.__stageLog || []")
        if page.locator(".output-node .callout.err").count() > 0:
            raise AssertionError(page.locator(".output-node .callout.err").inner_text())
        page.wait_for_timeout(60)
    raise AssertionError(f"render timeout waiting v{version}")


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=CHROME, headless=False,
            args=["--enable-unsafe-webgpu", "--ignore-gpu-blocklist",
                  "--disable-background-timer-throttling",
                  "--disable-renderer-backgrounding",
                  "--disable-backgrounding-occluded-windows",
                  "--window-position=0,0"])
        ctx = browser.new_context(viewport={"width": 1440, "height": 1000},
                                  device_scale_factor=1, accept_downloads=True)
        page = ctx.new_page()

        def on_console(msg):
            if msg.type == "error":
                text = msg.text
                if "VerifyEachNodeIsAssignedToAnEp" in text:
                    return
                report["console_errors"].append(text)

        page.on("console", on_console)
        page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
        page.on("request", lambda r: report["model_requests"].append(r.url)
                if "ifnet_dynamic.onnx" in r.url else None)

        # ---------- 1. WebGPU available path ----------
        page.goto(URL, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_selector(".flow-pill.up", timeout=15000)
        check("WebGPU 可用时光流胶囊显示已就绪", "已就绪" in page.locator(".flow-pill").inner_text())
        check("首屏懒加载模型：未下载 onnx", len(report["model_requests"]) == 0, str(report["model_requests"]))
        shot(page, "01-empty-ready.png")

        page.set_input_files('input[type="file"] >> nth=0', [str(VIDEO)])
        page.wait_for_selector(".media-card .badge.ok", timeout=60000)
        page.wait_for_timeout(200)
        page.locator(".media-card .btn.primary", has_text="接到链尾").click()
        page.wait_for_selector(".clip-node")
        # 854x480 preset -> resize source first
        page.select_option("#resolutionSelect", "854x480")
        page.wait_for_timeout(250)
        if page.locator(".output-node .callout button", has_text="重新处理").count():
            page.locator(".output-node .callout button", has_text="重新处理").click()
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.wait_for_timeout(300)
        page.locator(".clip-node .effect-chip", has_text="光流推移").click()
        page.wait_for_timeout(150)

        # edit params: from 0 -> to 8, flowScale 0.8, anchor 0.8, window 1
        def set_param(row, value):
            inp = page.locator(".clip-node .param").nth(row).locator('input[type="number"]')
            inp.click(); inp.fill(str(value)); inp.press("Enter")
            page.wait_for_timeout(80)

        set_param(0, 0)
        set_param(1, 8)
        scale = page.locator(".clip-node .param", has_text="推移倍率").locator('input[type="number"]')
        scale.click(); scale.fill("0.8"); scale.press("Enter")
        anchor = page.locator(".clip-node .param", has_text="锁定镜头").locator('input[type="number"]')
        anchor.click(); anchor.fill("0.8"); anchor.press("Enter")
        window = page.locator(".clip-node .param", has_text="时窗").locator('input[type="number"]')
        window.click(); window.fill("1"); window.press("Enter")
        page.wait_for_timeout(150)
        check("改参数后输入框值正确",
              scale.input_value() == "0.8" and anchor.input_value() == "0.8" and window.input_value() == "1")
        shot(page, "02-flow-params.png")

        setup_stage_observer(page)
        t0 = time.time()
        page.locator(".output-node .render-row button", has_text="渲染视频").click()
        # capture a mid-render screenshot while progress visible
        page.wait_for_selector("[data-render-progress]", timeout=15000)
        page.wait_for_timeout(250)
        shot(page, "03-flow-rendering.png", full_page=False)
        stages1 = wait_render_done(page, 1)
        dt1 = time.time() - t0
        report["stages"]["first"] = stages1
        check("首次光流渲染成功并生成成片 v1", page.locator(".result-card").count() == 1)
        check("进度包含模型加载与光流推理/合成阶段",
              any("加载光流模型" in s or "读取已缓存" in s for s in stages1)
              and any("光流推理" in s for s in stages1)
              and any("合成" in s or "编码光流片段" in s for s in stages1),
              str(stages1[:10]))
        check("首次渲染触发了模型加载", len(report["model_requests"]) >= 1)
        gen1 = page.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
        check("生成了光流中间产物", page.locator(".media-gen").count() == 1)
        shot(page, "04-flow-rendered.png")

        # download result
        with page.expect_download(timeout=15000) as dl:
            page.locator(".result-card a", has_text="下载视频").click()
        download = dl.value
        dl_path = HERE / "e2e_downloaded.mp4"
        download.save_as(str(dl_path))
        report["downloads"].append({"name": download.suggested_filename, "bytes": dl_path.stat().st_size})
        check("成片可下载", dl_path.stat().st_size > 1000, str(dl_path.stat().st_size))

        # cache reuse: same params -> same generated source, faster render
        setup_stage_observer(page)
        t1 = time.time()
        page.locator(".output-node .render-row button", has_text="渲染视频").click()
        stages2 = wait_render_done(page, 2)
        dt2 = time.time() - t1
        report["stages"]["cached"] = stages2
        gen2 = page.locator(".media-card:has(.media-gen)").get_attribute("data-media-card")
        check("未改参数二次渲染复用缓存中间产物", gen2 == gen1, f"{gen1} -> {gen2}")
        check("复用缓存渲染更快", dt2 < max(2.0, dt1 * 0.8), f"{dt1:.2f}s -> {dt2:.2f}s")

        # cancel path: extend range so render stays busy, cancel, verify old result retained
        set_param(0, 0)
        set_param(1, 120)
        page.wait_for_timeout(150)
        page.locator(".output-node .render-row button", has_text="渲染视频").click()
        page.wait_for_selector("[data-render-progress] button", timeout=15000)
        page.wait_for_timeout(120)
        page.locator("[data-render-progress] button", has_text="取消渲染").click()
        page.wait_for_function("document.querySelector('.output-node .output-body')?.innerText.includes('已取消渲染')", timeout=30000)
        page.wait_for_timeout(200)
        check("取消渲染后状态提示已取消",
              "已取消渲染" in page.locator(".output-node .output-body").inner_text())
        check("取消后保留旧成片 v2 且可下载",
              page.locator(".result-card").count() == 1
              and "成片 v2" in page.locator(".result-card").inner_text()
              and page.locator(".result-card a", has_text="下载视频").count() == 1)
        shot(page, "05-cancelled-retained.png")
        page.close()

        # ---------- 2. WebGPU unavailable path ----------
        ctx2 = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
        page2 = ctx2.new_page()
        page2.add_init_script("""(() => {
          try { Object.defineProperty(Navigator.prototype, 'gpu', { get() { return undefined; }, configurable: true }); } catch (e) {}
          try { Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true }); } catch (e) {}
        })();""")
        page2.on("console", on_console)
        page2.on("pageerror", lambda e: report["page_errors"].append(str(e)))
        page2.goto(URL, wait_until="networkidle")
        page2.evaluate("localStorage.clear()")
        page2.reload(wait_until="networkidle")
        page2.wait_for_selector(".flow-pill.down", timeout=15000)
        check("WebGPU 不可用时胶囊显示不可用", "不可用" in page2.locator(".flow-pill").inner_text())
        page2.locator(".flow-pill").click()
        page2.wait_for_timeout(150)
        pop = page2.locator(".popover").inner_text()
        check("不可用弹层说明 WebGPU 要求并可重新检测",
              "WebGPU" in pop and "重新检测" in pop and "不可用" in pop, pop[:160])
        shot(page2, "06-webgpu-unavailable-popover.png")
        page2.locator(".flow-pill").click()

        page2.set_input_files('input[type="file"] >> nth=0', [str(VIDEO)])
        page2.wait_for_selector(".media-card .badge.ok", timeout=60000)
        page2.locator(".media-card .btn.primary", has_text="接到链尾").click()
        page2.wait_for_selector(".clip-node")
        page2.locator(".clip-node .effect-chip", has_text="光流推移").click()
        page2.wait_for_timeout(200)
        check("不可用时片段节点出现阻断提示", page2.locator(".clip-node .callout.warn").count() == 1)
        check("不可用时检查器出现阻断提示", page2.locator(".inspector-panel .callout.warn").count() == 1)
        check("不可用时输出节点出现阻断提示", page2.locator(".output-node .callout.warn").count() >= 1)
        render_btn = page2.locator(".output-node .render-row button", has_text="渲染视频")
        check("不可用时渲染按钮被禁用", render_btn.is_disabled())
        check("阻断原因写明光流/WebGPU", "光流" in page2.locator(".output-node .render-row .hint").inner_text())
        shot(page2, "07-webgpu-unavailable-blocked.png")
        page2.locator(".clip-node .callout.warn button", has_text="先改成滞留帧").click()
        page2.wait_for_timeout(150)
        check("一键降级为滞留帧后恢复可渲染",
              page2.locator(".clip-node .effect-chip.active").inner_text().strip() == "滞留帧"
              and page2.locator(".output-node .render-row button", has_text="渲染视频").is_enabled())
        shot(page2, "08-webgpu-unavailable-downgraded.png")
        page2.close()
        browser.close()

    check("无 pageerror", len(report["page_errors"]) == 0, str(report["page_errors"]))
    check("无非预期控制台错误", len(report["console_errors"]) == 0, str(report["console_errors"]))
    report["ok"] = len(report["failed"]) == 0
    (HERE / "e2e_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "ok": report["ok"],
        "steps": len(report["steps"]),
        "shots": len(report["shots"]),
        "model_requests": len(report["model_requests"]),
        "downloads": report["downloads"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
