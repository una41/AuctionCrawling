const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { chromium } = require('playwright-core');
const sparticuzChromium = require('@sparticuz/chromium');

initializeApp();
const db = getFirestore();

const USE_TYPES = ['토지', '건물'];
const BUILDING_SUBTYPES = ['주거용건물', '상업용및업무용', '산업용및기타특수용', '용도복합용'];
const LAND_SUBTYPES = ['지목'];
const SCHEDULED_SALE_URL = 'https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ157M00.xml';
const PAGE_SIZE = 40;
const CRAWLER_VERSION = '2026-07-20-selected-page-verify-v28';
let lastNavigationError = '';

function emptyUseTypeStats() {
  return {
    pages: 0,
    currentPage: 0,
    processedPages: 0,
    totalCount: null,
    totalPages: null,
    crawledItems: 0,
    crawledNewItems: 0,
    crawledFailItems: 0,
    newItems: 0,
    updatedItems: 0
  };
}

class StopCrawlError extends Error {
  constructor() {
    super('사용자 요청으로 크롤링 중지');
    this.name = 'StopCrawlError';
  }
}

// Firebase Functions은 UTC 기준으로 실행 → 한국 날짜(KST, UTC+9) 변환 필요
function getKSTDate(offsetDays = 0) {
  const kstMs = Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000;
  return new Date(kstMs);
}

function formatDate(d) {
  // KST 오프셋 적용된 Date 객체는 getUTC* 사용
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}.${month}.${day}`;
}

function normalizeTotalPages(actualTotalPages) {
  // 총 물건수는 사건 단위이고 한 사건에 여러 물건 행이 붙을 수 있다.
  // 따라서 총건수 / 페이지당 표시수 계산은 페이지 수 검증에 쓰지 않는다.
  return actualTotalPages || null;
}

async function readPagerLabel(page) {
  return page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return '';
    const normText = (raw) => {
      const t = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(t)) return t;
      if (t.length >= 4 && t.length % 2 === 0) {
        const h = t.slice(0, t.length / 2);
        if (h === t.slice(t.length / 2)) return h;
      }
      return t;
    };
    const nums = [...pager.querySelectorAll('a.w2pageList_label, a[id*="_page_"]')]
      .map(el => normText(el.value || el.innerText || el.textContent || ''))
      .filter(t => /^\d+$/.test(t));
    return nums.length ? nums.join(' | ') : (pager.innerText || '').replace(/\s+/g, ' ').trim();
  });
}

async function readScheduledSelectedPage(page) {
  return page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return null;
    const normText = (raw) => {
      const text = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(text)) return text;
      if (text.length >= 4 && text.length % 2 === 0) {
        const half = text.slice(0, text.length / 2);
        if (half === text.slice(text.length / 2)) return half;
      }
      return text;
    };
    const selected = [
      ...pager.querySelectorAll(
        'a.w2pageList_label_selected, a[title="선택됨"], ' +
        'li[class*="select"] a, li[class*="selected"] a, ' +
        'button[class*="select"], button[class*="selected"]'
      )
    ];
    const nums = selected
      .map(el => normText(el.value || el.innerText || el.textContent || ''))
      .filter(t => /^\d+$/.test(t))
      .map(t => parseInt(t, 10));
    return nums.length ? Math.max(...nums) : null;
  });
}

async function waitForScheduledSelectedPage(page, targetPageNum, timeout = 12000) {
  try {
    await page.waitForFunction(
      (target) => {
        const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
        if (!pager) return false;
        const normText = (raw) => {
          const text = String(raw || '').trim().replace(/\s+/g, '');
          if (!/^\d+$/.test(text)) return text;
          if (text.length >= 4 && text.length % 2 === 0) {
            const half = text.slice(0, text.length / 2);
            if (half === text.slice(text.length / 2)) return half;
          }
          return text;
        };
        const selected = [
          ...pager.querySelectorAll(
            'a.w2pageList_label_selected, a[title="선택됨"], ' +
            'li[class*="select"] a, li[class*="selected"] a, ' +
            'button[class*="select"], button[class*="selected"]'
          )
        ];
        return selected.some(el => normText(el.value || el.innerText || el.textContent || '') === String(target));
      },
      targetPageNum,
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function readPagerDebug(page) {
  return page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    const normText = (raw) => {
      const text = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(text)) return text;
      if (text.length >= 4 && text.length % 2 === 0) {
        const half = text.slice(0, text.length / 2);
        if (half === text.slice(text.length / 2)) return half;
      }
      return text;
    };
    const rectOf = (el) => {
      const rect = el.getBoundingClientRect();
      return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      };
    };
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const infoOf = (el) => {
      const raw = el?.value || el?.innerText || el?.textContent || '';
      const text = normText(raw);
      const parsed = /^\d+$/.test(text) ? parseInt(text, 10) : null;
      return {
        tag: el?.tagName || '',
        id: el?.id || '',
        className: String(el?.className || ''),
        title: el?.getAttribute?.('title') || '',
        text,
        parsed,
        visible: el ? isVisible(el) : false,
        disabled: !!(el?.disabled || el?.getAttribute?.('aria-disabled') === 'true' || /\bdisabled\b/i.test(el?.className || '')),
        rect: el ? rectOf(el) : null
      };
    };

    if (!pager) {
      return {
        found: false,
        pagerText: '',
        pagerLabel: '',
        selected: [],
        pageLinks: [],
        lastButton: null,
        pagerHtml: ''
      };
    }

    const pageLinks = [...pager.querySelectorAll('a.w2pageList_label, a[id*="_page_"]')]
      .map(infoOf)
      .filter(item => item.text || item.id);
    const selected = [...pager.querySelectorAll('a.w2pageList_label_selected, a[title="선택됨"]')]
      .map(infoOf)
      .filter(item => item.text || item.id);
    const lastButton =
      pager.querySelector('#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_nextPage_btn > button.w2pageList_col_nextPage[title="마지막 페이지"]') ||
      pager.querySelector('#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_nextPage_btn button.w2pageList_col_nextPage') ||
      pager.querySelector('button[title="마지막 페이지"]');
    const pagerNums = pageLinks.map(item => item.parsed).filter(n => Number.isInteger(n));

    return {
      found: true,
      pagerText: (pager.innerText || '').replace(/\s+/g, ' ').trim(),
      pagerLabel: pagerNums.length ? pagerNums.join(' | ') : '',
      selected,
      pageLinks,
      lastButton: lastButton ? infoOf(lastButton) : null,
      pagerHtml: (pager.innerHTML || '').replace(/\s+/g, ' ').trim().slice(0, 1500)
    };
  });
}

function logPagerDebug(stage, debug) {
  const payload = {
    found: debug?.found,
    pagerText: debug?.pagerText,
    pagerLabel: debug?.pagerLabel,
    selected: debug?.selected,
    pageLinks: debug?.pageLinks,
    lastButton: debug?.lastButton,
    pagerHtml: debug?.pagerHtml
  };
  const text = JSON.stringify(payload);
  console.log(`[총페이지 디버그:${stage}] ${text}`);
  logger.info(`[총페이지 디버그:${stage}] ${text}`);
}


// 오늘 기준 14일 후 하루치 수집 (KST 기준)
function getDateRange() {
  return { from: getKSTDate(14), to: getKSTDate(14) };
}

// 현재 페이지 첫 번째 항목의 docId 반환
async function getFirstDocId(page) {
  return page.evaluate(() => {
    const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
    if (!tbody) return null;
    const rows = tbody.querySelectorAll('tr');
    const cellText = rows[0]?.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
    const caseLine = cellText.split('\n').find(l => l.includes('타경'))?.trim() || '';
    const caseNumber = caseLine.match(/(\d{4}\s*타경\s*\d+?)(?=\d{4}\s*타경|\D|$)/)?.[1]?.replace(/\s+/g, '');
    const itemNumber = rows[0]?.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
    return caseNumber ? `${caseNumber}_${itemNumber}` : null;
  });
}

// Next 버튼 클릭 후 첫 번째 항목이 실제로 바뀔 때까지 대기
async function goToNextPage(page, currentFirstDocId) {
  const clickResult = await page.evaluate(() => {
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const isDisabled = (el) =>
      el.disabled ||
      el.getAttribute('aria-disabled') === 'true' ||
      /\bdisabled\b/i.test(el.className || '');
    const labelOf = (el) => [
      el.getAttribute('title'),
      el.getAttribute('aria-label'),
      el.getAttribute('alt'),
      el.value,
      el.innerText,
      el.textContent,
      el.id,
      el.className
    ].filter(Boolean).join(' ').trim();

    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return { clicked: false, candidates: ['pager-not-found'] };

    const directControls = Array.from(pager.querySelectorAll('button, a, input'));
    const fallbackControls = Array.from(pager.querySelectorAll('span, div, li'))
      .filter(el => labelOf(el).length <= 80);
    const controls = [...directControls, ...fallbackControls]
      .filter(el => isVisible(el) && !isDisabled(el))
      .map(el => ({ el, label: labelOf(el) }))
      .filter(({ label }) => label);

    const nextControls = controls.filter(({ label }) =>
      /(다음\s*목록|Next\s*list|w2pageList_col_next|pgl_gdsDtlSrchPage_next_btn)/i.test(label) &&
      !/(Next\s*Page|nextPage|pageNext|Prev|Previous|First|Last|이전|처음|맨앞|마지막|맨끝)/i.test(label)
    );

    const target = nextControls[0]?.el?.closest('button, a') || nextControls[0]?.el;
    if (!target) {
      return { clicked: false, candidates: controls.slice(-30).map(({ label }) => label).slice(0, 10) };
    }

    target.click();
    return { clicked: true, label: labelOf(target) };
  });

  if (!clickResult.clicked) {
    logger.warn(`다음 페이지 버튼 탐색 실패 — 후보: ${JSON.stringify(clickResult.candidates || [])}`);
    return false;
  }
  logger.info(`다음 페이지 버튼 클릭: ${clickResult.label}`);

  try {
    await page.waitForFunction(
      (prevId) => {
        const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
        if (!tbody) return false;
        const rows = tbody.querySelectorAll('tr');
        const cellText = rows[0]?.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
        const caseLine = cellText.split('\n').find(l => l.includes('타경'))?.trim() || '';
        const caseNumber = caseLine.match(/(\d{4}\s*타경\s*\d+?)(?=\d{4}\s*타경|\D|$)/)?.[1]?.replace(/\s+/g, '');
        const itemNumber = rows[0]?.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
        return caseNumber && (!prevId || `${caseNumber}_${itemNumber}` !== prevId);
      },
      { timeout: 30000 },
      currentFirstDocId
    );
    return true;
  } catch {
    return false;
  }
}

async function goToNextDistinctPage(page, seenFirstDocIds, maxAttempts = 3) {
  let currentFirstDocId = await getFirstDocId(page);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const moved = await goToNextPage(page, currentFirstDocId);
    if (!moved) return false;

    const nextFirstDocId = await getFirstDocId(page);
    if (nextFirstDocId && !seenFirstDocIds.has(nextFirstDocId)) {
      seenFirstDocIds.add(nextFirstDocId);
      return true;
    }

    logger.warn(`중복 페이지 감지 — 다음 페이지 재시도 ${attempt}/${maxAttempts} (firstDocId=${nextFirstDocId || '없음'})`);
    currentFirstDocId = nextFirstDocId || currentFirstDocId;
    await page.waitForTimeout(1000);
  }

  return false;
}

async function clickPageNumber(page, pageNumber) {
  const previousFirstDocId = await getFirstDocId(page);
  const exactSelector = `#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_page_${pageNumber}`;
  try {
    const exact = page.locator(exactSelector).first();
    if (await exact.count()) {
      await exact.click({ force: true, timeout: 5000 });
      logger.info(`페이지 번호 ${pageNumber} Playwright 클릭 [${exactSelector}]`);
      try {
        await page.waitForFunction(
          (targetPage) => {
            const normText = (raw) => String(raw || '').trim().replace(/\s+/g, '');
            const selected = [
              ...document.querySelectorAll(
                '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage a.w2pageList_label_selected, ' +
                '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage a[title="선택됨"]'
              )
            ];
            return selected.some(el => normText(el.value || el.innerText || el.textContent || '') === String(targetPage));
          },
          { timeout: 15000 },
          pageNumber
        );
      } catch {
        logger.warn(`페이지 번호 ${pageNumber} 클릭 후 선택 상태 확인 시간 초과 — 데이터 변경 확인으로 진행`);
      }
      return true;
    }
  } catch (err) {
    logger.warn(`페이지 번호 ${pageNumber} Playwright 클릭 실패 [${exactSelector}] — ${err.message}`);
  }

  const clickResult = await page.evaluate((targetPage) => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return { clicked: false, reason: 'pager-not-found', pagerText: '' };

    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const isDisabled = (el) =>
      el.disabled ||
      el.getAttribute('aria-disabled') === 'true' ||
      /\bdisabled\b/i.test(el.className || '');
    const labelOf = (el) => [
      el.getAttribute('title'),
      el.getAttribute('aria-label'),
      el.value,
      el.innerText,
      el.textContent
    ].filter(Boolean).join(' ').trim();
    const normalizePageText = (raw) => {
      const text = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(text)) return text;
      if (text.length >= 4 && text.length % 2 === 0) {
        const half = text.slice(0, text.length / 2);
        if (half === text.slice(text.length / 2)) return half;
      }
      return text;
    };
    const pageTextOf = (el) =>
      normalizePageText(el.value || el.innerText || el.textContent || '');

    const exactPageLink = document.getElementById(`mf_wfm_mainFrame_pgl_gdsDtlSrchPage_page_${targetPage}`);
    const controls = [
      ...(exactPageLink ? [exactPageLink] : []),
      ...Array.from(pager.querySelectorAll('a.w2pageList_label, a[id*="_page_"], li.w2pageList_li_label'))
    ]
      .filter(el => isVisible(el) && !isDisabled(el))
      .map(el => ({ el, label: labelOf(el), pageText: pageTextOf(el) }))
      .filter(({ pageText }) => pageText === String(targetPage));

    const target = controls.find(({ el }) => el.id === `mf_wfm_mainFrame_pgl_gdsDtlSrchPage_page_${targetPage}`)?.el ||
      controls.find(({ el }) => el.tagName === 'A')?.el ||
      controls[0]?.el?.querySelector?.('a.w2pageList_label, a[id*="_page_"], button, input') ||
      controls[0]?.el;
    if (!target) {
      const visibleNumbers = Array.from(pager.querySelectorAll('a.w2pageList_label, a[id*="_page_"], li.w2pageList_li_label'))
        .filter(el => isVisible(el))
        .map(el => pageTextOf(el))
        .filter(Boolean);
      return { clicked: false, reason: 'page-number-not-found', pagerText: pager.innerText?.trim() || '', visibleNumbers };
    }
    target.scrollIntoView?.({ block: 'center', inline: 'center' });
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    target.click();
    return { clicked: true, label: labelOf(target), pagerText: pager.innerText?.trim() || '' };
  }, pageNumber);

  if (!clickResult.clicked) {
    lastNavigationError =
      `페이지 번호 ${pageNumber} 탐색 실패 (${clickResult.reason || 'unknown'}, ` +
      `현재 페이저: ${clickResult.pagerText || '없음'}, 보이는 숫자: ${(clickResult.visibleNumbers || []).join(',') || '없음'})`;
    logger.warn(lastNavigationError);
    return false;
  }

  // 페이지 이동 확인: 첫 번째 항목 docId 변경 감지 (CSS 선택자 기반 검사는 Nexacro 타이밍 버그로 제거)
  if (previousFirstDocId) {
    try {
      await page.waitForFunction(
        (prevId) => {
          const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
          const rows = tbody?.querySelectorAll('tr') || [];
          const cellText = rows[0]?.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
          const caseLine = cellText.split('\n').find(l => l.includes('타경'))?.trim() || '';
          const caseNumber = caseLine.match(/(\d{4}\s*타경\s*\d+?)(?=\d{4}\s*타경|\D|$)/)?.[1]?.replace(/\s+/g, '');
          const itemNumber = rows[0]?.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
          const docId = caseNumber ? `${caseNumber}_${itemNumber}` : null;
          return docId && docId !== prevId;
        },
        { timeout: 30000 },
        previousFirstDocId
      );
    } catch {
      lastNavigationError = `페이지 번호 ${pageNumber} 클릭 후 페이지 이동 확인 실패 (데이터 변경 없음)`;
      logger.warn(lastNavigationError);
      return false;
    }
  }

  return true;
}

