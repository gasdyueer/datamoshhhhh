# -*- coding: utf-8 -*-
"""工程文件 JSON 保存/加载自动走查（真实浏览器，Playwright + 本机 Chrome）。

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
URL = "http://127.0.0.1:5199/v3"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
NORMAL = str(ROOT / "experiments/ux-review/perf/sample_5s.mp4")
DRAFT_KEY = "datamoshhhhh:v3:draft:v1"
PREV_KEY = DRAFT_KEY + ":prev"
TMP_KEY = DRAFT_KEY + ":tmp"

report = {
    "steps": [],
    "shots": [],
    "page_errors": [],
    "console_errors": [],
    "console_errors_expected_offline_health": [],
    "failed": [],
}


def shot(page, name, full_page=True):
    page.wait_for_timeout(120)
    page.screenshot(path=str(HERE / name), full_page=full_page)
    report["shots"].append(name)


def check(name, cond, detail=""):
    if cond:
        report["steps"].append(f"PASS {name}")
    else:
        report["steps"].append(f"FAIL {name} {detail}")
        report["failed"].append(f"{name} {detail}")
        raise AssertionError(f"{name} {detail}")


def write_json(path, obj):
    Path(path).write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    return str(path)


def is_dirty(page):
    return page.locator(".save-chip").get_attribute("data-save-state") == "dirty"


def open_project_file(page, path):
    """打开工程：若有未保存改动先经过确认弹窗；无 FSA 时走 file input。"""
    if is_dirty(page):
        page.locator(".project-actions button", has_text="打开").click()
        page.wait_for_selector(".modal")
        with page.expect_file_chooser() as fc:
            page.locator(".modal button", has_text="继续打开").click()
        fc.value.set_files(path)
    else:
        with page.expect_file_chooser() as fc:
            page.locator(".project-actions button", has_text="打开").click()
        fc.value.set_files(path)
    page.wait_for_timeout(350)


def main():
    td = tempfile.mkdtemp(prefix="datamosh-project-file-")
    sample_size = Path(NORMAL).stat().st_size
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, headless=True)
            ctx = browser.new_context(
                viewport={"width": 1440, "height": 1000},
                device_scale_factor=1,
                accept_downloads=True,
            )
            # 模拟不支持 File System Access API 的浏览器，验证下载/input 降级路径
            ctx.add_init_script(
                """
                (() => {
                  for (const k of ['showSaveFilePicker', 'showOpenFilePicker']) {
                    try { delete window[k]; } catch (e) {}
                    try {
                      Object.defineProperty(window, k, { value: undefined, configurable: true });
                    } catch (e) {}
                  }
                })();
                """
            )
            page = ctx.new_page()

            def on_console(msg):
                if msg.type == "error":
                    text = msg.text
                    if "502 (Bad Gateway)" in text or "Failed to load resource" in text:
                        report["console_errors_expected_offline_health"].append(text)
                    else:
                        report["console_errors"].append(text)

            def on_dialog(d):
                d.accept()

            page.on("console", on_console)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page.on("dialog", on_dialog)

            # ---------- 1. 空工程与 UI 入口 ----------
            page.goto(URL, wait_until="networkidle")
            page.evaluate("localStorage.clear()")
            page.reload(wait_until="networkidle")
            page.wait_for_timeout(350)
            check("顶栏有工程名/保存状态/四个工程操作", page.locator(".project-bar").count() == 1
                  and page.locator('input[aria-label="工程名"]').count() == 1
                  and page.locator(".save-chip").count() == 1
                  and page.locator(".project-actions button").count() == 4)
            check("空工程初始状态为已保存", not is_dirty(page))
            shot(page, "01-empty-project-bar.png")

            # ---------- 2. 建工程：导入视频、加片段、改效果参数/分辨率 ----------
            page.set_input_files('input[type="file"] >> nth=0', [NORMAL])
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.locator(".media-card .btn.primary", has_text="接到链尾").first.click()
            page.wait_for_selector(".clip-node")
            first = page.locator(".clip-node").first
            first.locator(".effect-chip", has_text="滞留帧").click()
            page.wait_for_timeout(160)
            dur_input = first.locator(".param").filter(
                has=page.locator('label', has_text="冻结帧数")
            ).locator('input[type="number"]')
            dur_input.click()
            dur_input.fill("60")
            dur_input.press("Enter")
            page.wait_for_timeout(160)
            page.select_option("#resolutionSelect", "854x480")
            page.wait_for_timeout(250)
            name_input = page.locator('input[aria-label="工程名"]')
            name_input.fill("验收工程")
            name_input.blur()
            page.wait_for_timeout(200)
            check("编辑后显示未保存标记", is_dirty(page) and "未保存" in page.locator(".save-chip").inner_text())
            check("片段效果与参数已修改", first.locator(".param").filter(
                has=page.locator('label', has_text="冻结帧数")
            ).locator('input[type="number"]').input_value() == "60")
            shot(page, "02-project-edited.png")

            # ---------- 3. 保存（无 FSA → 下载 JSON）并校验文件内容 ----------
            with page.expect_download() as dl_info:
                page.locator(".project-actions button", has_text="保存").click()
            download = dl_info.value
            suggested = download.suggested_filename
            saved_path = os.path.join(td, suggested)
            download.save_as(saved_path)
            page.wait_for_timeout(400)
            check("下载文件名为 <工程名>.dmproj.json", suggested == "验收工程.dmproj.json", suggested)
            check("降级保存后提示无法保证原子覆盖", "无法保证原子覆盖" in page.locator(".project-banner").inner_text())
            check("保存后未保存标记清除", not is_dirty(page) and "已保存" in page.locator(".save-chip").inner_text())
            raw_text = Path(saved_path).read_text(encoding="utf-8")
            saved = json.loads(raw_text)
            check("顶层 format/schemaVersion/savedAt/app/project 齐全",
                  saved.get("format") == "datamoshhhhh-project"
                  and saved.get("schemaVersion") == 1
                  and isinstance(saved.get("savedAt"), str)
                  and saved.get("app", {}).get("name") == "datamoshhhhh"
                  and isinstance(saved.get("project"), dict))
            project = saved["project"]
            check("工程名/分辨率已写入 JSON", project["name"] == "验收工程"
                  and project["output"]["width"] == 854 and project["output"]["height"] == 480)
            check("素材元数据指纹齐全且不含文件/帧数据",
                  len(project["sources"]) == 1
                  and project["sources"][0]["originalName"] == "sample_5s.mp4"
                  and project["sources"][0]["fileSize"] == sample_size
                  and project["sources"][0]["frames"] == 150
                  and project["sources"][0]["width"] == 1920
                  and project["sources"][0]["height"] == 1080
                  and project["sources"][0]["fps"] > 0
                  and project["sources"][0]["durationSeconds"] > 0
                  and '"pkts"' not in raw_text and '"poster"' not in raw_text and "blob:" not in raw_text)
            check("片段效果/参数/选中项已写入 JSON",
                  len(project["clips"]) == 1
                  and project["clips"][0]["effect"] == "glide"
                  and project["clips"][0]["duration"] == 60
                  and project["selectedId"] == project["clips"][0]["id"])
            check("lastRender 仅存提示字段，不含 Blob", project.get("lastRender") is None or "url" not in project.get("lastRender", {}))
            report["saved_project_head"] = {
                "format": saved["format"],
                "schemaVersion": saved["schemaVersion"],
                "savedAt": saved["savedAt"],
                "projectName": project["name"],
                "output": project["output"],
                "source": project["sources"][0],
                "clip": project["clips"][0],
            }

            # 保存后先制造未保存改动，验证打开前确认弹窗
            first = page.locator(".clip-node").first
            first.locator(".effect-chip", has_text="复制帧").click()
            page.wait_for_timeout(180)
            check("改动后重新变为未保存", is_dirty(page))
            page.locator(".project-actions button", has_text="打开").click()
            page.wait_for_selector(".modal")
            modal_text = page.locator(".modal").inner_text()
            check("打开工程前未保存改动需确认", "未保存" in modal_text and "覆盖" in modal_text, modal_text)
            shot(page, "03-open-unsaved-confirm.png")
            page.locator(".modal button", has_text="取消").click()
            page.wait_for_timeout(120)
            check("取消打开后内容仍在", page.locator(".clip-node").count() == 1)

            # 再次打开并确认，通过 file input 加载刚保存的工程
            page.locator(".project-actions button", has_text="打开").click()
            page.wait_for_selector(".modal")
            with page.expect_file_chooser() as fc:
                page.locator(".modal button", has_text="继续打开").click()
            fc.value.set_files(saved_path)
            page.wait_for_timeout(500)

            # ---------- 4. 加载工程：状态恢复 + 重新绑定 ----------
            check("加载后工程名/分辨率/效果参数/选中项恢复",
                  page.locator('input[aria-label="工程名"]').input_value() == "验收工程"
                  and page.locator("#resolutionSelect").input_value() == "854x480"
                  and page.locator(".clip-node").count() == 1
                  and page.locator(".clip-node .effect-chip.active").inner_text().strip() == "滞留帧"
                  and page.locator(".clip-node .param").filter(
                      has=page.locator('label', has_text="冻结帧数")
                  ).locator('input[type="number"]').input_value() == "60"
                  and page.locator(".clip-node.selected").count() == 1)
            check("加载后标记为已保存", not is_dirty(page))
            banner = page.locator(".draft-banner.opened")
            banner_text = banner.inner_text()
            check("加载后提示工程与绑定状态", "已打开工程「验收工程」" in banner_text
                  and "1 个素材" in banner_text and "需要重新绑定" in banner_text, banner_text)
            check("加载后素材显示需重新绑定且阻断渲染",
                  page.locator(".media-card .badge.warn", has_text="需重新绑定").count() == 1
                  and page.locator(".output-node .render-row button", has_text="渲染视频").is_disabled())
            shot(page, "04-opened-needs-rebind.png")

            with page.expect_file_chooser() as fc:
                page.locator(".draft-banner button", has_text="重新绑定文件").click()
            fc.value.set_files([NORMAL])
            page.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page.wait_for_timeout(450)
            check("同名重新绑定后素材就绪且保持片段", page.locator(".media-card .badge.ok").count() == 1
                  and page.locator(".clip-node").count() == 1
                  and page.locator(".media-card").inner_text().find("854×480") >= 0)
            check("绑定完成后提示绑定结果", "素材文件已全部重新绑定" in page.locator(".draft-banner.opened").inner_text())
            shot(page, "05-opened-rebound.png")

            # ---------- 5. 旧版草稿格式（无 format / schemaVersion）→ schema v1 迁移 ----------
            legacy = {
                "version": 1,
                "width": 640,
                "height": 360,
                "sources": [{
                    "id": "m_legacy",
                    "name": "旧草稿_素材.mp4",
                    "originalName": "sample_5s.mp4",
                    "frames": 150,
                    "width": 1920,
                    "height": 1080,
                    "nativeWidth": 1920,
                    "nativeHeight": 1080,
                }],
                "clips": [{
                    "id": "c_legacy",
                    "mediaId": "m_legacy",
                    "effect": "copy",
                    "from": 0,
                    "to": 60,
                    "rate": 0.5,
                    "duration": 45,
                    "flowScale": 0.65,
                    "flowAnchor": 1,
                    "flowWindow": 2,
                    "repeat": 1,
                    "keepKeys": False,
                }],
                "selectedId": "c_legacy",
                "outputResult": None,
                "savedAt": 1730000000000,
            }
            legacy_path = write_json(os.path.join(td, "legacy-draft.json"), legacy)
            open_project_file(page, legacy_path)
            legacy_banner = page.locator(".draft-banner.opened").inner_text()
            custom_vals = page.locator(".resolution-custom input").evaluate_all(
                "els => els.map(e => e.value)"
            )
            check("旧版草稿 JSON 升级到 v1 并能打开", "已从旧版格式（schema v0）升级到 schema v1" in legacy_banner
                  and "旧草稿_素材.mp4" in page.locator(".media-card").inner_text()
                  and page.locator("#resolutionSelect").input_value() == "custom"
                  and custom_vals == ["640", "360"]
                  and page.locator(".clip-node").count() == 1, f"{legacy_banner} {custom_vals}")
            shot(page, "06-legacy-migrated.png")
            before_error_clips = page.locator(".clip-node").count()
            before_error_source = page.locator(".media-card").inner_text()

            # ---------- 6. 报错路径：损坏 JSON / 字段非法 / 更高 schemaVersion ----------
            broken_path = os.path.join(td, "broken.dmproj.json")
            Path(broken_path).write_text("{broken json", encoding="utf-8")
            open_project_file(page, broken_path)
            err_text = page.locator(".project-banner").inner_text()
            check("损坏 JSON 给出结构化中文报错",
                  page.locator(".project-banner").get_attribute("data-error-code") == "INVALID_JSON"
                  and "不是有效的 JSON" in err_text, err_text)
            check("损坏 JSON 不破坏当前工程", page.locator(".clip-node").count() == before_error_clips
                  and page.locator(".media-card").inner_text() == before_error_source)
            shot(page, "07-error-invalid-json.png")

            bad_fields = {
                "format": "datamoshhhhh-project",
                "schemaVersion": 1,
                "savedAt": "2026-01-01T00:00:00.000Z",
                "app": {"name": "datamoshhhhh", "version": "0.1.0"},
                "project": {
                    "name": "坏字段",
                    "output": {"width": 1920, "height": 1080},
                    "sources": [{
                        "id": "m1", "name": "a.mp4", "originalName": "a.mp4",
                        "fileSize": 0, "lastModified": 0, "mime": "",
                        "frames": 10, "width": 1920, "height": 1080,
                        "nativeWidth": 1920, "nativeHeight": 1080,
                        "fps": 30, "durationSeconds": 1,
                    }],
                    "clips": [{
                        "id": "c1", "mediaId": "m1", "effect": "hack",
                        "from": 0, "to": 10, "rate": 0.5, "duration": 45,
                        "flowScale": 0.65, "flowAnchor": 1, "flowWindow": 2,
                        "repeat": 1, "keepKeys": False,
                    }],
                    "selectedId": None,
                    "lastRender": None,
                },
            }
            bad_fields_path = write_json(os.path.join(td, "bad-fields.json"), bad_fields)
            open_project_file(page, bad_fields_path)
            err_text = page.locator(".project-banner").inner_text()
            check("非法字段给出结构化中文报错",
                  page.locator(".project-banner").get_attribute("data-error-code") == "INVALID_EFFECT"
                  and "片段效果无效" in err_text and "project.clips[0].effect" in err_text, err_text)
            shot(page, "08-error-invalid-field.png")

            missing_field = dict(bad_fields)
            missing_field["project"] = dict(bad_fields["project"])
            del missing_field["project"]["clips"]
            missing_path = write_json(os.path.join(td, "missing-field.json"), missing_field)
            open_project_file(page, missing_path)
            err_text = page.locator(".project-banner").inner_text()
            check("缺失字段给出结构化中文报错",
                  page.locator(".project-banner").get_attribute("data-error-code") == "MISSING_FIELD"
                  and "project.clips" in err_text, err_text)

            future = dict(bad_fields)
            future["schemaVersion"] = 99
            future_path = write_json(os.path.join(td, "future-schema.json"), future)
            open_project_file(page, future_path)
            err_text = page.locator(".project-banner").inner_text()
            check("更高 schemaVersion 明确拒绝加载",
                  page.locator(".project-banner").get_attribute("data-error-code") == "SCHEMA_TOO_NEW"
                  and "此工程由更新版本保存" in err_text, err_text)
            check("所有失败加载均保留当前工程", page.locator(".clip-node").count() == before_error_clips)
            shot(page, "09-error-future-schema.png")

            # ---------- 7. localStorage 旧草稿读取迁移 ----------
            # 注意：当前页面有未保存内容时 beforeunload 会写草稿，所以用新页面读取，
            # 避免把测试注入的旧草稿/损坏草稿覆盖掉。
            page.evaluate(
                """(payload) => {
                  localStorage.removeItem('datamoshhhhh:v3:draft:v1:prev');
                  localStorage.removeItem('datamoshhhhh:v3:draft:v1:tmp');
                  localStorage.setItem('datamoshhhhh:v3:draft:v1', payload);
                }""",
                json.dumps(legacy, ensure_ascii=False),
            )

            def new_page():
                p = ctx.new_page()
                p.on("dialog", on_dialog)
                p.on("console", on_console)
                p.on("pageerror", lambda e: report["page_errors"].append(str(e)))
                return p

            p2 = new_page()
            p2.goto(URL, wait_until="domcontentloaded")
            p2.wait_for_timeout(900)
            restored_banner = p2.locator(".draft-banner").inner_text()
            check("localStorage 旧草稿刷新后迁移恢复",
                  "已恢复上次草稿" in restored_banner
                  and "已从旧版草稿格式升级到 schema v1" in restored_banner
                  and "旧草稿_素材.mp4" in p2.locator(".media-card").inner_text()
                  and p2.locator(".clip-node").count() == 1, restored_banner)
            shot(p2, "10-localstorage-legacy-migrated.png")

            # ---------- 8. localStorage 双槽原子化：cur 损坏回退 prev ----------
            p2.locator(".clip-node .effect-chip", has_text="滞留帧").click()
            p2.wait_for_timeout(800)
            cur_raw = p2.evaluate(f"localStorage.getItem('{DRAFT_KEY}')")
            prev_raw = p2.evaluate(f"localStorage.getItem('{PREV_KEY}')")
            tmp_raw = p2.evaluate(f"localStorage.getItem('{TMP_KEY}')")
            check("草稿以 v1 工程格式写入 cur 并保留 prev 双槽",
                  bool(cur_raw) and bool(prev_raw) and tmp_raw is None
                  and '"format":"datamoshhhhh-project"' in cur_raw
                  and '"schemaVersion":1' in cur_raw
                  and '"clips"' in cur_raw, f"cur={bool(cur_raw)} prev={bool(prev_raw)} tmp={bool(tmp_raw)}")
            cur_obj = json.loads(cur_raw)
            prev_obj = json.loads(prev_raw)
            report["draft_slots"] = {
                "curClipEffect": cur_obj["project"]["clips"][0]["effect"],
                "prevClipEffect": prev_obj["project"]["clips"][0]["effect"],
                "curHasFormat": cur_obj.get("format"),
            }
            check("双槽内容为相邻两次自动保存",
                  cur_obj["project"]["clips"][0]["effect"] == "glide"
                  and prev_obj["project"]["clips"][0]["effect"] == "copy",
                  str(report["draft_slots"]))
            # 破坏 cur 后用新页面加载，验证回退 prev
            p2.evaluate(f"localStorage.setItem('{DRAFT_KEY}', '{{broken json')")
            p3 = new_page()
            p3.goto(URL, wait_until="domcontentloaded")
            p3.wait_for_timeout(900)
            recovered = p3.locator(".draft-banner.recovered")
            rec_text = recovered.inner_text() if recovered.count() else ""
            check("cur 损坏时回退 prev 并有明确提示",
                  recovered.count() == 1 and "已回退到上一份自动保存的草稿" in rec_text
                  and "当前草稿已损坏" in rec_text, rec_text)
            check("回退后工程内容仍可用且恢复上一份状态",
                  p3.locator(".media-card").count() == 1
                  and p3.locator(".clip-node").count() == 1
                  and p3.locator(".clip-node .effect-chip.active").inner_text().strip() == "复制帧")
            shot(p3, "11-draft-fallback-prev.png")

            # 两份都损坏时明确报损坏，不崩溃
            p3.evaluate(
                f"""() => {{
                  localStorage.setItem('{DRAFT_KEY}', '{{broken json');
                  localStorage.setItem('{PREV_KEY}', 'not json either');
                }}"""
            )
            p4 = new_page()
            p4.goto(URL, wait_until="domcontentloaded")
            p4.wait_for_timeout(700)
            corrupt = p4.locator(".draft-banner.corrupt")
            check("cur 与 prev 都损坏时提示无法恢复",
                  corrupt.count() == 1 and "已损坏，无法恢复" in corrupt.inner_text(),
                  corrupt.inner_text() if corrupt.count() else "no banner")
            shot(p4, "12-draft-both-corrupt.png")
            page = p4

            # ---------- 9. 解析器 API 额外校验（原型污染防护） ----------
            api_result = page.evaluate(
                """async () => {
                  const mod = await import('/src/v3/projectFile.ts');
                  const polluted = JSON.parse('{"format":"datamoshhhhh-project","schemaVersion":1,"__proto__":{"polluted":true},"project":{"name":"<b>x</b>","output":{"width":1920,"height":1080},"sources":[],"clips":[],"selectedId":null,"__proto__":{"polluted2":true}}}');
                  const ok = mod.parseProject(polluted);
                  const bad = mod.parseProject('{"format":"datamoshhhhh-project","schemaVersion":1,"project":{"output":{"width":99999,"height":"oops"},"sources":[],"clips":[]}}');
                  return {
                    okOk: ok.ok,
                    pollutedProto: ({}).polluted === true,
                    pollutedState: ok.ok ? ({}.polluted2 === true) : null,
                    warnings: ok.ok ? ok.warnings.length : 0,
                    badOk: bad.ok,
                    badCode: bad.ok ? null : bad.error.code,
                  };
                }"""
            )
            check("解析器忽略 __proto__ 且不污染原型",
                  api_result["okOk"] and not api_result["pollutedProto"]
                  and api_result["pollutedState"] is False, str(api_result))
            check("解析器对非法数字字段返回结构化错误",
                  api_result["badOk"] is False and api_result["badCode"] == "INVALID_FIELD", str(api_result))

            # 另开一个页面验证 Ctrl+S 快捷键（无 FSA 时走下载）
            page2 = new_page()
            page2.goto(URL, wait_until="networkidle")
            page2.evaluate("localStorage.clear()")
            page2.reload(wait_until="networkidle")
            page2.wait_for_timeout(300)
            page2.set_input_files('input[type="file"] >> nth=0', [NORMAL])
            page2.wait_for_selector(".media-card .badge.ok", timeout=60000)
            page2.locator(".media-card .btn.primary", has_text="接到链尾").first.click()
            page2.wait_for_selector(".clip-node")
            with page2.expect_download() as dl_info2:
                page2.keyboard.press("Control+s")
            dl2 = dl_info2.value
            check("Ctrl+S 触发工程保存下载", dl2.suggested_filename.endswith(".dmproj.json"), dl2.suggested_filename)
            page2.close()

            browser.close()
    finally:
        shutil.rmtree(td, ignore_errors=True)

    check("无 pageerror", len(report["page_errors"]) == 0, str(report["page_errors"]))
    check("无非预期的控制台错误", len(report["console_errors"]) == 0, str(report["console_errors"]))
    report["ok"] = len(report["failed"]) == 0
    (HERE / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "ok": report["ok"],
        "steps": len(report["steps"]),
        "shots": len(report["shots"]),
        "expected_offline_health_console": len(report["console_errors_expected_offline_health"]),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
