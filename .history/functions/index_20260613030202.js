const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { chromium } = require('playwright-core');

admin.initializeApp();
const db = admin.firestore();

// 매일 새벽 4시 자동 기상 스케줄러
exports.dailyAuctionCrawler = functions.pubsub.schedule('0 4 * * *')
  .timeZone('Asia/Seoul')
  .onRun(async (context) => {
    
    // 1. 브라우저 구동 (headless: true로 해야 서버에서 소리소문없이 돌아감)
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    
    // webdriver 속성을 지워서 봇 탐지 솔루션 눈 속이기
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    try {
      // 2. 대법원 물건상세검색 공식 주소로 다이렉트 진입
      await page.goto('https://www.courtauction.go.kr/', { waitUntil: 'networkidle' });
      
      // 3. 메인화면에서 '경매물건' -> '물건상세검색' 메뉴로 가기 위한 매크로 클릭
      // 대법원 프레임 구조상 Left 메뉴나 상단 메뉴 클릭 유도
      await page.click('text="경매물건"');
      await page.waitForTimeout(1000);
      await page.click('text="물건상세검색"');
      await page.waitForTimeout(2000);

      // 4. 신권 검색을 위해 '검색' 버튼 바로 누르기
      // 대법원 기본 세팅이 '현재 날짜 이후 ~ 2주 뒤' 물건을 보여주게 되어 있어서, 조건 안 건드리고 검색만 누르면 그게 다 '신권' 리스트야.
      await page.click('a:has-text("검색")'); 
      await page.waitForLoadState('networkidle');

      // 5. 검색 결과 리스트 테이블에서 텍스트 데이터 파싱
      const auctionList = await page.evaluate(() => {
        // 대법원 결과 테이블의 row들을 선택 (실제 사이트 tr 구조에 맞춤)
        const rows = document.querySelectorAll('.table_body tr, #Ltbl tr'); 
        const data = [];
        
        rows.forEach(row => {
          const caseNumText = row.querySelector('.case_num, td:nth-child(2)')?.innerText.trim();
          
          if (caseNumText && caseNumText.includes('타경')) {
            data.push({
              caseNumber: caseNumText, // 예: 2026타경10234
              useType: row.querySelector('td:nth-child(3)')?.innerText.trim(), // 용도 (아파트/토지 등)
              address: row.querySelector('.address, td:nth-child(4)')?.innerText.trim(), // 소재지 위치
              price: row.querySelector('.price, td:nth-child(5)')?.innerText.trim(), // 감정가 / 최저가
              date: row.querySelector('.date, td:nth-child(6)')?.innerText.trim(), // 매각기일
            });
          }
        });
        return data;
      });

      // 6. 새로 만든 내 파이어베이스 프로젝트 DB(Firestore)에 자동 때려박기
      for (const item of auctionList) {
        // '사건번호'를 고유 ID로 잡아서 매일 긁어도 중복 데이터 안 생기게 보장
        await db.collection('auctions').doc(item.caseNumber).set({
          caseNumber: item.caseNumber,
          useType: item.useType,
          address: item.address,
          price: item.price,
          date: item.date,
          status: 0, // 0: 새 신권 상태로 마킹
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true }); // 중복되면 주소나 날짜만 최신으로 병합(Merge)
      }

      console.log(`[완료] 성공적으로 ${auctionList.length}건의 신권 데이터를 가공 적재했습니다.`);

    } catch (error) {
      console.error('크롤링 에러 발생:', error);
    } finally {
      await browser.close();
    }
    return null;
  });