const records = require('./fixtures/B0B2NDZB3N.json');

exports.records = asin => {
  const ratings = {B000CARD01: [1, 2, 3, 4, 5], B000CARD02: [5, 5, 5, 5, 5], B000CARD03: [1, 1, 1, 1, 5],
    B000SORT01: [1, 2, 3, 4, 5], B000SORT02: [5, 5, 5, 5, 5, 5, 5], B000SORT03: [1, 1, 1, 1, 1, 1, 1, 1, 5]}[asin];
  if (!ratings) return null;
  const used = new Set();
  return ratings.map(stars => {
    const record = records.find(record => record.stars === stars && !used.has(record.id));
    used.add(record.id); return record;
  });
};

exports.page = (carouselOnly = false) => {
  const rating = '<div class="a-row"><i class="a-icon a-icon-star-small"><span class="a-icon-alt">4.8 out of 5 stars</span><span style="color:#de7923">★★★★★</span></i> 319</div>';
  const image = `<div class="image"><img alt="Hiking boot" src="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="85" height="85"><text x="5" y="68" font-size="62">🥾</text></svg>')}"></div>`;
  const carousel = (asin, name, rated = true) => `<li class="a-carousel-card"><div class="a-section product"><a href="/Shoes/dp/${asin}">${image}</a><div class="a-section"><a href="/Shoes/dp/${asin}"><b>${name}</b><div>Waterproof hiking shoes</div>${rated ? rating : ''}<div class="price">$74.95</div></a></div></div></li>`;
  const grid = (asin, name, extra = '') => `<div data-component-type="s-search-result" data-asin="${asin}" ${extra}><div class="a-section p13n-intuition-product-faceout__top-container" data-asin="${asin}">${image}<a href="/Shoes/dp/${asin}"><b>${name}</b><div>Kids’ trail shoes</div>${rating.replace('a-icon-star-small', 'a-icon-star-mini')}<div class="price">$53.95</div></a></div></div>`;
  const listCard = (asin, name, rated = true) => `<li class="product"><span class="a-list-item"><a href="/Shoes/dp/${asin}">${image}<b>${name}</b></a><div class="a-section">${rated ? rating : ''}<div class="price">$53.95</div></div></span></li>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Visible product ratings — local fixture</title>
    <style>
      body { font: 15px system-ui; margin: 24px; background: #f4f6f7; color: #202a35; }
      h1 { margin: 0 0 8px; font-size: 24px; } h2 { margin: 20px 0 8px; font-size: 18px; }
      a { color: inherit; text-decoration: none; } .a-icon-alt { display: none; } .a-icon { font-style: normal; }
      .image { display: grid; place-content: center; height: 85px; font-size: 62px; background: #edf1f3; margin-bottom: 10px; }
      .carousel { width: 610px; max-width: 100%; overflow: auto; border: 1px solid #cbd3db; background: white; }
      ul { display: flex; width: max-content; list-style: none; padding: 0; margin: 0; gap: 10px; }
      li { width: 280px; padding: 10px; } .grid { display: grid; grid-template-columns: repeat(2, 302px); gap: 160px 10px; }
      .p13n-intuition-attribute-bar__listContainer { display: flex; list-style: none; align-items: center; gap: 6px; padding: 0; }
      .p13n-intuition-attribute-bar__listContainer > li { width: auto; padding: 0; }
      .intent-content { display: none; } .intent-content-active { display: block; }
      #intent-tabs { gap: 16px; } #intent-tabs li { width: auto; padding: 10px 0; }
      #intent-tabs [aria-selected="true"] { font-weight: 700; color: #007185; }
      #intent-switcher { margin-top: 12px; }
      .intent-tabs-wrapper, #mission-page-content { margin-inline: 5%; }
      #intent-content-wrapper { display: flex; }
      .intent-content { width: 100%; flex: none; }
      #intent-switcher-scroller { height: 52px; overflow-x: auto; overflow-y: hidden; white-space: nowrap; }
      #intent-switcher-scroller .intent-tabs-wrapper { height: 52px; }
      ul.grid { padding: 0; } .product { background: white; border: 1px solid #cbd3db; border-radius: 5px; }
      [data-component-type] { width: 280px; padding: 10px; background: white; border: 1px solid #cbd3db; border-radius: 5px; }
      .price { font-size: 20px; margin-top: 6px; } .offscreen { margin-top: 130vh; }
      button, .jump { font: inherit; padding: 5px 10px; background: white; border: 1px solid #9ba8b2; border-radius: 5px; cursor: pointer; }
    </style></head><body>
    <h1>Visible product ratings</h1><div>Local fixture. Official ratings and prices are examples; collected ratings use synthetic subsets.</div>
    <h2>Carousel · same product shown twice</h2><div class="carousel"><ul>
      ${carousel('B000SORT01', 'Trail shoe A')}${carousel('B000SORT01', 'Trail shoe A · duplicate')}${carousel('B000SORT03', 'Clipped carousel card')}
    </ul></div>
    <div id="intent-switcher"><div id="intent-switcher-scroller"><div class="intent-tabs-wrapper"><ul id="intent-tabs" role="tablist">
      <li><a href="#for-you" role="tab" aria-selected="true">For you</a></li>
      <li><a href="#best-sellers" role="tab" aria-selected="false">Best Sellers</a></li>
      <li><a href="#deals" role="tab" aria-selected="false">Deals</a></li>
      <li><a href="#bought-together" role="tab" aria-selected="false">Bought together</a></li>
    </ul></div></div></div>
    <div id="mission-page-content"><div id="intent-content-wrapper">
    <div id="for-you" class="intent-content intent-content-active" role="tabpanel"><h2>Search / recommendation grid</h2>
    ${carouselOnly ? `<div class="carousel"><ul>${carousel('B000EMPTY1', 'Unrated shoe · zero reviews', false)}${carousel('B000SORT01', 'Trail shoe A')}${carousel('B000SORT02', 'Trail shoe B')}${carousel('B000SORT03', 'Trail shoe C')}</ul></div>` : `
    <ol class="p13n-intuition-attribute-bar__listContainer"><li><button>✓prime ⌄</button></li><li><button>Price ($) ⌄</button></li><li><button>★★★★ &amp; Up ⌄</button></li></ol>
    <div class="grid">${grid('B000SORT01', 'Trail shoe A · cached across layouts', 'id="recycled"')}${grid('B000SORT02', 'Trail shoe B')}${grid('B000SORT03', 'Trail shoe C · initially off-screen')}</div>
    <p><button id="replace">Change second grid product</button> <a class="jump" href="#below-fold">Show below-fold card</a></p>`}
    <div id="below-fold" class="offscreen"><h2>Below the initial viewport</h2>${grid('B000CARD03', 'Trail shoe C')}</div>
    </div>
    <div id="best-sellers" class="intent-content" role="tabpanel"><h2>Best Sellers</h2><ul class="grid">
      ${listCard('B000SORT02', 'Trail shoe B')}${listCard('B000SORT01', 'Trail shoe A')}
    </ul></div>
    <div id="deals" class="intent-content" role="tabpanel"><h2>Deals</h2><ul class="grid">
      ${listCard('B000SORT03', 'Trail shoe C')}${listCard('B000SORT02', 'Trail shoe B')}
    </ul></div>
    <div id="bought-together" class="intent-content" role="tabpanel"><h2>Bought together</h2><ul class="grid">
      ${listCard('B000SORT01', 'Trail shoe A · stars omitted by this layout', false)}${listCard('B000SORT03', 'Trail shoe C')}
    </ul></div></div></div>
    <script>
      for (const tab of document.querySelectorAll('#intent-tabs [role="tab"]')) tab.onclick = event => {
        event.preventDefault();
        for (const other of document.querySelectorAll('#intent-tabs [role="tab"]')) other.setAttribute('aria-selected', String(other === tab));
        for (const panel of document.querySelectorAll('.intent-content')) panel.classList.toggle('intent-content-active', '#' + panel.id === tab.getAttribute('href'));
      };
      const replace = document.querySelector('#replace');
      if (replace) replace.onclick = () => {
        const card = document.querySelector('#recycled'); card.dataset.asin = 'B000SORT02';
        card.querySelector('[data-asin]').dataset.asin = 'B000SORT02';
        card.querySelector('a').href = '/Shoes/dp/B000SORT02'; card.querySelector('b').textContent = 'Trail shoe B · replaced';
      };
    </script><script src="/amazon-review-history.user.js"></script></body></html>`;
};
