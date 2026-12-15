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

// One-shot manual re-post: EXPORT_POST_ON_BOOT=YYYY-MM-DD (IST) posts
// today's products once shortly after boot. Date-specific, so a stale
// env value can never re-fire on a later day.
export function shouldPostOnBoot(envValue, timezone, now = new Date()) {
    if (!envValue) return false;
    const p = zonedParts(now, timezone);
    const today = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    return envValue.trim() === today;
}

export function startExportScheduler({ getSock, groupManager, config }) {
    let timeout = null;
    let stopped = false;
    const timezone = config.NEWS_TIMEZONE || 'Asia/Kolkata';

    const postToGroups = async (kind) => {
        const sock = getSock();
        const groups = await groupManager.getExportEnabledGroups();
        if (!sock || !groups.length) return 0;
        const text = kind === 'buyers'
            ? await exportService.weeklyBuyers()
            : await exportService.dailyProducts();
        for (const g of groups) {
            await sock.sendMessage(g.group_id, { text })
                .catch((err) => logger.error(
                    `Export post to ${g.group_id} failed: ${err.message}`));
        }
        logger.info(`🌍 Export ${kind} posted to ${groups.length} group(s)`);
        return groups.length;
    };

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
                await postToGroups(next.slot.kind);
            } catch (err) {
                logger.error(`Export scheduler error: ${err.message}`);
            } finally {
                scheduleNext();
            }
        }, next.delay);
    };

    scheduleNext();

    if (shouldPostOnBoot(process.env.EXPORT_POST_ON_BOOT, timezone)) {
        logger.info('🌍 EXPORT_POST_ON_BOOT matches today, one-shot products post in 60s');
        let attempts = 0;
        const tryPost = async () => {
            if (stopped) return;
            attempts += 1;
            try {
                if (await postToGroups('products')) {
                    logger.info('🌍 Export one-shot boot post done');
                    return;
                }
                logger.warn(`Export one-shot boot post: no socket/groups yet (attempt ${attempts})`);
            } catch (err) {
                logger.error(`Export one-shot boot post error: ${err.message}`);
            }
            if (attempts < 10) setTimeout(tryPost, 30_000);
            else logger.error('Export one-shot boot post gave up after 10 attempts');
        };
        setTimeout(tryPost, 60_000);
    }
    return {
        stop: () => {
            stopped = true;
            if (timeout) clearTimeout(timeout);
        },
    };
}
