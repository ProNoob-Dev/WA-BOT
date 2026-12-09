/**
 * Epic free games handlers: /epicon, /epicoff (per-group auto-post toggle,
 * mirrors /newson + /newsoff) and /epicfree (on-demand, anyone, any chat).
 */

import { logger } from '../../utils/logger.js';
import { extractPhoneNumber } from '../../utils/permissions.js';

const BAR = '━'.repeat(27);

async function getGroupName(sock, chatId) {
    try {
        const meta = await sock.groupMetadata(chatId);
        return meta?.subject || 'Unknown Group';
    } catch {
        return 'Unknown Group';
    }
}

export async function handleEpicOn(sock, chatId, senderJid, { groupManager, epicController, originalMsg }) {
    try {
        const senderPhone = extractPhoneNumber(senderJid);
        const isActive = await groupManager.isGroupActive(chatId);
        if (!isActive) {
            await sock.sendMessage(chatId, {
                text:
                    `${BAR}\nℹ️ *GROUP NOT ACTIVATED* ℹ️\n${BAR}\n\n` +
                    'Epic free games require an activated group.\n\nUse `/activate` first, then `/epicon`.',
            }, { quoted: originalMsg });
            return;
        }

        const groupName = await getGroupName(sock, chatId);
        await groupManager.setEpicEnabled(chatId, groupName, true, senderPhone);

        let r = `${BAR}\n`;
        r += '✅ *EPIC FREE GAMES ON* ✅\n';
        r += `${BAR}\n\n`;
        r += `📢 *Group:* ${groupName}\n\n`;
        r += '🎮 This group will get the new Epic free game every Thursday after 9:30 PM (IST) — poster + details, auto-posted.\n\n';
        r += `${BAR}\n`;
        r += '💡 Use `/epicoff` to stop';

        await sock.sendMessage(chatId, { text: r }, { quoted: originalMsg });
        logger.info(`🎮 Epic free games enabled: ${groupName} (${chatId}) by ${senderPhone}`);

        // Post this week's game(s) right away so the group sees it immediately.
        if (epicController) {
            await epicController
                .sendCurrentGames(sock, chatId, { markPosted: true })
                .catch((err) => logger.error(`Epic immediate post failed: ${err.message}`));
        }
    } catch (error) {
        logger.error(`Error enabling Epic free games: ${error.message}`);
    }
}

export async function handleEpicOff(sock, chatId, senderJid, { groupManager, originalMsg }) {
    try {
        const senderPhone = extractPhoneNumber(senderJid);
        const isActive = await groupManager.isGroupActive(chatId);
        if (!isActive) {
            await sock.sendMessage(chatId, {
                text:
                    `${BAR}\nℹ️ *GROUP NOT ACTIVATED* ℹ️\n${BAR}\n\n` +
                    'This group is not activated.\n\nUse `/activate` to enable courses and tech news.',
            }, { quoted: originalMsg });
            return;
        }

        const epicEnabled = await groupManager.isEpicEnabled(chatId);
        if (!epicEnabled) {
            await sock.sendMessage(chatId, {
                text:
                    `${BAR}\nℹ️ *EPIC FREE GAMES ALREADY OFF* ℹ️\n${BAR}\n\n` +
                    'Epic free games are not enabled in this group.\n\nUse `/epicon` to enable them.',
            }, { quoted: originalMsg });
            return;
        }

        const groupName = await getGroupName(sock, chatId);
        await groupManager.setEpicEnabled(chatId, groupName, false, senderPhone);

        let r = `${BAR}\n`;
        r += '🛑 *EPIC FREE GAMES OFF* 🛑\n';
        r += `${BAR}\n\n`;
        r += `📢 *Group:* ${groupName}\n\n`;
        r += '🎮 Epic free game posts are disabled here.\n\n';
        r += `${BAR}\n`;
        r += '💡 Use `/epicon` to enable again';

        await sock.sendMessage(chatId, { text: r }, { quoted: originalMsg });
        logger.info(`🎮 Epic free games disabled: ${chatId} by ${senderPhone}`);
    } catch (error) {
        logger.error(`Error disabling Epic free games: ${error.message}`);
    }
}

export async function handleEpicFree(sock, chatId, senderJid, { epicController, originalMsg }) {
    try {
        if (!epicController) {
            await sock.sendMessage(chatId, { text: '⚠️ Epic free games are not available.' }, { quoted: originalMsg });
            return;
        }
        await epicController.sendCurrentGames(sock, chatId);
    } catch (error) {
        logger.error(`Error fetching Epic free games: ${error.message}`);
    }
}
