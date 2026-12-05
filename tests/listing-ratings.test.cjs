const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {newReviewState, collectedReviewStats, productASIN, isComplete, matchesReviewCounts, requestPool, compareCollectedProducts, sellerCountStats,
  createReviewFamilyResolver, mergeCachedHistory, mergeReviews, validReviewScan, syncCarouselVisibility} = require('../amazon-review-history.user.js');
const source = fs.readFileSync(require.resolve('../amazon-review-history.user.js'), 'utf8');
const origin = 'https://www.amazon.com';
const stars = ['one_star', 'two_star', 'three_star', 'four_star', 'five_star'];
const row = (id, rating) => ({id, stars: rating, date: '2026-11-03'});

function section(first, last) {
  const start = source.indexOf(first), end = source.indexOf(last, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('extracts product IDs from ordinary and sponsored links without following other origins', () => {
  for (const path of ['/Shoes/dp/B0F2GQQNFK/ref=x', '/gp/product/B0F2GQQNFK', '/gp/aw/d/b0f2gqqnfk']) {
    assert.equal(productASIN(path, origin), 'B0F2GQQNFK');
    assert.equal(productASIN(`/sspa/click?url=${encodeURIComponent(path)}`, origin), 'B0F2GQQNFK');
  }
  for (const path of [undefined, '/dp/short', 'https://example.com/dp/B0F2GQQNFK',
    '/sspa/click?url=https%3A%2F%2Fexample.com%2Fdp%2FB0F2GQQNFK']) assert.equal(productASIN(path, origin), null);
});

test('keeps product averages independent and distinguishes saved coverage from a verified refresh', () => {
  const first = newReviewState('B000CARD01'), second = newReviewState('B000CARD02');
  first.cached = {records: [row('RONE12345', 1), row('RTWO12345', 5)]};
  first.records.set('RONE12345', row('RONE12345', 3));
  assert.equal(collectedReviewStats(first).mean, 4);
  assert.equal(collectedReviewStats(first).count, 2);
  assert.equal(collectedReviewStats(second).mean, null);
  first.running = false; first.expected = [0, 0, 1, 0, 1];
  assert.equal(collectedReviewStats(first).complete, false);
  first.records.set('RTWO12345', row('RTWO12345', 5));
  assert.equal(collectedReviewStats(first).complete, true);
});

test('distinguishes rechecked cached reviews from newly discovered review IDs', () => {
  const target = newReviewState('B000CARD01');
  target.cached = {records: [row('RCACHED01', 1), row('RCACHED02', 5)]};
  target.records.set('RCACHED01', row('RCACHED01', 3));
  let stats = collectedReviewStats(target);
  assert.equal(stats.count, 2); assert.equal(stats.checked, 1); assert.equal(stats.added, 0);
  target.records.set('RNEWREVIEW', row('RNEWREVIEW', 4));
  stats = collectedReviewStats(target);
  assert.equal(stats.count, 3); assert.equal(stats.checked, 2); assert.equal(stats.added, 1);
});

test('sorts uncollected products first, then collected score or count with stable ties', () => {
  const item = (index, mean, count, complete = false, attempted = false) => ({index, data: {mean, count, complete}, attempted});
  const items = [item(0, 3, 20), item(1, 5, 2), {index: 2, data: null}, item(3, null, 0, false, true),
    item(4, null, 0, true), item(5, 5, 8), {index: 6, data: null}];
  const order = mode => [...items].sort((a, b) => compareCollectedProducts(a, b, mode)).map(item => item.index);
  assert.deepEqual(order('score'), [2, 6, 3, 1, 5, 0, 4]);
  assert.deepEqual(order('count'), [2, 6, 3, 0, 5, 1, 4]);
  assert.deepEqual(order('amazon'), [0, 1, 2, 3, 4, 5, 6]);
});

test('collects two products concurrently through one limit without mixing records', async () => {
  const targets = ['B000CARD01', 'B000CARD02'].map(newReviewState);
  const calls = [], releases = [], pool = requestPool(3);
  let active = 0, peak = 0;
  const collect = vm.runInNewContext(section('  function reviewURL', '  const REVIEW_AVERAGE_STYLES')
    + section('  async function collect(', '  function readDateSelection') + '\ncollect;', {
    URL, URLSearchParams, mergeReviews, validReviewScan, STARS: stars, PAGE_SIZE: 10, MAX_CONCURRENT_REQUESTS: 5, location: {origin},
    readReviews: doc => ({records: doc.records, invalid: 0}), expectedCount: doc => doc.expected,
    nextPage: doc => doc.next, scheduleCacheSave() {},
    reviewClient(signal, onRequest, runRequest) {
      const request = (asin, star, page) => runRequest(async () => {
        onRequest(); calls.push({asin, star, page}); peak = Math.max(peak, ++active);
        await new Promise(resolve => releases.push(resolve));
        active--; signal.throwIfAborted();
        return {expected: 2, records: [row(`R${asin}${star}${page}`, star)],
          next: page === 1 ? {pageNumber: '2'} : null, querySelectorAll: () => []};
      }, signal);
      return {bootstrap: async href => {
        const url = new URL(href), asin = url.pathname.split('/').at(-1), star = stars.indexOf(url.searchParams.get('filterByStar')) + 1;
        return {asin, star, doc: await request(asin, star, 1)};
      }, page: (meta, job, paging) => request(meta.asin, meta.star, Number(paging.pageNumber))};
    }
  });
  let done = false;
  const work = Promise.all(targets.map(target => collect(target, new AbortController().signal, {onUpdate() {}, runRequest: pool})));
  work.finally(() => { done = true; });
  for (let step = 0; !done && step < 100; step++) { await settle(); releases.splice(0).forEach(resolve => resolve()); }
  await work;
  assert.equal(peak, 3);
  for (const target of targets) {
    assert.equal(target.records.size, 10);
    assert.ok([...target.records.keys()].every(id => id.includes(target.asin)));
    assert.deepEqual([...target.expected], [2, 2, 2, 2, 2]);
  }
  assert.equal(calls.length, 20);
});

for (const repeated of [false, true]) test(`reports ${repeated ? 'repeated cursors' : 'missing next-page controls'} without claiming complete coverage`, async () => {
  const next = {pageNumber: '2', nextPageToken: 'opaque-cursor'};
  const doc = (star, page = 1) => ({expected: star === 5 ? 30 : 0,
    records: star === 5 ? Array.from({length: 10}, (_, i) => row(`RPAGE${page}${i}`, 5)) : [],
    next: star === 5 && (page === 1 || repeated) ? next : null,
    arhStreamSummary: page === 2 ? {requestedPage: '2', nextButtons: Number(repeated), operations: {append: 1}} : undefined,
    querySelectorAll: () => []});
  const collect = vm.runInNewContext(section('  function reviewURL', '  const REVIEW_AVERAGE_STYLES')
    + section('  async function collect(', '  function readDateSelection') + '\ncollect;', {
    URL, URLSearchParams, mergeReviews, validReviewScan, STARS: stars, PAGE_SIZE: 10, MAX_CONCURRENT_REQUESTS: 5, location: {origin},
    readReviews: value => ({records: value.records, invalid: 0}), expectedCount: value => value.expected,
    nextPage: value => value.next, scheduleCacheSave() {},
    reviewClient: () => ({bootstrap: async href => {
      const star = stars.indexOf(new URL(href).searchParams.get('filterByStar')) + 1;
      return {star, doc: doc(star)};
    }, page: async meta => doc(meta.star, 2)})
  });
  const target = newReviewState('B000CARD01');
  await collect(target, new AbortController().signal, {onUpdate() {}});
  const stopped = target.lists.filter(list => list.stars === 5);
  assert.ok(stopped.length > 0);
  for (const list of stopped) {
    assert.equal(list.found, 20); assert.equal(list.limited, true);
    assert.equal(list.stopReason, repeated ? 'repeated-cursor' : 'no-next-page');
    assert.equal(list.lastResponse.nextButtons, Number(repeated));
  }
  assert.equal(isComplete([...target.records.values()], target.expected), false);
});

test('saving one product does not cancel another product’s pending cache write', () => {
  const timers = new Map(), saved = [], first = newReviewState('B000CARD01'), second = newReviewState('B000CARD02');
  let id = 0;
  const api = vm.runInNewContext(section('  function scheduleCacheSave', '  function reviewURL')
    + '\n({scheduleCacheSave, flushCacheSave});', {
    setTimeout: callback => { timers.set(++id, callback); return id; },
    clearTimeout: key => timers.delete(key), saveCache: target => saved.push(target.asin)
  });
  api.scheduleCacheSave(first); api.scheduleCacheSave(second); api.scheduleCacheSave(second);
  api.flushCacheSave(first);
  assert.equal(timers.size, 1);
  for (const callback of timers.values()) callback();
  assert.deepEqual(saved, ['B000CARD01', 'B000CARD02']);
});

function listingHarness({families = {}, familyIndex = [], productReviews = {}, atomicMoves = true, beforeCacheRead = () => {}} = {}) {
  let intersection, mutation, mutationOptions, resize, scroll, transition, now = 0, nextTimer = 0;
  const timers = new Map(), cache = new Map(), calls = [], saved = [], cards = [], identityCalls = [], cacheReads = [];
  const setTimer = (callback, delay) => {
    const id = ++nextTimer;
    timers.set(id, {callback, at: now + delay});
    return id;
  };
  const productFamilies = createReviewFamilyResolver({load: async () => familyIndex});
  class Host {
    constructor(tag) { this.localName = tag; this.dataset = {}; this.elements = new Map(); this.children = []; this.style = {}; }
    append(child) { this.children.push(child); child.parentElement = this; }
    attachShadow() {
      if (this.localName === 'li') throw new Error('List items cannot host a shadow root');
      return this.shadowRoot = this;
    }
    querySelector(selector) {
      if (!this.elements.has(selector)) this.elements.set(selector, {setAttribute() {}, addEventListener(type, callback) { this[type] = callback; }});
      return this.elements.get(selector);
    }
    remove() {
      if (this.anchor?.nextElementSibling === this) this.anchor.nextElementSibling = null;
      if (this.anchor?.previousElementSibling === this) this.anchor.previousElementSibling = null;
      if (this.parentElement?.action === this) this.parentElement.action = null;
    }
  }
  const makeGroup = ({viewport = null} = {}) => {
    const group = {children: [], style: {overflowAnchor: 'auto'}, isConnected: true, parentElement: viewport, offset: 0,
      closest: selector => selector === '.a-carousel-viewport' ? viewport : null};
    const move = (node, anchor) => {
      if (node === anchor) return;
      group.children.splice(group.children.indexOf(node), 1);
      group.children.splice(anchor === null ? group.children.length : group.children.indexOf(anchor), 0, node);
    };
    group.insertBefore = (node, anchor) => { node.onDisconnect?.(); move(node, anchor); };
    if (atomicMoves) group.moveBefore = move;
    return group;
  };
  const container = makeGroup();
  const bar = {visible: true, getClientRects() { return this.visible ? [{}] : []; },
    append(host) { this.host = host; host.parentElement = this; }};
  const tabAnchor = {after(host) { this.nextElementSibling = host; host.anchor = this; }};
  const content = {before(host) { this.previousElementSibling = host; host.anchor = this; }};
  const clippedTabStrip = {after(host) { this.nextElementSibling = host; host.anchor = this; }};
  const tabs = {closest: selector => selector === '#intent-switcher' ? tabAnchor : clippedTabStrip};
  const makeCard = (asin, dataAttribute = true, {list = false, parent = container, active = true, carousel = false, mission = false, rated = true} = {}) => {
    const attributes = new Map();
    const card = {asin, active, isConnected: true, parentElement: parent, style: {position: ''}, height: 100,
      clientLeft: 0, clientTop: 0, append(action) { this.action = action; action.parentElement = this; }, closest(selector) {
      if (selector === '.a-carousel-card') return carousel ? card : null;
      if (selector === '.intent-content') return mission ? {} : null;
      return null;
    },
      getClientRects: () => card.active ? [{}] : [],
      getBoundingClientRect: () => {
        const left = parent.offset + parent.children.indexOf(card) * 100;
        return {left, right: left + 100, top: 0, bottom: card.height, width: 100, height: card.height};
      },
      getAttribute(name) {
        if (name === 'data-asin') return dataAttribute ? card.asin : null;
        return attributes.get(name) ?? null;
      },
      setAttribute: (name, value) => attributes.set(name, String(value)), contains: node => node === card.row,
      querySelector: selector => selector.startsWith('a[href') ? card.link
        : ({'.a-icon-star-small, .a-icon-star-mini, .a-icon-star': rated ? card.icon : null,
          'img.s-image': rated ? card.image : null, '.image img, img': card.image})[selector] || null,
      querySelectorAll: selector => selector.includes(' img') ? [card.image] : [card.link],
      matches: selector => selector === '.a-carousel-card' ? carousel : true};
    if (carousel) {
      const position = parent.children.length + 1;
      const hidden = !!parent.parentElement && (position - 1) * 100 >= parent.parentElement.width;
      card.style.visibility = hidden ? 'hidden' : 'visible';
      attributes.set('aria-hidden', String(hidden)); attributes.set('aria-posinset', String(position));
    }
    card.row = {after(host) { this.nextElementSibling = host; host.anchor = this; }};
    card.link = {textContent: 'Trail shoe', getAttribute: () => `/Shoes/dp/${card.asin}`, closest: () => card.row};
    card.icon = {isConnected: true, closest(selector) {
      if (selector === 'a[href]') return null;
      if (selector === '.a-row, .a-section') return card.row;
      if (list && !selector.split(',').some(part => part.trim() === 'li')) return null;
      return card;
    }};
    card.image = {tagName: 'IMG', isConnected: true, closest: selector => selector === 'a[href]' ? card.link : card,
      getBoundingClientRect() {
        const {left} = card.getBoundingClientRect();
        return {right: left + 88, bottom: 50, width: 76, height: 42};
      }};
    card.discovery = rated ? card.icon : card.image;
    cards.push(card); parent.children.push(card); return card;
  };
  const runRequest = task => task();
  runRequest.state = {paused: false, message: ''};
  runRequest.resume = () => { runRequest.state.paused = false; runRequest.state.message = ''; };
  const cacheEntry = asin => cache.has(asin) ? {saved: 1, bytes: 0, cacheKey: asin, ...cache.get(asin)} : null;
  const saveTarget = async target => {
    const key = target.cacheKey || target.asin;
    saved.push(key);
    const records = mergeReviews(target.cached?.records || [], [...target.records.values()]);
    if (!records.length && target.expected.every(count => count === null) && !target.scan) return;
    cache.set(key, {records, expected: [...target.expected], saved: 2, bytes: 0, cacheKey: key,
      ...(target.scan ? {scan: JSON.parse(JSON.stringify(target.scan))} : {})});
    for (const asin of target.cacheAliases || []) if (asin !== key) cache.delete(asin);
  };
  const context = {
    location: {origin}, VERSION: 'test', MAX_CARD_REQUESTS: 3, newReviewState, collectedReviewStats, isComplete, matchesReviewCounts, productASIN,
    compareCollectedProducts, requestPool, sellerCountStats, ratingCounts: records => {
      const counts = [0, 0, 0, 0, 0]; for (const record of records) counts[record.stars - 1]++; return counts;
    },
    document: {body: {}, createElement: tag => new Host(tag), addEventListener: (event, callback) => {
      if (event === 'scroll') scroll = callback;
      if (event === 'transitionend') transition = callback;
    },
      querySelector: selector => ({'#intent-tabs': tabs, '#intent-content-wrapper': content})[selector] || null,
      querySelectorAll: selector => selector === '.p13n-intuition-attribute-bar__listContainer' ? [bar]
        : cards.filter(card => card.isConnected).map(card => card.discovery)},
    setTimeout: setTimer,
    requestAnimationFrame: callback => setTimer(callback, 16),
    window: {addEventListener: (event, callback) => { if (event === 'resize') resize = callback; }},
    clearTimeout: id => timers.delete(id), AbortController, getComputedStyle: () => ({position: 'static'}),
    productFamilies, mergeCachedHistory,
    readReviews: doc => ({records: doc.records || [], invalid: 0}), checkResponse() {},
    reviewClient: (signal, onRequest, pool) => ({parseHTML: value => value, request: (url, options, decode = value => value) => pool(async () => {
      signal.throwIfAborted(); onRequest(); const asin = url.split('/').at(-1); identityCalls.push(asin);
      return decode({family: families[asin] || null, records: productReviews[asin] || []});
    }, signal)}),
    reviewFamilyFromHTML: doc => doc.family,
    retryingRequestPool(limit) { assert.equal(limit, 3); return runRequest; },
    loadCache: async asin => {
      cacheReads.push(asin);
      await beforeCacheRead(asin);
      const parent = /^[A-Z0-9]{10}$/.test(asin) ? await productFamilies.lookup(asin) : null;
      if (!parent) return cacheEntry(asin);
      const key = `family:${parent}`, legacy = cacheEntry(asin), merged = mergeCachedHistory(legacy, cacheEntry(key));
      return merged ? {...merged, cacheKey: key, legacyASINs: legacy ? [asin] : []} : null;
    },
    flushCacheSave: saveTarget, saveCache: saveTarget,
    collect: (target, signal, options) => new Promise((resolve, reject) => {
      calls.push({target, signal, options, resolve, reject});
      signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    }),
    renderReviewAverage(scope, data) { scope.data = {...data}; },
    REVIEW_AVERAGE_STYLES: '', reviewAverageMarkup: () => '',
    ResizeObserver: class { observe() {} unobserve() {} },
    IntersectionObserver: class { constructor(callback) { intersection = callback; } observe() {} unobserve() {} },
    MutationObserver: class { constructor(callback) { mutation = callback; } observe(target, options) { mutationOptions = options; } }
  };
  const start = vm.runInNewContext(section('  const PRODUCT_CARD_SELECTOR', "\n  const host = document.createElement('div');")
    + '\nstartListingRatings;', context);
  const show = (...visible) => intersection(cards.filter(card => card.isConnected).map(card => ({target: card,
    isIntersecting: visible.includes(card), intersectionRatio: visible.includes(card) ? .8 : 0})));
  const button = card => card.action.shadowRoot.querySelector('button');
  const click = (...selected) => {
    for (const card of selected) if (!button(card).disabled) button(card).click({preventDefault() {}, stopPropagation() {}});
  };
  const sortSelect = () => (bar.visible ? bar.host.children[0] : content.previousElementSibling).shadowRoot.querySelector('select');
  return {makeCard, cache, cacheReads, calls, saved, start, show, click, button, runRequest, container, makeGroup, bar, tabAnchor, content, clippedTabStrip, sortSelect, identityCalls,
    async sortTo(mode) { const select = sortSelect(); select.value = mode; select.change(); await settle(); },
    async tick(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); }
      await settle();
    },
    async changed() {
      mutation([{type: 'attributes', attributeName: 'data-asin', target: {closest: () => cards[0]}}]);
      await this.tick(150);
    },
    async nativeStyleChanged(target, attributeName = 'style') {
      if (mutationOptions.attributeFilter.includes(attributeName)) mutation([{type: 'attributes', attributeName, target}]);
      await this.tick(16);
    },
    async resized() { resize(); await this.tick(16); },
    async scrolled(target) { scroll({target}); await this.tick(16); },
    async transitioned(target) { transition({target}); await this.tick(16); }
  };
}

