const { chromium } = require('playwright-core');

// 전체 법원 인덱스 (0=전체 제외)
const ALL_COURTS = Array.from({ length: 60 }, (_, i) => i + 1);

async function searchCourt(page, courtIndex, courtName) {
  // 법원 변경
  await page.evaluate((idx) => {
    const el = document.getElementById('mf_wfm_mainFrame_sbx_rletCortOfc');
    if (el) { el.selectedIndex = idx; el.dispatchEvent(new Event('change', { bubbles: true })); }
  }, courtIndex);
  await page.waitForTimeout(800);

  // 버튼이 나타날 때까지 대기 후 클릭
  await page.waitForSelector('#mf_wfm_mainFrame_btn_gdsDtlSrch', { timeout: 15000 });
  await page.click('#mf_wfm_mainFrame_btn_gdsDtlSrch');
  await page.waitForTimeout(2500);

  // 커스텀 모달 닫기
  try {
    const btn = page.locator('button:has-text("확인"), input[value="확인"]').first();
    await btn.click({ timeout: 1500 });
    await page.waitForTimeout(500);
  } catch {}

  // 결과 파싱
  try {
    await page.waitForSelector('#mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody', { timeout: 10000 });
    await page.waitForTimeout(500);

    return await page.evaluate(() => {
      const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
      if (!tbody) return [];
      const rows = [...tbody.querySelectorAll('tr')];
      const items = [];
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

        if (!statusText.includes('유찰')) {
          items.push({
            docId: `${caseNumber}_${itemNumber}`,
            caseNumber, itemNumber, useType, address,
            appraisalPrice, minPrice,
            saleDate: saleDateRaw?.split('\n').pop()?.trim(),
            status: 0,
            rawStatus: statusText
          });
        }
      }
      return items;
    });
  } catch {
    return [];
  }
}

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

  // 입찰구분 전체
  await page.evaluate(() => {
    document.getElementById('mf_wfm_mainFrame_rad_mvprpBidLst_input_2')?.click();
  });

  // 법원 목록 로드
  const courts = await page.evaluate(() => {
    const sel = document.getElementById('mf_wfm_mainFrame_sbx_rletCortOfc');
    return [...sel.options].map(o => o.text);
  });

  const allNewItems = [];
  console.log(`[시작] 전체 ${ALL_COURTS.length}개 법원 신건 순회...\n`);

  for (const idx of ALL_COURTS) {
    const courtName = courts[idx] || `idx${idx}`;
    try {
      const newItems = await searchCourt(page, idx, courtName);
      if (newItems.length > 0) {
        console.log(`[${courtName}] 신건 ${newItems.length}건 ✓`);
        allNewItems.push(...newItems);
      }
    } catch (e) {
      console.log(`[${courtName}] 오류: ${e.message.split('\n')[0]}`);
    }
  }

  console.log(`\n[완료] 전체 신건: ${allNewItems.length}건`);
  allNewItems.slice(0, 5).forEach(i => console.log(JSON.stringify(i)));

  await browser.close();
})();
