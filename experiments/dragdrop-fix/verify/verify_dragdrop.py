# -*- coding: utf-8 -*-
"""拖拽导入修复验证（Playwright + 本机 Chrome，真实 DataTransfer 带 File）。

运行前需要 dev server：npx --no-install vite --host --port 5199
覆盖：
  A 单视频拖入（高亮、preventDefault、不导航、素材卡出现并转码完成）
  B 多视频 + 非法文件混合拖入
  C 仅非法文件拖入（中文提示、不崩溃、不产生素材卡）
  D 拖拽高亮 enter/leave/dragover 恢复、dragend、window blur 复位
  E 工程 JSON 拖入打开
  F 视频 + 工程 JSON 同时拖入（不互相吞掉）
  G 有未保存改动时拖入工程 + 视频，取消打开工程后视频仍导入
  H WebView2 兼容：types 为小写 "files" / types 为空但 items 有文件
"""
import base64
import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
URL = "http://127.0.0.1:5199/v3"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
VIDEO = HERE / "fixtures/gray_frames_10fps05.mp4"
PROJECT = HERE / "fixtures/reverse_project.dmproj.json"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

VIDEO_B64 = base64.b64encode(VIDEO.read_bytes()).decode()
PROJECT_TEXT = PROJECT.read_text(encoding="utf-8")

report = {
    "steps": [],
    "failed": [],
    "shots": [],
    "page_errors": [],
    "console_errors": [],
    "console_errors_expected_offline_health": [],
    "before_fix": [
        "BEFORE FAIL: 混合拖入视频+工程 JSON 时，旧 onDrop 找到 projectFile 后直接 return，extra.mp4 被静默吞掉（仅剩工程素材卡 1 张）。",
        "BEFORE FAIL: 拖拽高亮依赖 dragenter/relatedTarget===null，dragleave(null)+dragover 后高亮丢失（overlay 1 -> 0），dragover 不负责恢复高亮。",
        "BEFORE FAIL: 文件判定仅 types.includes('Files')；WebView2/异体事件下 types 为小写 'files' 或为空但 items 有文件时，dragover 不 preventDefault、无高亮，浏览器会直接打开文件/导航。",
        "BEFORE FAIL: drop 无条件 preventDefault 且与项目文件互斥；非法文件只写左栏提示无 toast；无 dragend/blur/visibility 复位。",
    ],
}


def check(name, cond, detail=""):
    if cond:
        report["steps"].append(f"PASS {name}")
        print(f"PASS {name}")
    else:
        report["steps"].append(f"FAIL {name} {detail}")
        report["failed"].append(f"{name} {detail}")
        print(f"FAIL {name} {detail}")
        raise AssertionError(f"{name} {detail}")


def shot(page, name):
    page.wait_for_timeout(120)
    page.screenshot(path=str(HERE / name), full_page=True)
    report["shots"].append(name)


def video_spec(name="clip.mp4"):
    return {"name": name, "type": "video/mp4", "b64": VIDEO_B64}


def make_context(browser):
    ctx = browser.new_context(
        viewport={"width": 1440, "height": 1000}, device_scale_factor=1
    )
    page = ctx.new_page()
    # 每个页面加载前清掉草稿，避免上一个场景的草稿恢复影响断言
    page.add_init_script("try { localStorage.clear(); } catch (e) {}")
    page.on("pageerror", lambda e: report["page_errors"].append(str(e)))

    def on_console(msg):
        if msg.type != "error":
            return
        text = msg.text
        if "502 (Bad Gateway)" in text or "Failed to load resource" in text:
            report["console_errors_expected_offline_health"].append(text)
        else:
            report["console_errors"].append(text)

    page.on("console", on_console)
    return ctx, page


def prepare_dt(page, specs):
    return page.evaluate(
        """(specs) => {
          const b64ToU8 = (b64) => {
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            return arr;
          };
          const dt = new DataTransfer();
          for (const s of specs) {
            const part = s.text !== undefined ? s.text : b64ToU8(s.b64);
            dt.items.add(new File([part], s.name, { type: s.type || "" }));
          }
          window.__dt = dt;
          return {
            types: Array.from(dt.types),
            files: dt.files.length,
            items: Array.from(dt.items).map((i) => ({ kind: i.kind, type: i.type })),
          };
        }""",
        specs,
    )


