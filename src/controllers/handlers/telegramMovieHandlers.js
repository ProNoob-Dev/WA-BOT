/**
 * /tglink — owner-only one-time Telegram login for the movie search.
 * /tgmovie — search the owner's Telegram movie channel, forward matches to
 * the link bot, send its links back to WhatsApp.
 */
import { logger } from '../../utils/logger.js';
import { config } from '../../config/config.js';
import { normalizePhoneNumber } from '../../utils/permissions.js';
import { DAILY_LIMIT, formatLimitReached } from '../../controllers/MovieController.js';
import { parseMovieQuery, audioOf, formatSize } from '../../services/TelegramMovieService.js';
import { safeSendMessage, editMessageText } from '../../utils/waMessage.js';

const OWNER_PHONE = String(config.TG_LOGIN_PHONE || '+918830285258').trim();

/** Queued send with a timeout — a raw socket send that hangs must never stall a run. */
function send(sock, chatId, text, originalMsg = null) {
    return safeSendMessage(sock, chatId, { text }, originalMsg || null);
}

/** Edit the progress message in place; a failed edit just skips that update. */
function updateProgress(sock, chatId, key, text) {
    return editMessageText(sock, chatId, key, text, { fallback: false });
}

export async function handleTgLink(sock, chatId, senderJid, ctx, originalMsg = null) {
    const service = ctx.telegramMovieService;
    if (!service) {
        await send(sock, chatId, '❌ Telegram movie search is not set up on this bot yet.', originalMsg);
        return;
    }
    try {
        if (service.isLoggedIn()) {
            await send(sock, chatId, '✅ Telegram is already logged in — try `/tgmovie <name>`.', originalMsg);
            return;
        }
        await service.beginLogin(OWNER_PHONE, chatId, senderJid);
        await send(sock, chatId, '📲 I sent a login code to your Telegram app (number ending 5258).\n\nReply here with the code to finish logging in.', originalMsg);
    } catch (err) {
        logger.warn(`tglink failed: ${err?.message || err}`);
        await send(sock, chatId, `❌ Telegram login could not start: ${err?.message || err}`, originalMsg);
    }
}

/** Plain-text reply handler — consumes the login code / 2FA password. */
export async function handlePendingTelegramInput(sock, chatId, senderJid, messageText, ctx, originalMsg = null) {
    const service = ctx.telegramMovieService;
    if (!service || !service.hasPendingLogin(chatId, senderJid)) return false;
    const text = String(messageText || '').trim();
    if (!text) return false;
    try {
        if (service._login?.needsPassword) {
            const { username, persisted } = await service.completePassword(text);
            await send(sock, chatId, `✅ Logged in to Telegram as @${username}.${persisted ? '' : '\n\n⚠️ I could not save the session to Koyeb — the login lasts until the next restart. Tell me and I will save it.'}\n\nNow try \`/tgmovie <name>\`.`, originalMsg);
            return true;
        }
        const { username, persisted } = await service.completeLogin(text);
        await send(sock, chatId, `✅ Logged in to Telegram as @${username}.${persisted ? '\n\nThe bot will restart once to pick up the saved session — give it a minute, then try `/tgmovie <name>`.' : '\n\n⚠️ I could not save the session to Koyeb — the login lasts until the next restart. Tell me and I will save it.'}`, originalMsg);
        return true;
    } catch (err) {
        if (err?.needsPassword) {
            if (service._login) service._login.needsPassword = true;
            await send(sock, chatId, '🔐 Two-step verification is on — reply with your Telegram password.', originalMsg);
            return true;
        }
        logger.warn(`Telegram login code failed: ${err?.message || err}`);
        await send(sock, chatId, `❌ That code did not work (${err?.message || err}). Run \`/tglink\` again for a fresh code.`, originalMsg);
        return true;
    }
}

