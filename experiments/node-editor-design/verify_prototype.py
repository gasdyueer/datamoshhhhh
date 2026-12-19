import json, subprocess, sys, time, os
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
PORT = 5311
URL = f"http://127.0.0.1:{PORT}/prototype.html"
SHOTS = ROOT / "shots"
SHOTS.mkdir(exist_ok=True)
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"], cwd=str(ROOT), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(0.7)
errors = []

def clean_shot(page, name, full_page=True):
    page.evaluate("document.querySelector('#toastWrap').innerHTML = ''; window.scrollTo(0, 0);")
    page.wait_for_timeout(180)
    page.screenshot(path=str(SHOTS / name), full_page=full_page)
    report["shots"].append(name)
report = {"steps": [], "shots": [], "console_errors": [], "page_errors": []}
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(f"{m.type}: {m.text}") if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.goto(URL, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(300)

        # 1 empty
        assert page.locator(".empty-card").count() == 1
        assert "一条链" in page.locator(".empty-card").inner_text()
        clean_shot(page, "01-empty.png")
        report["steps"].append("01-empty ok")

        # 2 add samples
        page.click('[data-action="add-sample-all"]')
        page.wait_for_timeout(450)
        clean_shot(page, "02-importing.png", False)
        # wait until ready medias >= 3 and error card appears
        page.wait_for_function("document.querySelectorAll('.media-card .badge.ok').length >= 3 && document.querySelectorAll('.media-card.is-error').length >= 1", timeout=10000)
        report["steps"].append("02 media imported (3 ready, 1 error)")
        clean_shot(page, "03-sources-ready.png", False)

        # 3 add first clip from empty timeline
        page.click('.empty-card [data-action="add-clip"]')
        page.wait_for_timeout(400)
        assert page.locator(".clip-node").count() == 1
        report["steps"].append("03 first clip added")

        # add more clips using media cards
        page.locator('.media-card .btn.primary', has_text="接到链尾").nth(1).click()
        page.wait_for_timeout(250)
        page.locator('.media-card .btn.primary', has_text="接到链尾").nth(0).click()
        page.wait_for_timeout(350)
        assert page.locator(".clip-node").count() == 3
        report["steps"].append("04 three clips")
        clean_shot(page, "04-three-clips.png")

        # 4 edit params on selected clip (clip 3 currently selected)
        node = page.locator(".clip-node.selected")
        # change effect to glide
        node.locator('[data-action="set-effect"][data-effect="glide"]').click()
        page.wait_for_timeout(200)
        node = page.locator(".clip-node.selected")
        assert node.locator('[data-effect="glide"].active').count() == 1
        # change duration number to 60 (clamped path test 999 -> 300)
        num = node.locator('input[type="number"][data-param="duration"]')
        num.fill("999")
        num.press("Tab")
        page.wait_for_timeout(200)
        assert num.input_value() == "300", num.input_value()
        note = node.locator('[data-note$=":duration"]').inner_text()
        assert "已调整" in note, note
        report["steps"].append("05 glide + clamp note ok")
        # slider change repeat on first clip
        first = page.locator(".clip-node").nth(0)
        repeat_range = first.locator('input[type="range"][data-param="repeat"]')
        repeat_range.evaluate("el => { el.value = '3'; el.dispatchEvent(new Event('input', {bubbles:true})); }")
        page.wait_for_timeout(150)
        assert "重复 3 次" in first.locator('[data-out^="clip-result-"]').inner_text()
        report["steps"].append("06 repeat slider live update ok")

        # select first clip for inspector preview
        first.locator(".node-title").click()
        page.wait_for_timeout(250)
        assert page.locator("#previewCanvas").count() == 1
        page.click("#previewPlayBtn")
        page.wait_for_timeout(500)
        page.click("#previewPlayBtn")
        clean_shot(page, "05-selected-preview.png", False)
        report["steps"].append("07 preview play/pause ok")

        # 5 reorder with button
        order_before = page.locator(".clip-node .node-title").all_inner_texts()
        page.locator(".clip-node").nth(1).locator('[data-action="move-up"]').click()
        page.wait_for_timeout(200)
        order_after = page.locator(".clip-node .node-title").all_inner_texts()
        assert order_before != order_after
        report["steps"].append(f"08 reorder ok {order_before} -> {order_after}")
        # undo
        page.keyboard.press("Control+z")
        page.wait_for_timeout(200)
        assert page.locator(".clip-node .node-title").all_inner_texts() == order_before
        report["steps"].append("09 undo ok")
        # drag reorder (handle -> node 2 lower half => after node 2)
        try:
            page.evaluate("document.querySelector('.clip-node').scrollIntoView({block:'center'})")
            page.wait_for_timeout(200)
            hb = page.locator(".clip-node").nth(0).locator(".drag-handle").bounding_box()
            tb = page.locator(".clip-node").nth(1).bounding_box()
            page.mouse.move(hb["x"] + hb["width"] / 2, hb["y"] + hb["height"] / 2)
            page.mouse.down()
            page.wait_for_timeout(120)
            page.mouse.move(hb["x"] + 12, hb["y"] + 14, steps=4)
            page.mouse.move(tb["x"] + tb["width"] * 0.6, tb["y"] + 280, steps=12)
            page.wait_for_timeout(120)
            page.mouse.up()
            page.wait_for_timeout(350)
            order_drag = page.locator(".clip-node .node-title").all_inner_texts()
            assert order_drag != order_before, "drag did not reorder"
            page.keyboard.press("Control+z")
            page.wait_for_timeout(200)
            report["steps"].append(f"09b drag reorder ok {order_before} -> {order_drag}")
        except Exception as e:
            report["steps"].append(f"09b drag reorder failed: {e}")
            page.keyboard.press("Escape")
        # insert at connector position 1
        page.locator(".conn-insert").nth(1).click()
        page.wait_for_timeout(250)
        assert page.locator(".clip-node").count() == 4
        page.keyboard.press("Control+z")
        page.wait_for_timeout(200)
        assert page.locator(".clip-node").count() == 3
        report["steps"].append("09c insert-at connector + undo ok")

        # 6 flow effect offline block
        page.locator(".clip-node").nth(0).locator('[data-action="set-effect"][data-effect="flow"]').click()
        page.wait_for_timeout(250)
        assert page.locator(".clip-node.selected .callout.warn").count() == 1
        assert page.locator(".output-node .callout.warn").count() >= 1
        render_btn = page.locator('.output-node [data-action="render-start"]')
        assert render_btn.is_disabled()
        clean_shot(page, "06-flow-blocked.png")
        report["steps"].append("10 flow blocked state ok")

        # toggle flow from topbar popover
        page.click("#flowPill")
        page.wait_for_timeout(150)
        assert page.locator("#flowPopover").is_visible()
        clean_shot(page, "07-flow-popover.png", False)
        page.locator('#flowPopover [data-action="flow-toggle"]').click()
        page.wait_for_timeout(200)
        assert "已连接" in page.locator("#flowPill").inner_text()
        page.locator('#flowOverlayClose') if False else None
        page.keyboard.press("Escape")
        page.wait_for_timeout(200)
        assert page.locator(".clip-node.selected .callout.warn").count() == 0
        assert not page.locator('.output-node [data-action="render-start"]').is_disabled()
        report["steps"].append("11 flow online toggle ok")

        # 7 render start, screenshot progress, cancel
        page.locator('.output-node [data-action="render-start"]').click()
        page.wait_for_timeout(700)
        assert page.locator("#renderBar").count() == 1
        clean_shot(page, "08-rendering.png")
        page.locator('[data-action="render-cancel"]').click()
        page.wait_for_timeout(250)
        assert "已取消" in page.locator(".output-node").inner_text()
        assert page.locator(".result-card").count() == 0
        report["steps"].append("12 render cancel ok")

        # 8 render to completion
        page.locator('.output-node [data-action="render-start"]').click()
        page.wait_for_timeout(900)
        p1 = page.evaluate("document.querySelector('#renderPct') ? document.querySelector('#renderPct').textContent : ''")
        page.wait_for_function("document.querySelector('.result-card') !== null", timeout=12000)
        assert page.locator(".result-card").count() == 1
        clean_shot(page, "09-rendered.png")
        report["steps"].append(f"13 render complete ok (mid pct sample {p1})")

        # 9 render again, keeps old result during render, cancel keeps old
        page.locator('.output-node [data-action="render-start"]').click()
        page.wait_for_timeout(400)
        assert page.locator(".result-card").count() == 1
        assert "旧成片保留" in page.locator(".result-card").inner_text()
        page.locator('[data-action="render-cancel"]').click()
        page.wait_for_timeout(250)
        assert page.locator(".result-card").count() == 1
        report["steps"].append("14 old result preserved during render/cancel ok")

        # 10 resolution mismatch + resize
        page.select_option("#resolutionSelect", "854x480")
        page.wait_for_timeout(250)
        assert page.locator(".output-node .callout.warn").count() >= 1
        assert page.locator('.output-node [data-action="render-start"]').is_disabled()
        page.locator('[data-action="resize-all"]').click()
        page.wait_for_timeout(1100)
        assert not page.locator('.output-node [data-action="render-start"]').is_disabled()
        report["steps"].append("15 resolution mismatch + resize ok")

        # 11 delete media used by clips -> confirm modal
        page.locator('.media-card', has_text="街拍_奔跑").locator('[data-action="delete-media"]').click()
        page.wait_for_timeout(200)
        assert page.locator(".modal").count() == 1
        clean_shot(page, "10-delete-confirm.png", False)
        page.locator('[data-action="modal-cancel"]').click()
        page.wait_for_timeout(150)
        assert page.locator(".modal").count() == 0
        report["steps"].append("16 delete protection modal ok")

        # 12 refresh restores draft
        clips_before = page.locator(".clip-node").count()
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(500)
        assert page.locator(".clip-node").count() == clips_before
        assert page.locator(".result-card").count() == 1
        report["steps"].append("17 refresh restores draft ok")
        clean_shot(page, "11-restored.png")

        # 13 remove flow clip / delete with keyboard and undo
        page.locator(".clip-node").nth(0).locator(".node-title").click()
        page.wait_for_timeout(150)
        page.keyboard.press("Delete")
        page.wait_for_timeout(200)
        assert page.locator(".clip-node").count() == clips_before - 1
        page.keyboard.press("Control+z")
        page.wait_for_timeout(200)
        assert page.locator(".clip-node").count() == clips_before
        report["steps"].append("18 keyboard delete + undo ok")

        # 14 mobile screenshot
        mobile = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=1)
        mp = mobile.new_page()
        mp.goto(URL, wait_until="networkidle")
        mp.evaluate("localStorage.clear()")
        mp.reload(wait_until="networkidle")
        mp.wait_for_timeout(250)
        clean_shot(mp, "12-mobile-empty.png")
        mp.click('[data-action="add-sample-all"]')
        mp.wait_for_timeout(1900)
        mp.click('.empty-card [data-action="add-clip"]')
        mp.wait_for_timeout(300)
        clean_shot(mp, "13-mobile-chain.png")
        report["steps"].append("19 mobile screenshots ok")
        mobile.close()

        browser.close()
finally:
    server.terminate()

report["console_errors"] = errors
print(json.dumps(report, ensure_ascii=False, indent=2))
if errors:
    sys.exit(1)
