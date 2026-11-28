import axios from 'axios';
import { load } from 'cheerio';
import { createLogger } from '../utils/logger.js';
import { checkWorkerDeadline, workerDelay, workerSignal } from '../services/worker-deadline.js';

const logger = createLogger('scraper');

const DGCA_BASE_URL = 'https://www.dgca.gov.in/digigov-portal/';
const TIMEOUT_MS = parseInt(process.env.SCRAPER_TIMEOUT_MS || '30000');
const RETRY_ATTEMPTS = parseInt(process.env.SCRAPER_RETRY_ATTEMPTS || '3');

// Tabs of the portal's "What's New" block. Tenders and Announcements are in the
// server-rendered HTML; Regulation and Guidance panes are empty placeholders that
// the page fills on tab click via ajaxCallService('<name>') in commonDynamic.js.
// Each tab's "More" page (a form POST) lists its current items, then the
// "Archived" ones in a hidden #archiveData block. The home tab may show fewer
// items. For Regulation it is a diagnostic fallback with unverified coverage.
const SECTIONS = {
  tenders: { paneId: 'tenders', more: { actionVal: 'viewAllTenderService', classification: '' } },
  announcements: { paneId: 'announcement', more: { actionVal: 'viewAllService', classification: 'announcement' } },
  regulation: { ajaxClassification: 'Regulation', more: { actionVal: 'viewAllService', classification: 'regulations' } },
  guidance: { ajaxClassification: 'Guidance', more: { actionVal: 'viewAllService', classification: 'guidance' } }
};

export const SECTION_KEYS = Object.keys(SECTIONS);

// The endpoint takes the tab name, not the numeric code it echoes back
// (5006000087 = Regulation, 5006000088 = Guidance). en_US returns English titles.
const AJAX_LOCALE = 'en_US';

async function fetchWithRetry(url, method = 'get', attempt = 1) {
  try {
    const response = await axios.request({
      url,
      method,
      timeout: TIMEOUT_MS,
      signal: workerSignal(),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        ...(method === 'post' ? { Referer: DGCA_BASE_URL } : {})
      }
    });
    return response.data;
  } catch (error) {
    checkWorkerDeadline();
    if (attempt < RETRY_ATTEMPTS) {
      const delay = Math.pow(2, attempt) * 1000;
      logger.warn(`Fetch failed, retry ${attempt}/${RETRY_ATTEMPTS} after ${delay}ms`, { url });
      await workerDelay(delay);
      return fetchWithRetry(url, method, attempt + 1);
    }
    throw error;
  }
}

