/**
 * Agent skills auto-post scheduler: Mon/Wed/Fri 10:17 IST, top 4 skills to every
 * /skillson group. Independent of /activate (like /exporton).
 * Slot math reuses exportScheduler.msUntilSlot (no double-post).
 */

import { logger } from './logger.js';
import { msUntilSlot } from './exportScheduler.js';
import { postSkillsToGroup } from '../controllers/handlers/skillsHandlers.js';

export const SLOTS = ['Mon', 'Wed', 'Fri'].map((weekday) => ({ hour: 10, minute: 17, weekday }));

export function startSkillsScheduler({ getSock, groupManager, config }) {
    let timeout = null;
    let stopped = false;
    const timezone = config.NEWS_TIMEZONE || 'Asia/Kolkata';

    const postToGroups = async () => {
        const sock = getSock();
        const groups = await groupManager.getSkillsEnabledGroups();
        if (!sock || !groups.length) return 0;
        let posted = 0;
        for (const g of groups) {
            try {
                await postSkillsToGroup(sock, g.group_id, groupManager);
                posted += 1;
            } catch (err) {
                // GitHub down etc: skip this group today, never fake data.
                logger.error(`Agent skills post to ${g.group_id} failed: ${err.message}`);
            }
        }
        logger.info(`🤖 Agent skills posted to ${posted}/${groups.length} group(s)`);
        return posted;
    };

    const scheduleNext = () => {
        if (stopped) return;
        const delay = Math.min(...SLOTS.map((slot) => msUntilSlot(slot, timezone)));
        const nextAt = new Date(Date.now() + delay).toLocaleString('en-IN', {
            timeZone: timezone, dateStyle: 'medium', timeStyle: 'short',
        });
        logger.info(`🤖 Next agent skills post scheduled at ${nextAt} (${timezone})`);
        timeout = setTimeout(async () => {
            try {
                await postToGroups();
            } catch (err) {
                logger.error(`Agent skills scheduler error: ${err.message}`);
            } finally {
                scheduleNext();
            }
        }, delay);
    };

    scheduleNext();
    return {
        stop: () => {
            stopped = true;
            if (timeout) clearTimeout(timeout);
        },
    };
}
