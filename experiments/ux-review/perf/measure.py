"""小规模实测：导入 5s 480p 素材、时间线拖动、导出，记录耗时/内存/长任务。
用法：python experiments/ux-review/perf/measure.py http://127.0.0.1:5200
"""
import json
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5200"
ROOT = Path(__file__).resolve().parent
SAMPLE = ROOT / "sample_5s.mp4"
OUT = ROOT / "measure.json"

INIT = """
() => {
  window.__longtasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        window.__longtasks.push({ start: e.startTime, dur: e.duration });
      }
    }).observe({ entryTypes: ['longtask'] });
  } catch (e) {}
  const mem = () => performance.memory ? performance.memory.usedJSHeapSize : null;
  window.__mem = mem;
}
"""


def mem_mb(page):
    v = page.evaluate("() => window.__mem ? window.__mem() : null")
    return round(v / 1048576, 1) if v else None


with sync_playwright() as p:
    browser = p.chromium.launch(
        headless=True,
        executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        args=["--enable-features=SharedArrayBuffer"],
    )
    page = browser.new_page(viewport={"width": 1400, "height": 1000})
    page.goto(f"{BASE}/v3", wait_until="networkidle")
    page.evaluate(INIT)

    result = {"base": BASE, "sample": SAMPLE.name, "sample_bytes": SAMPLE.stat().st_size}
    result["mem_before_mb"] = mem_mb(page)

    # 选 480p，避免 5s 小样在 1080p 下跑太久
    page.get_by_role("button", name="480p").click()
    result["target"] = page.locator(".hint").first.inner_text()

    t0 = time.perf_counter()
    page.locator('input[type="file"]').set_input_files(str(SAMPLE))
    page.wait_for_function(
        "() => document.querySelectorAll('.card .meta').length > 0",
        timeout=120000,
    )
    result["import_s"] = round(time.perf_counter() - t0, 2)
    result["mem_after_import_mb"] = mem_mb(page)
    result["meta"] = page.locator(".card .meta").first.inner_text()

    # 添加一个片段
    page.get_by_role("button", name="添加片段").click()
    page.wait_for_selector(".clip-video")
    result["mem_after_clip_mb"] = mem_mb(page)

    # 再加 9 个片段（共 10 个 <video> 预览）测大量片段下的拖动响应
    for _ in range(9):
        page.get_by_role("button", name="添加片段").click()
    page.wait_for_function("() => document.querySelectorAll('.clip-video').length === 10")

    # 拖动第一个片段的 from 滑条 30 次，统计耗时和长任务
    slider = page.locator(".clip-video input[type=range]").first
    box = slider.bounding_box()
    page.evaluate("() => { window.__longtasks = []; }")
    t0 = time.perf_counter()
    for i in range(30):
        x = box["x"] + box["width"] * (0.1 + 0.8 * i / 29)
        page.mouse.move(x, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(x + 2, box["y"] + box["height"] / 2)
    page.mouse.up()
    result["drag_30_events_s"] = round(time.perf_counter() - t0, 2)
    tasks = page.evaluate("() => window.__longtasks")
    result["drag_longtasks"] = len(tasks)
    result["drag_longtask_max_ms"] = round(max([t["dur"] for t in tasks] or [0]), 1)
    result["drag_longtask_sum_ms"] = round(sum(t["dur"] for t in tasks), 1)

    # 导出
    page.evaluate("() => { window.__longtasks = []; }")
    mem_before_export = mem_mb(page)
    t0 = time.perf_counter()
    page.get_by_role("button", name="渲染视频").click()
    page.wait_for_selector("video.render-preview", timeout=120000)
    result["export_s"] = round(time.perf_counter() - t0, 2)
    result["mem_before_export_mb"] = mem_before_export
    result["mem_after_export_mb"] = mem_mb(page)
    tasks = page.evaluate("() => window.__longtasks")
    result["export_longtasks"] = len(tasks)
    result["export_longtask_max_ms"] = round(max([t["dur"] for t in tasks] or [0]), 1)
    result["export_longtask_sum_ms"] = round(sum(t["dur"] for t in tasks), 1)
    result["export_video_src_is_blob"] = page.locator("video.render-preview").get_attribute("src").startswith("blob:")

    # 再导出一次，观察旧 blob URL 是否回收 / 内存是否继续上涨
    page.get_by_role("button", name="渲染视频").click()
    page.wait_for_timeout(300)
    page.wait_for_selector("video.render-preview", timeout=120000)
    result["mem_after_second_export_mb"] = mem_mb(page)
    result["export2_s"] = round(time.perf_counter() - t0, 2)

    # 刷新页面：确认无持久化
    page.reload(wait_until="networkidle")
    result["cards_after_reload"] = page.locator(".card").count()
    result["clips_after_reload"] = page.locator(".clip-video").count()

    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    browser.close()
