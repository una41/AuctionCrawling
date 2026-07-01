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
const PAGE_SIZE = 40;
const CRAWLER_VERSION = '2026-06-18-direct-page-id-v12';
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

function normalizeTotalPages(calculatedPages, actualTotalPages) {
  // 페이지당 노출 건수가 가변이므로 calculatedPages는 신뢰 불가 → actualTotalPages만 사용
  return actualTotalPages || null
}


// 오늘 하루치만 수집 (KST 기준)
function getDateRange() {
  return { from: getKSTDate(0), to: getKSTDate(0) };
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
      if (text.length % 2 === 0) {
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
          if (text.length % 2 === 0) {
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
      if (text.length % 2 === 0) {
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
      if (t.length % 2 === 0) {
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
          if (t.length % 2 === 0) {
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

  try {
    await page.waitForFunction(
      (targetPage) => {
        const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
        const normText = (raw) => {
          const t = String(raw || '').trim().replace(/\s+/g, '');
          if (!/^\d+$/.test(t)) return t;
          if (t.length % 2 === 0) {
            const h = t.slice(0, t.length / 2);
            if (h === t.slice(t.length / 2)) return h;
          }
          return t;
        };
        return Array.from(pager?.querySelectorAll('button, a, input, li, span, div') || [])
          .some(el => normText(el.value || el.innerText || el.textContent || '') === String(targetPage));
      },
      { timeout: 30000 },
      targetPage
    );
  } catch {
    const pagerText = await page.evaluate(() =>
      document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage')?.innerText?.trim() || ''
    );
    lastNavigationError = `이전 페이지 이동 실패 — 목표 ${targetPage}p 버튼 미노출 (현재 페이저: ${pagerText || '없음'})`;
    logger.warn(lastNavigationError);
    return false;
  }

  const clickedTarget = await clickPageNumber(page, targetPage);
  if (!clickedTarget) {
    lastNavigationError = lastNavigationError || `이전 페이지 이동 실패 — 목표 ${targetPage}p 클릭 실패`;
    logger.warn(lastNavigationError);
  }
  return clickedTarget;
}

async function goToPreviousDistinctPage(page, currentPage, seenFirstDocIds, maxAttempts = 3) {
  let pageNumber = currentPage;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const moved = await goToPreviousPage(page, pageNumber);
    if (!moved) return false;

    const arrivedPage = pageNumber - 1;
    const firstDocId = await getFirstDocId(page);
    if (firstDocId && !seenFirstDocIds.has(firstDocId)) {
      seenFirstDocIds.add(firstDocId);
      return arrivedPage;
    }

    logger.warn(`중복 페이지 감지 — 이전 페이지 재시도 ${attempt}/${maxAttempts} (page=${arrivedPage}, firstDocId=${firstDocId || '없음'})`);
    pageNumber = arrivedPage;
    await page.waitForTimeout(1000);
  }

  return false;
}

async function getSelectedPageNumber(page) {
  return page.evaluate(() => {
    const normText = (raw) => {
      const text = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(text)) return text;
      if (text.length % 2 === 0) {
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
  // 실제 DOM: <button class="w2pageList_col_nextPage" title="마지막 페이지"></button>
  // 빈 버튼이라 크기=0 → evaluate 내 .click()은 Nexacro 이벤트 미전달 → Playwright page.click(force) 사용
  const isLast = edge === 'last';
  const pagerBase = '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage';

  const selectors = isLast
    ? [
        '#mf_wfm_mainFrame_pgl_gdsDtlSrchPage_nextPage_btn button.w2pageList_col_nextPage',
        `${pagerBase} button[title*="마지막 페이지"]`,
        `${pagerBase} button.w2pageList_col_nextPage`,
      ]
    : [
        `${pagerBase} button[title*="첫"]`,
        `${pagerBase} button.w2pageList_col_prevPage`,
        `${pagerBase} a[title*="첫"]`,
      ];

  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (!el) continue;

      // disabled 버튼은 현재 페이지가 이미 마지막(또는 첫) 페이지임을 의미 → 클릭 건너뜀
      const isDisabled = await el.evaluate(node =>
        node.disabled ||
        node.getAttribute('aria-disabled') === 'true' ||
        /\bdisabled\b/i.test(node.className || '')
      );
      if (isDisabled) continue;

      // force:true — 빈 버튼(크기 0)도 강제 클릭, Nexacro 마우스이벤트 전달
      await page.click(sel, { timeout: 3000, force: true });
      logger.info(`${isLast ? '마지막' : '첫'} 페이지 버튼 클릭 [${sel}]`);
      return true;
    } catch {
      // 이 셀렉터로 못 찾으면 다음 시도
    }
  }

  const pagerHtml = await page.evaluate(() =>
    document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage')?.innerHTML?.slice(0, 400) || ''
  );
  logger.warn(`${isLast ? '마지막' : '첫'} 페이지 버튼 탐색 실패`);
  logger.warn(`페이저 HTML: ${pagerHtml}`);
  return false;
}

async function detectActualTotalPages(page) {
  // CSS selected 클래스는 Nexacro 버그로 항상 1 반환 → getSelectedPageNumber 미사용
  const currentFirstDocId = await getFirstDocId(page);
  const pagerBefore = await page.evaluate(() =>
    document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage')?.innerText?.replace(/\s+/g, ' ').trim() || ''
  );
  logger.info(`>> 클릭 전 페이저: "${pagerBefore}" / docId: ${currentFirstDocId ?? 'null'}`);

  let navigatedToLast = await clickPagerEdge(page, 'last');

  if (!navigatedToLast) {
    // >> 버튼 미발견 — 페이저 최대 숫자 버튼 직접 클릭
    const maxVisiblePage = await readMaxPageFromPager(page);
    if (maxVisiblePage && maxVisiblePage > 1) {
      logger.info(`>> 버튼 없음 — 페이저 최대 번호 ${maxVisiblePage}p 직접 클릭`)
      const ok = await clickPageNumber(page, maxVisiblePage)
      if (!ok) return null
    } else {
      logger.info(`>> 버튼 없고 페이저 최대 1p — 단일 페이지로 판단`);
      return 1
    }
  }

  // >> 클릭 후 데이터 변경 대기
  // prevDocId가 null이면 즉시 통과 문제 → prevDocId가 있을 때만 docId 변경 대기
  if (currentFirstDocId) {
    try {
      await page.waitForFunction(
        (prevDocId) => {
          const tbody = document.getElementById('mf_wfm_mainFrame_grd_gdsDtlSrchResult_body_tbody');
          const rows = tbody?.querySelectorAll('tr') || [];
          const cellText = rows[0]?.querySelector('td:nth-child(2)')?.innerText?.trim() || '';
          const caseLine = cellText.split('\n').find(l => l.includes('타경'))?.trim() || '';
          const caseNumber = caseLine.match(/(\d{4}\s*타경\s*\d+?)(?=\d{4}\s*타경|\D|$)/)?.[1]?.replace(/\s+/g, '');
          const itemNumber = rows[0]?.querySelector('td:nth-child(3)')?.innerText?.trim() || '1';
          const docId = caseNumber ? `${caseNumber}_${itemNumber}` : null;
          return docId !== null && docId !== prevDocId;
        },
        { timeout: 30000 },
        currentFirstDocId
      );
    } catch {
      logger.warn('마지막 페이지 이동 확인 시간 초과 — 페이저 직접 읽기');
    }
  } else {
    // docId를 못 읽었을 때: 1.5초 고정 대기
    await new Promise(r => setTimeout(r, 1500));
  }

  // 페이저 표시가 업데이트될 시간 확보
  await new Promise(r => setTimeout(r, 500));

  const pagerAfter = await page.evaluate(() =>
    console.l0g(document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage'));
    document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage')?.innerText?.replace(/\s+/g, ' ').trim() || ''
  );
  const totalPages = await readMaxPageFromPager(page);
  logger.info(`>> 클릭 후 페이저: "${pagerAfter}" → 최대 번호 ${totalPages ?? '?'}p`);
  return totalPages || null;
}

// 페이저의 모든 a 요소에서 숫자 추출 후 최대값 반환 (CSS 클래스 무관)
async function readMaxPageFromPager(page) {
  return page.evaluate(() => {
    const pager = document.getElementById('mf_wfm_mainFrame_pgl_gdsDtlSrchPage');
    if (!pager) return null;
    const normText = (raw) => {
      const t = String(raw || '').trim().replace(/\s+/g, '');
      if (!/^\d+$/.test(t)) return t;
      if (t.length % 2 === 0) {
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
        rawStatus: statusText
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

    const docRef = db.collection('auctions').doc(item.docId);
    const doc = await docRef.get();

    if (doc.exists && doc.data().address === item.address) {
      const existing = doc.data();
      const patch = {};
      if (!existing.itemNumber && item.itemNumber) patch.itemNumber = item.itemNumber;
      if (existing.caseNumber !== item.caseNumber) patch.caseNumber = item.caseNumber;
      if (!existing.courtName && item.courtName) patch.courtName = item.courtName;
      if (item.saleDate && existing.saleDate !== item.saleDate) patch.saleDate = item.saleDate;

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
async function runAuctionCrawler(mode = 'daily') {
  const browser = await chromium.launch({
    args: sparticuzChromium.args,
    executablePath: await sparticuzChromium.executablePath(),
    headless: true
  });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(120000);
  page.setDefaultTimeout(60000);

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

  const { from, to } = getDateRange(mode);
  const fromStr = formatDate(from);
  const toStr = formatDate(to);
  const startedAt = new Date();
  const stats = {};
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

    // 체크포인트 확인 — 오늘 날짜이고 중단 상태면 이어서 크롤
    const checkpoint = await loadCheckpoint(fromStr);
    const resumeUseTypeIndex = checkpoint?.useTypeIndex ?? 0;
    const resumeFromPage = checkpoint ? Math.max(1, checkpoint.completedPage - 1) : null;
    const initialStats = USE_TYPES.reduce((acc, useType) => {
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

    for (let useTypeIdx = 0; useTypeIdx < USE_TYPES.length; useTypeIdx++) {
      await checkStopRequested();
      const useTypeLabel = USE_TYPES[useTypeIdx];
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
      await page.waitForSelector('#mf_wfm_mainFrame_sbx_rletLclLst', { timeout: 30000 });
      await page.waitForTimeout(1000);

      // 법원/용도/유찰횟수 설정 (change 이벤트 포함해야 Nexacro 내부 모델 갱신됨)
      await page.evaluate(({ useType }) => {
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
        setSelectByText('mf_wfm_mainFrame_sbx_rletFlbdCntMin', '전체', 0); // 유찰횟수 최소
        setSelectByText('mf_wfm_mainFrame_sbx_rletFlbdCntMax', '1회');  // 유찰횟수 최대
      }, { useType: useTypeLabel });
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

      // 페이지당 40개 설정 — 변경 전 행수 저장 후 실제로 바뀔 때까지 대기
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
      const calculatedPages = totalCount ? Math.ceil(totalCount / PAGE_SIZE) : null;
      const actualTotalPages = await detectActualTotalPages(page);
      const totalPages = normalizeTotalPages(calculatedPages, actualTotalPages);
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

      const seenFirstDocIds = new Set();
      const firstDocId = await getFirstDocId(page);
      if (firstDocId) seenFirstDocIds.add(firstDocId);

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

        const movedPage = await goToPreviousDistinctPage(page, currentPage, seenFirstDocIds);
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
      finishedAt: FieldValue.serverTimestamp()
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
        success: false,
        stopped: true,
        stats,
        totalNewItems,
        totalUpdatedItems,
        finishedAt: FieldValue.serverTimestamp()
      });
      return { success: false, stopped: true, totalNewItems, totalUpdatedItems, stats };
    }

    logger.error('대법원 경매 크롤링 처리 실패:', error);
    // 에러 시 체크포인트 유지 — 재실행 시 중단 위치부터 이어서 크롤 가능
    try { await pushStatus({ isRunning: false, error: error.message, finishedAt: FieldValue.serverTimestamp() }); } catch (e) { /* 무시 */ }
    await db.collection('auction_auto').add({
      mode,
      success: false,
      error: error.message,
      finishedAt: FieldValue.serverTimestamp()
    });
    throw error;
  } finally {
    try { await page.close(); } catch (e) { logger.warn('page.close 실패:', e.message); }
    try { await browser.close(); } catch (e) { logger.warn('browser.close 실패:', e.message); }
  }
}

/**
 * 매일 새벽 3시 자동 스케줄러
 */
exports.dailyAuctionCrawler = onSchedule({
  schedule: '0 3 * * *',
  timeZone: 'Asia/Seoul',
  region: 'asia-northeast3',
  memory: '2GiB',
  timeoutSeconds: 1800
}, async () => {
  logger.info('정기 새벽 3시 신건 수집 스케줄러 구동');
  try {
    const result = await runAuctionCrawler('daily');
    logger.info(`[정기 스케줄 성공] 신규 ${result.totalNewItems}건 / 업데이트 ${result.totalUpdatedItems}건 완료.`);
  } catch (err) {
    logger.error('[정기 스케줄 에러]', err);
  }
});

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

  logger.info('수동 수집 명령 요청 수신');
  try {
    const result = await runAuctionCrawler('bulk');
    if (result.stopped) {
      res.status(200).send({
        success: false,
        stopped: true,
        totalNewItems: result.totalNewItems,
        totalUpdatedItems: result.totalUpdatedItems,
        stats: result.stats,
        message: `사용자 요청으로 중지되었습니다. 신규 ${result.totalNewItems}건, 업데이트 ${result.totalUpdatedItems}건 처리.`
      });
      return;
    }
    res.status(200).send({
      success: true,
      totalNewItems: result.totalNewItems,
      totalUpdatedItems: result.totalUpdatedItems,
      stats: result.stats,
      message: `대법원에서 신규 ${result.totalNewItems}건 저장, ${result.totalUpdatedItems}건 업데이트 완료.`
    });
  } catch (error) {
    res.status(500).send({
      success: false,
      error: error.message
    });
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
