/**
 * Epic Games Database Model
 * Tracks posted Epic free games per group so each game posts once per group.
 * Mirrors NewsDatabase, minus the scrape queue (the Epic feed is the source).
 */

import { logger } from '../utils/logger.js';

class EpicGamesDatabase {
    constructor(mongoDb) {
        this.mongoDb = mongoDb;
        this.posted = null;
    }

    async init() {
        this.posted = this.mongoDb.collection('posted_epic_games');
        await Promise.all([
            this.posted.createIndex(
                { offer_id: 1, group_id: 1 },
                { unique: true, name: 'posted_epic_games_per_group' }
            ),
            this.posted.createIndex(
                { posted_at: 1 },
                { name: 'posted_epic_games_posted_at' }
            ),
        ]);
        logger.info('Mongo Epic games store ready');
    }

    async isGamePosted(offerId, groupId) {
        const row = await this.posted.findOne(
            { offer_id: offerId, group_id: groupId },
            { projection: { _id: 1 } }
        );
        return Boolean(row);
    }

    async markGamesPosted(games, groupId) {
        if (!games.length) {
            return;
        }
        const ops = games.map((game) => ({
            updateOne: {
                filter: { offer_id: game.offerId, group_id: groupId },
                update: {
                    $setOnInsert: {
                        offer_id: game.offerId,
                        group_id: groupId,
                        title: String(game.title || '').slice(0, 200),
                        posted_at: new Date(),
                    },
                },
                upsert: true,
            },
        }));
        await this.posted.bulkWrite(ops, { ordered: false });
    }

    async cleanupOldGames(days = 30) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        const result = await this.posted.deleteMany({ posted_at: { $lt: cutoff } });
        return result.deletedCount || 0;
    }

    close() {
        this.posted = null;
    }
}

export default EpicGamesDatabase;
