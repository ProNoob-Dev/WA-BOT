/**
 * Epic Games Controller
 * Fetches Epic's free games and posts them (poster image + caption) to
 * groups with /epicon on, or on demand for /epicfree. Mirrors NewsController:
 * per-group dedup, image fallback to text, telemetry.
 */

import { logger } from '../utils/logger.js';
import { fetchEpicFreeGames } from '../services/EpicGamesService.js';
import { formatEpicGameCaption, EPIC_NONE_FREE_TEXT } from '../utils/epicFormatter.js';
import { downloadMediaBuffer } from '../utils/downloadMediaBuffer.js';
import { botTelemetry } from '../utils/botTelemetry.js';

const MESSAGE_DELAY_MS = 1500;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

class EpicGamesController {
    constructor(epicDatabase, config, groupManager, fetchImpl = fetch) {
        this.epicDatabase = epicDatabase;
        this.config = config;
        this.groupManager = groupManager;
        this.fetchImpl = fetchImpl;
    }

    async fetchCurrentGames() {
        return fetchEpicFreeGames(this.fetchImpl);
    }

    async sendGameMessages(sock, chatId, games, nextUp, { markPosted = false } = {}) {
        if (!games.length) {
            return 0;
        }

        for (let i = 0; i < games.length; i++) {
            const caption = formatEpicGameCaption(games[i], nextUp);
            if (games[i].posterUrl) {
                try {
                    const buffer = await downloadMediaBuffer(games[i].posterUrl);
                    await sock.sendMessage(chatId, { image: buffer, caption });
                } catch (err) {
                    logger.warn(`Epic poster failed for "${games[i].title}": ${err.message} — sending text`);
                    await sock.sendMessage(chatId, { text: caption });
                }
            } else {
                await sock.sendMessage(chatId, { text: caption });
            }
            if (i < games.length - 1) {
                await delay(MESSAGE_DELAY_MS);
            }
        }

        if (markPosted) {
            await this.epicDatabase.markGamesPosted(games, chatId);
        }

        return games.length;
    }

    async postGamesToGroup(sock, games, nextUp, groupId) {
        const unposted = [];
        for (const game of games) {
            if (!(await this.epicDatabase.isGamePosted(game.offerId, groupId))) {
                unposted.push(game);
            }
        }

        if (!unposted.length) {
            return false;
        }

        try {
            await this.sendGameMessages(sock, groupId, unposted, nextUp, { markPosted: true });
            botTelemetry.track('post', {
                kind: 'epic',
                title: String(unposted[0]?.title || 'epic').slice(0, 100),
                chatId: groupId,
                count: unposted.length,
            });
            return true;
        } catch (error) {
            logger.error(`Error posting Epic games to ${groupId}: ${error.message}`);
            return false;
        }
    }

    async postGames(sock, games, nextUp) {
        if (!sock) {
            logger.error('WhatsApp socket not available for Epic games');
            return { posted: 0, groups: 0 };
        }

        if (!games.length) {
            return { posted: 0, groups: 0 };
        }

        const activeGroups = await this.groupManager.getEpicEnabledGroups();
        if (!activeGroups.length) {
            logger.warn('No groups with Epic free games enabled. Use /activate and /epicon in a group.');
            return { posted: 0, groups: 0 };
        }

        logger.info(
            `Posting Epic free games (${games.length} game(s)) to ${activeGroups.length} group(s)...`
        );

        const results = await Promise.all(
            activeGroups.map(async (group) => {
                const ok = await this.postGamesToGroup(sock, games, nextUp, group.group_id);
                if (ok) {
                    logger.info(`Epic free games posted to ${group.group_name}`);
                } else {
                    logger.info(`Epic games skipped or already posted to ${group.group_name}`);
                }
                return ok;
            })
        );

        const successCount = results.filter(Boolean).length;
        if (successCount > 0) {
            logger.info(`Epic free games posted to ${successCount} group(s)`);
        }

        return { posted: successCount, groups: activeGroups.length };
    }

    async checkAndPostGames(sock, botState) {
        if (!sock) {
            logger.info('Waiting for WhatsApp connection (Epic games)...');
            return;
        }

        logger.info('─── Checking for Epic free games ───');
        botState.lastEpicCheckTime = Date.now();

        try {
            const { current, nextUp } = await this.fetchCurrentGames();

            if (current.length) {
                logger.info(`${current.length} free Epic game(s) to post.`);
                await this.postGames(sock, current, nextUp);
            } else {
                logger.info('No free Epic games right now.');
            }

            const removed = await this.epicDatabase.cleanupOldGames(30);
            if (removed > 0) {
                logger.info(`Cleaned ${removed} old posted_epic_games record(s)`);
            }
        } catch (error) {
            logger.error(`Error in Epic check: ${error.message}`);
        }
    }

    /**
     * On-demand send of this week's free games (for /epicfree and the
     * immediate post when /epicon is turned on). markPosted=true only for the
     * /epicon case, so a manual /epicfree never suppresses the auto-post.
     */
    async sendCurrentGames(sock, chatId, { markPosted = false } = {}) {
        const { current, nextUp } = await this.fetchCurrentGames();
        if (!current.length) {
            await sock.sendMessage(chatId, { text: EPIC_NONE_FREE_TEXT });
            return 0;
        }
        return this.sendGameMessages(sock, chatId, current, nextUp, { markPosted });
    }
}

export default EpicGamesController;
