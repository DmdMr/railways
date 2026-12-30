"""Optional Chromium test using Playwright and a temporary SQLite database."""

import os
import secrets
import tempfile

import httpx
from playwright.sync_api import sync_playwright

from postgres_check import server


def main():
    with tempfile.TemporaryDirectory() as tmp:
        pw = secrets.token_urlsafe()
        env = dict(
            os.environ,
            DATABASE_URL="sqlite:///" + tmp + "/db",
            BOOTSTRAP_ADMIN_USERNAME="demo",
            BOOTSTRAP_ADMIN_PASSWORD=pw,
            SESSION_COOKIE_SECURE="false",
        )
        with (
            server(env) as url,
            httpx.Client(base_url=url, trust_env=False) as c,
            sync_playwright() as playwright,
        ):
            c.post(
                "/api/auth/login", json={"username": "demo", "password": pw}
            ).raise_for_status()
            station = "Восточная"
            row = dict(
                station=station,
                work_date="2026-12-30",
                workshop="КСЦ",
                front="Стан (путь №2)",
                schedule_time="09:00-11:00",
                start_at="2026-12-30T09:30",
                end_at="2026-12-30T10:35",
                plan_wagons=12,
                fact_wagons=10,
            )
            c.post(
                "/api/wagon/import-excel/commit",
                json=dict(station=station, rows=[row] * 260),
            ).raise_for_status()
            b = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
            errors = []
            page = b.new_page(viewport={"width": 1440, "height": 940})
            page.set_default_timeout(10000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: d.accept())
            page.on(
                "response",
                lambda r: print(r.status, r.url) if r.status >= 400 else None,
            )
            page.add_init_script("""
                const set = Storage.prototype.setItem;
                const get = Storage.prototype.getItem;
                Storage.prototype.getItem = function(key) {
                    if (key.startsWith("railways.grid.") && !get.call(this,key))
                        set.call(this,key,'{"order":[]}');
                    return get.call(this,key);
                };
            """)
            page.goto(url)
            page.fill("#loginUser", "demo")
            page.fill("#loginPass", pw)
            page.press("#loginPass", "Enter")
            cell = page.locator('td[data-c="12"]').first
            cell.wait_for()
            page.locator("#bottomScrollWrap").scroll_into_view_if_needed()

            assert 10 < page.locator("tr[data-index]").count() < 80
            print(
                "height",
                page.locator("tr[data-index]").first.bounding_box(),
                page.locator("tr[data-index]").count(),
            )
            assert page.locator(".sheetResize").count() == 18
            header = page.locator("#journalMainTable th").nth(1)
            rect = header.bounding_box()
            x, y = rect["x"] + rect["width"] - 5, rect["y"] + 15
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + 70, y, steps=8)
            page.mouse.up()
            assert abs(header.bounding_box()["width"] - rect["width"] - 70) < 2
            cell.click()
            page.keyboard.type("35")
            assert cell.locator("input").input_value() == "35"
            page.keyboard.press("Escape")
            cell.dblclick()
            page.keyboard.press("Control+a")
            page.keyboard.type("wrong")
            page.keyboard.press("Enter")
            assert cell.locator("input").count()
            page.keyboard.press("Escape")
            assert cell.inner_text() == "12"
            cell.dblclick()
            page.keyboard.press("Control+a")
            page.keyboard.type("25")
            page.keyboard.press("Enter")
            page.wait_for_function(
                '''()=>document.querySelector('td[data-c="12"]').textContent==="25"'''
            )
            print("save", cell.inner_text(), page.inner_text("#sheetStatus"))
            assert cell.inner_text() == "25"
            page.click("#sheetUndo")
            page.wait_for_function(
                '''()=>document.querySelector('td[data-c="12"]').textContent==="12"'''
            )
            assert cell.inner_text() == "12"
            cell.click()
            page.evaluate(
                r"""()=>{const d=new DataTransfer();d.setData('text/plain','33\t23\n35\t25');document.querySelector('#bottomScrollWrap').dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true}))}"""
            )
            page.wait_for_function(
                '''()=>document.querySelector('td[data-c="12"]').textContent==="33"'''
            )
            print("paste", cell.inner_text(), page.inner_text("#sheetStatus"))
            assert cell.inner_text() == "33"
            page.keyboard.press("Shift+ArrowRight")
            assert page.inner_text("#sheetAddress") == "M1–N1"
            current = (
                c.get("/api/wagon/entries", params={"station": station, "limit": 150})
                .raise_for_status()
                .json()["items"][0]
            )
            assert current["plan_wagons"] == 33
            c.patch(
                "/api/wagon/grid",
                json=dict(
                    station=station,
                    rows=[
                        dict(
                            id=current["_id"],
                            revision=current["revision"],
                            fields={"plan_wagons": 37},
                        )
                    ],
                ),
            ).raise_for_status()
            page.wait_for_function(
                """()=>document.querySelector('td[data-c="12"]').textContent==="37" """
            )
            assert page.inner_text("#sheetAddress") == "—"
            with page.expect_response(
                lambda res: res.url.endswith("/api/wagon/grid")
            ) as restored:
                page.click("#sheetUndo")
            assert restored.value.status == 409
            assert cell.inner_text() == "37"

            page.locator("#bottomScrollWrap").evaluate(
                "(el)=>el.scrollTop=el.scrollHeight"
            )
            page.locator('tr[data-index="149"]').wait_for()
            print(
                "last", page.locator("tr[data-index]").last.get_attribute("data-index")
            )
            assert (
                page.locator("tr[data-index]").last.get_attribute("data-index") == "149"
            )
            page.click("#tableLimitBar button")
            page.wait_for_function(
                "()=>document.querySelector('#tableLimitBar').textContent.includes('260 из 260')"
            )
            assert "260" in page.inner_text("#tableLimitBar")
            page.click("summary")
            page.locator("#sheetMenu input").nth(1).uncheck()
            assert not page.locator('td[data-c="0"]').count()
            page.reload()
            cell.wait_for()
            assert not page.locator('td[data-c="0"]').count()
            assert not errors, errors
            print("browser OK")
            b.close()


if __name__ == "__main__":
    main()
