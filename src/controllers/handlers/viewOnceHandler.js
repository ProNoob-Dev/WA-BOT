/**
 * View-once message revealer — reply to a view-once image/video/audio
 * with /vv to re-send it as a normal message.
 */

import { downloadContentFromMessage, downloadMediaMessage } from 'baileys';
import { logger } from '../../utils/logger.js';
import { buildQuotedTargetMessage, getContextInfo, safeSendMessage } from '../../utils/waMessage.js';
import { loadViewOnceMedia, saveViewOnceMedia } from '../../utils/viewOnceStore.js';

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

/**
 * Walk ephemeral / view-once wrappers and detect media with viewOnce flag.
 * Modern WA often quotes view-once as plain imageMessage { viewOnce: true }.
 * @param {object|null|undefined} quoted
 * @returns {{ ok: true, kind: 'image'|'video'|'audio', media: object, caption: string } | { ok: false, reason: string }}
 */
export function extractViewOnceMedia(quoted) {
    if (!quoted || typeof quoted !== 'object') {
        return { ok: false, reason: 'missing' };
    }

    let cur = quoted;
    let sawWrapper = false;
    let deviceSent = false;

    for (let i = 0; i < 8 && cur; i++) {
        if (cur.ephemeralMessage?.message) {
            cur = cur.ephemeralMessage.message;
            continue;
        }
        if (cur.viewOnceMessage?.message) {
            sawWrapper = true;
            cur = cur.viewOnceMessage.message;
            continue;
        }
        if (cur.viewOnceMessageV2?.message) {
            sawWrapper = true;
            cur = cur.viewOnceMessageV2.message;
            continue;
        }
        if (cur.viewOnceMessageV2Extension?.message) {
            sawWrapper = true;
            cur = cur.viewOnceMessageV2Extension.message;
            continue;
        }
        if (cur.documentWithCaptionMessage?.message) {
            cur = cur.documentWithCaptionMessage.message;
            continue;
        }
        // Own view-once sent from the phone syncs to the bot wrapped like this.
        if (cur.deviceSentMessage?.message) {
            deviceSent = true;
            cur = cur.deviceSentMessage.message;
            continue;
        }
        break;
    }

    if (!cur || typeof cur !== 'object') {
        return { ok: false, reason: 'empty' };
    }

    const image = cur.imageMessage;
    const video = cur.videoMessage;
    const audio = cur.audioMessage;
    const flagOf = (m) => m && (m.viewOnce === true || m.viewOnce === 1 || m.viewOnce === '1');
    const flagged = flagOf(image) || flagOf(video) || flagOf(audio);
    const strictViewOnce = Boolean(sawWrapper || flagged);
    const downloadable = (m) =>
        Boolean(m && (m.mediaKey || m.directPath || m.url || m.mediaKeyTimestamp));

    if (!sawWrapper && !flagged) {
        // DM quotes often strip the viewOnce flag but still leave downloadable media.
        // /vv is explicitly a reveal command — accept downloadable image/video/audio.
        if (downloadable(image) || downloadable(video) || downloadable(audio)) {
            sawWrapper = true;
        } else if (!image && !video && !audio) {
            return { ok: false, reason: 'opened_or_missing' };
        } else {
            return { ok: false, reason: 'not_view_once' };
        }
    }

    if (image) {
        return {
            ok: true,
            kind: 'image',
            media: image,
            caption: String(image.caption || ''),
            viewOnce: strictViewOnce,
            deviceSent,
        };
    }
    if (video) {
        return {
            ok: true,
            kind: 'video',
            media: video,
            caption: String(video.caption || ''),
            viewOnce: strictViewOnce,
            deviceSent,
        };
    }
    if (audio) {
        return {
            ok: true,
            kind: 'audio',
            media: audio,
            caption: '',
            viewOnce: strictViewOnce,
            deviceSent,
        };
    }

    return { ok: false, reason: 'unsupported' };
}

function resolveQuotedMessage(originalMsg) {
    const viaHelper = buildQuotedTargetMessage(originalMsg)?.message;
    if (viaHelper) return viaHelper;

    const msg = originalMsg?.message;
    return (
        msg?.extendedTextMessage?.contextInfo?.quotedMessage ||
        msg?.imageMessage?.contextInfo?.quotedMessage ||
        msg?.videoMessage?.contextInfo?.quotedMessage ||
        msg?.documentMessage?.contextInfo?.quotedMessage ||
        msg?.buttonsResponseMessage?.contextInfo?.quotedMessage ||
        msg?.templateButtonReplyMessage?.contextInfo?.quotedMessage ||
        msg?.listResponseMessage?.contextInfo?.quotedMessage ||
        null
    );
}