def fire(page, event_type, selector=None, related_child=None, override_types=None):
    return page.evaluate(
        """([type, sel, relatedChild, overrideTypes]) => {
          const dt = window.__dt;
          if (overrideTypes !== null) {
            Object.defineProperty(dt, "types", {
              configurable: true,
              value: overrideTypes,
            });
          }
          const target = sel ? document.querySelector(sel) : document.body;
          if (!target) throw new Error("target not found: " + sel);
          const init = { bubbles: true, cancelable: true, dataTransfer: dt };
          if (type === "dragleave" && relatedChild) {
            init.relatedTarget = document.querySelector(relatedChild);
          }
          const ev = new DragEvent(type, init);
          target.dispatchEvent(ev);
          return { defaultPrevented: ev.defaultPrevented };
        }""",
        [event_type, selector, related_child, override_types],
    )


def overlay_count(page):
    return page.locator(".v3-drop-overlay").count()


def overlay_text(page):
    loc = page.locator(".v3-drop-overlay")
    return loc.inner_text() if loc.count() else ""


def wait_ready_count(page, n, timeout=60000):
    page.wait_for_function(
        "(n) => document.querySelectorAll('.media-card .badge.ok').length >= n",
        arg=n,
        timeout=timeout,
    )


def test_single_video(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        info = prepare_dt(page, [video_spec("single.mp4")])
        check("A1 DataTransfer 含 Files 与 File", info["files"] == 1 and "Files" in info["types"], str(info))

        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(120)
        check("A2 dragenter 显示高亮遮罩", overlay_count(page) == 1)
        hint = overlay_text(page)
        check("A3 视频拖拽提示中文正确", "松开即可导入视频" in hint, hint)

        r_over = fire(page, "dragover", ".sources-body")
        check("A4 dragover 已 preventDefault", r_over["defaultPrevented"] is True, str(r_over))

        r_drop = fire(page, "drop", ".sources-body")
        check("A5 drop 已 preventDefault（不会导航打开视频）", r_drop["defaultPrevented"] is True, str(r_drop))
        page.wait_for_timeout(120)
        check("A6 drop 后高亮复位", overlay_count(page) == 0)

        page.wait_for_selector(".media-card", timeout=3000)
        initial = page.locator(".media-card").inner_text()
        check(
            "A7 素材卡立即出现并进入处理/就绪状态",
            any(k in initial for k in ("排队中", "处理中", "读取封面", "转换编码", "提取帧数据", "已就绪")),
            initial[:160],
        )
        wait_ready_count(page, 1)
        check("A8 单视频转码完成且不离开页面", "/v3" in page.url and page.locator(".media-card").count() == 1)
        check("A9 卡片名称正确", "single.mp4" in page.locator(".media-name").inner_text())
        shot(page, "01-single-video-ready.png")
    finally:
        ctx.close()


def test_multi_mixed(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        specs = [
            video_spec("clipA.mp4"),
            video_spec("clipB.mp4"),
            {"name": "readme.txt", "type": "text/plain", "text": "hello"},
            {"name": "poster.png", "type": "image/png", "text": "not-a-real-png"},
        ]
        prepare_dt(page, specs)
        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(80)
        r_over = fire(page, "dragover", ".sources-body")
        check("B1 混合拖拽 dragover preventDefault", r_over["defaultPrevented"] is True, str(r_over))
        r_drop = fire(page, "drop", ".sources-body")
        check("B2 混合拖拽 drop preventDefault", r_drop["defaultPrevented"] is True, str(r_drop))
        wait_ready_count(page, 2)
        page.wait_for_timeout(150)
        check("B3 多视频全部导入（2 张就绪卡）", page.locator(".media-card").count() == 2)
        names = page.locator(".media-name").all_inner_texts()
        check("B4 两个视频都在素材队列", "clipA.mp4" in names and "clipB.mp4" in names, str(names))
        notice = page.locator(".source-hint.warn").inner_text()
        check("B5 非视频文件中文提示忽略", "已忽略 2 个不是视频的文件" in notice, notice)
        toast_text = " ".join(page.locator(".toast").all_inner_texts())
        check("B6 忽略非法文件有 toast 提示", "忽略 2 个不是视频的文件" in toast_text, toast_text)
        check("B7 混合拖拽后高亮复位", overlay_count(page) == 0)
        shot(page, "02-multi-mixed-ready.png")
    finally:
        ctx.close()


def test_invalid_only(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        prepare_dt(
            page,
            [
                {"name": "notes.txt", "type": "text/plain", "text": "abc"},
                {"name": "pic.png", "type": "image/png", "text": "abc"},
            ],
        )
        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(80)
        r_over = fire(page, "dragover", ".sources-body")
        r_drop = fire(page, "drop", ".sources-body")
        page.wait_for_timeout(200)
        check("C1 非法文件 dragover 仍 preventDefault 防导航", r_over["defaultPrevented"] is True)
        check("C2 非法文件 drop preventDefault", r_drop["defaultPrevented"] is True)
        check("C3 无素材卡生成且不崩溃", page.locator(".media-card").count() == 0)
        notice = page.locator(".source-hint.warn").inner_text()
        check("C4 仅非法文件中文提示明确", "只支持视频文件，已忽略 2 个不是视频的文件" in notice, notice)
        toast_text = " ".join(page.locator(".toast").all_inner_texts())
        check("C5 仅非法文件也弹出 toast", "只支持视频文件" in toast_text, toast_text)
        check("C6 非法文件拖拽后高亮复位", overlay_count(page) == 0)
    finally:
        ctx.close()


def test_highlight_reset(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        prepare_dt(page, [video_spec("drag.mp4")])

        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(100)
        check("D1 dragenter 高亮显示", overlay_count(page) == 1)
        shot(page, "03-drag-overlay.png")

        fire(page, "dragleave", ".sources-body")
        page.wait_for_timeout(100)
        check("D2 拖出页面（relatedTarget=null）高亮复位", overlay_count(page) == 0)

        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(80)
        fire(page, "dragleave", ".sources-body")
        fire(page, "dragover", ".sources-body")
        page.wait_for_timeout(100)
        check("D3 dragleave(null) 后 dragover 能恢复高亮（修复前丢失）", overlay_count(page) == 1)

        fire(page, "dragenter", ".sources-body")
        fire(page, "dragenter", ".empty-card")
        fire(page, "dragleave", ".sources-body", related_child=".empty-card")
        page.wait_for_timeout(100)
        check("D4 子元素间移动高亮不闪烁", overlay_count(page) == 1)

        fire(page, "dragend", ".empty-card")
        page.wait_for_timeout(100)
        check("D5 dragend 高亮复位", overlay_count(page) == 0)

        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(80)
        check("D6 再次拖入高亮", overlay_count(page) == 1)
        page.evaluate("window.dispatchEvent(new Event('blur'))")
        page.wait_for_timeout(100)
        check("D7 window blur 高亮复位", overlay_count(page) == 0)
    finally:
        ctx.close()


def test_project_drop(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        prepare_dt(
            page,
            [{"name": "reverse_project.dmproj.json", "type": "application/json", "text": PROJECT_TEXT}],
        )
        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(100)
        hint = overlay_text(page)
        check("E1 工程文件拖拽高亮提示正确", "打开工程文件" in hint, hint)
        r_over = fire(page, "dragover", ".sources-body")
        r_drop = fire(page, "drop", ".sources-body")
        check("E2 工程文件 dragover/drop preventDefault", r_over["defaultPrevented"] and r_drop["defaultPrevented"])
        page.wait_for_selector(".draft-banner.opened", timeout=5000)
        check("E3 工程文件成功打开", "已打开工程" in page.locator(".draft-banner.opened").inner_text())
        check("E4 工程素材卡恢复（待重新绑定）", page.locator(".media-card").count() == 1 and page.locator(".media-card .badge.warn").count() == 1)
        check("E5 高亮已复位", overlay_count(page) == 0)
        check("E6 页面未导航离开", page.url.rstrip("/").endswith("/v3"), page.url)
        shot(page, "04-project-dropped.png")
    finally:
        ctx.close()


def test_mixed_project_video_clean(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        prepare_dt(
            page,
            [
                video_spec("extra.mp4"),
                {"name": "reverse_project.dmproj.json", "type": "application/json", "text": PROJECT_TEXT},
            ],
        )
        fire(page, "dragenter", ".sources-body")
        page.wait_for_timeout(100)
        hint = overlay_text(page)
        check("F1 视频+工程混合拖拽提示两者", "导入视频" in hint and "工程" in hint, hint)
        r_over = fire(page, "dragover", ".sources-body")
        r_drop = fire(page, "drop", ".sources-body")
        check("F2 混合拖拽 dragover/drop preventDefault", r_over["defaultPrevented"] and r_drop["defaultPrevented"])

        page.wait_for_selector(".draft-banner.opened", timeout=5000)
        page.wait_for_selector(".media-card", timeout=5000)
        check("F3 工程已打开且视频未被吞掉（先出现 2 张卡）", "已打开工程" in page.locator(".draft-banner.opened").inner_text())
        wait_ready_count(page, 1)
        page.wait_for_timeout(150)
        check("F4 工程素材 + 拖入视频共 2 张卡", page.locator(".media-card").count() == 2, str(page.locator(".media-name").all_inner_texts()))
        extra = page.locator(".media-card").filter(has_text="extra.mp4")
        check("F5 拖入的视频转码完成", extra.locator(".badge.ok").count() == 1)
        gray = page.locator(".media-card").filter(has_text="gray_frames_10fps05.mp4")
        check("F6 工程原素材仍在（待绑定）", gray.locator(".badge.warn").count() == 1)
        check("F7 高亮复位", overlay_count(page) == 0)
        shot(page, "05-mixed-project-video.png")
    finally:
        ctx.close()


def test_mixed_project_video_cancel(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        # 先导入一个视频，制造未保存改动
        prepare_dt(page, [video_spec("existing.mp4")])
        fire(page, "dragenter", ".sources-body")
        fire(page, "dragover", ".sources-body")
        fire(page, "drop", ".sources-body")
        wait_ready_count(page, 1)
        check("G1 已有未保存素材", page.locator(".save-chip").get_attribute("data-save-state") == "dirty")

        prepare_dt(
            page,
            [
                {"name": "reverse_project.dmproj.json", "type": "application/json", "text": PROJECT_TEXT},
                video_spec("extra2.mp4"),
            ],
        )
        fire(page, "dragenter", ".sources-body")
        fire(page, "dragover", ".sources-body")
        fire(page, "drop", ".sources-body")
        page.wait_for_selector(".modal", timeout=3000)
        check("G2 有未保存改动时弹确认框", "未保存" in page.locator(".modal").inner_text())
        page.locator(".modal button", has_text="取消").click()
        page.wait_for_timeout(200)
        check("G3 取消打开工程后弹窗关闭", page.locator(".modal").count() == 0)
        # 取消打开工程，但同批拖入的视频应继续进入当前工程
        page.wait_for_selector(".media-card", timeout=3000)
        wait_ready_count(page, 2)
        names = page.locator(".media-name").all_inner_texts()
        check("G4 取消打开工程后视频仍被导入（不吞掉）", "existing.mp4" in names and "extra2.mp4" in names, str(names))
        check("G5 取消后工程未被替换（无 opened banner）", page.locator(".draft-banner.opened").count() == 0)
        check("G6 高亮复位", overlay_count(page) == 0)
    finally:
        ctx.close()


def test_webview2_data_transfer_variants(browser):
    ctx, page = make_context(browser)
    try:
        page.goto(URL, wait_until="networkidle")
        page.wait_for_selector(".sources-panel")
        # H1: types 为小写 "files"（旧代码 includes("Files") 失败）
        prepare_dt(page, [video_spec("lower.mp4")])
        fire(page, "dragenter", ".sources-body", override_types=["files"])
        page.wait_for_timeout(100)
        check("H1 types 小写 files 仍显示高亮（WebView2 兼容）", overlay_count(page) == 1)
        r_over = fire(page, "dragover", ".sources-body")
        check("H2 types 小写 files 时 dragover 仍 preventDefault", r_over["defaultPrevented"] is True)
        r_drop = fire(page, "drop", ".sources-body")
        check("H3 types 小写 files 时 drop 仍 preventDefault", r_drop["defaultPrevented"] is True)
        wait_ready_count(page, 1)
        check("H4 小写 files 事件可正常导入视频", "lower.mp4" in page.locator(".media-name").inner_text())

        # H2: types 为空但 items 里有 kind=file（部分 WebView2/宿主环境）
        prepare_dt(page, [video_spec("notypes.mp4")])
        fire(page, "dragenter", ".sources-body", override_types=[])
        page.wait_for_timeout(100)
        check("H5 types 为空但 items 含文件仍高亮", overlay_count(page) == 1)
        r_over2 = fire(page, "dragover", ".sources-body")
        check("H6 types 为空时 dragover 仍 preventDefault", r_over2["defaultPrevented"] is True)
        fire(page, "dragend", ".sources-body")
        page.wait_for_timeout(100)
        check("H7 拖拽结束高亮复位", overlay_count(page) == 0)
    finally:
        ctx.close()


def main():
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, headless=True)
            try:
                test_single_video(browser)
                test_multi_mixed(browser)
                test_invalid_only(browser)
                test_highlight_reset(browser)
                test_project_drop(browser)
                test_mixed_project_video_clean(browser)
                test_mixed_project_video_cancel(browser)
                test_webview2_data_transfer_variants(browser)
            finally:
                browser.close()
        check("Z1 无 pageerror", len(report["page_errors"]) == 0, str(report["page_errors"]))
        check("Z2 无意外 console error", len(report["console_errors"]) == 0, str(report["console_errors"]))
        report["ok"] = len(report["failed"]) == 0
        (HERE / "report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        print(json.dumps({"ok": report["ok"], "steps": len(report["steps"]), "shots": len(report["shots"])}, ensure_ascii=False))
    except Exception:
        report["ok"] = False
        (HERE / "report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        raise


if __name__ == "__main__":
    main()
