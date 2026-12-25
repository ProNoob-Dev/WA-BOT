/**
 * Telegram movie search — WA-BOT talks to Telegram as the owner's user
 * account (gramJS / MTProto) so a WhatsApp `/tgmovie <name>` can search the
 * owner's movie channel, forward the matching files to @cinebox_node1_2gv6_bot,
 * and send the link bot's reply links back to WhatsApp.
 *
 * Why a user client, not a bot token: a Bot API bot cannot search a private
 * channel's history or read another bot's replies. The user session does both.
 *
 * One-time login (owner only, over WhatsApp): `/tglink` asks Telegram for a
 * code, the owner replies with the code, the session string is saved to the
 * Koyeb service env (TG_SESSION) so later restarts stay logged in.
 *
 * Dedup: the same file reposted in the channel forwards once (matched by
 * Telegram document id). Different qualities are different files, so all of
 * them are forwarded, but only the first link of each comes back — the
 * bot's extra links are mirrors, and the user wants just the download link.
 *
 * A second channel (TG_MOVIE_FALLBACK_CHANNEL) is searched only when the
 * main channel has no file of the wanted quality — or nothing at all. A
 * file that lives in both channels is forwarded once, matched by document
 * id, and each file is forwarded from the channel it came from.
 * Series episodes are separate files and each gets its own links.
 *
 * Link bots: the first bot answers most files, but it throttles (about 2
 * links a minute). When a bot answers with a limit message or stays silent,
 * the file is tried on the next bot in TG_LINK_BOTS instead. Results stream
 * out per file as they arrive — the caller is not kept waiting for the
 * slowest file.
 *
 * Flood-wait defence (25 Dec 2026: 7 files, 0 links — Telegram paused
 * forwarding on the account for 29 min): forwards are the scarce resource,
 * so spend as few as possible. A link once fetched is cached by document
 * id (Mongo `tg_movie_links`, 30 days) and repeat searches forward nothing
 * — cached links even answer during a flood pause. Uncached files go
 * through one global queue (concurrent searches cannot burst together)
 * with a minimum gap between every forward, bot fallbacks included.
 *
 * Link validity (25 Dec 2026: a cinebox gateway link 404'd "not in the
 * index", and its exp= was only ~24h out while the cache holds 30 days):
 * a link is HEAD-checked before it is cached/sent and again before a
 * cached copy is served (at most once per 15 min per file). A definite
 * 404/410 — or an exp= already past — evicts the cache entry and the
 * file falls through to the next link bot instead of sending a dead link.
 * Anything else (403, timeout, network error) keeps the link: many CDNs
 * refuse HEAD while the download itself works.
 */
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { Api } from 'telegram/tl/index.js';
import { computeCheck } from 'telegram/Password.js';
import { config } from '../config/config.js';
import { logger } from '../utils/logger.js';

const URL_RE = /https?:\/\/[^\s)>\]]+/g;
/** A bare Telegram profile link — t.me/<username> — is never a download link. */
const TG_PROFILE_RE = /^https?:\/\/(?:t\.me|telegram\.me)\/[A-Za-z0-9_]+\/?$/i;
const LINK_POLL_MS = 3_000;
const PER_BOT_WAIT_MS = 60_000;
const LIMIT_COOLDOWN_MS = 120_000;
/** How long a fetched link is reused before the file is forwarded again. */
const LINK_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LIMIT_RE = /limit|flood|too many|try again later|per minute|rate limit|slow down|only \d+ links?|links?\s*\/\s*min/i;
/** HEAD-check budget for one link; a slow host must not stall a search. */
const LINK_CHECK_TIMEOUT_MS = 5_000;
/** A cached link validated this recently is served without re-checking. */
const LINK_RECHECK_MS = 15 * 60_000;
/** A quality token — a search query must carry one, for movies and series alike. */
export const QUALITY_RE = /\b(2160p|1440p|1080p|720p|480p|360p|4k)\b/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reject if the promise does not settle in time — no Telegram call may hang a run forever. */
function withTimeout(promise, ms, label) {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

/** True when a bot reply says it is throttling (not a normal "please wait"). */
export function isLimitReply(text) {
    return LIMIT_RE.test(String(text || ''));
}

/**
 * Seconds left on a Telegram FLOOD_WAIT, or 0 when the error is not one.
 * This is an account-level pause on forwarding — every link bot will fail
 * the same way until it expires, so callers must stop, not try the next bot.
 */
export function floodWaitSeconds(err) {
    const secs = Number(err?.seconds);
    if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs);
    const m = String(err?.message || err || '').match(/wait of (\d+) seconds|FLOOD_WAIT_(\d+)/i);
    return m ? Number(m[1] || m[2]) : 0;
}

