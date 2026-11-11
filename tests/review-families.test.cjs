const assert = require('node:assert/strict');
const {test} = require('node:test');
const {jsonScriptField, reviewFamilyFromScript, reviewFamilyFromHTML, createReviewFamilyResolver, validFamilyRows,
  mergeFamilyRows, mergeCachedHistory} = require('../amazon-review-history.user.js');
const native = require('./fixtures/amazon-review-family.json');
const siblings = Object.values(native.dimensionToAsinMap);
const script = data => `P.register('twister-js-init-dpx-data', function() { var data = ${JSON.stringify(data)}; return data; });`;
const family = {parent: native.parentAsin, asins: siblings};
const now = Date.parse('2026-11-03T12:00:00Z'), day = 86400000;

test('reads Amazon’s verified parent and six sibling ASINs without running its JavaScript', () => {
  for (const asin of [...siblings, native.parentAsin]) assert.deepEqual(reviewFamilyFromScript(script(native), asin), family);
  const text = script(native) + '; throw new Error("must not execute");';
  assert.deepEqual(reviewFamilyFromScript(text, siblings[0]), family);
  assert.deepEqual(reviewFamilyFromHTML(`<html><img src="must-not-load"><SCRIPT nonce="example">${text}</SCRIPT></html>`, siblings[0]), family);
  assert.equal(reviewFamilyFromHTML(`<p>${JSON.stringify(native)}</p>`, siblings[0]), null);
  const nested = {escaped: 'quotes " and braces } \\', array: [{value: 1}]};
  assert.deepEqual(jsonScriptField(`"value":${JSON.stringify(nested)}; moreJavaScript()`, 'value'), nested);
  assert.equal(jsonScriptField('"value":someFunction()', 'value'), null);
});

test('does not infer a shared family from unrelated, ambiguous, or malformed metadata', () => {
  assert.equal(reviewFamilyFromScript(JSON.stringify(native), siblings[0]), null);
  assert.equal(reviewFamilyFromScript(script(native), 'B000OTHER1'), null);
  assert.equal(reviewFamilyFromScript(script({...native, currentAsin: 'B000OTHER1'}), siblings[0]), null);
  assert.equal(reviewFamilyFromScript(script({...native, dimensionToAsinMap: {'0_0': 123}}), siblings[0]), null);
  assert.equal(reviewFamilyFromScript(script(native) + '; "parentAsin":"B000OTHER1"', siblings[0]), null);
});

test('six concurrent siblings need one identity lookup and reuse a compressed-index snapshot on return', async () => {
  const calls = [], snapshots = [];
  const resolver = createReviewFamilyResolver({now: () => now, save: rows => snapshots.push(rows)});
  siblings.forEach(resolver.register);
  const resolved = await Promise.all(siblings.map(asin => resolver.resolve(asin, async id => {
    calls.push(id); await Promise.resolve(); return family;
  })));
  assert.equal(calls.length, 1);
  assert.ok(resolved.every(result => result.parent === native.parentAsin));
  assert.equal(snapshots.at(-1).length, 6);
  assert.equal(validFamilyRows(snapshots.at(-1), now), true);
  const returned = createReviewFamilyResolver({now: () => now + 1000, load: async () => snapshots.at(-1)});
  await Promise.all(siblings.map(asin => returned.resolve(asin, () => assert.fail('cached sibling triggered an identity request'))));
});

test('one observed card saves all verified variants for sibling and return visits', async () => {
  let saved;
  const resolver = createReviewFamilyResolver({now: () => now, save: rows => { saved = rows; }});
  await resolver.resolve(siblings[0], async () => family);
  assert.deepEqual(new Set(saved.map(row => row[0])), new Set(siblings));
  assert.deepEqual(new Set((await resolver.resolve(siblings[1], () => assert.fail('fetched a known sibling'))).asins), new Set(siblings));
  const returned = createReviewFamilyResolver({now: () => now + 1000, load: async () => saved});
  assert.deepEqual(new Set((await returned.resolve(siblings[0], () => assert.fail('fetched a saved family'))).asins), new Set(siblings));
});

