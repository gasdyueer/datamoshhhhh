"""强制 GC 后的堆内存对比：5s vs 20s 素材导入、删除素材、连续两次导出。
用法：python experiments/ux-review/perf/measure_memory.py http://127.0.0.1:5200
"""
import json
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5200"
ROOT = Path(__file__).resolve().parent


def heap_mb(page):
    page.evaluate("() => { if (window.gc) { window.gc(); window.gc(); } }")
    page.wait_for_timeout(100)
    return round(page.evaluate("() => performance.memory.usedJSHeapSize") / 1048576, 1)


def load_media(page, sample):
    page.goto(f"{BASE}/v3", wait_until="networkidle")
    page.get_by_role("button", name="480p").click()
    t0 = time.perf_counter()
    page.locator('input[type="file"]').set_input_files(str(sample))
    page.wait_for_function(
        "() => document.querySelectorAll('.card .meta').length > 0", timeout=120000
    )
    return round(time.perf_counter() - t0, 2)


with sync_playwright() as p:
    browser = p.chromium.launch(
        headless=True,
        executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        args=["--enable-features=SharedArrayBuffer", "--js-flags=--expose-gc"],
    )
    page = browser.new_page(viewport={"width": 1400, "height": 1000})
    res = {}

    page.goto(f"{BASE}/v3", wait_until="networkidle")
    res["baseline_mb"] = heap_mb(page)

    res["import5s"] = load_media(page, ROOT / "sample_5s.mp4")
    res["after_5s_mb"] = heap_mb(page)

    res["import20s"] = load_media(page, ROOT / "sample_20s.mp4")
    res["after_20s_mb"] = heap_mb(page)
    res["meta_20s"] = page.locator(".card .meta").first.inner_text()

    # 删除素材后观察堆能否回落
    page.get_by_role("button", name="删除").first.click()
    res["after_delete_mb"] = heap_mb(page)

    # 用 5s 素材再做两次导出，GC 后观察堆是否持续上涨
    res["import5s_again"] = load_media(page, ROOT / "sample_5s.mp4")
    es = heap_mb(page)
    res["before_export_mb"] = es

    page.get_by_role("button", name="添加片段").click()
    page.get_by_role("button", name="添加片段").click()

    page.get_by_role("button", name="渲染视频").click()
    page.wait_for_selector("video.render-preview", timeout=120000)
    res["after_export1_mb"] = heap_mb(page)
    src1 = page.locator("video.render-preview").get_attribute("src")

    page.get_by_role("button", name="渲染视频").click()
    page.wait_for_timeout(200)
    page.wait_for_selector("video.render-preview", timeout=120000)
    res["after_export2_mb"] = heap_mb(page)
    src2 = page.locator("video.render-preview").get_attribute("src")
    res["video_src_changed"] = src1 != src2

    print(json.dumps(res, ensure_ascii=False, indent=2))
    (ROOT / "memory.json").write_text(
        json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    browser.close()
