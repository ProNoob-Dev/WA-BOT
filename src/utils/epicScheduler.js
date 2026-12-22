/**
 * Schedule Epic free games checks every hour at :35 (timezone), plus one
 * check a minute after boot. Epic swaps games at 21:30 IST (16:00 UTC) —
 * weekly normally, daily during holiday mystery-game runs — so the 21:35
 * check catches a swap minutes after it lands instead of waiting for a
 * Thursday/daily slot. No durable slot store: the per-group posted dedup
 * in EpicGamesDatabase makes repeat checks a no-op, so a game posts once
 * per /epicon group, as soon as a check first sees it.
 */

import { logger } from './logger.js';
import { zonedParts } from './newsScheduler.js';

const CHECK_MINUTE = 35;
const BOOT_DELAY_MS = 60_000;

/** Ms until the next :35 wall-clock minute in `timezone` (1–60 min). */
export function msUntilNextEpicCheck(timezone, fromMs = Date.now()) {
    for (let addMin = 1; addMin <= 60; addMin++) {
        const candidate = new Date(fromMs + addMin * 60_000);
        if (zonedParts(candidate, timezone).minute === CHECK_MINUTE) {
            return addMin * 60_000;
        }
    }
    return 60 * 60_000;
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

    const scheduleNext = (delay) => {
        if (stopped) {
            return;
        }
        const nextAt = new Date(Date.now() + delay).toLocaleString('en-IN', {
            timeZone: timezone,
            dateStyle: 'medium',
            timeStyle: 'short',
        });
        logger.info(
            `🎮 Next Epic free games check scheduled at ${nextAt} (${timezone}), then hourly at :${CHECK_MINUTE}`
        );

        timeout = setTimeout(async () => {
            try {
                const sock = getSock();
                if (sock) {
                    await epicController.checkAndPostGames(sock, botState);
                }
            } catch (error) {
                logger.error(`Epic scheduled check failed: ${error.message}`);
            } finally {
                scheduleNext(msUntilNextEpicCheck(timezone));
            }
        }, delay);
    };

    scheduleNext(BOOT_DELAY_MS);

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
