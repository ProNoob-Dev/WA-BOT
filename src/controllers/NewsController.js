/**
 * News Controller
 * Scrapes Inshorts tech news and posts to activated groups
 */

import { logger } from '../utils/logger.js';
import { formatNewsArticleMessages } from '../utils/newsFormatter.js';
import { downloadMediaBuffer } from '../utils/downloadMediaBuffer.js';
import { botTelemetry } from '../utils/botTelemetry.js';

const MESSAGE_DELAY_MS = 400;
const IMAGE_DELAY_MS = 1500;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

class NewsController {
    constructor(newsDatabase, scraper, config, groupManager) {
        this.newsDatabase = newsDatabase;
        this.scraper = scraper;
        this.config = config;
        this.groupManager = groupManager;
    }

    async fetchFreshArticles() {
        // Single scrape: getFreshArticlesForPosting queues what it scraped,
        // so the old scrapeAndQueue() + scrape-again pair (2x HTTP) is gone.
        return this.scraper.getFreshArticlesForPosting(this.config.NEWS_MIN_ARTICLES);
    }

    async sendArticleMessages(sock, chatId, articles, { markPosted = false, imageMode = false, imageCache = null } = {}) {
        const messages = formatNewsArticleMessages(articles, this.config.NEWS_MIN_ARTICLES);
        if (!messages.length) {
            return 0;
        }
        // Download each image once per batch (shared across groups) and
        // prefetch the next while the current send/delay runs.
        const fetchImage = (url) => {
            if (!imageCache) return downloadMediaBuffer(url, 15_000, 8 * 1024 * 1024);
            if (!imageCache.has(url)) {
                imageCache.set(url, downloadMediaBuffer(url, 15_000, 8 * 1024 * 1024));
            }
            return imageCache.get(url);
        };
        let nextImage = imageMode && articles[0]?.imageUrl ? fetchImage(articles[0].imageUrl) : null;
        nextImage?.catch(() => {});

        for (let i = 0; i < messages.length; i++) {
            const delayMs = imageMode ? IMAGE_DELAY_MS : MESSAGE_DELAY_MS;
            const currentImage = nextImage;
            nextImage =
                imageMode && articles[i + 1]?.imageUrl ? fetchImage(articles[i + 1].imageUrl) : null;
            nextImage?.catch(() => {});
            if (imageMode && articles[i]?.imageUrl) {
                try {
                    const buffer = await currentImage;
                    await sock.sendMessage(chatId, { image: buffer, caption: messages[i] });
                } catch (err) {
                    logger.warn(`Tech news image failed for "${articles[i].title}": ${err.message} — sending text`);
                    await sock.sendMessage(chatId, { text: messages[i] });
                }
            } else {
                await sock.sendMessage(chatId, { text: messages[i] });
            }
            if (i < messages.length - 1) {
                await delay(delayMs);
            }
        }

        if (markPosted) {
            await this.newsDatabase.markNewsPosted(
                articles.map((a) => a.title),
                chatId
            );
        }

        return messages.length;
    }

    async postNewsToGroup(sock, articles, groupId, imageMode = false, imageCache = null) {
        const postedFlags = await Promise.all(
            articles.map((article) => this.newsDatabase.isNewsPosted(article.title, groupId))
        );
        const unposted = articles.filter((_, i) => !postedFlags[i]);

        if (!unposted.length) {
            return false;
        }

        try {
            await this.sendArticleMessages(sock, groupId, unposted, { markPosted: true, imageMode, imageCache });
            botTelemetry.track('post', {
                kind: 'news',
                title: String(unposted[0]?.title || 'news').slice(0, 100),
                chatId: groupId,
                count: unposted.length,
            });
            return true;
        } catch (error) {
            logger.error(`Error posting news to ${groupId}: ${error.message}`);
            return false;
        }
    }

    async postNews(sock, articles) {
        if (!sock) {
            logger.error('WhatsApp socket not available for news');
            return { posted: 0, groups: 0 };
        }

        if (!articles.length) {
            return { posted: 0, groups: 0 };
        }

        const activeGroups = await this.groupManager.getNewsEnabledGroups();
        if (!activeGroups.length) {
            logger.warn('No groups with tech news enabled. Use /activate and /newson in a group.');
            return { posted: 0, groups: 0 };
        }

        logger.info(
            `Posting tech news (${articles.length} articles, up to ${this.config.NEWS_MIN_ARTICLES} messages) to ${activeGroups.length} group(s)...`
        );

        const imageCache = new Map();
        const results = await Promise.all(
            activeGroups.map(async (group) => {
                const ok = await this.postNewsToGroup(sock, articles, group.group_id, group.news_img === true, imageCache);
                if (ok) {
                    logger.info(`Tech news posted to ${group.group_name}`);
                } else {
                    logger.info(`News skipped or already posted to ${group.group_name}`);
                }
                return ok;
            })
        );

        const successCount = results.filter(Boolean).length;
        if (successCount > 0) {
            logger.info(`Tech news posted to ${successCount} group(s)`);
        }

        return { posted: successCount, groups: activeGroups.length };
    }

    async checkAndPostNews(sock, botState) {
        if (!sock) {
            logger.info('Waiting for WhatsApp connection (news)...');
            return;
        }

        logger.info('─── Checking for tech news (Inshorts) ───');
        botState.lastNewsCheckTime = Date.now();

        try {
            const articles = await this.fetchFreshArticles();

            if (articles.length) {
                logger.info(`${articles.length} tech article(s) to post.`);
                await this.postNews(sock, articles);
                await this.newsDatabase.clearQueue();
            } else {
                logger.info('No new tech news.');
            }

            const removed = await this.newsDatabase.cleanupOldNews(7);
            if (removed > 0) {
                logger.info(`Cleaned ${removed} old posted_news record(s)`);
            }
        } catch (error) {
            logger.error(`Error in news check: ${error.message}`);
        }
    }

    async scrapeAndQueueOnly() {
        try {
            const count = await this.scraper.scrapeAndQueue();
            if (count > 0) {
                logger.info(`News queue updated (+${count} article(s))`);
            }
            await this.newsDatabase.cleanupOldNews(7);
        } catch (error) {
            logger.error(`News scrape/queue failed: ${error.message}`);
        }
    }

    async previewNews(sock, chatId, articles) {
        if (!articles.length) {
            await sock.sendMessage(chatId, {
                text: '📭 No fresh tech news right now. Try again later.',
            });
            return 0;
        }

        return this.sendArticleMessages(sock, chatId, articles, { markPosted: false });
    }
}

export default NewsController;
