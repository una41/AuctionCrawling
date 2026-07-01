const express = require('express');
const cors = require('cors');
const { chromium } = require('playwright-core');
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, getDocs, collection, serverTimestamp } = require('firebase/firestore');

// Firebase 콘솔 → 프로젝트 설정 → 내 앱 → SDK 설정에서 복사
// https://console.firebase.google.com/project/auction-e613e/settings/general
const firebaseConfig = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'auction-e613e.firebaseapp.com',
  projectId: 'auction-e613e',
  storageBucket: 'auction-e613e.firebasestorage.app',
  messagingSenderId: 'YOUR_MESSAGING_SENDER_ID',
  appId: 'YOUR_APP_ID'
};

const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp);

const app = express();
app.use(cors());
app.use(express.json());

async function runCrawler() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  try {
    console.log('[크롤링] 대법원 경매 사이트 접속...');
    await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', {
      waitUntil: 'domcontentloaded', timeout: 30000
    });
    await page.waitForSelector('#mf_wfm_mainFrame_btn_gdsDtlSrch', { timeout: 20000 });
    await page.waitForTimeout(1000);

    // 법원: 서울중앙지방법원 (기본값 유지)
    // 입찰구분: 기일입찰 (기본값 유지, 변경 안 함)
    // 기간: 기본 2주 (변경 안 함)

    // 유찰횟수 MAX → 1회 (전체~1회 = 신건 + 유찰1회만 반환, 신건 포착 핵심)
    await page.selectOption('#mf_wfm_mainFrame_sbx_rletFlbdCntMax', '1회');
    await page.waitForTimeout(300);

    console.log('[크롤링] 검색 실행...');
    await page.click('#mf_wfm_mainFrame_btn_gdsDtlSrch');
    await page.waitForTimeout(3000);

    await page.waitForSelector('#mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody', { timeout: 20000 });
    await page.waitForTimeout(1000);

    // 40개씩 표시
    await page.selectOption('#mf_wfm_mainFrame_sbx_pageSize', '40');
    await page.waitForTimeout(2000);

    const auctionList = await page.evaluate(() => {
      const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
      if (!tbody) return [];
      const rows = [...tbody.querySelectorAll('tr')];
      const data = [];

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

        data.push({
          docId: `${caseNumber}_${itemNumber}`,
          caseNumber,
          itemNumber,
          useType,
          address,
          appraisalPrice,
          minPrice,
          saleDate: saleDateRaw?.split('\n').pop()?.trim(),
          status: statusText.includes('유찰') ? 1 : 0,
          rawStatus: statusText
        });
      }
      return data;
    });

    const newItems = auctionList.filter(i => i.status === 0);
    const failItems = auctionList.filter(i => i.status === 1);
    console.log(`[크롤링] 전체 ${auctionList.length}건 (신건 ${newItems.length}건 / 유찰1회 ${failItems.length}건)`);

    // Firestore에 기존 등록된 docId 목록 조회
    const existingSnap = await getDocs(collection(db, 'auctions'));
    const existingIds = new Set(existingSnap.docs.map(d => d.id));
    console.log(`[Firestore] 기존 등록 ${existingIds.size}건`);

    let savedNew = 0;
    let updatedFail = 0;

    // 신건 → 무조건 저장 (신규 등록)
    for (const item of newItems) {
      if (!item.docId) continue;
      await setDoc(doc(db, 'auctions', item.docId), {
        ...item,
        updatedAt: serverTimestamp()
      }, { merge: true });
      savedNew++;
    }

    // 유찰1회 → 신건으로 등록됐던 것만 업데이트 (없는 물건은 무시)
    for (const item of failItems) {
      if (!item.docId) continue;
      if (!existingIds.has(item.docId)) continue;
      await setDoc(doc(db, 'auctions', item.docId), {
        ...item,
        updatedAt: serverTimestamp()
      }, { merge: true });
      updatedFail++;
    }

    console.log(`[저장 완료] 신건 ${savedNew}건 등록 / 유찰1회 ${updatedFail}건 업데이트`);
    return { count: savedNew + updatedFail, newCount: savedNew, updateCount: updatedFail, list: auctionList };

  } finally {
    await browser.close();
  }
}

app.get('/parse', async (req, res) => {
  try {
    const result = await runCrawler();
    res.json({ success: true, count: result.count, data: result.list });
  } catch (err) {
    console.error('[오류]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

const PORT = 3001;
app.listen(PORT, () => {
  console.log(`✅ 크롤러 서버 실행 중: http://localhost:${PORT}`);
  console.log(`   파싱 엔드포인트: http://localhost:${PORT}/parse`);
});