test('loads only local ratings until clicked, and refreshes only the selected collection', async () => {
  const h = listingHarness(), first = h.makeCard('B000CARD01', false), duplicate = h.makeCard('B000CARD01'), offscreen = h.makeCard('B000CARD02');
  h.cache.set('B000CARD01', {records: [row('RCACHED123', 4)], expected: [0, 0, 0, 1, 0]});
  h.start(); await settle(); assert.equal(h.calls.length, 0);
  h.show(first, duplicate); await settle();
  assert.deepEqual(h.identityCalls, []);
  assert.equal(h.calls.length, 0);
  assert.equal(first.row.nextElementSibling.data.mean, 4);
  assert.equal(duplicate.row.nextElementSibling.data.mean, 4);
  assert.equal(first.row.nextElementSibling.data.running, false);
  assert.equal(first.action.shadowRoot.querySelector('span').textContent, '↻');
  assert.equal(h.button(first).title, 'Refresh collected reviews');
  assert.equal(first.action.style.left, '88px');
  assert.equal(first.action.style.top, '50px');
  h.show(offscreen); await settle();
  assert.equal(offscreen.row.nextElementSibling.hidden, true);
  const icon = offscreen.action.shadowRoot.querySelector('span');
  assert.equal(icon.textContent, '★');
  assert.equal(icon.className, 'review-bubble');
  assert.equal(h.button(offscreen).title, 'Collect reviews');
  assert.deepEqual(h.identityCalls, []);
  assert.equal(h.calls.length, 0);
  h.show(first, duplicate); h.click(first, duplicate); await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].options.runRequest, h.runRequest);
  assert.equal(h.button(duplicate).disabled, true);
  h.calls[0].target.records.set('RNEW12345', row('RNEW12345', 2)); h.calls[0].options.onUpdate();
  await h.tick(200);
  assert.equal(first.row.nextElementSibling.data.mean, 3);
  h.calls[0].resolve(); await settle();
  h.show(first, duplicate); await settle();
  assert.equal(h.calls.length, 1, 'completed products must not restart on scrolling back');
  h.click(duplicate); await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].target.asin, first.asin);
  h.calls[1].resolve(); await settle();
});

