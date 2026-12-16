"""先 pnpm build；使用 Python Playwright 和本机 Chrome 在临时目录验证合成数据。"""
import os, sys, shutil, json, subprocess, tempfile, socket
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root=Path(__file__).resolve().parents[1]
out=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else Path(tempfile.mkdtemp())
out.mkdir(exist_ok=True,parents=True)
cases=['ADVICE','EMPTY','MERGED','CHECK_PERMISSION','MISSING_DEPENDENCY','INCOMPLETE_DIFF','AWAITING_MERGE']

def verify(browser, case):
    with tempfile.TemporaryDirectory(prefix='af-browser-',dir='/tmp') as temp:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port=sock.getsockname()[1]
        env=dict(HOME=temp,TMPDIR=temp,LANG='en_US.UTF-8',PATH='/usr/bin:/bin',GIT_CONFIG_NOSYSTEM='1')
        proc=subprocess.Popen([shutil.which('node'),'--import','./packages/kernel/node_modules/tsx/dist/loader.mjs',
            'scripts/delivery-fixture.mts',str(port),case],cwd=root,env=env,stdout=subprocess.PIPE,text=True)
        url=f'http://127.0.0.1:{port}/'
        try:
            assert any(line.startswith('AF_READY') for line in proc.stdout),'fixture did not start'
            for width in [1280,1440]:
                page=browser.new_page(viewport={'width':width,'height':860},locale='zh-CN')
                page.set_default_timeout(6000)
                issues=[]
                page.on('pageerror',lambda e:issues.append(str(e)))
                page.route('**/*',lambda r: r.continue_() if r.request.url.startswith(url) else r.abort())
                page.goto(url,wait_until='domcontentloaded')
                page.get_by_text('内核已连接',exact=True).first.wait_for()
                if case=='ADVICE':
                    preview=page.get_by_test_id('route-preview')
                    expect(preview).to_contain_text('可双成员并行')
                    preview.locator('summary').first.click()
                    expect(preview).to_contain_text('Codex')
                    preview.get_by_role('spinbutton').fill('1')
                    expect(preview).to_contain_text('需人工决定')
                    expect(preview).to_contain_text('至少需要 2 次')
                    confirm=page.get_by_role('button',name='确认方案，立即派发')
                    expect(confirm).to_be_disabled()
                    page.screenshot(path=str(out/f'budget-{width}.png'))
                    preview.get_by_role('spinbutton').fill('2')
                    expect(preview).to_contain_text('可双成员并行')
                    expect(confirm).to_be_enabled()
                    assert page.request.get(url+'api/bootstrap').json()['activeSession']['threads']==[]
                else:
                    expect(page.get_by_test_id('footer-agents-popover-trigger')).to_contain_text('0 人可用')
                assert '运行 1/0' not in page.locator('body').inner_text()
                if case not in ('EMPTY','ADVICE'):
                    card=page.locator('[data-reason="'+case+'"]').first
                    card.wait_for()
                    expect(card).to_contain_text('已回传')
                    summary=card.locator('summary').filter(has_text='提交与检查')
                    summary.focus()
                    page.keyboard.press('Enter')
                    expect(summary.locator('..')).to_have_attribute('open','')
                    expect(card).to_contain_text('基线')
                    for btn in card.get_by_role('button').all():
                        assert btn.evaluate('(el)=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=window.innerWidth')
                    with page.expect_download() as dl:
                        card.get_by_text('导出接班单').click()
                    text=dl.value.path().read_text()
                    assert all(s not in text for s in ['DO_NOT_EXPORT','demo-cli-v1','demo-api-v1','最后一个名额','src/booking.ts','并发预约仅一次成功',temp])
                    assert json.loads(text)['reason']==case
                    summary.click()
                    ledger=card.get_by_test_id('run-cost')
                    ledger.locator('summary').click()
                    expect(ledger).to_contain_text('复核')
                    expect(ledger).to_contain_text('金额未知')
                    expect(ledger).to_contain_text('USD 0.0022')
                    usage=json.loads(text)['usage']
                    assert len(usage['rows'])==2 and usage['input']==3500 and usage['unpriced']==1
                    if case=='MISSING_DEPENDENCY':
                        page.screenshot(path=str(out/f'ledger-{width}.png'))
                    ledger.locator('summary').click()
                    if case=='INCOMPLETE_DIFF':
                        card.get_by_text('差异范围',exact=False).first.click()
                        expect(card).to_contain_text('旁路摘要 0/3')
                        card.get_by_text('定位影响',exact=False).first.click()
                        page.get_by_test_id('view-tab-2d').click()
                        expect(page.locator('[data-testid^="agent-task-node-"][data-impacted]')).to_have_count(2)
                        page.wait_for_timeout(650)
                        page.screenshot(path=str(out/f'impact-2d-{width}.png'))
                        page.get_by_test_id('view-tab-3d').click()
                        tags=page.locator('button[data-impacted]')
                        expect(tags).to_have_count(2)
                        expect(tags.first).to_be_visible(timeout=12000)
                        page.wait_for_timeout(900)
                        boxes=[tag.bounding_box() for tag in tags.all()]
                        assert abs(boxes[0]['y']-boxes[1]['y'])>=24 or abs(boxes[0]['x']-boxes[1]['x'])>=180
                        page.screenshot(path=str(out/f'impact-3d-{width}.png'))
                        page.get_by_test_id('view-tab-2d').click()
                        card.get_by_text('取消高亮',exact=False).first.click()
                        expect(page.locator('[data-impacted]')).to_have_count(0)
                        draft=page.get_by_placeholder('输入研发指令').first
                        draft.fill('保留草稿')
                        card.get_by_text('带回原指令 · 不发送').click()
                        expect(draft).to_have_value('保留草稿 避免最后一个名额被重复预约')
                    if case=='AWAITING_MERGE':
                        page.screenshot(path=str(out/f'receipt-{width}.png'))
                        card.get_by_text('只核对目标').click()
                        expect(card.get_by_role('alert')).to_contain_text('草稿')
                        assert (Path(temp)/'last-seat/notes.txt').read_text()=='draft'
                        page.get_by_text('等我处理 1 ↗',exact=True).first.click()
                        page.get_by_text('等我处理 · 1',exact=True).first.wait_for()
                        page.get_by_label('关闭历史抽屉').wait_for()
                        page.locator('aside').filter(has_text='等我处理 · 1').get_by_text('验收通过，待合入',exact=True).click()
                        page.get_by_label('关闭历史抽屉').wait_for(state='detached')
                        page.get_by_test_id('view-tab-2d').click()
                        expect(page.get_by_test_id('flow-run-summary')).to_contain_text('验收通过，待合入')
                        page.locator('summary').filter(has_text='交付回执').first.click()
                        expect(page.locator('[data-reason="AWAITING_MERGE"]:visible')).to_have_count(2)
                        page.locator('summary').filter(has_text='交付回执').first.click()
                assert not issues,issues
                page.wait_for_timeout(650)  # 等待布局过渡和拓扑 fitView，断言不依赖定时
                page.screenshot(path=str(out/f'{case}-{width}.png'))
                print('PASS',case,width,flush=True)
                if case=='AWAITING_MERGE' and width==1440:
                    workspace=Path(temp)/'last-seat'
                    (workspace/'notes.txt').rename(Path(temp)/'my-draft')
                    subprocess.run(['git','merge','--ff-only','agentoffice/run-demo'],cwd=workspace,env=env,check=True)
                    page.reload()
                    page.get_by_text('只核对目标',exact=True).first.click()
                    page.locator('[data-reason="MERGED"]').first.wait_for()
                    payload=page.request.get(url+'api/bootstrap').json()
                    cards=[m for m in payload['activeSession']['messages'] if (m.get('planPayload') or {}).get('previousPlanId')=='plan_demo']
                    assert len(cards)==1 and cards[0]['planPayload']['status']=='PENDING'
                    print('PASS browser POST → exact manual merge → single pending card')
                page.close()
        except Exception:
            if 'page' in locals():
                print(page.locator('body').inner_text()[-550:],issues,flush=True)
                page.screenshot(path=str(out/'failed.png'))
            raise
        finally:
            if proc.poll() is None: proc.terminate()
            try:proc.wait(timeout=5)
            except subprocess.TimeoutExpired:proc.kill();proc.wait()

with sync_playwright() as api:
    browser=api.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking'])
    try:
        for case in cases: verify(browser,case)
    finally:
        browser.close()
