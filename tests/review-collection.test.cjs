const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {newReviewState, collectedReviewStats, mergeReviews, validReviewScan, encodeCache, decodeCache,
  retryingRequestPool, retryAfterMs, streamFragments} = require('../amazon-review-history.user.js');
const source = fs.readFileSync(require.resolve('../amazon-review-history.user.js'), 'utf8');
const origin = 'https://www.amazon.com', asin = 'B000CARD01';
const STARS = ['one_star', 'two_star', 'three_star', 'four_star', 'five_star'];
const row = (id, stars = 5) => ({id, stars, date: '2026-11-03'});
const settle = () => new Promise(resolve => setImmediate(resolve));
function section(first, last) {
  const start = source.indexOf(first), end = source.indexOf(last, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}
const doc = (records = [], expected = 0, next = null) => ({records, expected, next, querySelectorAll: () => []});

function collector(pull) {
  const calls = [];
  const collect = vm.runInNewContext(section('  function reviewURL', '  const REVIEW_AVERAGE_STYLES')
    + section('  async function collect(', '  function readDateSelection') + '\ncollect;', {
    URL, URLSearchParams, STARS, PAGE_SIZE: 10, DAY: 86400000, MAX_CONCURRENT_REQUESTS: 5, location: {origin},
    mergeReviews, validReviewScan, scheduleCacheSave() {},
    readReviews: value => ({records: value.records, invalid: 0}), expectedCount: value => value.expected,
    nextPage: value => value.next,
    reviewClient: signal => ({bootstrap: async href => {
      signal.throwIfAborted();
      const url = new URL(href), job = {asin: url.pathname.split('/').at(-1),
        stars: STARS.indexOf(url.searchParams.get('filterByStar')) + 1, sort: url.searchParams.get('sortBy'),
        variant: url.searchParams.get('formatType') === 'current_format', reviewer: url.searchParams.get('reviewerType'),
        media: url.searchParams.get('mediaType')};
      calls.push({...job, page: '1'});
      return {...job, doc: await pull(job, '1', signal)};
    }, page: async (meta, job, paging) => {
      signal.throwIfAborted();
      calls.push({...meta, doc: undefined, page: paging.pageNumber});
      return pull(meta, paging.pageNumber, signal);
    }})
  });
  return {collect, calls};
}

test('starts the primary lists in priority order on fresh scans and older checkpoints', async () => {
  const h = collector(() => doc());
  const order = [1, 5, 2, 4, 3];
  await h.collect(newReviewState(asin), new AbortController().signal, {onUpdate() {}});
  assert.deepEqual(h.calls.map(call => call.stars), order);

  const target = newReviewState(asin);
  const jobs = [5, 4, 3, 2, 1].map(stars => ({stars, sort: 'recent', variant: null, reviewer: 'all_reviews',
    media: 'all_contents', paging: null, seen: [], signatures: [], expected: null, done: false}));
  target.cached = {records: [], expected: [0, 0, 0, 0, 0], scan: {asin, updated: Date.now(), checked: [], jobs}};
  h.calls.length = 0;
  await h.collect(target, new AbortController().signal, {onUpdate() {}});
  assert.equal(target.resumed, true);
  assert.deepEqual(h.calls.map(call => call.stars), order);
});

test('a failed initial list still searches alternate sorts and learns its advertised count', async () => {
  const h = collector(job => {
    if (job.stars !== 5) return doc();
    if (job.sort === 'recent') throw new Error('initial list failed');
    return doc([row('RHELPFUL1'), row('RHELPFUL2')], 2);
  });
  const target = newReviewState(asin);
  await h.collect(target, new AbortController().signal, {onUpdate() {}});
  assert.equal(target.records.size, 2);
  assert.deepEqual([...target.expected], [0, 0, 0, 0, 2]);
  assert.ok(h.calls.some(call => call.stars === 5 && call.sort === 'helpful'));
  assert.equal(target.lists.find(list => list.stars === 5 && list.sort === 'recent').stopReason, 'error');
});

test('a failure after the first page retains its reviews and starts fallback lists', async () => {
  const h = collector((job, page) => {
    if (job.stars !== 5) return doc();
    if (job.sort === 'helpful') return doc([row('RHELPFUL1'), row('RHELPFUL2')], 3);
    if (page === '2') throw new Error('page two failed');
    return doc([row('RINITIAL1')], 3, {pageNumber: '2', nextPageToken: 'page-two'});
  });
  const target = newReviewState(asin);
  await h.collect(target, new AbortController().signal, {onUpdate() {}});
  assert.deepEqual(new Set(target.records.keys()), new Set(['RINITIAL1', 'RHELPFUL1', 'RHELPFUL2']));
  const failed = target.lists.find(list => list.stars === 5 && list.sort === 'recent');
  assert.equal(failed.found, 1);
  assert.equal(failed.error, 'page two failed');
});

test('searches selector variants absent from every review already read', async () => {
  const sibling = 'B000CARD02';
  const h = collector(job => {
    if (job.stars !== 5) return doc();
    if (job.variant && job.asin === sibling) return doc([row('RVARIANT1')], 1);
    return doc([row('RCOMMON1')], 2);
  });
  const target = newReviewState(asin);
  await h.collect(target, new AbortController().signal, {selectorVariants: new Set([sibling]), onUpdate() {}});
  assert.equal(target.records.size, 2);
  assert.ok(h.calls.some(call => call.asin === sibling && call.variant));
});

test('short repeat visits refresh the head and resume older pages without treating saved rows as fresh', async () => {
  const h = collector((job, page) => job.stars !== 5 ? doc() : doc([row(`RREVIEW${page}`)], 4,
    Number(page) < 4 ? {pageNumber: String(Number(page) + 1), nextPageToken: `cursor-${Number(page) + 1}`} : null));
  const first = newReviewState(asin), stop = new AbortController();
  await h.collect(first, stop.signal, {onUpdate() {
    if (first.records.has('RREVIEW2')) stop.abort(new Error('leaving page'));
  }});
  assert.equal(first.scan.jobs.find(job => job.stars === 5).paging.pageNumber, '3');
  assert.equal(validReviewScan(first.scan), true);
  const cached = await decodeCache(await encodeCache([...first.records.values(), row('RUNVERIFIED')], first.expected, first.scan));
  assert.ok(cached.scan);
  const second = newReviewState(asin); second.cached = cached;
  const before = h.calls.length;
  await h.collect(second, new AbortController().signal, {onUpdate() {}});
  const resumed = h.calls.slice(before).filter(call => call.stars === 5);
  assert.deepEqual(resumed.map(call => call.page), ['1', '3', '4']);
  assert.equal(second.resumed, true);
  assert.equal(second.records.has('RREVIEW4'), true);
  assert.equal(second.records.has('RREVIEW2'), false);
  assert.equal(collectedReviewStats(second).count, 5, 'unverified cached reviews stay visible');
  second.running = false;
  assert.equal(collectedReviewStats(second).complete, false, 'a resumed cursor cannot certify saved review identities');
  assert.equal(second.scan, null);
});

test('expired review cursors start a fresh scan while retaining saved history for display', async () => {
  const h = collector((job, page) => job.stars !== 5 ? doc() : doc([row(`RREVIEW${page}`)], 2,
    page === '1' ? {pageNumber: '2'} : null));
  const first = newReviewState(asin), stop = new AbortController();
  await h.collect(first, stop.signal, {onUpdate() { if (first.records.size) stop.abort(new Error('leaving')); }});
  first.scan.updated = Date.now() - 86400001;
  const second = newReviewState(asin);
  second.cached = {records: [...first.records.values()], expected: [...first.expected], scan: first.scan};
  await h.collect(second, new AbortController().signal, {onUpdate() {}});
  assert.equal(second.resumed, false);
  assert.equal(second.records.size, 2);
});

test('updates the star totals when an existing review changes and reuses an unchanged snapshot', () => {
  const target = newReviewState(asin);
  const first = row('RREVIEW1', 5);
  target.records.set(first.id, first);
  const initial = collectedReviewStats(target);
  target.records.set(first.id, {...first});
  assert.equal(collectedReviewStats(target).records, initial.records);
  target.records.set(first.id, {...first, stars: 2});
  const updated = collectedReviewStats(target);
  assert.deepEqual(updated.counts, [0, 1, 0, 0, 0]);
  assert.equal(updated.mean, 2);
  assert.equal(initial.records[0].stars, 5);
});

test('invalid saved progress is discarded without losing cached review metadata', async () => {
  const records = [row('RSAVED123')], expected = [0, 0, 0, 0, 2];
  const scan = {asin, updated: Date.now(), checked: ['RSAVED123'], jobs: [{stars: 5, sort: 'recent', variant: null,
    reviewer: 'all_reviews', media: 'all_contents', paging: {pageNumber: '2'}, seen: ['RSAVED123'], signatures: [], expected: 2, done: false}]};
  assert.deepEqual((await decodeCache(await encodeCache(records, expected, scan))).scan, scan);
  for (const invalid of [{...scan, checked: ['RABSENT123']}, {...scan, jobs: [{...scan.jobs[0], variant: 'https://example.com/'}]},
    {...scan, jobs: [{...scan.jobs[0], paging: {unexpected: 'value'}}]}]) {
    const decoded = await decodeCache(await encodeCache(records, expected, invalid));
    assert.deepEqual(decoded.records, records);
    assert.equal(decoded.scan, undefined);
  }
});

test('queued cache writes freeze their cursor and record snapshots before later pages mutate them', async () => {
  const target = newReviewState(asin), written = [];
  target.records.set('RREVIEW1', row('RREVIEW1')); target.expected = [0, 0, 0, 0, 3];
  target.scan = {asin, updated: Date.now(), checked: ['RREVIEW1'], jobs: [{stars: 5, sort: 'recent', variant: null,
    reviewer: 'all_reviews', media: 'all_contents', paging: {pageNumber: '2'}, seen: ['RREVIEW1'], signatures: [], expected: 3, done: false}]};
  const save = vm.runInNewContext(section('  function saveCache', '  function scheduleCacheSave') + '\nsaveCache;', {
    cacheWriteQueue: Promise.resolve(), state: {}, MAX_CACHE_BYTES: 100 * 1024 * 1024, mergeReviews, encodeCache,
    writeCacheEntry: async entry => { written.push(entry); }
  });
  const first = save(target);
  target.records.set('RREVIEW2', row('RREVIEW2'));
  target.scan.checked.push('RREVIEW2'); target.scan.jobs[0].seen.push('RREVIEW2'); target.scan.jobs[0].paging.pageNumber = '3';
  const second = save(target);
  target.scan = null;
  await Promise.all([first, second]);
  const snapshots = await Promise.all(written.map(entry => decodeCache(entry.data)));
  assert.deepEqual(snapshots.map(snapshot => snapshot.records.length), [1, 2]);
  assert.deepEqual(snapshots.map(snapshot => snapshot.scan.jobs[0].paging.pageNumber), ['2', '3']);
});

test('saving during an active scan materializes current progress and releases its preparation hook on completion', async () => {
  let release;
  const h = collector((job, page) => {
    if (job.stars !== 5) return doc();
    if (page === '1') return doc([row('RREVIEW1')], 2, {pageNumber: '2', nextPageToken: 'cursor-two'});
    return new Promise(resolve => { release = () => resolve(doc([row('RREVIEW2')], 2)); });
  });
  const target = newReviewState(asin), written = [];
  const work = h.collect(target, new AbortController().signal, {onUpdate() {}});
  await settle();
  const save = vm.runInNewContext(section('  function saveCache', '  function scheduleCacheSave') + '\nsaveCache;', {
    cacheWriteQueue: Promise.resolve(), state: {}, MAX_CACHE_BYTES: 100 * 1024 * 1024, mergeReviews, encodeCache,
    writeCacheEntry: async entry => { written.push(entry); }
  });
  await save(target);
  const snapshot = await decodeCache(written[0].data);
  assert.deepEqual(snapshot.scan.checked, ['RREVIEW1']);
  const list = snapshot.scan.jobs.find(job => job.stars === 5);
  assert.deepEqual(list.seen, ['RREVIEW1']);
  assert.equal(list.paging.pageNumber, '2');
  assert.equal(list.signatures.length, 1);
  release(); await work;
  assert.equal(target.records.size, 2);
  assert.equal(target.prepareCache, null);
  assert.equal(target.scan, null);
});

test('concurrent family cache loads share one decode and do not retain a stale decoded snapshot', async () => {
  const parent = 'B000FAM001', key = `family:${parent}`, cacheLoads = new Map();
  let reads = 0, decodes = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  let snapshot = {records: [row('RSAVED123')], saved: 1, cacheKey: key, bytes: 100, expected: [0, 0, 0, 0, 1]};
  const load = vm.runInNewContext(section('  function loadDecodedEntry', '  async function writeCacheEntry') + '\nloadCache;', {
    cacheLoads, mergeCachedHistory: require('../amazon-review-history.user.js').mergeCachedHistory,
    productFamilies: {lookup: async () => parent},
    readCacheEntry: async id => { if (id === key) { reads++; return snapshot; } return null; },
    decodeCacheEntry: async entry => { if (!entry) return null; decodes++; await gate; return entry; }
  });
  const work = Promise.all(['B000CARD01', 'B000CARD02', 'B000CARD03'].map(load));
  await settle();
  assert.equal(reads, 1);
  assert.equal(decodes, 1);
  release();
  const values = await work;
  assert.ok(values.every(value => value.records === snapshot.records));
  assert.equal(cacheLoads.size, 0, 'resolved cache loads must release their decoded snapshot');
  snapshot = {...snapshot, saved: 2, records: [row('RNEWSAVED')]};
  assert.equal((await load('B000CARD01')).records[0].id, 'RNEWSAVED');
  assert.equal(reads, 2);
  assert.equal(decodes, 2);
});

test('failed cache loads are released so a later load can retry', async () => {
  const cacheLoads = new Map();
  let failing = true;
  const load = vm.runInNewContext(section('  function loadDecodedEntry', '  async function writeCacheEntry') + '\nloadCache;', {
    cacheLoads, mergeCachedHistory() {}, productFamilies: {lookup: async () => null},
    readCacheEntry: async () => { if (failing) throw new Error('cache busy'); return {records: []}; },
    decodeCacheEntry: async entry => entry
  });
  assert.equal(await load(asin), null);
  assert.equal(cacheLoads.size, 0);
  failing = false;
  assert.deepEqual([...(await load(asin)).records], []);
  assert.equal(cacheLoads.size, 0);
});

test('an older decode cannot remove a newer load after a cache write invalidates its key', async () => {
  const cacheLoads = new Map(), releases = [];
  let version = 1;
  const load = vm.runInNewContext(section('  function loadDecodedEntry', '  async function loadCache') + '\nloadDecodedEntry;', {
    cacheLoads, readCacheEntry: async () => version,
    decodeCacheEntry: entry => new Promise(resolve => releases.push(() => resolve(entry)))
  });
  const first = load(asin); await settle();
  cacheLoads.delete(asin); version = 2;
  const second = load(asin); await settle();
  releases[0](); assert.equal(await first, 1);
  assert.equal(cacheLoads.get(asin), second, 'finishing a stale decode must leave the newer shared load intact');
  releases[1](); assert.equal(await second, 2);
  assert.equal(cacheLoads.size, 0);
});

test('upgrading an existing cache builds the budget and leaves its snapshots in place', async () => {
  const request = {}, existing = {result: [
    {asin: 'B000CARD01', saved: 1, data: {size: 12}}, {asin: 'seller:365d:A1234', saved: 2, data: {size: 8}}
  ]}, indexes = [], metadataWrites = [];
  const products = {createIndex: (...args) => indexes.push(args), getAll: () => existing};
  const db = {createObjectStore: name => {
    assert.equal(name, 'metadata');
    return {put(value, key) { metadataWrites.push([key, {...value}]); }};
  }};
  const open = vm.runInNewContext(section('  function openCache', '  async function readCacheEntry') + '\nopenCache;', {
    cacheDBPromise: null, cacheEvictions: require('../amazon-review-history.user.js').cacheEvictions,
    indexedDB: {open(name, version) {
      assert.equal(name, 'amazon-review-history');
      assert.equal(version, 2);
      return request;
    }}
  });
  const pending = open();
  request.result = db;
  request.transaction = {objectStore(name) { assert.equal(name, 'products'); return products; }};
  request.onupgradeneeded({oldVersion: 1});
  existing.onsuccess();
  request.onsuccess();
  assert.equal(await pending, db);
  assert.deepEqual(indexes, [['saved', 'saved']]);
  assert.deepEqual(metadataWrites, [['usage', {bytes: 20, count: 2}]]);
});

for (const overBudget of [false, true]) test(`committed cache writes invalidate ${overBudget ? 'replaced, migrated, and evicted' : 'only replaced and migrated'} pending loads`, async () => {
  const cacheLoads = new Map(['product', 'legacy', 'old', 'unrelated'].map(key => [key, Promise.resolve(key)]));
  const usage = {result: {bytes: 400, count: 4}}, reads = [], removed = [], updates = [];
  const entry = (asin, size) => ({asin, saved: 1, data: {size}});
  const oldest = {result: {value: entry('old', 100), delete: () => removed.push('old')}};
  let cursorReads = 0;
  const products = {get(key) {
    const request = {result: entry(key, 100)};
    reads.push(request);
    return request;
  }, put() {}, delete: key => removed.push(key), index: () => ({openCursor: () => { cursorReads++; return oldest; }})};
  const transaction = {objectStore: name => name === 'products' ? products : {get: () => usage, put: value => updates.push(value)}};
  const write = vm.runInNewContext(section('  async function writeCacheEntry', '  function saveCache') + '\nwriteCacheEntry;', {
    cacheLoads, openCache: async () => ({transaction: () => transaction}),
    MAX_CACHE_BYTES: overBudget ? 350 : 500, MAX_CACHE_PRODUCTS: 4
  });
  const work = write(entry('product', 250), ['legacy']);
  await settle();
  assert.deepEqual(reads.map(request => request.result.asin), ['product', 'legacy']);
  for (const request of [...reads, usage]) request.onsuccess();
  assert.equal(cursorReads, Number(overBudget));
  if (overBudget) oldest.onsuccess();
  assert.deepEqual({...updates[0]}, {bytes: overBudget ? 350 : 450, count: overBudget ? 2 : 3});
  assert.equal(cacheLoads.size, 4, 'uncommitted changes must not invalidate shared reads');
  transaction.oncomplete(); await work;
  assert.deepEqual([...cacheLoads.keys()], overBudget ? ['unrelated'] : ['old', 'unrelated']);
  assert.deepEqual(removed, overBudget ? ['legacy', 'old'] : ['legacy']);
});

test('a minimized product panel updates its summary without rebuilding hidden chart data', () => {
  const target = newReviewState(asin), nodes = new Map(), calls = [];
  target.records.set('RREVIEW1', row('RREVIEW1'));
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {hidden: false, value: 'day', classList: {toggle() {}}});
    return nodes.get(selector);
  };
  $('.panel').hidden = true;
  const render = vm.runInNewContext(section('  function render() {', '  function renderCacheNote') + '\nrender;', {
    state: target, collectedReviewStats, performance, $, root: {}, currentASIN: asin,
    productRequests: {state: {paused: false}}, GROUP_LABELS: {day: 'Daily'}, binnedHistory: null,
    renderReviewAverage(root, data) { calls.push(['average', data.count]); }, updateInlineReviewAverage() {},
    renderCacheNote() {}, binReviews: () => { calls.push(['bins']); return {grouping: 'day', bins: []}; },
    renderLegend() {}, renderCoverage() {}, renderChart: () => calls.push(['chart'])
  });
  render();
  assert.equal($('.launcher').textContent, 'Review history · 1');
  assert.deepEqual(calls, [['average', 1]]);
  target.records.set('RREVIEW2', row('RREVIEW2')); render();
  assert.equal($('.launcher').textContent, 'Review history · 2');
  assert.deepEqual(calls.at(-1), ['average', 2]);
  $('.panel').hidden = false; render();
  assert.equal(calls.filter(([type]) => type === 'bins').length, 1);
  assert.equal(calls.filter(([type]) => type === 'chart').length, 1);
  render();
  assert.equal(calls.filter(([type]) => type === 'bins').length, 1, 'a status-only update reuses the existing bins');
});