const hasDownloadUrl = (m) => Boolean(m?.url || m?.directPath);

/**
 * Quoted view-once stubs often strip url/directPath (log: "No valid media
 * URL or directPath present in message"). Hydrate from the cached original
 * message (same pattern as waDocument), else ask sender to re-upload.
 */
export async function hydrateViewOnceMedia(sock, originalMsg, extracted) {
    if (!extracted?.ok) return extracted;
    const target = buildQuotedTargetMessage(originalMsg);
    const ctx = getContextInfo(originalMsg?.message);
    const remoteJid = target?.key?.remoteJid || ctx?.remoteJid || originalMsg?.key?.remoteJid;
    const id = target?.key?.id || ctx?.stanzaId;
    // Captured-on-arrival buffer beats every stub path.
    const fromStore = await loadViewOnceMedia(remoteJid, id);
    if (fromStore?.buffer?.length) {
        logger.info(`ViewOnce hydrate id=${id} source=captured-buffer bytes=${fromStore.buffer.length}`);
        return { ...extracted, kind: fromStore.kind || extracted.kind, caption: fromStore.caption || extracted.caption, buffer: fromStore.buffer };
    }
    if (hasDownloadUrl(extracted.media)) return extracted;
    const cached =
        (id && remoteJid ? sock?.__getCachedMessage?.({ remoteJid, id }) : null) ||
        (id ? sock?.__findCachedMessageById?.(id) : null);
    const fromCache = cached ? extractViewOnceMedia(cached) : null;
    logger.info(
        `ViewOnce hydrate id=${id} cache=${cached ? 'hit' : 'miss'} cacheUrl=${Boolean(fromCache?.ok && hasDownloadUrl(fromCache.media))} store=${fromStore ? 'hit' : 'miss'}`
    );
    if (fromCache?.ok && hasDownloadUrl(fromCache.media)) return fromCache;
    if (fromStore?.ok && hasDownloadUrl(fromStore.media)) return fromStore;
    if (target && sock?.updateMediaMessage) {
        try {
            const updated = await sock.updateMediaMessage(target);
            const fromReupload = updated?.message ? extractViewOnceMedia(updated.message) : null;
            if (fromReupload?.ok && hasDownloadUrl(fromReupload.media)) return fromReupload;
            logger.warn(`ViewOnce reupload id=${id} returned no url/directPath`);
        } catch (err) {
            logger.warn(`ViewOnce reupload failed id=${id}: ${err.message}`);
        }
    }
    return extracted;
}

async function downloadViewOnce(sock, originalMsg, extracted) {
    if (extracted.buffer?.length) return extracted.buffer;
    if (hasDownloadUrl(extracted.media)) {
        return streamToBuffer(await downloadContentFromMessage(extracted.media, extracted.kind));
    }
    const target = buildQuotedTargetMessage(originalMsg);
    if (!target) throw new Error('media link missing in quoted message');
    const buf = await downloadMediaMessage(target, 'buffer', {}, {
        reuploadRequest: sock?.updateMediaMessage?.bind(sock),
        getMessage: async (key) => sock?.__getCachedMessage?.(key),
    });
    if (!buf?.length) throw new Error('empty media buffer');
    return buf;
}

const captureInFlight = new Set();

/**
 * Capture view-once media the moment it arrives. Quoted stubs strip
 * url/directPath and re-upload of a quoted stub fails (live log 23 Dec
 * 03:54 IST), so /vv must not depend on the quote at all: download now,
 * while the original message (correct key/participant) is in hand, and
 * persist the buffer keyed by message id.
 */