export async function scrapeAllSections({ strict = false } = {}) {
  const startTime = Date.now();
  const sectionResults = strict ? Object.fromEntries(SECTION_KEYS.map(key => [key, 'unverified'])) : {};
  let regulationCoverageUnverified = false;

  try {
    const html = await fetchWithRetry(DGCA_BASE_URL);
    const $ = load(html);
    const allUpdates = [];

    for (const [sectionKey, config] of Object.entries(SECTIONS)) {
      const verifyRegulation = sectionKey === 'regulation';
      let items;
      try {
        const current = (await fetchMoreList(sectionKey, { strict, verifyRegulation })).filter(i => !i.inArchive);
        if (current.length || verifyRegulation) {
          sectionResults[sectionKey] = current.length;
          allUpdates.push(...current);
          continue;
        }
        logger.warn(`${sectionKey}: "More" list was empty - falling back to the home page tab`);
      } catch (error) {
        checkWorkerDeadline();
        logger.warn(`${sectionKey}: could not read the "More" list - falling back to the home page tab`, { error: error.message });
      }
      regulationCoverageUnverified ||= verifyRegulation;
      try {
        if (config.ajaxClassification) {
          items = await fetchAjaxTab(sectionKey, config.ajaxClassification, strict || verifyRegulation);
        } else {
          const $pane = $(`.tab-pane#${config.paneId}`);
          if ($pane.length === 0) {
            logger.error(`What's New tab #${config.paneId} not found - DGCA page layout may have changed`);
            sectionResults[sectionKey] = 'missing';
            continue;
          }
          items = parsePane($, $pane, sectionKey, strict);
        }
      } catch (error) {
        logger.error(`${sectionKey}: failed to read What's New tab`, { error: error.message });
        sectionResults[sectionKey] = 'error';
        continue;
      }

      sectionResults[sectionKey] = verifyRegulation ? 'partial' : items.length;
      allUpdates.push(...items);
      if (verifyRegulation) {
        logger.warn(`regulation: home page returned ${items.length} listings with unverified full-list coverage`);
      }
      if (items.length === 0) {
        logger.warn(`${sectionKey}: tab contained no publications`);
      }
    }

    const duration = Date.now() - startTime;
    logger.info(`Parsed ${allUpdates.length} DGCA listings in ${duration}ms`, sectionResults);

    if (strict || regulationCoverageUnverified) {
      const failed = SECTION_KEYS.filter(key => !Number.isSafeInteger(sectionResults[key]) || sectionResults[key] < 0);
      return {
        success: failed.length === 0, items: allUpdates, sectionResults, duration,
        ...(failed.length ? { error: 'DGCA sections incomplete: ' + failed.map(key => key + ' (' + sectionResults[key] + ')').join(', ') } : {})
      };
    }
    if (allUpdates.length === 0) {
      return {
        success: false,
        items: [],
        error: "No publications found in any What's New tab - page layout may have changed",
        timestamp: new Date().toISOString()
      };
    }

    return {
      success: true,
      items: allUpdates,
      duration,
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    logger.error('Scraping failed:', { error: error.message });
    return {
      success: false,
      items: [],
      ...(strict ? { sectionResults } : {}),
      error: strict ? 'Could not verify any DGCA section' : error.message,
      timestamp: new Date().toISOString()
    };
  }
}

function parsePane($, $pane, sectionKey, strict) {
  const updates = [];
  const detectedAt = new Date().toISOString();
  const blocks = $pane.find('.sub-section');
  if (strict && blocks.length === 0) {
    const content = clean($pane.text());
    if (content && !/^(?:no (?:records?|data|publications?|notices?) (?:found|available)|no records to display)[.!]?$/i.test(content)) {
      throw new Error('Unrecognized publication list');
    }
  }

  blocks.each((_, el) => {
    const $block = $(el);
    const $heading = $block.find('p.sub-heading').first();
    const title = clean($heading.text());
    if (strict && !title) throw new Error('Unrecognized publication heading');
    if (!title) return;

    const metaText = clean($block.find('p.sub-content').first().text());
    const publicationDate = parseDgcaDate(metaText);
    if (!publicationDate) {
      if (strict) throw new Error('Unrecognized publication date');
      logger.warn(`${sectionKey}: skipped item without a recognisable date`, { title: title.slice(0, 80) });
      return;
    }

    const attachId = extractAttachId($heading.find('a').attr('onclick'))
      || extractAttachId($block.find('a[onclick*="pdfDownload"]').first().attr('onclick'));
    const sizeMatch = metaText.match(/([\d.]+\s*MB)/i);

    updates.push({
      section: sectionKey,
      title,
      description: sizeMatch ? `PDF, ${sizeMatch[1]}` : '',
      publicationDate,
      pdfUrl: attachId ? `${DGCA_BASE_URL}Upload?flag=iframeAttachView&attachId=${attachId}&baseLocale=en` : '',
      sourcePageUrl: DGCA_BASE_URL,
      detectedAt
    });
  });

  return updates;
}

async function fetchAjaxTab(sectionKey, classification, strict) {
  const url = `${DGCA_BASE_URL}scan?baseLocale=${AJAX_LOCALE}&requestType=ApplicationRH`
    + `&actionVal=viewAllServiceForAJAX&screenId=10000001&classification=${classification}`;
  const data = await fetchWithRetry(url, 'post');
  if (!data || typeof data !== 'object' || !Array.isArray(data.contents)) {
    throw new Error('unexpected response (not the What\'s New JSON) - endpoint may have changed');
  }

  const detectedAt = new Date().toISOString();
  const updates = [];
  data.contents.forEach((rawTitle, i) => {
    const title = clean(rawTitle);
    if (strict && !title) throw new Error('Unrecognized publication heading');
    if (!title) return;

    const publicationDate = parseDgcaDate(String(data.startDate?.[i] || ''));
    if (!publicationDate) {
      if (strict) throw new Error('Unrecognized publication date');
      logger.warn(`${sectionKey}: skipped item without a recognisable date`, { title: title.slice(0, 80) });
      return;
    }

    const attachId = data.attachId?.[i] && data.attachId[i] !== 0 ? String(data.attachId[i]) : '';
    const doc = data.attachMstVOListTwo?.[i]?.docAttachMpgVOs?.[0];
    const sizeMb = doc?.docSize ? (doc.docSize / 1024 / 1024).toFixed(2) : null;

    updates.push({
      section: sectionKey,
      title,
      description: doc?.docFileType && sizeMb ? `${doc.docFileType.toUpperCase()}, ${sizeMb} MB` : '',
      publicationDate,
      pdfUrl: attachId ? `${DGCA_BASE_URL}Upload?flag=iframeAttachView&attachId=${attachId}&baseLocale=en` : '',
      sourcePageUrl: DGCA_BASE_URL,
      detectedAt
    });
  });

  return updates;
}

// Every publication on a tab's "More" page, current and archived (inArchive: true).
export async function fetchMoreList(sectionKey, { strict = false, verifyRegulation = false } = {}) {
  const config = SECTIONS[sectionKey];
  if (!config) throw new Error(`Unknown section ${sectionKey}`);
  const body = new URLSearchParams({
    baseLocale: '', screenId: '10000001', requestType: 'ApplicationRH', langType: '2',
    actionVal: config.more.actionVal, classification: config.more.classification
  }).toString();

  let html;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await axios.post(`${DGCA_BASE_URL}scan?baseLocale=en_US`, body, {
        timeout: Math.max(TIMEOUT_MS, 60000),
        signal: workerSignal(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Referer: DGCA_BASE_URL
        }
      });
      html = response.data;
      if (verifyRegulation) return parseMoreList(html, sectionKey, { strict: true, verifyRegulation });
      break;
    } catch (error) {
      if (attempt >= RETRY_ATTEMPTS) throw error;
      checkWorkerDeadline();
      if (verifyRegulation) logger.warn(`regulation: retrying the "More" list (${attempt}/${RETRY_ATTEMPTS})`, { error: error.message });
      await workerDelay(Math.pow(2, attempt) * 1000);
    }
  }
  return parseMoreList(html, sectionKey, { strict });
}

