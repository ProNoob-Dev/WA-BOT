/**
 * /skills — today's best agent skills (anyone, any chat).
 * /skillson /skillsoff — Mon/Wed/Fri 10:17 AM IST auto-post per group,
 * staff only, independent of /activate (like /exporton).
 * Per-group dedup: a skill posts once per group.
 */

import { agentSkillsService } from '../../services/AgentSkillsService.js';
import { logger } from '../../utils/logger.js';
import { extractPhoneNumber } from '../../utils/permissions.js';

const BAR = '━'.repeat(27);
const isGroup = (chatId) => String(chatId).endsWith('@g.us');

async function getGroupName(sock, chatId) {
    try {
        const meta = await sock.groupMetadata(chatId);
        return meta?.subject || 'Unknown Group';
    } catch {
        return 'Unknown Group';
    }
}

/** Send today's skills to a group and mark them posted (dedup). */
export async function postSkillsToGroup(sock, groupId, groupManager) {
    const { text, repos } = await agentSkillsService.postForGroup(groupManager, groupId);
    await sock.sendMessage(groupId, { text });
    await groupManager.markSkillsPosted(repos, groupId);
    return repos.length;
}

export async function handleSkillsOn(sock, chatId, senderJid, { groupManager, originalMsg }) {
    try {
        const groupName = await getGroupName(sock, chatId);
        await groupManager.setSkillsEnabled(
            chatId, groupName, true, extractPhoneNumber(senderJid));
        await sock.sendMessage(chatId, {
            text: `${BAR}\n✅ *AGENT SKILLS DAILY ON* ✅\n${BAR}\n\n` +
                '🤖 Best agent skills (Cursor, Claude, Gemini) will auto-post here every Mon, Wed and Fri at 10:17 AM.\n' +
                'Each skill comes with an explanation, stars and GitHub link. No repeats.\n\n' +
                '💡 Use `/skillsoff` to stop',
        }, { quoted: originalMsg });
        // Post today's skills right away so the group sees it immediately.
        await postSkillsToGroup(sock, chatId, groupManager);
    } catch (error) {
        logger.error(`Error enabling agent skills daily: ${error.message}`);
        await sock.sendMessage(chatId, {
            text: '⚠️ Could not fetch skills data right now (GitHub unreachable). Auto-post will try on the next Mon/Wed/Fri at 10:17 AM, or try `/skills` again later.',
        }, { quoted: originalMsg }).catch(() => {});
    }
}

export async function handleSkillsOff(sock, chatId, senderJid, { groupManager, originalMsg }) {
    try {
        const groupName = await getGroupName(sock, chatId);
        await groupManager.setSkillsEnabled(
            chatId, groupName, false, extractPhoneNumber(senderJid));
        await sock.sendMessage(chatId, {
            text: `${BAR}\nℹ️ *AGENT SKILLS DAILY OFF* ℹ️\n${BAR}\n\n` +
                'Agent skills auto-post is off. The `/skills` command will still work.',
        }, { quoted: originalMsg });
    } catch (error) {
        logger.error(`Error disabling agent skills daily: ${error.message}`);
    }
}

export async function handleSkills(sock, chatId, senderJid, args, { groupManager, originalMsg } = {}) {
    try {
        if (isGroup(chatId) && groupManager) {
            await postSkillsToGroup(sock, chatId, groupManager);
        } else {
            const { text } = await agentSkillsService.postForGroup(null, null);
            await sock.sendMessage(chatId, { text }, { quoted: originalMsg });
        }
    } catch (error) {
        logger.error(`Skills command error: ${error.message}`);
        await sock.sendMessage(chatId, {
            text: '⚠️ Could not fetch skills data right now. Please try again in a while.',
        }, { quoted: originalMsg }).catch(() => {});
    }
}
