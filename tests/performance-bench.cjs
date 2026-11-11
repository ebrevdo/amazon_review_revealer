// Synthetic CPU/allocation workloads; no browser or Amazon requests.
// Compare files with: node --expose-gc tests/performance-bench.cjs /path/to/userscript.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scriptPath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'amazon-review-history.user.js'));
const source = fs.readFileSync(scriptPath, 'utf8');
const api = require(scriptPath);
const count = 10000, asin = 'B000CARD01';
const origin = 'https://www.amazon.com';
const STARS = ['one_star', 'two_star', 'three_star', 'four_star', 'five_star'];
const rows = Array.from({length: count}, (_, i) => ({id: `R${i.toString(36).padStart(8, '0').toUpperCase()}`,
  date: '2026-11-04', stars: 5}));
function section(first, last) {
  const start = source.indexOf(first), end = source.indexOf(last, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

async function scanReviews() {
  const target = api.newReviewState(asin);
  let mergeCalls = 0, progressEnumerations = 0, progressIDs = 0, saves = 0;
  const keys = target.records.keys;
  target.records.keys = function() {
    progressEnumerations++; progressIDs += this.size;
    return keys.call(this);
  };
  const doc = (star, page) => {
    const start = (page - 1) * 10, available = star === 5 ? count : 0;
    return {records: star === 5 ? rows.slice(start, start + 10) : [], expected: available,
      next: start + 10 < available ? {pageNumber: String(page + 1), nextPageToken: String(start + 10)} : null,
      querySelectorAll: () => []};
  };
  const collect = vm.runInNewContext(section('  function reviewURL', '  const REVIEW_AVERAGE_STYLES')
    + section('  async function collect(', '  function readDateSelection') + '\ncollect;', {
    URL, URLSearchParams, STARS, PAGE_SIZE: 10, DAY: 86400000, MAX_CONCURRENT_REQUESTS: 5, location: {origin},
    validReviewScan: api.validReviewScan,
    mergeReviews: (...args) => { mergeCalls++; return api.mergeReviews(...args); },
    scheduleCacheSave: state => { if (++saves % 20 === 0) state.prepareCache?.(); },
    readReviews: page => ({records: page.records, invalid: 0}), expectedCount: page => page.expected,
    nextPage: page => page.next,
    reviewClient: (signal, onRequest) => ({bootstrap: async href => {
      onRequest();
      const star = STARS.indexOf(new URL(href).searchParams.get('filterByStar')) + 1;
      return {star, doc: doc(star, 1)};
    }, page: async (meta, job, paging) => { onRequest(); return doc(meta.star, Number(paging.pageNumber)); }})
  });
  await collect(target, new AbortController().signal, {onUpdate() {}});
  assert.equal(target.records.size, count);
  assert.deepEqual([...target.expected], [0, 0, 0, 0, count]);
  assert.equal(target.scan, null);
  return {reviews: count, requests: target.requests, mergeCalls, progressEnumerations, progressIDs};
}

const entries = Array.from({length: 10000}, (_, i) => ({asin: String(i), saved: (i * 7919) % 10000, bytes: 1024}));
function checkCacheBudget() {
  for (let i = 0; i < 100; i++) assert.equal(api.cacheEvictions(entries).length, 0);
  return {entries: entries.length, checks: 100};
}
const summaryTarget = api.newReviewState(asin);
for (const row of rows) summaryTarget.records.set(row.id, row);
function summarizeReviews() {
  let total = 0;
  for (let i = 0; i < 100; i++) total += api.collectedReviewStats(summaryTarget).count;
  assert.equal(total, count * 100);
  return {reviews: count, summaries: 100};
}

async function measure(name, work) {
  await work();
  const durations = [];
  let details;
  for (let i = 0; i < 5; i++) {
    global.gc?.();
    const start = performance.now();
    details = await work();
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  return {name, medianMs: Number(durations[2].toFixed(2)), ...details};
}

(async () => {
  const results = [];
  for (const [name, work] of [['review scan', scanReviews], ['cache budget', checkCacheBudget], ['review summaries', summarizeReviews]]) {
    results.push(await measure(name, work));
  }
  console.log(JSON.stringify({script: scriptPath, runtime: process.version, results}, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
