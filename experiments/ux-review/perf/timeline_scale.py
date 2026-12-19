"""补充实测：30 个时间线片段下的滑条响应 & 导出进度 DOM 更新次数。
用法：python experiments/ux-review/perf/timeline_scale.py http://127.0.0.1:5200
"""
import json
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5200"
ROOT = Path(__file__).resolve().parent
SAMPLE = ROOT / "sample_5s.mp4"

INIT = """
() => {
  window.__longtasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__longtasks.push(e.duration);
    }).observe({ entryTypes: ['longtask'] });
  } catch (e) {}
}
"""

with sync_playwright() as p:
    browser = p.chromium.launch(
        headless=True,
        executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        args=["--enable-features=SharedArrayBuffer"],
    )
    page = browser.new_page(viewport={"width": 1400, "height": 1000})
    page.goto(f"{BASE}/v3", wait_until="networkidle")
    page.evaluate(INIT)
    result = {}
    page.get_by_role("button", name="480p").click()
    page.locator('input[type="file"]').set_input_files(str(SAMPLE))
    page.wait_for_function(
        "() => document.querySelectorAll('.card .meta').length > 0", timeout=120000
    )
    page.get_by_role("button", name="添加片段").click()
    for _ in range(29):
        page.get_by_role("button", name="添加片段").click()
    page.wait_for_function("() => document.querySelectorAll('.clip-video').length === 30")
    result["clips"] = 30
    result["video_elements"] = page.locator("video").count()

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
    result["drag_longtask_max_ms"] = round(max(tasks or [0]), 1)
    result["drag_longtask_sum_ms"] = round(sum(tasks), 1)

    # 统计导出过程中进度文案的 DOM 变化次数
    page.evaluate(
        "() => { window.__progressMutations = 0; const obs = new MutationObserver(() => { "
        "const t = document.body.innerText; if (t.includes('正在渲染')) window.__progressMutations++; }); "
        "obs.observe(document.body, { subtree: true, childList: true, characterData: true }); }"
    )
    page.evaluate("() => { window.__longtasks = []; }")
    t0 = time.perf_counter()
    page.get_by_role("button", name="渲染视频").click()
    page.wait_for_selector("video.render-preview", timeout=120000)
    result["export_s"] = round(time.perf_counter() - t0, 2)
    result["export_progress_dom_mutations"] = page.evaluate("() => window.__progressMutations")
    tasks = page.evaluate("() => window.__longtasks")
    result["export_longtasks"] = len(tasks)
    result["export_longtask_max_ms"] = round(max(tasks or [0]), 1)
    result["export_longtask_sum_ms"] = round(sum(tasks), 1)

    print(json.dumps(result, ensure_ascii=False, indent=2))
    (ROOT / "timeline_scale.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    browser.close()
