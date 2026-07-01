const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require('firebase-admin');
const { chromium } = require('playwright-core');

admin.initializeApp();
const db = admin.firestore();

/**
 * [공통 코어 비즈니스 로직] 대법원 신권 크롤러 엔진
 */
async function runAuctionCrawler() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  try {
    await page.goto('https://www.courtauction.go.kr/', { waitUntil: 'networkidle' });
    
    await page.click('text="경매물건"');
    await page.waitForTimeout(1000);
    await page.click('text="물건상세검색"');
    
    await page.waitForSelector('select[name="srtOrd"]', { timeout: 10000 });

    // [유나의 기획] 신건순 정렬 및 400개씩 보기 적용
    await page.selectOption('select[name="srtOrd"]', { label: '신건순' });
    await page.waitForTimeout(500);
    await page.selectOption('select[name="pageRows"]', '400');
    await page.waitForTimeout(500);

    await page.click('a:has-text("검색")');
    await page.waitForLoadState('networkidle', { timeout: 15000 });

    const auctionList = await page.evaluate(() => {
      const rows = document.querySelectorAll('.table_body tr, #Ltbl tr');
      const data = [];
      
      rows.forEach(row => {
        const caseNumText = row.querySelector('td:nth-child(2)')?.innerText.trim();
        
        if (caseNumText && caseNumText.includes('타경')) {
          const auctionStatusText = row.querySelector('td:nth-child(7)')?.innerText.trim() || "";
          const isRealNew = auctionStatusText.includes('신건') && !auctionStatusText.includes('유찰');

          data.push({
            caseNumber: caseNumText.split('\n')[0].trim(), 
            useType: row.querySelector('td:nth-child(3)')?.innerText.trim(),
            address: row.querySelector('td:nth-child(4)')?.innerText.trim(),
            price: row.querySelector('td:nth-child(5)')?.innerText.trim(),
            date: row.querySelector('td:nth-child(6)')?.innerText.trim(),
            status: isRealNew ? 0 : 1,
            rawStatus: auctionStatusText
          });
        }
      });
      return data;
    });

    let newItemsCount = 0;
    for (const item of auctionList) {
      if (item.caseNumber) {
        const docRef = db.collection('auctions').doc(item.caseNumber);
        await docRef.set({
          caseNumber: item.caseNumber,
          useType: item.useType,
          address: item.address,
          price: item.price,
          date: item.date,
          status: item.status,
          rawStatus: item.rawStatus,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        
        newItemsCount++;
      }
    }

    return { success: true, count: newItemsCount, list: auctionList };

  } catch (error) {
    logger.error('대법원 경매 크롤링 처리 실패:', error);
    throw error;
  } finally {
    await browser.close();
  }
}

/**
 * ⏰ [v2 규격] 매일 새벽 4시 자동 스케줄러 펑션
 */
exports.dailyAuctionCrawler = onSchedule({
  schedule: "0 4 * * *",
  timeZone: "Asia/Seoul",
  memory: "2GiB", // 가상 브라우저가 돌아가므로 메모리를 넉넉하게 2GB 세팅
  timeoutSeconds: 300
}, async (event) => {
  logger.info("⏰ 정기 새벽 4시 신권 수집 스케줄러가 구동됩니다.");
  try {
    const result = await runAuctionCrawler();
    logger.info(`[정기 스케줄 성공] 총 ${result.count}건 동기화 완료.`);
  } catch (err) {
    logger.error("[정기 스케줄 에러]", err);
  }
});

/**
 * 🚀 [v2 규격] 주소창 찌르거나 버튼 누르면 작동하는 수동 HTTP 펑션
 */
exports.triggerManualCrawler = onRequest({
  memory: "2GiB",
  timeoutSeconds: 300
}, async (req, res) => {
  logger.info("🚀 유나의 수동 수집 명령 요청을 수신했습니다.");
  try {
    const result = await runAuctionCrawler();
    return res.status(200).send({
      success: true,
      message: `성공적으로 대법원 정렬 리스트에서 ${result.count}건의 경매 데이터를 처리했습니다.`,
      data: result.list
    });
  } catch (error) {
    return res.status(500).send({
      success: false,
      error: error.message
    });
  }
});