test('refreshes expired relationships once and keeps unrelated families separate', async () => {
  let time = now;
  const resolver = createReviewFamilyResolver({now: () => time}), calls = [];
  const fetch = async asin => { calls.push(asin); return family; };
  await Promise.all(siblings.map(asin => resolver.resolve(asin, fetch)));
  time += day + 1;
  assert.equal(await resolver.lookup(siblings[0], true), null);
  await Promise.all(siblings.map(asin => resolver.resolve(asin, fetch)));
  assert.equal(calls.length, 2);
  const other = await resolver.resolve('B000OTHER1', async () => ({parent: 'B000OTHER2', asins: ['B000OTHER1']}));
  assert.equal(other.parent, 'B000OTHER2');
  assert.equal(await resolver.lookup(siblings[0]), native.parentAsin);
});

test('a product-page relationship refresh also renews its previously cached siblings', async () => {
  let saved;
  const resolver = createReviewFamilyResolver({now: () => now,
    load: async () => siblings.map(asin => [asin, native.parentAsin, now - day - 1]), save: rows => { saved = rows; }});
  resolver.register(siblings[0]);
  await resolver.remember(family);
  assert.equal(saved.length, 6);
  assert.ok(saved.every(row => row[2] === now));
});

test('identity failures and cancellation release the resolver queue', async () => {
  const resolver = createReviewFamilyResolver({now: () => now}), controller = new AbortController();
  controller.abort(new Error('stopped'));
  await assert.rejects(resolver.resolve(siblings[0], () => assert.fail('cancelled identity request ran'), controller.signal), /stopped/);
  assert.equal(await resolver.resolve('B000OTHER1', async () => { throw new Error('HTTP 503'); }), null);
  assert.equal((await resolver.resolve(siblings[0], async () => family)).parent, native.parentAsin);
});

test('a slow unknown family cannot hold up a verified cached family', async () => {
  const resolver = createReviewFamilyResolver({now: () => now, load: async () => siblings.map(asin => [asin, native.parentAsin, now])});
  let release, resolved = false;
  const slow = resolver.resolve('B000OTHER1', () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const cached = resolver.resolve(siblings[0], () => assert.fail('fetched a cached family')).then(result => { resolved = true; return result; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolved, true);
    assert.deepEqual(new Set((await cached).asins), new Set(siblings));
  } finally { release(null); await slow; }
});

test('bounds the alias index and keeps the latest verified relationship', () => {
  const first = [siblings[0], native.parentAsin, now], changed = [siblings[0], 'B000OTHER2', now + 1000];
  assert.deepEqual(mergeFamilyRows([first], [changed]), [changed]);
  assert.deepEqual(mergeFamilyRows([changed], [first]), [changed]);
  assert.deepEqual(mergeFamilyRows([first], [[siblings[1], native.parentAsin, now + 1000]], 1), [[siblings[1], native.parentAsin, now + 1000]]);
  assert.equal(validFamilyRows([[siblings[0], native.parentAsin, now + day * 2]], now), false);
  assert.equal(validFamilyRows([[siblings[0], 'invalid', now]], now), false);
  assert.equal(validFamilyRows(Array.from({length: 10000}, () => first), now), true);
  assert.equal(validFamilyRows(Array.from({length: 10001}, () => first), now), false);
});

test('merges legacy snapshots by review ID and uses the newest date/rating for duplicates', () => {
  const older = {saved: 1, bytes: 10, cacheKey: siblings[0], expected: [1, 0, 0, 0, 0],
    records: [{id: 'RSHARED12', stars: 1, date: '2026-10-01'}]};
  const newer = {saved: 2, bytes: 12, cacheKey: `family:${native.parentAsin}`, expected: [0, 0, 0, 0, 2],
    records: [{id: 'RSHARED12', stars: 5, date: '2026-11-01'}, {id: 'RNEW12345', stars: 5, date: '2026-11-02'}]};
  const merged = mergeCachedHistory(older, newer);
  assert.deepEqual(merged.records, newer.records);
  assert.equal(merged.bytes, 22);
  assert.deepEqual(mergeCachedHistory(newer, null), newer);
});