/**
 * True only when a link is definitely dead: its exp= (unix seconds, as
 * cinebox gateway links carry) is already past, or a HEAD request —
 * redirects followed, no body fetched — answers 404/410. Every other
 * outcome (200, 403, 405, timeout, network error) is "not proven dead"
 * and the link is kept.
 */
export async function isDeadLink(url, fetchImpl = globalThis.fetch) {
    try {
        const exp = Number(new URL(url).searchParams.get('exp'));
        if (Number.isFinite(exp) && exp > 0 && exp * 1000 <= Date.now()) return true;
    } catch {
        return false;
    }
    try {
        const res = await fetchImpl(url, {
            method: 'HEAD',
            redirect: 'follow',
            signal: AbortSignal.timeout(LINK_CHECK_TIMEOUT_MS),
        });
        return res?.status === 404 || res?.status === 410;
    } catch {
        return false;
    }
}

export function extractLinks(text) {
    const seen = new Set();
    const out = [];
    for (const m of String(text || '').matchAll(URL_RE)) {
        const url = m[0].replace(/[.,;]+$/, '');
        if (!seen.has(url)) {
            seen.add(url);
            out.push(url);
        }
    }
    return out;
}

/**
 * Links can live in the message text, in a TextUrl entity (the visible text
 * is just "Download"), or in an inline-keyboard button — FileToLink bots
 * commonly answer with a button and almost no text. Check all three.
 */
export function extractUrlsFromMessage(message) {
    const found = [...extractLinks(message?.message || '')];
    for (const entity of message?.entities || []) {
        if (entity?.className === 'MessageEntityTextUrl' && entity.url) {
            found.push(String(entity.url));
        }
    }
    // gramJS names it replyMarkup (camelCase) — reply_markup is always
    // undefined on real messages, so button-only replies (PublicDirect puts
    // its link only in Download/Watch buttons) used to yield no link at all.
    const rows = message?.replyMarkup?.rows || [];
    const buttons = [];
    for (const row of rows) {
        for (const button of row?.buttons || []) {
            if (button?.url) buttons.push(button);
        }
    }
    // "Download" first — it is the file link; "Watch" is streaming.
    const isDownload = (b) => /download/i.test(b.text || '');
    buttons.sort((a, b) => Number(isDownload(b)) - Number(isDownload(a)));
    for (const button of buttons) found.push(String(button.url));
    // A bot's own profile link (PublicDirect's reply leads with one) is never
    // a download link — drop it so the real link is the one taken.
    return [...new Set(found)].filter((u) => !TG_PROFILE_RE.test(u));
}

export function qualityOf(fileName) {
    const m = String(fileName || '').match(QUALITY_RE);
    return m ? m[1].toLowerCase().replace('4k', '2160p') : null;
}

/** A file's quality — its name first, its caption when the name has none. */
function fileQuality(file) {
    return qualityOf(file.fileName) || qualityOf(file.caption);
}

/**
 * Split a /tgmovie query into its wanted quality and title search terms.
 * The quality token (480p/720p/1080p/2160p/4K) is found ANYWHERE in the
 * query — it does not have to be the last word ("Eetha 2026 1080p 10Bit"
 * wants 1080p, title "Eetha 2026 10Bit"). Everything else stays in the
 * title. Returns { wanted, titleQuery }; wanted is null when the query
 * carries no quality token.
 */
export function parseMovieQuery(query) {
    const wanted = qualityOf(query);
    let titleQuery = wanted ? String(query).replace(QUALITY_RE, '').replace(/\s+/g, ' ').trim() : String(query);
    if (!titleQuery) titleQuery = String(query);
    return { wanted, titleQuery };
}