for (const empty of [false, true]) test(`keeps a prefetched ${empty ? 'confirmed zero' : 'rating'} visible while loading its full snapshot`, async () => {
  let release;
  const h = listingHarness({beforeCacheRead: () => h.cacheReads.length === 2 ? new Promise(resolve => { release = resolve; }) : undefined});
  const card = h.makeCard('B000CARD01');
  h.cache.set(card.asin, {records: empty ? [] : [row('RCACHED123', 5)], expected: [0, 0, 0, 0, empty ? 0 : 1]});
  h.start(); await h.sortTo('count');
  assert.equal(h.cacheReads.length, 1);
  h.show(card); h.click(card); await settle();
  const root = card.row.nextElementSibling;
  assert.equal(h.calls.length, 0, 'hold the snapshot read before starting network collection');
  assert.equal(root.data.mean, empty ? null : 5);
  assert.equal(root.data.count, empty ? 0 : 1);
  assert.equal(root.data.running, true);
  assert.equal(root.data.complete, false, 'saved coverage must not certify the new scan');
  assert.equal(root.querySelector('.card-status').hidden, !empty);
  if (empty) assert.equal(root.querySelector('.card-status').textContent, '0 collected reviews · updating');
  release(); await settle();
  assert.equal(root.data.mean, empty ? null : 5);
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(); await settle();
});

