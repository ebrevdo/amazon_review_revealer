// Synthetic seller data for manual browser checks. All requests stay on localhost.
const sellers = {
  AG670YE9WDQRF: {name: 'SHOEBACCA fixture', counts: [3, 1, 1, 1, 5], crossed: [1, 0, 0, 0, 0]},
  A1CP05FNE1GWK7: {name: 'Blu Sky fixture', counts: [1, 1, 0, 2, 6], crossed: [1, 0, 0, 0, 0]},
  ADI0JFTP1MJH3: {name: 'Blossom fixture', counts: [2, 0, 0, 0, 2], crossed: [2, 0, 0, 0, 0]}
};
const date = new Date().toISOString().slice(0, 10);
const styles = '<style>body{font:16px system-ui;margin:24px;background:#f1f4f5}main{max-width:650px}button{padding:8px}#all-offers-display-scroller{position:fixed;right:0;top:0;width:540px;height:100vh;overflow:auto;background:white;box-shadow:0 0 12px #aaa}#aod-container{padding:18px}article{padding:16px 0;border-bottom:1px solid #ccc}#aod-offer-soldBy{margin-top:18px}.spacer{height:95vh}</style>';
const script = '<script src="/amazon-review-history.user.js"></script>';

function offer(id, pinned = false) {
  const seller = sellers[id];
  return `<article id="${pinned ? 'aod-pinned-offer' : 'aod-offer'}"><b>New · $90.00</b><p>Local offer fixture</p><div id="aod-offer-soldBy">Sold by <a href="/gp/aag/main?seller=${id}">${seller.name}</a></div></article>`;
}

function product() {
  return `<!doctype html><title>Seller offer fixture</title>${styles}<main><h1>Seller offer fixture</h1><p>Synthetic counts, not live Amazon feedback.</p><div id="buyNow_feature_div"><button>Buy Now fixture</button></div><a id="sellerProfileTriggerId" href="/gp/help/seller/at-a-glance.html?seller=AG670YE9WDQRF">SHOEBACCA fixture</a><p><button id="open-offers">Other sellers on Amazon</button></p></main><aside id="all-offers-display-scroller" hidden><button id="close-offers">Close offers</button><div id="aod-container">${offer('AG670YE9WDQRF', true)}<div id="aod-offer-list">${offer('A1CP05FNE1GWK7')}<div class="spacer">Scroll down for the next seller.</div>${offer('ADI0JFTP1MJH3')}</div></div></aside><script>document.querySelector('#open-offers').onclick=()=>document.querySelector('aside').hidden=false;document.querySelector('#close-offers').onclick=()=>document.querySelector('aside').hidden=true;</script>${script}`;
}

function profile(id) {
  const seller = sellers[id] || sellers.ADI0JFTP1MJH3;
  const data = Object.fromEntries(seller.counts.map((count, i) => [`star${i + 1}CountWithText`, count - seller.crossed[i]]));
  return `<!doctype html><title>Seller profile fixture</title>${styles}<h1 id="seller-name">${seller.name}</h1><p>Synthetic seller profile for layout checks.</p><script type="a-state" data-a-state='{"key":"twelveMonthRatingsData"}'>${JSON.stringify(data)}</script><section id="page-section-feedback"><h2>Amazon feedback fixture</h2><select id="rating-dropdown"><option value="Lifetime">Lifetime</option><option value="365d">12 months</option></select><select id="sentiment-filtering-rating-dropdown-nativeId"><option value="all_star">All stars</option>${seller.counts.map((_, i) => `<option value="${i + 1}">${i + 1} star only</option>`).join('')}</select>${seller.counts.map((_, i) => `<button id="star${i + 1}" onclick="document.querySelector('#sentiment-filtering-rating-dropdown-nativeId').value='${i + 1}'">${i + 1} star</button>`).join('')}<button id="clear_filter" onclick="document.querySelector('#sentiment-filtering-rating-dropdown-nativeId').value='all_star'">Clear filter</button><div id="feedback-table"></div></section>${script}`;
}

function feedback(params) {
  const seller = sellers[params.get('seller')] || sellers.ADI0JFTP1MJH3;
  const star = Number(params.get('fromRating')), offset = Number(params.get('lastEvaluatedKey') || 0);
  const end = Math.min(seller.counts[star - 1], offset + 5);
  return {hasNextPage: end < seller.counts[star - 1], lastEvaluatedKey: end < seller.counts[star - 1] ? String(end) : null,
    details: Array.from({length: end - offset}, (_, i) => ({rating: star, ratingData: {date, wasSuppressed: offset + i < seller.crossed[star - 1]}}))};
}
module.exports = {product, profile, feedback};
