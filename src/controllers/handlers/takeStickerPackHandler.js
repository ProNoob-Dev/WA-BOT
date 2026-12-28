import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { downloadMediaMessage, normalizeMessageContent } from 'baileys';
import { logger } from '../../utils/logger.js';
import { buildQuotedTargetMessage, getContextInfo, safeSendMessage } from '../../utils/waMessage.js';
import { stickerPackAuthor, stickerPackPublisher } from '../../config/config.js';

const MAX_PACK_STICKERS = 60;
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export function parseTakePackName(args) {
    const name = (Array.isArray(args) ? args.join(' ') : String(args || ''))
        .replace(/\s+/g, ' ')
        .trim();
    if (!name || name.length > 64) return null;
    return name;
}

/**
 * Read the entries of a sticker-pack ZIP. WhatsApp packs are plain ZIPs
 * (stored or deflated entries); bounds keep a hostile/corrupt pack from
 * expanding without limit in memory.
 * @returns {Map<string, Buffer>}
 */
export function unzipStickerPack(zip) {
    if (!Buffer.isBuffer(zip) || zip.length < 22 || zip.length > MAX_ZIP_BYTES) {
        throw new Error('sticker pack download is empty or too large');
    }
    // End-of-central-directory record sits in the last 64KiB (+ comment).
    let eocd = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
        if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('sticker pack is not a ZIP');
    const count = zip.readUInt16LE(eocd + 10);
    if (!count || count > MAX_PACK_STICKERS + 1) throw new Error('sticker pack has too many files');
    let offset = zip.readUInt32LE(eocd + 16);
    const entries = new Map();
    let total = 0;
    for (let n = 0; n < count; n++) {
        if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) {
            throw new Error('sticker pack ZIP is corrupt');
        }
        const method = zip.readUInt16LE(offset + 10);
        const compressedSize = zip.readUInt32LE(offset + 20);
        const size = zip.readUInt32LE(offset + 24);
        const nameLen = zip.readUInt16LE(offset + 28);
        const extraLen = zip.readUInt16LE(offset + 30);
        const commentLen = zip.readUInt16LE(offset + 32);
        const localOffset = zip.readUInt32LE(offset + 42);
        const name = zip.toString('utf8', offset + 46, offset + 46 + nameLen);
        if (!name || name.includes('..') || entries.has(name)) throw new Error('sticker pack ZIP is corrupt');
        if (size > MAX_ENTRY_BYTES || compressedSize > MAX_ENTRY_BYTES) {
            throw new Error('a sticker in the pack is over 1 MB');
        }
        total += size;
        if (total > MAX_ZIP_BYTES) throw new Error('sticker pack is too large');
        if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) {
            throw new Error('sticker pack ZIP is corrupt');
        }
        const dataStart = localOffset + 30
            + zip.readUInt16LE(localOffset + 26)
            + zip.readUInt16LE(localOffset + 28);
        const compressed = zip.subarray(dataStart, dataStart + compressedSize);
        if (compressed.length !== compressedSize) throw new Error('sticker pack ZIP is corrupt');
        let data;
        if (method === 0) data = Buffer.from(compressed);
        else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
        else throw new Error('sticker pack ZIP uses an unsupported compression');
        if (data.length !== size) throw new Error('sticker pack ZIP is corrupt');
        entries.set(name, data);
        offset += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

const isWebp = (buf) => buf?.length >= 12
    && buf.toString('latin1', 0, 4) === 'RIFF'
    && buf.toString('latin1', 8, 12) === 'WEBP';

/**
 * Build the sendable pack: same stickers/cover/emojis, the user's name,
 * and the bot as publisher (not the original pack's author).
 */
