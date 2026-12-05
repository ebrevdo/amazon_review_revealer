# Amazon review history

A userscript that helps you judge products and sellers while you shop on Amazon.com. It shows you:

- how a product's reviews have changed over time
- ratings based on written reviews on search and recommendation pages, so you can compare products
- seller feedback with and without the entries Amazon crosses out

## Why

Amazon sums up each product and seller with one rating. That's quick to read, but it leaves out things that matter before you buy:

- **When the reviews were written.** A product can look fine overall even if its recent reviews are much worse.
- **How products compare on their written reviews.** Finding out means opening each product and paging through its reviews.
- **What was removed from a seller's rating.** Amazon can cross out seller feedback and exclude it from the displayed rating. To see the difference, you'd have to count entries by hand.

The written reviews and seller feedback are on Amazon, but spread across long lists. This script goes through those lists for you and adds up the results.

**For example,** one real product in the test data averages 3.55 stars across 173 written reviews. Split by date, the picture changes: 4.38 stars and no one-star reviews through 2023, then 3.38 stars and 38 one-star reviews from January 2024 on.

![Cumulative review chart with five colored lines, one per star rating, from August 2022 to October 2026](artifacts/product-pagination-fixed-fixture.png)

## What it adds

### Review history on product pages

Click **Review history** at the bottom right of a product page to open the chart.

- **See each rating over time.** Five colored lines show the running total for each star rating through each day, week, or month.
- **Read the reviews behind a point.** Select a point to see the reviews added in that period. When ratings share a point, the chart lets you choose which to open.
- **Compare large and small counts.** The default logarithmic scale uses `log(1 + count)` so zero stays on the chart. The axis and hover labels show actual counts. A linear scale is also available.
- **See the collected average:** the average and review count appear in the chart and beneath Amazon's own rating.
- **Export the data:** download dates and star ratings as a CSV file.

**Refresh** checks for new reviews, and **Stop** ends collection. A refresh shows how many saved reviews were *checked* and how many are *new*, so the total may not change. You can also resize the chart by dragging its left edge, or minimize it.

Incomplete scans save their place. When you return, the script checks the newest reviews and continues from saved pages. Saved positions are discarded after a day without scanning. Reviews saved on earlier visits remain visible, but only reviews checked during the current visit can confirm complete coverage.

### Collected ratings on product listings

Search and recommendation pages, including **Keep shopping for**, show saved averages and review counts on product cards. Select the star inside a speech bubble in the lower-right corner of a product image to collect its reviews. The icon becomes a circular arrow when results are available. Select it to refresh them. A collection you've started continues if you scroll away.

Variants in a verified product family share one collection, including searches of their individual review lists. If collection fails or remains partial, select the icon again to retry from saved progress. Errors appear beneath the collected rating.

![Product cards showing Amazon's rating and, beneath it, a collected rating and review count](artifacts/listing-aligned-sort-fixture.png)

*Product cards on a local test page, using synthetic data.*

Use the dropdown to sort the page:

- **Collected score: high to low**
- **Collected reviews: most first**
- **Amazon order** restores the original order

When sorting by collected data, products awaiting collection come first. Products confirmed to have no written reviews sort below those with collected reviews. Carousel products sort within their own row.

### Seller feedback with and without cross-outs

A seller box appears below **Buy Now**, on seller profile pages, and beside offers in **Other sellers on Amazon**. It compares the last 12 months of feedback in two columns:

- **Unfiltered** includes the entries Amazon crossed out.
- **Filtered** leaves those entries out.

![Seller box showing an unfiltered average of 3.00 stars and a filtered average of 5.00 stars, with counts for each star rating](artifacts/seller-low-star-scan-fixture.png)

*The seller box on a local test page, using synthetic data: two crossed-out one-star entries move the average from 3.00 to 5.00.*

Click any count to open the matching feedback on Amazon. Large sellers take longer to count, so progress is saved, and **Pause count** and **Resume count** let you control collection.

## Get started

1. Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/).
2. Add [amazon-review-history.user.js](amazon-review-history.user.js) to it.
3. Sign in to Amazon.com and open a product page.

On product pages, collection starts automatically. The **Review history** button gets a deep-blue outline when there's history to view. When you come back to a product page, saved results appear right away and refresh in the background.

## Reading the results

- **Collected scores can differ from Amazon's.** They average only the dated written reviews the script collected, so ratings without a written review aren't included.
- **Partial means the script couldn't confirm it found everything.** Amazon limits how many reviews each list shows, so the script combines several lists and checks the total against Amazon's advertised written-review counts. Open **Collection coverage** to compare them.
- **≥ and ≈ in the seller box are provisional.** They mean counting isn't finished. The 4★ and 5★ rows use Amazon's published counts when available.

## Privacy and limits

- **Your results stay in your browser.** The script saves them locally and doesn't send them anywhere. Its only network requests are to Amazon.
- **Requests use your Amazon session.** Amazon may ask you to sign in or complete a CAPTCHA. Product review requests pause together when this happens. Click **Open reviews** to resolve it on Amazon, then **Resume collection** in the chart or use the icon on the product card. For seller feedback, use **Resume count** in the seller box. Temporary request failures use shared backoff and bounded retries.
- **It only supports Amazon.com in English.** It's unofficial and depends on how Amazon's pages work, so changes on Amazon's side can break it.

## Development

The script is a single file with no build step. You'll need [Node.js](https://nodejs.org/) to run the tests or the test page.

```sh
node --test tests/*.test.cjs     # run the tests
node tests/fixture-server.cjs    # serve a test page at http://127.0.0.1:8765/dp/B0B2NDZB3N
```