const AUDIO_LANGS = {
    hindi: 'Hindi', hin: 'Hindi',
    english: 'English', eng: 'English',
    tamil: 'Tamil', telugu: 'Telugu', malayalam: 'Malayalam', kannada: 'Kannada',
    punjabi: 'Punjabi', bengali: 'Bengali', marathi: 'Marathi', gujarati: 'Gujarati',
    urdu: 'Urdu', chinese: 'Chinese', korean: 'Korean', japanese: 'Japanese',
    spanish: 'Spanish', french: 'French', german: 'German', italian: 'Italian',
    portuguese: 'Portuguese', russian: 'Russian', russ: 'Russian', arabic: 'Arabic',
    thai: 'Thai', vietnamese: 'Vietnamese', indonesian: 'Indonesian',
    turkish: 'Turkish', polish: 'Polish', dutch: 'Dutch',
};

/** Audio details from a file name or caption — languages and codec, e.g. "Hindi + English • DDP 2.0". Null when nothing is there. */
export function audioOf(text) {
    const raw = String(text || '');
    const langs = [];
    for (const token of raw.split(/[^A-Za-z]+/)) {
        const lang = AUDIO_LANGS[token.toLowerCase()];
        if (lang && !langs.includes(lang)) langs.push(lang);
    }
    const codec = raw.match(/\b(DDP|DD|DTS-HD|DTS|TRUEHD|E-?AC3|AAC|AC3|ATMOS|FLAC|OPUS)\s*(\d+(?:\.\d+)?)?/i);
    const codecStr = codec ? `${codec[1].toUpperCase()}${codec[2] ? ` ${codec[2]}` : ''}` : '';
    const dual = /dual\s*audio/i.test(raw) ? 'Dual Audio' : /multi\s*audio/i.test(raw) ? 'Multi Audio' : '';
    if (!langs.length && !codecStr && !dual) return null;
    const parts = [];
    if (langs.length) parts.push(langs.join(' + '));
    else if (dual) parts.push(dual);
    if (codecStr) parts.push(codecStr);
    return parts.join(' • ');
}

/** Bytes to a readable size — "2.7 GB", "12.1 KB". Null when unknown. */
export function formatSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return null;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    const text = v >= 100 || i === 0 ? String(Math.round(v)) : v.toFixed(1);
    return `${text} ${units[i]}`;
}

function episodeOf(fileName) {
    const m = String(fileName || '').match(/\bS\d{1,2}E\d{1,2}\b|\bE\d{1,2}\b|\bEpisode\s*\d+\b|\bPart\s*\d+\b/i);
    return m ? m[0].toLowerCase() : '';
}

/**
 * One file per quality — the same movie posted as 720p HDR, 720p 10-bit and
 * 720p HEVC is the same thing to the user. Series episodes and movie parts
 * keep their own slot, and files with no resolution in the name pass through.
 */