async function clickPreviousPageGroup(page) {
  const selectors = [
    '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn',
    '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn > button.w2pageList_col_prev[title="이전 목록"]',
    '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn button.w2pageList_col_prev'
  ];

  for (const selector of selectors) {
    try {
      const target = page.locator(selector).first();
      if (await target.count()) {
        const before = await readPagerLabel(page);
        await target.click({ force: true, timeout: 5000 });
        logger.info(`이전 목록 버튼 Playwright 클릭 [${selector}]`);
        try {
          await page.waitForFunction(
            (before) => {
              const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
              const text = [...(pager?.querySelectorAll('a.w2pageList_label, a[id*="_page_"]') || [])]
                .map(el => (el.value || el.innerText || el.textContent || '').trim().replace(/\s+/g, ''))
                .filter(Boolean)
                .join(' | ') || (pager?.innerText?.replace(/\s+/g, ' ').trim() || '');
              return text && text !== before;
            },
            { timeout: 15000 },
            before
          );
        } catch {
          logger.warn(`이전 목록 버튼 클릭 후 페이저 변경 확인 시간 초과 (클릭 전: ${before})`);
        }
        await page.waitForTimeout(500);
        return true;
      }
    } catch (err) {
      logger.warn(`이전 목록 버튼 Playwright 클릭 실패 [${selector}] — ${err.message}`);
    }
  }

  const clickResult = await page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return { clicked: false, reason: 'pager-not-found', pagerText: '' };

    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const labelOf = (el) => [
      el.getAttribute('title'),
      el.getAttribute('aria-label'),
      el.value,
      el.innerText,
      el.textContent,
      el.id,
      el.className
    ].filter(Boolean).join(' ').trim();

    const candidates = Array.from(pager.querySelectorAll('button, li, a, input, span, div'))
      .filter(el => isVisible(el))
      .map(el => ({ el, label: labelOf(el) }))
      .filter(({ label }) =>
        /(이전\s*목록|Prev(?!.*Page)|w2pageList_col_prev|pgl_gdsDtlSrchPage_prev_btn)/i.test(label) &&
        !/(첫\s*페이지|First|prevPage|pagePrev|w2pageList_col_prevPage)/i.test(label)
      );

    const target = candidates[0]?.el?.querySelector?.('button, a, input') || candidates[0]?.el;
    if (!target) {
      return { clicked: false, reason: 'button-not-found', pagerText: pager.innerText?.trim() || '' };
    }
    target.click();
    return { clicked: true, label: labelOf(target), pagerText: pager.innerText?.trim() || '' };
  });

  if (!clickResult.clicked) {
    lastNavigationError = `이전 목록 버튼 탐색 실패 (${clickResult.reason || 'unknown'}, 현재 페이저: ${clickResult.pagerText || '없음'})`;
    logger.warn(lastNavigationError);
    return false;
  }

  logger.info(`이전 목록 버튼 클릭: ${clickResult.label || 'label 없음'}`);
  await page.waitForTimeout(1000);
  return true;
}

async function clickNextPageGroup(page) {
  const clickResult = await page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return { clicked: false, reason: 'pager-not-found', pagerText: '' };

    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const labelOf = (el) => [
      el.getAttribute('title'),
      el.getAttribute('aria-label'),
      el.value,
      el.innerText,
      el.textContent,
      el.id,
      el.className
    ].filter(Boolean).join(' ').trim();

    const candidates = Array.from(pager.querySelectorAll('button, li, a, input, span, div'))
      .filter(el => isVisible(el))
      .map(el => ({ el, label: labelOf(el) }))
      .filter(({ label }) =>
        /(다음\s*목록|Next(?!.*Page)|w2pageList_col_next|pgl_gdsDtlSrchPage_next_btn)/i.test(label) &&
        !/(마지막\s*페이지|Last|nextPage|pageNext|w2pageList_col_nextPage)/i.test(label)
      );

    const target = candidates[0]?.el?.querySelector?.('button, a, input') || candidates[0]?.el;
    if (!target) {
      return { clicked: false, reason: 'button-not-found', pagerText: pager.innerText?.trim() || '' };
    }
    target.click();
    return { clicked: true, label: labelOf(target), pagerText: pager.innerText?.trim() || '' };
  });

  if (!clickResult.clicked) {
    logger.warn(`다음 목록 버튼 탐색 실패 (${clickResult.reason || 'unknown'}, 현재 페이저: ${clickResult.pagerText || '없음'})`);
    return false;
  }

  logger.info(`다음 목록 버튼 클릭: ${clickResult.label || 'label 없음'}`);
  await page.waitForTimeout(1000);
  return true;
}

async function goToNextPageNumber(page, currentPage) {
  const selectedPage = await getSelectedPageNumber(page);
  const fromPage = selectedPage || currentPage;
  const targetPage = fromPage + 1;

  if (await clickPageNumber(page, targetPage)) return targetPage;

  const movedGroup = await clickNextPageGroup(page);
  if (!movedGroup) {
    logger.warn(`다음 페이지 이동 실패 — 다음 목록 버튼 없음 (현재 ${fromPage}p → 목표 ${targetPage}p)`);
    return false;
  }

  try {
    await page.waitForFunction(
      (targetPage) => {
        const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
        const normalizePageText = (raw) => {
          const text = String(raw || '').trim().replace(/\s+/g, '');
          if (!/^\d+$/.test(text)) return text;
          if (text.length >= 4 && text.length % 2 === 0) {
            const half = text.slice(0, text.length / 2);
            if (half === text.slice(text.length / 2)) return half;
          }
          return text;
        };
        const pageTextOf = (el) =>
          normalizePageText(el.value || el.innerText || el.textContent || '');
        return Array.from(pager?.querySelectorAll('button, a, input, li, span, div') || [])
          .some(el => pageTextOf(el) === String(targetPage));
      },
      { timeout: 30000 },
      targetPage
    );
  } catch {
    const pagerText = await page.evaluate(() =>
      document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage')?.innerText?.trim() || ''
    );
    logger.warn(`다음 페이지 이동 실패 — 목표 ${targetPage}p 버튼 미노출 (현재 페이저: ${pagerText || '없음'})`);
    return false;
  }

  const clickedTarget = await clickPageNumber(page, targetPage);
  if (!clickedTarget) {
    logger.warn(`다음 페이지 이동 실패 — 목표 ${targetPage}p 클릭 실패`);
    return false;
  }
  return targetPage;
}

async function goToPreviousPage(page, currentPage) {
  lastNavigationError = '';
  // getSelectedPageNumber는 Nexacro 타이밍 이슈로 잘못된 값(1) 반환 → 파라미터 직접 사용
  const targetPage = currentPage - 1;
  if (targetPage < 1) return false;

  if (await clickPageNumber(page, targetPage)) return true;

  const targetVisibleInCurrentPager = await page.evaluate((targetPage) => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    const normalizePageText = (raw) => {
      const text = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(text)) return text;
      if (text.length >= 4 && text.length % 2 === 0) {
        const half = text.slice(0, text.length / 2);
        if (half === text.slice(text.length / 2)) return half;
      }
      return text;
    };
    const pageTextOf = (el) =>
      normalizePageText(el.value || el.innerText || el.textContent || '');
    return Array.from(pager?.querySelectorAll('a.w2pageList_label, a[id*="_page_"], li.w2pageList_li_label') || [])
      .some(el => pageTextOf(el) === String(targetPage));
  }, targetPage);

  if (targetVisibleInCurrentPager) {
    lastNavigationError = lastNavigationError ||
      `이전 페이지 이동 실패 — 목표 ${targetPage}p 숫자는 현재 페이저에 보이지만 클릭/선택 변경 실패`;
    logger.warn(lastNavigationError);
    return false;
  }

  // 현재 페이저 그룹 범위(min/max) 확인
  const pagerRange = await page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    const normText = (raw) => {
      const t = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(t)) return t;
      if (t.length >= 4 && t.length % 2 === 0) {
        const h = t.slice(0, t.length / 2);
        if (h === t.slice(t.length / 2)) return h;
      }
      return t;
    };
    const nums = [...(pager?.querySelectorAll('a.w2pageList_label, a[id*="_page_"], li.w2pageList_li_label') || [])]
      .map(el => parseInt(normText(el.value || el.innerText || el.textContent || ''), 10))
      .filter(n => !isNaN(n) && n > 0);
    return nums.length ? { min: Math.min(...nums), max: Math.max(...nums) } : { min: 0, max: 0 };
  });

  if (pagerRange.max > 0 && targetPage > pagerRange.max) {
    // 페이저 그룹이 낮은 범위에 고정됨 (예: 1-10 표시 중인데 목표는 42p)
    // → 다음 목록 버튼으로 페이저 그룹을 앞으로 이동
    logger.info(`페이저 그룹 전진 필요 (현재 ${pagerRange.min}-${pagerRange.max}, 목표 ${targetPage}p)`);
    for (let advance = 0; advance < 10; advance++) {
      const ok = await clickNextPageGroup(page);
      if (!ok) break;
      const nowVisible = await page.evaluate((tp) => {
        const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
        const normText = (raw) => {
          const t = String(raw || '').trim().replace(/\s+/g, '');
          if (!/^\d+$/.test(t)) return t;
          if (t.length >= 4 && t.length % 2 === 0) {
            const h = t.slice(0, t.length / 2);
            if (h === t.slice(t.length / 2)) return h;
          }
          return t;
        };
        return [...(pager?.querySelectorAll('a.w2pageList_label, a[id*="_page_"], li.w2pageList_li_label') || [])]
          .some(el => normText(el.value || el.innerText || el.textContent || '') === String(tp));
      }, targetPage);
      if (nowVisible) return await clickPageNumber(page, targetPage);
    }
    lastNavigationError = `이전 페이지 이동 실패 — 목표 ${targetPage}p 페이저 그룹 전진 후에도 미노출`;
    logger.warn(lastNavigationError);
    return false;
  }

  // 목표 페이지가 현재 그룹보다 낮음 → 이전 목록으로 이동
  const movedGroup = await clickPreviousPageGroup(page);
  if (!movedGroup) {
    lastNavigationError = lastNavigationError || `이전 페이지 이동 실패 — 이전 목록 버튼 없음 (현재 ${currentPage}p → 목표 ${targetPage}p)`;
    logger.warn(lastNavigationError);
    return false;
  }

  let clickedTarget = false;
  for (let attempt = 1; attempt <= 12; attempt++) {
    clickedTarget = await clickPageNumber(page, targetPage);
    if (clickedTarget) break;
    await page.waitForTimeout(1000);
  }
  if (!clickedTarget) {
    const pagerText = await readPagerLabel(page);
    lastNavigationError = lastNavigationError || `이전 페이지 이동 실패 — 이전 목록 이동 후 목표 ${targetPage}p 클릭 실패 (현재 페이저: ${pagerText || '없음'})`;
    logger.warn(lastNavigationError);
  }
  return clickedTarget;
}

async function goToPreviousStrictPage(page, currentPage) {
  const moved = await goToPreviousPage(page, currentPage);
  return moved ? currentPage - 1 : false;
}

async function getSelectedPageNumber(page) {
  return page.evaluate(() => {
    const normText = (raw) => {
      const text = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(text)) return text;
      if (text.length >= 4 && text.length % 2 === 0) {
        const half = text.slice(0, text.length / 2);
        if (half === text.slice(text.length / 2)) return half;
      }
      return text;
    };
    // querySelectorAll로 선택된 요소를 전부 읽고 가장 큰 번호 반환
    // (Nexacro에서 querySelector가 항상 첫 번째 요소(1p)를 반환하는 버그 회피)
    const candidates = [
      ...document.querySelectorAll(
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage a.w2pageList_label_selected, ' +
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage a[title="선택됨"]'
      )
    ];
    const nums = candidates
      .map(el => parseInt(normText(el.value || el.innerText || el.textContent || ''), 10))
      .filter(n => !isNaN(n) && n > 0);
    return nums.length ? Math.max(...nums) : null;
  });
}

