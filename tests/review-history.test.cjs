const assert = require('node:assert/strict');
const {test} = require('node:test');
const {parseDate, binReviews, bucketRange, reviewPointGroups, isComplete, streamFragments, mergeReviews, encodeCache, decodeCache, cacheEvictions} = require('../amazon-review-history.user.js');
const {sellerCountStats, requestPool, retryAfterMs, retryingRequestPool, validSellerCounts, newSellerScan, sellerPublishedCounts, setSellerPublishedCounts, sellerScanTotals, sellerScanComplete, sellerFeedbackPage, scanSellerFeedback, encodeSellerScan, decodeSellerScan} = require('../amazon-review-history.user.js');
const records = require('./fixtures/B0B2NDZB3N.json');

test('parses calendar dates without depending on the local timezone', () => {
  assert.equal(parseDate('Reviewed in Mexico on June 24, 2023'), '2023-06-24');
  assert.equal(parseDate('Reviewed in the United States on February 29, 2024'), '2024-02-29');
  assert.equal(parseDate('2026-10-26T17:00:00Z'), '2026-10-26');
  assert.equal(parseDate('February 29, 2023'), null);
  assert.equal(parseDate('2026-02-30'), null);
  assert.equal(parseDate('Yesterday'), null);
});

test('groups the verified live dataset monthly and preserves all five rating counts', () => {
  const {grouping, bins} = binReviews(records);
  assert.equal(grouping, 'month');
  assert.equal(bins.length, 51);
  assert.equal(bins[0].date, '2022-08-01');
  assert.equal(bins.at(-1).date, '2026-10-01');
  assert.deepEqual(bins.reduce((totals, b) => totals.map((n, i) => n + b.counts[i]), [0, 0, 0, 0, 0]), [38, 17, 18, 12, 88]);
  assert.deepEqual(bins.at(-1).totals, [38, 17, 18, 12, 88]);
  assert.ok(bins.some(b => b.counts.every(n => n === 0)), 'empty months must be represented');
  assert.equal(bins.flatMap(b => b.ids.flat()).length, 173, 'drilldowns must include every collected ID exactly once');
});

test('drilldown ranges include the entire calendar bucket, including leap days', () => {
  assert.deepEqual(bucketRange('2024-02-12', 'month'), {from: '2024-02-01', to: '2024-02-29'});
  assert.deepEqual(bucketRange('2025-01-01', 'week'), {from: '2024-12-30', to: '2025-01-05'});
  assert.deepEqual(bucketRange('2026-10-31', 'day'), {from: '2026-10-31', to: '2026-10-31'});
});

test('cumulative counts carry through an empty period while keeping period review IDs separate', () => {
  const {bins} = binReviews([
    {id: 'RFIRST123', date: '2026-10-01', stars: 1},
    {id: 'RSECOND12', date: '2026-10-03', stars: 1},
    {id: 'RTHIRD123', date: '2026-10-03', stars: 5}
  ], 'day');
  assert.deepEqual(bins.map(bin => bin.totals), [[1, 0, 0, 0, 0], [1, 0, 0, 0, 0], [2, 0, 0, 0, 1]]);
  assert.deepEqual(bins.map(bin => bin.ids[0]), [['RFIRST123'], [], ['RSECOND12']]);
});

test('groups points by their cumulative height and skips ratings with no reviews in the period', () => {
  assert.deepEqual([...reviewPointGroups({counts: [2, 0, 1, 3, 0], totals: [7, 7, 4, 7, 0]})], [[7, [0, 3]], [4, [2]]]);
  assert.deepEqual([...reviewPointGroups({counts: [0, 0, 0, 0, 0], totals: [7, 7, 4, 7, 0]})], []);
});

test('selects day or week bins for shorter histories and aligns weeks to Monday', () => {
  const rows = [{date: '2024-12-31', stars: 1}, {date: '2025-01-05', stars: 5}];
  assert.equal(binReviews(rows).grouping, 'day');
  assert.deepEqual(binReviews(rows, 'week').bins.map(b => b.date), ['2024-12-30']);
  assert.equal(binReviews([...rows, {date: '2025-06-01', stars: 2}]).grouping, 'week');
  assert.deepEqual(binReviews([], 'auto'), {grouping: 'month', bins: []});
});

