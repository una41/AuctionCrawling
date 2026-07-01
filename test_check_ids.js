const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', {
    waitUntil: 'domcontentloaded', timeout: 30000
  });
  await page.waitForSelector('#mf_wfm_mainFrame_btn_gdsDtlSrch', { timeout: 20000 });
  await page.waitForTimeout(1000);

  // 유찰횟수 관련 select 찾기
  const selects = await page.evaluate(() => {
    return [...document.querySelectorAll('select')].map(el => ({
      id: el.id,
      options: [...el.options].map(o => ({ value: o.value, text: o.text }))
    })).filter(s => s.id.includes('Prdy') || s.id.includes('prdy') || s.id.includes('Cnt') || s.id.includes('cnt') || s.id.includes('fail') || s.id.includes('Fail'));
  });
  console.log('[유찰횟수 관련 select]');
  console.log(JSON.stringify(selects, null, 2));

  // 전체 select 목록
  const allSelects = await page.evaluate(() => {
    return [...document.querySelectorAll('select')].map(el => ({
      id: el.id,
      currentValue: el.value,
      optionCount: el.options.length,
      firstFewOptions: [...el.options].slice(0, 5).map(o => `${o.value}=${o.text}`)
    }));
  });
  console.log('\n[전체 select 목록]');
  allSelects.forEach(s => console.log(`  ${s.id}: options=${s.optionCount} [${s.firstFewOptions.join(', ')}]`));

  await browser.close();
})();