async function clickPagerEdge(page, edge) {
  const isLast = edge === 'last';
  const selectors = isLast
    ? [
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_nextPage_btn',
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_nextPage_btn > button.w2pageList_col_nextPage[title="마지막 페이지"]',
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_nextPage_btn button.w2pageList_col_nextPage',
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage button[title="마지막 페이지"]'
      ]
    : [
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prevPage_btn',
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prevPage_btn > button.w2pageList_col_prevPage[title="첫 페이지"]',
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prevPage_btn button.w2pageList_col_prevPage',
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage button[title="첫 페이지"]'
      ];

  for (const selector of selectors) {
    try {
      const target = page.locator(selector).first();
      if (await target.count()) {
        await target.click({ force: true, timeout: 5000 });
        logger.info(`${isLast ? '마지막' : '첫'} 페이지 버튼 Playwright 클릭 [${selector}]`);
        await page.waitForTimeout(1000);
        return true;
      }
    } catch (err) {
      logger.warn(`${isLast ? '마지막' : '첫'} 페이지 버튼 Playwright 클릭 실패 [${selector}] — ${err.message}`);
    }
  }

  const result = await page.evaluate(({ isLast, selectors }) => {
    for (const selector of selectors) {
      const button = document.querySelector(selector);
      if (!button) continue;
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        /\bdisabled\b/i.test(button.className || '');
      if (disabled) {
        return { clicked: false, reason: 'disabled', selector };
      }

      button.scrollIntoView?.({ block: 'center', inline: 'center' });
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return { clicked: true, selector };
    }

    return { clicked: false, reason: 'not-found', selector: selectors.join(' | ') };
  }, { isLast, selectors });

  if (result.clicked) {
    logger.info(`${isLast ? '마지막' : '첫'} 페이지 버튼 클릭 [${result.selector}]`);
    return true;
  }

  if (result.reason === 'disabled') {
    logger.warn(`${isLast ? '마지막' : '첫'} 페이지 버튼 비활성 [${result.selector}]`);
    return false;
  }

  const pagerHtml = await page.evaluate(() =>
    document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage')?.innerHTML?.slice(0, 400) || ''
  );
  logger.warn(`${isLast ? '마지막' : '첫'} 페이지 버튼 탐색 실패 (${result.reason || 'unknown'} / ${result.selector || ''})`);
  logger.warn(`페이저 HTML: ${pagerHtml}`);
  return false;
}

async function detectActualTotalPages(page) {
  const pagerBefore = await readPagerLabel(page);
  const debugBefore = await readPagerDebug(page);
  logger.info(`>> 마지막 페이지 버튼 클릭 전 페이저: "${pagerBefore}"`);
  logPagerDebug('before-last-click', debugBefore);

  const clicked = await clickPagerEdge(page, 'last');
  if (!clicked) {
    const debugFailedClick = await readPagerDebug(page);
    logPagerDebug('last-click-failed', debugFailedClick);
    logger.warn('>> 마지막 페이지 버튼 클릭 실패 — 현재 선택 페이지/최대 페이지를 사용');
    return await getSelectedPageNumber(page) || await readMaxPageFromPager(page) || null;
  }

  try {
    await page.waitForFunction((before) => {
      const selected = document.querySelector(
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage a.w2pageList_label_selected, ' +
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage a[title="선택됨"]'
      );
      const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
      const selectedText = selected?.innerText?.trim() || selected?.textContent?.trim() || '';
      const pagerText = [...pager.querySelectorAll('a.w2pageList_label, a[id*="_page_"]')]
        .map(el => (el.value || el.innerText || el.textContent || '').trim().replace(/\s+/g, ''))
        .filter(Boolean)
        .join(' | ') || (pager?.innerText?.replace(/\s+/g, ' ').trim() || '');
      return selectedText && pagerText && pagerText !== before;
    }, { timeout: 15000 }, pagerBefore);
  } catch {
    logger.warn('마지막 페이지 이동 확인 시간 초과 — 현재 선택 페이지 직접 읽기');
  }

  await new Promise(r => setTimeout(r, 1000));

  const selectedPage = await getSelectedPageNumber(page);
  const pagerAfter = await readPagerLabel(page);
  const debugAfter = await readPagerDebug(page);
  logPagerDebug('after-last-click', debugAfter);
  if (!selectedPage || selectedPage <= 1) {
    const maxPage = await readMaxPageFromPager(page);
    logger.warn(
      `>> 총페이지 감지 이상 — 마지막 버튼 클릭 후 선택 페이지가 ${selectedPage ?? 'null'}입니다. ` +
      `페이저="${pagerAfter}", 페이저최대=${maxPage ?? 'null'}, 선택후보=${JSON.stringify(debugAfter.selected || [])}`
    );
    return maxPage && maxPage > 1 ? maxPage : null;
  }
  logger.info(`>> 마지막 페이지 버튼 클릭 완료 — 현재 선택 페이지 ${selectedPage ?? '?'}p (페이저: "${pagerAfter}")`);
  return selectedPage || null;
}

// 페이저의 모든 a 요소에서 숫자 추출 후 최대값 반환 (CSS 클래스 무관)
async function readMaxPageFromPager(page) {
  return page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return null;
    const normText = (raw) => {
      const t = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(t)) return t;
      if (t.length >= 4 && t.length % 2 === 0) {
        const h = t.slice(0, t.length / 2);
        if (h === t.slice(t.length / 2)) return h;
      }
      return t;
    };
    const nums = [...pager.querySelectorAll('a')]
      .map(el => parseInt(normText(el.value || el.innerText || el.textContent || ''), 10))
      .filter(n => !isNaN(n) && n > 0 && n < 10000);
    return nums.length ? Math.max(...nums) : null;
  });
}

// 실패 시 최대 3회 재시도 (시도마다 3초씩 대기 증가)
async function withRetry(fn, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      logger.warn(`[재시도 ${attempt}/${maxAttempts}] ${err.message}`);
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
}

// 체크포인트: 오늘 날짜 기준 중단 위치 저장/복원 (crawl_status/checkpoint)
const checkpointDocRef = () => db.collection('crawl_status').doc('checkpoint');

async function loadCheckpoint(todayStr) {
  try {
    const snap = await checkpointDocRef().get();
    if (!snap.exists) return null;
    const data = snap.data();
    // 날짜가 다르거나 이미 완료된 경우 무시
    if (data.date !== todayStr || data.status === 'completed') return null;
    return data;
  } catch { return null; }
}

async function saveCheckpoint(todayStr, useTypeIndex, completedPage) {
  try {
    await checkpointDocRef().set({
      date: todayStr,
      useTypeIndex,
      completedPage,
      status: 'interrupted',
      savedAt: FieldValue.serverTimestamp()
    });
  } catch (e) { logger.warn('체크포인트 저장 실패:', e.message); }
}

async function clearCheckpoint() {
  try {
    await checkpointDocRef().set({ status: 'completed', clearedAt: FieldValue.serverTimestamp() });
  } catch (e) { logger.warn('체크포인트 초기화 실패:', e.message); }
}

async function extractPageItems(page, useTypeCategory) {
  return page.evaluate((category) => {
    const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
    if (!tbody) return [];

    const rows = [...tbody.querySelectorAll('tr')];
    const data = [];

    // 2행이 한 쌍: 홀수행(주 데이터) + 짝수행(용도/상태)
    for (let i = 0; i < rows.length - 1; i += 2) {
      const mainRow = rows[i];
      const subRow = rows[i + 1];

      const cellText = mainRow.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
      const cellLines = cellText.split('\n').map(l => l.trim()).filter(Boolean);
      const caseLine = cellLines.find(l => l.includes('타경'))?.trim() || '';
      const caseMatch = caseLine.match(/(\d{4}\s*타경\s*\d+?)(?=\d{4}\s*타경|\D|$)/);
      const caseNumber = caseMatch?.[1]?.replace(/\s+/g, '');
      if (!caseNumber) continue;
      const courtName = cellLines.find(l => !l.includes('타경'))?.trim() ||
        caseLine.slice(0, caseMatch.index).trim();

      const itemNumber = mainRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
      const docId = `${caseNumber}_${itemNumber}`;

      const address = mainRow.querySelector('td:nth-child(4)')?.innerText?.trim();
      const duplicateCaseNumber = mainRow.querySelector('td:nth-child(5)')?.innerText?.trim() || '';
      const appraisalPrice = mainRow.querySelector('td:nth-child(7)')?.innerText?.trim();
      const saleDateRaw = mainRow.querySelector('td:nth-child(8)')?.innerText?.trim();
      const saleDateMatch = saleDateRaw?.match(/\d{4}\.\d{2}\.\d{2}/);

      const useType = subRow.querySelector('td:nth-child(1)')?.innerText?.trim();
      const minPrice = subRow.querySelector('td:nth-child(2)')?.innerText?.split('\n')[0].trim();
      const statusText = subRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '';

      // 상세 페이지 onclick 추출 (행 전체 또는 셀 버튼/링크)
      const clickEl = mainRow.querySelector('td button') || mainRow.querySelector('td a[onclick]');
      const onclickStr = clickEl?.getAttribute('onclick') || mainRow.getAttribute('onclick') || '';

      // onclick에서 파라미터 추출: fn_xxx('p1', 'p2', 'p3') 패턴
      const fnMatch = onclickStr.match(/\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]/);
      let detailUrl = null;
      if (fnMatch) {
        // p1=법원코드, p2=사건번호, p3=물건번호 추정
        detailUrl = `https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151G00.xml&jiwonCd=${encodeURIComponent(fnMatch[1])}&caseNo=${encodeURIComponent(fnMatch[2])}&mntrNo=${encodeURIComponent(fnMatch[3])}`;
      }

      data.push({
        docId,
        courtName,
        caseNumber,
        duplicateCaseNumber,
        itemNumber,
        useTypeCategory: category,
        useType,
        address: address?.split('\n')[0].trim(),
        appraisalPrice,
        minPrice,
        saleDate: saleDateMatch?.[0] || '',
        status: statusText.includes('유찰') ? 1 : 0,
        rawStatus: statusText,
        detailUrl,
        detailOnclick: onclickStr || null
      });
    }
    return data;
  }, useTypeCategory);
}

async function deleteLegacyMalformedDocs(item) {
  if (!item.address) return 0;

  const legacySnap = await db.collection('auctions')
    .where('address', '==', item.address)
    .limit(10)
    .get();

  const deletes = [];
  legacySnap.forEach(snap => {
    const old = snap.data();
    const malformedCaseNumber = old.caseNumber &&
      old.caseNumber !== item.caseNumber &&
      old.caseNumber.includes(item.caseNumber);
    if (snap.id !== item.docId && malformedCaseNumber) {
      deletes.push(snap.ref.delete());
    }
  });

  await Promise.all(deletes);
  return deletes.length;
}

async function saveItems(items) {
  let newItems = 0;
  let updatedItems = 0;
  for (const item of items) {
    if (!item.docId) continue;
    item.itemNumber = String(item.itemNumber || '').trim() || '1';

    const docRef = db.collection('auctions').doc(item.docId);
    const doc = await docRef.get();

    if (doc.exists && doc.data().address === item.address) {
      const existing = doc.data();
      const patch = {};
      if (!existing.itemNumber && item.itemNumber) patch.itemNumber = item.itemNumber;
      if (existing.caseNumber !== item.caseNumber) patch.caseNumber = item.caseNumber;
      if (!existing.courtName && item.courtName) patch.courtName = item.courtName;
      if (item.saleDate && existing.saleDate !== item.saleDate) patch.saleDate = item.saleDate;
      if (!existing.detailUrl && item.detailUrl) patch.detailUrl = item.detailUrl;
      if (!existing.detailOnclick && item.detailOnclick) patch.detailOnclick = item.detailOnclick;

      // DB에 이미 있는 물건 — 신건→유찰 전환만 업데이트
      if (existing.status === 0 && item.status === 1) {
        await docRef.update({
          ...patch,
          status: item.status,
          rawStatus: item.rawStatus,
          minPrice: item.minPrice,
          updatedAt: FieldValue.serverTimestamp()
        });
        updatedItems++;
      } else if (Object.keys(patch).length > 0) {
        await docRef.update({ ...patch, updatedAt: FieldValue.serverTimestamp() });
      }
      try {
        const deleted = await deleteLegacyMalformedDocs(item);
        if (deleted > 0) logger.info(`[legacy cleanup] ${item.docId}: ${deleted}건 삭제`);
      } catch (e) {
        logger.warn(`[legacy cleanup skip] ${item.docId}: ${e.message}`);
      }
      continue;
    }

    // 1회 유찰인데 DB에 신건 기록 없으면 스킵
    if (item.status === 1) {
      logger.info(`[skip] 유찰 미등록: ${item.docId} / rawStatus: ${item.rawStatus}`);
      continue;
    }

    // 신건만 새로 저장
    await docRef.set({
      courtName: item.courtName,
      caseNumber: item.caseNumber,
      duplicateCaseNumber: item.duplicateCaseNumber,
      itemNumber: item.itemNumber,
      useTypeCategory: item.useTypeCategory,
      useType: item.useType,
      address: item.address,
      appraisalPrice: item.appraisalPrice,
      minPrice: item.minPrice,
      saleDate: item.saleDate,
      status: item.status,
      rawStatus: item.rawStatus,
      detailUrl: item.detailUrl || null,
      detailOnclick: item.detailOnclick || null,
      createdAt: FieldValue.serverTimestamp()
    });

    try {
      const deleted = await deleteLegacyMalformedDocs(item);
      if (deleted > 0) logger.info(`[legacy cleanup] ${item.docId}: ${deleted}건 삭제`);
    } catch (e) {
      logger.warn(`[legacy cleanup skip] ${item.docId}: ${e.message}`);
    }

    newItems++;
  }
  return { newItems, updatedItems };
}

/**
 * 대법원 경매 크롤러 엔진
 */
