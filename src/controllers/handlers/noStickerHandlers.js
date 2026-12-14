/**
 * No-sticker moderation: /nosticker on|off (per-group toggle, independent
 * of /activate) plus the auto-moderator that watches sticker messages in
 * groups where the toggle is on.
 *
 * Flow: sticker lands -> bot tags the sender, delete within 10s.
 * Deleted in time -> nothing, bot removes its own warning message.
 * Not deleted -> +1 sticker warning (separate count from /warn, cap 3).
 * At 3: bot removes the member if it is a group admin, else tags admins.
 * Nobody is exempt — group admins and bot staff get warnings too
 * (owner's call, 14 Dec 2026). Only stickers the bot itself sent are
 * ignored. Warnings never auto-reset.
 */

import { normalizeMessageContent } from 'baileys';
import { logger } from '../../utils/logger.js';
import { extractPhoneNumber, normalizePhoneNumber } from '../../utils/permissions.js';
import { kickFromGroup } from './warnHandlers.js';

const BAR = '━'.repeat(27);
export const NOSTICKER_MAX_WARNS = 3;
export const NOSTICKER_DELETE_DELAY_MS = 10_000;

/** True for stickerMessage (static/animated) and audio stickers. */
export function isStickerMessage(message) {
    if (!message) return false;
    const content = normalizeMessageContent(message);
    if (!content) return false;
    return Boolean(
        content.stickerMessage || content.audioStickerMessage?.message?.stickerMessage
    );
}

function mentionText(jid) {
    return `@${String(jid || '').split('@')[0].split(':')[0]}`;
}

async function getGroupName(sock, chatId) {
    try {
        const meta = await sock.groupMetadata(chatId);
        return meta?.subject || 'Unknown Group';
    } catch {
        return 'Unknown Group';
    }
}

/** /nosticker on|off|status — permission (admins + staff) is enforced by
 *  the registry role via checkCommandAccess, like /epicon. */
export async function handleNoSticker(sock, chatId, senderJid, args, ctx) {
    const { groupManager, originalMsg } = ctx;
    try {
        const action = String(args?.[0] || '').toLowerCase();

        if (action !== 'on' && action !== 'off') {
            const enabled = await groupManager.isNoStickerEnabled(chatId);
            await sock.sendMessage(chatId, {
                text:
                    `${BAR}\n🚫 *NO-STICKER MODE* 🚫\n${BAR}\n\n` +
                    `📊 *Status:* ${enabled ? 'ON — stickers are not allowed here' : 'OFF'}\n\n` +
                    '💡 *Usage:*\n' +
                    '• `/nosticker on` — stickers get a 10-second delete warning\n' +
                    '• `/nosticker off` — allow stickers again\n\n' +
                    '_3 sticker warnings = removal. Nobody is exempt, admins and staff included._',
            }, { quoted: originalMsg });
            return;
        }

        const enabled = action === 'on';
        const groupName = await getGroupName(sock, chatId);
        await groupManager.setNoStickerEnabled(
            chatId, groupName, enabled, extractPhoneNumber(senderJid)
        );

        let r = `${BAR}\n`;
        r += enabled ? '🚫 *NO-STICKER MODE ON* 🚫\n' : '✅ *NO-STICKER MODE OFF* ✅\n';
        r += `${BAR}\n\n`;
        r += `📢 *Group:* ${groupName}\n\n`;
        r += enabled
            ? 'Stickers are not allowed here. Anyone who sends one gets 10 seconds to delete it, or a warning. 3 warnings = removal.\n\n'
            : 'Stickers are allowed here again.\n\n';
        r += `${BAR}\n`;
        r += enabled ? '💡 Use `/nosticker off` to allow stickers' : '💡 Use `/nosticker on` to block stickers';

        await sock.sendMessage(chatId, { text: r }, { quoted: originalMsg });
        logger.info(`🚫 No-sticker ${enabled ? 'ON' : 'OFF'}: ${groupName} (${chatId})`);
    } catch (error) {
        logger.error(`Error in /nosticker: ${error.message}`);
    }
}

export class NoStickerModerator {
    constructor({ groupManager, noStickerDatabase, deleteDelayMs = NOSTICKER_DELETE_DELAY_MS, maxPending = 500 }) {
        this.groupManager = groupManager;
        this.noStickerDatabase = noStickerDatabase;
        this.deleteDelayMs = deleteDelayMs;
        this.maxPending = maxPending;
        /** `${chatId}:${messageId}` -> pending entry (timer + keys) */
        this.pending = new Map();
        /**
         * Ids of stickers the bot itself sent. The owner shares the bot's
         * number, so his manual stickers arrive fromMe just like bot
         * output; only bot-sent ids are ignored, his get warned.
         */
        this.botSentStickerIds = new Set();
    }

    /** Record a sticker the bot just sent so it is never moderated. */
    noteBotSentSticker(messageId) {
        if (!messageId) return;
        this.botSentStickerIds.add(messageId);
        if (this.botSentStickerIds.size > 500) {
            // Drop oldest (Set keeps insertion order).
            this.botSentStickerIds.delete(this.botSentStickerIds.values().next().value);
        }
    }