test('requires a known count and complete coverage for every star rating', () => {
  assert.equal(isComplete(records, [38, 17, 18, 12, 88]), true);
  assert.equal(isComplete(records.slice(1), [38, 17, 18, 12, 88]), false);
  assert.equal(isComplete(records, [null, 17, 18, 12, 88]), false);
  assert.equal(isComplete(records, [38, 17, 18, 12, 88], ['Request failed']), false);
  assert.equal(isComplete([], [0, 0, 0, 0, 0]), true);
});

test('decodes Amazon fragment responses as data without executing commands', () => {
  const text = ['&&&', JSON.stringify(['replace', '#count', '<div>88 matching customer reviews</div>']),
    '&&&', JSON.stringify(['append', '#list', '<li data-hook="review">row</li>']),
    '&&&', JSON.stringify(['script', 'throw new Error("must not execute")']), '&&&', JSON.stringify(['loaded'])].join('');
  assert.deepEqual(streamFragments(text), ['<div>88 matching customer reviews</div>', '<li data-hook="review">row</li>']);
  assert.deepEqual(streamFragments('<html>full page</html>'), ['<html>full page</html>']);
  assert.throws(() => streamFragments('invalid response'), /unreadable/);
});

test('summarizes pagination commands without retaining review text or executing scripts', () => {
  const summary = {};
  const response = [
    ['append', '#reviews', '<li>private review text</li>'],
    ['replace', '#pager', '<a data-hook="show-more-button">More</a>'],
    ['script', 'throw new Error("must not execute")']
  ].map(command => JSON.stringify(command)).join('&&&');
  assert.equal(streamFragments(response, summary).length, 2);
  assert.deepEqual({...summary.operations}, {append: 1, replace: 1, script: 1});
  assert.equal(summary.pagerOperation, 'replace');
  assert.ok(!JSON.stringify(summary).includes('private review text'));
  assert.ok(!JSON.stringify(summary).includes('throw new Error'));
});

test('retains Amazon update fragments so pagination can continue past the second page', () => {
  const pager = '<a data-hook="show-more-button" data-reviews-state-param=\'{"pageNumber":"3","nextPageToken":"cursor-for-page-three"}\'>Show 10 more reviews</a>';
  const response = [
    ['append', '#cm_cr-review_list', '<li data-hook="review" id="RSECONDPAGE">Review metadata</li>'],
    ['update', '#filter-info-section', '<div>1,278 matching customer reviews</div>'],
    ['update', '#cm_cr-pagination_bar', pager],
    ['script', 'throw new Error("must not execute")'], ['loaded']
  ].map(command => JSON.stringify(command)).join('&&&');
  const summary = {}, fragments = streamFragments(response, summary);
  assert.ok(fragments.includes(pager), 'discarding update fragments loses the cursor for page three');
  assert.equal(fragments.length, 3);
  assert.equal(summary.pagerOperation, 'update');
  assert.ok(fragments.every(fragment => !fragment.includes('throw new Error')));
});

test('compresses cached history without losing dates, ratings, review links, or coverage', async () => {
  const expected = [38, 17, 18, 12, 88];
  const data = await encodeCache(records, expected);
  assert.ok(data.size < Buffer.byteLength(JSON.stringify(records)) / 2);
  assert.deepEqual(await decodeCache(data), {records, expected});
  assert.deepEqual(await decodeCache(await encodeCache([], [0, 0, 0, 0, 0])), {records: [], expected: [0, 0, 0, 0, 0]});
});

