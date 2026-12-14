/**
 * /export — export business intel on command (anyone, any chat).
 *   /export            today's top products
 *   /export buyers     this week's buyers for those products
 *   /export <product>  deep dive on one product
 */

import { exportService } from '../../services/ExportService.js';
import { logger } from '../../utils/logger.js';

export async function handleExport(sock, chatId, senderJid, args, { originalMsg } = {}) {
    const arg = (args || []).join(' ').trim();
    try {
        await sock.sendMessage(chatId, {
            text: arg.toLowerCase() === 'buyers'
                ? '👥 Finding this week\'s buyers...'
                : arg
                    ? `📦 Checking export details for *${arg}*...`
                    : '🌍 Checking today\'s export products...',
        }, { quoted: originalMsg });

        const text = arg.toLowerCase() === 'buyers'
            ? await exportService.weeklyBuyers()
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