export async function handleTgMovie(sock, chatId, senderJid, args, ctx, originalMsg = null) {
    const service = ctx.telegramMovieService;
    if (!service) {
        await send(sock, chatId, '❌ Telegram movie search is not set up on this bot yet.', originalMsg);
        return;
    }
    const query = (args || []).join(' ').trim();
    if (!query) {
        await send(sock, chatId, '🎬 Usage: `/tgmovie <movie or series name>`\n\nExample: `/tgmovie Hanuman`', originalMsg);
        return;
    }
    if (!parseMovieQuery(query).wanted) {
        await send(sock, chatId, '⚠️ Add the quality too — e.g. `/tgmovie Lucifer S01 720p`\n\nQualities: 480p, 720p, 1080p, 2160p, 4K.', originalMsg);
        return;
    }
    // Same daily limit as /movie: premium/owner/mod unlimited, everyone else
    // shares one counter per day. Fail open if the movie controller is absent.
    const mc = ctx.movieController;
    let limitPhone = '';
    let unlimited = false;
    let count = 0;
    if (mc) {
        try {
            const userId = await mc._resolvePhoneNumber(sock, chatId, senderJid);
            limitPhone = normalizePhoneNumber(userId);
            unlimited = await mc.isUnlimitedUser(userId);
            count = unlimited ? 0 : await mc.getUserSearchCount(limitPhone);
            if (!unlimited && count >= DAILY_LIMIT) {
                await send(sock, chatId, formatLimitReached(), originalMsg);
                return;
            }
        } catch (err) {
            logger.warn(`tgmovie limit check failed, letting it through: ${err?.message || err}`);
            limitPhone = '';
        }
    }
    const progress = await send(sock, chatId, `🔍 Searching Universe Database for *${query}*…`, originalMsg);
    const progressKey = progress?.key || null;
    // One message for the whole run: links keep appending to it, no spam.
    let messageText = `🔍 Searching Universe Database for *${query}*…`;
    const refresh = () => progressKey && updateProgress(sock, chatId, progressKey, messageText);
    let result;
    let sentCount = 0;
    let withLinks = 0;
    let floodMinutes = 0;
    try {
        result = await service.searchWithLinks(query, async ({ file, links, bot, floodWaitSeconds }, _index, total) => {
            sentCount += 1;
            if (links.length) withLinks += 1;
            if (floodWaitSeconds) floodMinutes = Math.max(1, Math.ceil(floodWaitSeconds / 60));
            messageText += `\n\n📁 *${file.fileName}*`;
            const audio = audioOf([file.fileName, file.caption].filter(Boolean).join(' '));
            if (audio) messageText += `\n🎧 ${audio}`;
            const size = formatSize(file.size);
            if (size) messageText += `\n💾 ${size}`;
            if (links.length) {
                messageText += `\n${links.map((u) => `🔗 ${u}`).join('\n')}`;
            } else if (floodWaitSeconds) {
                messageText += `\n_Telegram has paused forwards on the account — try again in about ${floodMinutes} min._`;
            } else messageText += '\n_No link back yet — every link bot was busy or silent. Try again in a bit._';
            await refresh();
        }, async (total, info) => {
            const note = info?.fellBack ? `⚠️ ${info.wantedQuality} not found — showing what's available.\n` : '';
            messageText = `${note}📂 Found ${total} file${total > 1 ? 's' : ''} in Universe Database — sending links…`;
            await refresh();
        });
    } catch (err) {
        logger.warn(`tgmovie search failed for "${query}": ${err?.message || err}`);
        const hint = /not logged in/i.test(String(err?.message || err))
            ? '\n\nRun `/tglink` first (owner only).'
            : '';
        const text = `❌ Search failed: ${err?.message || err}${hint}`;
        if (progressKey) await updateProgress(sock, chatId, progressKey, text);
        else await send(sock, chatId, text, originalMsg);
        return;
    }
    if (!result.files.length) {
        const text = `❌ Nothing found for *${query}* in Universe Database.`;
        if (progressKey) await updateProgress(sock, chatId, progressKey, text);
        else await send(sock, chatId, text, originalMsg);
        return;
    }
    if (withLinks === result.files.length) messageText += '\n\n✅ Sent all links.';
    else if (floodMinutes) messageText += `\n\n⚠️ Sent ${withLinks} of ${result.files.length} links — Telegram paused forwards on the account. Try again in about ${floodMinutes} min.`;
    else messageText += `\n\n⚠️ Sent ${withLinks} of ${result.files.length} links — the rest had no link yet. Try again in a bit.`;
    // A search that returned files counts against the daily limit.
    if (mc && limitPhone && !unlimited) {
        try { await mc.incrementSearchCount(limitPhone); } catch (err) {
            logger.warn(`tgmovie count increment failed: ${err?.message || err}`);
        }
    }
    // Same remaining-count footer as /movie (/search), so the user can see
    // their daily limit. `count` was read before this search, so -1 is the
    // search that just ran. Skipped when the controller is absent (fail open).
    if (mc && limitPhone) {
        messageText += unlimited
            ? '\n\n⭐ _Unlimited searches (Premium/Staff)_'
            : `\n\n🔢 _Searches left today: *${Math.max(0, DAILY_LIMIT - count - 1)}* / ${DAILY_LIMIT}_`;
    }
    await refresh();
}