export async function captureViewOnce(sock, msg, deps = {}) {
    const extracted = extractViewOnceMedia(msg?.message);
    if (!extracted.ok) return;
    const { remoteJid, id, fromMe } = msg.key || {};
    if (!remoteJid || !id || captureInFlight.has(id)) return;
    // Own view-once synced from the phone may arrive as deviceSentMessage
    // with the viewOnce flag/wrapper stripped (live 23 Dec 04:02 IST: no
    // "ViewOnce seen" log at all, hydrate cache=miss store=miss). Capture
    // metadata for own media so /vv can still download it; only strict
    // view-once gets its buffer persisted.
    if (!extracted.viewOnce && !extracted.deviceSent) return;
    captureInFlight.add(id);
    const save = deps.save || saveViewOnceMedia;
    const fields = ['url', 'directPath', 'mediaKey'].filter((f) => extracted.media?.[f]).join('+') || 'none';
    logger.info(
        `ViewOnce seen id=${id} kind=${extracted.kind} fromMe=${Boolean(fromMe)} viewOnce=${extracted.viewOnce} deviceSent=${Boolean(extracted.deviceSent)} fields=${fields}`
    );
    try {
        if (!extracted.viewOnce) {
            await save(remoteJid, id, extracted);
            logger.info(`ViewOnce metadata captured id=${id} (own media, flag stripped)`);
            return;
        }
        let media = extracted;
        if (!hasDownloadUrl(media.media) && sock?.updateMediaMessage) {
            const updated = await sock.updateMediaMessage(msg);
            const fromReupload = updated?.message ? extractViewOnceMedia(updated.message) : null;
            if (fromReupload?.ok && hasDownloadUrl(fromReupload.media)) media = fromReupload;
        }
        const download = deps.download || (async (m, k) => streamToBuffer(await downloadContentFromMessage(m, k)));
        const buf = await download(media.media, media.kind);
        if (!buf.length) throw new Error('empty media buffer');
        // Mongo doc cap: keep base64 under ~15MB; bigger media keeps metadata only.
        await save(remoteJid, id, media, buf.length <= 11 * 1024 * 1024 ? buf : null);
        logger.info(`ViewOnce captured id=${id} bytes=${buf.length}`);
    } catch (err) {
        logger.warn(`ViewOnce capture failed id=${id}: ${err.message}`);
        await save(remoteJid, id, extracted).catch(() => {});
    } finally {
        captureInFlight.delete(id);
    }
}

export async function handleViewOnce(sock, chatId, senderJid, originalMsg) {
    const quoted = resolveQuotedMessage(originalMsg);

    if (!quoted) {
        await safeSendMessage(
            sock,
            chatId,
            {
                text:
                    '📸 *View Once Revealer* 🔓\n\n' +
                    '❌ Reply to a view-once photo/video/voice with `/vv`.\n' +
                    '_Works in groups and DMs (including chats with the bot number)._',
            },
            originalMsg
        );
        return;
    }

    let extracted = extractViewOnceMedia(quoted);
    if (!extracted.ok) {
        const text =
            extracted.reason === 'opened_or_missing'
                ? '❌ View-once media is gone (already opened or expired). Reply before opening it.'
                : extracted.reason === 'unsupported'
                  ? '❌ Unsupported view-once media type.'
                  : '❌ That is not a view-once message.\n_Reply to the view-once media itself (before opening it)._';
        await safeSendMessage(sock, chatId, { text }, originalMsg);
        return;
    }

    await safeSendMessage(sock, chatId, { text: '⏳ Processing view-once media…' }, originalMsg);

    try {
        extracted = await hydrateViewOnceMedia(sock, originalMsg, extracted);
        let mediaMsg;
        if (extracted.kind === 'image') {
            const buf = await downloadViewOnce(sock, originalMsg, extracted);
            mediaMsg = {
                image: buf,
                caption: extracted.caption || '📸 *View-once image revealed* 🔓',
            };
        } else if (extracted.kind === 'video') {
            const buf = await downloadViewOnce(sock, originalMsg, extracted);
            mediaMsg = {
                video: buf,
                caption: extracted.caption || '🎥 *View-once video revealed* 🔓',
            };
        } else {
            const buf = await downloadViewOnce(sock, originalMsg, extracted);
            mediaMsg = {
                audio: buf,
                ptt: extracted.media.ptt === true,
                mimetype: extracted.media.mimetype || 'audio/ogg; codecs=opus',
            };
        }

        await safeSendMessage(sock, chatId, mediaMsg, originalMsg);
    } catch (err) {
        logger.error(`ViewOnce download failed: ${err.message}`);
        await safeSendMessage(
            sock,
            chatId,
            { text: `❌ Failed to reveal view-once: ${err.message}\n_Reply to it before opening. Note: view-once you sent yourself may not sync to the bot (linked device) at all — it works on view-once sent by others._` },
            originalMsg
        );
    }
}
