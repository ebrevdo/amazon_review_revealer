// A local integration harness using the 173 dates/ratings verified in Chrome.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const records = require('./fixtures/B0B2NDZB3N.json');
const sellers = require('./seller-fixture.cjs');
const listing = require('./listing-fixture.cjs');
const families = require('./family-fixture.cjs');
const starNames = ['one_star', 'two_star', 'three_star', 'four_star', 'five_star'];
const port = Number(process.env.REVIEW_TEST_PORT || 8765);
const maxReviewDelay = 100;
let requests = [];
const reviewDelays = new Map();
const reviewLimits = new Map();

// Permalink HTML includes all feedback states; its CSS normally hides them.
const feedbackTemplate = `<div class="_cr-single-review_style_single-review-vote-action-bar__fixture">
  <div data-hook="helpfulVoteWidget"><button>Helpful</button>
    <span data-hook="helpfulVoteLoadingMessage" class="_cr-single-review_style_hidden__fixture">Sending feedback...</span>
    <span data-hook="helpfulVoteSuccessMessage">Thank you for your feedback.</span>
    <span data-hook="helpfulVoteErrorMessage">Sorry, we failed to record your vote. Please try again</span>
  </div><button data-hook="reportAbuseButton">Report</button>
  <span data-hook="reportAbuseSendingMessage">Sending feedback...</span>
  <span data-hook="reportAbuseSuccessMessage">Thanks, we'll investigate in the next few days.</span>
  <span data-hook="reportAbuseErrorMessage">Sorry, We failed to report this review. Please try again</span>
</div>`;

