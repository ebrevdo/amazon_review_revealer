const native = require('./fixtures/amazon-review-family.json');
const sample = require('./listing-fixture.cjs').records('B000SORT01');
const asins = [native.currentAsin, ...Object.values(native.dimensionToAsinMap).filter(asin => asin !== native.currentAsin)];

exports.records = asin => asins.includes(asin) || asin === native.parentAsin ? sample : null;
exports.product = asin => {
  if (!exports.records(asin)) return null;
  const data = {...native, currentAsin: asins.includes(asin) ? asin : native.currentAsin};
  return `<!doctype html><html><body><h1>Shared family product fixture</h1>
    <script type="text/plain">P.register('twister-js-init-dpx-data', function() { return ${JSON.stringify(data)}; });</script>
    <script src="/amazon-review-history.user.js"></script></body></html>`;
};

exports.page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shared review family — local fixture</title>
  <style>
    body { font: 14px/1.4 system-ui; margin: 24px; color: #202a35; background: #f4f6f7; }
    h1 { font-size: 24px; margin-bottom: 8px; } .cards { display: grid; grid-template-columns: repeat(6, minmax(150px, 1fr)); gap: 10px; max-width: 1550px; }
    .card { padding: 12px; border: 1px solid #cbd3db; border-radius: 6px; background: white; }
    .image { font-size: 64px; text-align: center; background: #edf1f3; margin-bottom: 10px; }
    a { color: inherit; text-decoration: none; } .a-icon-alt { display: none; } .a-icon { color: #de7923; font-style: normal; }
    button { font: inherit; padding: 6px 10px; border: 1px solid #9ba8b2; border-radius: 6px; background: white; cursor: pointer; }
    pre { font: 12px/1.45 monospace; white-space: pre-wrap; max-width: 1550px; }
  </style></head><body><h1>One review family, six variant ASINs</h1>
  <p>Local fixture using Amazon's verified parent/sibling mapping and five synthetic sample reviews. Review contents are not collected.</p>
  <div class="cards">${asins.map((asin, i) => `<div class="card" data-component-type="s-search-result" data-asin="${asin}">
    <a href="/dp/${asin}"><div class="image">🥾</div><b>Variant ${i + 1}</b><div>${asin}</div></a>
    <div class="a-row"><i class="a-icon a-icon-star-small"><span class="a-icon-alt">4.6 out of 5 stars</span>★★★★★</i> 7,753</div>
  </div>`).join('')}</div>
  <p><button id="inspect-cache">Inspect local cache</button></p><pre id="cache-summary"></pre>
  <script>
    const aliases = ${JSON.stringify(asins)}, familyKey = ${JSON.stringify(`family:${native.parentAsin}`)};
    const openDB = () => new Promise((resolve, reject) => {
      const request = indexedDB.open('amazon-review-history', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('products', {keyPath: 'asin'});
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    document.querySelector('#inspect-cache').onclick = async () => {
      const db = await openDB(), request = db.transaction('products').objectStore('products').getAll();
      request.onsuccess = async () => {
        const entries = request.result.filter(entry => aliases.includes(entry.asin) || [familyKey, 'review-families'].includes(entry.asin));
        const index = entries.find(entry => entry.asin === 'review-families');
        const rows = index ? (await new Response(index.data.stream().pipeThrough(new DecompressionStream('gzip'))).json())[1] : [];
        document.querySelector('#cache-summary').textContent = JSON.stringify({
          familySnapshots: entries.filter(entry => entry.asin === familyKey).length,
          legacyVariantSnapshots: entries.filter(entry => aliases.includes(entry.asin)).length,
          mappedVariants: rows.filter(row => aliases.includes(row[0]) && 'family:' + row[1] === familyKey).length,
          snapshots: entries.map(entry => ({key: entry.asin, compressedBytes: entry.data.size}))
        }, null, 2);
        db.close();
      };
    };
    (async () => {
      if (new URLSearchParams(location.search).has('seed')) {
        const db = await openDB(), entries = await Promise.all(aliases.map(async (asin, i) => {
          const records = ${JSON.stringify(sample)};
          const rows = [records[0], records[1 + i % 4]].map(row => [row.id, Date.parse(row.date) / 86400000, row.stars]);
          const data = await new Response(new Blob([JSON.stringify([1, [1,1,1,1,1], rows])]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
          return {asin, saved: Date.now() - 1000, data};
        }));
        await new Promise((resolve, reject) => {
          const tx = db.transaction('products', 'readwrite'), store = tx.objectStore('products');
          store.delete(familyKey); store.delete('review-families'); entries.forEach(entry => store.put(entry));
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
        });
        db.close();
      }
      const script = document.createElement('script'); script.src = '/amazon-review-history.user.js'; document.body.append(script);
    })();
  </script></body></html>`;