test('minimizing releases chart data and DOM, then opening renders the current data again', () => {
  const panel = {}, resizeHandle = {}, launcher = {};
  let cleared = 0, selectionCleared = 0, rendered = 0;
  const selection = {replaceChildren() { selectionCleared++; }};
  const controls = vm.runInNewContext('let chartData = {bins: ["old chart"]}, binnedHistory = {};\n'
    + section('  function setPanelMinimized', '  function panelWidthBounds')
    + '\n({setPanelMinimized, chartData: () => chartData});', {
    panel, resizeHandle,
    $: selector => ({'.launcher': launcher, '.period-reviews': selection})[selector] || {replaceChildren() { cleared++; }},
    render() { rendered++; }
  });
  controls.setPanelMinimized(true);
  assert.equal(panel.hidden, true);
  assert.equal(cleared, 1);
  assert.equal(selection.hidden, true);
  assert.equal(selectionCleared, 1);
  assert.equal(controls.chartData(), null);
  assert.equal(rendered, 0);
  controls.setPanelMinimized(false);
  assert.equal(panel.hidden, false);
  assert.equal(rendered, 1);
});

function virtualClock() {
  let time = 0, sequence = 0;
  const timers = new Map();
  const options = {now: () => time,
    setTimer: (callback, delay) => { timers.set(++sequence, {callback, at: time + delay}); return sequence; },
    clearTimer: id => timers.delete(id)};
  return {options, async finish(promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let step = 0; step < 100; step++) {
      await settle();
      if (done) return promise;
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      assert.ok(next, 'request queue stalled');
      timers.delete(next[0]); time = next[1].at; next[1].callback();
    }
    assert.fail('request queue did not settle');
  }};
}