async function runAuctionCrawler(mode = 'daily', options = {}) {
  const browser = await chromium.launch({
    args: sparticuzChromium.args,
    executablePath: await sparticuzChromium.executablePath(),
    headless: true
  });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(120000);
  page.setDefaultTimeout(120000);

  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  // JS 에러 및 콘솔 메시지 캡처 (페이저 디버그 포함)
  const jsErrors = [];
  page.on('pageerror', err => jsErrors.push(err.message));
  page.on('console', msg => {
    const text = msg.text();
    if (msg.type() === 'error') {
      jsErrors.push(`[console] ${text}`);
    } else if (text.startsWith('[PAGER_BTNS]') || text.startsWith('[ALL_BTNS]')) {
      logger.info(`[페이저 디버그] ${text}`);
    }
  });

  let fromStr, toStr;
  if (options.fromDate) {
    fromStr = options.fromDate;
    toStr = options.toDate || options.fromDate;
  } else {
    const { from, to } = getDateRange();
    fromStr = formatDate(from);
    toStr = formatDate(to);
  }
  const startedAt = new Date();
  const stats = {};
  const activeUseTypes = (options.useTypes && options.useTypes.length > 0) ? options.useTypes : USE_TYPES;
  const activeFlbdMin = options.flbdMin || '전체';
  const activeFlbdMax = options.flbdMax || '1회';
  const crawlLogs = [];
  const statusRef = db.collection('crawl_status').doc('current');
  const pushStatus = async (patch) => {
    try { await statusRef.set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true }); } catch (e) { /* 상태 기록 실패는 무시 */ }
  };
  const pushLog = async (msg) => {
    const ts = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().substring(11, 19);
    crawlLogs.unshift(`${ts} ${msg}`);
    if (crawlLogs.length > 40) crawlLogs.length = 40;
    await pushStatus({ logs: crawlLogs });
  };
  const checkStopRequested = async () => {
    try {
      const snap = await statusRef.get();
      if (snap.exists && snap.data()?.stopRequested) {
        throw new StopCrawlError();
      }
    } catch (e) {
      if (e instanceof StopCrawlError) throw e;
      logger.warn('중지 요청 확인 실패:', e.message);
    }
  };

  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.setExtraHTTPHeaders({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    // 수동 파싱 시작은 항상 처음부터 새로 돈다. 체크포인트는 정기/재개 실행에서만 사용한다.
    if (mode === 'bulk') {
      await clearCheckpoint();
    }
    const checkpoint = mode === 'bulk' ? null : await loadCheckpoint(fromStr);
    const resumeUseTypeIndex = checkpoint?.useTypeIndex ?? 0;
    const resumeFromPage = checkpoint ? Math.max(1, checkpoint.completedPage - 1) : null;
    const initialStats = activeUseTypes.reduce((acc, useType) => {
      acc[useType] = emptyUseTypeStats();
      return acc;
    }, {});
    Object.assign(stats, initialStats);

    await pushStatus({
      isRunning: true,
      mode,
      searchDate: fromStr,
      searchToDate: toStr,
      stats: initialStats,
      totalNewItems: 0,
      totalUpdatedItems: 0,
      currentUseType: null,
      currentPage: 0,
      currentTotalPages: null,
      currentTotalCount: null,
      stopRequested: false,
      stopped: false,
      error: null,
      crawlerVersion: CRAWLER_VERSION,
      logs: [
        checkpoint
          ? `재개: ${USE_TYPES[resumeUseTypeIndex]} ${resumeFromPage}p부터 역방향 크롤링 (${CRAWLER_VERSION})`
          : `크롤링 시작 (${CRAWLER_VERSION})`
      ],
      startedAt: FieldValue.serverTimestamp()
    });

    if (checkpoint) {
      const resumeMsg = `[재개] ${USE_TYPES[resumeUseTypeIndex]} ${resumeFromPage}페이지부터 역방향으로 이어서 크롤링`;
      logger.info(resumeMsg);
      await pushLog(resumeMsg);
    }

    for (let useTypeIdx = 0; useTypeIdx < activeUseTypes.length; useTypeIdx++) {
      await checkStopRequested();
      const useTypeLabel = activeUseTypes[useTypeIdx];
      stats[useTypeLabel] = emptyUseTypeStats();

      // 체크포인트: 이미 완료된 용도 건너뜀
      if (useTypeIdx < resumeUseTypeIndex) {
        logger.info(`[${useTypeLabel}] checkpoint: 이미 완료 — 건너뜀`);
        continue;
      }

      await pushStatus({ currentUseType: useTypeLabel, currentPage: 0, currentTotalPages: null, currentTotalCount: null });

      // 용도별로 페이지 새로 로드 (검색 후 Nexacro가 폼을 DOM에서 제거하므로)
      await page.goto('https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml', { waitUntil: 'load', timeout: 120000 });
      await page.waitForTimeout(15000);
      await page.waitForSelector('#mf_wfm_mainFrame_sbx_rletLclLst', { timeout: 120000 });
      await page.waitForTimeout(1000);

      // 법원/용도/유찰횟수 설정 (change 이벤트 포함해야 Nexacro 내부 모델 갱신됨)
      await page.evaluate(({ useType, flbdMin, flbdMax }) => {
        const setSelectByText = (id, text, fallbackIndex = null) => {
          const el = document.getElementById(id);
          if (!el) return false;

          const options = Array.from(el.options || []);
          const option = options.find(o => o.text.trim() === text) ||
            options.find(o => o.value === text) ||
            options.find(o => o.text.trim().includes(text));

          if (option) {
            el.selectedIndex = option.index;
            el.value = option.value;
          } else if (fallbackIndex !== null && options[fallbackIndex]) {
            el.selectedIndex = fallbackIndex;
            el.value = options[fallbackIndex].value;
          } else {
            return false;
          }

          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        };

        setSelectByText('mf_wfm_mainFrame_sbx_rletCortOfc', '전체', 0); // 법원
        setSelectByText('mf_wfm_mainFrame_sbx_rletLclLst', useType);    // 용도
        setSelectByText('mf_wfm_mainFrame_sbx_rletFlbdCntMin', flbdMin, 0); // 유찰횟수 최소
        setSelectByText('mf_wfm_mainFrame_sbx_rletFlbdCntMax', flbdMax);  // 유찰횟수 최대
      }, { useType: useTypeLabel, flbdMin: activeFlbdMin, flbdMax: activeFlbdMax });
      await page.waitForTimeout(500);

      // 실제 적용된 검색 조건 확인
      const filterVerify = await page.evaluate(() => {
        const getSelect = id => {
          const el = document.getElementById(id);
          if (!el) return { value: '(없음)', text: '(없음)' };
          return {
            value: el.value ?? '',
            text: el.selectedOptions?.[0]?.text?.trim() || ''
          };
        };
        const court = getSelect('mf_wfm_mainFrame_sbx_rletCortOfc');
        const useType = getSelect('mf_wfm_mainFrame_sbx_rletLclLst');
        const flbdMin = getSelect('mf_wfm_mainFrame_sbx_rletFlbdCntMin');
        const flbdMax = getSelect('mf_wfm_mainFrame_sbx_rletFlbdCntMax');
        return {
          court: court.text || court.value,
          courtValue: court.value,
          useType: useType.text || useType.value,
          useTypeValue: useType.value,
          flbdMin: flbdMin.text || flbdMin.value,
          flbdMinValue: flbdMin.value,
          flbdMax: flbdMax.text || flbdMax.value,
          flbdMaxValue: flbdMax.value,
        };
      });
      const filterLog = `검색조건 — 법원: ${filterVerify.court} | 용도: ${filterVerify.useType} | 유찰: ${filterVerify.flbdMin}~${filterVerify.flbdMax}`;
      logger.info(`[${useTypeLabel}] ${filterLog}`);
      await pushStatus({ filterVerify });
      await pushLog(`[${useTypeLabel}] ${filterLog}`);

      // 날짜 설정: page.click()으로 실제 포커스 → ESC로 달력 팝업 닫기 → 타이핑
      // evaluate()로 focus()만 하면 Playwright 키보드 이벤트가 제대로 전달 안 됨
      await page.click('#mf_wfm_mainFrame_cal_rletPerdStr_input');
      await page.waitForTimeout(300);
      await page.keyboard.press('Escape'); // 달력 팝업 닫기
      await page.waitForTimeout(200);
      await page.keyboard.press('Control+a');
      await page.keyboard.type(fromStr, { delay: 50 }); // YYYY.MM.DD 형식
      await page.waitForTimeout(300);

      await page.click('#mf_wfm_mainFrame_cal_rletPerdEnd_input');
      await page.waitForTimeout(300);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      await page.keyboard.press('Control+a');
      await page.keyboard.type(toStr, { delay: 50 }); // YYYY.MM.DD 형식
      await page.waitForTimeout(300);

      // 설정된 날짜 확인
      const dateVerify = await page.evaluate(() => ({
        from: document.getElementById('mf_wfm_mainFrame_cal_rletPerdStr_input')?.value,
        to: document.getElementById('mf_wfm_mainFrame_cal_rletPerdEnd_input')?.value
      }));
      logger.info(`[${useTypeLabel}] 날짜 설정 — FROM: ${dateVerify.from}, TO: ${dateVerify.to}`);

      // 검색 버튼 클릭 (evaluate로 직접 조작)
      await page.evaluate(() => {
        const btn = document.getElementById('mf_wfm_mainFrame_btn_gdsDtlSrch');
        if (btn) btn.click();
      });
      // 검색 결과 로딩 대기 (0건이면 그리드 자체가 DOM에서 사라지므로 waitForSelector 미사용)
      await page.waitForTimeout(10000);

      // 데이터 행 수 확인 (tbody 없으면 0건으로 처리)
      const rowCount = await page.evaluate(() => {
        const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
        return tbody ? tbody.querySelectorAll('tr').length : 0;
      });
      logger.info(`[${useTypeLabel}] 검색 결과 행 수: ${rowCount}`);

      if (rowCount === 0) {
        stats[useTypeLabel].totalCount = 0;
        stats[useTypeLabel].totalPages = 0;
        await pushStatus({ stats });
        logger.info(`[${useTypeLabel}] 결과 없음 — 다음 용도로 이동`);
        continue;
      }

      // 페이지당 40개 설정 — 총페이지 계산에는 쓰지 않고 사이트 페이저가 보여주는 마지막 페이지를 읽는다.
      const rowsBefore = await page.evaluate(() => {
        const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
        return tbody ? tbody.querySelectorAll('tr').length : 0;
      });

      await page.evaluate((pageSizeValue) => {
        const sel = document.getElementById('mf_wfm_mainFrame_sbx_pageSize');
        if (sel) {
          const pageSize = String(pageSizeValue);
          const option = Array.from(sel.options || []).find(o => o.value === pageSize || o.textContent.trim() === pageSize);
          if (option) {
            sel.selectedIndex = option.index;
            sel.value = option.value;
          } else {
            sel.value = pageSize;
          }
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, PAGE_SIZE);

      // 행수가 바뀔 때까지 대기 (최대 15초) — 이미 40개면 변화 없으니 그대로 진행
      try {
        await page.waitForFunction(
          (prev) => {
            const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
            return tbody ? tbody.querySelectorAll('tr').length !== prev : false;
          },
          { timeout: 15000 },
          rowsBefore
        );
      } catch { /* 행수 변화 없음 = 이미 40개이거나 총건수 40 미만 — 그대로 진행 */ }

      const selectedPageSize = await page.evaluate(() => {
        const sel = document.getElementById('mf_wfm_mainFrame_sbx_pageSize');
        const selectedText = sel?.selectedOptions?.[0]?.textContent?.trim() || sel?.value || '';
        const matched = selectedText.match(/\d+/);
        return matched ? parseInt(matched[0], 10) : null;
      });
      if (selectedPageSize !== PAGE_SIZE) {
        throw new Error(`[${useTypeLabel}] 페이지당 표시 ${PAGE_SIZE}개 적용 실패: 현재 ${selectedPageSize ?? '알 수 없음'}`);
      }

      // 총 건수는 표시용으로만 파악하고, 실제 페이지 수는 페이저의 마지막 페이지에서 읽는다.
      const totalCount = await page.evaluate(() => {
        const text = document.body.innerText;
        const patterns = [
          /물건수\s*([\d,]+)/,          // "물건수 3,071" 또는 "물건수3071"
          /총\s*([\d,]+)\s*건/,          // "총 3,071건"
          /총건수\s*:?\s*([\d,]+)/,      // "총건수: 3071"
        ];
        for (const p of patterns) {
          const m = text.match(p);
          if (m) return parseInt(m[1].replace(/,/g, ''), 10);
        }
        return null;
      });
      const actualRowCount = await page.evaluate(() => {
        const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
        return tbody ? tbody.querySelectorAll('tr').length : 0;
      });
      const actualTotalPages = await detectActualTotalPages(page);
      const totalPages = normalizeTotalPages(actualTotalPages);
      stats[useTypeLabel].totalCount = totalCount;
      stats[useTypeLabel].totalPages = totalPages;
      const startMsg = `[${useTypeLabel}] 총 ${totalCount ?? '?'}건 / 총 ${totalPages ?? '?'}페이지`;
      logger.info(startMsg);
      await pushStatus({ currentTotalCount: totalCount, currentTotalPages: totalPages, stats });
      await pushLog(startMsg);

      // 마지막 페이지에서 1페이지 방향으로 역방향 크롤링
      const startPage = (useTypeIdx === resumeUseTypeIndex && resumeFromPage)
        ? Math.min(resumeFromPage, totalPages || resumeFromPage)
        : totalPages;

      if (!startPage) {
        logger.warn(`[${useTypeLabel}] 실제 페이지 수를 확인하지 못해 다음 용도로 이동`);
        continue;
      }

      if (startPage < totalPages) {
        const backtrackMsg = `[${useTypeLabel}] ${totalPages}p에서 ${startPage}p까지 역방향 이동 중...`;
        logger.info(backtrackMsg);
        await pushLog(backtrackMsg);

        for (let p = totalPages; p > startPage; p--) {
          const moved = await goToPreviousPage(page, p);
          if (!moved) {
            logger.warn(`[${useTypeLabel}] 역방향 이동 실패 (${p} → ${p - 1}) — 현재 페이지부터 진행`);
            break;
          }
        }
      }

      // getSelectedPageNumber는 Nexacro 렌더링 타이밍 이슈로 잘못된 값을 반환할 수 있어 startPage를 직접 사용
      let currentPage = startPage;
      let processedPages = 0;
      while (currentPage >= 1) {
        await checkStopRequested();
        processedPages++;
        stats[useTypeLabel].currentPage = currentPage;
        stats[useTypeLabel].processedPages = processedPages;
        stats[useTypeLabel].pages = processedPages;
        const pageMsg = `[${useTypeLabel}] step ${processedPages}) ${currentPage}p 처리중 (총 ${totalPages ?? '?'}p)`;
        logger.info(pageMsg);
        await pushStatus({ currentPage, stats });
        await pushLog(pageMsg);

        // 페이지 추출 실패 시 최대 3회 재시도
        const items = await withRetry(() => extractPageItems(page, useTypeLabel));
        if (items.length === 0) break;

        const statusDist = items.reduce((acc, it) => {
          const k = it.rawStatus || '(없음)';
          acc[k] = (acc[k] || 0) + 1;
          return acc;
        }, {});
        logger.info(`[${useTypeLabel}] ${currentPage}p 추출 ${items.length}건 — 상태: ${JSON.stringify(statusDist)}`);

        const pageNewItems = items.filter(item => item.status === 0).length;
        const pageFailItems = items.filter(item => item.status === 1).length;
        stats[useTypeLabel].crawledItems += items.length;
        stats[useTypeLabel].crawledNewItems += pageNewItems;
        stats[useTypeLabel].crawledFailItems += pageFailItems;

        const { newItems, updatedItems } = await saveItems(items);
        stats[useTypeLabel].newItems += newItems;
        stats[useTypeLabel].updatedItems += updatedItems;

        const totalNewItems = Object.values(stats).reduce((s, v) => s + v.newItems, 0);
        const totalUpdatedItems = Object.values(stats).reduce((s, v) => s + v.updatedItems, 0);
        const saveMsg = `[${useTypeLabel}] ${currentPage}p 완료 — 추출 신건 ${pageNewItems}건 / 유찰1회 ${pageFailItems}건, 저장 신규 ${newItems}건 / 업데이트 ${updatedItems}건`;
        logger.info(saveMsg);
        await pushStatus({ stats, totalNewItems, totalUpdatedItems });
        await pushLog(saveMsg);

        // 페이지 단위 체크포인트 저장 (오류 시 이 페이지 다음부터 재개 가능)
        await saveCheckpoint(fromStr, useTypeIdx, currentPage);

        if (currentPage <= 1) break;

        await checkStopRequested();

        const movedPage = await goToPreviousStrictPage(page, currentPage);
        if (!movedPage) {
          const allDone = processedPages >= (totalPages ?? 0);
          const reason = lastNavigationError || '이전 페이지 이동 불가';
          const doneMsg = allDone
            ? `[${useTypeLabel}] 총 ${totalPages}p 수집 완료 — ${processedPages}페이지 크롤링 완료`
            : `[${useTypeLabel}] 크롤링 실패 — 총 ${totalPages ?? '?'}p 중 ${processedPages}p만 처리 후 중단 (${reason})`;
          logger.info(doneMsg);
          await pushLog(doneMsg);
          break;
        }
        currentPage = movedPage;
      }
    }

    const totalNewItems = Object.values(stats).reduce((sum, s) => sum + s.newItems, 0);
    const totalUpdatedItems = Object.values(stats).reduce((sum, s) => sum + s.updatedItems, 0);

    // 전체 완료 → 체크포인트 초기화
    await clearCheckpoint();

    await pushStatus({ isRunning: false, finishedAt: FieldValue.serverTimestamp(), stats, totalNewItems, totalUpdatedItems });
    await pushLog(`완료 — 신규 ${totalNewItems}건 / 업데이트 ${totalUpdatedItems}건`);

    await db.collection('auction_auto').add({
      mode,
      searchDate: fromStr,
      stats,
      totalNewItems,
      totalUpdatedItems,
      success: true,
      startedAt,
      finishedAt: FieldValue.serverTimestamp(),
      logs: [...crawlLogs]
    });

    return { success: true, totalNewItems, totalUpdatedItems };

  } catch (error) {
    if (error instanceof StopCrawlError) {
      logger.info('크롤링 중지 요청 처리 완료');
      const totalNewItems = Object.values(stats || {}).reduce((sum, s) => sum + (s.newItems || 0), 0);
      const totalUpdatedItems = Object.values(stats || {}).reduce((sum, s) => sum + (s.updatedItems || 0), 0);
      try {
        await pushStatus({
          isRunning: false,
          stopped: true,
          stopRequested: false,
          error: null,
          finishedAt: FieldValue.serverTimestamp(),
          stats,
          totalNewItems,
          totalUpdatedItems
        });
        await pushLog(`중지됨 — 신규 ${totalNewItems}건 / 업데이트 ${totalUpdatedItems}건`);
      } catch (e) { /* 무시 */ }
      await db.collection('auction_auto').add({
        mode,
        searchDate: fromStr || '',
        success: false,
        stopped: true,
        stats,
        totalNewItems,
        totalUpdatedItems,
        finishedAt: FieldValue.serverTimestamp(),
        logs: [...crawlLogs]
      });
      return { success: false, stopped: true, totalNewItems, totalUpdatedItems, stats };
    }

    logger.error('대법원 경매 크롤링 처리 실패:', error);
    // 에러 시 체크포인트 유지 — 재실행 시 중단 위치부터 이어서 크롤 가능
    try { await pushStatus({ isRunning: false, error: error.message, finishedAt: FieldValue.serverTimestamp() }); } catch (e) { /* 무시 */ }
    await db.collection('auction_auto').add({
      mode,
      searchDate: fromStr || '',
      success: false,
      error: error.message,
      finishedAt: FieldValue.serverTimestamp(),
      logs: [...crawlLogs]
    });
    throw error;
  } finally {
    try { await page.close(); } catch (e) { logger.warn('page.close 실패:', e.message); }
    try { await browser.close(); } catch (e) { logger.warn('browser.close 실패:', e.message); }
  }
}

// ==================== 매각예정물건 크롤러 (PGJ157M00) ====================

// PGJ157M00 폼 요소 ID (디버그 엔드포인트로 확인)
const SCHEDULED_FORM = {
  yearSelect:     'mf_wfm_mainFrame_sbx_dspslSchdGdsCsYear',
  usageSelect:    'mf_wfm_mainFrame_sbx_dspslSchdGdsLclLst',
  subtypeSelect:  'mf_wfm_mainFrame_sbx_dspslSchdGdsMclLst',
  flbdMinSelect:  'mf_wfm_mainFrame_sbx_dspslSchdGdsFlbdCntMin',
  flbdMaxSelect:  'mf_wfm_mainFrame_sbx_dspslSchdGdsFlbdCntMax',
  fromDateInput:  'mf_wfm_mainFrame_cal_dspslSchdGdsPerdStr_input',
  toDateInput:    'mf_wfm_mainFrame_cal_dspslSchdGdsPerdEnd_input',
  searchBtn:      'mf_wfm_mainFrame_btn_dspslSchdGdsSrch'
};

async function extractScheduledPageItems(page, useTypeCategory) {
  return page.evaluate((category) => {
    // 결과 그리드 tbody: 정확한 ID 우선, 없으면 mainFrame 내 body_tbody 폴백
    let tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
    if (!tbody) {
      tbody = [...document.querySelectorAll('[id*="wfm_mainFrame"][id$="body_tbody"]')]
        .find(t => t.querySelectorAll('tr').length > 0) || null;
    }
    if (!tbody || tbody.querySelectorAll('tr').length === 0) return { items: [], tbodyId: null };

    const rows = [...tbody.querySelectorAll('tr')];
    const data = [];

    for (let i = 0; i < rows.length - 1; i += 2) {
      const mainRow = rows[i];
      const subRow = rows[i + 1];

      const cellText = mainRow.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
      const cellLines = cellText.split('\n').map(l => l.trim()).filter(Boolean);
      const caseLine = cellLines.find(l => l.includes('타경'))?.trim() || '';
      const caseMatch = caseLine.match(/(\d{4}\s*타경\s*\d+?)(?=\d{4}\s*타경|\D|$)/);
      const caseNumber = caseMatch?.[1]?.replace(/\s+/g, '');
      if (!caseNumber) continue;

      // 법원명 파싱: 1차 - 타경 없는 줄, 2차 - caseLine에서 사건번호 앞 텍스트, 3차 - 첫 숫자 이전 텍스트
      let courtName = cellLines.find(l => !l.includes('타경'))?.trim()
        || caseLine.slice(0, caseMatch.index).trim()
        || (caseLine.match(/^([^\d]+)\d{4}/)?.[1]?.trim() ?? '');
      if (!courtName) continue; // 법원명 없으면 파싱 실패로 간주하고 건너띄기
      const itemNumber = mainRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
      const docId = `${caseNumber}_${itemNumber}`;
      const address = mainRow.querySelector('td:nth-child(4)')?.innerText?.trim();
      const duplicateCaseNumber = mainRow.querySelector('td:nth-child(5)')?.innerText?.trim() || '';
      const appraisalPrice = mainRow.querySelector('td:nth-child(7)')?.innerText?.trim();
      const saleDateRaw = mainRow.querySelector('td:nth-child(8)')?.innerText?.trim();
      const saleDateMatch = saleDateRaw?.match(/\d{4}\.\d{2}\.\d{2}/);

      const useType = subRow.querySelector('td:nth-child(1)')?.innerText?.trim();
      const minPrice = subRow.querySelector('td:nth-child(2)')?.innerText?.split('\n')[0].trim();
      const statusText = subRow.querySelector('td:nth-child(3)')?.innerText?.trim() || '';

      const clickEl = mainRow.querySelector('td button') || mainRow.querySelector('td a[onclick]');
      const onclickStr = clickEl?.getAttribute('onclick') || mainRow.getAttribute('onclick') || '';
      const fnMatch = onclickStr.match(/\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]/);
      let detailUrl = null;
      if (fnMatch) {
        detailUrl = `https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151G00.xml&jiwonCd=${encodeURIComponent(fnMatch[1])}&caseNo=${encodeURIComponent(fnMatch[2])}&mntrNo=${encodeURIComponent(fnMatch[3])}`;
      }

      data.push({
        docId, courtName, caseNumber, duplicateCaseNumber, itemNumber,
        useTypeCategory: category, useType,
        address: address?.split('\n')[0].trim(),
        appraisalPrice, minPrice,
        saleDate: saleDateMatch?.[0] || '',
        status: statusText.includes('유찰') ? 1 : 0,
        rawStatus: statusText,
        detailUrl, detailOnclick: onclickStr || null
      });
    }

    return { items: data, tbodyId: tbody.id };
  }, useTypeCategory);
}

async function goToNextScheduledPage(page, tbodyId, currentFirstDocId) {
  const clickResult = await page.evaluate(() => {
    const isVisible = (el) => {
      const s = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 0 && r.height > 0;
    };
    const labelOf = (el) => [el.id, el.className, el.title, el.getAttribute('aria-label'), el.textContent?.trim()].filter(Boolean).join('|');

    const controls = [...document.querySelectorAll('[id*="pgl_"] button, [id*="pgl_"] a, [id*="pgl_"] li')]
      .filter(isVisible)
      .map(el => ({ el, label: labelOf(el) }))
      .filter(({ label }) => label);

    // 페이지 컨트롤 목록 (디버그용)
    const controlLabels = controls.map(c => c.label);

    // 우선순위: 다음페이지 단일 이동(w2pageList_col_next) → 다음 목록 그룹(w2pageList_col_nextPage)
    // 주의: label에 id가 포함되어 있으므로 pageList 자체는 제외 조건에 넣지 않음
    const nextSingleBtn = controls.find(({ label }) =>
      /w2pageList_col_next(?!Page)/i.test(label) &&
      !/(마지막)/i.test(label)
    );
    const nextGroupBtn = controls.find(({ label }) =>
      /w2pageList_col_nextPage/i.test(label) &&
      !/(마지막)/i.test(label)
    );

    const btn = nextSingleBtn || nextGroupBtn;
    const target = btn?.el?.closest('button') || btn?.el;
    if (!target) return { clicked: false, reason: 'button_absent', controlLabels };
    target.click();
    return { clicked: true, usedGroup: !nextSingleBtn, controlLabels };
  });

  if (!clickResult.clicked) {
    logger.info('[goToNextScheduledPage] 다음 버튼 없음. 컨트롤:', JSON.stringify(clickResult.controlLabels));
    return false;
  }
  logger.info(`[goToNextScheduledPage] 클릭 (그룹이동:${clickResult.usedGroup})`);


  try {
    await page.waitForFunction(
      ({ tbodyId: tid, prevId }) => {
        const tbody = tid ? document.getElementById(tid) : document.querySelector('tbody[id*="body_tbody"]');
        if (!tbody) return false;
        const rows = tbody.querySelectorAll('tr');
        if (!rows.length) return false;
        const cellText = rows[0]?.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
        const m = cellText.match(/\d{4}\s*타경\s*\d+/);
        const docId = m ? m[0].replace(/\s+/g, '') : null;
        return docId && docId !== prevId;
      },
      { tbodyId, prevId: currentFirstDocId },
      { timeout: 15000 }
    );
  } catch {
    // 15초 내 그리드 변경 없음 — 마지막 페이지이거나 클릭 실패
    logger.info('[goToNextScheduledPage] 그리드 변경 없음 (15초 타임아웃) — prevId:', currentFirstDocId);
    return false;
  }
  return true;
}

// 매각예정 그리드: 마지막 페이지로 이동 후 페이지 번호 반환
async function navigateToScheduledLastPage(page) {
  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      const s = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0;
    };
    const btn = [...document.querySelectorAll('[id*="pgl_"] button')]
      .filter(isVisible)
      .find(b => /w2pageList_col_nextPage|마지막.?페이지/i.test([b.id, b.className, b.title].join('|')) && !b.disabled);
    if (!btn) return false;
    btn.click();
    return true;
  });
  if (!clicked) {
    logger.info('[navigateToScheduledLastPage] 마지막 페이지 버튼 없음');
    return null;
  }
  await page.waitForTimeout(2500);
  const pageNum = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('[id*="pgl_"] button, [id*="pgl_"] li, [id*="pgl_"] a')]
      .filter(el => {
        const r = el.getBoundingClientRect();
        if (!r.width) return false;
        const cls = el.className || '';
        return cls.includes('select') || el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true';
      })
      .map(el => parseInt(el.textContent?.trim()))
      .filter(n => !isNaN(n) && n > 0);
    return candidates.length ? Math.max(...candidates) : null;
  });
  logger.info(`[navigateToScheduledLastPage] 마지막 페이지: ${pageNum}`);
  return pageNum;
}