test('ignores corrupt or incompatible caches without creating reviews', async () => {
  assert.equal(await decodeCache(new Blob(['not gzip'])), null);
  for (const payload of [[2, [0, 0, 0, 0, 0], []], [1, [0, 0], []],
    [1, [0, 0, 0, 0, 0], [['R123456', 20000, 9]]],
    [1, [0, 0, 0, 0, 0], [['invalid ID', 20000, 5]]]]) {
    const data = await new Response(new Blob([JSON.stringify(payload)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
    assert.equal(await decodeCache(data), null);
  }
});

test('merges cached history for display but requires fresh records to verify completeness', () => {
  const changed = {...records[0], stars: records[0].stars === 1 ? 5 : 1};
  const added = {id: 'RNEWREVIEW123', date: '2026-10-31', stars: 5};
  const merged = mergeReviews(records, [changed, added]);
  assert.equal(merged.length, records.length + 1);
  assert.deepEqual(merged.find(r => r.id === changed.id), changed);
  assert.deepEqual(merged.find(r => r.id === added.id), added);
  assert.equal(isComplete([records[0]], [38, 17, 18, 12, 88]), false);
  assert.equal(mergeReviews([], [changed, added]).some(r => r.id === records[1].id), false);
});

test('evicts oldest snapshots to enforce both byte and product limits', () => {
  const entries = [{asin: 'new', saved: 3, bytes: 60}, {asin: 'old', saved: 1, bytes: 40}, {asin: 'middle', saved: 2, bytes: 30}];
  assert.deepEqual(cacheEvictions(entries, 100, 3), ['old']);
  assert.deepEqual(cacheEvictions(entries, 1000, 1), ['old', 'middle']);
  assert.deepEqual(cacheEvictions(entries, 60, 1), ['old', 'middle']);
  assert.deepEqual(cacheEvictions(entries, 130, 3), []);
  const atCapacity = Array.from({length: 10000}, (_, i) => ({asin: String(i), saved: i, bytes: 1}));
  assert.deepEqual(cacheEvictions(atCapacity), []);
  assert.deepEqual(cacheEvictions([...atCapacity, {asin: 'extra', saved: 10000, bytes: 1}]), ['0']);
  assert.deepEqual(cacheEvictions([{asin: 'large', saved: 0, bytes: 100 * 1024 * 1024}]), []);
  assert.deepEqual(cacheEvictions([{asin: 'large', saved: 0, bytes: 100 * 1024 * 1024 + 1}]), ['large']);
});

const sellerFixtureTime = Date.parse('2026-10-31T12:00:00Z');

function cursorPage(total, params, size = 5) {
  const offset = Number(params.lastEvaluatedKey || 0), star = Number(params.fromRating);
  const end = Math.min(total, offset + size);
  return {totalcount: '0', isEmpty: offset >= total, hasNextPage: false, lastEvaluatedKey: end > offset ? String(end) : null,
    details: Array.from({length: Math.max(0, end - offset)}, (_, i) => ({rating: star,
      ratingData: {date: 'October 31, 2026', wasSuppressed: (offset + i) % 4 === 0}}))};
}

test('counts original and filtered feedback live through cursors despite false next-page flags', async () => {
  const scan = newSellerScan(sellerFixtureTime), updates = [], calls = [];
  let active = 0, peak = 0;
  await scanSellerFeedback(async params => {
    calls.push(params); peak = Math.max(peak, ++active);
    await Promise.resolve(); active--;
    return cursorPage(12, params);
  }, 'ADI0JFTP1MJH3', scan, state => updates.push(sellerScanTotals(state)));
  assert.equal(sellerScanComplete(scan), true);
  assert.deepEqual(sellerScanTotals(scan), {all: [12, 12, 12, 12, 12], counted: [9, 9, 9, 9, 9]});
  assert.ok(updates.some(update => update.all.some(n => n === 5)), 'partial counts should be available immediately');
  assert.ok(peak <= 5);
  assert.ok(calls.every(p => p.pageNumber === '0' && p.timePeriod === '365d' && p.includePartiallySuppressed === 'true'));
  assert.ok(calls.some(p => p.lastEvaluatedKey === '10'), 'must continue beyond hasNextPage=false');
});

test('resumes a large seller from the saved cursor without rereading its earlier entries', async () => {
  const scan = newSellerScan(sellerFixtureTime);
  for (const state of scan.stars) state.done = true;
  scan.stars[0] = {all: 100000, counted: 75000, cursor: '100000', head: 'saved-head', lastDate: '2026-10-31', done: false};
  const calls = [];
  await scanSellerFeedback(async params => { calls.push(params); return cursorPage(100012, params); }, 'ADI0JFTP1MJH3', scan);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].lastEvaluatedKey, '100000');
  assert.equal(scan.stars[0].all, 100012);
  assert.equal(scan.stars[0].counted, 75009);
});

test('handles empty groups, partial final batches, and repeated terminal batches without double counting', async () => {
  for (const total of [0, 1, 4, 5, 6, 9, 10, 11]) {
    const scan = newSellerScan(sellerFixtureTime);
    await scanSellerFeedback(async params => cursorPage(total, params), 'ADI0JFTP1MJH3', scan);
    assert.ok(scan.stars.every(state => state.all === total && state.done && state.head));
  }
  const scan = newSellerScan(sellerFixtureTime);
  await scanSellerFeedback(async params => {
    if (params.lastEvaluatedKey === '5') return cursorPage(5, {...params, lastEvaluatedKey: null});
    return cursorPage(5, params);
  }, 'ADI0JFTP1MJH3', scan);
  assert.ok(scan.stars.every(state => state.all === 5 && state.done));
});

test('refuses nonadvancing live cursors and inconsistent response metadata', async () => {
  await assert.rejects(scanSellerFeedback(async params => ({...cursorPage(20, {...params, lastEvaluatedKey: null}),
    hasNextPage: true}), 'ADI0JFTP1MJH3', newSellerScan(sellerFixtureTime)), /repeated.*cursor/);
  assert.throws(() => sellerFeedbackPage({}, 1), /usable seller-feedback page/);
  assert.throws(() => sellerFeedbackPage({details: [{rating: 1, ratingData: {}}]}, 1), /format/);
  assert.throws(() => sellerFeedbackPage({details: [{rating: 2, ratingData: {date: 'October 31, 2026', wasSuppressed: false}}]}, 1), /format/);
});

test('reuses prefetched head responses and supports larger batches when the server permits them', async () => {
  const heads = Array.from({length: 5}, (_, i) => cursorPage(30, {fromRating: String(i + 1)}, 100));
  const scan = newSellerScan(sellerFixtureTime); let requests = 0;
  await scanSellerFeedback(async params => { requests++; return cursorPage(30, params, 100); }, 'ADI0JFTP1MJH3', scan, () => {}, heads);
  assert.equal(requests, 5, 'only terminal confirmation requests are needed');
  assert.ok(scan.stars.every(state => state.all === 30 && state.done));
});

test('stores compact 12-month count checkpoints without review records or contents', async () => {
  const scan = newSellerScan(sellerFixtureTime);
  scan.stars[0] = {all: 100000, counted: 75000, cursor: 'opaque-resume-cursor', head: 'head-fingerprint', lastDate: '2026-10-31', done: false};
  scan.paused = true;
  const data = await encodeSellerScan(scan);
  assert.ok(data.size < 1024);
  assert.deepEqual(await decodeSellerScan(data), scan);
  assert.equal(await decodeSellerScan(new Blob(['corrupt'])), null);
  assert.equal(await decodeSellerScan(await encodeCache(records, [38, 17, 18, 12, 88])), null);
  assert.equal(validSellerCounts(sellerScanTotals(scan)), true);
});

test('computes statistics from original stars rather than the filtered subset', () => {
  assert.deepEqual(sellerCountStats([20, 0, 0, 0, 80]), {total: 100, mean: 4.2, positive: 80});
  assert.equal(sellerCountStats([2, 0, 0, 0, 2]).mean, 3);
  assert.equal(sellerCountStats([0, 0, 0, 0, 2]).mean, 5);
  assert.equal(sellerCountStats([1, 2, 3, 4, 5]).mean, 55 / 15);
  assert.deepEqual(sellerCountStats([0, 0, 0, 0, 0]), {total: 0, mean: null, positive: null});
});

test('shares the request limit across sellers and cancels queued work without sending it', async () => {
  const run = requestPool(2), releases = [], started = [], cancel = new AbortController();
  const work = id => () => new Promise(resolve => { started.push(id); releases.push(resolve); });
  const first = run(work('first')), second = run(work('second'));
  const cancelled = run(work('cancelled'), cancel.signal);
  const skipped = assert.rejects(cancelled, /cancelled/);
  const third = run(work('third'));
  await Promise.resolve();
  assert.deepEqual(started, ['first', 'second']);
  cancel.abort(new Error('cancelled'));
  releases.shift()();
  await first;
  // Flush promise continuations without adding a timer to the test.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['first', 'second', 'third']);
  releases.forEach(resolve => resolve());
  await Promise.all([first, second, third, skipped]);
  await assert.rejects(run(() => assert.fail('aborted task ran'), cancel.signal), /cancelled/);
  await assert.rejects(run(() => { throw new Error('request failed'); }), /request failed/);
  assert.equal(await run(() => 42), 42, 'a failed request must release its slot');
});


test('enforces the 365-day cutoff even if Amazon returns lifetime feedback', async () => {
  const scan = newSellerScan(Date.parse('2026-10-31T12:00:00Z'));
  let calls = 0;
  await scanSellerFeedback(async params => {
    calls++;
    return {hasNextPage: true, lastEvaluatedKey: 'older-history', details: [
      {rating: Number(params.fromRating), ratingData: {date: 'October 31, 2026', wasSuppressed: false}},
      {rating: Number(params.fromRating), ratingData: {date: 'October 31, 2025', wasSuppressed: true}},
      {rating: Number(params.fromRating), ratingData: {date: 'October 30, 2025', wasSuppressed: false}}
    ]};
  }, 'ADI0JFTP1MJH3', scan);
  assert.equal(calls, 5, 'older history must not be requested');
  assert.deepEqual(sellerScanTotals(scan), {all: [2, 2, 2, 2, 2], counted: [1, 1, 1, 1, 1]});
  assert.equal(sellerScanComplete(scan), true);
});

// Advance only the scheduler's fake clock; backoff tests never sleep in real time.
function virtualClock() {
  let time = 0, sequence = 0;
  const timers = new Map();
  const options = {
    now: () => time,
    setTimer: (callback, delay) => { const id = ++sequence; timers.set(id, {callback, at: time + delay}); return id; },
    clearTimer: id => timers.delete(id)
  };
  return {options, timers, async finish(promise, onIdle) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let steps = 0; steps < 1000; steps++) {
      await new Promise(resolve => setImmediate(resolve));
      if (done) return promise;
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next && onIdle) { onIdle(); continue; }
      assert.ok(next, 'scheduler stalled without a timer');
      timers.delete(next[0]); time = next[1].at; next[1].callback();
    }
    assert.fail('scheduler did not settle');
  }};
}

