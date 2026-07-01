const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { chromium } = require('playwright-core');

admin.initializeApp();
const db = admin.firestore();

/**
 * [공통 핵심 로직] 대법원 경매 사이트에서 신건 데이터를 긁어오는 코어 함수
 */
async function runAuctionCrawler() {
  // 1. headless: true로 설정하여 클라우드 서버에서 리소스 낭비 없이 구동
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  
  // 봇 탐지 솔루션 우회를 위해 webdriver 속성을 무력화
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  try {
    // 2. 대법원 경매 메인 페이지 진입
    await page.goto('https://www.courtauction.go.kr/', { waitUntil: 'networkidle' });
    
    // 3. 메인 화면 프레임 구조를 우회하여 '경매물건' -> '물건상세검색' 메뉴 순차 클릭
    await page.click('text="경매물건"');
    await page.waitForTimeout(1000);
    await page.click('text="물건상세검색"');
    
    // 상세검색 서브 프레임이나 폼이 완전히 로드될 때까지 대기
    await page.waitForSelector('select[name="srtOrd"]', { timeout: 10000 });

    // 4. [유나의 필터 기획 적용] 
    // 정렬방식을 '신건순'으로 변경 (대법원 파라미터명: srtOrd)
    await page.selectOption('select[name="srtOrd"]', { label: '신건순' });
    await page.waitForTimeout(500);

    // 페이지당 목록 개수를 '400개씩 보기'로 변경 (대법원 파라미터명: pageRows)
    // ⚠️ 실전 팁: 대법원 서버가 400개를 견디지 못하고 대기 타임아웃을 뱉으면 '100' 또는 '200'으로 조정해줘!
    await page.selectOption('select[name="pageRows"]', '400');
    await page.waitForTimeout(500);

    // 5. 세팅 완료 후 [검색] 버튼 실행
    await page.click('a:has-text("검색")');
    
    // 400개의 대량 로우와 대법원 특유의 무거운 이미지 썸네일을 다 그릴 때까지 넉넉하게 대기
    await page.waitForLoadState('networkidle', { timeout: 15000 });

    // 6. 브라우저 내부 DOM에 접근하여 테이블 텍스트 파싱
    const auctionList = await page.evaluate(() => {
      // 대법원 결과 리스트 테이블 행(Row) 셀렉터 추출
      const rows = document.querySelectorAll('.table_body tr, #Ltbl tr');
      const data = [];
      
      rows.forEach(row => {
        // 2번째 칸: 사건번호 (예: 2015타경19958)
        const caseNumText = row.querySelector('td:nth-child(2)')?.innerText.trim();
        
        if (caseNumText && caseNumText.includes('타경')) {
          // 7번째 칸: 진행상태 (예: 신건 / 유찰 1회 등)
          const auctionStatusText = row.querySelector('td:nth-child(7)')?.innerText.trim() || "";
          
          // '유찰'이라는 단어가 섞여 있지 않고 오롯이 '신건' 상태인 것만 진짜 유찰 0번(신권)으로 판별
          const isRealNew = auctionStatusText.includes('신건') && !auctionStatusText.includes('유찰');

          data.push({
            // 대법원 텍스트 특성상 '중복' 등의 불필요한 줄바꿈 텍스트가 섞이면 날려버리고 첫 줄(사건번호)만 추출
            caseNumber: caseNumText.split('\n')[0].trim(), 
            useType: row.querySelector('td:nth-child(3)')?.innerText.trim(), // 3번째 칸: 물건 용도
            address: row.querySelector('td:nth-child(4)')?.innerText.trim(), // 4번째 칸: 소재지 주소
            price: row.querySelector('td:nth-child(5)')?.innerText.trim(),   // 5번째 칸: 감정가/최저가
            date: row.querySelector('td:nth-child(6)')?.innerText.trim(),    // 6번째 칸: 매각기일
            status: isRealNew ? 0 : 1, // 진짜 신건이면 0, 유찰된 구권이면 1 마킹
            rawStatus: auctionStatusText
          });
        }
      });
      return data;
    });

    // 7. 파이어베이스 Firestore DB 적재 프로세스
    let newItemsCount = 0;
    for (const item of auctionList) {
      if (item.caseNumber) {
        // 사건번호를 고유 문서 ID로 강제 고정하여 데이터 중복 생성 절대 방지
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
        }, { merge: true }); // 이미 있는 사건이면 데이터 보정 및 머지만 수행
        
        newItemsCount++;
      }
    }

    return { success: true, count: newItemsCount, list: auctionList };

  } catch (error) {
    console.error('대법원 경매 크롤링 처리 실패:', error);
    throw error;
  } finally {
    await browser.close();
  }
}

/**
 * [배포 서비스용] 1. 매일 새벽 4시에 배치로 도는 스케줄러 펑션
 */
exports.dailyAuctionCrawler = functions.pubsub.schedule('0 4 * * *')
  .timeZone('Asia/Seoul')
  .onRun(async (context) => {
    console.log("⏰ 정기 새벽 4시 신권 수집 스케줄러가 구동됩니다.");
    try {
      const result = await runAuctionCrawler();
      console.log(`[정기 스케줄 성공] 총 ${result.count}건 동기화 완료.`);
    } catch (err) {
      console.error("[정기 스케줄 에러]", err);
    }
    return null;
  });

/**
 * [개발 및 수동 제어용] 2. 프론트엔드 버튼 클릭이나 주소창 진입 시 즉각 수집을 트리거하는 HTTP 펑션
 */
exports.triggerManualCrawler = functions.https.onRequest(async (req, res) => {
  console.log("🚀 유나의 수동 수집 명령 요청을 수신했습니다.");
  
  try {
    const result = await runAuctionCrawler();
    
    // 브라우저 화면이나 Axios 요청 결과로 바로 파싱된 원본 배열을 던져줌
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