test('shares an in-flight sorting cache read with a user-started collector', async () => {
  let release;
  const h = listingHarness({beforeCacheRead: () => new Promise(resolve => { release = resolve; })});
  const card = h.makeCard('B000CARD01');
  h.cache.set(card.asin, {records: [row('RCACHED123', 4)], expected: [0, 0, 0, 1, 0]});
  h.start(); await h.sortTo('score'); h.show(card); h.click(card); await settle();
  assert.equal(h.cacheReads.length, 1);
  assert.equal(h.calls.length, 0);
  release(); await settle();
  assert.equal(h.cacheReads.length, 1, 'the collector must reuse the pending decoded snapshot');
  assert.equal(card.row.nextElementSibling.data.mean, 4);
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(); await settle();
});

test('prioritizes visible cache reads over a large offscreen sorting backlog without exceeding three reads', async () => {
  const releases = [];
  let active = 0, peak = 0;
  const h = listingHarness({beforeCacheRead: () => {
    peak = Math.max(peak, ++active);
    return new Promise(resolve => releases.push(() => { active--; resolve(); }));
  }});
  const cards = Array.from({length: 100}, (_, i) => h.makeCard(`B${String(i).padStart(9, '0')}`));
  for (const card of cards) h.cache.set(card.asin, {records: [row('RCACHED123', 4)], expected: [0, 0, 0, 1, 0]});
  h.start(); await h.sortTo('count');
  assert.equal(h.cacheReads.length, 3);
  const visible = cards.at(-1);
  h.show(visible); await settle();
  assert.equal(h.cacheReads.length, 3, 'visibility must not bypass the read limit');
  releases.shift()(); await settle();
  assert.equal(h.cacheReads[3], visible.asin, 'the visible card must read before offscreen work');
  releases.pop()(); await settle();
  assert.equal(visible.row.nextElementSibling.data.mean, 4, 'display immediately without waiting for the full sort');
  assert.equal(visible.row.nextElementSibling.querySelector('.card-status').hidden, true);
  assert.equal(h.calls.length, 0);
  while (releases.length) { releases.splice(0).forEach(resolve => resolve()); await settle(); }
  assert.equal(peak, 3);
  assert.equal(h.cacheReads.length, cards.length, 'each product must be decoded once');
});

test('displays newly discovered family cache before any review response and reuses known family reads', async () => {
  const asin = 'B000CARD01', parent = 'B000FAM001', key = `family:${parent}`;
  for (const known of [false, true]) {
    const h = listingHarness({families: {[asin]: {parent, asins: [asin]}}, familyIndex: known ? [[asin, parent, Date.now()]] : []});
    const card = h.makeCard(asin);
    h.cache.set(key, {records: [row('RFAMILY01', 3)], expected: [0, 0, 1, 0, 0]});
    h.start(); h.show(card); h.click(card); await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(card.row.nextElementSibling.data.mean, 3, 'family ratings must appear while review requests are still pending');
    assert.equal(card.row.nextElementSibling.querySelector('.card-status').hidden, true);
    assert.equal(h.cacheReads.length, known ? 1 : 2, 'do not reread a family snapshot already loaded initially');
    assert.equal(h.identityCalls.length, known ? 0 : 1);
    h.calls[0].resolve(); await settle();
  }
});

test('continues started collections off-screen and reuses their finished results', async () => {
  const h = listingHarness(), card = h.makeCard('B000CARD01');
  h.start(); h.show(card); h.click(card); await settle();
  const call = h.calls[0];
  h.show(); await h.tick(2000);
  assert.equal(call.signal.aborted, false, 'leaving the viewport must not cancel started work');
  assert.deepEqual(h.saved, []);
  call.target.records.set('RFRESH123', row('RFRESH123', 4));
  call.target.expected = [0, 0, 0, 1, 0]; call.resolve(); await settle();
  assert.deepEqual(h.saved, ['B000CARD01']);
  assert.equal(h.cache.get(card.asin).records.length, 1, 'off-screen completion must save the final results');
  h.show(card); await settle();
  assert.equal(h.calls.length, 1, 'returning must reuse the completed collector');
  assert.equal(card.row.nextElementSibling.data.complete, true);
  assert.equal(card.row.nextElementSibling.data.mean, 4);
});

test('finishes the original product when Amazon recycles its card for another product', async () => {
  const h = listingHarness(), card = h.makeCard('B000CARD01');
  h.start(); h.show(card); h.click(card); await settle();
  const first = h.calls[0];
  card.asin = 'B000CARD02'; await h.changed(); h.show(card); await settle();
  assert.equal(h.calls.length, 1);
  h.click(card); await settle();
  const second = h.calls[1];
  assert.equal(card.row.nextElementSibling.dataset.asin, 'B000CARD02');
  assert.equal(second.target.asin, 'B000CARD02');
  h.show(); await h.tick(2000);
  assert.equal(first.signal.aborted, false);
  assert.equal(second.signal.aborted, false);
  first.target.records.set('RFIRST123', row('RFIRST123', 1)); first.resolve();
  second.target.records.set('RSECOND12', row('RSECOND12', 5)); second.resolve(); await settle();
  assert.equal(h.cache.get('B000CARD01').records[0].stars, 1);
  assert.equal(h.cache.get('B000CARD02').records[0].stars, 5);
  h.show(card); await settle();
  assert.equal(card.row.nextElementSibling.data.mean, 5);
  assert.equal(h.calls.length, 2);
});

