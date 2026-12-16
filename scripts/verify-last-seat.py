"""Use real loopback HTTP and Chrome. Capture reproducible checkpoints (not live timing)."""
from pathlib import Path
import subprocess
import sys
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
proc = subprocess.Popen(['node', 'examples/last-seat/server.mjs'], cwd=root, stdout=subprocess.PIPE, text=True)
try:
    url = proc.stdout.readline().strip()
    assert url.startswith('http://127.0.0.1:')
    with sync_playwright() as api:
        browser = api.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(viewport={'width': 1100, 'height': 660}, locale='zh-CN')
        page.goto(url)
        def frame(name, message, count):
            expect(page.get_by_role('status')).to_contain_text(message)
            expect(page.locator('#count')).to_have_text(str(count))
            expect(page.locator('#book')).to_be_enabled()
            page.screenshot(path=str(out/(name+'.png')))
            print('PASS', name, message, count)
        frame('race-0','仅剩一个名额',1)
        page.locator('#race').click()
        frame('race-1','预约成功',0)
        expect(page.get_by_role('status')).to_contain_text('名额已满')
        page.locator('#reset').click()
        frame('retry-0','已重置',1)
        page.locator('#fail').click()
        frame('retry-1','请求失败',1)
        page.get_by_role('button',name='重试预约').click()
        frame('retry-2','预约成功',0)
        page.locator('#book').click()
        frame('retry-3','重复请求',0)
        browser.close()
finally:
    proc.terminate()
    proc.wait(timeout=5)
for name in ('race','retry'):
    subprocess.run(['ffmpeg','-v','error','-y','-framerate','1/2','-i',str(out/(name+'-%d.png')),
        '-vf','fps=24,format=yuv420p','-c:v','libx264','-movflags','+faststart',str(out/(name+'.mp4'))], check=True)
    subprocess.run(['ffmpeg','-v','error','-xerror','-i',str(out/(name+'.mp4')),'-f','null','-'],check=True)