// 매각예정 그리드: 이전 페이지로 이동 (targetPage = currentPageNum - 1)
// Nexacro 페이지네이션 구조: 페이지 번호 버튼 + 이전/다음 목록 그룹 버튼만 있음
// 흐름: 목표 페이지 번호 직접 클릭 → 안보이면 이전 목록 클릭 후 번호 클릭
async function goToPreviousScheduledPage(page, tbodyId, currentFirstDocId, targetPageNum) {
  const gridChangeFn = async () => {
    try {
      await page.waitForFunction(
        ({ tbodyId: tid, prevId }) => {
          const tbody = tid ? document.getElementById(tid) : document.querySelector('tbody[id*="body_tbody"]');
          if (!tbody) return false;
          const rows = tbody.querySelectorAll('tr');
          if (!rows.length) return false;
          const cellText = rows[0]?.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
          const m = cellText.match(/\d{4}\s*타경\s*\d+/);
          const itemNumber = rows[0]?.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
          const docId = m ? `${m[0].replace(/\s+/g, '')}_${itemNumber}` : null;
          return docId && docId !== prevId;
        },
        { tbodyId, prevId: currentFirstDocId },
        { timeout: 12000 }
      );
      return true;
    } catch { return false; }
  };

  const isVisible = (el) => {
    const s = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 0 && r.height > 0;
  };

  // 1단계: 목표 페이지 번호가 현재 페이지네이터에 보이면 직접 클릭
  const directClicked = await page.evaluate((target) => {
    const isVis = (el) => {
      const s = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0;
    };
    const btn = [...document.querySelectorAll('[id*="pgl_"] button, [id*="pgl_"] li, [id*="pgl_"] a')]
      .find(el => isVis(el) && parseInt(el.textContent?.trim()) === target);
    if (!btn) return false;
    btn.click();
    return true;
  }, targetPageNum);

  if (directClicked) {
    logger.info(`[goToPreviousScheduledPage] ${targetPageNum}p 직접 클릭`);
    if (await waitForScheduledSelectedPage(page, targetPageNum)) return { moved: true };
    const changed = await gridChangeFn();
    const selectedPage = await readScheduledSelectedPage(page);
    if (changed && (selectedPage === targetPageNum || selectedPage === null)) return { moved: true };
    logger.info(`[goToPreviousScheduledPage] ${targetPageNum}p 직접 클릭 후 그리드 미변경`);
  }

  // 2단계: 이전 목록(그룹) 클릭 → 페이지 그룹 변경
  let groupClicked = false;
  const prevGroupSelectors = [
    '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn > button.w2pageList_col_prev[title="이전 목록"]',
    '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn button.w2pageList_col_prev',
    '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn'
  ];
  for (const selector of prevGroupSelectors) {
    try {
      const target = page.locator(selector).first();
      if (await target.count()) {
        await target.click({ force: true, timeout: 5000 });
        logger.info(`[goToPreviousScheduledPage] 이전 목록 Playwright 클릭: ${selector}`);
        groupClicked = true;
        break;
      }
    } catch (err) {
      logger.info(`[goToPreviousScheduledPage] 이전 목록 Playwright 클릭 실패: ${selector} / ${err.message}`);
    }
  }

  if (!groupClicked) {
    groupClicked = await page.evaluate(() => {
    const isVis = (el) => {
      const s = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0;
    };
    const directButton = document.querySelector('#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn > button.w2pageList_col_prev') ||
      document.querySelector('#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn button.w2pageList_col_prev');
    if (directButton && isVis(directButton)) {
      directButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      directButton.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      directButton.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      directButton.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      directButton.click();
      return true;
    }
    const directLi = document.querySelector('#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_prev_btn');
    if (directLi && isVis(directLi)) {
      directLi.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      directLi.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      directLi.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      directLi.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      directLi.click();
      return true;
    }
    const controls = [...document.querySelectorAll('[id*="pgl_"] button, [id*="pgl_"] a, [id*="pgl_"] li')]
      .filter(isVis);
    const btn = controls.find(el => {
      const label = [el.id, el.className, el.title, el.getAttribute('aria-label'), el.textContent].filter(Boolean).join('|');
      return /(이전\s*목록|Prev(?!.*Page)|w2pageList_col_prev)/i.test(label) &&
        !/(첫\s*페이지|First|prevPage|pagePrev|w2pageList_col_prevPage)/i.test(label);
    });
    if (!btn) return false;
    btn.click();
    return true;
    });
  }

  if (!groupClicked) {
    logger.info('[goToPreviousScheduledPage] 이전 목록 버튼 없음');
    return { moved: false, reason: 'no_prev_group_button' };
  }
  logger.info('[goToPreviousScheduledPage] 이전 목록 클릭 — 페이지 번호 그룹 변경 대기');
  await page.waitForTimeout(1000);

  // 3단계: 그룹 변경 후 목표 페이지 번호 클릭
  const pageClicked = await page.evaluate((target) => {
    const isVis = (el) => {
      const s = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0;
    };
    const btn = [...document.querySelectorAll('[id*="pgl_"] button, [id*="pgl_"] li, [id*="pgl_"] a')]
      .find(el => isVis(el) && parseInt(el.textContent?.trim()) === target);
    if (!btn) return false;
    btn.click();
    return true;
  }, targetPageNum);

  if (!pageClicked) {
    logger.info(`[goToPreviousScheduledPage] 이전 목록 이후에도 ${targetPageNum}p 버튼 없음`);
    return { moved: false, reason: 'target_page_not_visible' };
  }
  logger.info(`[goToPreviousScheduledPage] 이전 목록 후 ${targetPageNum}p 클릭`);

  if (await waitForScheduledSelectedPage(page, targetPageNum)) return { moved: true };
  const changed = await gridChangeFn();
  const selectedPage = await readScheduledSelectedPage(page);
  if (changed && (selectedPage === targetPageNum || selectedPage === null)) return { moved: true };
  if (!changed) {
    logger.info('[goToPreviousScheduledPage] 그리드 변경 없음 (12초 타임아웃)');
    return { moved: false, reason: `timeout_selected_${selectedPage ?? 'unknown'}` };
  }
  return { moved: false, reason: `selected_${selectedPage}_not_${targetPageNum}` };
}

