/**
 * Schedule Epic free games checks: every Thursday 21:35 IST (right after
 * Epic's 21:30 IST / 16:00 UTC swap) plus a daily 10:00 IST re-check as
 * backup for a missed swap. Mirrors the news scheduler's setTimeout-to-next-
 * slot pattern, weekday-aware. No durable slot store: the per-group posted
 * dedup in EpicGamesDatabase already makes a double run a no-op.
 */

import { logger } from './logger.js';
import { zonedParts, weekdayShortInTimezone } from './newsScheduler.js';

const WEEKLY_SLOT = { hour: 21, minute: 35, weekday: 'Thu' };
const DAILY_SLOT = { hour: 10, minute: 0, weekday: null };

function msUntilSlot(slot, timezone, fromMs = Date.now()) {
    for (let addMin = 0; addMin <= 8 * 24 * 60; addMin++) {
        const candidate = new Date(fromMs + addMin * 60_000);
        const p = zonedParts(candidate, timezone);
        if (p.hour === slot.hour && p.minute === slot.minute) {
            if (!slot.weekday || weekdayShortInTimezone(candidate, timezone) === slot.weekday) {
                return Math.max(addMin, 1) * 60_000;
            }
        }
    }
    return 8 * 24 * 60 * 60 * 1000;
}

/**
 * @param {object} options
 * @param {() => import('baileys').WASocket | null} options.getSock
 * @param {object} options.botState
 * @param {{ checkAndPostGames: Function }} options.epicController
 * @param {{ NEWS_TIMEZONE: string }} options.config
 * @returns {{ stop: () => void }}
 */
export function startEpicScheduler({ getSock, botState, epicController, config }) {
    let timeout = null;
    let stopped = false;
    const timezone = config.NEWS_TIMEZONE || 'Asia/Kolkata';

    const scheduleNext = () => {
        if (stopped) {
            return;
        }
        const delay = Math.min(
            msUntilSlot(WEEKLY_SLOT, timezone),
            msUntilSlot(DAILY_SLOT, timezone)
        );
        const nextAt = new Date(Date.now() + delay).toLocaleString('en-IN', {
            timeZone: timezone,
            dateStyle: 'medium',
            timeStyle: 'short',
        });
        logger.info(`🎮 Next Epic free games check scheduled at ${nextAt} (${timezone})`);

        timeout = setTimeout(async () => {
            try {
                const sock = getSock();
                if (!sock) {
                    return;
                }
                await epicController.checkAndPostGames(sock, botState);
            } catch (error) {
                logger.error(`Epic scheduled check failed: ${error.message}`);
            } finally {
                scheduleNext();
            }
        }, delay);
    };

    scheduleNext();

    return {
        stop() {
            stopped = true;
            if (timeout) {
                clearTimeout(timeout);
                timeout = null;
            }
        },
    };
}