const serviceError = (status, retryAfter = 0) => Object.assign(new Error(`HTTP ${status}`), {status, retryAfterMs: retryAfter});

test('spaces seller requests with jitter and caps all sellers at three concurrent pulls', async () => {
  const clock = virtualClock(), starts = [], releases = [];
  let jitter = 0;
  const queue = retryingRequestPool(3, {...clock.options, random: () => (jitter++ % 2 ? .8 : .2)});
  const jobs = Array.from({length: 7}, (_, i) => queue(() => {
    starts.push(clock.options.now());
    return new Promise(resolve => releases.push(() => resolve(i)));
  }));
  // Advance time until the third in-flight request; no fourth may start yet.
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 2; i++) {
    const pending = [...clock.timers.values()][0];
    // Use a short standalone timer promise to let finish drive the same clock.
    await clock.finish(new Promise(resolve => clock.options.setTimer(resolve, pending.at - clock.options.now())));
  }
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 100 && starts[1] - starts[0] <= 200);
  assert.ok(starts[2] - starts[1] >= 100 && starts[2] - starts[1] <= 200);
  assert.notEqual(starts[1] - starts[0], starts[2] - starts[1]);
  releases.splice(0).forEach(release => release());
  assert.deepEqual(await clock.finish(Promise.all(jobs), () => releases.splice(0).forEach(release => release())), [0, 1, 2, 3, 4, 5, 6]);
});

