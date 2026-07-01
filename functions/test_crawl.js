const { chromium } = require('playwright-core');

async function testCrawl() {
  console.log('크롤링 테스트 시작...');
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  try {
    console.log('물건상세검색 직접 접속...');
    await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', { waitUntil: 'networkidle' });
    await page.waitForTimeout(2000);

    // 검색 버튼 클릭 (조건 없이 전체 검색)
    console.log('검색 버튼 클릭...');
    await page.click('#mf_wfm_mainFrame_btn_gdsDtlSrch');
    await page.waitForLoadState('networkidle', { timeout: 20000 });
    await page.waitForSelector('#mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody', { timeout: 15000 });
    await page.waitForTimeout(1000);

    // 페이지당 40개로 변경
    console.log('페이지당 40개 설정...');
    await page.selectOption('#mf_wfm_mainFrame_sbx_pageSize', '40');
    await page.waitForLoadState('networkidle', { timeout: 15000 });
    await page.waitForTimeout(2000);

    // 파싱: 홀수행(주 데이터) + 짝수행(용도/상태) 쌍으로 처리
    const auctionList = await page.evaluate(() => {
      const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
      if (!tbody) return [];

      const rows = [...tbody.querySelectorAll('tr')];
      const data = [];

      for (let i = 0; i < rows.length - 1; i += 2) {
        const mainRow = rows[i];
        const subRow = rows[i + 1];

        const cellText = mainRow.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
        // 사건번호: '타경'이 포함된 줄을 찾음
        const caseNumber = cellText.split('\n').find(l => l.includes('타경'))?.trim();
        if (!caseNumber) continue;

        const address = mainRow.querySelector('td:nth-child(4)')?.innerText?.trim();
        const appraisalPrice = mainRow.querySelector('td:nth-child(7)')?.innerText?.trim();
        const saleDateRaw = mainRow.querySelector('td:nth-child(8)')?.innerText?.trim();
        // 담당계\n날짜 형식에서 날짜만 추출
        const saleDate = saleDateRaw?.split('\n').pop()?.trim();

        const useType = subRow.querySelector('td:nth-child(1)')?.innerText?.trim();
        const minPriceRaw = subRow.querySelector('td:nth-child(2)')?.innerText?.trim();
        // "194,000,000\n(100%)" 형식에서 금액만 추출
        const minPrice = minPriceRaw?.split('\n')[0].trim();
        const statusText = subRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '';

        // 유찰 기록 없으면 신건
        const isNew = !statusText.includes('유찰');

        data.push({
          caseNumber,
          useType,
          address: address?.split('\n')[0].trim(),
          appraisalPrice,
          minPrice,
          saleDate,
          status: isNew ? 0 : 1,
          rawStatus: statusText
        });
      }
      return data;
    });

    console.log(`\n파싱 결과: 총 ${auctionList.length}건`);

    if (auctionList.length === 0) {
      console.log('데이터가 없습니다.');
    } else {
      console.log('\n--- 첫 5건 샘플 ---');
      auctionList.slice(0, 5).forEach((item, i) => {
        console.log(`\n[${i + 1}]`, JSON.stringify(item, null, 2));
      });
      const newCount = auctionList.filter(i => i.status === 0).length;
      console.log(`\n신건: ${newCount}건 / 전체: ${auctionList.length}건`);
    }

  } catch (error) {
    console.error('오류 발생:', error.message);
  } finally {
    await browser.close();
    console.log('\n브라우저 종료');
  }
}

testCrawl();
