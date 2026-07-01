const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', {
    waitUntil: 'domcontentloaded', timeout: 30000
  });
  await page.waitForSelector('#mf_wfm_mainFrame_btn_gdsDtlSrch', { timeout: 20000 });
  await page.waitForTimeout(1000);

  await page.selectOption('#mf_wfm_mainFrame_sbx_rletFlbdCntMax', '1회');
  await page.waitForTimeout(300);
  await page.click('#mf_wfm_mainFrame_btn_gdsDtlSrch');
  await page.waitForTimeout(3000);
  await page.waitForSelector('#mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody', { timeout: 15000 });
  await page.selectOption('#mf_wfm_mainFrame_sbx_pageSize', '40');
  await page.waitForTimeout(2000);

  // 상위 10쌍 행의 전체 셀 내용 출력
  const rows = await page.evaluate(() => {
    const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
    const trs = [...tbody.querySelectorAll('tr')];
    const result = [];

    for (let i = 0; i < Math.min(trs.length - 1, 20); i += 2) {
      const mainRow = trs[i];
      const subRow = trs[i + 1];

      const mainCells = [...mainRow.querySelectorAll('td')].map((td, idx) => ({
        col: idx + 1,
        html: td.innerHTML.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').trim(),
        text: td.innerText.trim()
      }));

      const subCells = [...subRow.querySelectorAll('td')].map((td, idx) => ({
        col: idx + 1,
        text: td.innerText.trim()
      }));

      result.push({ mainCells, subCells });
    }
    return result;
  });

  // 상위 5쌍만 출력
  rows.slice(0, 5).forEach((pair, i) => {
    console.log(`\n=== 쌍 ${i + 1} ===`);
    console.log('[mainRow]');
    pair.mainCells.forEach(c => {
      if (c.text) console.log(`  col${c.col}: ${JSON.stringify(c.text)}`);
    });
    console.log('[subRow]');
    pair.subCells.forEach(c => {
      if (c.text) console.log(`  col${c.col}: ${JSON.stringify(c.text)}`);
    });
  });

  await browser.close();
})();