async function saveScheduledItems(items) {
  let newItems = 0, updatedItems = 0, skippedItems = 0;
  let crawledNewItems = 0, crawledFailItems = 0;

  for (const item of items) {
    if (!item.docId) { skippedItems++; continue; }
    item.itemNumber = String(item.itemNumber || '').trim() || '1';

    const docRef = db.collection('auctions').doc(item.docId);
    const doc = await docRef.get();

    if (doc.exists) {
      const existing = doc.data();
      const patch = {};

      // 신건→유찰 전환 또는 최저가 변경 시에만 업데이트
      if (existing.status === 0 && item.status === 1) patch.status = 1;
      if (item.rawStatus && existing.rawStatus !== item.rawStatus) patch.rawStatus = item.rawStatus;
      if (item.minPrice && item.minPrice !== existing.minPrice) patch.minPrice = item.minPrice;
      if (!existing.detailUrl && item.detailUrl) patch.detailUrl = item.detailUrl;
      if (!existing.detailOnclick && item.detailOnclick) patch.detailOnclick = item.detailOnclick;

      if (Object.keys(patch).length > 0) {
        await docRef.update({ ...patch, updatedAt: FieldValue.serverTimestamp() });
        updatedItems++;
      } else {
        skippedItems++;
      }
      continue;
    }

    await docRef.set({
      courtName: item.courtName,
      caseNumber: item.caseNumber,
      duplicateCaseNumber: item.duplicateCaseNumber,
      itemNumber: item.itemNumber,
      useTypeCategory: item.useTypeCategory,
      useType: item.useType,
      address: item.address,
      appraisalPrice: item.appraisalPrice,
      minPrice: item.minPrice,
      saleDate: item.saleDate,
      status: item.status,
      rawStatus: item.rawStatus,
      detailUrl: item.detailUrl || null,
      detailOnclick: item.detailOnclick || null,
      createdAt: FieldValue.serverTimestamp()
    });
    newItems++;
    if (item.status === 1) crawledFailItems++;
    else crawledNewItems++;
  }

  return { newItems, updatedItems, skippedItems, crawledNewItems, crawledFailItems };
}