test('a 503 cools down every seller, honors Retry-After, and retries without a request burst', async () => {
  const clock = virtualClock(), events = [];
  const queue = retryingRequestPool(3, {...clock.options, random: () => 0});
  let attempts = 0;
  const first = queue(() => {
    events.push(['first', clock.options.now()]);
    if (++attempts === 1) throw serviceError(503, 7000);
    return 'recovered';
  });
  const other = queue(() => { events.push(['other seller', clock.options.now()]); return 'other'; });
  assert.deepEqual(await clock.finish(Promise.all([first, other])), ['recovered', 'other']);
  assert.deepEqual(events, [['first', 0], ['other seller', 7000], ['first', 7500]]);
  assert.equal(queue.state.limit, 1);
});

test('retries the exact saved cursor without counting a seller page twice', async () => {
  const clock = virtualClock(), queue = retryingRequestPool(3, {...clock.options, random: () => 0});
  const scan = newSellerScan(sellerFixtureTime), calls = [];
  let failed = false;
  await clock.finish(scanSellerFeedback(params => queue(() => {
    calls.push([params.fromRating, params.lastEvaluatedKey]);
    if (params.fromRating === '1' && params.lastEvaluatedKey === '5' && !failed) {
      failed = true; throw serviceError(503);
    }
    return cursorPage(7, params);
  }), 'ADI0JFTP1MJH3', scan));
  assert.equal(calls.filter(([star, cursor]) => star === '1' && cursor === '5').length, 2);
  assert.deepEqual(sellerScanTotals(scan), {all: [7, 7, 7, 7, 7], counted: [5, 5, 5, 5, 5]});
});

