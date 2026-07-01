const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', {
    waitUntil: 'domcontentloaded', timeout: 30000
  });
  await page.waitForSelector('#mf_wfm_mainFrame_sbx_rletCortOfc', { timeout: 20000 });

  // 법원 목록 전체 조회
  const courts = await page.evaluate(() => {
    const sel = document.getElementById('mf_wfm_mainFrame_sbx_rletCortOfc');
    return [...sel.options].map(o => ({ value: o.value, text: o.text, index: o.index }));
  });
  console.log('[법원 목록]');
  courts.forEach(c => console.log(`  ${c.index}: ${c.value} = ${c.text}`));

  // 현재 날짜 범위 확인
  const dates = await page.evaluate(() => {
    const start = document.getElementById('mf_wfm_mainFrame_cal_rletPerdStr_input');
    const end = document.getElementById('mf_wfm_mainFrame_cal_rletPerdEnd_input');
    return { start: start?.value, end: end?.value };
  });
  console.log('\n[기본 날짜 범위]', dates);

  // 현재 statusText 샘플 (서울중앙 기본 검색 결과)
  await page.click('#mf_wfm_mainFrame_btn_gdsDtlSrch');
  await page.waitForTimeout(3000);
  await page.waitForSelector('#mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody', { timeout: 15000 });

  const statusSamples = await page.evaluate(() => {
    const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
    const rows = [...tbody.querySelectorAll('tr')];
    const samples = [];
    for (let i = 1; i < rows.length && samples.length < 5; i += 2) {
      const statusText = rows[i]?.querySelector('td:nth-child(3)')?.innerText?.trim();
      samples.push(statusText);
    }
    return samples;
  });
  console.log('\n[statusText 샘플 (서울중앙)]');
  statusSamples.forEach(s => console.log(' ', JSON.stringify(s)));

  await browser.close();
})();