test('reuses finished statistics after Amazon replaces the entire card element', async () => {
  const h = listingHarness(), original = h.makeCard('B000CARD01');
  h.start(); h.show(original); h.click(original); await settle();
  const call = h.calls[0];
  call.target.records.set('RNEW12345', row('RNEW12345', 4));
  call.target.expected = [0, 0, 0, 1, 0]; call.resolve(); await settle();
  original.isConnected = false;
  const replacement = h.makeCard('B000CARD01');
  await h.changed(); h.show(replacement); await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(replacement.row.nextElementSibling.data.mean, 4);
  assert.equal(replacement.row.nextElementSibling.data.complete, true);
});

for (const atomicMoves of [false, true]) test(`sorts cached and live scores and restores product slots ${atomicMoves ? 'with' : 'without'} atomic moves`, async () => {
  const h = listingHarness({atomicMoves}), low = h.makeCard('B000CARD01'), high = h.makeCard('B000CARD02'), unknown = h.makeCard('B000CARD03');
  const module = {name: 'non-product module'};
  h.container.children.splice(1, 0, module);
  h.cache.set(low.asin, {records: [row('RLOW12345', 1), row('RLOW67890', 5)], expected: [1, 0, 0, 0, 1]});
  h.cache.set(high.asin, {records: [row('RHIGH1234', 5)], expected: [0, 0, 0, 0, 1]});
  h.start(); await h.sortTo('score');
  assert.deepEqual(h.container.children, [unknown, module, high, low]);
  assert.equal(h.calls.length, 0, 'sorting saved data must not download off-screen products');
  assert.equal(h.container.style.overflowAnchor, 'none');
  h.show(unknown); h.click(unknown); await settle();
  const call = h.calls[0];
  call.target.records.set('RNEW12345', row('RNEW12345', 5)); call.options.onUpdate(); await h.tick(200);
  assert.deepEqual(h.container.children, [unknown, module, high, low], 'batch partial updates for one second');
  await h.tick(800);
  assert.deepEqual(h.container.children, [high, module, unknown, low], 'use the displayed score before collection finishes');
  call.target.expected = [0, 0, 0, 0, 1]; call.resolve(); await settle(); await h.tick(200);
  assert.deepEqual(h.container.children, [high, module, unknown, low]);
  await h.sortTo('count');
  assert.deepEqual(h.container.children, [low, module, high, unknown]);
  await h.sortTo('amazon');
  assert.deepEqual(h.container.children, [low, module, high, unknown]);
  assert.equal(h.container.style.overflowAnchor, 'auto');
  assert.equal(h.calls.length, 1);
});

test('moving cards up or down in a live sort preserves their connected state', async () => {
  const h = listingHarness(), low = h.makeCard('B000CARD01'), high = h.makeCard('B000CARD02');
  let disconnects = 0;
  low.onDisconnect = high.onDisconnect = () => { disconnects++; };
  h.cache.set(low.asin, {records: [row('RLOW12345', 1)], expected: [1, 0, 0, 0, 0]});
  h.cache.set(high.asin, {records: [row('RHIGH1234', 4)], expected: [0, 0, 0, 1, 0]});
  h.start(); await h.sortTo('score');
  assert.deepEqual(h.container.children, [high, low]);
  assert.equal(disconnects, 0, 'sorting must not disconnect Amazon card subtrees');
  await h.sortTo('amazon');
  assert.deepEqual(h.container.children, [low, high]);
  assert.equal(disconnects, 0, 'restoring Amazon order must also preserve card state');
  await h.sortTo('score'); h.show(low, high); h.click(low, high); await settle();
  const call = h.calls.find(call => call.target.asin === low.asin);
  call.target.records.set('RLOW12345', row('RLOW12345', 5)); call.options.onUpdate();
  await h.tick(200); await h.tick(1000);
  assert.deepEqual(h.container.children, [low, high]);
  assert.equal(disconnects, 0, 'background review updates must not reset native card content');
  h.calls.forEach(call => call.resolve()); await settle();
});

test('most reviews first follows displayed counts during collection and after completion', async () => {
  const h = listingHarness(), first = h.makeCard('B000CARD01'), second = h.makeCard('B000CARD02');
  const add = (call, count) => {
    for (let i = 0; i < count; i++) call.target.records.set(`RCOUNT${i}`, row(`RCOUNT${i}`, 5));
    call.options.onUpdate();
  };
  h.start(); h.show(first, second); h.click(first, second); await settle();
  add(h.calls[0], 2); add(h.calls[1], 4);
  await h.tick(200); await h.sortTo('count');
  assert.deepEqual(h.container.children, [second, first]);
  add(h.calls[0], 6); await h.tick(200); await h.tick(1000);
  assert.deepEqual(h.container.children, [first, second]);
  add(h.calls[1], 8);
  h.calls.forEach(call => call.resolve()); await settle(); await h.tick(1000);
  assert.deepEqual(h.container.children, [second, first]);
  assert.deepEqual(h.container.children.map(card => card.row.nextElementSibling.data.count), [8, 6]);
});

test('collects cards without a star widget and sorts confirmed zero counts last', async () => {
  const h = listingHarness(), empty = h.makeCard('B000EMPTY1', false, {rated: false});
  const rated = h.makeCard('B000CARD01'), unknown = h.makeCard('B000CARD02');
  h.cache.set(rated.asin, {records: [row('RRATED123', 4)], expected: [0, 0, 0, 1, 0]});
  h.start(); await h.sortTo('count');
  assert.deepEqual(h.container.children, [empty, unknown, rated], 'an unchecked card is not yet a confirmed zero');
  h.show(empty); h.click(empty); await settle();
  assert.equal(h.calls.length, 1);
  h.calls[0].target.expected = [0, 0, 0, 0, 0]; h.calls[0].resolve();
  await settle(); await h.tick(1000);
  assert.deepEqual(h.container.children, [unknown, rated, empty]);
  assert.equal(empty.row.nextElementSibling.dataset.count, 0);
  assert.equal(empty.row.nextElementSibling.querySelector('.card-status').textContent, '0 collected reviews');
  await h.sortTo('score');
  assert.deepEqual(h.container.children, [unknown, rated, empty]);
  await h.sortTo('amazon');
  assert.deepEqual(h.container.children, [empty, rated, unknown]);
});

test('keeps a cached confirmed zero out of the uncollected group during refresh', async () => {
  const h = listingHarness(), empty = h.makeCard('B000EMPTY1', false, {rated: false}), rated = h.makeCard('B000CARD01');
  h.cache.set(empty.asin, {records: [], expected: [0, 0, 0, 0, 0]});
  h.cache.set(rated.asin, {records: [row('RRATED123', 4)], expected: [0, 0, 0, 1, 0]});
  h.start(); await h.sortTo('count'); h.show(empty); h.click(empty); await settle(); await h.tick(1000);
  assert.deepEqual(h.container.children, [rated, empty]);
  assert.equal(empty.row.nextElementSibling.querySelector('.card-status').textContent, '0 collected reviews · updating');
  const call = h.calls[0]; call.target.records.set('RNEW12345', row('RNEW12345', 5));
  call.options.onUpdate(); await h.tick(200); await h.sortTo('score');
  assert.deepEqual(h.container.children, [empty, rated], 'newly found reviews replace the saved zero');
  call.resolve(); await settle();
});