test('backoff is bounded, leaves permanent errors alone, and can be cancelled immediately', async () => {
  const clock = virtualClock(), queue = retryingRequestPool(3, {...clock.options, random: () => 0});
  let attempts = 0;
  await assert.rejects(clock.finish(queue(() => { attempts++; throw serviceError(503); })), /HTTP 503/);
  assert.equal(attempts, 6);
  const permanentClock = virtualClock(), permanent = retryingRequestPool(3, {...permanentClock.options, random: () => 0});
  await assert.rejects(permanent(() => { throw serviceError(403); }), /HTTP 403/);
  assert.equal(permanentClock.timers.size, 0);
  const cancelClock = virtualClock(), controller = new AbortController();
  const cancelled = retryingRequestPool(3, {...cancelClock.options, random: () => 0});
  const pending = cancelled(() => { throw serviceError(503); }, controller.signal);
  const rejected = assert.rejects(pending, /stopped/);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('stopped'));
  await rejected;
  assert.equal(cancelClock.timers.size, 0);
});

test('reads Retry-After delays and drains aborted star workers before saving their counts', async () => {
  const now = Date.parse('2026-11-02T12:00:00Z');
  assert.equal(retryAfterMs('7', now), 7000);
  assert.equal(retryAfterMs('Mon, 02 Nov 2026 12:01:00 GMT', now), 60000);
  assert.equal(retryAfterMs(null, now), 0);
  assert.equal(retryAfterMs('invalid', now), 0);
  assert.equal(retryAfterMs('Mon, 02 Nov 2026 11:00:00 GMT', now), 0);
  const controller = new AbortController(), scan = newSellerScan(sellerFixtureTime);
  let active = 0;
  await assert.rejects(scanSellerFeedback(async params => {
    active++;
    try {
      await new Promise(resolve => setImmediate(resolve));
      controller.signal.throwIfAborted();
      if (params.fromRating === '1') throw serviceError(503);
      return cursorPage(0, params);
    } finally { active--; }
  }, 'ADI0JFTP1MJH3', scan, () => {}, [], error => controller.abort(error)), /HTTP 503/);
  assert.equal(active, 0, 'all workers must have stopped before the caller saves the checkpoint');
});