function parseMoreList(html, sectionKey, { strict, verifyRegulation = false }) {
  if (typeof html !== 'string') throw new Error('Unexpected "More" response type');
  const $ = load(html);
  let blocks = $('.sub-section');
  if (verifyRegulation) {
    // Validate the current-list container and archive boundary before accepting even zero current rows.
    const archive = $('#archiveData');
    const list = archive.parent('.whats-new-right');
    if (clean($('title').text()) !== 'Regulation') throw new Error('Unexpected Regulation "More" page title');
    if (archive.length !== 1 || list.length !== 1) throw new Error('Missing or ambiguous Regulation "More" list boundary');
    if (list.children().not('.sub-section, button, br, #archiveData').length ||
        list.contents().toArray().some(node => node.type === 'text' && clean(node.data))) {
      throw new Error('Unrecognized Regulation "More" list structure');
    }
    blocks = list.children('.sub-section');
  }
  const detectedAt = new Date().toISOString();
  const items = [];
  blocks.each((_, el) => {
    const $block = $(el);
    const inArchive = $block.closest('#archiveData').length > 0;
    if (strict && inArchive) return;
    const title = clean($block.find('.sub-heading').first().text());
    if (strict && !title) throw new Error('Unrecognized publication heading');
    if (!title) return;
    const metaText = clean($block.find('.sub-content').first().text());
    const publicationDate = parseDgcaDate(metaText);
    if (strict && !publicationDate) throw new Error('Unrecognized publication date');
    if (!publicationDate) return;
    const attachId = extractAttachId($block.find('.sub-heading a').attr('onclick'))
      || extractAttachId($block.find('a[onclick*="pdfDownload"]').first().attr('onclick'));
    const sizeMatch = metaText.match(/([\d.]+\s*(MB|KB))/i);
    items.push({
      section: sectionKey,
      title,
      description: sizeMatch ? `PDF, ${sizeMatch[1]}` : '',
      publicationDate,
      pdfUrl: attachId ? `${DGCA_BASE_URL}Upload?flag=iframeAttachView&attachId=${attachId}&baseLocale=en` : '',
      sourcePageUrl: DGCA_BASE_URL,
      detectedAt,
      inArchive
    });
  });
  if (items.length === 0 && !verifyRegulation) throw new Error('no publications found on the "More" page - layout may have changed');
  return items;
}

function clean(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

// DGCA prints dates day-first: "05/10/2026" or "30.08.2025 (01:00 AM)".
function parseDgcaDate(text) {
  const m = text.match(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/);
  if (!m) return null;
  const [, d, mo, y] = m;
  const day = parseInt(d, 10);
  const month = parseInt(mo, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function extractAttachId(onclick) {
  const m = (onclick || '').match(/pdfDownload\(\s*['"]([^'"]+)['"]/);
  return m ? m[1] : '';
}

export async function validatePdfUrl(url) {
  if (!url) return false;
  try {
    const response = await axios.head(url, {
      timeout: 5000,
      signal: workerSignal(),
      maxRedirects: 5
    });
    return response.status === 200;
  } catch (error) {
    logger.debug(`PDF URL validation failed for ${url}:`, { error: error.message });
    return false;
  }
}