function clientFixture(replies, clock, pauseOnChallenge = true) {
  const calls = [];
  class DOMParser {
    parseFromString(text) {
      return {querySelector(selector) {
        if (selector.startsWith('#captchacharacters') && text.includes('captcha')) return {};
        if (selector.startsWith('form[name="signIn"]') && text.includes('sign-in')) return {};
        if (selector === '#cr-state-object' && text.includes('loader')) return {getAttribute: () => text.includes('bad-json') ? 'invalid'
          : JSON.stringify({reviewsAjaxUrl: '/portal/customer-reviews/ajax/reviews/get/ref=test', asin})};
        return null;
      }, querySelectorAll: () => []};
    }
  }
  const queue = retryingRequestPool(3, {...clock.options, random: () => 0, pauseOnChallenge});
  const client = vm.runInNewContext(section('  function checkResponse', '  async function collect(') + '\nreviewClient;', {
    DOMParser, URL, URLSearchParams, AbortSignal, STARS, PAGE_SIZE: 10, location: {origin}, retryAfterMs, streamFragments,
    fetch: async (url, options) => {
      calls.push({url, options, at: clock.options.now()});
      const reply = replies.shift() || '<html loader>';
      return {ok: true, text: async () => reply};
    }
  });
  return {client, queue, calls};
}