    /**
     * Called for every incoming group message. Returns true when the
     * message was a sticker in a no-sticker group and was acted on.
     */
    async maybeHandleSticker(sock, msg, chatId, senderJid) {
        try {
            if (!chatId?.endsWith('@g.us') || !senderJid) return false;
            // Ignore only stickers the bot itself sent; the owner's manual
            // stickers share the bot number (fromMe) and DO get warned.
            if (msg?.key?.fromMe && this.botSentStickerIds.has(msg.key.id)) return false;
            if (!isStickerMessage(msg.message)) return false;

            const pendingKey = `${chatId}:${msg.key.id}`;
            if (this.pending.has(pendingKey) || this.pending.size >= this.maxPending) return false;

            if (!(await this.groupManager.isNoStickerEnabled(chatId))) return false;

            // Nobody is exempt: group admins and bot staff get warnings too.

            const sent = await sock.sendMessage(chatId, {
                text:
                    `🚫 ${mentionText(senderJid)} Stickers are not allowed in this group.\n` +
                    'Delete your sticker within 10 seconds, or you will get a warning.',
                mentions: [senderJid],
            }, { quoted: msg });

            const entry = {
                chatId,
                senderJid,
                stickerKey: msg.key,
                warnMsgKey: sent?.key || null,
                timer: null,
            };
            entry.timer = setTimeout(() => {
                void this._onTimeout(sock, pendingKey).catch((err) =>
                    logger.error(`No-sticker timeout error: ${err.message}`)
                );
            }, this.deleteDelayMs);
            entry.timer.unref?.();
            this.pending.set(pendingKey, entry);
            return true;
        } catch (err) {
            logger.error(`No-sticker check error: ${err.message}`);
            return false;
        }
    }

    /**
     * Sender deleted the sticker in time: cancel the warning and remove
     * the bot's own delete-warning message. Returns true if it matched.
     */
    async handleRevoke(sock, chatId, messageId) {
        const pendingKey = `${chatId}:${messageId}`;
        const entry = this.pending.get(pendingKey);
        if (!entry) return false;
        clearTimeout(entry.timer);
        this.pending.delete(pendingKey);
        if (entry.warnMsgKey) {
            await sock.sendMessage(chatId, { delete: entry.warnMsgKey }).catch(() => {});
        }
        return true;
    }

    async _onTimeout(sock, pendingKey) {
        const entry = this.pending.get(pendingKey);
        if (!entry) return;
        this.pending.delete(pendingKey);
        const { chatId, senderJid, stickerKey } = entry;

        // Member key like warnHandlers: phone when resolvable, else the JID.
        let phone = normalizePhoneNumber(extractPhoneNumber(senderJid));
        if (!phone && senderJid.includes('@lid')) {
            phone = await this.groupManager
                .resolveParticipantPhoneCached(sock, chatId, senderJid)
                .catch(() => '');
            phone = normalizePhoneNumber(phone);
        }
        const memberKey = phone || senderJid;

        const { count } = await this.noStickerDatabase.addWarn({
            groupId: chatId,
            memberKey,
            memberPhone: phone,
            memberJid: senderJid,
        });
        const shown = Math.min(count, NOSTICKER_MAX_WARNS);

        const botIsAdmin = await this.groupManager
            .isBotGroupAdminAsync(sock, chatId)
            .catch(() => false);
        if (botIsAdmin) {
            await sock.sendMessage(chatId, { delete: stickerKey }).catch(() => {});
        }

        await sock.sendMessage(chatId, {
            text:
                `⚠️ ${mentionText(senderJid)} Warning ${shown}/${NOSTICKER_MAX_WARNS}\n` +
                'Reason: Sticker not deleted in a no-sticker group.\n' +
                '3 warnings = removal from the group.',
            mentions: [senderJid],
        });

        if (count < NOSTICKER_MAX_WARNS) return;

        const kick = await kickFromGroup(sock, chatId, senderJid, phone, this.groupManager)
            .catch((err) => ({ ok: false, reason: 'kick_failed', error: err.message }));
        if (kick.ok) {
            await sock.sendMessage(chatId, {
                text: `🚫 ${mentionText(senderJid)} was removed — 3 sticker warnings.`,
                mentions: [senderJid],
            });
            logger.info(`🚫 No-sticker: removed ${senderJid} from ${chatId} (${count} warns)`);
            return;
        }

        // Bot cannot remove (not admin, or kick rejected): tag group admins.
        let adminJids = [];
        try {
            const meta = await this.groupManager.getGroupMetadataCached(sock, chatId);
            adminJids = (meta.participants || [])
                .filter((p) => p.admin === 'admin' || p.admin === 'superadmin')
                .map((p) => p.id)
                .filter(Boolean);
        } catch {
            // Metadata unavailable — still send the notice without tags.
        }
        const tagLine = adminJids.length
            ? `\n${adminJids.map(mentionText).join(' ')}`
            : '';
        await sock.sendMessage(chatId, {
            text:
                `⚠️ Admins, ${mentionText(senderJid)} has reached 3 sticker warnings. Please remove them.` +
                tagLine,
            mentions: [senderJid, ...adminJids],
        });
    }
}
