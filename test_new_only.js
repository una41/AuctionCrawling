const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', {
    waitUntil: 'domcontentloaded', timeout: 30000
  });
  await page.waitForSelector('#mf_wfm_mainFrame_btn_gdsDtlSrch', { timeout: 20000 });
  await page.waitForTimeout(1000);

  // 법원 → 서울중앙지방법원 (기본값 유지)
  // 입찰구분 → 기일입찰 (기본값 유지, 변경 안 함)

  // 유찰횟수 MAX → 1회 (전체~1회 = 신건 + 유찰1회만 표시됨)
  await page.selectOption('#mf_wfm_mainFrame_sbx_rletFlbdCntMax', '1회');
  await page.waitForTimeout(300);

  // 검색
  console.log('[검색] 서울중앙, 유찰횟수 전체~1회...');
  await page.click('#mf_wfm_mainFrame_btn_gdsDtlSrch');
  await page.waitForTimeout(3000);

  try {
    await page.waitForSelector('#mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody', { timeout: 15000 });
    await page.waitForTimeout(1000);

    // 40개 노출
    await page.selectOption('#mf_wfm_mainFrame_sbx_pageSize', '40');
    await page.waitForTimeout(2000);

    const result = await page.evaluate(() => {
      const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
      if (!tbody) return null;
      const rows = [...tbody.querySelectorAll('tr')];
      const allItems = [];
      for (let i = 0; i < rows.length - 1; i += 2) {
        const mainRow = rows[i];
        const subRow = rows[i + 1];
        const cellText = mainRow.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
        const caseNumber = cellText.split('\n').find(l => l.includes('타경'))?.trim();
        if (!caseNumber) continue;
        const itemNumber = mainRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
        const address = mainRow.querySelector('td:nth-child(4)')?.innerText?.trim()?.split('\n')[0];
        const appraisalPrice = mainRow.querySelector('td:nth-child(7)')?.innerText?.trim();
        const saleDateRaw = mainRow.querySelector('td:nth-child(8)')?.innerText?.trim();
        const useType = subRow.querySelector('td:nth-child(1)')?.innerText?.trim();
        const minPrice = subRow.querySelector('td:nth-child(2)')?.innerText?.split('\n')[0].trim();
        const statusText = subRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '';

        // 신건 = statusText가 '유찰' 포함 안 함
        const isNew = !statusText.includes('유찰');
        allItems.push({ caseNumber, itemNumber, address, useType, appraisalPrice, minPrice,
          saleDate: saleDateRaw?.split('\n').pop()?.trim(), statusText, isNew });
      }
      return {
        total: allItems.length,
        newCount: allItems.filter(i => i.isNew).length,
        newItems: allItems.filter(i => i.isNew),
        statusSamples: allItems.slice(0, 8).map(i => `${i.caseNumber} → "${i.statusText}"`),
      };
    });

    console.log(`\n전체: ${result.total}건 / 신건: ${result.newCount}건 / 유찰: ${result.total - result.newCount}건`);
    console.log('\n[statusText 샘플]');
    result.statusSamples.forEach(s => console.log(' ', s));
    if (result.newItems.length) {
      console.log('\n[신건 목록 전체]');
      result.newItems.forEach(i => console.log(' ', JSON.stringify(i)));
    }

  } catch (e) {
    console.log('[실패]', e.message.split('\n')[0]);
    await page.screenshot({ path: 'screenshot_error.png' });
  }

  await browser.close();
})();