export function pickOnePerQuality(files) {
    const seen = new Set();
    return files.filter((file) => {
        const quality = fileQuality(file);
        if (!quality) return true;
        const key = `${quality}|${episodeOf(file.fileName)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function documentIdOf(message) {
    const id = message?.media?.document?.id;
    return id === undefined || id === null ? null : String(id);
}

export function captionOf(message) {
    return String(message?.message || '').trim();
}

export function fileNameOf(message) {
    const attrs = message?.media?.document?.attributes || [];
    const nameAttr = attrs.find((a) => typeof a?.fileName === 'string' && a.fileName);
    if (nameAttr) return nameAttr.fileName;
    const caption = captionOf(message);
    return caption ? caption.split('\n')[0].slice(0, 80) : `file ${message?.id ?? ''}`;
}

/** Keep file messages (video/document) only, deduped by document id. */
export function mediaEntries(messages) {
    const seen = new Set();
    const out = [];
    for (const message of messages || []) {
        const media = message?.media;
        const isFile = media?.className === 'MessageMediaDocument'
            || media?.className === 'MessageMediaVideo';
        if (!isFile) continue;
        const documentId = documentIdOf(message);
        if (documentId && seen.has(documentId)) continue;
        if (documentId) seen.add(documentId);
        out.push({
            messageId: message.id,
            documentId,
            caption: captionOf(message),
            fileName: fileNameOf(message),
            size: message?.media?.document?.size ?? message?.media?.video?.size ?? null,
            date: message?.date ?? null,
        });
    }
    return out;
}

/** Merge two entry lists, keeping the first copy of a file that appears in both channels (same document id). */
export function mergeEntries(main, extra) {
    const seen = new Set((main || []).map((f) => f.documentId).filter(Boolean));
    return [...(main || []), ...(extra || []).filter((f) => !f.documentId || !seen.has(f.documentId))];
}

function createGramClient(session, apiId, apiHash) {
    return new TelegramClient(new StringSession(session || ''), apiId, apiHash, {
        connectionRetries: 5,
    });
}

export class TelegramMovieService {
    constructor({ createClient = createGramClient, forwardGapMs = null, linkCacheTtlMs = LINK_CACHE_TTL_MS } = {}) {
        this._createClient = createClient;
        this._client = null;
        this._me = null;
        this._login = null;
        this._limitedUntil = new Map();
        this._floodUntil = 0;
        this._forwardGapMs = forwardGapMs ?? config.TG_FORWARD_GAP_MS ?? 3000;
        this._linkCacheTtlMs = linkCacheTtlMs;
        this._linkCache = new Map(); // documentId -> { links, bot, at }
        this._linkCollection = null;
        this._queue = Promise.resolve(); // serialises link fetches account-wide
        this._lastForwardAt = 0;
    }

    /** Persistent link cache (optional — in-memory cache works without it). */
    async init(mongoDb) {
        if (!mongoDb) return;
        try {
            this._linkCollection = mongoDb.collection('tg_movie_links');
            await this._linkCollection.createIndex({ document_id: 1 }, { unique: true, name: 'tg_movie_links_doc' });
        } catch (err) {
            logger.warn(`tgmovie: link cache init failed, memory-only cache: ${err?.message || err}`);
            this._linkCollection = null;
        }
    }

    /** Drop a file's cached links everywhere (dead link found). */
    async _evictLinks(key) {
        this._linkCache.delete(key);
        if (!this._linkCollection) return;
        try {
            await this._linkCollection.deleteOne({ document_id: key });
        } catch (err) {
            logger.warn(`tgmovie: link cache evict failed: ${err?.message || err}`);
        }
    }

    /** Cached links for a file, or null. Keyed by document id — the same
     * file in either channel (or reposted) reuses its link. A cached link
     * is re-validated before serving (at most once per LINK_RECHECK_MS);
     * a dead one is evicted so the file is fetched fresh from a link bot. */
    async _cachedLinks(file) {
        const key = file?.documentId ? String(file.documentId) : null;
        if (!key) return null;
        const fresh = (at) => Date.now() - at < this._linkCacheTtlMs;
        let entry = this._linkCache.get(key);
        if (!(entry?.links?.length && fresh(entry.at))) {
            entry = null;
            if (this._linkCollection) {
                try {
                    const doc = await this._linkCollection.findOne({ document_id: key });
                    const at = doc?.updated_at ? new Date(doc.updated_at).getTime() : 0;
                    if (doc?.links?.length && fresh(at)) {
                        entry = { links: doc.links, bot: doc.bot || null, at, checkedAt: 0 };
                        this._linkCache.set(key, entry);
                    }
                } catch (err) {
                    logger.warn(`tgmovie: link cache read failed: ${err?.message || err}`);
                }
            }
        }
        if (!entry) return null;
        if (Date.now() - (entry.checkedAt || 0) >= LINK_RECHECK_MS
            && await isDeadLink(entry.links[0])) {
            logger.warn(`tgmovie: cached link for ${file.fileName || key} is dead — evicting, will refetch`);
            await this._evictLinks(key);
            return null;
        }
        entry.checkedAt = Date.now();
        return { links: entry.links, bot: entry.bot, cached: true };
    }

    async _storeLinks(file, links, bot) {
        const key = file?.documentId ? String(file.documentId) : null;
        if (!key || !links?.length) return;
        // Just validated by the caller — don't re-check it straight away.
        this._linkCache.set(key, { links, bot, at: Date.now(), checkedAt: Date.now() });
        if (!this._linkCollection) return;
        try {
            await this._linkCollection.updateOne(
                { document_id: key },
                { $set: { document_id: key, links, bot, file_name: file.fileName || '', updated_at: new Date() } },
                { upsert: true },
            );
        } catch (err) {
            logger.warn(`tgmovie: link cache write failed: ${err?.message || err}`);
        }
    }

    /** Wait out the minimum gap since the last forward, then stamp this one. */
    async _paceForward() {
        const wait = this._lastForwardAt + this._forwardGapMs - Date.now();
        if (wait > 0) await sleep(wait);
        this._lastForwardAt = Date.now();
    }

    get channelId() {
        return String(config.TG_MOVIE_CHANNEL || '-1001707605233').trim();
    }

    /** Second channel, searched only when the main channel comes up empty. */
    get fallbackChannelId() {
        return String(config.TG_MOVIE_FALLBACK_CHANNEL || '-1004405519833').trim();
    }

    get linkBot() {
        return this.linkBots[0];
    }

    get linkBots() {
        const list = String(config.TG_LINK_BOTS || config.TG_LINK_BOT || 'cinebox_node1_2gv6_bot')
            .split(',')
            .map((b) => b.trim())
            .filter(Boolean);
        return list.length ? list : ['cinebox_node1_2gv6_bot'];
    }

    isLoggedIn() {
        return Boolean(this._client && this._me);
    }

    _isLimited(botName) {
        return (this._limitedUntil.get(botName) || 0) > Date.now();
    }

    _markLimited(botName) {
        this._limitedUntil.set(botName, Date.now() + LIMIT_COOLDOWN_MS);
        logger.warn(`tgmovie: @${botName} is throttling — skipping it for ${LIMIT_COOLDOWN_MS / 1000}s`);
    }

    /** Connect with the saved session (if any). Returns true when authorised. */
    async ensureClient() {
        if (this._client && this._me) return this._client;
        const apiId = Number(config.TG_API_ID || 0);
        const apiHash = String(config.TG_API_HASH || '').trim();
        if (!apiId || !apiHash) {
            throw new Error('Telegram API credentials are not set on the service (TG_API_ID / TG_API_HASH).');
        }
        const client = this._createClient(String(config.TG_SESSION || '').trim(), apiId, apiHash);
        await withTimeout(client.connect(), 20_000, 'Telegram connect');
        let me = null;
        try {
            me = await client.getMe();
        } catch {
            me = null;
        }
        if (!me) {
            try { await client.disconnect(); } catch {}
            throw new Error('Telegram session is not logged in — run /tglink first.');
        }
        this._client = client;
        this._me = me;
        return client;
    }

    /** Step 1 of login: ask Telegram for a code. The owner replies with it. */
    async beginLogin(phone, chatId, senderJid) {
        const apiId = Number(config.TG_API_ID || 0);
        const apiHash = String(config.TG_API_HASH || '').trim();
        if (!apiId || !apiHash) {
            throw new Error('Telegram API credentials are not set on the service (TG_API_ID / TG_API_HASH).');
        }
        const client = this._createClient('', apiId, apiHash);
        await withTimeout(client.connect(), 20_000, 'Telegram connect');
        const sent = await withTimeout(client.invoke(new Api.auth.SendCode({
            phoneNumber: phone,
            apiId,
            apiHash,
            settings: new Api.CodeSettings({}),
        })), 20_000, 'Telegram login code');
        this._login = {
            client, phone, phoneCodeHash: sent.phoneCodeHash,
            chatId, senderJid, requestedAt: Date.now(),
        };
        return true;
    }

    hasPendingLogin(chatId, senderJid) {
        return Boolean(this._login
            && this._login.chatId === chatId
            && this._login.senderJid === senderJid
            && Date.now() - this._login.requestedAt < 10 * 60_000);
    }

    /** Step 2 of login: finish with the code Telegram sent. */
    async completeLogin(code) {
        const pending = this._login;
        if (!pending) throw new Error('No login is waiting for a code — run /tglink first.');
        const { client, phone, phoneCodeHash } = pending;
        try {
            await client.invoke(new Api.auth.SignIn({
                phoneNumber: phone,
                phoneCodeHash,
                phoneCode: String(code).trim(),
            }));
        } catch (err) {
            if (/SESSION_PASSWORD_NEEDED/.test(String(err?.message || err))) {
                const error = new Error('Two-step verification is on — reply with your Telegram password.');
                error.needsPassword = true;
                throw error;
            }
            throw err;
        }
        return this._finishLogin(client);
    }

    /** Step 3 (only when 2FA is on): finish with the account password. */
    async completePassword(password) {
        const pending = this._login;
        if (!pending) throw new Error('No login is waiting for a password — run /tglink first.');
        const { client } = pending;
        const srp = await client.invoke(new Api.account.GetPassword());
        const check = await computeCheck(srp, String(password));
        await client.invoke(new Api.auth.CheckPassword({ password: check }));
        return this._finishLogin(client);
    }

    async _finishLogin(client) {
        const me = await client.getMe();
        const session = client.session.save();
        this._client = client;
        this._me = me;
        this._login = null;
        const persisted = await this._saveSessionToKoyeb(session);
        return { username: me.username || me.firstName || String(me.id), persisted };
    }

    /** Store the session in the Koyeb service env so restarts stay logged in. */
    async _saveSessionToKoyeb(session) {
        const key = String(config.KOYEB_API_KEY || '').trim();
        const serviceId = String(config.KOYEB_SERVICE_ID || '').trim();
        if (!key || !serviceId) return false;
        try {
            const base = 'https://app.koyeb.com/v1';
            const headers = {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
            };
            const deps = await (await fetch(`${base}/deployments?service_id=${serviceId}&limit=1`, { headers })).json();
            const definition = (deps.deployments || [])[0]?.definition;
            if (!definition) return false;
            const env = (definition.env ||= []);
            const entry = env.find((e) => e.key === 'TG_SESSION');
            if (entry) entry.value = session;
            else env.push({ key: 'TG_SESSION', value: session });
            const res = await fetch(`${base}/services/${serviceId}`, {
                method: 'PUT', headers, body: JSON.stringify({ definition }),
            });
            return res.ok;
        } catch (err) {
            logger.warn(`Saving Telegram session to Koyeb failed: ${err?.message || err}`);
            return false;
        }
    }

    async _resolveChannel(client, channelId = this.channelId) {
        const id = String(channelId);
        try {
            return await client.getEntity(id);
        } catch {
            // Raw ids are not always resolvable — fall back to the dialog list.
            const dialogs = await client.getDialogs({});
            const target = BigInt(id.replace(/^-100/, ''));
            const found = dialogs.find((d) => {
                const entityId = d?.entity?.id;
                return entityId !== undefined && BigInt(entityId).toString() === target.toString();
            });
            if (!found) throw new Error(`Cannot open Telegram channel ${id} — is the account a member?`);
            return found.entity;
        }
    }

    /** Search one channel; entries carry the channel so each file is forwarded from where it lives. */
    async _channelEntries(client, channelEntity, titleQuery, label = 'main') {
        const found = await client.getMessages(channelEntity, { search: titleQuery, limit: 20 });
        const entries = mediaEntries(found);
        for (const entry of entries) entry.channelEntity = channelEntity;
        logger.info(`tgmovie: search "${titleQuery}" in the ${label} channel returned ${found.length} message(s), ${entries.length} file(s)`);
        return entries;
    }

    /**
     * Search the fallback channel. [] when it is unset, the same as the
     * main channel, or unreachable — the main channel's results still stand.
     */
    async _fallbackEntries(client, titleQuery) {
        const fallbackId = this.fallbackChannelId;
        if (!fallbackId || fallbackId === this.channelId) return [];
        let channel;
        try {
            channel = await this._resolveChannel(client, fallbackId);
        } catch (err) {
            logger.warn(`tgmovie: fallback channel ${fallbackId} unreachable (${err?.message || err}) — main channel only`);
            return [];
        }
        try {
            return await this._channelEntries(client, channel, titleQuery, 'fallback');
        } catch (err) {
            logger.warn(`tgmovie: fallback channel search failed (${err?.message || err}) — main channel only`);
            return [];
        }
    }

    /** Search the movie channel; returns deduped file entries, newest first. */
    async searchChannel(query, limit = 20) {
        const client = await this.ensureClient();
        const channel = await this._resolveChannel(client);
        const found = await client.getMessages(channel, { search: String(query), limit });
        return mediaEntries(found);
    }

    /** Wait for one bot's reply links after a forward. */
    async _waitForLinks(bot, botName, before, afterId = 0) {
        const deadline = Date.now() + PER_BOT_WAIT_MS;
        let newest = null;
        while (Date.now() < deadline) {
            await sleep(LINK_POLL_MS);
            let recent = [];
            try {
                recent = await withTimeout(
                    this._client.getMessages(bot, { limit: 10 }),
                    10_000,
                    'link bot reply read',
                );
            } catch {
                recent = [];
            }
            for (const message of recent) {
                if (!newest || (message?.id || 0) > (newest?.id || 0)) newest = message;
                // A reply to this forward is newer than the newest message
                // already in the chat. Ids are clock-free, so a reply that
                // lands in the same second as the forward can't be missed
                // the way the reply date can. Fall back to the date when
                // the baseline read gave no id.
                const isNew = afterId ? (message?.id || 0) > afterId : (message?.date || 0) > before;
                if (!isNew) continue;
                const text = String(message?.message || '');
                if (isLimitReply(text)) {
                    logger.info(`tgmovie: @${botName} answered with a limit message`);
                    return { links: [], limited: true };
                }
                // Only the first link per file — the bot's extra links are
                // mirrors/watch links, and the user wants just the download link.
                const links = extractUrlsFromMessage(message).slice(0, 1);
                if (links.length) {
                    logger.info(`tgmovie: @${botName} replied (${message?.id}): ${links.length} link(s)`);
                    return { links, limited: false };
                }
                logger.info(`tgmovie: @${botName} replied (${message?.id}) with no links yet — ${text.slice(0, 120)}`);
            }
        }
        logger.warn(`tgmovie: no links from @${botName} after ${PER_BOT_WAIT_MS / 1000}s — newest in chat id=${newest?.id} date=${newest?.date}, after id=${afterId}`);
        return { links: [], limited: false };
    }

    /**
     * Links for one file: cache first (answers even during a flood pause),
     * otherwise queue behind any other search's fetch so forwards from
     * concurrent searches never burst together.
     */
    async linksForFile(file, channelEntity = null) {
        const cached = await this._cachedLinks(file);
        if (cached) return cached;
        const run = this._queue.then(() => this._fetchLinks(file, channelEntity));
        // Keep the chain alive whatever this fetch does.
        this._queue = run.catch(() => {});
        return run;
    }

    /**
     * Forward one channel file to a link bot and wait for its reply links.
     * Tries each configured bot in order until one answers; a bot that says
     * it is throttling is skipped for a minute. Returns { links, bot }.
     */
    async _fetchLinks(file, channelEntity = null) {
        // Another queued search may have fetched this file while we waited.
        const cached = await this._cachedLinks(file);
        if (cached) return cached;
        const floodLeft = Math.ceil((this._floodUntil - Date.now()) / 1000);
        if (floodLeft > 0) return { links: [], bot: null, floodWaitSeconds: floodLeft };
        const client = await this.ensureClient();
        const channel = channelEntity || await this._resolveChannel(client);
        for (const botName of this.linkBots) {
            if (this._isLimited(botName)) continue;
            try {
                const bot = await withTimeout(client.getEntity(botName), 15_000, `resolve @${botName}`);
                const before = Math.floor(Date.now() / 1000);
                // The newest message already in the bot chat. A reply to
                // this forward has a higher id. (forwardMessages gives no
                // usable id back, so read the baseline first instead.)
                let lastId = 0;
                try {
                    const latest = await withTimeout(client.getMessages(bot, { limit: 1 }), 10_000, 'link bot last message read');
                    lastId = Math.max(0, ...(latest || []).map((m) => m?.id || 0));
                } catch {
                    lastId = 0;
                }
                await this._paceForward();
                await withTimeout(
                    client.forwardMessages(bot, { messages: [file.messageId], fromPeer: channel }),
                    15_000,
                    `forward to @${botName}`,
                );
                logger.info(`tgmovie: forwarded ${file.fileName} to @${botName} (after ${lastId}), waiting for links`);
                const { links, limited } = await this._waitForLinks(bot, botName, before, lastId);
                if (links.length) {
                    // Never cache or send a link that is already dead
                    // (cinebox 404 "not in the index") — next bot instead.
                    if (await isDeadLink(links[0])) {
                        logger.warn(`tgmovie: @${botName} gave a dead link for ${file.fileName} — trying the next bot`);
                        continue;
                    }
                    await this._storeLinks(file, links, botName);
                    return { links, bot: botName };
                }
                if (limited) {
                    this._markLimited(botName);
                    continue;
                }
                logger.warn(`tgmovie: no links back from @${botName} for ${file.fileName} after ${PER_BOT_WAIT_MS / 1000}s — trying the next bot`);
            } catch (err) {
                const flood = floodWaitSeconds(err);
                if (flood) {
                    // Account-level pause: the other bots and files would
                    // fail identically. Stop now and remember until when.
                    this._floodUntil = Date.now() + flood * 1000;
                    logger.warn(`tgmovie: Telegram flood wait ${flood}s on forwarding — pausing link fetches, not trying other bots/files`);
                    return { links: [], bot: null, floodWaitSeconds: flood };
                }
                logger.warn(`tgmovie: @${botName} failed for ${file.fileName}: ${err?.message || err}`);
            }
        }
        return { links: [], bot: null };
    }

    /**
     * Full flow: search, dedupe, keep one file per quality, forward each
     * file, collect its links. Calls onFile(entry, index, total) as each
     * file finishes and onFound(total) right after the search, so results
     * stream out instead of waiting for the slowest file.
     */
    async searchWithLinks(query, onFile = null, onFound = null) {
        const client = await this.ensureClient();
        const channel = await this._resolveChannel(client);
        // Search by title only and match the quality in memory: when the
        // wanted quality is not in the channel, the available ones come
        // back instead of nothing.
        const { wanted, titleQuery } = parseMovieQuery(query);
        const entries = await this._channelEntries(client, channel, titleQuery, 'main');
        let files = entries;
        let fellBack = false;
        if (wanted) {
            const matching = files.filter((f) => fileQuality(f) === wanted);
            if (matching.length) files = matching;
            else {
                // No file of the wanted quality in the main channel — try the
                // fallback channel before showing what's available.
                const fallback = await this._fallbackEntries(client, titleQuery);
                const fallbackMatching = fallback.filter((f) => fileQuality(f) === wanted);
                if (fallbackMatching.length) files = fallbackMatching;
                else if (fallback.length || entries.length) {
                    files = mergeEntries(entries, fallback);
                    fellBack = files.length > 0;
                }
            }
        } else if (!entries.length) {
            // No quality was asked for and the main channel has nothing — try the fallback channel.
            files = await this._fallbackEntries(client, titleQuery);
        }
        // One file per quality only when no quality was asked for, or when
        // falling back to what's available — a quality that was asked for
        // returns every file of that quality.
        if (!wanted || fellBack) files = pickOnePerQuality(files);
        logger.info(`tgmovie: search "${query}" found ${files.length} file(s) in the channel${fellBack ? ` (no ${wanted} — showing available)` : ''}`);
        if (files.length && onFound) await onFound(files.length, { fellBack, wantedQuality: wanted });
        const results = [];
        for (const [index, file] of files.entries()) {
            logger.info(`tgmovie: fetching links for file ${index + 1}/${files.length}: ${file.fileName}`);
            let entry = { file, links: [], bot: null, floodWaitSeconds: 0 };
            try {
                const { links, bot, floodWaitSeconds: flood } = await this.linksForFile(file, file.channelEntity || channel);
                entry = { file, links, bot, floodWaitSeconds: flood || 0 };
            } catch (err) {
                logger.warn(`Link bot forward failed for ${file.fileName}: ${err?.message || err}`);
            }
            results.push(entry);
            if (onFile) await onFile(entry, index, files.length);
            logger.info(`tgmovie: file ${index + 1}/${files.length} done (${entry.links.length} link(s))`);
            // No fixed sleep here — _paceForward spaces the actual forwards,
            // and cached files should stream back instantly.
        }
        return { files: results, totalFound: files.length, fellBack, wantedQuality: wanted };
    }
}

export default TelegramMovieService;
