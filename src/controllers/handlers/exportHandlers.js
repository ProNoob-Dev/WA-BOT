/**
 * /export — export business intel on command (anyone, any chat).
 *   /export            today's top products
 *   /export buyers     this week's buyers (watchlist products first)
 *   /export watchlist  Jaikishan's full product watchlist with HS codes
 *   /export <product>  deep dive on one product
 */

import { exportService } from '../../services/ExportService.js';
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

/** /exporton — daily export auto-post, independent of /activate. */
export async function handleExportOn(sock, chatId, senderJid, { groupManager, originalMsg }) {
    try {
        const groupName = await getGroupName(sock, chatId);
        await groupManager.setExportEnabled(
            chatId, groupName, true, extractPhoneNumber(senderJid));
        await sock.sendMessage(chatId, {
            text: `${BAR}\n✅ *EXPORT DAILY ON* ✅\n${BAR}\n\n` +
                '🌍 Har subah 9 baje top export products yahan auto-post honge.\n' +
                '👥 Har Monday 9:05 baje buyers wali list bhi aayegi.\n\n' +
                '💡 Band karne ke liye `/exportoff`',
        }, { quoted: originalMsg });
        // Post today's products right away so the group sees it immediately.
        const text = await exportService.dailyProducts();
        await sock.sendMessage(chatId, { text });
    } catch (error) {
        logger.error(`Error enabling export daily: ${error.message}`);
    }
}

export async function handleExportOff(sock, chatId, senderJid, { groupManager, originalMsg }) {
    try {
        const groupName = await getGroupName(sock, chatId);
        await groupManager.setExportEnabled(
            chatId, groupName, false, extractPhoneNumber(senderJid));
        await sock.sendMessage(chatId, {
            text: `${BAR}\nℹ️ *EXPORT DAILY OFF* ℹ️\n${BAR}\n\n` +
                'Daily export auto-post band kar diya. `/export` command phir bhi chalega.',
        }, { quoted: originalMsg });
    } catch (error) {
        logger.error(`Error disabling export daily: ${error.message}`);
    }
}

export async function handleExport(sock, chatId, senderJid, args, { originalMsg } = {}) {
    const arg = (args || []).join(' ').trim();
    try {
        await sock.sendMessage(chatId, {
            text: arg.toLowerCase() === 'buyers'
                ? '👥 Finding this week\'s buyers...'
                : arg.toLowerCase() === 'watchlist'
                    ? '👁 Watchlist nikaal raha hoon...'
                    : arg
                        ? `📦 Checking export details for *${arg}*...`
                        : '🌍 Checking today\'s export products...',
        }, { quoted: originalMsg });

        const text = arg.toLowerCase() === 'buyers'
            ? await exportService.weeklyBuyers()
            : arg.toLowerCase() === 'watchlist'
                ? exportService.watchlistMessage()
                : arg
                    ? await exportService.productDeepDive(arg)
                    : await exportService.dailyProducts();

        await sock.sendMessage(chatId, { text }, { quoted: originalMsg });
    } catch (error) {
        logger.error(`Export command error: ${error.message}`);
        await sock.sendMessage(chatId, {
            text: '⚠️ Export data nahi mila abhi. Thodi der baad phir try karo.',
        }, { quoted: originalMsg }).catch(() => {});
    }
}