function pageRows(rows, asin = '') {
  return rows.map(row => {
    const foreign = row.id === 'RE5EQ5DH4DXT4';
    const date = new Date(row.date + 'T00:00:00Z').toLocaleDateString('en-US', {year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'});
    const variant = ['B000SPLIT1', 'B000PART01', 'B000PART02'].includes(asin) ? `<a data-hook="format-strip" href="/portal/customer-reviews/${records.indexOf(row) % 2 ? 'B000PART02' : 'B000PART01'}?formatType=current_format">Variant</a>` : '';
    return `<li data-hook="review" id="${row.id}"><div id="customer_review${foreign ? '_foreign' : ''}-${row.id}"><i class="a-icon a-star-${row.stars}" data-hook="${foreign ? 'cmps-review-star-rating' : 'review-star-rating'}">${row.stars}.0 out of 5 stars</i><span data-hook="review-date">Reviewed in ${foreign ? 'Mexico' : 'the United States'} on ${date}</span>${variant}</div></li>`;
  }).join('');
}

function reviewData(params, asin) {
  const stars = starNames.indexOf(params.get('filterByStar')) + 1;
  const empty = asin === 'B000EMPTY1' || (asin === 'B000ZERO01' && stars === 2);
  const variantIndex = ['B000PART01', 'B000PART02'].indexOf(asin);
  const all = empty ? [] : (families.records(asin) || listing.records(asin) || records).slice(0, reviewLimits.get(asin) ?? records.length).filter(record => {
    if (record.stars !== stars) return false;
    return variantIndex < 0 || records.indexOf(record) % 2 === variantIndex;
  }).sort((a, b) => b.date.localeCompare(a.date));
  const offset = Number(params.get('nextPageToken') || (Number(params.get('pageNumber') || 1) - 1) * 10);
  const end = Math.min(offset + 10, all.length);
  let next = '';
  const capped = ['B000LIMIT1', 'B000SPLIT1'].includes(asin);
  if (end < all.length && !capped) {
    const state = {pageNumber: String(end / 10 + 1), nextPageToken: String(end), shouldAppend: 'true', canShowIntHeader: 'true'};
    next = `<a href="/portal/customer-reviews/${asin}" data-hook="show-more-button" data-reviews-state-param='${JSON.stringify(state)}'>Show 10 more reviews</a>`;
  }
  const count = `<div id="filter-info-section">${all.length} matching customer reviews</div>`;
  return {rows: pageRows(all.slice(offset, end), asin), next, count};
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/amazon-review-history.user.js') {
    res.writeHead(200, {'Content-Type': 'application/javascript'});
    return res.end(fs.readFileSync(path.join(__dirname, '..', 'amazon-review-history.user.js')));
  }
  if (url.pathname === '/metrics') {
    res.writeHead(200, {'Content-Type': 'application/json'});
    return res.end(JSON.stringify(requests));
  }
  if (url.pathname === '/hz/mobile/mission/' || url.pathname === '/s') {
    requests = [];
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    return res.end(url.searchParams.has('family') ? families.page() : listing.page(url.searchParams.get('layout') === 'carousel'));
  }
  if (url.pathname === '/dp/B000SELLER') {
    requests = [];
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    return res.end(sellers.product());
  }
  if (['/sp', '/gp/aag/main', '/gp/help/seller/at-a-glance.html'].includes(url.pathname)) {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    return res.end(sellers.profile(url.searchParams.get('seller')));
  }
  if (url.pathname === '/sp/ajax/feedback' && req.method === 'POST') {
    const buffers = [];
    for await (const buffer of req) buffers.push(buffer);
    const params = new URLSearchParams(Buffer.concat(buffers).toString());
    requests.push({method: 'POST', seller: params.get('seller'), stars: params.get('fromRating')});
    res.writeHead(200, {'Content-Type': 'application/json'});
    return res.end(JSON.stringify(sellers.feedback(params)));
  }
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  const individual = url.pathname.match(/^\/portal\/customer-reviews\/srp\/-\/(R[A-Z0-9]+)$/);
  if (individual) {
    const row = records.find(r => r.id === individual[1]);
    res.writeHead(row ? 200 : 404, {'Content-Type': 'text/html; charset=utf-8'});
    const card = row ? pageRows([row]).replace('</li>', `${feedbackTemplate}</li>`) : '';
    return res.end(row ? `<html><body>${card}</body></html>` : 'Missing review');
  }
  const product = url.pathname.match(/^\/dp\/([A-Z0-9]{10})$/);
  if (product) {
    const familyProduct = families.product(product[1]);
    if (familyProduct) {
      requests.push({method: 'GET', asin: product[1], kind: 'family-identity'});
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      return res.end(familyProduct);
    }
    requests = [];
    reviewDelays.set(product[1], Math.min(maxReviewDelay, Math.max(0, Number(url.searchParams.get('reviewDelay')) || 0)));
    reviewLimits.set(product[1], url.searchParams.has('reviewCount') ? Math.max(0, Number(url.searchParams.get('reviewCount')) || 0) : records.length);
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    return res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Amazon review history — integration fixture</title></head><body style="font:16px system-ui;background:#e8eef1;padding:40px">
      <div id="title_elements_default" style="max-width:460px">
        <div id="title_feature_div"><h1 id="productTitle">Josmo boots: local integration fixture</h1></div>
        <div id="averageCustomerReviews_feature_div" style="display:inline-block"><div id="averageCustomerReviews">4.8 <span style="color:#de7923">★★★★★</span> (3,183)</div></div>
        <div id="ask_feature_div" style="display:inline-block"> · Search this page</div>
      </div>
      <p>The official-rating row above is an example fixture value.</p><p>This page uses the 173 dates and star ratings collected from the live Amazon product.</p><p>The unmodified userscript runs below. Requests are served locally.</p><script src="/amazon-review-history.user.js"></script></body></html>`);
  }
  const review = url.pathname.match(/^\/portal\/customer-reviews\/([A-Z0-9]{10})$/);
  if (review) {
    const asin = review[1]; requests.push({method: 'GET', asin, stars: url.searchParams.get('filterByStar')});
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    if (asin === 'B000LOGIN1') return res.end('<html><body><form name="signIn"><input id="ap_email"></form></body></html>');
    const data = reviewData(url.searchParams, asin);
    const config = {asin, deviceType: 'desktop', reviewsAjaxUrl: '/portal/customer-reviews/ajax/reviews/get/', reviewsCsrfToken: 'local-fixture-token'};
    return res.end(`<html><head><title>Amazon reviews — integration fixture</title></head><body><div id="cr-state-object" data-state='${JSON.stringify(config)}'></div>${data.count}<ul id="cm_cr-review_list">${data.rows}</ul>${data.next}<script src="/amazon-review-history.user.js"></script></body></html>`);
  }
  if (url.pathname === '/portal/customer-reviews/ajax/reviews/get/' && req.method === 'POST') {
    const buffers = [];
    for await (const buffer of req) buffers.push(buffer);
    const params = new URLSearchParams(Buffer.concat(buffers).toString()), asin = params.get('asin');
    requests.push({method: 'POST', asin, stars: params.get('filterByStar'), page: params.get('pageNumber')});
    if (req.headers['anti-csrftoken-a2z'] !== 'local-fixture-token') { res.writeHead(403); return res.end('Missing token'); }
    const data = reviewData(params, asin);
    res.writeHead(200, {'Content-Type': 'text/plain'});
    return setTimeout(() => res.end('&&&' + [
      ['update', '#filter-info-section', data.count], ['append', '#cm_cr-review_list', data.rows],
      ['update', '#cm_cr-pagination_bar', data.next], ['loaded']
    ].map(chunk => JSON.stringify(chunk)).join('&&&')), reviewDelays.get(asin) || (asin === 'B000SLOW01' ? maxReviewDelay : 40));
  }
  res.writeHead(404); res.end('Not found');
}).listen(port, '127.0.0.1', () => console.log(`Review-history fixture server: http://127.0.0.1:${port}/dp/B0B2NDZB3N`));
