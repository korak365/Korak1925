// Apify SDK - toolkit for building Apify Actors (Read more at https://docs.apify.com/sdk/js/)
import { Actor } from 'apify';
import { CheerioCrawler, Dataset, KeyValueStore } from 'crawlee';

// NOTE: Google Maps is JS-heavy and actively protected. For production use consider using:
//  - Google Places API (recommended) OR
//  - PlaywrightCrawler with stealth and session management.
// This template uses CheerioCrawler for speed and demonstration only.

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const {
    startUrls = ['https://www.google.com/maps/search/restaurants+near+Seattle,+WA'],
    maxRequestsPerCrawl = 100,
    maxReviewsPerPlace = 500,
    minReviewLength = 20,
    language = 'en',
    usePlaywright = false,
    enableAISummarization = true,
    minReviewCountForSummary = 10
} = input;

const proxyConfiguration = await Actor.createProxyConfiguration();
const kvStore = await KeyValueStore.open();
const previousSummary = (await kvStore.getValue('previousGoogleMapsSummary')) || {};

const log = Actor.getLogger();

// Simple parsers / heuristics
function parseRating(text) {
    const m = (text || '').match(/([0-9]\.?[0-9]?)/);
    return m ? parseFloat(m[1]) : null;
}
function extractNumber(text) {
    const m = (text || '').match(/([\d,]+)/);
    return m ? parseInt(m[1].replace(/,/g, '')) : 0;
}
function cleanText(t){ return (t||'').replace(/\s+/g,' ').trim(); }

// Storage for aggregated results
const placeAggregates = {}; // key -> { name, url, ratingSum, ratingCount, reviews: [] }

const crawler = new CheerioCrawler({
    proxyConfiguration,
    maxRequestsPerCrawl,
    async requestHandler({ request, $, log }) {
        log.info('Processing', { url: request.loadedUrl });

        // Attempt to find place cards on a search result or a place detail page.
        // Google Maps markup is dynamic; selectors below are best-effort for static fallback.
        // When using Playwright, you can access rendered DOM with same selectors or extract via data attributes.
        $('[role="article"], [data-result-id], .section-result, .place-result, [data-tooltip="Place results"]').each((i, el) => {
            const $el = $(el);

            // Try to find link to place detail
            let href = $el.find('a[href*="/place/"]').attr('href') || $el.find('a').attr('href') || '';
            if (href && !href.startsWith('http')) {
                if (href.startsWith('/maps')) href = `https://www.google.com${href}`;
                else href = `https://www.google.com${href}`;
            }
            const placeUrl = href || request.loadedUrl;

            // Name
            const name = cleanText($el.find('.section-result-title, .place-result-title, [data-locality-name]').text() || $el.find('h3').text());

            // Rating - sometimes present on result cards
            const ratingText = $el.find('.section-result-rating, .gm2-caption').text() || $el.find('[aria-label*="stars"]').attr('aria-label') || '';
            const rating = parseRating(ratingText) || null;

            // Total reviews
            const reviewsText = $el.find('.section-result-num-ratings, .widget-pane-link').text() || '';
            const totalReviews = extractNumber(reviewsText) || 0;

            const key = (name || placeUrl).toLowerCase().slice(0, 200);
            if (!placeAggregates[key]) {
                placeAggregates[key] = {
                    placeName: name || 'Unknown Place',
                    placeUrl,
                    ratingSum: rating || 0,
                    ratingCount: rating ? 1 : 0,
                    totalReviews,
                    reviews: []
                };
            } else {
                if (rating) {
                    placeAggregates[key].ratingSum += rating;
                    placeAggregates[key].ratingCount += 1;
                }
            }
        });

        // If this is a place detail page with review snippets, extract them
        // Note: real Google Maps details require JS rendering to fetch full review lists.
        $('.section-review, .review, [data-review-id]').each((i, r) => {
            if (i >= maxReviewsPerPlace) return;
            const $r = $(r);
            const author = cleanText($r.find('.section-review-title').text() || $r.find('.author-name').text());
            const ratingText = $r.find('.section-review-stars, .rating').attr('aria-label') || $r.find('.rating').text() || '';
            const rating = parseRating(ratingText) || null;
            const body = cleanText($r.find('.section-review-text, .review-text').text() || $r.text());
            if (!body || body.length < minReviewLength) return;

            // Heuristic: match the place by nearest heading or URL
            const placeName = cleanText($('h1').first().text()) || request.userData?.placeName || 'Unknown Place';
            const key = placeName.toLowerCase().slice(0,200);
            if (!placeAggregates[key]) {
                placeAggregates[key] = {
                    placeName,
                    placeUrl: request.loadedUrl,
                    ratingSum: rating || 0,
                    ratingCount: rating ? 1 : 0,
                    totalReviews: 1,
                    reviews: []
                };
            }
            placeAggregates[key].reviews.push({ author, rating, body });
        });
    },

    errorHandler: async ({ request, error, log }) => {
        log.warning('Request failed', { url: request.loadedUrl, error: error.message });
    }
});