test('a missing star widget does not imply zero when Amazon exposes written reviews', async () => {
  const h = listingHarness(), card = h.makeCard('B000CARD01', false, {rated: false});
  h.start(); h.show(card); h.click(card); await settle();
  const call = h.calls[0];
  call.target.records.set('RFOUND123', row('RFOUND123', 3)); call.target.expected = [0, 0, 1, 0, 0];
  call.resolve(); await settle();
  assert.equal(card.row.nextElementSibling.data.count, 1);
  assert.equal(card.row.nextElementSibling.data.mean, 3);
  assert.equal(card.row.nextElementSibling.data.knownEmpty, false);
});

test('ignores linked swatch images without a product title', async () => {
  const h = listingHarness(), swatch = h.makeCard('B000CARD01', false, {rated: false});
  swatch.link.textContent = '';
  h.start(); h.show(swatch); await settle();
  assert.equal(h.calls.length, 0);
  assert.equal(swatch.row.nextElementSibling, undefined);
});

test('keeps sorting and collected counts when tabs hide filters and use link-only list cards', async () => {
  const h = listingHarness(), first = h.makeCard('B000CARD01'), list = h.makeGroup();
  const shared = h.makeCard('B000CARD01', false, {list: true, parent: list, active: false});
  const fresh = h.makeCard('B000CARD02', false, {list: true, parent: list, active: false});
  h.start(); h.show(first); h.click(first); await settle();
  h.calls[0].target.records.set('RSHARED12', row('RSHARED12', 4));
  h.calls[0].target.expected = [0, 0, 0, 1, 0]; h.calls[0].resolve(); await settle();
  await h.sortTo('count');
  h.bar.visible = false; first.active = false; shared.active = true; fresh.active = true;
  await h.changed(); h.show(shared, fresh); await settle();
  assert.ok(h.content.previousElementSibling, 'dropdown must use the shared content inset outside the hidden filter panel');
  assert.equal(h.tabAnchor.nextElementSibling, undefined, 'dropdown must not start at the full-width tab container’s left edge');
  assert.equal(h.clippedTabStrip.nextElementSibling, undefined, 'dropdown must stay outside the clipped tab scroller');
  assert.equal(h.sortSelect().value, 'count');
  assert.equal(shared.row.nextElementSibling.data.mean, 4);
  assert.equal(shared.row.nextElementSibling.data.count, 1);
  assert.equal(h.calls.length, 1, 'changing tabs must keep saved ratings without starting any collection');
  h.click(fresh); await settle();
  assert.equal(h.calls[1].target.asin, 'B000CARD02');
  h.calls[1].target.records.set('RFRESH123', row('RFRESH123', 5));
  h.calls[1].target.expected = [0, 0, 0, 0, 1]; h.calls[1].resolve(); await settle();
  h.bar.visible = true; first.active = true; shared.active = false; fresh.active = false;
  await h.changed(); h.show(first); await settle();
  assert.equal(h.sortSelect().value, 'count');
  assert.equal(first.row.nextElementSibling.data.count, 1);
  assert.equal(h.calls.length, 2);
});

test('sorts mission carousel rows without changing the previously viewed carousel', async () => {
  const h = listingHarness(), previous = h.makeGroup(), mission = h.makeGroup();
  const previousLow = h.makeCard('B000CARD01', false, {carousel: true, parent: previous});
  const previousHigh = h.makeCard('B000CARD02', false, {carousel: true, parent: previous});
  const low = h.makeCard('B000CARD01', false, {carousel: true, mission: true, parent: mission});
  const high = h.makeCard('B000CARD02', false, {carousel: true, mission: true, parent: mission});
  h.cache.set(low.asin, {records: [row('RLOW12345', 1)], expected: [1, 0, 0, 0, 0]});
  h.cache.set(high.asin, {records: [row('RHIGH1234', 5)], expected: [0, 0, 0, 0, 1]});
  h.bar.visible = false;
  h.start(); await h.sortTo('score');
  assert.deepEqual(mission.children, [high, low]);
  assert.deepEqual(previous.children, [previousLow, previousHigh]);
  assert.ok(h.content.previousElementSibling);
  assert.equal(h.calls.length, 0);
  await h.sortTo('amazon');
  assert.deepEqual(mission.children, [low, high]);
});

function carouselViewport(width = 100) {
  return {width, style: {height: '100px'}, getBoundingClientRect() {
    const height = parseFloat(this.style.height);
    return {left: 0, right: this.width, top: 0, bottom: height, width: this.width, height};
  }};
}

test('the captured blank-card state reveals loaded content and clips only cards outside the current viewport', () => {
  const native = require('./fixtures/amazon-carousel-visibility.json');
  let writes = 0, writing = false;
  const trackedStyle = value => new Proxy(value, {set(object, key, next) { writes++; writing = true; object[key] = next; return true; }});
  const viewport = {style: trackedStyle({height: `${native.viewport.height}px`}), getBoundingClientRect() {
    return {...native.viewport, right: native.viewport.left + native.viewport.width, height: parseFloat(this.style.height)};
  }};
  const cards = native.cards.map(card => {
    const attrs = new Map([['aria-hidden', card.ariaHidden], ['aria-posinset', card.ariaPosition]]);
    return {style: trackedStyle({visibility: card.visibility}), matches: selector => selector === '.a-carousel-card',
      getBoundingClientRect: () => {
        assert.equal(writing, false, 'all geometry must be read before DOM writes begin');
        return {...card, right: card.left + card.width};
      },
      getAttribute: name => attrs.get(name), setAttribute: (name, value) => { writes++; attrs.set(name, value); }};
  });
  const parent = {children: cards, closest: () => viewport};
  assert.ok(native.cards.every(card => card.imageLoaded), 'the observed failure occurred after the images loaded');
  syncCarouselVisibility(parent);
  assert.ok(cards.slice(0, 6).every(card => card.style.visibility === 'visible' && card.getAttribute('aria-hidden') === 'false'));
  assert.ok(cards.slice(6).every(card => card.style.visibility === 'hidden' && card.getAttribute('aria-hidden') === 'true'));
  assert.deepEqual(cards.map(card => card.getAttribute('aria-posinset')), cards.map((_, index) => String(index + 1)));
  assert.equal(viewport.style.height, '667px');
  const changed = writes;
  writing = false;
  syncCarouselVisibility(parent);
  assert.equal(writes, changed, 'our own mutations must settle rather than trigger repeated visibility writes');
});

