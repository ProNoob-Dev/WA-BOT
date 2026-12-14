/**
 * Stores no-sticker moderation warnings (per group, keyed by phone or JID).
 * Separate count from the /warn system (group_warns) — limit is 3 here.
 * Mirrors WarnDatabase.
 */

import { logger } from '../utils/logger.js';

class NoStickerDatabase {
    constructor(mongoDb) {
        this.mongoDb = mongoDb;
        this.warns = null;
    }

    async init() {
        this.warns = this.mongoDb.collection('nosticker_warns');
        await this.warns.createIndex(
            { group_id: 1, member_key: 1, created_at: -1 },
            { name: 'nosticker_warn_member_time' },
        );
        logger.info('Mongo no-sticker warn store ready');
    }

    /**
     * @param {object} params
     * @param {string} params.groupId
     * @param {string} params.memberKey
     * @param {string} [params.memberPhone]
     * @param {string} [params.memberJid]
     * @returns {Promise<{count: number}>} total warnings for this member in this group
     */
    async addWarn(params) {
        await this.warns.insertOne({
            group_id: params.groupId,
            member_key: params.memberKey,
            member_phone: params.memberPhone || '',
            member_jid: params.memberJid || '',
            reason: 'Sticker not deleted in a no-sticker group.',
            created_at: new Date(),
        });
        const count = await this.countWarns(params.groupId, params.memberKey);
        return { count };
    }

    async countWarns(groupId, memberKey) {
        return this.warns.countDocuments({ group_id: groupId, member_key: memberKey });
    }

    close() {
        this.warns = null;
    }
}

export default NoStickerDatabase;