// Enqueue start URLs
for (const url of startUrls) {
    await crawler.addRequests([{ url }]);
}

await crawler.run();

// Post-process aggregates: compute average rating and prepare summaries
let placesAnalyzed = 0;
let totalReviews = 0;
let averageRatingSum = 0;

for (const [key, data] of Object.entries(placeAggregates)) {
    const avgRating = data.ratingCount ? (data.ratingSum / data.ratingCount) : null;
    const reviewCount = data.totalReviews || data.reviews.length || 0;

    placesAnalyzed += 1;
    totalReviews += reviewCount;
    if (avgRating) averageRatingSum += avgRating;

    // Prepare a simple sentiment heuristic and pros/cons extraction
    // NOTE: for robust AI summaries, send `data.reviews` in batches to an external LLM (not included).
    const pros = {};
    const cons = {};
    let sentimentScore = 0;
    for (const rev of data.reviews) {
        const text = (rev.body || '').toLowerCase();
        // tiny heuristic sentiment
        if (/love|great|excellent|amazing|best|fantastic|delicious|friendly|clean/.test(text)) { sentimentScore += 1; }
        if (/hate|bad|terrible|awful|dirty|rude|slow|overpriced|not recommend/.test(text)) { sentimentScore -= 1; }

        // simple pro/con keyword extraction
        const proMatches = text.match(/(friendly|clean|tasty|fast|good value|great location|helpful)/g);
        if (proMatches) proMatches.forEach(m => pros[m] = (pros[m] || 0) + 1);
        const conMatches = text.match(/(slow|expensive|rude|dirty|small|noisy|overpriced)/g);
        if (conMatches) conMatches.forEach(m => cons[m] = (cons[m] || 0) + 1);
    }

    // Convert pros/cons to arrays sorted by frequency
    const prosArray = Object.entries(pros).map(([t,c]) => ({ text: t, frequency: c })).sort((a,b)=>b.frequency-a.frequency);
    const consArray = Object.entries(cons).map(([t,c]) => ({ text: t, frequency: c })).sort((a,b)=>b.frequency-a.frequency);

    // If enableAISummarization is true, the actor prepares a bundle in the dataset for an external LLM call:
    const reviewsBundle = enableAISummarization && data.reviews.length > 0 ? data.reviews.slice(0, maxReviewsPerPlace) : [];

    // Push place summary
    await Dataset.pushData({
        placeName: data.placeName,
        placeUrl: data.placeUrl,
        rating: avgRating !== null ? parseFloat(avgRating.toFixed(2)) : null,
        totalReviews: reviewCount,
        topPros: prosArray.slice(0,3).map(p => p.text),
        topCons: consArray.slice(0,3).map(c => c.text),
        sentimentScore: sentimentScore ? sentimentScore / Math.max(1, data.reviews.length) : 0,
        reviewsForAITokenization: reviewsBundle // This field can be removed before pushing to Cloud to avoid large payloads
    });

    // Push detailed pros and cons rows
    for (const p of prosArray) {
        await Dataset.pushData({
            placeName: data.placeName,
            type: 'Pro',
            text: p.text,
            frequency: p.frequency,
            exampleQuote: (data.reviews.find(r => (r.body||'').toLowerCase().includes(p.text)) || {}).body || 'N/A'
        });
    }
    for (const c of consArray) {
        await Dataset.pushData({
            placeName: data.placeName,
            type: 'Con',
            text: c.text,
            frequency: c.frequency,
            exampleQuote: (data.reviews.find(r => (r.body||'').toLowerCase().includes(c.text)) || {}).body || 'N/A'
        });
    }
}

// Push overview
await Dataset.pushData({
    searchUrl: startUrls[0] || 'N/A',
    placesAnalyzed,
    averageRating: placesAnalyzed ? parseFloat((averageRatingSum / placesAnalyzed).toFixed(2)) : null,
    totalReviews,
    scanDate: new Date().toISOString()
});

// Save summary to KV
await kvStore.setValue('previousGoogleMapsSummary', placeAggregates);

log.info('Google Maps review analysis completed', { placesAnalyzed, totalReviews });

await Actor.exit();