test('a formerly off-screen card becomes visible when sorting moves it into the carousel viewport', async () => {
  const h = listingHarness(), viewport = carouselViewport(), mission = h.makeGroup({viewport});
  const low = h.makeCard('B000CARD01', false, {carousel: true, mission: true, parent: mission});
  const high = h.makeCard('B000CARD02', false, {carousel: true, mission: true, parent: mission});
  high.height = 160;
  h.cache.set(low.asin, {records: [row('RLOW12345', 1)], expected: [1, 0, 0, 0, 0]});
  h.cache.set(high.asin, {records: [row('RHIGH1234', 4)], expected: [0, 0, 0, 1, 0]});
  assert.equal(high.style.visibility, 'hidden');
  assert.equal(high.getAttribute('aria-hidden'), 'true');
  h.start(); await h.sortTo('score');
  assert.deepEqual(mission.children, [high, low]);
  assert.equal(high.style.visibility, 'visible', 'Amazon left this loaded card hidden in its former off-screen slot');
  assert.equal(high.getAttribute('aria-hidden'), 'false');
  assert.equal(high.getAttribute('aria-posinset'), '1');
  assert.equal(low.style.visibility, 'hidden');
  assert.equal(low.getAttribute('aria-hidden'), 'true');
  assert.equal(low.getAttribute('aria-posinset'), '2');
  assert.equal(viewport.style.height, '160px', 'a taller card must not be clipped by the old viewport height');
  h.show(low, high); h.click(low, high); await settle();
  const call = h.calls.find(call => call.target.asin === low.asin);
  call.target.records.set('RLOW12345', row('RLOW12345', 5)); call.options.onUpdate();
  await h.tick(200); await h.tick(1000);
  assert.deepEqual(mission.children, [low, high]);
  assert.equal(low.style.visibility, 'visible', 'live rank changes must update native visibility too');
  assert.equal(high.style.visibility, 'hidden');
  h.calls.forEach(call => call.resolve()); await settle();
});

test('native carousel paging, visibility writes, scrolling, and resizing use the reordered card positions', async () => {
  const h = listingHarness(), viewport = carouselViewport(), mission = h.makeGroup({viewport});
  const low = h.makeCard('B000CARD01', false, {carousel: true, mission: true, parent: mission});
  const high = h.makeCard('B000CARD02', false, {carousel: true, mission: true, parent: mission});
  const middle = h.makeCard('B000CARD03', false, {carousel: true, mission: true, parent: mission});
  for (const [card, stars] of [[low, 1], [high, 5], [middle, 3]]) {
    h.cache.set(card.asin, {records: [row(`RSAVED${stars}`, stars)], expected: [null, null, null, null, null]});
  }
  h.start(); await h.sortTo('score');
  assert.deepEqual(mission.children, [high, middle, low]);
  // Reproduce Amazon's cached original-card visibility being written after a sort.
  high.style.visibility = 'hidden'; low.style.visibility = 'visible';
  high.setAttribute('aria-hidden', 'true'); low.setAttribute('aria-hidden', 'false');
  await h.nativeStyleChanged(high);
  assert.equal(high.style.visibility, 'visible');
  assert.equal(low.style.visibility, 'hidden');
  high.setAttribute('aria-hidden', 'true');
  await h.nativeStyleChanged(high, 'aria-hidden');
  assert.equal(high.getAttribute('aria-hidden'), 'false');
  mission.offset = -100;
  await h.nativeStyleChanged(mission);
  assert.equal(high.style.visibility, 'hidden');
  assert.equal(middle.style.visibility, 'visible', 'paging must reveal the card now occupying the next slot');
  mission.offset = 0; await h.transitioned(mission);
  assert.equal(high.style.visibility, 'visible', 'the final animated position must be checked after the transition');
  assert.equal(middle.style.visibility, 'hidden');
  mission.offset = -200; await h.scrolled(viewport);
  assert.equal(middle.style.visibility, 'hidden');
  assert.equal(low.style.visibility, 'visible');
  mission.offset = 0; viewport.width = 200; await h.resized();
  assert.equal(high.style.visibility, 'visible');
  assert.equal(middle.style.visibility, 'visible');
  assert.equal(low.style.visibility, 'hidden');
  viewport.width = 0; high.style.visibility = 'hidden'; await h.resized();
  assert.equal(high.style.visibility, 'hidden', 'an inactive or collapsed carousel must not be forced visible');
  viewport.width = 100; await h.sortTo('amazon');
  assert.deepEqual(mission.children, [low, high, middle]);
  assert.equal(low.style.visibility, 'visible');
  assert.equal(high.style.visibility, 'hidden');
  assert.equal(low.getAttribute('aria-posinset'), '1');
  low.style.visibility = 'hidden'; await h.nativeStyleChanged(low);
  assert.equal(low.style.visibility, 'hidden', 'restoring Amazon order returns visibility control to Amazon');
});

test('sorting a mission carousel leaves other native carousel visibility flags alone', async () => {
  const h = listingHarness(), previous = h.makeGroup({viewport: carouselViewport()}), mission = h.makeGroup({viewport: carouselViewport()});
  const previousLow = h.makeCard('B000CARD01', false, {carousel: true, parent: previous});
  const previousHigh = h.makeCard('B000CARD02', false, {carousel: true, parent: previous});
  h.makeCard('B000CARD01', false, {carousel: true, mission: true, parent: mission});
  h.makeCard('B000CARD02', false, {carousel: true, mission: true, parent: mission});
  h.cache.set(previousLow.asin, {records: [row('RLOW12345', 1)], expected: [1, 0, 0, 0, 0]});
  h.cache.set(previousHigh.asin, {records: [row('RHIGH1234', 5)], expected: [0, 0, 0, 0, 1]});
  h.start(); await h.sortTo('score');
  assert.deepEqual(previous.children, [previousLow, previousHigh]);
  assert.equal(previousLow.style.visibility, 'visible');
  assert.equal(previousHigh.style.visibility, 'hidden');
  assert.equal(previousHigh.getAttribute('aria-posinset'), '2');
});

test('six verified variant cards share one scan and migrate legacy snapshots without duplicate reviews', async () => {
  const native = require('./fixtures/amazon-review-family.json');
  const asins = [native.currentAsin, ...Object.values(native.dimensionToAsinMap).filter(asin => asin !== native.currentAsin)];
  const family = {parent: native.parentAsin, asins};
  const h = listingHarness({families: {[asins[0]]: family}}), cards = asins.map(asin => h.makeCard(asin));
  asins.forEach((asin, i) => h.cache.set(asin, {records: [row('RSHARED12', 1), row(`RLEGACY${i}`, 3)], expected: [null, null, null, null, null]}));
  h.start(); h.show(...cards); h.click(cards[0], cards[1]); await settle();
  assert.deepEqual(h.identityCalls, [asins[0]]);
  assert.equal(h.calls.length, 1);
  const call = h.calls[0];
  assert.equal(call.target.cacheKey, `family:${native.parentAsin}`);
  assert.equal(call.target.cached.records.length, 7);
  call.target.records.set('RFRESH123', row('RFRESH123', 5)); call.options.onUpdate(); await h.tick(200);
  assert.ok(cards.every(card => card.row.nextElementSibling.dataset.collector === asins[0]));
  assert.ok(cards.every(card => card.row.nextElementSibling.data.count === 8));
  h.show(cards[1]); await h.tick(300);
  assert.equal(call.signal.aborted, false, 'another visible sibling must keep the shared scan alive');
  h.show(); await h.tick(2000);
  assert.equal(call.signal.aborted, false, 'a shared family must finish even when all siblings leave view');
  call.resolve(); await settle();
  assert.deepEqual([...h.cache.keys()], [`family:${native.parentAsin}`]);
  assert.equal(h.cache.get(`family:${native.parentAsin}`).records.length, 8);
});