async function runScheduledSaleCrawler(crawlMode = 'daily', options = {}) {
  let fromStr, toStr, years;
  // 사건번호 연도 필터: 매각예정물건은 연도 필수 입력. 2024타경 사건이 2026년 매각되는 경우가 많으므로 복수 연도 루프
  const CASE_YEARS = ['2024', '2025', '2026'];
  if (options.fromDate) {
    fromStr = options.fromDate;
    toStr = options.toDate || options.fromDate;
    years = options.caseYears || CASE_YEARS;
  } else if (crawlMode === 'daily') {
    fromStr = formatDate(getKSTDate(60));
    toStr = formatDate(getKSTDate(60));
    years = CASE_YEARS;
  } else if (crawlMode === 'saturday') {
    fromStr = formatDate(getKSTDate(15));
    toStr = formatDate(getKSTDate(75));
    years = CASE_YEARS;
  } else {
    fromStr = formatDate(getKSTDate(15));
    toStr = formatDate(getKSTDate(75));
    years = CASE_YEARS;
  }

  const isManual = !!options.isManual;
  const activeUseTypes = (options.useTypes && options.useTypes.length > 0) ? options.useTypes : USE_TYPES;
  const activeFlbdMin = options.flbdMin || '전체';
  const activeFlbdMax = options.flbdMax || '1회';

  logger.info(`[매각예정물건] mode=${crawlMode} ${fromStr}~${toStr} 연도: ${years.join(',')}`);

  // 수동 모드: crawl_status 실시간 업데이트
  const statusRef = isManual ? db.collection('crawl_status').doc('current') : null;
  const crawlLogs = [];
  const pushStatus = async (patch) => {
    if (!statusRef) return;
    try { await statusRef.set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true }); } catch (e) {}
  };
  const pushLog = async (msg) => {
    const ts = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().substring(11, 19);
    crawlLogs.unshift(`${ts} ${msg}`);
    if (crawlLogs.length > 40) crawlLogs.length = 40;
    if (statusRef) await pushStatus({ logs: crawlLogs });
  };

  if (isManual) {
    // 미선택 용도는 null로 명시 — 이전 실행 통계가 남아 보이는 현상 방지
    const initialStats = ['토지', '건물'].reduce((acc, t) => {
      acc[t] = activeUseTypes.includes(t) ? emptyUseTypeStats() : null;
      return acc;
    }, {});
    await pushStatus({
      isRunning: true,
      mode: 'bulk',
      searchDate: fromStr,
      searchToDate: toStr,
      stats: initialStats,
      totalNewItems: 0,
      totalUpdatedItems: 0,
      currentUseType: null,
      stopRequested: false,
      stopped: false,
    });
  }

  const browser = await chromium.launch({
    args: sparticuzChromium.args,
    executablePath: await sparticuzChromium.executablePath(),
    headless: true
  });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(120000);

  if (isManual) await pushLog(`브라우저 시작 — 연도: ${years.join(', ')} | 날짜: ${fromStr}~${toStr} | 용도: ${activeUseTypes.join('+')} | 유찰: ${activeFlbdMin}~${activeFlbdMax}`);

  let totalNew = 0, totalUpdated = 0, totalSkipped = 0, hasError = false;
  const stats = activeUseTypes.reduce((acc, t) => { acc[t] = emptyUseTypeStats(); return acc; }, {});

  try {
    for (const useType of activeUseTypes) {
      const subtypes = useType === '건물'
        ? (options.buildingSubtypes || BUILDING_SUBTYPES)
        : (options.landSubtypes || LAND_SUBTYPES);

      for (const year of years) {
        for (const subtype of subtypes) {
          const label = `[${year}/${useType}/${subtype}]`;
          try {
            if (isManual) await pushLog(`[${year}/${useType}/${subtype}] 검색조건 — 연도: ${year} | 날짜: ${fromStr}~${toStr} | 용도: ${useType} | 중분류: ${subtype} | 유찰: ${activeFlbdMin}~${activeFlbdMax}`);
            await page.goto(SCHEDULED_SALE_URL, { waitUntil: 'load', timeout: 120000 });
            await page.waitForTimeout(15000);
            await page.waitForSelector(`#${SCHEDULED_FORM.usageSelect}`, { timeout: 120000 });

            logger.info(`${label} 폼 설정 시작: ${fromStr}~${toStr}`);

            // 법원/소재지: 법원/담당계 선택 + 전체/전체 (기본값이지만 명시 설정)
            await page.evaluate(() => {
              const els = document.querySelectorAll('[id*="wfm_mainFrame"]');
              for (const el of els) {
                if (!el.children.length && el.innerText?.trim() === '법원/담당계') {
                  el.click();
                  break;
                }
              }
              // 법원·담당계 select를 전체로
              document.querySelectorAll('[id*="wfm_mainFrame"] select').forEach(sel => {
                const firstOpt = sel.options[0];
                if (firstOpt && (firstOpt.text.trim() === '전체' || firstOpt.value === '')) {
                  sel.value = firstOpt.value;
                  sel.dispatchEvent(new Event('change', { bubbles: true }));
                }
              });
            });
            await page.waitForTimeout(300);

            // 사건번호 연도 + 용도 설정 (연도는 필수 입력값)
            await page.evaluate(({ f, year, useType }) => {
              const setSelect = (id, text) => {
                const el = document.getElementById(id);
                if (!el) return;
                const opt = [...el.options].find(o => o.text.trim() === text);
                if (opt) { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); }
              };
              setSelect(f.yearSelect, year);
              setSelect(f.usageSelect, useType);
            }, { f: SCHEDULED_FORM, year, useType });

            await page.waitForTimeout(500);

            // 중분류 설정 (건물: 동적 로드 대기, 토지: 즉시 또는 빠르게 로드)
            if (subtype) {
              const subtypeLoaded = await page.waitForFunction(
                (id) => {
                  const el = document.getElementById(id);
                  return el && el.options.length > 1 && el.options[1]?.text?.trim() !== '';
                },
                SCHEDULED_FORM.subtypeSelect,
                { timeout: 15000 }
              ).then(() => true).catch(() => false);

              if (!subtypeLoaded) {
                logger.warn(`${label} 중분류 select 로드 실패`);
                if (isManual) await pushLog(`${label} 중분류 옵션 로드 실패 — 계속 진행`);
              }

              const subtypeSet = await page.evaluate(({ subtypeId, subtype }) => {
                const el = document.getElementById(subtypeId);
                if (!el) return { ok: false, options: [] };
                const opt = [...el.options].find(o => o.text.trim() === subtype);
                if (opt) { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); return { ok: true, options: [...el.options].map(o => o.text.trim()) }; }
                return { ok: false, options: [...el.options].map(o => o.text.trim()) };
              }, { subtypeId: SCHEDULED_FORM.subtypeSelect, subtype });

              if (!subtypeSet.ok) {
                logger.warn(`${label} 중분류 '${subtype}' 선택 실패. 옵션목록: ${subtypeSet.options}`);
                if (isManual) await pushLog(`${label} 중분류 '${subtype}' 선택 실패 (옵션: ${subtypeSet.options.join(', ')})`);
              }
              await page.waitForTimeout(300);
            }

            // 날짜 입력: 클릭→달력 닫기→fill() 방식 (keyboard.type은 달력이 '.' 키 가로챔)
            await page.click(`#${SCHEDULED_FORM.fromDateInput}`);
            await page.waitForTimeout(300);
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
            await page.fill(`#${SCHEDULED_FORM.fromDateInput}`, fromStr);
            await page.waitForTimeout(200);
            await page.keyboard.press('Tab');
            await page.waitForTimeout(200);

            await page.click(`#${SCHEDULED_FORM.toDateInput}`);
            await page.waitForTimeout(300);
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
            await page.fill(`#${SCHEDULED_FORM.toDateInput}`, toStr);
            await page.waitForTimeout(200);
            await page.keyboard.press('Tab');
            await page.waitForTimeout(200);

            // 유찰횟수 설정
            await page.evaluate(({ f, flbdMin, flbdMax }) => {
              const setSelect = (id, text) => {
                const el = document.getElementById(id);
                if (!el) return;
                const opt = [...el.options].find(o => o.text.trim() === text);
                if (opt) { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); }
              };
              setSelect(f.flbdMinSelect, flbdMin);
              setSelect(f.flbdMaxSelect, flbdMax);
            }, { f: SCHEDULED_FORM, flbdMin: activeFlbdMin, flbdMax: activeFlbdMax });

            // 폼 설정값 확인 (검색 전)
            const formState = await page.evaluate(({ f }) => {
              // 라디오 입력 직접 읽기
              const checkedRadio = [...document.querySelectorAll('input[type="radio"]')]
                .find(r => r.id?.includes('rad_dspslSchdGdsBidLst') && r.checked);
              const bidType = checkedRadio
                ? document.querySelector(`label[for="${checkedRadio.id}"]`)?.innerText?.trim() ?? checkedRadio.value
                : null;
              return {
                year: document.getElementById(f.yearSelect)?.options[document.getElementById(f.yearSelect)?.selectedIndex]?.text,
                usage: document.getElementById(f.usageSelect)?.options[document.getElementById(f.usageSelect)?.selectedIndex]?.text,
                subtype: document.getElementById(f.subtypeSelect)?.options[document.getElementById(f.subtypeSelect)?.selectedIndex]?.text,
                fromDate: document.getElementById(f.fromDateInput)?.value,
                toDate: document.getElementById(f.toDateInput)?.value,
                flbdMin: document.getElementById(f.flbdMinSelect)?.options[document.getElementById(f.flbdMinSelect)?.selectedIndex]?.text,
                flbdMax: document.getElementById(f.flbdMaxSelect)?.options[document.getElementById(f.flbdMaxSelect)?.selectedIndex]?.text,
                bidType,
              };
            }, { f: SCHEDULED_FORM });
            logger.info(`${label} 폼 상태:`, JSON.stringify(formState));
            if (isManual) await pushLog(`${label} 폼확인 날짜=${formState.fromDate}~${formState.toDate} 중분류=${formState.subtype} 유찰=${formState.flbdMin}~${formState.flbdMax} 입찰=${formState.bidType ?? '?'}`);

            // 입찰구분: 전체(index=2) 라디오 레이블 클릭 — 알려진 ID 직접 사용
            const BID_TYPE_LABEL = 'label[for="mf_wfm_mainFrame_rad_dspslSchdGdsBidLst_input_2"]';
            const BID_TYPE_INPUT = '#mf_wfm_mainFrame_rad_dspslSchdGdsBidLst_input_2';
            try {
              await page.click(BID_TYPE_LABEL);
              logger.info(`${label} 입찰구분 전체 선택 완료`);
              if (isManual) await pushLog(`${label} 입찰구분 전체 선택`);
            } catch (e) {
              await page.click(BID_TYPE_INPUT, { force: true }).catch(() => {});
              logger.warn(`${label} 입찰구분 레이블 클릭 실패, input 강제클릭:`, e.message);
              if (isManual) await pushLog(`${label} 입찰구분 전체 강제클릭`);
            }
            await page.waitForTimeout(500);

            // 검색 버튼 클릭 — 클릭 후 PGJ157M02 결과 페이지로 이동 대기
            const urlBefore = page.url();
            await page.click(`#${SCHEDULED_FORM.searchBtn}`);

            // URL이 PGJ157M02로 변경될 때까지 대기 (최대 15초)
            await page.waitForFunction(
              (before) => window.location.href !== before,
              urlBefore,
              { timeout: 15000 }
            ).catch(() => {});

            // 결과 페이지 URL 로그
            if (isManual) await pushLog(`${label} URL: ${page.url().split('w2xPath=')[1] || page.url()}`);

            // 결과 로딩 대기 (그리드 또는 알림창 출현)
            await page.waitForTimeout(3000);

            // alert 최대 2회 처리 (날짜 범위 안내, 물건 중복 등)
            for (let round = 0; round < 2; round++) {
              const alertMsg = await page.evaluate(() => {
                const msgEl = document.querySelector('[id*="_wframe_tbx_message"]');
                const msg = msgEl?.value || msgEl?.innerText || null;
                const yesBtn = document.querySelector('[id*="_wframe_btn_yes"]');
                if (yesBtn) { yesBtn.click(); return msg || 'yes_clicked'; }
                return null;
              });
              if (!alertMsg) break;
              logger.info(`${label} alert${round + 1}:`, alertMsg);
              if (isManual) await pushLog(`${label} 알림창: "${alertMsg}"`);
              await page.waitForTimeout(2000);
            }

            // 결과 그리드 tbody 나타날 때까지 추가 대기
            await page.waitForFunction(
              () => {
                const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
                return tbody !== null;
              },
              { timeout: 10000 }
            ).catch(() => {});

            // 검색 후 그리드 확인 (정확한 ID 우선, 없으면 폴백)
            const gridDebug = await page.evaluate(() => {
              const allTbodyIds = [...document.querySelectorAll('tbody')].map(t => t.id).filter(Boolean);
              let tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
              if (!tbody) {
                tbody = [...document.querySelectorAll('[id*="wfm_mainFrame"][id$="body_tbody"]')]
                  .find(t => t.querySelectorAll('tr').length > 0) || null;
              }
              return {
                resultTbodyRows: tbody?.querySelectorAll('tr').length || 0,
                tbodyFound: tbody?.id || null,
                allTbodyIds,
              };
            });
            logger.info(`${label} 그리드:`, JSON.stringify(gridDebug));
            if (isManual) await pushLog(`${label} 검색 완료 — 그리드 행: ${gridDebug.resultTbodyRows}건 | tbody IDs: [${gridDebug.allTbodyIds.join(', ')}]`);

            // 결과 스크린샷 — 페이지 상단(검색조건 포함)부터 캡처
            if (isManual) {
              try {
                await page.evaluate(() => {
                  // 검색조건 영역 찾아 상단으로 스크롤 (없으면 페이지 최상단)
                  const condEl = document.querySelector('[id*="wfm_mainFrame"][id*="cond"], [id*="wfm_mainFrame"][id*="srch_result"]')
                    || document.querySelector('[id*="wfm_mainFrame"]');
                  if (condEl) {
                    condEl.scrollIntoView({ block: 'start' });
                  } else {
                    window.scrollTo(0, 0);
                  }
                });
                await page.waitForTimeout(500);
                const screenshotBuf = await page.screenshot({ type: 'jpeg', quality: 60 });
                await pushStatus({ debugScreenshot: `data:image/jpeg;base64,${screenshotBuf.toString('base64')}` });
              } catch (e) {
                logger.warn('스크린샷 실패:', e.message);
              }
            }

            // 그리드 페이지당 40건으로 변경 시도
            const pageSizeResult = await page.evaluate(() => {
              // 방법1: Nexacro 전역에서 그리드 컴포넌트 직접 탐색
              try {
                if (typeof nexacro !== 'undefined') {
                  const search = (obj, depth = 0) => {
                    if (!obj || depth > 6 || typeof obj !== 'object') return null;
                    if ((obj._id || obj.id || '').includes('grd_gdsDtlSrchResult')) return obj;
                    for (const key of Object.keys(obj)) {
                      if (['_parent', '_owner', 'parent'].includes(key)) continue;
                      try {
                        const found = search(obj[key], depth + 1);
                        if (found) return found;
                      } catch {}
                    }
                    return null;
                  };
                  const roots = [
                    nexacro.getActiveApplication?.(),
                    nexacro.Application,
                    nexacro._app,
                    ...(nexacro._objectMap ? Object.values(nexacro._objectMap) : []),
                  ].filter(Boolean);
                  for (const root of roots) {
                    const grid = search(root);
                    if (grid) {
                      const prev = grid.pagerowcount ?? grid._pagerowcount;
                      if (grid.set_pagerowcount) {
                        grid.set_pagerowcount(40);
                      } else {
                        grid.pagerowcount = 40;
                        grid._pagerowcount = 40;
                      }
                      grid._initLayout?.();
                      grid._redraw?.();
                      grid.repaint?.();
                      return { ok: true, prev, method: 'nexacro-deep' };
                    }
                  }
                }
              } catch(e) {}

              // 방법2: DOM 요소에서 __comp 또는 _comp 참조로 Nexacro 컴포넌트 접근
              try {
                const gridEl = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult')
                  || document.querySelector('[id*="grd_gdsDtlSrchResult"]:not([id*="body"]):not([id*="head"])');
                if (gridEl) {
                  const comp = gridEl.__comp || gridEl._comp || gridEl._w2frmobj || gridEl.nexacrocomp;
                  if (comp) {
                    const prev = comp.pagerowcount;
                    if (comp.set_pagerowcount) comp.set_pagerowcount(40);
                    else comp.pagerowcount = 40;
                    comp._redraw?.();
                    return { ok: true, prev, method: 'dom-comp' };
                  }
                }
              } catch(e) {}

              // 방법3: select 드롭다운 (40 옵션 있는 경우)
              for (const sel of document.querySelectorAll('select')) {
                const opt = [...sel.options].find(o => o.text?.trim() === '40' || o.value === '40');
                if (opt) {
                  sel.value = opt.value;
                  sel.dispatchEvent(new Event('change', { bubbles: true }));
                  return { ok: true, method: 'select' };
                }
              }
              return { ok: false };
            });
            logger.info(`${label} 그리드 페이지사이즈 변경:`, JSON.stringify(pageSizeResult));
            if (pageSizeResult.ok) await page.waitForTimeout(1500);

            // 총 물건수 파싱
            const scheduledTotalCount = await page.evaluate(() => {
              const allEls = [...document.querySelectorAll('[id*="wfm_mainFrame"]')];
              for (const el of allEls) {
                const text = el.innerText?.trim() || '';
                const m = text.match(/총\s*물건수\s*([\d,]+)\s*건/);
                if (m) return parseInt(m[1].replace(/,/g, ''));
              }
              return null;
            });
            logger.info(`${label} 그리드 페이지사이즈 변경:`, JSON.stringify(pageSizeResult));

            // 마지막 페이지로 이동하여 실제 총 페이지 수 확인 (역방향 크롤링)
            const lastPageNum = await navigateToScheduledLastPage(page);
            const scheduledTotalPages = lastPageNum;

            if (stats[useType]) {
              stats[useType].totalCount = (stats[useType].totalCount || 0) + (scheduledTotalCount || 0);
              stats[useType].totalPages = (stats[useType].totalPages || 0) + (scheduledTotalPages || 0);
            }
            logger.info(`${label} 총 ${scheduledTotalCount}건 / ${scheduledTotalPages}페이지 (역방향)`);
            if (isManual) {
              await pushLog(`${label} 총 ${scheduledTotalCount ?? '?'}건 / ${scheduledTotalPages ?? '?'}페이지`);
              await pushStatus({ stats, currentUseType: useType });
            }

            // 마지막 페이지 로딩 대기
            await page.waitForTimeout(1000);

            let pageNum = scheduledTotalPages || 1;
            let tbodyId = null;
            const seenDocIds = new Set();

            // 역방향: 마지막 페이지(N) → 1페이지
            while (pageNum >= 1) {
              const aggregateTotalPages = stats[useType]?.totalPages ?? scheduledTotalPages;
              const aggregateTotalCount = stats[useType]?.totalCount ?? scheduledTotalCount;
              if (stats[useType]) {
                stats[useType].currentPage = pageNum;
              }
              if (isManual) await pushStatus({ stats, currentUseType: useType, currentPage: pageNum, currentTotalPages: aggregateTotalPages, currentTotalCount: aggregateTotalCount });

              const { items, tbodyId: foundId } = await extractScheduledPageItems(page, useType);
              if (foundId) tbodyId = foundId;

              if (!items || items.length === 0) {
                if (isManual) await pushLog(`${label} ${pageNum}p 결과 0건 — 종료`);
                break;
              }

              const result = await saveScheduledItems(items);
              totalNew += result.newItems;
              totalUpdated += result.updatedItems;
              totalSkipped += result.skippedItems;
              if (stats[useType]) {
                stats[useType].newItems += result.newItems;
                stats[useType].updatedItems += result.updatedItems;
                stats[useType].crawledItems += items.length;
                stats[useType].crawledNewItems += result.crawledNewItems;
                stats[useType].crawledFailItems += result.crawledFailItems;
                stats[useType].currentPage = pageNum;
                stats[useType].processedPages = (stats[useType].processedPages || 0) + 1;
                stats[useType].pages = stats[useType].processedPages;
              }
              if (isManual) await pushStatus({ stats, currentPage: pageNum, currentTotalPages: stats[useType]?.totalPages ?? scheduledTotalPages, currentTotalCount: stats[useType]?.totalCount ?? scheduledTotalCount, totalNewItems: totalNew, totalUpdatedItems: totalUpdated });
              logger.info(`${label} ${pageNum}p: 신규 ${result.newItems} 업데이트 ${result.updatedItems} 스킵 ${result.skippedItems}`);
              if (isManual) await pushLog(`${label} ${pageNum}p / ${scheduledTotalPages ?? '?'}p 완료 (신규 ${result.newItems}건)`);

              if (pageNum <= 1) break;

              const firstDocId = items[0]?.docId;
              if (!firstDocId) {
                logger.info(`${label} ${pageNum}p firstDocId 없음 — 종료`);
                if (isManual) await pushLog(`${label} ${pageNum}p firstDocId 없음 — 종료`);
                break;
              }
              if (seenDocIds.has(firstDocId)) {
                logger.warn(`${label} ${pageNum}p 중복 페이지 (${firstDocId}) — 계속 진행`);
                if (isManual) await pushLog(`${label} ${pageNum}p 중복 페이지 감지 — 계속 진행`);
              }
              seenDocIds.add(firstDocId);

              const { moved, reason } = await goToPreviousScheduledPage(page, tbodyId, firstDocId, pageNum - 1);
              if (!moved) {
                logger.info(`${label} ${pageNum}p 이전 이동 불가 (${reason})`);
                if (isManual) await pushLog(`${label} ${pageNum}p → ${pageNum - 1}p 이동 불가 (${reason}) — 종료`);
                break;
              }
              pageNum--;
              await page.waitForTimeout(500);
            }
          } catch (err) {
            logger.error(`${label} 오류: ${err.message}`);
            if (isManual) await pushLog(`${label} 오류: ${err.message}`);
            hasError = true;
          }
        }
      }
    }

    const searchDate = formatDate(getKSTDate(0));
    await db.collection('auction_auto').add({
      crawlMode: isManual ? 'bulk' : crawlMode,
      mode: isManual ? 'bulk' : 'auto',
      searchDate: isManual ? fromStr : searchDate,
      fromDate: fromStr,
      toDate: toStr,
      years,
      success: !hasError,
      totalNewItems: totalNew,
      totalUpdatedItems: totalUpdated,
      totalSkippedItems: totalSkipped,
      finishedAt: FieldValue.serverTimestamp(),
      ...(isManual ? { logs: [...crawlLogs] } : {})
    });

    if (isManual) {
      await pushStatus({ isRunning: false, finishedAt: FieldValue.serverTimestamp(), totalNewItems: totalNew, totalUpdatedItems: totalUpdated });
      await pushLog(`완료 — 신규 ${totalNew}건 / 업데이트 ${totalUpdated}건`);
    }

    logger.info(`[매각예정물건] 완료 신규 ${totalNew} 업데이트 ${totalUpdated} 스킵 ${totalSkipped}`);
    return { success: !hasError, totalNew, totalUpdated, totalSkipped };
  } finally {
    try { await page.close(); } catch (e) { logger.warn('page.close 실패:', e.message); }
    try { await browser.close(); } catch (e) { logger.warn('browser.close 실패:', e.message); }
  }
}

