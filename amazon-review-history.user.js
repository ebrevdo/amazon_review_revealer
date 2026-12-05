// ==UserScript==
// @name         Amazon review ratings over time
// @namespace    amazon-review-history
// @version      0.7.19
// @description  Plot dated product reviews and compare seller feedback including Amazon cross-outs.
// @match        https://www.amazon.com/*/dp/*
// @match        https://www.amazon.com/dp/*
// @match        https://www.amazon.com/gp/product/*
// @match        https://www.amazon.com/gp/aw/d/*
// @match        https://www.amazon.com/portal/customer-reviews/*
// @match        https://www.amazon.com/product-reviews/*
// @match        https://www.amazon.com/sp*
// @match        https://www.amazon.com/gp/help/seller/at-a-glance.html*
// @match        https://www.amazon.com/gp/aag/main*
// @match        https://www.amazon.com/s*
// @match        https://www.amazon.com/hz/mobile/mission/*
// @match        https://www.amazon.com/mh/*
// @run-at       document-end
// @noframes
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const VERSION = '0.7.19';
  const DAY = 86400000;
  const PAGE_SIZE = 10;
  const MAX_CONCURRENT_REQUESTS = 5;
  const MAX_CARD_REQUESTS = 3;
  const MAX_SELLER_REQUESTS = 3;
  const MAX_CACHE_BYTES = 100 * 1024 * 1024;
  const MAX_CACHE_PRODUCTS = 10000;
  const FAMILY_INDEX_KEY = 'review-families';
  const STARS = ['one_star', 'two_star', 'three_star', 'four_star', 'five_star'];
  const COLORS = ['#d94747', '#df8426', '#bb9e12', '#79a83d', '#138b67'];
  const CHART_COLORS = ['#bd2635', '#b25c00', '#8045a9', '#2469a6', '#087c59'];
  const MONTHS = 'January February March April May June July August September October November December'.split(' ');
  const REVIEW_SELECTOR = '[data-hook="review"], [id^="customer_review-"], [id^="customer_review_foreign-"]';
  const GROUP_LABELS = {day: 'Daily', week: 'Weekly (Monday–Sunday)', month: 'Monthly'};

  function ratingCounts(records) {
    const counts = [0, 0, 0, 0, 0];
    for (const {stars} of records) {
      if (Number.isInteger(stars) && stars >= 1 && stars <= 5) counts[stars - 1]++;
    }
    return counts;
  }

  class ReviewRecords extends Map {
    counts = [0, 0, 0, 0, 0];
    revision = 0;

    set(id, record) {
      const previous = this.get(id);
      if (previous?.date === record.date && previous?.stars === record.stars) return this;
      if (previous) this.counts[previous.stars - 1]--;
      this.counts[record.stars - 1]++;
      this.revision++;
      if (!previous) this.onInsert?.(id);
      return super.set(id, record);
    }
  }

  function newReviewState(asin) {
    return {asin, records: new ReviewRecords(), expected: [null, null, null, null, null], issues: [],
      running: true, started: performance.now(), requests: 0, lists: [], cacheTimer: null,
      cacheKey: asin, cacheAliases: new Set([asin])};
  }

  function reviewSnapshot(target) {
    const fresh = target.records, saved = target.cached?.records;
    const snapshot = target.reviewSnapshot;
    if (snapshot?.revision === fresh.revision && snapshot.saved === saved) return snapshot;
    let records = null;
    if (saved?.length) records = fresh.size ? mergeReviews(saved, fresh.values()) : saved;
    target.reviewSnapshot = {saved, revision: fresh.revision, count: records?.length ?? fresh.size,
      counts: records ? ratingCounts(records) : [...fresh.counts], records};
    return target.reviewSnapshot;
  }

  function collectedReviewStats(target, includeRecords = true) {
    const fresh = target.records, snapshot = reviewSnapshot(target);
    const records = includeRecords ? (snapshot.records ??= [...fresh.values()]) : null;
    return {records, counts: snapshot.counts,
      mean: sellerCountStats(snapshot.counts).mean, count: snapshot.count, checked: fresh.size,
      added: snapshot.count - (snapshot.saved?.length || 0), running: target.running,
      complete: !target.running && matchesReviewCounts(fresh.counts, target.expected, target.issues)};
  }

  function productASIN(href, origin) {
    try {
      let url = new URL(href, origin);
      if (url.origin !== origin) return null;
      if (url.pathname === '/sspa/click' && url.searchParams.has('url')) url = new URL(url.searchParams.get('url'), origin);
      return url.origin === origin
        ? url.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:\/|$)/i)?.[1].toUpperCase() || null : null;
    } catch { return null; }
  }

  function jsonScriptField(text, name) {
    const match = new RegExp(`"${name}"\\s*:\\s*`).exec(text);
    if (!match) return null;
    const start = match.index + match[0].length;
    if (!['{', '[', '"'].includes(text[start])) return null;
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') {
          quoted = false;
          if (i > start && !depth) {
            try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
          }
        }
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') {
        if (--depth === 0) {
          try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
        }
      }
    }
    return null;
  }

  function reviewFamilyFromScript(text, asin) {
    if (!text.includes('twister-js-init-dpx-data') || !text.includes('"dimensionToAsinMap"')) return null;
    const parents = new Set([...text.matchAll(/"parentAsin"\s*:\s*"([A-Z0-9]{10})"/g)].map(match => match[1]));
    if (parents.size !== 1) return null;
    const parent = [...parents][0], current = jsonScriptField(text, 'currentAsin');
    const map = jsonScriptField(text, 'dimensionToAsinMap');
    if (!map || Array.isArray(map) || typeof map !== 'object') return null;
    const asins = [...new Set(Object.values(map))];
    if (!asins.length || !asins.every(id => typeof id === 'string' && /^[A-Z0-9]{10}$/.test(id))
      || !asins.includes(current) || (asin !== parent && !asins.includes(asin))) return null;
    return {parent, asins};
  }

  function readReviewFamily(doc, asin) {
    for (const script of doc.querySelectorAll('script')) {
      const family = reviewFamilyFromScript(script.textContent || '', asin);
      if (family) return family;
    }
    return null;
  }

  function reviewFamilyFromHTML(html, asin) {
    for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
      const family = reviewFamilyFromScript(match[1], asin);
      if (family) return family;
    }
    return null;
  }

  function validFamilyRows(rows, now = Date.now()) {
    return Array.isArray(rows) && rows.length <= MAX_CACHE_PRODUCTS && rows.every(row => Array.isArray(row) && row.length === 3
      && row.slice(0, 2).every(id => typeof id === 'string' && /^[A-Z0-9]{10}$/.test(id))
      && Number.isSafeInteger(row[2]) && row[2] > 0 && row[2] <= now + DAY);
  }

  function mergeFamilyRows(older, newer, limit = MAX_CACHE_PRODUCTS) {
    const rows = new Map();
    for (const row of [...older, ...newer]) {
      if (!rows.has(row[0]) || rows.get(row[0])[2] <= row[2]) rows.set(row[0], row);
    }
    return [...rows.values()].sort((a, b) => a[2] - b[2]).slice(-limit);
  }

  function createReviewFamilyResolver({load = async () => [], save = () => {}, now = Date.now} = {}) {
    const aliases = new Map(), saved = new Map(), requested = new Set();
    let loading = null, queue = Promise.resolve();
    const ready = () => loading ||= Promise.resolve().then(load).catch(() => []).then(rows => {
      if (!validFamilyRows(rows, now())) return;
      for (const row of rows) { aliases.set(row[0], row); saved.set(row[0], row); }
    });
    function persist() {
      const rows = mergeFamilyRows([], [...saved.values()]);
      saved.clear();
      for (const row of rows) saved.set(row[0], row);
      save(rows);
    }
    function register(asin) {
      requested.add(asin);
      const row = aliases.get(asin);
      if (row && !saved.has(asin)) { saved.set(asin, row); persist(); }
    }
    async function remember(family) {
      await ready();
      const checked = now();
      for (const asin of family.asins) aliases.set(asin, [asin, family.parent, checked]);
      aliases.set(family.parent, [family.parent, family.parent, checked]);
      for (const asin of new Set([...family.asins, ...requested, ...saved.keys()])) {
        if (aliases.get(asin)?.[1] === family.parent) saved.set(asin, aliases.get(asin));
      }
      persist();
      return family;
    }
    async function lookup(asin, fresh = false) {
      await ready();
      const row = aliases.get(asin);
      return row && (!fresh || now() - row[2] < DAY) ? row[1] : null;
    }
    function knownFamily(asin) {
      const known = aliases.get(asin);
      if (!known || now() - known[2] >= DAY) return null;
      register(asin);
      const parent = known[1];
      const asins = [...aliases.values()]
        .filter(row => row[1] === parent && row[0] !== parent && now() - row[2] < DAY).map(row => row[0]);
      return {parent, asins};
    }
    async function resolve(asin, fetchFamily, signal) {
      register(asin);
      await ready();
      signal?.throwIfAborted();
      const cached = knownFamily(asin);
      if (cached) return cached;
      const work = queue.then(async () => {
        signal?.throwIfAborted();
        const known = knownFamily(asin);
        if (known) return known;
        let family;
        try { family = await fetchFamily(asin); }
        catch (error) { signal?.throwIfAborted(); return null; }
        signal?.throwIfAborted();
        return family ? remember(family) : null;
      });
      queue = work.catch(() => {});
      return work;
    }
    return {register, remember, lookup, resolve};
  }

  function mergeCachedHistory(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (a.cacheKey && a.cacheKey === b.cacheKey && a.saved === b.saved && !a.legacyASINs?.length && !b.legacyASINs?.length) return a;
    const [older, newer] = a.saved <= b.saved ? [a, b] : [b, a];
    return {...newer, records: mergeReviews(older.records, newer.records),
      bytes: a.cacheKey === b.cacheKey ? Math.max(a.bytes, b.bytes) : a.bytes + b.bytes,
      legacyASINs: [...new Set([...(a.legacyASINs || []), ...(b.legacyASINs || [])])]};
  }

  function compareCollectedProducts(a, b, mode) {
    if (mode === 'amazon') return a.index - b.index;
    const rank = item => {
      if (item.data && (item.data.count || item.data.complete || item.data.knownEmpty)) return 2;
      return item.attempted ? 1 : 0;
    };
    const first = rank(a), second = rank(b);
    if (first !== second) return first - second;
    if (first < 2) return a.index - b.index;
    const value = item => mode === 'count' ? item.data.count : item.data.mean ?? -1;
    return value(b) - value(a) || a.index - b.index;
  }

  function automaticGrouping(span) {
    if (span <= 90) return 'day';
    if (span <= 630) return 'week';
    return 'month';
  }

  function bucketLabel(date, grouping) {
    if (grouping === 'month') return date.slice(0, 7);
    if (grouping === 'week') return `Week of ${date}`;
    return date;
  }

  function parseDate(text) {
    const iso = String(text).match(/\b(\d{4})-(\d{2})-(\d{2})(?=T|\b)/);
    const en = String(text).match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b/i);
    if (!iso && !en) return null;
    const year = Number(iso ? iso[1] : en[3]);
    const month = iso ? Number(iso[2]) - 1 : MONTHS.findIndex(m => m.toLowerCase() === en[1].toLowerCase());
    const day = Number(iso ? iso[3] : en[2]);
    const d = new Date(Date.UTC(year, month, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day
      ? d.toISOString().slice(0, 10) : null;
  }

  function readReviews(doc) {
    const records = new Map();
    let invalid = 0;
    for (const dateNode of doc.querySelectorAll('[data-hook="review-date"]')) {
      const row = dateNode.closest(REVIEW_SELECTOR);
      if (!row) continue;
      const id = row.id.replace(/^customer_review(?:_foreign)?-/, '') || row.closest('[data-hook="review"]')?.id;
      const ratingNode = row.querySelector('[data-hook="review-star-rating"], [data-hook="cmps-review-star-rating"]');
      const stars = Number(ratingNode?.className.match(/\ba-star-([1-5])\b/)?.[1]
        || ratingNode?.textContent.match(/([1-5])(?:[.,]0)?\s+(?:out of|de)\s+5/)?.[1]);
      const date = parseDate(dateNode.getAttribute('datetime') || dateNode.textContent);
      if (id && date && stars >= 1 && stars <= 5) records.set(id, {id, date, stars});
      else invalid++;
    }
    return {records: [...records.values()], invalid};
  }

  function expectedCount(doc) {
    const text = (doc.querySelector('[data-hook="cr-filter-info-review-rating-count"]')
      || doc.querySelector('#filter-info-section') || doc.body)?.textContent || '';
    const match = text.match(/([\d,]+)\s+(?:matching\s+)?customer reviews\b/i)
      || text.match(/([\d,]+)\s+(?:with reviews|total reviews)\b/i);
    return match ? Number(match[1].replaceAll(',', '')) : null;
  }

  function bucketStart(date, grouping) {
    const d = new Date(`${date}T00:00:00Z`);
    if (grouping === 'month') d.setUTCDate(1);
    if (grouping === 'week') d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
    return d.getTime();
  }

  function binReviews(records, requested = 'auto') {
    if (!records.length) return {grouping: requested === 'auto' ? 'month' : requested, bins: []};
    let earliest = records[0].date, latest = earliest;
    for (const {date} of records) {
      if (date < earliest) earliest = date;
      if (date > latest) latest = date;
    }
    const span = (Date.parse(latest) - Date.parse(earliest)) / DAY;
    const grouping = requested === 'auto' ? automaticGrouping(span) : requested;
    const first = bucketStart(earliest, grouping), last = bucketStart(latest, grouping);
    const bins = [], indices = new Map();
    for (let t = first; t <= last;) {
      indices.set(t, bins.length);
      bins.push({date: new Date(t).toISOString().slice(0, 10), time: t, counts: [0, 0, 0, 0, 0], ids: Array.from({length: 5}, () => [])});
      if (grouping === 'month') {
        const d = new Date(t);
        t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      } else t += DAY * (grouping === 'week' ? 7 : 1);
    }
    for (const r of records) {
      const bin = bins[indices.get(bucketStart(r.date, grouping))];
      bin.counts[r.stars - 1]++;
      if (r.id) bin.ids[r.stars - 1].push(r.id);
    }
    const totals = [0, 0, 0, 0, 0];
    for (const bin of bins) bin.totals = bin.counts.map((count, star) => totals[star] += count);
    return {grouping, bins};
  }

  function isComplete(records, expected, issues = []) {
    return matchesReviewCounts(ratingCounts(records), expected, issues);
  }

  function matchesReviewCounts(counts, expected, issues = []) {
    return !issues.length && expected.every((count, i) => count !== null
      && counts[i] === count);
  }

  function bucketRange(date, grouping) {
    const from = new Date(bucketStart(date, grouping));
    const end = grouping === 'month' ? Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1)
      : from.getTime() + DAY * (grouping === 'week' ? 7 : 1);
    return {from: from.toISOString().slice(0, 10), to: new Date(end - DAY).toISOString().slice(0, 10)};
  }

  function reviewPointGroups({counts, totals}) {
    const groups = new Map();
    counts.forEach((count, star) => {
      if (!count) return;
      const total = totals[star];
      if (!groups.has(total)) groups.set(total, []);
      groups.get(total).push(star);
    });
    return groups;
  }

  function streamFragments(text, summary = null) {
    if (summary) summary.format = text.trimStart().startsWith('<') ? 'html' : 'stream';
    if (text.trimStart().startsWith('<')) return [text];
    const fragments = [];
    const visit = command => {
      if (!Array.isArray(command)) return;
      if (summary && typeof command[0] === 'string') {
        summary.operations ||= Object.create(null);
        summary.operations[command[0]] = (summary.operations[command[0]] || 0) + 1;
        if (typeof command[2] === 'string' && /data-hook=["']show-more-button["']/.test(command[2])) {
          summary.pagerOperation = command[0];
        }
      }
      if (['append', 'appendFadeIn', 'replace', 'prepend', 'html', 'update'].includes(command[0]) && typeof command[2] === 'string') fragments.push(command[2]);
      else if (Array.isArray(command[0])) command.forEach(visit);
    };
    for (const chunk of text.split('&&&')) {
      if (!chunk.trim()) continue;
      try { visit(JSON.parse(chunk)); } catch { /* Streaming preambles are not HTML. */ }
    }
    if (!fragments.length) throw new Error('Amazon returned an unreadable review response.');
    return fragments;
  }

  function mergeReviews(cached, fresh) {
    const records = new Map();
    for (const record of cached) records.set(record.id, record);
    for (const record of fresh) records.set(record.id, record);
    return [...records.values()];
  }

  function compressJSON(value) {
    const stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Response(stream).blob();
  }

  function decompressResponse(data) {
    return new Response(data.stream().pipeThrough(new DecompressionStream('gzip')));
  }

  function validReviewScan(scan) {
    const validID = value => typeof value === 'string' && /^R[A-Z0-9]{5,30}$/i.test(value);
    const validIDs = value => Array.isArray(value) && value.every(validID);
    function validJob(job) {
      if (!job) return false;
      const validFilters = [1, 2, 3, 4, 5].includes(job.stars)
        && ['recent', 'helpful'].includes(job.sort) && ['all_reviews', 'avp_only_reviews'].includes(job.reviewer)
        && ['all_contents', 'media_reviews_only'].includes(job.media);
      if (!validFilters) return false;
      if (job.variant !== null && !/^\/portal\/customer-reviews\/[A-Z0-9]{10}$/.test(job.variant)) return false;
      if (typeof job.done !== 'boolean' || !validIDs(job.seen)) return false;
      if (!Array.isArray(job.signatures) || !job.signatures.every(value => typeof value === 'string')) return false;
      if (job.expected !== null && (!Number.isSafeInteger(job.expected) || job.expected < 0)) return false;
      if (job.paging === null) return true;
      if (typeof job.paging !== 'object' || Array.isArray(job.paging)) return false;
      return Object.entries(job.paging).every(([key, value]) => ['nextPageToken', 'pageNumber', 'shouldAppend',
        'deviceType', 'canShowIntHeader', 'reviewsShown'].includes(key) && typeof value === 'string');
    }
    if (!scan || !/^[A-Z0-9]{10}$/.test(scan.asin)) return false;
    if (!Number.isSafeInteger(scan.updated) || scan.updated <= 0 || scan.updated > Date.now() + DAY) return false;
    return validIDs(scan.checked) && Array.isArray(scan.jobs) && scan.jobs.every(validJob);
  }

  async function encodeCache(records, expected, scan = null) {
    const rows = records.map(({id, date, stars}) => [id, Date.parse(date) / DAY, stars]);
    return compressJSON(scan ? [2, expected, rows, scan] : [1, expected, rows]);
  }

  async function decodeCache(data) {
    try {
      const [version, expected, rows, scan] = JSON.parse(await decompressResponse(data).text());
      if (![1, 2].includes(version) || !Array.isArray(rows) || (version === 2 && !scan)) return null;
      if (!Array.isArray(expected) || expected.length !== 5) return null;
      if (!expected.every(n => n === null || (Number.isSafeInteger(n) && n >= 0))) return null;
      const records = new Map();
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 3) return null;
        const [id, day, stars] = row;
        if (typeof id !== 'string' || !/^R[A-Z0-9]{5,30}$/i.test(id)) return null;
        if (!Number.isInteger(day) || day < 0 || day > Math.floor(Date.now() / DAY) + 366) return null;
        if (![1, 2, 3, 4, 5].includes(stars)) return null;
        records.set(id, {id, date: new Date(day * DAY).toISOString().slice(0, 10), stars});
      }
      const result = {records: [...records.values()], expected};
      if (version === 2 && validReviewScan(scan) && scan.checked.every(id => records.has(id))) result.scan = scan;
      return result;
    } catch { return null; }
  }

  function cacheEvictions(entries, maxBytes = MAX_CACHE_BYTES, maxProducts = MAX_CACHE_PRODUCTS) {
    let bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    let count = entries.length;
    const evicted = [];
    if (bytes <= maxBytes && count <= maxProducts) return evicted;
    for (const entry of [...entries].sort((a, b) => a.saved - b.saved)) {
      if (bytes <= maxBytes && count <= maxProducts) break;
      evicted.push(entry.asin);
      bytes -= entry.bytes;
      count--;
    }
    return evicted;
  }

  function sellerCountStats(counts) {
    const total = counts.reduce((sum, count) => sum + count, 0);
    return {
      total,
      mean: total ? counts.reduce((sum, count, i) => sum + count * (i + 1), 0) / total : null,
      positive: total ? (counts[3] + counts[4]) / total * 100 : null
    };
  }

  function sellerAverageColor(mean) {
    if (mean == null) return '#657282';
    const position = Math.max(0, Math.min(4, mean - 1)), lower = Math.floor(position);
    const from = COLORS[lower], to = COLORS[Math.min(4, lower + 1)];
    return '#' + [1, 3, 5].map(offset => {
      const start = parseInt(from.slice(offset, offset + 2), 16), end = parseInt(to.slice(offset, offset + 2), 16);
      return Math.round(start + (end - start) * (position - lower)).toString(16).padStart(2, '0');
    }).join('');
  }

  // All visible sellers share this queue; a long offer list must not multiply concurrency.
  function requestPool(limit, {now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout} = {}) {
    let active = 0, timer = null, until = 0, spacing = 0, nextStart = 0, paused = false;
    const queue = [];
    function drain() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      if (paused) return;
      while (active < limit && queue.length) {
        const delay = Math.max(until, nextStart) - now();
        if (delay > 0) {
          timer = setTimer(() => { timer = null; drain(); }, Math.min(delay, 60000));
          return;
        }
        const entry = queue.shift();
        entry.signal?.removeEventListener('abort', entry.cancel);
        active++;
        nextStart = now() + (typeof spacing === 'function' ? spacing() : spacing);
        Promise.resolve().then(() => {
          entry.signal?.throwIfAborted();
          return entry.task();
        })
          .then(entry.resolve, entry.reject).finally(() => { active--; drain(); });
      }
    }
    const run = (task, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const entry = {task, signal, resolve, reject};
      entry.cancel = () => {
        queue.splice(queue.indexOf(entry), 1);
        reject(signal.reason);
        drain();
      };
      signal?.addEventListener('abort', entry.cancel, {once: true});
      queue.push(entry);
      drain();
    });
    run.promote = task => {
      const index = queue.findIndex(entry => entry.task === task);
      if (index > 0) queue.unshift(...queue.splice(index, 1));
    };
    run.configure = options => {
      limit = options.limit ?? limit;
      until = options.until ?? until;
      spacing = options.spacing ?? spacing;
      paused = options.paused ?? paused;
      drain();
    };
    return run;
  }

  function retryAfterMs(value, now = Date.now()) {
    if (!value?.trim()) return 0;
    const text = value.trim(), delay = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
    return Number.isFinite(delay) && delay > 0 ? delay : 0;
  }

  function retryingRequestPool(limit, {now = Date.now, random = Math.random, onChange = () => {}, pauseOnChallenge = false, ...timers} = {}) {
    const pool = requestPool(limit, {now, ...timers});
    const state = {until: 0, status: null, limit, spacing: 100, paused: false, message: ''};
    let failures = 0, successes = 0;
    const configure = () => {
      pool.configure({...state, spacing: () => state.spacing + random() * 100});
      onChange(state);
    };
    configure();
    const transient = error => [429, 500, 502, 503, 504].includes(error.status)
      || error.name === 'TypeError' || error.name === 'TimeoutError' || error.retryable;
    function recordSuccess() {
      if (now() >= state.until) {
        let changed = state.until > 0;
        state.until = 0; state.status = null;
        if (++successes >= 20) {
          successes = 0; failures = Math.max(0, failures - 1);
          state.limit = Math.min(limit, state.limit + 1);
          state.spacing = Math.max(100, state.spacing / 2);
          changed = true;
        }
        if (changed) configure();
      }
    }
    function recordFailure(error, signal) {
      if (!signal?.aborted && error.pause && pauseOnChallenge) {
        state.paused = true; state.message = error.message;
        configure();
        return;
      }
      if (signal?.aborted || !transient(error)) return;
      if (now() >= state.until) {
        const delay = Math.min(60000, 5000 * 2 ** Math.min(failures++, 4));
        state.until = now() + delay * (1 + random() * .2);
      }
      state.until = Math.max(state.until, now() + (error.retryAfterMs || 0));
      state.status = error.status || null;
      state.limit = 1; state.spacing = 500; successes = 0;
      configure();
    }
    const run = async (task, signal) => {
      let retries = 0;
      while (true) {
        try {
          return await pool(async () => {
            try {
              const result = await task();
              recordSuccess();
              return result;
            } catch (error) {
              recordFailure(error, signal);
              throw error;
            }
          }, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (error.pause && pauseOnChallenge) continue;
          if (!transient(error) || retries >= 5) throw error;
          retries++;
        }
      }
    };
    run.state = state;
    run.resume = () => {
      state.paused = false;
      state.message = '';
      state.until = 0;
      configure();
    };
    return run;
  }

  function validSellerCounts(totals) {
    const valid = counts => Array.isArray(counts) && counts.length === 5
      && counts.every(n => Number.isSafeInteger(n) && n >= 0);
    return valid(totals?.all) && valid(totals?.counted)
      && totals.all.every((n, i) => n >= totals.counted[i]);
  }

  function newSellerStar() {
    return {all: 0, counted: 0, cursor: null, head: null, lastDate: null, done: false};
  }

  function newSellerScan(now = Date.now()) {
    return {day: new Date(now).toISOString().slice(0, 10), started: now, updated: now, paused: false,
      published: null, stars: Array.from({length: 5}, newSellerStar)};
  }

  function sellerPublishedCounts(data) {
    const number = value => {
      if (typeof value === 'number') return value;
      if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
      return NaN;
    };
    const counts = STARS.map((_, i) => number(data?.[`star${i + 1}CountWithText`]));
    if (!counts.every(count => Number.isSafeInteger(count) && count >= 0)) return null;
    if (data.ratingCountWithText !== undefined && number(data.ratingCountWithText) !== counts.reduce((sum, count) => sum + count, 0)) return null;
    return counts;
  }

  function setSellerPublishedCounts(scan, counts) {
    for (const index of [3, 4]) {
      if (counts) {
        scan.stars[index] = {all: counts[index], counted: counts[index], cursor: null,
          head: `published:${counts[index]}`, lastDate: null, done: true};
      } else if (scan.stars[index].head?.startsWith('published:')) {
        scan.stars[index] = newSellerStar();
      }
    }
    scan.published = counts;
    scan.updated = Date.now();
  }

  function sellerScanTotals(scan) {
    return {all: scan.stars.map(star => star.all), counted: scan.stars.map(star => star.counted)};
  }

  function sellerScanComplete(scan) {
    return scan.stars.every(star => star.done);
  }

  function sellerFeedbackPage(response, star) {
    if (!response || response.hasError) throw new Error('Amazon could not return seller feedback.');
    if (!Array.isArray(response.details) && response.isEmpty !== true && response.hasFeedback !== false) {
      throw new Error('Amazon did not return a usable seller-feedback page.');
    }
    const rows = response.details || [];
    if (!Array.isArray(rows) || rows.length > 100 || rows.some(row => Number(row.rating) !== star
      || typeof row.ratingData?.wasSuppressed !== 'boolean')) throw new Error('Amazon changed its seller-feedback format.');
    const cursor = typeof response.lastEvaluatedKey === 'string' && response.lastEvaluatedKey ? response.lastEvaluatedKey : null;
    const entries = rows.map(row => ({date: parseDate(row.ratingData.date), counted: !row.ratingData.wasSuppressed}));
    if (entries.some(entry => !entry.date)) throw new Error('Some seller-feedback dates could not be read.');
    const counted = entries.filter(entry => entry.counted).length;
    return {size: rows.length, entries, counted, cursor, more: !!response.hasNextPage,
      head: JSON.stringify([cursor, rows.length, counted])};
  }

  function sellerFeedbackParams(seller, star, cursor = null) {
    return {seller, marketplaceID: 'ATVPDKIKX0DER', pageNumber: '0', pageSize: '100',
      fromRating: String(star), toRating: String(star), timePeriod: '365d', searchText: '',
      includePartiallySuppressed: 'true', isAjax: 'true', ...(cursor ? {lastEvaluatedKey: cursor} : {})};
  }

  function applySellerFeedbackPage(state, page, seenCursors, cutoff) {
    state.head ||= page.head;
    if (!page.size) {
      if (page.more) throw new Error('Amazon returned an inconsistent empty seller page.');
      state.done = true;
      return;
    }
    if (page.cursor && seenCursors.has(page.cursor)) {
      if (page.cursor !== state.cursor || page.more) throw new Error('Amazon repeated a seller-feedback cursor; counting paused.');
      state.done = true;
      return;
    }
    if (!page.cursor && page.more) throw new Error('Amazon did not expose the next seller-feedback cursor.');
    let previousDate = state.lastDate, outsideWindow = false;
    for (const entry of page.entries) {
      if (previousDate && entry.date > previousDate) throw new Error('Seller feedback is not ordered by date; counting paused.');
      previousDate = entry.date;
      if (entry.date < cutoff) { outsideWindow = true; continue; }
      state.all++;
      if (entry.counted) state.counted++;
    }
    state.lastDate = previousDate;
    state.cursor = page.cursor;
    if (page.cursor) seenCursors.add(page.cursor);
    if (!page.cursor || outsideWindow) state.done = true;
  }

  async function scanSellerFeedback(request, seller, scan, onProgress = () => {}, firstPages = [], onError = () => {}) {
    const cutoff = new Date(scan.started - 365 * DAY).toISOString().slice(0, 10);
    const results = await Promise.allSettled(scan.stars.map(async (state, index) => {
      try {
        const seenCursors = new Set(state.cursor ? [state.cursor] : []);
        while (!state.done) {
          let response;
          if (!state.all && !state.cursor && firstPages[index]) {
            response = firstPages[index]; firstPages[index] = null;
          } else response = await request(sellerFeedbackParams(seller, index + 1, state.cursor));
          const page = sellerFeedbackPage(response, index + 1);
          applySellerFeedbackPage(state, page, seenCursors, cutoff);
          scan.updated = Date.now();
          onProgress(scan);
        }
      } catch (error) { onError(error); throw error; }
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return scan;
  }

  async function encodeSellerScan(scan) {
    if (!validSellerCounts(sellerScanTotals(scan))) throw new Error('Invalid seller counts.');
    const values = [4, '365d', scan.day, scan.started, scan.updated, Number(scan.paused), scan.published,
      scan.stars.map(star => [star.all, star.counted, star.cursor, star.head, Number(star.done), star.lastDate])];
    return compressJSON(values);
  }

  async function decodeSellerScan(data) {
    try {
      const values = await decompressResponse(data).json();
      const [version, period, day, started, updated, paused, published, states] = values;
      if (version !== 4 || period !== '365d' || parseDate(day) !== day || !Number.isFinite(started)
        || !Number.isFinite(updated) || ![0, 1].includes(paused) || !Array.isArray(states) || states.length !== 5
        || !(published === null || (Array.isArray(published) && published.length === 5
          && published.every(n => Number.isSafeInteger(n) && n >= 0)))) return null;
      const stars = [];
      const token = value => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 10000);
      for (const state of states) {
        if (!Array.isArray(state) || state.length !== 6) return null;
        const [all, counted, cursor, head, done, lastDate] = state;
        if (!Number.isSafeInteger(all) || !Number.isSafeInteger(counted) || counted < 0 || all < counted
          || !token(cursor) || !token(head) || ![0, 1].includes(done)
          || (all > 0 && (!head || (!done && !cursor)))
          || !(lastDate === null || (typeof lastDate === 'string' && parseDate(lastDate) === lastDate))) return null;
        stars.push({all, counted, cursor, head, lastDate, done: !!done});
      }
      return {day, started, updated, paused: !!paused, published, stars};
    } catch { return null; }
  }

  // The same pure functions are used by the script and the Node tests.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      parseDate, binReviews, bucketRange, reviewPointGroups, isComplete, streamFragments, mergeReviews,
      encodeCache, decodeCache, cacheEvictions, sellerCountStats, requestPool, retryAfterMs,
      retryingRequestPool, validSellerCounts, newSellerScan, sellerPublishedCounts, setSellerPublishedCounts,
      sellerScanTotals, sellerScanComplete, sellerFeedbackPage, scanSellerFeedback, encodeSellerScan, decodeSellerScan,
      newReviewState, collectedReviewStats, matchesReviewCounts, productASIN, compareCollectedProducts, validReviewScan, syncCarouselVisibility,
      jsonScriptField, reviewFamilyFromScript, reviewFamilyFromHTML, createReviewFamilyResolver, validFamilyRows, mergeFamilyRows, mergeCachedHistory
    };
  }
  if (typeof window === 'undefined' || window.top !== window.self) return;

  const reviewRoute = location.pathname.match(/^\/(?:portal\/customer-reviews|product-reviews)\/([A-Z0-9]{10})(?:\/|$)/i);
  if (reviewRoute) {
    const selection = new URLSearchParams(location.hash.slice(1)).get('arh');
    if (selection) showDateRange(reviewRoute[1], selection).catch(error => {
      const message = document.createElement('p'); message.textContent = `Review date filter: ${error.message}`; document.body.prepend(message);
    });
    return;
  }

  const asinFromURL = () => productASIN(location.href, location.origin);
  let currentASIN = null, activeController = null, renderTimer = null;
  let cacheDBPromise = null, cacheWriteQueue = Promise.resolve();
  const cacheLoads = new Map();

  function openCache() {
    if (cacheDBPromise) return cacheDBPromise;
    const opening = new Promise((resolve, reject) => {
      const request = indexedDB.open('amazon-review-history', 2);
      let blocked = false;
      request.onupgradeneeded = ({oldVersion}) => upgradeCache(request, oldVersion);
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Local cache is busy.'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          cacheDBPromise = null;
        };
        resolve(db);
      };
    });
    cacheDBPromise = opening;
    opening.catch(() => { if (cacheDBPromise === opening) cacheDBPromise = null; });
    return opening;
  }

  function upgradeCache(request, oldVersion) {
    const db = request.result;
    const products = oldVersion ? request.transaction.objectStore('products') : db.createObjectStore('products', {keyPath: 'asin'});
    products.createIndex('saved', 'saved');
    const metadata = db.createObjectStore('metadata');
    if (!oldVersion) {
      metadata.put({bytes: 0, count: 0}, 'usage');
      return;
    }
    const existing = products.getAll();
    existing.onsuccess = () => {
      const entries = existing.result.map(entry => ({asin: entry.asin, saved: entry.saved, bytes: entry.data.size}));
      const removed = new Set(cacheEvictions(entries));
      let bytes = 0;
      for (const entry of entries) {
        if (removed.has(entry.asin)) products.delete(entry.asin);
        else bytes += entry.bytes;
      }
      metadata.put({bytes, count: entries.length - removed.size}, 'usage');
    };
  }

  async function readCacheEntry(asin) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const request = db.transaction('products').objectStore('products').get(asin);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function readFamilyIndex() {
    try {
      const entry = await readCacheEntry(FAMILY_INDEX_KEY);
      if (!entry || entry.data.size > MAX_CACHE_BYTES) return [];
      const [version, rows] = await decompressResponse(entry.data).json();
      return version === 2 && validFamilyRows(rows) ? rows : [];
    } catch { return []; }
  }

  let familySaveTimer = null, pendingFamilyRows = [];
  function scheduleFamilyIndexSave(rows) {
    pendingFamilyRows = mergeFamilyRows(pendingFamilyRows, rows);
    if (familySaveTimer !== null) return;
    familySaveTimer = setTimeout(() => {
      familySaveTimer = null;
      const snapshot = pendingFamilyRows; pendingFamilyRows = [];
      cacheWriteQueue = cacheWriteQueue.then(async () => {
        const write = async () => {
          const merged = mergeFamilyRows(await readFamilyIndex(), snapshot);
          const data = await compressJSON([2, merged]);
          await writeCacheEntry({asin: FAMILY_INDEX_KEY, saved: Date.now(), data});
        };
        try {
          if (navigator.locks) await navigator.locks.request('arh-review-family-index', write);
          else await write();
        } catch { /* Missing storage must not interrupt collection. */ }
      });
    }, 200);
  }

  const productFamilies = createReviewFamilyResolver({load: readFamilyIndex, save: scheduleFamilyIndexSave});

  async function decodeCacheEntry(entry) {
    try {
      if (!entry || !Number.isFinite(entry.saved) || entry.data.size > MAX_CACHE_BYTES) return null;
      const decoded = await decodeCache(entry.data);
      return decoded ? {...decoded, saved: entry.saved, bytes: entry.data.size, cacheKey: entry.asin} : null;
    } catch { return null; }
  }

  function loadDecodedEntry(key) {
    if (!cacheLoads.has(key)) {
      const pending = readCacheEntry(key).then(decodeCacheEntry).finally(() => {
        if (cacheLoads.get(key) === pending) cacheLoads.delete(key);
      });
      cacheLoads.set(key, pending);
    }
    return cacheLoads.get(key);
  }

  async function loadCache(asin) {
    try {
      const parent = /^[A-Z0-9]{10}$/.test(asin) ? await productFamilies.lookup(asin) : null;
      const key = parent ? `family:${parent}` : asin;
      if (key === asin) return await loadDecodedEntry(key);
      const [canonical, legacy] = await Promise.all([loadDecodedEntry(key), loadDecodedEntry(asin)]);
      const merged = mergeCachedHistory(legacy, canonical);
      return merged ? {...merged, cacheKey: key, legacyASINs: legacy ? [asin] : []} : null;
    } catch { return null; }
  }

  async function writeCacheEntry(entry, obsolete = []) {
    const db = await openCache();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(['products', 'metadata'], 'readwrite');
      const products = transaction.objectStore('products'), metadata = transaction.objectStore('metadata');
      const invalidatedKeys = new Set([entry.asin, ...obsolete]);
      transaction.oncomplete = () => {
        for (const key of invalidatedKeys) cacheLoads.delete(key);
        resolve();
      };
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
      const usage = metadata.get('usage');
      const replaced = [...invalidatedKeys].map(key => products.get(key));
      const reads = [usage, ...replaced];
      let pendingReads = reads.length;
      function writeAfterReads() {
        pendingReads--;
        if (pendingReads) return;
        // Keep usage and the entries it describes in the same transaction across tabs.
        const previous = usage.result;
        let bytes = previous.bytes + entry.data.size, count = previous.count + 1;
        for (const {result} of replaced) {
          if (!result) continue;
          bytes -= result.data.size;
          count--;
        }
        products.put(entry);
        for (const id of obsolete) if (id !== entry.asin) products.delete(id);
        const overBudget = () => bytes > MAX_CACHE_BYTES || count > MAX_CACHE_PRODUCTS;
        const saveUsage = () => {
          if (bytes !== previous.bytes || count !== previous.count) metadata.put({bytes, count}, 'usage');
        };
        if (!overBudget()) {
          saveUsage();
          return;
        }
        const oldest = products.index('saved').openCursor();
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if (!cursor) {
            saveUsage();
            return;
          }
          const saved = cursor.value;
          cursor.delete();
          invalidatedKeys.add(saved.asin);
          bytes -= saved.data.size;
          count--;
          if (overBudget()) cursor.continue();
          else saveUsage();
        };
      }
      for (const request of reads) request.onsuccess = writeAfterReads;
    });
  }

  function saveCache(target) {
    target.prepareCache?.();
    if (!target.asin || (!target.records.size && target.expected.every(n => n === null) && !target.scan)) return;
    const asin = target.cacheKey || target.asin, saved = Date.now(), expected = [...target.expected];
    const obsolete = [...(target.cacheAliases || [])];
    const savedRecords = target.cached?.records;
    const records = savedRecords?.length ? mergeReviews(savedRecords, target.records.values()) : [...target.records.values()];
    const scan = target.scan ? JSON.parse(JSON.stringify(target.scan)) : null;
    // Serialize snapshots so an older write cannot overwrite a newer one.
    cacheWriteQueue = cacheWriteQueue.then(async () => {
      try {
        const data = await encodeCache(records, expected, scan);
        if (data.size > MAX_CACHE_BYTES) return;
        await writeCacheEntry({asin, saved, data}, obsolete);
        target.savedCache = {saved, bytes: data.size, count: records.length};
        if (state === target) renderCacheInfo();
      } catch { /* Storage failures must not interrupt review collection. */ }
    });
    return cacheWriteQueue;
  }

  function scheduleCacheSave(target) {
    if (target.cacheTimer != null) return;
    target.cacheTimer = setTimeout(() => { target.cacheTimer = null; saveCache(target); }, 2000);
  }

  function flushCacheSave(target) {
    clearTimeout(target.cacheTimer); target.cacheTimer = null;
    return saveCache(target);
  }

  function reviewURL(asin, stars, {sort = 'recent', variant = null, reviewer = 'all_reviews', media = 'all_contents'} = {}) {
    const url = new URL(variant || `/portal/customer-reviews/${asin}`, location.origin);
    if (url.origin !== location.origin || !/^\/(?:portal\/customer-reviews|product-reviews)\/[A-Z0-9]{10}(?:\/|$)/i.test(url.pathname)) {
      throw new Error('Unexpected review URL.');
    }
    url.search = '';
    url.searchParams.set('reviewerType', reviewer);
    url.searchParams.set('filterByStar', STARS[stars - 1]);
    url.searchParams.set('sortBy', sort);
    url.searchParams.set('formatType', variant ? 'current_format' : 'all_formats');
    url.searchParams.set('mediaType', media);
    return url.href;
  }

  const REVIEW_AVERAGE_STYLES = `
    .review-average { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
    .review-average .review-stars { display: block; width: 120px; height: 24px; flex: none; }
    .review-average-source { color: #657282; font-size: 12px; }
  `;

  function reviewAverageMarkup(clipID) {
    const stars = STARS.map((_, i) => `<path transform="translate(${i * 24} 0)" d="M12 2.5 15 8.6 21.7 9.6 16.9 14.3 18 21 12 17.8 6 21 7.1 14.3 2.3 9.6 9 8.6Z"/>`).join('');
    const outline = `<g fill="none" stroke="#de7923" stroke-width="1.3" stroke-linejoin="round">${stars}</g>`;
    const filled = `<g fill="#de7923" stroke="#de7923" stroke-width="1.3" stroke-linejoin="round" clip-path="url(#${clipID})">${stars}</g>`;
    return `<div class="review-average" role="group" aria-label="Average rating from collected reviews" hidden>
      <svg class="review-stars" viewBox="0 0 120 24" aria-hidden="true">
        <defs><clipPath id="${clipID}"><rect class="review-average-fill" x="0" y="0" width="0" height="24"/></clipPath></defs>
        ${outline}${filled}
      </svg>
      <strong class="review-average-value"></strong><span class="review-average-source"></span>
    </div>`;
  }

  const reviewAverageElements = new WeakMap();
  function renderReviewAverage(scope, {mean, count, running, complete, progress}, compact = false) {
    if (!reviewAverageElements.has(scope)) reviewAverageElements.set(scope, {
      average: scope.querySelector('.review-average'), value: scope.querySelector('.review-average-value'),
      fill: scope.querySelector('.review-average-fill'), source: scope.querySelector('.review-average-source')
    });
    const {average, value, fill, source} = reviewAverageElements.get(scope);
    let phase = '';
    if (running) phase = progress ? ` · ${progress}` : ' · updating';
    else if (!complete) phase = ' · partial';
    const hidden = mean === null, width = hidden ? '0' : String(mean * 24);
    const rating = hidden ? '' : compact ? `Collected: ${mean.toFixed(2)}` : `${mean.toFixed(2)} out of 5`;
    const description = compact
      ? `${count.toLocaleString()} review${count === 1 ? '' : 's'}${phase}`
      : `from ${count.toLocaleString()} collected review${count === 1 ? '' : 's'}${phase}`;
    if (average.hidden !== hidden) average.hidden = hidden;
    if (value.textContent !== rating) value.textContent = rating;
    if (fill.getAttribute('width') !== width) fill.setAttribute('width', width);
    if (source.textContent !== description) source.textContent = description;
  }

  let inlineAverageView = null, reviewAverageData = null;

  function makeInlineAverageView() {
    const host = document.createElement('div'); host.id = 'amazon-collected-review-average';
    host.dataset.version = VERSION;
    host.title = 'Average of the collected, dated reviews shown in Review history.';
    const root = host.attachShadow({mode: 'open'});
    root.innerHTML = `<style>
      :host { all: initial; display: block; margin: 6px 0; color: #202a35; font: 13px/1.45 system-ui, sans-serif; }
      [hidden] { display: none !important; } ${REVIEW_AVERAGE_STYLES}
      .review-average { margin-top: 0; gap: 6px; } .review-average .review-stars { width: 100px; height: 20px; }
    </style>${reviewAverageMarkup('arh-inline-average-clip')}`;
    return {host, root, renderedData: null};
  }

  function updateInlineReviewAverage(asin) {
    if (!asin || reviewAverageData?.asin !== asin || reviewAverageData.mean === null) { inlineAverageView?.host.remove(); return; }
    const rating = document.querySelector('#averageCustomerReviews_feature_div, #averageCustomerReviews');
    if (!rating) { inlineAverageView?.host.remove(); return; }
    // Keep Amazon's adjacent "Search this page" control on the official rating row.
    const anchor = rating.nextElementSibling?.id === 'ask_feature_div' ? rating.nextElementSibling : rating;
    inlineAverageView ||= makeInlineAverageView();
    const {host, root} = inlineAverageView;
    if (anchor.nextElementSibling !== host) anchor.after(host);
    if (inlineAverageView.renderedData !== reviewAverageData) {
      renderReviewAverage(root, reviewAverageData); inlineAverageView.renderedData = reviewAverageData;
    }
  }

  const PRODUCT_CARD_SELECTOR = '[data-component-type="s-search-result"], .a-carousel-card, .p13n-intuition-product-faceout__top-container, li';
  const PRODUCT_RATING_SELECTOR = '.a-icon-star-small, .a-icon-star-mini, .a-icon-star';
  const PRODUCT_LINK_SELECTOR = 'a[href*="/dp/"], a[href*="/gp/product/"], a[href*="/gp/aw/d/"], a[href*="/sspa/click"]';
  const PRODUCT_LINK_IMAGE_SELECTOR = PRODUCT_LINK_SELECTOR.split(', ').map(selector => `${selector} img`).join(', ');
  const PRODUCT_DISCOVERY_SELECTOR = `${PRODUCT_RATING_SELECTOR}, img.s-image, ${PRODUCT_LINK_IMAGE_SELECTOR}`;

  function productCard(icon) {
    const card = icon.closest(PRODUCT_CARD_SELECTOR);
    if (!card) return null;
    const id = card.getAttribute('data-asin');
    let asin = /^[A-Z0-9]{10}$/i.test(id || '') ? id.toUpperCase() : productASIN(icon.closest('a[href]')?.getAttribute('href'), location.origin);
    if (!asin) {
      const link = card.querySelector(PRODUCT_LINK_SELECTOR);
      asin = productASIN(link?.getAttribute('href'), location.origin);
    }
    const rating = icon.tagName === 'IMG' ? card.querySelector(PRODUCT_RATING_SELECTOR) : icon;
    const title = !rating && [...card.querySelectorAll(PRODUCT_LINK_SELECTOR)]
      .find(link => link.textContent.trim() && productASIN(link.getAttribute('href'), location.origin) === asin);
    let row = (rating || title)?.closest('.a-row, .a-section');
    if (!rating && (!row || row === card)) row = title;
    return asin && row && row !== card && card.contains(row) ? {card, row, asin} : null;
  }

  function productCardImage(card, asin) {
    return card.querySelector('img.s-image') || [...card.querySelectorAll(PRODUCT_LINK_IMAGE_SELECTOR)]
      .find(image => productASIN(image.closest('a[href]')?.getAttribute('href'), location.origin) === asin)
      || card.querySelector('.image img, img');
  }

  function syncCarouselVisibility(parent) {
    const viewport = parent.closest('.a-carousel-viewport');
    if (!viewport) return null;
    const bounds = viewport.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return viewport;
    // Read every card's geometry before changing styles or accessibility flags.
    const cards = [];
    for (const card of parent.children) {
      if (card.matches('.a-carousel-card')) cards.push({card, rect: card.getBoundingClientRect()});
    }
    let position = 0, tallest = 0;
    for (const {card, rect} of cards) {
      const visible = rect.width > 0 && rect.height > 0 && rect.right > bounds.left && rect.left < bounds.right;
      const visibility = visible ? 'visible' : 'hidden';
      const hidden = String(!visible), index = String(++position);
      // Amazon leaves these flags attached to the card's old carousel position.
      if (card.style.visibility !== visibility) card.style.visibility = visibility;
      if (card.getAttribute('aria-hidden') !== hidden) card.setAttribute('aria-hidden', hidden);
      if (card.getAttribute('aria-posinset') !== index) card.setAttribute('aria-posinset', index);
      if (visible) tallest = Math.max(tallest, rect.height);
    }
    // The tallest card may also have moved in from an originally hidden slot.
    const height = Math.ceil(tallest);
    if (height > 0 && Math.abs(bounds.height - height) > 1) viewport.style.height = `${height}px`;
    return viewport;
  }

  function startListingRatings() {
    const jobs = new Map(), views = new Map(), imageViews = new Map();
    let pauseMessage = '';
    const requests = retryingRequestPool(MAX_CARD_REQUESTS, {pauseOnChallenge: true, onChange: state => {
      if (pauseMessage === state.message) return;
      pauseMessage = state.message;
      for (const job of new Set(jobs.values())) if (job.controller) scheduleJobRender(job);
    }});
    const cacheReads = requestPool(3), originalOrder = new WeakMap(), scrollAnchors = new WeakMap();
    const carouselParents = new Set();
    let carouselFrame = null;
    let scanTimer = null, sortTimer = null, sortControl = null, sortMode = 'amazon', nextOrder = 0, sortGeneration = 0;
    let collectionOrder = 0;
    const visible = job => {
      for (const view of job.views) if (view.visible && view.card.isConnected) return true;
      return false;
    };
    const isCarouselNode = node => carouselParents.has(node) || carouselParents.has(node.parentElement);
    const isCarouselViewport = node => [...carouselParents].some(parent => parent.parentElement === node);

    function sortableItem(view) {
      const carousel = view.card.closest('.a-carousel-card');
      if (carousel) return carousel.closest('.intent-content') ? carousel : null;
      return view.card.closest('.p13n-intuition-product-grid__grid-item, [data-component-type="s-search-result"]') || view.card;
    }

    function sortGroups() {
      const groups = new Map();
      for (const view of views.values()) {
        const node = sortableItem(view), parent = node?.parentElement;
        if (!parent || !node.isConnected || !node.getClientRects().length) continue;
        if (!originalOrder.has(node)) originalOrder.set(node, nextOrder++);
        if (!groups.has(parent)) groups.set(parent, new Map());
        groups.get(parent).set(node, {node, index: originalOrder.get(node), data: view.job.sortData, attempted: view.job.done});
      }
      return groups;
    }

    function applySort() {
      sortTimer = null;
      for (const [parent, entries] of sortGroups()) {
        if (!scrollAnchors.has(parent)) scrollAnchors.set(parent, parent.style.overflowAnchor);
        parent.style.overflowAnchor = sortMode === 'amazon' ? scrollAnchors.get(parent) : 'none';
        const sorted = [...entries.values()].sort((a, b) => compareCollectedProducts(a, b, sortMode));
        let index = 0;
        // Replace product slots only; headings and other modules keep their positions.
        const desired = [...parent.children].map(node => entries.has(node) ? sorted[index++].node : node);
        for (let i = 0; i < desired.length; i++) {
          if (parent.children[i] === desired[i]) continue;
          // Keep Amazon's card state intact instead of disconnecting its subtree.
          if (typeof parent.moveBefore === 'function') parent.moveBefore(desired[i], parent.children[i]);
          else parent.insertBefore(desired[i], parent.children[i]);
        }
        if (syncCarouselVisibility(parent) && sortMode !== 'amazon') carouselParents.add(parent);
        else carouselParents.delete(parent);
      }
    }

    function scheduleCarouselVisibility() {
      if (carouselFrame !== null || !carouselParents.size) return;
      carouselFrame = requestAnimationFrame(() => {
        carouselFrame = null;
        for (const parent of carouselParents) {
          if (!parent.isConnected) carouselParents.delete(parent);
          else syncCarouselVisibility(parent);
        }
      });
    }

    function scheduleSort(delay = 200) {
      if (sortMode !== 'amazon' && sortTimer === null) sortTimer = setTimeout(applySort, delay);
    }

    function useCachedSortData(job, cached) {
      job.cacheChecked = true;
      if (!cached) return;
      const counts = ratingCounts(cached.records);
      const {mean} = sellerCountStats(counts);
      const count = cached.records.length;
      const complete = matchesReviewCounts(counts, cached.expected);
      job.sortData = {mean, count, running: false, complete, knownEmpty: complete && !count};
      if (!job.target && !job.done) job.data = job.sortData;
    }

    function loadJobCache(job, priority = false) {
      if (!job.cachePromise) {
        job.cacheTask = () => {
          job.cacheTask = null;
          if (job.done || (!job.target && !job.views.size)) return;
          return loadCache(job.asin);
        };
        job.cachePromise = cacheReads(job.cacheTask).then(async cached => {
          const parent = job.target ? null : await productFamilies.lookup(job.asin, true);
          if (job.done || job.redirected) return;
          if (job.target) {
            job.target.cached = mergeCachedHistory(job.target.cached, cached);
            job.cacheChecked = true;
          } else {
            useCachedSortData(job, cached);
            if (parent && !await joinFamily(job, parent, cached)) return;
          }
          renderJob(job);
        }).finally(() => { job.cachePromise = null; });
      }
      if (priority && job.cacheTask) cacheReads.promote(job.cacheTask);
      return job.cachePromise;
    }

    function readPriorityCache(asin) {
      const read = () => loadCache(asin);
      const pending = cacheReads(read);
      cacheReads.promote(read);
      return pending;
    }

    async function refreshSort() {
      const generation = ++sortGeneration;
      clearTimeout(sortTimer); sortTimer = null;
      if (sortMode === 'amazon') { applySort(); return; }
      const products = new Set([...views.values()].filter(view => sortableItem(view)?.getClientRects().length).map(view => view.job));
      await Promise.all([...products].map(job => {
        if (job.cacheChecked || job.done) return;
        return loadJobCache(job, visible(job));
      }));
      if (generation === sortGeneration) applySort();
    }

    function makeSortControl(inline) {
      const host = document.createElement('div');
      host.id = 'amazon-collected-review-sort';
      host.dataset.version = VERSION;
      host.dataset.inline = String(inline);
      const wrapper = inline ? document.createElement('li') : host;
      if (inline) {
        wrapper.className = 'p13n-intuition-attribute-bar__amazonElementPillListItem';
        wrapper.append(host);
      }
      const root = host.attachShadow({mode: 'open'});
      root.innerHTML = `<style>
          :host { all: initial; display: inline-flex; align-items: center; vertical-align: middle; }
          :host([data-inline="true"]) { margin-left: 6px; }
          select { box-sizing: border-box; max-width: 100%; min-height: 30px; padding: 4px 8px; border: 1px solid #888c8c;
            border-radius: 8px; color: #0f1111; background: #fff; font: 14px/1.3 system-ui, sans-serif; cursor: pointer; }
          select:focus-visible { outline: 2px solid #007185; outline-offset: 2px; }
        </style><select aria-label="Sort collected ratings" title="Uncollected products first. Sorts using collected results.">
          <option value="amazon">Amazon order</option><option value="score">Collected score: high to low</option>
          <option value="count">Collected reviews: most first</option>
        </select>`;
      const select = root.querySelector('select');
      select.value = sortMode;
      select.addEventListener('change', () => {
        sortMode = select.value;
        refreshSort();
      });
      return wrapper;
    }

    function mountSortControl() {
      const bar = [...document.querySelectorAll('.p13n-intuition-attribute-bar__listContainer')].find(node => node.getClientRects().length);
      const tabs = document.querySelector('#intent-tabs');
      const tabAnchor = tabs?.closest('#intent-switcher') || tabs?.closest('.intent-tabs-wrapper') || tabs;
      const content = document.querySelector('#intent-content-wrapper');
      const firstGroup = !bar && !tabAnchor ? sortGroups().keys().next().value : null;
      if (!bar && !tabAnchor && !firstGroup) return;
      const tag = bar ? 'li' : 'div';
      if (sortControl?.localName !== tag) {
        sortControl?.remove();
        sortControl = makeSortControl(!!bar);
      }
      if (bar) {
        if (sortControl.parentElement !== bar) bar.append(sortControl);
      } else if (content) {
        if (content.previousElementSibling !== sortControl) content.before(sortControl);
      } else if (tabAnchor) {
        if (tabAnchor.nextElementSibling !== sortControl) tabAnchor.after(sortControl);
      } else if (firstGroup.previousElementSibling !== sortControl) firstGroup.before(sortControl);
    }

    function cardSummary(target, savedSummary) {
      const {cached} = target;
      // Keep the saved summary while its full snapshot is loading.
      if (cached === undefined && savedSummary) return {...savedSummary, running: target.running, complete: false};
      const {mean, count, running, complete} = collectedReviewStats(target, false);
      const knownEmpty = !count && (complete || !!cached && isComplete(cached.records, cached.expected));
      return {mean, count, running, complete, knownEmpty};
    }

    function renderJob(job) {
      if (job.target) {
        job.data = cardSummary(job.target, job.data);
        job.error = job.target.issues[0] || '';
      }
      const data = job.data || {mean: null, count: 0, running: false, complete: false};
      if (job.sortData?.mean !== data.mean || job.sortData?.count !== data.count || job.sortData?.complete !== data.complete
        || job.sortData?.knownEmpty !== data.knownEmpty) {
        job.sortData = data;
        scheduleSort(1000);
      }
      const collecting = !!job.controller;
      const paused = collecting && requests.state?.paused;
      const disabled = collecting && !paused;
      const hasResults = !!data.count || data.knownEmpty || data.complete;
      const firstCollection = !collecting && !job.done && !hasResults;
      let label = 'Collect reviews';
      if (paused) label = 'Resume review collection';
      else if (collecting) label = 'Collecting reviews';
      else if (job.error) label = 'Retry review collection';
      else if (hasResults) label = 'Refresh collected reviews';
      let glyph = '↻';
      if (firstCollection) glyph = '★';
      else if (disabled) glyph = '…';
      for (const view of job.views) {
        const {button, actionIcon} = view;
        button.disabled = disabled;
        button.title = label;
        button.setAttribute('aria-label', label);
        actionIcon.className = firstCollection ? 'review-bubble' : '';
        actionIcon.textContent = glyph;
        if (!view.visible) continue;
        const {host, root} = view;
        host.hidden = !(hasResults || collecting || job.done);
        renderReviewAverage(root, data, true);
        const status = root.querySelector('.card-status');
        status.hidden = data.mean !== null;
        if (data.knownEmpty) status.textContent = data.running ? '0 collected reviews · updating' : '0 collected reviews';
        else if (collecting) status.textContent = 'Collected rating: loading…';
        else if (data.complete) status.textContent = 'No dated reviews available';
        else status.textContent = 'Collected rating unavailable';
        const message = root.querySelector('.card-message');
        message.hidden = !paused && !job.error;
        message.textContent = paused ? requests.state.message : job.error || '';
        root.querySelector('.card-reviews').hidden = message.hidden;
        host.title = job.error || 'Average of collected dated written reviews. Rating-only submissions are not included.';
        host.dataset.count = data.count;
        host.dataset.complete = data.complete;
        host.dataset.running = data.running;
        host.dataset.requests = job.target?.requests || job.requests || 0;
        host.dataset.collector = job.asin;
        host.dataset.family = job.family || '';
      }
      if ([...job.views].some(view => carouselParents.has(sortableItem(view)?.parentElement))) scheduleCarouselVisibility();
    }

    function scheduleJobRender(job) {
      if (job.renderTimer !== null) return;
      job.renderTimer = setTimeout(() => { job.renderTimer = null; renderJob(job); }, 200);
    }

    function forgetJob(job) {
      for (const [key, value] of jobs) if (value === job) jobs.delete(key);
    }

    async function joinFamily(job, parent, cached = job.target?.cached) {
      const key = parent ? `family:${parent}` : job.asin;
      const shared = jobs.get(key);
      const target = job.target;
      if (target) {
        job.family = parent;
        target.cacheKey = key;
      }
      if (!shared || shared === job) {
        if (target) jobs.set(key, job);
        return true;
      }
      if (shared.saving) await shared.saving;
      if (job.redirected || job.target !== target) return false;
      let canonical;
      if (!shared.target && (cached?.legacyASINs?.length || cached?.cacheKey === job.asin)) {
        canonical = await readPriorityCache(key);
        if (job.redirected || job.target !== target) return false;
      }
      const sharedTarget = shared.target;
      if (sharedTarget) {
        sharedTarget.cached = mergeCachedHistory(sharedTarget.cached, cached);
        for (const [id, record] of target?.records || []) sharedTarget.records.set(id, record);
        sharedTarget.cacheAliases.add(job.asin);
        sharedTarget.requests += target?.requests || 0;
      } else if (canonical) {
        // A complete fresh scan replaces legacy snapshots, including removed reviews.
        const migration = newReviewState(job.asin);
        migration.cacheKey = key;
        migration.cached = shared.data?.complete ? canonical : mergeCachedHistory(canonical, cached);
        migration.expected = [...canonical.expected];
        saveCache(migration);
        if (!shared.data?.complete) {
          const {mean, total} = sellerCountStats(ratingCounts(migration.cached.records));
          shared.data = {mean, count: total, running: false, complete: false};
        }
      }
      if (!sharedTarget) shared.requests = (shared.requests || 0) + (target?.requests || 0);
      for (const view of job.views) {
        view.job = shared;
        shared.views.add(view);
      }
      job.views.clear();
      jobs.set(job.asin, shared);
      job.redirected = true;
      if (target && !shared.controller && job.requestedAt > shared.finishedAt) collectCard(shared);
      else renderJob(shared);
      return false;
    }

    async function collectCard(job) {
      const controller = new AbortController(), target = newReviewState(job.asin);
      job.requestedAt = ++collectionOrder;
      job.done = false; job.error = '';
      job.controller = controller; job.target = target;
      renderJob(job);
      try {
        await loadJobCache(job, true);
        controller.signal.throwIfAborted();
        const client = reviewClient(controller.signal, () => target.requests++, requests);
        const family = await productFamilies.resolve(job.asin,
          async asin => client.request(`/dp/${asin}`, {}, html => {
            const doc = client.parseHTML(html);
            checkResponse(doc);
            for (const record of readReviews(doc).records) target.records.set(record.id, record);
            return reviewFamilyFromHTML(html, asin);
          }), controller.signal);
        controller.signal.throwIfAborted();
        const key = family ? `family:${family.parent}` : job.asin;
        if (family && target.cached?.cacheKey !== key) {
          const cached = await readPriorityCache(job.asin);
          if (target.cached?.cacheKey?.startsWith('family:') && target.cached.cacheKey !== key) target.cached = cached;
          else target.cached = mergeCachedHistory(target.cached, cached);
        }
        controller.signal.throwIfAborted();
        if (!await joinFamily(job, family?.parent || null)) return;
        for (const asin of family ? [...family.asins, family.parent] : []) {
          const sibling = jobs.get(asin);
          if (!sibling || sibling === job || sibling.target || sibling.done) continue;
          sibling.cacheChecked = false;
          if (visible(sibling)) loadJobCache(sibling, true);
        }
        renderJob(job);
        await collect(target, controller.signal, {runRequest: requests, selectorVariants: new Set(family?.asins || []),
          onUpdate: () => scheduleJobRender(job)});
        if (matchesReviewCounts(target.records.counts, target.expected)) {
          target.issues = []; target.cached = null;
        }
      } catch (error) {
        if (!controller.signal.aborted) target.issues.push(error.message);
      } finally {
        clearTimeout(job.renderTimer); job.renderTimer = null;
        if (!job.redirected) {
          target.running = false;
          job.done = !controller.signal.aborted;
          job.finishedAt = collectionOrder;
          job.saving = flushCacheSave(target);
          await job.saving;
          job.saving = null;
          job.controller = null;
          renderJob(job);
          scheduleSort();
          job.requests = target.requests;
          job.target = null;
          if (!job.views.size && !job.done) forgetJob(job);
          else syncJob(job);
        } else { job.target = null; job.controller = null; }
      }
    }

    function syncJob(job) {
      if (!visible(job)) return;
      renderJob(job);
      if (!job.controller && !job.done && !job.cacheChecked) loadJobCache(job, true);
    }

    const observer = new IntersectionObserver(entries => {
      const changed = new Set();
      for (const entry of entries) {
        const view = views.get(entry.target);
        if (!view) continue;
        view.visible = entry.isIntersecting && entry.intersectionRatio > 0;
        changed.add(view.job);
      }
      for (const job of changed) syncJob(job);
    });

    function positionAction({card, image, action}) {
      if (!image) return;
      const picture = image.getBoundingClientRect(), bounds = card.getBoundingClientRect();
      action.hidden = !picture.width || !picture.height;
      action.style.left = `${picture.right - bounds.left - card.clientLeft}px`;
      action.style.top = `${picture.bottom - bounds.top - card.clientTop}px`;
    }

    const actionSizes = new ResizeObserver(entries => {
      const changed = new Set(entries.map(({target}) => imageViews.get(target) || views.get(target)));
      for (const view of changed) if (view) positionAction(view);
    });

    function unobserveActionImage(image) {
      if (!image) return;
      actionSizes.unobserve(image);
      imageViews.delete(image);
    }

    function updateActionImage(view) {
      const image = productCardImage(view.card, view.asin);
      if (image !== view.image) {
        unobserveActionImage(view.image);
        view.image = image;
        if (image) {
          imageViews.set(image, view);
          actionSizes.observe(image);
        } else {
          view.action.hidden = true;
        }
      }
      positionAction(view);
    }

    function removeView(view) {
      observer.unobserve(view.card);
      actionSizes.unobserve(view.card);
      unobserveActionImage(view.image);
      view.action.remove();
      if (view.originalPosition !== null && view.card.style.position === 'relative') view.card.style.position = view.originalPosition;
      view.host.remove(); views.delete(view.card); view.job.views.delete(view);
      syncJob(view.job);
      if (!view.job.views.size && !view.job.controller && !view.job.done) forgetJob(view.job);
    }

    function makeCardView({card, row, asin}, icon, job) {
      const host = document.createElement('div'); host.className = 'arh-card-average'; host.hidden = true;
      host.dataset.version = VERSION; host.dataset.asin = asin;
      const root = host.attachShadow({mode: 'open'});
      root.innerHTML = `<style>
        :host { all: initial; display: block; margin: 4px 0 6px; color: #202a35; font: 12px/1.35 system-ui, sans-serif; }
        :host([hidden]), [hidden] { display: none !important; } ${REVIEW_AVERAGE_STYLES}
        .review-average { margin: 0; gap: 3px 6px; } .review-average .review-stars { width: 80px; height: 16px; }
        .review-average-source { flex-basis: 100%; color: #202a35; font-weight: 700; }
        .card-status { color: #657282; } .card-message { display: block; color: #8c3b12; margin-top: 3px; }
        .card-reviews { color: #007185; }
      </style>${reviewAverageMarkup('arh-card-average-clip')}<span class="card-status"></span>
        <span class="card-message" role="status" hidden></span>
        <a class="card-reviews" target="_blank" rel="noopener" hidden>Open reviews</a>`;
      root.querySelector('.card-reviews').href = `${location.origin}/portal/customer-reviews/${asin}`;
      const action = document.createElement('div'); action.className = 'arh-card-action'; action.hidden = true;
      const actionRoot = action.attachShadow({mode: 'open'});
      actionRoot.innerHTML = `<style>
        :host { position: absolute; z-index: 2; transform: translate(-100%, -100%); margin: -4px 0 0 -4px; }
        :host([hidden]) { display: none; }
        button { --button-background: #fff; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border-radius: 50%;
          color: #172d41; background: var(--button-background); border: 1px solid #718494; box-shadow: 0 1px 3px #172d4140;
          font: 700 17px/1 system-ui, sans-serif; cursor: pointer; }
        button:hover { --button-background: #edf6ff; }
        button:focus-visible { outline: 2px solid #005ea8; outline-offset: 2px; }
        button:disabled { cursor: wait; }
        .review-bubble { position: relative; display: grid; place-items: center; box-sizing: border-box;
          width: 17px; height: 13px; margin-top: -2px; border: 1px solid currentColor; border-radius: 4px; font-size: 10px; }
        .review-bubble::after { content: ''; position: absolute; left: 3px; bottom: -3px; width: 4px; height: 4px;
          border-right: 1px solid currentColor; border-bottom: 1px solid currentColor;
          background: var(--button-background); transform: rotate(45deg); }
      </style><button type="button"><span aria-hidden="true"></span></button>`;
      const button = actionRoot.querySelector('button'), actionIcon = actionRoot.querySelector('span');
      const originalPosition = getComputedStyle(card).position === 'static' ? card.style.position : null;
      if (originalPosition !== null) card.style.position = 'relative';
      const view = {asin, card, row, icon, host, root, action, button, actionIcon, originalPosition, job, visible: false};
      button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        if (view.job.controller) {
          if (requests.state?.paused) { requests.resume(); renderJob(view.job); }
        } else collectCard(view.job);
      });
      return view;
    }

    function scan() {
      scanTimer = null;
      for (const view of views.values()) {
        const found = view.icon.isConnected && productCard(view.icon);
        if (!view.card.isConnected || !found || found.asin !== view.asin || found.card !== view.card) {
          removeView(view);
          continue;
        }
        view.row = found.row;
        if (view.row.nextElementSibling !== view.host) view.row.after(view.host);
        if (view.action.parentElement !== view.card) view.card.append(view.action);
        updateActionImage(view);
      }
      for (const icon of document.querySelectorAll(PRODUCT_DISCOVERY_SELECTOR)) {
        const found = productCard(icon);
        if (!found || views.has(found.card)) continue;
        const {card, row, asin} = found;
        productFamilies.register(asin);
        let job = jobs.get(asin);
        if (!job) {
          job = {asin, views: new Set(), controller: null, target: null, data: null,
            done: false, renderTimer: null};
          jobs.set(asin, job);
        }
        const view = makeCardView(found, icon, job);
        views.set(card, view);
        job.views.add(view);
        row.after(view.host);
        card.append(view.action);
        renderJob(job);
        updateActionImage(view);
        actionSizes.observe(card);
        observer.observe(card);
      }
      mountSortControl();
      if (sortMode !== 'amazon') refreshSort();
    }

    const mutations = new MutationObserver(records => {
      if (records.some(({target}) => isCarouselNode(target) || isCarouselViewport(target))) scheduleCarouselVisibility();
      if (scanTimer !== null) return;
      const relevant = records.some(record => {
        if (record.type === 'attributes') {
          if (['style', 'aria-hidden'].includes(record.attributeName)) return false;
          return record.target.closest(PRODUCT_CARD_SELECTOR) || record.target.closest('[role="tablist"]');
        }
        return [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1
          && !node.matches('.arh-card-average, .arh-card-action') && (node.matches(PRODUCT_CARD_SELECTOR)
            || node.matches(`${PRODUCT_DISCOVERY_SELECTOR}, img`) || node.querySelector(PRODUCT_DISCOVERY_SELECTOR)));
      });
      if (relevant) scanTimer = setTimeout(scan, 150);
    });
    mutations.observe(document.body, {childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-asin', 'href', 'aria-selected', 'style', 'aria-hidden']});
    window.addEventListener('resize', scheduleCarouselVisibility, {passive: true});
    document.addEventListener('scroll', event => {
      if (isCarouselViewport(event.target)) scheduleCarouselVisibility();
    }, {capture: true, passive: true});
    document.addEventListener('transitionend', event => {
      if (isCarouselNode(event.target)) scheduleCarouselVisibility();
    }, {capture: true, passive: true});
    scan();
  }

  const host = document.createElement('div');
  host.id = 'amazon-review-history';
  host.dataset.version = VERSION;
  const root = host.attachShadow({mode: 'open'});
  root.innerHTML = `
    <style>
      :host { all: initial; position: fixed; bottom: 20px; right: 20px; z-index: 2147483600; color: #202a35; font: 13px/1.45 system-ui, sans-serif; }
      * { box-sizing: border-box; } [hidden] { display: none !important; }
      .panel { width: min(var(--panel-width, 850px), calc(100vw - 32px)); max-height: calc(100dvh - 40px); overflow: auto; background: #fff; border: 1px solid #cbd3db; border-radius: 14px; box-shadow: 0 12px 50px #15233236; }
      .resize-handle { position: absolute; left: -6px; top: 8px; bottom: 8px; width: 12px; cursor: ew-resize; touch-action: none; user-select: none; }
      .resize-handle::after { content: ''; position: absolute; left: 5px; top: 25%; bottom: 25%; width: 3px; border-radius: 2px; }
      .resize-handle:hover::after, .resize-handle:focus-visible::after, .resize-handle.resizing::after { background: #8392a3; }
      .resize-handle:focus-visible { outline: 2px solid #347ad4; }
      header { display: flex; align-items: start; justify-content: space-between; gap: 12px; padding: 18px 20px 10px; }
      h2 { margin: 0; font-size: 18px; font-weight: 650; } .status { color: #536273; margin-top: 4px; } .cache-note { color: #657282; font-size: 12px; margin-top: 3px; }
      ${REVIEW_AVERAGE_STYLES}
      .controls { padding: 0 20px 8px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
      label { display: flex; align-items: center; gap: 5px; } button, select { font: inherit; color: inherit; border: 1px solid #cbd3db; background: #fff; border-radius: 6px; padding: 5px 9px; cursor: pointer; }
      button:hover { background: #f0f5f8; } button:disabled { opacity: .5; cursor: default; } button:focus-visible, select:focus-visible { outline: 2px solid #347ad4; outline-offset: 2px; }
      .legend { padding: 4px 20px; display: flex; gap: 15px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
      .legend span::before { content: ''; display: inline-block; width: 16px; height: 3px; background: var(--color); vertical-align: middle; margin-right: 5px; }
      .chart { position: relative; margin: 0 9px; min-height: 160px; } svg { display: block; width: 100%; height: auto; } .empty { padding: 70px 15px; text-align: center; color: #647285; }
      .tooltip { pointer-events: none; position: absolute; left: 68px; top: 14px; padding: 9px 12px; border: 1px solid #cad2dc; border-radius: 7px; background: #fffffff5; box-shadow: 0 3px 10px #0002; font-variant-numeric: tabular-nums; }
      .tooltip div { display: grid; grid-template-columns: 2.5em 3.5em 3.5em; gap: 6px; text-align: right; }
      .tooltip div span:first-child { text-align: left; }
      .tooltip b { display: block; margin-bottom: 3px; }
      .tooltip .tooltip-head { color: #657282; font-size: 11px; }
      .chart-point { cursor: pointer; }
      .chart-point:hover .point-hit, .chart-point:focus-visible .point-hit { stroke: #263442; stroke-width: 1.2; }
      .period-reviews { display: flex; align-items: center; gap: 7px 14px; flex-wrap: wrap; margin: 0 20px 8px;
        padding: 8px 10px; border: 1px solid #d6e0e8; border-radius: 6px; background: #f5f9fc; }
      .period-reviews button { margin-left: auto; }
      .coverage { margin-top: 6px; } .coverage summary { cursor: pointer; } .coverage table { border-collapse: collapse; margin: 5px 0; } .coverage td, .coverage th { padding: 2px 15px 2px 0; text-align: right; }
      footer { padding: 6px 20px 16px; color: #657282; font-size: 12px; } .warning { color: #a04410; margin-bottom: 5px; } a { color: #17679a; }
      .launcher { border-radius: 22px; padding: 10px 16px; box-shadow: 0 3px 16px #15233230; background: white; }
      .launcher.ready { box-shadow: 0 0 0 3px #003b80, 0 3px 16px #15233230; }
      @media (max-width: 540px) { :host { right: 8px; bottom: 8px; } header { padding: 12px; } .controls, .legend { padding-left: 12px; padding-right: 12px; } .legend { gap: 8px; } }
    </style>
    <section id="review-panel" class="panel" aria-label="Review ratings over time" hidden>
      <header><div><h2>Review ratings over time</h2>
        ${reviewAverageMarkup('arh-panel-average-clip')}
        <div class="status" role="status" aria-live="polite">Collecting dated reviews…</div><div class="cache-note" hidden></div></div><button class="minimize" aria-label="Minimize review chart">−</button></header>
      <div class="controls">
        <label>Group <select class="group" aria-label="Group reviews by"><option value="auto">Auto</option><option value="day">Day</option><option value="week">Week</option><option value="month">Month</option></select></label>
        <label>Y axis <select class="scale" aria-label="Count scale"><option value="log">Log (1 + count)</option><option value="linear">Linear</option></select></label>
        <button class="refresh">Stop</button><button class="resume" hidden>Resume collection</button><button class="export" disabled>Export CSV</button>
      </div>
      <div class="legend" aria-label="Rating counts"></div>
      <div class="chart"><div class="empty">Loading review history…</div></div>
      <div class="period-reviews" role="group" aria-label="Reviews for selected period" hidden></div>
      <footer><div class="warning" hidden></div><span class="detail"></span> Dated written reviews only. Select a point or date to see reviews added in that period. <a class="reviews-link" target="_blank" rel="noopener">All reviews</a><details class="coverage"><summary>Collection coverage</summary><div class="coverage-body"></div><div class="cache-detail"></div></details></footer>
    </section><div class="resize-handle" role="separator" tabindex="0" aria-label="Resize review history" aria-orientation="vertical" aria-controls="review-panel" aria-valuemin="360" aria-valuemax="850" aria-valuenow="850" title="Drag to resize; use Left and Right arrow keys when focused" hidden></div><button class="launcher">Review history</button>`;

  const $ = selector => root.querySelector(selector);
  let state = {...newReviewState(null), running: false, started: 0};
  let chartData = null, binnedHistory = null;
  const productRequests = retryingRequestPool(MAX_CONCURRENT_REQUESTS, {pauseOnChallenge: true, onChange: scheduleRender});

  function svgElement(name, attributes = {}, text = '') {
    const element = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    if (text) element.textContent = text;
    return element;
  }

  function render() {
    const visible = !$('.panel').hidden;
    const {records, counts, mean, count, complete, checked, added} = collectedReviewStats(state, visible);
    const known = state.expected.every(n => n !== null);
    const total = known ? state.expected.reduce((a, b) => a + b, 0) : null;
    const seconds = (((state.finished || performance.now()) - state.started) / 1000).toFixed(1);
    let phase = 'Partial';
    if (state.running) {
      if (productRequests.state.paused) phase = 'Paused';
      else if (state.resumed) phase = 'Resuming';
      else phase = state.cached ? 'Updating' : 'Collecting';
    } else if (complete) phase = 'Complete';
    const progress = state.cached ? `${checked} checked · +${added} new` : '';
    $('.status').textContent = `${phase}: ${count}${total !== null ? ` / ${total}` : ''} dated reviews${state.running ? '' : ` · ${seconds}s`}${progress ? ` · ${progress}` : ''}`;
    $('.refresh').textContent = state.running ? 'Stop' : 'Refresh';
    $('.resume').hidden = !productRequests.state.paused;
    $('.export').disabled = !count;
    $('.launcher').textContent = `Review history · ${count}${complete ? ' ✓' : ''}`;
    $('.launcher').classList.toggle('ready', complete || (count > 0 && (!state.running || !!state.cached)));
    reviewAverageData = {asin: state.asin, mean, count, running: state.running, complete,
      progress: state.running && state.cached ? `rechecking · ${progress}` : ''};
    renderReviewAverage(root, reviewAverageData);
    updateInlineReviewAverage(currentASIN);
    if (!visible) return;
    $('.warning').hidden = !productRequests.state.paused && (state.running || complete);
    $('.warning').textContent = productRequests.state.paused ? productRequests.state.message
      : state.issues[0] || 'Amazon has not exposed every advertised review. The plot shows the records collected so far.';
    renderCacheNote(checked, count);
    const requested = $('.group').value;
    if (binnedHistory?.records !== records || binnedHistory.requested !== requested) {
      binnedHistory = {records, requested, ...binReviews(records, requested)};
    }
    const {grouping, bins} = binnedHistory;
    $('.detail').textContent = `${GROUP_LABELS[grouping]} periods. `;
    renderLegend(counts);
    renderCoverage(counts);
    renderChart(bins, grouping, {complete, collected: count, total});
  }

  function renderCacheNote(checked, shown) {
    const note = $('.cache-note'), cached = state.cached;
    const unverified = shown - checked;
    note.hidden = !cached || (!state.running && !unverified);
    if (!cached) { note.textContent = ''; return; }
    const progress = state.running
      ? `${checked} reviews checked this visit; refreshing in the background.`
      : `${unverified} cached records could not be rechecked.`;
    note.textContent = `Saved history from ${new Date(cached.saved).toLocaleString()}. ${progress}`;
  }

  function renderLegend(counts) {
    $('.legend').replaceChildren(...CHART_COLORS.map((color, i) => {
      const item = document.createElement('span');
      item.style.setProperty('--color', color);
      item.textContent = `${i + 1}★ (${counts[i]})`;
      return item;
    }));
  }

  function renderCoverage(counts) {
    const coverage = document.createElement('table');
    const freshCounts = state.records.counts;
    coverage.innerHTML = `<thead><tr><th>Stars</th><th>Shown</th>${state.cached ? '<th>Checked now</th>' : ''}<th>Advertised</th></tr></thead>`;
    for (let i = 0; i < 5; i++) {
      const row = coverage.insertRow();
      const values = [`${i + 1}★`, counts[i], ...(state.cached ? [freshCounts[i]] : []), state.expected[i] ?? '?'];
      for (const value of values) row.insertCell().textContent = String(value);
    }
    const requests = document.createElement('span');
    requests.textContent = `${state.requests} requests across ${state.lists.length} filtered lists. Amazon can cap a filtered list even when it advertises more reviews.`;
    const missing = state.lists.filter(list => list.limited && list.stopReason === 'no-next-page').length;
    const repeated = state.lists.filter(list => list.limited && list.stopReason === 'repeated-cursor').length;
    if (missing) requests.textContent += ` ${missing} incomplete lists had no readable next-page control.`;
    if (repeated) requests.textContent += ` ${repeated} incomplete lists returned a repeated cursor.`;
    $('.coverage-body').replaceChildren(coverage, requests);
    renderCacheInfo();
    host.dataset.coverage = JSON.stringify({expected: state.expected, lists: state.lists});
  }

  function renderCacheInfo() {
    const saved = state.savedCache;
    $('.cache-detail').textContent = saved ? `Local snapshot: ${saved.count} reviews, ${(saved.bytes / 1024).toFixed(1)} KB compressed. Cache limit: ${MAX_CACHE_BYTES / (1024 * 1024)} MiB / ${MAX_CACHE_PRODUCTS.toLocaleString()} stored entries.` : '';
  }

  function countTicks(maxCount, logarithmic) {
    if (!logarithmic) {
      const steps = Math.min(maxCount, 5);
      return Array.from({length: steps + 1}, (_, i) => Math.round(i * maxCount / steps));
    }
    const ticks = [0];
    const powers = Math.ceil(Math.log10(maxCount + 1)) + 1;
    for (let power = 0; power < powers; power++) {
      for (const multiple of [1, 2, 5]) ticks.push(multiple * 10 ** power);
    }
    return ticks;
  }

  function renderPeriodTooltip(tooltip, bin, grouping) {
    const title = document.createElement('b');
    title.textContent = bucketLabel(bin.date, grouping);
    const rows = [['Rating', 'Total', 'Added'], ...bin.totals.map((total, star) => [
      `${star + 1}★`, total.toLocaleString(), `+${bin.counts[star].toLocaleString()}`
    ])];
    tooltip.replaceChildren(title, ...rows.map((values, i) => {
      const row = document.createElement('div');
      if (i === 0) row.className = 'tooltip-head';
      else row.style.color = CHART_COLORS[i - 1];
      row.append(...values.map(text => {
        const cell = document.createElement('span');
        cell.textContent = text;
        return cell;
      }));
      return row;
    }));
  }

  function renderChart(bins, grouping, coverage) {
    if ($('.panel').hidden) return;
    const {complete, collected, total} = coverage;
    const chart = $('.chart'), selection = $('.period-reviews'), asin = currentASIN;
    const width = chart.clientWidth, log = $('.scale').value === 'log';
    if (chartData?.bins === bins && chartData.asin === asin && chartData.width === width && chartData.log === log
      && chartData.coverage.complete === complete && chartData.coverage.total === total) return;
    chartData = {bins, grouping, coverage, asin, width, log};
    if (!width) return;
    chart.replaceChildren();
    if (!selection.hidden && (!bins.length || selection.dataset.asin !== asin || selection.dataset.grouping !== grouping)) {
      clearPeriodSelection(selection);
    }
    if (!bins.length) {
      const empty = document.createElement('div'); empty.className = 'empty';
      empty.textContent = state.running ? 'Loading review history…' : 'No dated reviews collected.';
      chart.append(empty); return;
    }
    const height = 320;
    const left = 58, right = width - 20, top = 20, bottom = height - 55;
    const plotWidth = right - left, plotHeight = bottom - top;
    const maxCount = Math.max(1, ...bins.at(-1).totals);
    const transform = log ? Math.log1p : n => n;
    const yMax = transform(maxCount) * 1.12;
    const step = plotWidth / bins.length;
    const x = i => left + step * (i + .5);
    const y = n => bottom - transform(n) / yMax * plotHeight;
    const svg = svgElement('svg', {viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': `Cumulative review counts by star rating through each ${grouping} on a ${log ? 'logarithmic' : 'linear'} axis`});
    svg.append(svgElement('title', {}, 'Cumulative reviews over time'), svgElement('desc', {}, `${collected} dated reviews. Each line shows a running total for one star rating. Select a point to see reviews added in its period.`));
    svg.append(svgElement('rect', {x: left, y: top, width: plotWidth, height: plotHeight, fill: 'transparent'}));
    const candidates = [...countTicks(maxCount, log), maxCount];
    let lastTick = Infinity;
    for (const tick of [...new Set(candidates)].filter(n => n <= maxCount)) {
      const tickY = y(tick);
      if (lastTick - tickY < 17) continue;
      lastTick = tickY;
      svg.append(svgElement('line', {x1: left, x2: right, y1: tickY, y2: tickY, stroke: '#e6ebf0'}));
      svg.append(svgElement('text', {class: 'count-tick', x: left - 9, y: tickY + 4, 'text-anchor': 'end', fill: '#657282', 'font-size': 12}, tick.toLocaleString()));
    }
    const labelCount = Math.min(7, bins.length, Math.max(2, Math.floor(plotWidth / 100)));
    const labelIntervals = Math.max(1, labelCount - 1);
    for (let label = 0; label < labelCount; label++) {
      const i = Math.round(label * (bins.length - 1) / labelIntervals);
      const date = bins[i].date;
      svg.append(svgElement('text', {x: x(i), y: bottom + 22, 'text-anchor': i === bins.length - 1 && bins.length > 1 ? 'end' : 'middle', fill: '#657282', 'font-size': 12}, grouping === 'month' ? date.slice(0, 7) : date));
    }
    svg.append(svgElement('text', {x: left, y: 12, fill: '#657282', 'font-size': 11}, 'Cumulative reviews'));
    svg.append(svgElement('text', {x: width / 2, y: height - 8, 'text-anchor': 'middle', fill: '#657282', 'font-size': 12}, 'Review period'));
    for (const [star, color] of CHART_COLORS.entries()) {
      const points = [`${left},${y(0)}`];
      let previous = 0;
      for (let i = 0; i < bins.length; i++) {
        const total = bins[i].totals[star];
        if (total === previous) continue;
        points.push(`${x(i)},${y(previous)}`, `${x(i)},${y(total)}`);
        previous = total;
      }
      points.push(`${right},${y(previous)}`);
      svg.append(svgElement('polyline', {class: 'rating-line', points: points.join(' '), fill: 'none', stroke: color,
        'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'pointer-events': 'none', 'aria-hidden': 'true'}));
    }

    function reviewHref(bin, range, star) {
      const url = new URL(reviewURL(asin, star + 1));
      url.hash = new URLSearchParams({arh: JSON.stringify({...range, stars: star + 1, ids: bin.ids[star], complete, collected, total})}).toString();
      return url.href;
    }

    function showPeriod(bin, stars, trigger) {
      const range = bucketRange(bin.date, grouping), title = document.createElement('strong');
      title.textContent = bucketLabel(bin.date, grouping);
      const links = stars.map(star => {
        const count = bin.counts[star], link = document.createElement('a');
        link.href = reviewHref(bin, range, star); link.target = '_blank'; link.rel = 'noopener';
        link.textContent = `${star + 1}★ · ${count.toLocaleString()} ${count === 1 ? 'review' : 'reviews'}`;
        link.style.color = CHART_COLORS[star];
        return link;
      });
      const close = document.createElement('button');
      close.type = 'button'; close.textContent = 'Close';
      close.addEventListener('click', () => {
        clearPeriodSelection(selection);
        (trigger?.isConnected ? trigger : $('.group')).focus();
      });
      selection.replaceChildren(title, ...(links.length ? links : ['No reviews added']), close);
      selection.dataset.asin = asin; selection.dataset.grouping = grouping;
      selection.hidden = false;
      (links[0] || close).focus();
    }

    for (const [index, bin] of bins.entries()) {
      const range = bucketRange(bin.date, grouping);
      const center = x(index);
      for (const [total, stars] of reviewPointGroups(bin)) {
        const [star] = stars, shared = stars.length > 1;
        const ratings = stars.map(index => `${index + 1}★`).join(', ');
        const added = bin.counts[star];
        const summary = shared ? ' each' : ` · +${added.toLocaleString()} this period`;
        const label = `${ratings} · ${total.toLocaleString()} total${summary} · ${bucketLabel(bin.date, grouping)}`;
        const attrs = {class: 'chart-point', tabindex: '0', 'aria-label': label};
        let point;
        if (shared) {
          point = svgElement('g', {...attrs, role: 'button'});
          const select = () => showPeriod(bin, stars, point);
          point.addEventListener('click', select);
          point.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            select();
          });
        } else {
          point = svgElement('a', {...attrs, href: reviewHref(bin, range, star), target: '_blank', rel: 'noopener'});
        }
        const pointY = y(total);
        point.append(svgElement('title', {}, label));
        point.append(svgElement('circle', {cx: center, cy: pointY, r: shared ? 3.8 : 3,
          fill: shared ? '#fff' : CHART_COLORS[star], stroke: shared ? '#263442' : '#fff', 'stroke-width': shared ? 1.5 : .8}));
        point.append(svgElement('ellipse', {class: 'point-hit', cx: center, cy: pointY, rx: Math.min(8, step / 2), ry: 8, fill: 'transparent'}));
        svg.append(point);
      }
    }
    const crosshair = svgElement('line', {y1: top, y2: bottom, stroke: '#8392a3', 'stroke-dasharray': '3 3', visibility: 'hidden', 'pointer-events': 'none'});
    svg.append(crosshair);
    const tooltip = document.createElement('div'); tooltip.className = 'tooltip'; tooltip.hidden = true;
    const dateIndex = px => Math.max(0, Math.min(bins.length - 1, Math.floor((px - left) / step)));
    const hitPosition = event => {
      const box = svg.getBoundingClientRect();
      const px = (event.clientX - box.left) / box.width * width;
      const py = (event.clientY - box.top) / box.height * height;
      return px >= left && px <= right && py >= top && py <= bottom ? px : null;
    };
    svg.addEventListener('click', event => {
      if (event.target.closest('.chart-point')) return;
      const px = hitPosition(event);
      if (px === null) return;
      const bin = bins[dateIndex(px)];
      showPeriod(bin, bin.counts.flatMap((count, star) => count ? [star] : []));
    });
    let hoveredIndex = -1;
    function hideTooltip() { tooltip.hidden = true; crosshair.setAttribute('visibility', 'hidden'); }
    svg.addEventListener('pointermove', event => {
      const px = hitPosition(event);
      if (px === null) { hideTooltip(); return; }
      const index = dateIndex(px);
      if (index !== hoveredIndex) {
        hoveredIndex = index;
        renderPeriodTooltip(tooltip, bins[index], grouping);
        const onRight = px > width / 2;
        tooltip.style.left = onRight ? '68px' : 'auto';
        tooltip.style.right = onRight ? 'auto' : '25px';
        crosshair.setAttribute('x1', x(index));
        crosshair.setAttribute('x2', x(index));
      }
      tooltip.hidden = false;
      crosshair.setAttribute('visibility', 'visible');
    });
    svg.addEventListener('pointerleave', hideTooltip);
    chart.append(svg, tooltip);
  }

  function scheduleRender() {
    if (renderTimer === null) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 200);
  }

  function nextPage(doc) {
    const button = doc.querySelector('[data-hook="show-more-button"], .a-last a');
    if (!button) return null;
    const encoded = button.getAttribute('data-reviews-state-param');
    if (encoded) {
      const values = JSON.parse(encoded), next = {};
      for (const key of ['nextPageToken', 'pageNumber', 'shouldAppend', 'deviceType', 'canShowIntHeader', 'reviewsShown']) {
        if (values[key] !== undefined) next[key] = String(values[key]);
      }
      return Object.keys(next).length ? next : null;
    }
    const page = new URL(button.getAttribute('href'), location.origin).searchParams.get('pageNumber');
    return page ? {pageNumber: page, shouldAppend: 'true'} : null;
  }

  function checkResponse(doc) {
    let message;
    if (doc.querySelector('#captchacharacters, form[action*="validateCaptcha"]')) {
      message = 'Amazon is requesting a CAPTCHA. Open reviews to resolve it, then resume collection.';
    } else if (doc.querySelector('form[name="signIn"], #ap_email, #ap_password')) {
      message = 'Amazon requires sign-in. Open reviews and sign in, then resume collection.';
    }
    if (message) throw Object.assign(new Error(message), {pause: true});
  }

  function reviewClient(signal, onRequest = () => {}, runRequest = task => task()) {
    const parser = new DOMParser();
    const parseHTML = html => parser.parseFromString(html, 'text/html');
    let sequence = 0;
    const request = (url, options = {}, decode = text => text) => runRequest(async () => {
      if (signal.aborted) throw signal.reason;
      onRequest();
      const response = await fetch(url, {...options, credentials: 'same-origin', signal: AbortSignal.any([signal, AbortSignal.timeout(25000)])});
      const text = await response.text();
      if (!response.ok) {
        checkResponse(parseHTML(text));
        const error = new Error(`Amazon returned HTTP ${response.status}. Refresh to retry the incomplete collection.`);
        error.status = response.status;
        error.retryAfterMs = retryAfterMs(response.headers.get('Retry-After'));
        throw error;
      }
      return decode(text);
    }, signal);
    async function bootstrap(url) {
      return request(url, {}, text => {
        const doc = parseHTML(text);
        checkResponse(doc);
        const encoded = doc.querySelector('#cr-state-object')?.getAttribute('data-state');
        if (!encoded) throw Object.assign(new Error('Amazon did not expose its review loader. Retry collection after opening reviews.'), {retryable: true});
        let raw;
        try { raw = JSON.parse(encoded); }
        catch { throw Object.assign(new Error('Amazon returned an unreadable review loader.'), {retryable: true}); }
        const endpoint = new URL(raw.reviewsAjaxUrl, location.origin);
        if (endpoint.origin !== location.origin || !/^\/(?:portal\/customer-reviews|hz\/reviews-render)\/ajax\/reviews\/get\//.test(endpoint.pathname)) throw new Error('Amazon’s review endpoint has changed.');
        return {doc, endpoint: endpoint.href, csrf: raw.reviewsCsrfToken || '', asin: raw.asin, deviceType: raw.deviceType || 'desktop'};
      });
    }
    async function page(meta, job, paging) {
      const params = new URLSearchParams({asin: meta.asin, deviceType: meta.deviceType, pageSize: String(PAGE_SIZE),
        sortBy: job.sort, filterByStar: STARS[job.stars - 1], reviewerType: job.reviewer,
        formatType: job.variant ? 'current_format' : 'all_formats', mediaType: job.media,
        filterByLanguage: '', filterByAge: '', filterByKeyword: '', scope: `reviewsAjax${sequence++}`, ...paging});
      return request(meta.endpoint, {method: 'POST', headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'anti-csrftoken-a2z': meta.csrf
      }, body: params.toString()}, text => {
        const summary = {};
        let fragments;
        try { fragments = streamFragments(text, summary); }
        catch (error) { error.retryable = true; throw error; }
        const doc = parseHTML(fragments.join('\n'));
        summary.requestedPage = paging.pageNumber || null;
        summary.nextButtons = doc.querySelectorAll('[data-hook="show-more-button"], .a-last a').length;
        doc.arhStreamSummary = summary;
        checkResponse(doc);
        return doc;
      });
    }
    return {request, parseHTML, bootstrap, page};
  }

  async function collect(target, signal, {onUpdate = scheduleRender, runRequest, selectorVariants = new Set()} = {}) {
    const {asin, records} = target;
    const savedScan = target.cached?.scan;
    const resuming = validReviewScan(savedScan) && Date.now() - savedScan.updated < DAY
      && (savedScan.asin === asin || target.cacheKey?.startsWith('family:'));
    const scan = resuming ? JSON.parse(JSON.stringify(savedScan)) : {asin, updated: Date.now(), checked: [], jobs: []};
    const previouslyChecked = new Map(), checkedCounts = [0, 0, 0, 0, 0];
    if (resuming) {
      const checked = new Set(scan.checked);
      for (const {id, stars} of target.cached.records) {
        if (!checked.has(id) || records.has(id)) continue;
        previouslyChecked.set(id, stars);
        checkedCounts[stars - 1]++;
      }
      records.onInsert = id => {
        const stars = previouslyChecked.get(id);
        if (!stars) return;
        previouslyChecked.delete(id);
        checkedCounts[stars - 1]--;
      };
      target.expected = [...target.cached.expected];
    }
    target.scan = scan;
    target.resumed = resuming;

    const activeLists = new Map();
    function rememberListProgress(job, {seen, signatures}) {
      job.seen = [...seen];
      job.signatures = [...signatures];
    }
    function prepareCache() {
      scan.checked = [...previouslyChecked.keys(), ...records.keys()];
      for (const [job, progress] of activeLists) rememberListProgress(job, progress);
    }
    target.prepareCache = prepareCache;

    const client = reviewClient(signal, () => target.requests++, runRequest);
    const isUnfiltered = job => job.reviewer === 'all_reviews' && job.media === 'all_contents';
    const isPrimaryList = job => job.sort === 'recent' && !job.variant && isUnfiltered(job);
    const queue = [], scheduled = new Set(), headOnlyJobs = new Set();
    const jobKey = job => [job.stars, job.sort, job.variant, job.reviewer, job.media].join('|');
    for (const job of scan.jobs) {
      if (isPrimaryList(job) && job.done) {
        headOnlyJobs.add(job);
        job.done = false;
      }
      scheduled.add(jobKey(job));
      if (!job.done) queue.push(job);
    }
    function enqueue({stars, sort = 'recent', variant = null, reviewer = 'all_reviews', media = 'all_contents'}) {
      if (variant) {
        const variantASIN = new URL(variant, location.origin).pathname.match(/\/([A-Z0-9]{10})(?:\/|$)/i)[1];
        variant = `/portal/customer-reviews/${variantASIN.toUpperCase()}`;
      }
      const job = {stars, sort, variant, reviewer, media, paging: null, seen: [], signatures: [], expected: null, done: false};
      const key = jobKey(job);
      if (scheduled.has(key)) return;
      scheduled.add(key);
      scan.jobs.push(job);
      queue.push(job);
    }
    const primaryOrder = [1, 5, 2, 4, 3];
    for (const stars of primaryOrder) enqueue({stars});
    if (resuming) {
      // Older checkpoints may have stored the primary lists in a different order.
      const priority = job => isPrimaryList(job) ? primaryOrder.indexOf(job.stars) : primaryOrder.length;
      queue.sort((a, b) => priority(a) - priority(b));
    }
    const finishedStar = stars => {
      const index = stars - 1, count = target.expected[index];
      return count !== null && records.counts[index] + checkedCounts[index] >= count;
    };
    function checkpoint() {
      scan.updated = Date.now();
      scheduleCacheSave(target);
    }

    function enqueueFallbacks(job, variants) {
      if (job.sort === 'recent') enqueue({...job, sort: 'helpful'});
      if (!isUnfiltered(job)) return;
      if (!job.variant) {
        for (const variantASIN of selectorVariants) variants.add(`/portal/customer-reviews/${variantASIN}`);
        for (const variant of variants) enqueue({stars: job.stars, variant});
      }
      // These native filters expose smaller overlapping subsets of capped lists.
      if (job.sort === 'helpful') {
        enqueue({...job, sort: 'recent', media: 'media_reviews_only'});
        enqueue({...job, sort: 'recent', reviewer: 'avp_only_reviews'});
      }
    }

    async function runJob(job) {
      if (finishedStar(job.stars) && !(resuming && isPrimaryList(job))) {
        job.done = true;
        return;
      }
      const url = reviewURL(scan.asin, job.stars, job);
      const detail = {asin: new URL(url).pathname.match(/\/([A-Z0-9]{10})(?:\/|$)/i)?.[1], stars: job.stars,
        sort: job.sort, variant: !!job.variant, reviewer: job.reviewer, media: job.media, expected: job.expected, found: job.seen.length, pages: 0};
      target.lists.push(detail);
      const seen = new Set(job.seen), signatures = new Set(job.signatures), variants = new Set();
      const progress = {seen, signatures};
      activeLists.set(job, progress);
      function readPage(doc) {
        detail.pages++;
        const parsed = readReviews(doc);
        if (detail.expected === null) detail.expected = expectedCount(doc);
        job.expected = detail.expected;
        if (!job.variant && isUnfiltered(job) && (job.sort === 'recent' || target.expected[job.stars - 1] === null)) {
          target.expected[job.stars - 1] = detail.expected;
        }
        if (parsed.invalid) throw new Error('Some review dates or ratings could not be read. This script expects Amazon’s English interface.');
        for (const record of parsed.records) {
          if (record.stars !== job.stars) continue;
          seen.add(record.id);
          records.set(record.id, record);
        }
        detail.found = seen.size;
        if (job.variant || !isUnfiltered(job) || finishedStar(job.stars)) return;
        for (const a of doc.querySelectorAll('[data-hook="format-strip"][href]')) {
          const link = new URL(a.getAttribute('href'), location.origin);
          if (link.origin === location.origin && /^\/(?:portal\/customer-reviews|product-reviews)\/[A-Z0-9]{10}(?:\/|$)/i.test(link.pathname)) variants.add(link.href);
        }
      }
      function pageStopReason(paging) {
        if (finishedStar(job.stars)) return 'star-count-reached';
        if (headOnlyJobs.has(job)) return 'head-refreshed';
        if (!paging) return 'no-next-page';
        if (detail.expected !== null && seen.size >= detail.expected) return 'list-count-reached';
        return null;
      }
      let failed = false;
      try {
        const meta = await client.bootstrap(url);
        let doc = meta.doc, savedPaging = job.paging;
        detail.expected = expectedCount(doc) ?? detail.expected;
        while (!signal.aborted) {
          readPage(doc);
          const resumingCursor = savedPaging !== null;
          const paging = savedPaging || nextPage(doc);
          savedPaging = null;
          detail.lastResponse = doc.arhStreamSummary;
          detail.nextPage = paging?.pageNumber || null;
          onUpdate();
          const stopReason = pageStopReason(paging);
          if (stopReason) {
            detail.stopReason = stopReason;
            break;
          }
          const signature = JSON.stringify(paging);
          if (!resumingCursor && signatures.has(signature)) { detail.stopReason = 'repeated-cursor'; break; }
          signatures.add(signature);
          job.paging = paging;
          checkpoint();
          doc = await client.page(meta, job, paging);
        }
        if (signal.aborted) throw signal.reason;
        job.done = true;
        job.paging = null;
      } catch (error) {
        failed = true;
        detail.stopReason = signal.aborted ? 'aborted' : 'error';
        if (!signal.aborted) detail.error = error.message;
        throw error;
      } finally {
        rememberListProgress(job, progress);
        activeLists.delete(job);
        detail.pageSize = PAGE_SIZE;
        detail.limited = detail.expected !== null && seen.size < detail.expected;
        if (!signal.aborted && !finishedStar(job.stars) && (failed || detail.limited)) enqueueFallbacks(job, variants);
        checkpoint();
        onUpdate();
      }
    }

    await new Promise(resolve => {
      let active = 0;
      function pump() {
        if (signal.aborted) queue.length = 0;
        while (active < MAX_CONCURRENT_REQUESTS && queue.length) {
          const job = queue.shift();
          active++;
          runJob(job).catch(error => {
            if (!signal.aborted && !target.issues.includes(error.message)) target.issues.push(error.message);
          }).finally(() => {
            active--;
            pump();
          });
        }
        if (!active && !queue.length) resolve();
      }
      pump();
    });
    prepareCache();
    records.onInsert = null;
    target.prepareCache = null;
    target.scan = scan.jobs.some(job => !job.done) ? scan : null;
    scheduleCacheSave(target);
  }

  function readDateSelection(encoded) {
    try {
      const selection = JSON.parse(encoded);
      if (parseDate(selection.from) !== selection.from || parseDate(selection.to) !== selection.to || selection.from > selection.to
        || ![1, 2, 3, 4, 5].includes(selection.stars) || !Array.isArray(selection.ids)
        || !selection.ids.every(id => /^R[A-Z0-9]{5,30}$/i.test(id))) return null;
      return selection;
    } catch { return null; }
  }

  function directReviewURL(id) {
    return `/portal/customer-reviews/srp/-/${id}`;
  }

  function cloneReviewCard(card, record) {
    const copy = card.cloneNode(true);
    // Permalink widgets depend on CSS/initialization absent from the list page.
    // Import review content without the voting/reporting controls or templates.
    const omit = [
      'script', 'iframe', 'object', 'embed',
      '.cr-vote-action-bar', '[class*="single-review-vote-action-bar"]',
      '[data-hook="review-voting-widget"]', '[data-hook^="helpfulVote"]',
      '[data-hook^="reportAbuse"]', '.report-abuse-link',
      '[data-action*="report-abusive-review"]'
    ];
    for (const node of copy.querySelectorAll(omit.join(','))) node.remove();
    for (const node of copy.querySelectorAll('[class*="_style_hidden__"]')) node.hidden = true;
    const original = document.createElement('a');
    original.href = directReviewURL(record.id);
    original.textContent = 'Open original review on Amazon';
    original.target = '_blank';
    original.rel = 'noopener';
    original.style.display = 'block';
    original.style.marginTop = '8px';
    copy.append(original);
    return copy;
  }

  async function showDateRange(asin, encoded) {
    const selection = readDateSelection(encoded);
    if (!selection) return;
    const ids = new Set(selection.ids), found = new Map(), errors = [];
    const controller = new AbortController(), client = reviewClient(controller.signal);
    const banner = document.createElement('section'); banner.id = 'amazon-review-date-range';
    banner.style.cssText = 'padding:16px;margin:16px 0;border:1px solid #bacbd6;border-radius:8px;background:#f1f8fc;color:#1b3244;font:14px/1.5 system-ui,sans-serif';
    const title = document.createElement('strong'), status = document.createElement('div'), actions = document.createElement('div');
    title.textContent = `${selection.stars}★ reviews · ${selection.from} through ${selection.to}`;
    const stop = document.createElement('button'); stop.textContent = 'Stop loading'; stop.style.marginRight = '15px';
    stop.addEventListener('click', () => controller.abort());
    const back = document.createElement('a'), backURL = new URL(reviewURL(asin, selection.stars));
    backURL.searchParams.delete('formatType'); backURL.searchParams.delete('mediaType');
    back.href = backURL.href; back.textContent = 'Clear date range';
    actions.append(stop, back); banner.append(title, status, actions);
    const nativeList = document.querySelector('#cm_cr-review_list');
    const list = nativeList || document.createElement('div');
    const anchor = nativeList || document.querySelector('#filter-info-section');
    if (anchor) anchor.before(banner); else document.body.prepend(banner);
    if (!nativeList) banner.after(list);
    const reviewList = document.createElement('ul');
    reviewList.className = 'a-unordered-list a-nostyle a-vertical';
    function collectMatchingCards(doc) {
      for (const dateNode of doc.querySelectorAll('[data-hook="review-date"]')) {
        const inner = dateNode.closest(REVIEW_SELECTOR), card = inner?.closest('[data-hook="review"]') || inner;
        if (!card) continue;
        const record = readReviews(card).records[0];
        if (!record || !ids.has(record.id) || found.has(record.id) || record.stars !== selection.stars
          || record.date < selection.from || record.date > selection.to) continue;
        found.set(record.id, {record, card: cloneReviewCard(card, record)});
      }
    }
    collectMatchingCards(document);
    list.replaceChildren(reviewList);
    for (const button of document.querySelectorAll('[data-hook="show-more-button"], .a-pagination')) button.hidden = true;
    // Keep Amazon's original filters visible, but avoid replacing this exact selection.
    for (const select of document.querySelectorAll('#sort-order-dropdown, #star-count-dropdown, #reviewer-type-dropdown, #format-type-dropdown, #media-type-dropdown')) select.disabled = true;
    const originalCount = document.querySelector('#filter-info-section');
    let renderTimer = null, renderedCount = -1;
    function renderReviews() {
      renderTimer = null;
      if (renderedCount !== found.size) {
        const rows = [...found.values()].sort((a, b) => b.record.date.localeCompare(a.record.date));
        let nextCard = null;
        for (let i = rows.length - 1; i >= 0; i--) {
          const {card} = rows[i];
          if (card.parentNode !== reviewList || card.nextSibling !== nextCard) reviewList.insertBefore(card, nextCard);
          nextCard = card;
        }
        renderedCount = found.size;
      }
      if (originalCount) originalCount.textContent = `${found.size} of ${ids.size} selected reviews loaded`;
      let message = `${found.size} / ${ids.size} selected reviews loaded. Date range applied by the userscript.`;
      if (!selection.complete) message += ` Source chart was partial (${selection.collected} of ${selection.total ?? '?'} reviews collected).`;
      if (errors.length) message += ` ${errors.length} reviews could not be loaded; direct links are listed below.`;
      status.textContent = message;
    }
    renderReviews();

    const missingIDs = [];
    for (const id of ids) if (!found.has(id)) missingIDs.push(id);
    let nextReview = 0;
    async function loadMissingReviews() {
      while (nextReview < missingIDs.length && !controller.signal.aborted) {
        const id = missingIDs[nextReview++];
        try {
          const doc = client.parseHTML(await client.request(directReviewURL(id)));
          checkResponse(doc);
          collectMatchingCards(doc);
          if (!found.has(id)) errors.push(id);
        } catch { if (!controller.signal.aborted) errors.push(id); }
        if (renderTimer === null) renderTimer = setTimeout(renderReviews, 100);
      }
    }
    const workers = Math.min(MAX_CONCURRENT_REQUESTS, missingIDs.length);
    await Promise.all(Array.from({length: workers}, loadMissingReviews));
    clearTimeout(renderTimer);
    renderReviews();
    stop.hidden = true;
    if (controller.signal.aborted) status.append(' Loading stopped.');
    if (errors.length) {
      const missing = document.createElement('ul');
      for (const id of errors) {
        const li = document.createElement('li'), a = document.createElement('a');
        a.href = directReviewURL(id); a.textContent = `Open review ${id} on Amazon`; a.target = '_blank'; a.rel = 'noopener';
        li.append(a); missing.append(li);
      }
      banner.append(missing);
    }
  }

  async function start(asin) {
    activeController?.abort();
    flushCacheSave(state);
    const controller = new AbortController();
    activeController = controller;
    const target = newReviewState(asin);
    state = target;
    $('.reviews-link').href = reviewURL(asin, 5);
    for (const record of readReviews(document).records) target.records.set(record.id, record);
    productFamilies.register(asin);
    const family = readReviewFamily(document, asin);
    if (family) await productFamilies.remember(family);
    const parent = await productFamilies.lookup(asin, true);
    if (activeController !== controller) return;
    target.cacheKey = parent ? `family:${parent}` : asin;
    const cached = await loadCache(asin);
    if (activeController !== controller) return;
    target.cached = cached;
    if (cached) target.savedCache = {saved: cached.saved, bytes: cached.bytes, count: cached.records.length};
    render();
    const selectorVariants = new Set(Array.from(document.querySelectorAll('[id^="inline-twister"] [data-asin], #twister [data-asin], #twister-plus-inline-twister [data-asin]'))
      .map(node => node.getAttribute('data-asin')).filter(id => /^[A-Z0-9]{10}$/i.test(id)));
    for (const variant of family?.asins || []) selectorVariants.add(variant);
    try { await collect(target, controller.signal, {selectorVariants, runRequest: productRequests}); }
    catch (error) { if (activeController === controller && error.name !== 'AbortError') target.issues.push(error.message); }
    if (activeController !== controller) return;
    const counts = target.records.counts;
    if (controller.signal.aborted) target.issues.push('Collection stopped before it finished.');
    if (!controller.signal.aborted && matchesReviewCounts(counts, target.expected)) target.issues = [];
    if (matchesReviewCounts(counts, target.expected, target.issues)) target.cached = null;
    flushCacheSave(target);
    target.running = false;
    target.finished = performance.now();
    render();
  }

  const panel = $('.panel'), resizeHandle = $('.resize-handle');
  let drag = null, chartFrame = null, chartWidth = 0;

  function setPanelMinimized(minimized) {
    resizeHandle.hidden = minimized;
    panel.hidden = minimized;
    $('.launcher').hidden = !minimized;
    if (minimized) {
      chartData = null;
      binnedHistory = null;
      $('.chart').replaceChildren();
      clearPeriodSelection($('.period-reviews'));
    } else render();
  }

  function clearPeriodSelection(selection) {
    selection.hidden = true;
    selection.replaceChildren();
  }

  function panelWidthBounds() {
    const max = Math.max(1, window.innerWidth - 32);
    return {min: Math.min(360, max), max};
  }

  function resizePanel(width) {
    const {min, max} = panelWidthBounds();
    host.style.setProperty('--panel-width', `${Math.max(min, Math.min(max, width))}px`);
  }

  resizeHandle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    drag = {id: event.pointerId, x: event.clientX, width: panel.getBoundingClientRect().width};
    resizeHandle.setPointerCapture(event.pointerId);
    resizeHandle.classList.add('resizing');
  });
  resizeHandle.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resizePanel(drag.width + drag.x - event.clientX);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    resizeHandle.addEventListener(type, event => {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      resizeHandle.classList.remove('resizing');
      if (resizeHandle.hasPointerCapture(event.pointerId)) resizeHandle.releasePointerCapture(event.pointerId);
    });
  }
  resizeHandle.addEventListener('keydown', event => {
    const {min, max} = panelWidthBounds(), width = panel.getBoundingClientRect().width;
    const widths = {ArrowLeft: width + 20, ArrowRight: width - 20, Home: min, End: max};
    if (!(event.key in widths)) return;
    event.preventDefault();
    resizePanel(widths[event.key]);
  });

  new ResizeObserver(([entry]) => {
    const width = Math.round(entry.contentRect.width);
    if (!width || width === chartWidth) return;
    chartWidth = width;
    const {min, max} = panelWidthBounds();
    resizeHandle.setAttribute('aria-valuemin', min);
    resizeHandle.setAttribute('aria-valuemax', max);
    resizeHandle.setAttribute('aria-valuenow', Math.round(panel.getBoundingClientRect().width));
    if (chartFrame !== null) return;
    chartFrame = requestAnimationFrame(() => {
      chartFrame = null;
      if (chartData) renderChart(chartData.bins, chartData.grouping, chartData.coverage);
    });
  }).observe($('.chart'));

  $('.group').addEventListener('change', render); $('.scale').addEventListener('change', render);
  $('.minimize').addEventListener('click', () => setPanelMinimized(true));
  $('.launcher').addEventListener('click', () => setPanelMinimized(false));
  $('.refresh').addEventListener('click', () => { if (state.running) activeController.abort(); else start(currentASIN); });
  $('.resume').addEventListener('click', () => productRequests.resume());
  $('.export').addEventListener('click', () => {
    const rows = collectedReviewStats(state).records.toSorted((a, b) => a.date.localeCompare(b.date) || a.stars - b.stars);
    const blob = new Blob(['date,stars\r\n' + rows.map(r => `${r.date},${r.stars}`).join('\r\n') + '\r\n'], {type: 'text/csv;charset=utf-8'});
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = `amazon-${currentASIN}-dated-ratings${!state.running && matchesReviewCounts(state.records.counts, state.expected, state.issues) ? '' : '-partial'}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
  });

  const sellerControllers = new Map(), sellerOfferViews = new Map();
  const sellerRequests = retryingRequestPool(MAX_SELLER_REQUESTS, {onChange: () => {
    for (const controller of sellerControllers.values()) if (controller.running) controller.render();
  }});
  let mainSellerView = null, sellerProduct = null, buyboxSeller = null;
  let sellerFilterPending = false, sellerObservedTable = null, sellerObserver = null;
  let sellerRowsRollover = Infinity;

  function sellerURL(id, stars = null, filtered = false) {
    const url = new URL('/sp', location.origin);
    url.searchParams.set('seller', id); url.searchParams.set('arhPeriod', '365d');
    if (stars !== null) url.searchParams.set('arhStars', stars);
    if (filtered) url.searchParams.set('arhFiltered', '1');
    return url.href;
  }

  function sellerIDFromURL(href) {
    try {
      const url = new URL(href, location.origin);
      if (url.origin !== location.origin || !/^\/(?:sp|gp\/aag\/main|gp\/help\/seller\/at-a-glance\.html)(?:\/|$)/.test(url.pathname)) return null;
      const id = url.searchParams.get('seller');
      return /^[A-Z0-9]{10,20}$/i.test(id || '') ? id : null;
    } catch { return null; }
  }

  function sellerPageID() { return sellerIDFromURL(location.href); }

  function sellerChoices() {
    const choices = new Map();
    for (const link of document.querySelectorAll('#sellerProfileTriggerId, a[href*="seller="]')) {
      const id = sellerIDFromURL(link.getAttribute('href')), name = link.textContent.trim();
      if (id && name && !choices.has(id)) choices.set(id, name);
    }
    const id = sellerPageID();
    if (id) choices.set(id, document.querySelector('#seller-name')?.textContent.trim() || 'Seller');
    return choices;
  }

  const sellerCacheKey = id => `seller:365d:${id}`;

  async function loadSellerScan(id) {
    try {
      const entry = await readCacheEntry(sellerCacheKey(id));
      if (!entry || entry.data.size > MAX_CACHE_BYTES) return null;
      return await decodeSellerScan(entry.data);
    } catch { return null; }
  }

  function storeSellerScan(id, snapshot) {
    const copy = structuredClone(snapshot);
    cacheWriteQueue = cacheWriteQueue.then(async () => {
      try { await writeCacheEntry({asin: sellerCacheKey(id), saved: Date.now(), data: await encodeSellerScan(copy)}); }
      catch { /* Counting must still work if local storage is unavailable. */ }
    });
    return cacheWriteQueue;
  }

  function saveSellerProgress(job, immediately = false) {
    if (immediately) { clearTimeout(job.saveTimer); job.saveTimer = null; return storeSellerScan(job.id, job.snapshot); }
    if (job.saveTimer) return;
    job.saveTimer = setTimeout(() => { job.saveTimer = null; storeSellerScan(job.id, job.snapshot); }, 2000);
  }

  function makeSellerView(placement) {
    const host = document.createElement('div');
    host.className = 'arh-seller-feedback'; host.dataset.placement = placement;
    host.dataset.version = VERSION; host.dataset.period = '365d';
    const root = host.attachShadow({mode: 'open'});
    const feedbackLink = '<a target="_blank" rel="noopener"></a>';
    const rows = ['Average', ...STARS.map((_, i) => `${i + 1}★`)].map((label, stars) => {
      const rowClass = stars ? '' : ' class="average"', color = stars ? ` style="color:${COLORS[stars - 1]}"` : '';
      return `<tr${rowClass}><td><span class="rating-label"${color}>${label}</span>${feedbackLink}</td><td>${feedbackLink}</td></tr>`;
    }).join('');
    root.innerHTML = `<style>
      :host { all: initial; display: block; clear: both; margin: 12px 0; color: #202a35; font: 12px/1.4 system-ui, sans-serif; }
      :host([hidden]) { display: none; } :host([data-placement="profile"]) { max-width: 560px; }
      * { box-sizing: border-box; } [hidden] { display: none !important; }
      section { border: 1px solid #cbd3db; border-radius: 9px; padding: 10px; background: #fff; }
      .eyebrow { color: #536273; font-size: 11px; } a { color: #17679a; } a:hover { text-decoration: underline; }
      .seller-name { display: block; font-size: 17px; font-weight: 750; margin: 2px 0 8px; overflow-wrap: anywhere; }
      select, button { font: inherit; max-width: 100%; padding: 3px 5px; border: 1px solid #cbd3db; border-radius: 5px; background: #fff; color: inherit; }
      select { width: 100%; margin-bottom: 7px; } table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
      th, td { text-align: right; padding: 4px 2px; } th { font-size: 11px; font-weight: 600; }
      td:first-child { font-weight: 700; } .rating-label { float: left; margin-right: 9px; }
      .average td { border-bottom: 1px solid #e1e6eb; font-weight: 750; }
      .average a { color: inherit; }
      .status, .note { color: #657282; font-size: 11px; margin-top: 6px; }
      .error { color: #a04410; } button { margin-top: 7px; cursor: pointer; }
    </style><section aria-label="Seller feedback for the last 12 months">
      <div class="eyebrow">Seller feedback · last 12 months</div><a class="seller-name" target="_blank" rel="noopener"></a>
      <select aria-label="Compare seller feedback" hidden></select>
      <table><thead><tr><th>Unfiltered</th><th>Filtered</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="status" role="status"></div><div class="note">Unfiltered includes Amazon cross-outs. 4★/5★ use Amazon's published counts when available. ≥ counts and ≈ averages are provisional.</div>
      <button type="button">Pause count</button>
    </section>`;
    const select = root.querySelector('select'), button = root.querySelector('button');
    const view = {host, select, button, controller: null, status: root.querySelector('.status'), link: root.querySelector('.seller-name'),
      ratings: [...root.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('a')])};
    select.addEventListener('change', event => bindSellerView(view, event.target.value, event.target.selectedOptions[0].textContent));
    button.addEventListener('click', () => {
      const controller = view.controller;
      if (controller.running) controller.pause();
      else if (controller.following) controller.poll(true);
      else controller.start(true);
    });
    return view;
  }

  function bindSellerView(view, id, name) {
    let controller = view.controller;
    if (controller?.id !== id) {
      controller?.views.delete(view);
      if (!sellerControllers.has(id)) sellerControllers.set(id, new SellerFeedback(id));
      controller = sellerControllers.get(id);
      view.controller = controller;
    } else if (view.name === name && controller?.views.has(view)) {
      return;
    }
    controller.views.add(view);
    view.name = name;
    view.host.hidden = false;
    view.host.dataset.seller = id;
    controller.renderView(view);
    if (!controller.job) controller.start();
  }

  function removeSellerView(view) {
    view.controller?.views.delete(view); view.host.remove();
  }

  function createSellerFeedbackRequest(client, job) {
    let pageSizeAccepted = false, usePageSize = true;
    async function send(params, includePageSize) {
      const fields = {...params};
      if (!includePageSize) delete fields.pageSize;
      const text = await client.request('/sp/ajax/feedback', {method: 'POST', headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json'
      }, body: new URLSearchParams(fields).toString()});
      try { return JSON.parse(text); }
      catch { throw new Error('Amazon did not return seller feedback. Sign in on the seller profile, then resume.'); }
    }
    return async params => {
      const includePageSize = usePageSize;
      let response;
      try { response = await send(params, includePageSize); }
      catch (error) {
        if (!includePageSize || pageSizeAccepted || !error.message.includes('HTTP 400')) throw error;
        usePageSize = false;
        response = await send(params, false);
      }
      if (includePageSize && !pageSizeAccepted && response?.hasError) {
        usePageSize = false;
        response = await send(params, false);
      }
      if (!response?.hasError) pageSizeAccepted = true;
      job.batchSize = Array.isArray(response?.details) ? response.details.length : 0;
      return response;
    };
  }

  class SellerFeedback {
    constructor(id) {
      this.id = id; this.views = new Set(); this.job = null; this.snapshot = null; this.display = null;
      this.error = ''; this.running = false; this.following = false; this.pollAt = 0; this.polling = false;
    }

    render() {
      for (const view of this.views) this.renderView(view);
    }

    restoreSnapshot(job, snapshot) {
      if (!snapshot) return;
      this.snapshot = snapshot;
      job.snapshot = snapshot;
      if (sellerScanComplete(snapshot)) this.display = snapshot;
    }

    scheduleRender(job) {
      if (job.renderTimer) return;
      job.renderTimer = setTimeout(() => { job.renderTimer = null; if (this.job === job) this.render(); }, 200);
    }

    statusText(shown, totals, complete, refreshing) {
      let message;
      if (this.error) message = `Paused: ${this.error.replace('Refresh to retry the incomplete collection.', 'Resume count to retry from saved progress.')}`;
      else if (this.following) message = 'Counting in another tab; saved progress appears here.';
      else if (this.snapshot?.paused) message = 'Paused. Resume to continue from the saved cursor.';
      else if (this.running && sellerRequests.state.until > Date.now()) {
        const seconds = Math.ceil((sellerRequests.state.until - Date.now()) / 1000);
        const reason = sellerRequests.state.status ? `HTTP ${sellerRequests.state.status}` : 'request failed';
        message = `Amazon ${reason}; retrying in ${seconds}s. Saved progress is retained.`;
      } else if (this.running) message = 'Counting feedback; counts and averages are provisional.';
      else if (complete) {
        const sum = counts => counts.reduce((a, b) => a + b, 0);
        message = `Complete: ${(sum(totals.all) - sum(totals.counted)).toLocaleString()} Amazon cross-outs included.`;
      } else message = 'Loading saved progress…';
      if (refreshing) message += ' Showing saved values while recounting.';
      if (shown) message += ` Updated ${new Date(shown.updated).toLocaleString()}.`;
      return message;
    }

    actionText(complete) {
      if (this.running) return 'Pause count';
      if (this.following) return 'Refresh saved progress';
      if (complete && !this.snapshot?.paused) return 'Recount';
      return 'Resume count';
    }

    renderView(view) {
      const {host, name, ratings, status, button, link: sellerLink} = view;
      const scan = this.snapshot;
      const scanComplete = scan && sellerScanComplete(scan);
      const refreshing = this.display && sellerScanComplete(this.display) && scan && !scanComplete;
      const shown = refreshing ? this.display : scan;
      if (scanComplete) this.display = scan;
      const totals = shown && sellerScanTotals(shown);
      const complete = shown === scan ? scanComplete : sellerScanComplete(shown);
      const averages = totals && {all: sellerCountStats(totals.all).mean, counted: sellerCountStats(totals.counted).mean};
      const changedSeller = view.renderedSeller !== this.id;
      for (const [stars, links] of ratings.entries()) {
        const average = stars === 0, done = average ? complete : shown?.stars[stars - 1].done;
        const values = average ? averages && [averages.all, averages.counted]
          : totals && [totals.all[stars - 1], totals.counted[stars - 1]];
        for (const [column, link] of links.entries()) {
          const filtered = column === 1;
          const value = values?.[column];
          if (changedSeller) link.href = sellerURL(this.id, stars, filtered);
          if (average) link.parentElement.style.color = sellerAverageColor(value);
          let text = '—';
          if (value != null) {
            text = average ? `${done ? '' : '≈'}${value.toFixed(2)}★` : `${done ? '' : '≥'}${value.toLocaleString()}`;
          }
          const title = average ? `${filtered ? 'Filtered' : 'Unfiltered'} average stars${done ? '' : ' from feedback counted so far'}`
            : `${stars}-star feedback for the last 12 months${filtered ? '; hide Amazon cross-outs' : '; include Amazon cross-outs'}`;
          if (link.textContent !== text) link.textContent = text;
          if (link.title !== title) link.title = title;
        }
      }
      const current = scan === shown ? totals : scan && sellerScanTotals(scan);
      const message = this.statusText(shown, totals, complete, refreshing);
      if (status.textContent !== message) status.textContent = message;
      status.classList.toggle('error', !!this.error);
      const action = this.actionText(complete);
      if (button.textContent !== action) button.textContent = action;
      if (sellerLink.textContent !== name) sellerLink.textContent = name;
      if (changedSeller) sellerLink.href = sellerURL(this.id);
      view.renderedSeller = this.id;
      host.dataset.totals = totals ? JSON.stringify({...totals, complete: !!complete}) : '';
      host.dataset.progress = current ? JSON.stringify({...current, done: scan.stars.map(star => star.done)}) : '';
      host.dataset.averages = averages ? JSON.stringify({...averages, complete: !!complete}) : '';
      host.dataset.requests = String(this.job?.requests || 0);
      if (this.job?.batchSize !== undefined) host.dataset.batchSize = String(this.job.batchSize);
    }

    async countWithLock(job, force) {
      const {id, controller} = job, base = reviewClient(controller.signal, () => job.requests++);
      const client = {...base, request: (...args) => sellerRequests(() => base.request(...args), controller.signal)};
      const cached = await loadSellerScan(id);
      if (this.job !== job) return;
      this.restoreSnapshot(job, cached);
      if (controller.signal.aborted) {
        if (job.pauseRequested) {
          job.snapshot ||= newSellerScan(); job.snapshot.paused = true; this.snapshot = job.snapshot;
          await storeSellerScan(id, job.snapshot);
        }
        if (this.job === job) { this.running = false; this.render(); }
        return;
      }
      if (cached?.paused && !force) { this.running = false; this.render(); return; }
      if (cached) this.render();
      const request = createSellerFeedbackRequest(client, job);
      const published = await annualPublished(client, id);
      controller.signal.throwIfAborted();
      const indexes = published ? [0, 1, 2] : [0, 1, 2, 3, 4];
      const today = new Date().toISOString().slice(0, 10);
      const cachedToday = cached?.day === today;
      const cachedComplete = cached && sellerScanComplete(cached);
      const firstPages = [];
      if (cachedToday && cachedComplete && !force) {
        await Promise.all(indexes.map(async i => {
          firstPages[i] = await request(sellerFeedbackParams(id, i + 1));
        }));
        controller.signal.throwIfAborted();
        const unchanged = indexes.every(i => sellerFeedbackPage(firstPages[i], i + 1).head === cached.stars[i].head)
          && (published ? indexes.every(i => published[i] === cached.published?.[i]) : cached.published === null);
        if (unchanged) {
          setSellerPublishedCounts(cached, published);
          await storeSellerScan(id, cached);
          this.snapshot = cached; this.display = cached; this.running = false; this.render(); return;
        }
      }
      const resume = cachedToday && !cachedComplete;
      job.snapshot = resume ? cached : newSellerScan(); job.snapshot.paused = false;
      setSellerPublishedCounts(job.snapshot, published);
      this.snapshot = job.snapshot; this.running = true; this.render();
      await saveSellerProgress(job, true);
      let failure = null;
      try {
        await scanSellerFeedback(request, id, job.snapshot, () => {
          if (this.job === job) { this.snapshot = job.snapshot; this.scheduleRender(job); }
          saveSellerProgress(job);
        }, firstPages, error => {
          if (!controller.signal.aborted) { failure = error; controller.abort(error); }
        });
      } catch (error) {
        const paused = job.snapshot.paused, stopped = controller.signal.aborted && !failure;
        if (!stopped || job.pauseRequested) job.snapshot.paused = true;
        controller.abort();
        if (this.job === job) this.error = paused ? '' : (failure || error).message;
      } finally {
        clearTimeout(job.renderTimer); job.renderTimer = null;
        await saveSellerProgress(job, true);
        if (this.job === job) { this.snapshot = job.snapshot; this.running = false; this.render(); }
      }
    }

    pause() {
      const {job} = this;
      job.pauseRequested = true;
      if (job.snapshot) job.snapshot.paused = true;
      job.controller.abort();
    }

    async start(force = false) {
      this.job?.controller.abort();
      const job = {id: this.id, controller: new AbortController(), snapshot: null, pauseRequested: false, requests: 0, saveTimer: null, renderTimer: null};
      this.job = job; this.error = ''; this.running = true; this.following = false; this.render();
      try {
        if (!navigator.locks?.request) {
          await this.countWithLock(job, force);
          return;
        }
        await navigator.locks.request(sellerCacheKey(this.id), {ifAvailable: true}, async lock => {
          if (this.job !== job) return;
          if (lock) { await this.countWithLock(job, force); return; }
          this.running = false; this.following = true; this.pollAt = 0;
          this.render();
          await this.poll(true);
        });
      } catch (error) {
        if (this.job !== job) return;
        const stopped = job.controller.signal.aborted;
        job.controller.abort(error);
        if (job.pauseRequested && job.snapshot) { job.snapshot.paused = true; await storeSellerScan(this.id, job.snapshot); }
        this.running = false; this.error = stopped ? '' : error.message; this.render();
      }
    }

    async poll(force = false) {
      if (!this.following || this.polling || (!force && Date.now() - this.pollAt < 2000)) return;
      this.polling = true; this.pollAt = Date.now();
      const job = this.job;
      try {
        const snapshot = await loadSellerScan(this.id);
        if (this.job !== job) return;
        if (snapshot) {
          this.snapshot = snapshot;
          if (snapshot.paused || sellerScanComplete(snapshot)) this.following = false;
          this.render();
        }
        if (this.following && navigator.locks?.query) {
          const locks = await navigator.locks.query();
          if (this.job === job && !locks.held.some(lock => lock.name === sellerCacheKey(this.id))) this.start();
        }
      } catch (error) {
        if (this.job === job) { this.following = false; this.error = error.message; this.render(); }
      } finally { this.polling = false; }
    }
  }

  async function annualPublished(client, id) {
    try {
      const doc = sellerPageID() === id ? document : client.parseHTML(await client.request(sellerURL(id)));
      checkResponse(doc);
      const node = [...doc.querySelectorAll('script[data-a-state]')].find(script => {
        try { return JSON.parse(script.getAttribute('data-a-state')).key === 'twelveMonthRatingsData'; } catch { return false; }
      });
      return sellerPublishedCounts(node && JSON.parse(node.textContent));
    } catch { return null; }
  }

  const sellerOfferObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const view = sellerOfferViews.get(entry.target);
      if (!entry.isIntersecting || !view) continue;
      bindSellerView(view, view.sellerID, view.name);
      sellerOfferObserver.unobserve(entry.target);
    }
  });

  function removeSellerOffer(row, view) {
    sellerOfferObserver.unobserve(row);
    removeSellerView(view);
    sellerOfferViews.delete(row);
  }

  function updateSellerOffers() {
    for (const [row, view] of sellerOfferViews) {
      if (!row.isConnected) removeSellerOffer(row, view);
    }
    const container = document.getElementById('aod-container');
    if (!container) return;
    for (const row of container.querySelectorAll('[id="aod-offer-soldBy"]')) {
      const link = row.querySelector('a[href*="seller="]'), id = link && sellerIDFromURL(link.getAttribute('href'));
      const previous = sellerOfferViews.get(row);
      if (previous?.sellerID === id) {
        if (row.nextElementSibling !== previous.host) row.after(previous.host);
        continue;
      }
      if (previous) removeSellerOffer(row, previous);
      if (!id) continue;
      const view = makeSellerView('offer'); view.sellerID = id; view.name = link.textContent.trim(); view.host.hidden = true;
      row.after(view.host); sellerOfferViews.set(row, view); sellerOfferObserver.observe(row);
    }
  }

  function observeSellerRows(table) {
    sellerObserver?.disconnect();
    sellerObservedTable = table;
    sellerRowsRollover = Infinity;
    if (!table) return;
    const params = new URLSearchParams(location.search), filtered = params.get('arhFiltered') === '1';
    const annual = params.get('arhPeriod') === '365d';
    const hasFilters = annual || filtered;
    function filterRows() {
      const now = Date.now();
      if (annual) sellerRowsRollover = (Math.floor(now / DAY) + 1) * DAY;
      const cutoff = new Date(now - 365 * DAY).toISOString().slice(0, 10);
      for (const row of table.querySelectorAll('.feedback-row')) {
        if (row.id === 'feedback-row-template') continue;
        const date = annual && parseDate(row.querySelector('.feedback-rater')?.textContent || '');
        if ((date && date < cutoff) || (filtered && row.querySelector('.feedback-text .a-text-strike'))) {
          row.hidden = true; row.dataset.arhFiltered = '1';
        } else if (row.dataset.arhFiltered) { row.hidden = false; delete row.dataset.arhFiltered; }
      }
    }
    if (hasFilters || table.querySelector('[data-arh-filtered]')) filterRows();
    if (!hasFilters) return;
    sellerObserver = new MutationObserver(filterRows);
    sellerObserver.observe(table, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class']});
  }

  function applyLinkedSellerFilter() {
    const params = new URLSearchParams(location.search);
    sellerFilterPending = params.get('arhPeriod') === '365d';
    if (!sellerFilterPending) return;
    const stars = Number(params.get('arhStars') || 0), period = document.querySelector('#rating-dropdown');
    const nativeStars = document.querySelector('#sentiment-filtering-rating-dropdown-nativeId');
    if (!Number.isInteger(stars) || stars < 0 || stars > 5 || !period || !nativeStars) return;
    if (period.value !== '365d') {
      period.value = '365d'; period.dispatchEvent(new Event('change', {bubbles: true})); return;
    }
    const wanted = stars ? String(stars) : 'all_star';
    if (nativeStars.value === wanted) { sellerFilterPending = false; return; }
    document.querySelector(stars ? `#star${stars}` : '#clear_filter')?.click();
  }

  function updateSellerBox(asin, urlChanged) {
    const profileID = sellerPageID();
    const button = asin && (document.querySelector('#buyNow_feature_div, #buyNow') || document.querySelector('#buy-now-button')?.closest('.a-button'));
    const profileSection = profileID && document.querySelector('#page-section-feedback');
    if (!profileSection && sellerObservedTable) observeSellerRows(null);
    if (!button && !profileSection) {
      if (mainSellerView) removeSellerView(mainSellerView);
      return;
    }
    const choices = sellerChoices(), merchant = document.querySelector('#sellerProfileTriggerId');
    const merchantURL = merchant && new URL(merchant.getAttribute('href'), location.origin);
    const current = profileID || (merchantURL && sellerIDFromURL(merchantURL.href));
    if (!current || !choices.has(current)) { if (mainSellerView) removeSellerView(mainSellerView); return; }
    if (!mainSellerView) { mainSellerView = makeSellerView(profileSection ? 'profile' : 'product'); mainSellerView.host.id = 'amazon-seller-feedback-counts'; }
    const {host, select} = mainSellerView;
    if (profileSection) {
      if (host.nextElementSibling !== profileSection) profileSection.before(host);
      applyLinkedSellerFilter();
      const table = document.querySelector('#feedback-table');
      if (urlChanged || table !== sellerObservedTable) observeSellerRows(table);
    } else if (button.nextElementSibling !== host) button.after(host);
    const entries = [...choices];
    const options = entries.map(([id, name]) => `${id}:${name}`).join('|');
    if (select.dataset.options !== options) {
      select.replaceChildren(...entries.map(([id, name]) => new Option(name, id)));
      select.dataset.options = options;
    }
    select.hidden = choices.size < 2;
    const product = profileID || merchantURL?.searchParams.get('asin') || asin;
    const selected = mainSellerView.controller?.id;
    const reset = sellerProduct !== product || buyboxSeller !== current || !choices.has(selected);
    sellerProduct = product; buyboxSeller = current;
    const id = reset ? current : selected;
    bindSellerView(mainSellerView, id, choices.get(id)); select.value = id;
  }

  let pageURL = null, pageTimer = null;
  function checkProduct() {
    const urlChanged = pageURL !== location.href;
    pageURL = location.href;
    if (urlChanged) sellerFilterPending = false;
    const asin = asinFromURL();
    updateInlineReviewAverage(asin);
    updateSellerBox(asin, urlChanged);
    updateSellerOffers();
    if (asin === currentASIN) return;
    currentASIN = asin;
    if (!asin) { activeController?.abort(); host.remove(); return; }
    if (!host.isConnected) document.body.append(host);
    start(asin);
  }
  if (/^\/(?:s(?:\/|$)|hz\/mobile\/mission(?:\/|$)|mh(?:\/|$))/.test(location.pathname)) startListingRatings();
  checkProduct();
  const sellerMounts = '#sellerProfileTriggerId, #seller-name, #aod-container, a[href*="seller="]';
  const pageMounts = `#averageCustomerReviews_feature_div, #averageCustomerReviews, #ask_feature_div, #buyNow_feature_div,
    #buyNow, #buy-now-button, #page-section-feedback, #feedback-table, #rating-dropdown,
    #sentiment-filtering-rating-dropdown-nativeId, ${sellerMounts}`;
  new MutationObserver(changes => {
    if (pageTimer !== null) return;
    const relevant = changes.some(({target, type, addedNodes, removedNodes, oldValue}) => {
      if (type === 'attributes') return target.matches(pageMounts) || !!oldValue?.includes('seller=');
      const element = target.nodeType === 1 ? target : target.parentElement;
      if (element?.closest(sellerMounts)) return true;
      return [...addedNodes, ...removedNodes].some(node => node.nodeType === 1
        && (node.matches(pageMounts) || (node.firstElementChild && node.querySelector(pageMounts))));
    });
    if (relevant) pageTimer = setTimeout(() => { pageTimer = null; checkProduct(); }, 100);
  }).observe(document.body, {childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['id', 'href'], attributeOldValue: true});
  // URL changes do not always arrive with a DOM mutation.
  setInterval(() => {
    if (pageURL !== location.href) checkProduct();
    else if (sellerFilterPending) applyLinkedSellerFilter();
    if (Date.now() >= sellerRowsRollover) observeSellerRows(sellerObservedTable);
    for (const controller of sellerControllers.values()) {
      if (controller.following) controller.poll();
      else if (controller.running && sellerRequests.state.until > Date.now()) controller.render();
    }
  }, 1000);
})();
