const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);

  const inputs = await page.evaluate(() =>
    [...document.querySelectorAll('input')].map(i => ({
      id: i.id, type: i.type, value: i.value, name: i.name
    })).filter(i => i.id)
  );

  console.log('--- 날짜 관련 input ---');
  inputs.filter(i => i.id.toLowerCase().includes('perd') || i.id.toLowerCase().includes('date') || i.id.toLowerCase().includes('str') || i.id.toLowerCase().includes('end')).forEach(i => console.log(JSON.stringify(i)));

  console.log('\n--- 라디오 버튼 ---');
  inputs.filter(i => i.type === 'radio').forEach(i => console.log(JSON.stringify(i)));

  console.log('\n--- 텍스트 input (value 있는 것) ---');
  inputs.filter(i => i.type === 'text' && i.value).forEach(i => console.log(JSON.stringify(i)));

  await browser.close();
})();
