/**
 * Export auto-post scheduler: daily 09:00 IST products to every
 * /exporton group, plus Monday 09:05 IST buyers. Independent of
 * /activate (like /nosticker). Slot pattern mirrors epicScheduler.
 */

import { logger } from './logger.js';
import { zonedParts, weekdayShortInTimezone } from './newsScheduler.js';
import { exportService } from '../services/ExportService.js';

const SLOTS = [
    { hour: 9, minute: 0, weekday: null, kind: 'products' },
    { hour: 9, minute: 5, weekday: 'Mon', kind: 'buyers' },
];

// Delay to the START of the next slot minute, strictly after fromMs.
// The old addMin-from-now version matched the current minute again when
// rescheduling right after a post (9:00:30 -> "next" 9:01), double-posting
// on 15 Dec 2026. Epoch minute boundaries align with local ones in IST.
export function msUntilSlot(slot, timezone, fromMs = Date.now()) {
    const minuteStart = fromMs - (fromMs % 60_000);
    for (let addMin = 1; addMin <= 8 * 24 * 60; addMin++) {
        const candidate = new Date(minuteStart + addMin * 60_000);
        const p = zonedParts(candidate, timezone);
        if (p.hour === slot.hour && p.minute === slot.minute) {
            if (!slot.weekday || weekdayShortInTimezone(candidate, timezone) === slot.weekday) {
                return candidate.getTime() - fromMs;
            }
        }
    }
    return 8 * 24 * 60 * 60 * 1000;
}

export function startExportScheduler({ getSock, groupManager, config }) {
    let timeout = null;
    let stopped = false;
    const timezone = config.NEWS_TIMEZONE || 'Asia/Kolkata';

    const scheduleNext = () => {
        if (stopped) return;
        const next = SLOTS
            .map((slot) => ({ slot, delay: msUntilSlot(slot, timezone) }))
            .sort((a, b) => a.delay - b.delay)[0];
        const nextAt = new Date(Date.now() + next.delay).toLocaleString('en-IN', {
            timeZone: timezone, dateStyle: 'medium', timeStyle: 'short',
        });
        logger.info(`🌍 Next export ${next.slot.kind} post scheduled at ${nextAt} (${timezone})`);

        timeout = setTimeout(async () => {
            try {
                const sock = getSock();
                const groups = await groupManager.getExportEnabledGroups();
                if (sock && groups.length) {
                    const text = next.slot.kind === 'buyers'
                        ? await exportService.weeklyBuyers()
                        : await exportService.dailyProducts();
                    for (const g of groups) {
                        await sock.sendMessage(g.group_id, { text })
                            .catch((err) => logger.error(
                                `Export post to ${g.group_id} failed: ${err.message}`));
                    }
                    logger.info(`🌍 Export ${next.slot.kind} posted to ${groups.length} group(s)`);
                }
            } catch (err) {
                logger.error(`Export scheduler error: ${err.message}`);
            } finally {
                scheduleNext();
            }
        }, next.delay);
    };

    scheduleNext();
    return {
        stop: () => {
            stopped = true;
            if (timeout) clearTimeout(timeout);
        },
    };
}
