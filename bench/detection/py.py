# python py.py selenium|uc|seleniumbase|nodriver URL headed|headless
import sys, time, asyncio, shutil, tempfile, os
tool, url, mode = sys.argv[1:4]; headless = mode == "headless"; binary = os.environ["BROWSER"]
chromedriver = os.environ["CHROMEDRIVER"]
def drive(d):
    d.get(url)
    for _ in range(200):
        if d.title == "ready": break
        time.sleep(0.1)
    d.execute_script("return document.querySelector('#go').textContent")
    from selenium.webdriver.common.by import By
    d.find_element(By.CSS_SELECTOR, "#go").click(); time.sleep(0.3)
    d.switch_to.frame(d.find_element(By.CSS_SELECTOR, "#box")); d.find_element(By.CSS_SELECTOR, "#inner").click(); time.sleep(1.5)
    d.quit()
if tool == "selenium":
    from selenium import webdriver
    o = webdriver.ChromeOptions(); o.binary_location = binary
    for a in ["--no-sandbox", "--disable-gpu"] + (["--headless=new"] if headless else []): o.add_argument(a)
    drive(webdriver.Chrome(options=o, service=webdriver.ChromeService(chromedriver)))
elif tool == "uc":
    import undetected_chromedriver as uc
    own = os.path.join(tempfile.mkdtemp(), "chromedriver"); shutil.copy(os.path.realpath(chromedriver), own)
    o = uc.ChromeOptions(); o.add_argument("--disable-gpu")
    drive(uc.Chrome(options=o, headless=headless, browser_executable_path=binary, driver_executable_path=own, version_main=159, no_sandbox=True))
elif tool == "seleniumbase":
    from seleniumbase import Driver
    drive(Driver(uc=True, headless=headless, binary_location=binary, no_sandbox=True, disable_gpu=True))
elif tool == "seleniumbase-cdp":
    from seleniumbase import Driver
    d = Driver(uc=True, headless=headless, binary_location=binary, no_sandbox=True, disable_gpu=True)
    d.uc_activate_cdp_mode(url)
    for _ in range(200):
        if d.cdp.get_title() == "ready": break
        time.sleep(0.1)
    d.cdp.evaluate("document.querySelector('#go').textContent")
    d.cdp.click("#go"); time.sleep(0.3)
    try: d.cdp.nested_click("#box", "#inner")
    except Exception as e: print("inner:", e)
    time.sleep(1.5); d.quit()
elif tool == "nodriver":
    import nodriver
    async def main():
        b = await nodriver.start(headless=headless, browser_executable_path=binary, sandbox=False, browser_args=["--disable-gpu"])
        t = await b.get(url)
        for _ in range(200):
            if await t.evaluate("document.title") == "ready": break
            await asyncio.sleep(0.1)
        await t.evaluate("document.querySelector('#go').textContent")
        await (await t.select("#go")).mouse_click(); await asyncio.sleep(0.3)
        await t.mouse_click(350, 330); await asyncio.sleep(1.5)
        b.stop()
    nodriver.loop().run_until_complete(main())