test('uses exact published 4/5-star counts without requesting their feedback pages', async () => {
  const scan = newSellerScan(sellerFixtureTime), calls = [];
  setSellerPublishedCounts(scan, [0, 3, 4, 100000, 900000]);
  assert.equal(scan.stars[3].all, 100000);
  assert.equal(scan.stars[4].all, 900000);
  await scanSellerFeedback(async params => {
    calls.push(Number(params.fromRating));
    return {details: [{rating: Number(params.fromRating), ratingData: {date: 'October 31, 2026', wasSuppressed: true}}]};
  }, 'ADI0JFTP1MJH3', scan);
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(sellerScanTotals(scan), {all: [1, 1, 1, 100000, 900000], counted: [0, 0, 0, 100000, 900000]});
  assert.equal(sellerScanComplete(scan), true);
  assert.equal(scan.stars[0].all, 1, 'a published zero must not hide suppressed low-star feedback');
});

test('refreshes published high-star counts while preserving a partially scanned low-star cursor', async () => {
  const scan = newSellerScan(sellerFixtureTime);
  scan.stars[0] = {all: 100000, counted: 75000, cursor: '100000', head: 'low-star-head', lastDate: '2026-10-31', done: false};
  scan.stars[1].done = true; scan.stars[2].done = true;
  scan.stars[4] = {all: 50000, counted: 50000, cursor: 'old-high-cursor', head: 'old-high-head', lastDate: '2026-10-31', done: false};
  setSellerPublishedCounts(scan, [75000, 0, 0, 300, 2958]);
  const calls = [];
  await scanSellerFeedback(async params => { calls.push(params); return cursorPage(100002, params); }, 'AG670YE9WDQRF', scan);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].lastEvaluatedKey, '100000');
  assert.ok(calls.every(params => params.fromRating === '1'));
  assert.equal(scan.stars[0].all, 100002);
  assert.deepEqual(sellerScanTotals(scan).all.slice(3), [300, 2958]);
  assert.deepEqual(await decodeSellerScan(await encodeSellerScan(scan)), scan);
});

test('falls back to scanning high stars when exact published counts are unavailable', async () => {
  const scan = newSellerScan(sellerFixtureTime), calls = [];
  setSellerPublishedCounts(scan, [0, 0, 0, 30, 70]);
  setSellerPublishedCounts(scan, null);
  assert.equal(scan.stars[3].done, false);
  assert.equal(scan.stars[4].all, 0, 'discard the published seed before counting actual rows');
  await scanSellerFeedback(async params => { calls.push(Number(params.fromRating)); return cursorPage(1, params); }, 'ADI0JFTP1MJH3', scan);
  assert.deepEqual([...new Set(calls)], [1, 2, 3, 4, 5]);
  assert.deepEqual(sellerScanTotals(scan).all, [1, 1, 1, 1, 1]);
});

test('rejects incomplete aggregate payloads rather than treating missing counts as zero', () => {
  const data = {ratingCountWithText: 6212, star1CountWithText: 2474, star2CountWithText: 274,
    star3CountWithText: 206, star4CountWithText: 300, star5CountWithText: 2958};
  assert.deepEqual(sellerPublishedCounts(data), [2474, 274, 206, 300, 2958]);
  assert.deepEqual(sellerPublishedCounts({...data, star5CountWithText: '2958'}), [2474, 274, 206, 300, 2958]);
  assert.equal(sellerPublishedCounts(null), null);
  assert.equal(sellerPublishedCounts({}), null);
  assert.equal(sellerPublishedCounts({...data, star4CountWithText: null}), null);
  assert.equal(sellerPublishedCounts({...data, star4CountWithText: undefined}), null);
  assert.equal(sellerPublishedCounts({...data, ratingCountWithText: 0}), null);
  assert.deepEqual(sellerPublishedCounts({ratingCountWithText: 0, ...Object.fromEntries([1, 2, 3, 4, 5].map(star => [`star${star}CountWithText`, 0]))}), [0, 0, 0, 0, 0]);
});