export function buildRenamedStickerPack(packMessage, zip, name, publisher) {
    const entries = unzipStickerPack(zip);
    const meta = Array.isArray(packMessage?.stickers) ? packMessage.stickers : [];
    const ordered = meta.length
        ? meta.map((st) => ({ ...st, data: entries.get(st.fileName) })).filter((st) => isWebp(st.data))
        : [...entries.entries()]
            .filter(([fileName, data]) => fileName.toLowerCase().endsWith('.webp') && isWebp(data))
            .map(([, data]) => ({ data, emojis: [] }));
    // Baileys rejects duplicate sticker images in one pack.
    const seen = new Set();
    const stickers = ordered.filter((st) => {
        const hash = createHash('sha256').update(st.data).digest('hex');
        if (seen.has(hash)) return false;
        seen.add(hash);
        return true;
    }).slice(0, MAX_PACK_STICKERS);
    if (!stickers.length) throw new Error('no stickers found inside that pack');
    const tray = packMessage?.trayIconFileName ? entries.get(packMessage.trayIconFileName) : null;
    return {
        name,
        publisher: stickerPackPublisher(publisher),
        // Credit in description, so it shows on the pack card.
        description: publisher,
        cover: tray?.length ? tray : stickers[0].data,
        stickers: stickers.map((st) => ({
            data: st.data,
            emojis: Array.isArray(st.emojis) ? st.emojis.slice(0, 3) : [],
            ...(st.accessibilityLabel ? { accessibilityLabel: st.accessibilityLabel } : {}),
        })),
    };
}

function packFromMessage(message) {
    return normalizeMessageContent(message)?.stickerPackMessage || null;
}

/**
 * `.take <name>` / `/take <name>` replying to a sticker pack: resend the
 * same pack under the name the user chose.
 */
export async function handleTakeStickerPack(sock, chatId, args, originalMsg, deps = {}) {
    const name = parseTakePackName(args);
    if (!name) {
        await safeSendMessage(sock, chatId, {
            text: '📦 Reply to a sticker pack with `.take <name>`\nExample: `.take dashuDADDY`',
        }, originalMsg);
        return;
    }
    const quoted = buildQuotedTargetMessage(originalMsg);
    const quotedPack = quoted ? packFromMessage(quoted.message) : null;
    if (!quotedPack) {
        await safeSendMessage(sock, chatId, {
            text: '📦 Reply to a *sticker pack* (View sticker pack wala), phir `.take <name>` bhejo.',
        }, originalMsg);
        return;
    }

    // Quoted stubs can strip mediaKey/directPath; the cached original
    // message (seen when the pack arrived / was sent) still has them.
    const ctx = getContextInfo(originalMsg?.message);
    const cached = ctx?.stanzaId
        ? (sock?.__getCachedMessage?.({ remoteJid: ctx.remoteJid || chatId, id: ctx.stanzaId })
            || sock?.__findCachedMessageById?.(ctx.stanzaId))
        : null;
    const cachedPack = cached ? packFromMessage(cached) : null;
    const packMessage = cachedPack?.directPath && cachedPack?.mediaKey ? cachedPack : quotedPack;
    const target = {
        ...quoted,
        message: cachedPack && packMessage === cachedPack ? cached : quoted.message,
    };

    try {
        const download = deps.downloadMediaMessage || downloadMediaMessage;
        const zip = await Promise.race([
            download(target, 'buffer', {}, {
                reuploadRequest: sock?.updateMediaMessage?.bind(sock),
                getMessage: async (key) => sock?.__getCachedMessage?.(key),
            }),
            new Promise((_, reject) => setTimeout(
                () => reject(new Error('sticker pack download timed out')), DOWNLOAD_TIMEOUT_MS
            )),
        ]);
        const publisher = stickerPackAuthor();
        const stickerPack = buildRenamedStickerPack(packMessage, zip, name, publisher);
        await sock.sendMessage(
            chatId,
            { stickerPack },
            originalMsg ? { quoted: originalMsg } : {}
        );
        logger.info(`Sticker pack taken as "${name}" (${stickerPack.stickers.length} stickers) in ${chatId}`);
    } catch (err) {
        logger.warn(`Take sticker pack failed in ${chatId}: ${err?.message || err}`);
        await safeSendMessage(sock, chatId, {
            text: '❌ Pack nahi mil paya. Pack dobara bhej kar usi par `.take <name>` reply karo.',
        }, originalMsg);
    }
}