test('a late sibling reuses a finished scan and cannot revive reviews removed by a complete refresh', async () => {
  const asins = ['B000CARD01', 'B000CARD02'], parent = 'B000FAM001';
  const h = listingHarness({families: {[asins[0]]: {parent, asins}}});
  const first = h.makeCard(asins[0]), later = h.makeCard(asins[1]);
  h.cache.set(asins[1], {records: [row('RREMOVED1', 1)], expected: [1, 0, 0, 0, 0]});
  h.start(); h.show(first); h.click(first); await settle();
  const call = h.calls[0]; call.target.records.set('RFRESH123', row('RFRESH123', 5));
  call.target.expected = [0, 0, 0, 0, 1]; call.resolve(); await settle();
  h.show(later); await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(later.row.nextElementSibling.data.count, 1);
  assert.equal(later.row.nextElementSibling.data.mean, 5);
  assert.equal(later.row.nextElementSibling.data.complete, true);
  assert.deepEqual([...h.cache.keys()], [`family:${parent}`]);
  assert.equal(h.cache.get(`family:${parent}`).records[0].id, 'RFRESH123');
});

test('reorders a finished partial family when a late sibling contributes cached reviews', async () => {
  const asins = ['B000CARD01', 'B000CARD03'], parent = 'B000FAM001';
  const h = listingHarness({families: {[asins[0]]: {parent, asins}}});
  const first = h.makeCard(asins[0]), other = h.makeCard('B000CARD02'), later = h.makeCard(asins[1]);
  h.cache.set(later.asin, {records: [1, 2, 3].map(i => row(`RLEGACY${i}`, 3)), expected: [null, null, null, null, null]});
  h.start(); h.show(first, other); h.click(first, other); await settle();
  for (const call of h.calls) {
    const count = call.target.asin === first.asin ? 1 : 2;
    for (let j = 0; j < count; j++) call.target.records.set(`RFRESH${call.target.asin}${j}`, row(`RFRESH${call.target.asin}${j}`, 4));
    call.resolve();
  }
  await settle(); await h.sortTo('count');
  h.show(first, other, later); await settle(); await h.tick(1000);
  assert.equal(h.calls.length, 2, 'a late sibling must reuse the finished collector');
  assert.deepEqual(h.container.children, [first, later, other]);
  assert.deepEqual(h.container.children.map(card => card.row.nextElementSibling.data.count), [4, 4, 2]);
});

test('similar-looking cards stay independent when no parent relationship is verified', async () => {
  const h = listingHarness(), first = h.makeCard('B000CARD01'), second = h.makeCard('B000CARD02');
  h.start(); h.show(first, second); h.click(first, second); await settle();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls.map(call => call.target.cacheKey), ['B000CARD01', 'B000CARD02']);
  h.show(); await h.tick(300);
});

test('passes every verified variant and product-page review to a listing collection', async () => {
  const asins = ['B000CARD01', 'B000CARD02'], parent = 'B000FAM001';
  const h = listingHarness({families: {[asins[0]]: {parent, asins}}, productReviews: {[asins[0]]: [row('RPRODUCT1', 2)]}});
  const card = h.makeCard(asins[0]);
  h.start(); h.show(card); h.click(card); await settle();
  assert.deepEqual([...h.calls[0].options.selectorVariants], asins);
  assert.equal(h.calls[0].target.records.get('RPRODUCT1').stars, 2);
  h.calls[0].resolve(); await settle();
  const returned = listingHarness({familyIndex: asins.map(asin => [asin, parent, Date.now()])});
  const sibling = returned.makeCard(asins[1]);
  returned.start(); returned.show(sibling); returned.click(sibling); await settle();
  assert.equal(returned.identityCalls.length, 0);
  assert.deepEqual(new Set(returned.calls[0].options.selectorVariants), new Set(asins));
  returned.calls[0].resolve(); await settle();
});

test('a failed family can be retried from either sibling without losing collected reviews', async () => {
  const asins = ['B000CARD01', 'B000CARD02'], parent = 'B000FAM001';
  const h = listingHarness({families: {[asins[0]]: {parent, asins}}});
  const first = h.makeCard(asins[0]), sibling = h.makeCard(asins[1]);
  h.start(); h.show(first, sibling); h.click(first); await settle();
  const failed = h.calls[0];
  failed.target.records.set('RBEFOREFAIL', row('RBEFOREFAIL', 3));
  failed.reject(new Error('network failed')); await settle();
  for (const card of [first, sibling]) {
    const root = card.row.nextElementSibling;
    assert.equal(h.button(card).title, 'Retry review collection');
    assert.equal(root.querySelector('.card-message').textContent, 'network failed');
    assert.equal(root.querySelector('.card-message').hidden, false);
  }
  h.click(sibling); await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].target.cached.records[0].id, 'RBEFOREFAIL');
  assert.deepEqual(new Set(h.calls[1].options.selectorVariants), new Set(asins));
  h.calls[1].target.records.set('RRECOVERED', row('RRECOVERED', 5));
  h.calls[1].target.expected = [0, 0, 0, 0, 1];
  h.calls[1].resolve(); await settle();
  assert.ok([first, sibling].every(card => card.row.nextElementSibling.data.complete));
  assert.equal(h.button(first).title, 'Refresh collected reviews');
});

test('an empty failed card exposes a working retry control', async () => {
  const h = listingHarness(), card = h.makeCard('B000CARD01');
  h.start(); h.show(card); h.click(card); await settle();
  h.calls[0].target.issues.push('unreadable response'); h.calls[0].resolve(); await settle();
  const root = card.row.nextElementSibling;
  assert.equal(root.querySelector('.card-message').textContent, 'unreadable response');
  assert.equal(h.button(card).title, 'Retry review collection');
  h.click(card); await settle();
  assert.equal(h.calls.length, 2);
  h.calls[1].target.expected = [0, 0, 0, 0, 0]; h.calls[1].resolve(); await settle();
  assert.equal(h.button(card).title, 'Refresh collected reviews');
});

test('resuming a paused card keeps its shared scan and in-flight cursor', async () => {
  const h = listingHarness(), card = h.makeCard('B000CARD01');
  h.start(); h.show(card); h.click(card); await settle();
  h.runRequest.state.paused = true; h.runRequest.state.message = 'Resolve the CAPTCHA';
  h.calls[0].options.onUpdate(); await h.tick(200);
  const root = card.row.nextElementSibling;
  assert.equal(root.querySelector('.card-message').textContent, 'Resolve the CAPTCHA');
  assert.equal(h.button(card).disabled, false);
  assert.equal(h.button(card).title, 'Resume review collection');
  h.click(card); await settle();
  assert.equal(h.runRequest.state.paused, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].signal.aborted, false);
  h.calls[0].resolve(); await settle();
});