for (const challenge of ['captcha', 'sign-in']) test(`${challenge} pauses every queued review request until explicitly resumed`, async () => {
  const clock = virtualClock(), h = clientFixture([`<html ${challenge}>`, '<html loader>', '<html loader>'], clock);
  const client = h.client(new AbortController().signal, () => {}, h.queue);
  const first = client.bootstrap(`${origin}/portal/customer-reviews/${asin}`);
  await settle();
  assert.equal(h.queue.state.paused, true);
  const other = client.bootstrap(`${origin}/portal/customer-reviews/B000CARD02`);
  await settle();
  assert.equal(h.calls.length, 1, 'another card must not issue requests during a challenge');
  h.queue.resume();
  const result = await clock.finish(Promise.all([first, other]));
  assert.equal(result.length, 2);
  assert.equal(h.calls.length, 3);
  assert.equal(h.queue.state.paused, false);
  assert.equal(h.calls.filter(call => call.url.endsWith(asin)).length, 2, 'resume retries the blocked request');
});

test('a paused request can be stopped without waiting for manual resume', async () => {
  const clock = virtualClock(), h = clientFixture(['<html captcha>'], clock), stop = new AbortController();
  const request = h.client(stop.signal, () => {}, h.queue).bootstrap(`${origin}/portal/customer-reviews/${asin}`);
  const rejected = assert.rejects(request, /stopped/);
  await settle();
  stop.abort(new Error('stopped'));
  await rejected;
  assert.equal(h.calls.length, 1);
});

