/**
 * Tech news scraper from Inshorts.
 * Fetches articles, filters ads/sponsored, deduplicates.
 */

import axios from 'axios';
import * as cheerio from 'cheerio';
import { logger } from '../utils/logger.js';

const INSHORTS_URL = 'https://inshorts.com/en/read/technology';

// Page HTML is reused for this long: a post, a manual /news preview and a
// background scrape landing close together share one HTTP fetch instead of
// each re-scraping. Well under the 30-min background scrape interval, so
// scheduled posts still see fresh articles.
const PAGE_CACHE_TTL_MS = 5 * 60 * 1000;

const SPAM_KEYWORDS = [
    'flipkart',
    'amazon sale',
    'best deals',
    'oneblade',
    'brand ambassador',
    'sponsored',
    'buy now',
    'discount',
    'offer',
    'coupon',
    'sale starting',
    'checkout now',
];

const DEFAULT_HEADERS = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Cache-Control': 'no-cache, no-store',
    Pragma: 'no-cache',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};

function isSpam(title, summary) {
    const combined = `${title} ${summary}`.toLowerCase();
    return SPAM_KEYWORDS.some((kw) => combined.includes(kw));
}

class InshortsScraper {
    constructor(newsDatabase, url = INSHORTS_URL, cacheTtlMs = PAGE_CACHE_TTL_MS) {
        this.newsDatabase = newsDatabase;
        this.url = url;
        this.cacheTtlMs = cacheTtlMs;
        this.cachedHtml = null;
        this.cachedAt = 0;
        this.inflightHtml = null;
    }

    async fetchPageHtml() {
        if (this.cachedHtml && Date.now() - this.cachedAt < this.cacheTtlMs) {
            return this.cachedHtml;
        }
        // Concurrent callers (post + background scrape) share one fetch.
        if (this.inflightHtml) {
            return this.inflightHtml;
        }
        this.inflightHtml = (async () => {
            const cacheBustUrl = `${this.url}?t=${Date.now()}`;
            const resp = await axios.get(cacheBustUrl, {
                headers: DEFAULT_HEADERS,
                timeout: 15000,
                maxRedirects: 5,
                validateStatus: (status) => status < 500,
            });
            if (resp.status !== 200) {
                logger.warn(`Inshorts returned HTTP ${resp.status}`);
                return null;
            }
            // Only a successful page is cached; failures retry next call.
            this.cachedHtml = resp.data;
            this.cachedAt = Date.now();
            return resp.data;
        })();
        try {
            return await this.inflightHtml;
        } finally {
            this.inflightHtml = null;
        }
    }

    parseArticles(html, { minArticles = 10, skipPosted = true } = {}) {
        const $ = cheerio.load(html);
        const cards = $('div[itemtype="http://schema.org/NewsArticle"]');
        if (!cards.length) {
            logger.warn('Inshorts: no NewsArticle cards found (page may have changed)');
            return [];
        }

        const articles = [];
        const seenTitles = new Set();

        cards.each((_, el) => {
            if (articles.length >= minArticles) {
                return false;
            }

            const card = $(el);
            const title = card.find('[itemprop="headline"]').first().text().trim();
            if (!title) {
                return;
            }

            const summary = card.find('[itemprop="articleBody"]').first().text().trim();
            if (isSpam(title, summary)) {
                return;
            }
            if (seenTitles.has(title.toLowerCase())) {
                return;
            }

            // Article photo — the card carries it as an ImageObject meta tag.
            const imageUrl =
                card.find('span[itemprop="image"] meta[itemprop="url"]').first().attr('content') ||
                card.find('meta[itemprop="url"]').first().attr('content') ||
                null;

            seenTitles.add(title.toLowerCase());
            articles.push({ title, summary, imageUrl });
        });

        return articles;
    }

    async scrapeInshorts(minArticles = 10, skipPosted = true) {
        try {
            const html = await this.fetchPageHtml();
            if (!html) {
                return [];
            }

            const raw = this.parseArticles(html, { minArticles, skipPosted: false });
            if (!skipPosted) {
                return raw;
            }
            const postedFlags = await Promise.all(
                raw.map((article) => this.newsDatabase.isNewsPostedGlobally(article.title))
            );
            return raw.filter((_, i) => !postedFlags[i]);
        } catch (error) {
            logger.error(`Inshorts fetch failed: ${error.message}`);
            return [];
        }
    }

    async scrapeAndQueue() {
        const articles = await this.scrapeInshorts(10, true);
        if (articles.length) {
            await this.newsDatabase.queueArticles(articles);
            logger.info(`Queued ${articles.length} new articles from Inshorts`);
        }
        return articles.length;
    }

    async getFreshArticlesForPosting(minArticles = 10) {
        // One scrape, wide enough to cover the old scrapeAndQueue() pass
        // (fixed 10) as well as the live pass — fetchFreshArticles() used
        // to run both back to back, i.e. 2 HTTP fetches per post. Queueing
        // the scraped articles preserves that pass's side effect; they are
        // deduplicated against the live list in the merge below.
        const liveArticles = await this.scrapeInshorts(Math.max(10, minArticles), true);
        if (liveArticles.length) {
            await this.newsDatabase.queueArticles(liveArticles.slice(0, 10));
        }
        const queued = await this.newsDatabase.getQueuedArticles();

        const seen = new Set();
        const combined = [];
        for (const article of [...liveArticles, ...queued]) {
            const hash = this.newsDatabase.hashTitle(article.title);
            if (!seen.has(hash)) {
                seen.add(hash);
                combined.push(article);
            }
        }

        return combined.slice(0, minArticles);
    }
}

export default InshortsScraper;
