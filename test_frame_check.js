const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });

  console.log('[접속] 대법원 경매 사이트...');
  await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', {
    waitUntil: 'domcontentloaded',
    timeout: 30000
  });

  // 충분히 대기
  await page.waitForTimeout(5000);

  // 메인 페이지 제목
  const title = await page.title();
  console.log('[페이지 제목]', title);

  // iframe 목록 확인
  const frames = page.frames();
  console.log('\n[프레임 목록]');
  frames.forEach((f, i) => console.log(`  ${i}: url=${f.url()}, name=${f.name()}`));

  // 각 프레임에서 검색버튼 찾기
  for (const f of frames) {
    try {
      const hasBtn = await f.evaluate(() => !!document.getElementById('mf_wfm_mainFrame_btn_gdsDtlSrch'));
      const hasCourt = await f.evaluate(() => !!document.getElementById('mf_wfm_mainFrame_sbx_rletCortOfc'));
      if (hasBtn || hasCourt) {
        console.log(`\n[발견] 프레임 url=${f.url()} / 버튼=${hasBtn}, 법원select=${hasCourt}`);
      }
    } catch {}
  }

  // 메인 페이지에서 버튼 ID 패턴 검색
  const allIds = await page.evaluate(() =>
    [...document.querySelectorAll('[id]')].map(el => el.id).filter(id => id.includes('btn') || id.includes('sbx') || id.includes('srch')).slice(0, 20)
  );
  console.log('\n[메인페이지 관련 ID들]', allIds);

  await page.screenshot({ path: 'screenshot_frame_check.png' });
  await browser.close();
})();