// ==================== 스케줄 헬퍼 ====================

// triggerCrawlHttp — 구 크롤러(PGJ151F00)용, 주석 처리
// async function triggerCrawlHttp(label) { ... }

// ==================== 매각예정물건 스케줄 ====================

async function triggerScheduledCrawlHttp(crawlMode, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(`https://triggerscheduledcrawler-smgpxezlca-du.a.run.app?crawlMode=${crawlMode}`, {
      signal: controller.signal
    });
  } catch (e) {
    if (e.name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timer);
  }
  logger.info(`${label} HTTP 트리거 요청 전송 완료`);
}

async function retryScheduledIfNeeded(crawlMode, label) {
  const today = formatDate(getKSTDate(0));
  try {
    const snap = await db.collection('auction_auto')
      .where('searchDate', '==', today)
      .where('crawlMode', '==', crawlMode)
      .where('success', '==', true)
      .limit(1)
      .get();
    if (!snap.empty) {
      logger.info(`${label} 오늘(${today}) 이미 성공 — 건너뜀`);
      return;
    }
    await triggerScheduledCrawlHttp(crawlMode, label);
  } catch (err) {
    logger.error(`${label} 스케줄 에러`, err);
  }
}

/** 평일 새벽 1시 — 오늘+60 하루치 (2026+2025) */
exports.weekdayAuctionCrawler = onSchedule({
  schedule: '0 1 * * 1-5',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => {
  try { await triggerScheduledCrawlHttp('daily', '[평일 1시]'); }
  catch (err) { logger.error('[평일 1시 에러]', err); }
});

/** 평일 새벽 2시 재시도 */
exports.weekdayAuctionCrawlerRetry = onSchedule({
  schedule: '0 2 * * 1-5',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => { await retryScheduledIfNeeded('daily', '[평일 2시 재시도]'); });

/** 평일 새벽 3시 재시도 */
exports.weekdayAuctionCrawlerRetry2 = onSchedule({
  schedule: '0 3 * * 1-5',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => { await retryScheduledIfNeeded('daily', '[평일 3시 재시도]'); });

/** 토요일 새벽 1시 — 오늘+14~60 전체 (2026년) */
exports.saturdayAuctionCrawler = onSchedule({
  schedule: '0 1 * * 6',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => {
  try { await triggerScheduledCrawlHttp('saturday', '[토요일 1시]'); }
  catch (err) { logger.error('[토요일 1시 에러]', err); }
});

/** 토요일 새벽 2시 재시도 */
exports.saturdayAuctionCrawlerRetry = onSchedule({
  schedule: '0 2 * * 6',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => { await retryScheduledIfNeeded('saturday', '[토요일 2시 재시도]'); });

/** 일요일 새벽 1시 — 오늘+14~60 전체 (2025년) */
exports.sundayAuctionCrawler = onSchedule({
  schedule: '0 1 * * 0',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => {
  try { await triggerScheduledCrawlHttp('sunday', '[일요일 1시]'); }
  catch (err) { logger.error('[일요일 1시 에러]', err); }
});

/** 일요일 새벽 2시 재시도 */
exports.sundayAuctionCrawlerRetry = onSchedule({
  schedule: '0 2 * * 0',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async () => { await retryScheduledIfNeeded('sunday', '[일요일 2시 재시도]'); });

// ==================== 기존 크롤러 (주석 처리) ====================
/*
exports.dailyAuctionCrawler = onSchedule({ schedule: '0 1 * * *', ... });
exports.dailyAuctionCrawlerRetry = onSchedule({ schedule: '0 2 * * *', ... });
exports.dailyAuctionCrawlerRetry2 = onSchedule({ schedule: '0 3 * * *', ... });
*/

// retryIfNeeded — 구 크롤러(PGJ151F00)용, 주석 처리
// async function retryIfNeeded(label) { ... }

/**
 * 수동 HTTP 트리거
 */
exports.triggerManualCrawler = onRequest({
  region: 'asia-northeast3',
  memory: '2GiB',
  timeoutSeconds: 3600
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }

  const options = {};
  if (req.query.fromDate) options.fromDate = req.query.fromDate;
  if (req.query.toDate) options.toDate = req.query.toDate;
  if (req.query.useTypes) {
    const types = req.query.useTypes.split(',').filter(t => ['토지', '건물'].includes(t));
    if (types.length > 0) options.useTypes = types;
  }
  if (req.query.flbdMin) options.flbdMin = req.query.flbdMin;
  if (req.query.flbdMax) options.flbdMax = req.query.flbdMax;
  if (req.query.buildingSubtypes) {
    const subs = req.query.buildingSubtypes.split(',').filter(s => BUILDING_SUBTYPES.includes(s));
    if (subs.length > 0) options.buildingSubtypes = subs;
  }
  if (req.query.landSubtypes) {
    const subs = req.query.landSubtypes.split(',').filter(s => LAND_SUBTYPES.includes(s));
    if (subs.length > 0) options.landSubtypes = subs;
  }
  if (req.query.caseYears) {
    const yrs = req.query.caseYears.split(',').map(y => y.trim()).filter(y => /^\d{4}$/.test(y));
    if (yrs.length > 0) options.caseYears = yrs;
  }

  // crawlerType=auction 이면 PGJ151F00(경매물건상세), 기본값은 PGJ157M00(매각예정물건)
  const crawlerType = req.query.crawlerType === 'auction' ? 'auction' : 'scheduled';
  logger.info(`수집 명령 요청 수신 (crawlerType: ${crawlerType})`, options);

  try {
    let totalNewItems, totalUpdatedItems;
    if (crawlerType === 'auction') {
      const mode = 'bulk';
      const result = await runAuctionCrawler(mode, options);
      if (result.stopped) {
        res.status(200).send({
          success: false,
          stopped: true,
          totalNewItems: result.totalNewItems,
          totalUpdatedItems: result.totalUpdatedItems,
          message: `사용자 요청으로 중지되었습니다. 신규 ${result.totalNewItems}건, 업데이트 ${result.totalUpdatedItems}건 처리.`
        });
        return;
      }
      totalNewItems = result.totalNewItems;
      totalUpdatedItems = result.totalUpdatedItems;
    } else {
      options.isManual = true;
      const result = await runScheduledSaleCrawler('daily', options);
      totalNewItems = result.totalNew;
      totalUpdatedItems = result.totalUpdated;
    }
    res.status(200).send({
      success: true,
      totalNewItems,
      totalUpdatedItems,
      message: `대법원에서 신규 ${totalNewItems}건 저장, ${totalUpdatedItems}건 업데이트 완료.`
    });
  } catch (error) {
    res.status(500).send({
      success: false,
      error: error.message
    });
  }
});

/**
 * PGJ157M00 페이지 DOM 요소 디버그용 (1회성 확인용)
 */
exports.debugScheduledPage = onRequest({
  region: 'asia-northeast3',
  memory: '2GiB',
  timeoutSeconds: 300
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  const browser = await chromium.launch({
    args: sparticuzChromium.args,
    executablePath: await sparticuzChromium.executablePath(),
    headless: true
  });
  const page = await browser.newPage();
  try {
    await page.goto(SCHEDULED_SALE_URL, { waitUntil: 'load', timeout: 120000 });
    await page.waitForTimeout(15000);
    await page.waitForSelector(`#${SCHEDULED_FORM.usageSelect}`, { timeout: 30000 });

    // 연도 + 용도 설정
    await page.evaluate(({ f }) => {
      const setSelect = (id, text) => {
        const el = document.getElementById(id);
        if (!el) return;
        const opt = [...el.options].find(o => o.text.trim() === text);
        if (opt) { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); }
      };
      setSelect(f.yearSelect, '2026');
      setSelect(f.usageSelect, '토지');
      setSelect(f.flbdMinSelect, '전체');
      setSelect(f.flbdMaxSelect, '1회');
    }, { f: SCHEDULED_FORM });

    await page.waitForTimeout(500);

    // 날짜 입력
    await page.click(`#${SCHEDULED_FORM.fromDateInput}`);
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.keyboard.press('Control+a');
    await page.keyboard.type('2026.07.28', { delay: 50 }); // 15일 후 날짜 (14일 이후 = +15일 필요)
    await page.waitForTimeout(300);

    await page.click(`#${SCHEDULED_FORM.toDateInput}`);
    await page.waitForTimeout(500);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.evaluate((id) => { const el = document.getElementById(id); if (el) el.focus(); }, SCHEDULED_FORM.toDateInput);
    await page.waitForTimeout(100);
    await page.keyboard.press('Control+a');
    await page.keyboard.type('2026.12.31', { delay: 50 });
    await page.waitForTimeout(300);

    // 폼 상태 확인
    const formBefore = await page.evaluate(({ f }) => ({
      year: document.getElementById(f.yearSelect)?.options[document.getElementById(f.yearSelect)?.selectedIndex]?.text,
      usage: document.getElementById(f.usageSelect)?.options[document.getElementById(f.usageSelect)?.selectedIndex]?.text,
      fromDate: document.getElementById(f.fromDateInput)?.value,
      toDate: document.getElementById(f.toDateInput)?.value,
    }), { f: SCHEDULED_FORM });
    logger.info('[디버그] 검색 전 폼 상태:', JSON.stringify(formBefore));

    // alert가 있으면 텍스트 확인 후 닫기
    await page.waitForTimeout(2000);
    const alertInfo = await page.evaluate(() => {
      const wframes = [...document.querySelectorAll('[id*="alert"][id*="_wframe"]')];
      const texts = wframes.map(f => f.innerText?.trim()?.slice(0, 200)).filter(Boolean);
      const btns = [...document.querySelectorAll('[id*="_wframe_btn"]')].map(b => ({
        id: b.id, value: b.value
      }));
      return { texts, btns };
    });
    logger.info('[디버그] 검색 전 alert 상태:', JSON.stringify(alertInfo));

    // 검색 버튼 클릭 (Playwright page.click 사용)
    await page.click(`#${SCHEDULED_FORM.searchBtn}`);
    await page.waitForTimeout(3000);

    // alert 처리 함수: 텍스트 읽고 "예" 클릭
    const handleAlert = async () => {
      return page.evaluate(() => {
        const msgEl = document.querySelector('[id*="_wframe_tbx_message"]');
        const msg = msgEl?.value || msgEl?.innerText || null;
        const yesBtn = document.querySelector('[id*="_wframe_btn_yes"]');
        if (yesBtn) { yesBtn.click(); return { clicked: true, msg }; }
        const confirmBtn = document.querySelector('[id*="_wframe_btn_confirm"]');
        if (confirmBtn) { confirmBtn.click(); return { clicked: true, msg }; }
        return { clicked: false, msg };
      });
    };

    // 첫 번째 alert 처리
    const alert1 = await handleAlert();
    logger.info('[디버그] alert1:', JSON.stringify(alert1));
    await page.waitForTimeout(3000);

    // 두 번째 alert 처리 (물건 중복)
    const alert2 = await handleAlert();
    logger.info('[디버그] alert2:', JSON.stringify(alert2));
    await page.waitForTimeout(10000); // 결과 로딩 충분히 대기

    // 검색 결과 DOM 확인
    const domAfterYes = await page.evaluate(() => {
      const allTbodies = [...document.querySelectorAll('tbody')].map(t => ({
        id: t.id, rows: t.querySelectorAll('tr').length
      }));
      const mfGrids = [...document.querySelectorAll('[id*="grd_"]')].map(el => ({
        id: el.id, tag: el.tagName
      }));
      const allTables = [...document.querySelectorAll('table')].map(t => {
        const cap = t.querySelector('caption')?.textContent?.slice(0, 80) || '';
        const tbods = [...t.querySelectorAll('tbody')].map(tb => ({ id: tb.id, rows: tb.querySelectorAll('tr').length }));
        return { cap, tbods };
      });
      const pagerEl = document.querySelector('[id*="pgl_"]');
      const pagerText = pagerEl?.innerText?.trim()?.slice(0, 100) || null;
      // 첫 번째 결과 행 샘플
      const firstResultRow = [...document.querySelectorAll('tbody tr')].find(tr =>
        (tr.querySelector('td:nth-child(2)')?.innerText || '').includes('타경')
      );
      const firstRowText = firstResultRow ? [...firstResultRow.querySelectorAll('td')].map(td => td.innerText?.trim()?.slice(0, 30)).join(' | ') : null;
      return { allTbodies, mfGrids, allTables, pagerText, firstRowText };
    });
    logger.info('[디버그] 결과 DOM:', JSON.stringify(domAfterYes));

    const info = { formBefore, alert1, alert2, domAfterYes };
    logger.info('[디버그] 최종 결과:', JSON.stringify(info));
    res.status(200).send(info);
  } catch (err) {
    res.status(500).send({ error: err.message });
  } finally {
    try { await page.close(); } catch (e) { logger.warn(e.message); }
    try { await browser.close(); } catch (e) { logger.warn(e.message); }
  }
});

/**
 * 매각예정물건 크롤러 HTTP 트리거 (스케줄러 → 실제 크롤링 실행)
 */
exports.triggerScheduledCrawler = onRequest({
  region: 'asia-northeast3',
  memory: '2GiB',
  timeoutSeconds: 3600
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }

  const crawlMode = ['daily', 'saturday', 'sunday'].includes(req.query.crawlMode)
    ? req.query.crawlMode
    : 'daily';

  logger.info(`[triggerScheduledCrawler] crawlMode=${crawlMode}`);
  try {
    const result = await runScheduledSaleCrawler(crawlMode);
    res.status(200).send({ success: result.success, ...result });
  } catch (error) {
    res.status(500).send({ success: false, error: error.message });
  }
});

/**
 * 대시보드에서 실행 중인 크롤러 중지 요청
 */
exports.stopCrawler = onRequest({
  region: 'asia-northeast3',
  memory: '256MiB',
  timeoutSeconds: 60
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }

  try {
    await db.collection('crawl_status').doc('current').set({
      stopRequested: true,
      stopRequestedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    res.status(200).send({ success: true, message: '크롤링 중지 요청을 보냈습니다.' });
  } catch (error) {
    logger.error('크롤링 중지 요청 실패:', error);
    res.status(500).send({ success: false, error: error.message });
  }
});