test('queues without a resume control reject challenges instead of waiting indefinitely', async () => {
  const clock = virtualClock(), h = clientFixture(['<html captcha>'], clock, false);
  await assert.rejects(h.client(new AbortController().signal, () => {}, h.queue).bootstrap(`${origin}/portal/customer-reviews/${asin}`), /CAPTCHA/);
  assert.equal(h.queue.state.paused, false);
  assert.equal(h.calls.length, 1);
});

for (const bad of ['<html missing>', '<html loader bad-json>']) test(`a malformed loader response is retried inside the shared request queue: ${bad}`, async () => {
  const clock = virtualClock(), h = clientFixture([bad, '<html loader>'], clock);
  await clock.finish(h.client(new AbortController().signal, () => {}, h.queue).bootstrap(`${origin}/portal/customer-reviews/${asin}`));
  assert.deepEqual(h.calls.map(call => call.at), [0, 5000]);
});

test('an unreadable streamed page retries the same cursor after shared backoff', async () => {
  const clock = virtualClock(), h = clientFixture(['not a stream', '<html review-page>'], clock);
  const meta = {asin, endpoint: `${origin}/portal/customer-reviews/ajax/reviews/get/ref=test`, csrf: 'test'};
  const job = {stars: 5, sort: 'recent', variant: null, reviewer: 'all_reviews', media: 'all_contents'};
  await clock.finish(h.client(new AbortController().signal, () => {}, h.queue).page(meta, job, {pageNumber: '7', nextPageToken: 'saved-cursor'}));
  assert.deepEqual(h.calls.map(call => call.at), [0, 5000]);
  assert.equal(h.calls[0].options.body, h.calls[1].options.body);
  assert.equal(new URLSearchParams(h.calls[1].options.body).get('nextPageToken'), 'saved-cursor');
});
