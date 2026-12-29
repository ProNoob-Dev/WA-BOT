/**
 * Telegram Sticker Service
 * Fetches sticker packs from Telegram via Bot API and converts to WhatsApp format.
 *
 * Every sticker type ends up as a single output format — a WhatsApp sticker
 * (`{ sticker: buffer }`), because that is the only thing WhatsApp renders as
 * a sticker:
 *
 * - Static WebP → resize + compress → static WebP sticker
 * - Animated TGS (gzipped Lottie JSON) → real Lottie frames via
 *   @lottiefiles/dotlottie-web (ThorVG WASM) on @napi-rs/canvas →
 *   animated WebP (VP8X/ANIM/ANMF, alpha preserved)
 * - Video stickers (WEBM/VP9, MP4) → animated WebP
 *
 * Animated output goes through ffmpeg's `libwebp_anim` encoder with
 * `yuva420p`, which keeps the alpha channel. Encoding to MP4/`yuv420p`
 * flattens alpha onto black and WhatsApp shows it as a video attachment
 * rather than a sticker, so that path is deliberately not used.
 *
 * Supports abort via AbortController (user sends /tgstop).
 *
 * Requires TELEGRAM_BOT_TOKEN env var.
 */

import { logger } from '../utils/logger.js';
import { config, stickerExifMetadata } from '../config/config.js';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import zlib from 'zlib';
import { execFile, spawn } from 'child_process';
import http from 'http';
import https from 'https';
import { promisify } from 'util';
import { createRequire } from 'module';
import { createCanvas } from '@napi-rs/canvas';
import { DotLottie } from '@lottiefiles/dotlottie-web';

const execFileAsync = promisify(execFile);

const TG_API = 'https://api.telegram.org';
const STICKER_WEBP_MAX = 100 * 1024; // 100 KB — WhatsApp static sticker limit
const ANIM_WEBP_MAX = 500 * 1024;    // 500 KB — WhatsApp animated sticker limit
// The pack/author EXIF chunk is appended after encoding (~210 bytes in
// practice). Reserve headroom so injecting it can't push a sticker that just
// squeaked under the limit back over it.
const EXIF_OVERHEAD = 1024;
const ANIM_BUDGET = ANIM_WEBP_MAX - EXIF_OVERHEAD;
const STATIC_BUDGET = STICKER_WEBP_MAX - EXIF_OVERHEAD;
const DOWNLOAD_CONCURRENCY = 12;
// Conversion is CPU-bound (Lottie raster + ffmpeg). Leave a core for the rest
// of the bot, and stay serial on single/dual-core hosts like small PaaS dynos.
// Override with STICKER_CONVERT_CONCURRENCY when the host has cores to spare.
const CONVERT_CONCURRENCY = (() => {
    const override = Number.parseInt(process.env.STICKER_CONVERT_CONCURRENCY || '', 10);
    if (Number.isFinite(override) && override > 0) return Math.min(16, override);
    return Math.max(1, Math.min(3, (os.availableParallelism?.() || os.cpus()?.length || 1) - 1));
})();
const STICKER_SIZE = 512;            // WhatsApp stickers are 512×512
const MAX_ANIM_SECONDS = 6;          // Cap animation length

/* ─── Caches ───
 * A repeat import of the same pack used to redo every step per sticker:
 * getFile API call + download + Lottie raster + ffmpeg encode (~1.4s for a
 * typical animated sticker). The converted result is deterministic for a
 * given Telegram file + EXIF pack/author, so cache the final stamped buffer
 * keyed by file_unique_id (stable across bots; file_id fallback) and skip
 * straight to sending. In-memory only: a restart clears it, which also means
 * encoder/ladder changes can never serve stale output. Set
 * STICKER_CACHE_MB=0 to disable, or lower it on a memory-tight host.
 */
const CONVERTED_CACHE_MAX_BYTES = (() => {
    const raw = (process.env.STICKER_CACHE_MB || '').trim();
    const mb = raw ? Number(raw) : NaN;
    return Number.isFinite(mb) && mb >= 0
        ? Math.min(512, mb) * 1024 * 1024
        : 64 * 1024 * 1024;
})();
// Telegram file links stay valid for at least an hour; 30 min keeps a wide
// safety margin, and a 404 on download evicts + re-resolves once anyway.
const FILE_PATH_CACHE_TTL_MS = 30 * 60 * 1000;
const FILE_PATH_CACHE_MAX = 1024;
// The controller fetches the pack (for counts/progress) and then
// fetchAndConvertPack fetched it again seconds later. 30s covers that gap
// and back-to-back re-imports without serving a stale pack for long.
const STICKER_SET_CACHE_TTL_MS = 30 * 1000;
const STICKER_SET_CACHE_MAX = 64;

// Two Telegram requests per sticker (getFile + download); without keep-alive
// each pays a fresh TLS handshake to api.telegram.org.
const TG_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 32 });
const TG_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 32 });
const TG_AXIOS_OPTS = { httpAgent: TG_HTTP_AGENT, httpsAgent: TG_HTTPS_AGENT };

/** Byte-capped LRU for converted sticker buffers (entry = { buffer, ... }). */
export class ByteLruCache {
    constructor(maxBytes) {
        this.maxBytes = Math.max(0, maxBytes);
        this.map = new Map();   // insertion order = least-recently-used first
        this.bytes = 0;
    }

    get(key) {
        const entry = this.map.get(key);
        if (!entry) return undefined;
        this.map.delete(key);   // touch: now most-recently-used
        this.map.set(key, entry);
        return entry;
    }

    set(key, entry) {
        const size = entry?.buffer?.length || 0;
        if (!this.maxBytes || !size || size > this.maxBytes) return false;
        const old = this.map.get(key);
        if (old) {
            this.bytes -= old.buffer.length;
            this.map.delete(key);
        }
        while (this.bytes + size > this.maxBytes) {
            const [lruKey, lruEntry] = this.map.entries().next().value;
            this.map.delete(lruKey);
            this.bytes -= lruEntry.buffer.length;
        }
        this.map.set(key, entry);
        this.bytes += size;
        return true;
    }

    delete(key) {
        const old = this.map.get(key);
        if (!old) return false;
        this.bytes -= old.buffer.length;
        return this.map.delete(key);
    }

    clear() {
        this.map.clear();
        this.bytes = 0;
    }

    get size() { return this.map.size; }
}

// Module-level like conversionGate: the cache must be shared across chats /
// concurrent imports, not per-import.
const convertedCache = new ByteLruCache(CONVERTED_CACHE_MAX_BYTES);
// key → Promise<entry> for conversions already running, so the same sticker
// requested twice at once (duplicate in a pack, two chats importing the same
// pack) is downloaded + encoded once, not once per requester.
const convertedInflight = new Map();
const filePathCache = new Map();    // file_id → { filePath, url, expiresAt }
const filePathInflight = new Map(); // file_id → Promise, dedupes getFile (prefetch + download)
const stickerSetCache = new Map();  // packName → { pack, expiresAt }
const stickerSetInflight = new Map();

// sharp / wa-sticker-formatter were dynamically imported per sticker —
// including on the TGS hot path, where sharp is only needed if encoding
// fails. Load each once, lazily, and only where actually used.
let sharpPromise = null;
function loadSharp() {
    if (!sharpPromise) {
        sharpPromise = import('sharp').then((m) => { try { m.default.concurrency(1); } catch {} return m.default; });
        sharpPromise.catch(() => { sharpPromise = null; });
    }
    return sharpPromise;
}
let stickerFormatterPromise = null;
function loadStickerFormatter() {
    if (!stickerFormatterPromise) {
        stickerFormatterPromise = import('wa-sticker-formatter').then((m) => m.default);
        stickerFormatterPromise.catch(() => { stickerFormatterPromise = null; });
    }
    return stickerFormatterPromise;
}

/**
 * Encoder ladder for animated WebP, tried in order until the output fits
 * ANIM_BUDGET. Real TGS packs vary wildly in complexity, so a fixed quality
 * either blows the size limit or wastes it.
 *
 * The first rung is deliberately modest. Measured over a spread of real packs,
 * starting at 24fps/q75 fit only 4/7 stickers in a single encode and cost
 * ~2.3s; 15fps/q65 fits 5/7 at ~1.4s — and 15fps is what the bot's own
 * stickers already use (see StickerController). Starting high just bought a
 * second encode for most stickers.
 */
// compression_level 2 (below) encodes ~30-45% faster than 3 for ~+4% size
// at equal quality (measured synthetic + agent bench); q60 on rung 1 buys
// the size back (+~1-2% vs old 15/q65/cl3) at an invisible ~0.2dB cost, so
// borderline stickers don't tip over budget and pay a second encode.
const ANIM_LADDER = [
    { fps: 15, quality: 60, size: 512 },
    { fps: 12, quality: 55, size: 512 },
    { fps: 12, quality: 50, size: 448 },
    { fps: 10, quality: 45, size: 384 },
    { fps: 8, quality: 40, size: 320 },
];

/** Most packs that may be importing at once, across all chats. */
export const MAX_CONCURRENT_IMPORTS = 4;

/**
 * Counting semaphore gating sticker conversion.
 *
 * This is module-level on purpose: CONVERT_CONCURRENCY has to be a *global*
 * ceiling, not a per-import one. Otherwise four simultaneous pack imports
 * would run 4 × CONVERT_CONCURRENCY encoders at once and thrash a small host
 * into ffmpeg timeouts — exactly the "fails when running several packs" case.
 */
export class Semaphore {
    constructor(max) {
        this.max = Math.max(1, max);
        this.active = 0;
        this.waiters = [];
    }

    async run(fn) {
        if (this.active >= this.max) {
            await new Promise((resolve) => this.waiters.push(resolve));
        } else {
            this.active++;
        }
        try {
            return await fn();
        } finally {
            const next = this.waiters.shift();
            if (next) next();      // hand the slot straight to the next waiter
            else this.active--;
        }
    }
}

const conversionGate = new Semaphore(CONVERT_CONCURRENCY);
// Global (not per-import): 4 imports used to burst 32 Telegram requests.
const downloadGate = new Semaphore(DOWNLOAD_CONCURRENCY);
const prefetchGate = new Semaphore(8);

/* ─── Active imports (for /tgstop) ─── */
export const activeImports = new Map(); // chatId → AbortController

export function abortImport(chatId) {
    const ctrl = activeImports.get(chatId);
    if (ctrl) {
        ctrl.abort();
        activeImports.delete(chatId);
        return true;
    }
    return false;
}

export function isImportActive(chatId) {
    return activeImports.has(chatId);
}

class TelegramStickerService {
    constructor() {
        this.tempDir = path.join(os.tmpdir(), 'whatsapp-bot-tg-stickers');
        if (!fs.existsSync(this.tempDir)) {
            fs.mkdirSync(this.tempDir, { recursive: true });
        }
    }

    get token() {
        return config.TELEGRAM_BOT_TOKEN;
    }

    get isConfigured() {
        return Boolean(this.token);
    }

    /** Parse pack name from URL or raw input. */
    parsePackInput(input) {
        if (!input || typeof input !== 'string') return null;
        const trimmed = input.trim();

        let m = trimmed.match(/t\.me\/addstickers\/([A-Za-z0-9_-]+)$/i);
        if (m) return m[1];

        m = trimmed.match(/tg:\/\/addstickers\?set=([A-Za-z0-9_-]+)/i);
        if (m) return m[1];

        if (/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return trimmed;
        return null;
    }

    /** Fetch sticker set metadata from Telegram Bot API (30s TTL cache). */
    async getStickerSet(packName) {
        if (!this.isConfigured) {
            throw new Error('Telegram Bot token not configured. Set TELEGRAM_BOT_TOKEN in .env');
        }

        const cached = stickerSetCache.get(packName);
        if (cached && cached.expiresAt > Date.now()) return cached.pack;
        if (cached) stickerSetCache.delete(packName);

        // Concurrent callers for the same pack share one API request. The
        // returned pack object is shared too — callers must not mutate it
        // (the controller and fetchAndConvertPack only read it).
        let pending = stickerSetInflight.get(packName);
        if (!pending) {
            pending = (async () => {
                const url = `${TG_API}/bot${this.token}/getStickerSet?name=${encodeURIComponent(packName)}`;
                const res = await axios.get(url, { timeout: 15000, ...TG_AXIOS_OPTS });
                if (!res.data?.ok) {
                    throw new Error(`Telegram API: ${res.data?.description || 'Unknown error'}`);
                }
                const pack = res.data.result;
                stickerSetCache.set(packName, { pack, expiresAt: Date.now() + STICKER_SET_CACHE_TTL_MS });
                while (stickerSetCache.size > STICKER_SET_CACHE_MAX) {
                    stickerSetCache.delete(stickerSetCache.keys().next().value);
                }
                return pack;
            })();
            stickerSetInflight.set(packName, pending);
            pending.catch(() => {}).finally(() => {
                if (stickerSetInflight.get(packName) === pending) stickerSetInflight.delete(packName);
            });
        }
        return pending;
    }

    /**
     * Resolve an ffmpeg binary. Prefers FFMPEG_PATH, then the bundled
     * ffmpeg-static (which ships libwebp_anim), then whatever is on PATH.
     * Matches how StickerController resolves it.
     */
    get ffmpegPath() {
        if (this._ffmpegPath) return this._ffmpegPath;
        let resolved = process.env.FFMPEG_PATH;
        if (!resolved) {
            try {
                const req = createRequire(import.meta.url);
                const staticPath = req('ffmpeg-static');
                resolved = staticPath && fs.existsSync(staticPath) ? staticPath : 'ffmpeg';
            } catch {
                resolved = 'ffmpeg';
            }
        }
        this._ffmpegPath = resolved;
        return resolved;
    }

    /**
     * Run ffmpeg without blocking the event loop.
     *
     * execFileSync would stall every other conversion (and the rest of the
     * bot) for the duration of the encode, which made CONVERT_CONCURRENCY
     * meaningless — the parallel tasks just queued behind each other.
     */
    _runFfmpeg(args, timeout = 120000) {
        return execFileAsync(this.ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], {
            timeout,
            maxBuffer: 1 << 24,
            windowsHide: true,
        });
    }

    /** Get the download URL and remote file path for a sticker by file_id. */
    async getFile(fileId) {
        const cached = filePathCache.get(fileId);
        if (cached && cached.expiresAt > Date.now()) {
            filePathCache.delete(fileId);   // LRU touch
            filePathCache.set(fileId, cached);
            return { filePath: cached.filePath, url: cached.url };
        }
        if (cached) filePathCache.delete(fileId);

        const pending = filePathInflight.get(fileId);
        if (pending) return pending;
        const work = this._getFileUncached(fileId);
        filePathInflight.set(fileId, work);
        work.catch(() => {}).finally(() => {
            if (filePathInflight.get(fileId) === work) filePathInflight.delete(fileId);
        });
        return work;
    }

    async _getFileUncached(fileId) {
        const url = `${TG_API}/bot${this.token}/getFile?file_id=${encodeURIComponent(fileId)}`;
        const res = await axios.get(url, { timeout: 10000, ...TG_AXIOS_OPTS });

        if (!res.data?.ok) {
            throw new Error(`getFile failed: ${res.data?.description || 'unknown'}`);
        }

        const filePath = res.data.result.file_path;
        const entry = {
            filePath,
            url: `https://api.telegram.org/file/bot${this.token}/${filePath}`,
            expiresAt: Date.now() + FILE_PATH_CACHE_TTL_MS,
        };
        filePathCache.set(fileId, entry);
        while (filePathCache.size > FILE_PATH_CACHE_MAX) {
            filePathCache.delete(filePathCache.keys().next().value);
        }
        return { filePath: entry.filePath, url: entry.url };
    }

    /** Download a sticker file to a temp path. */
    async downloadSticker(sticker, index) {
        const fileId = sticker.file_id;
        const isAnimated = sticker.is_animated || false;
        const isVideo = sticker.is_video || false;
        const emoji = sticker.emoji || '❓';

        let filePath;
        let res;
        for (let attempt = 0; ; attempt++) {
            const resolved = await this.getFile(fileId);
            filePath = resolved.filePath;
            try {
                res = await axios.get(resolved.url, {
                    responseType: 'arraybuffer',
                    timeout: 30000,
                    ...TG_AXIOS_OPTS,
                });
                break;
            } catch (err) {
                // A cached file_path can outlive Telegram's link validity.
                // Evict and re-resolve once instead of failing the sticker.
                const status = err?.response?.status;
                if (attempt > 0 || (status !== 404 && status !== 410)) throw err;
                filePathCache.delete(fileId);
            }
        }

        // Trust the extension Telegram reports — video stickers are WEBM/VP9,
        // not MP4, and ffmpeg needs the right container hint.
        const remoteExt = (path.extname(filePath || '') || '').toLowerCase();
        const format = isAnimated ? 'tgs' : isVideo ? 'video' : 'webp';
        const ext = remoteExt || (format === 'tgs' ? '.tgs' : format === 'video' ? '.webm' : '.webp');

        const buffer = Buffer.from(res.data);
        // No temp file: conversion works from the buffer (the video path
        // writes its own input), so the old writeFileSync here was a sync
        // disk write per sticker whose file was only ever deleted unread.
        // tempPath stays in the return shape for compatibility.
        return { tempPath: null, buffer, size: buffer.length, isAnimated, isVideo, emoji, format, ext, index };
    }

    /* ──────────────────────────────────────────────
     *  Lottie renderer — @lottiefiles/dotlottie-web (ThorVG WASM)
     *  running on @napi-rs/canvas. Replaces a hand-rolled SVG-based
     *  Lottie renderer that failed on the majority of real TGS packs
     *  (mattes, masks, expressions, precomps, gradient strokes, etc).
     * ────────────────────────────────────────────── */

    /** Decode a .tgs (gzipped Lottie) or a bare Lottie JSON buffer. */
    _readLottie(tgsBuffer) {
        const json = (tgsBuffer[0] === 0x1f && tgsBuffer[1] === 0x8b)
            ? zlib.gunzipSync(tgsBuffer).toString('utf-8')
            : tgsBuffer.toString('utf-8');
        return { json, lottie: JSON.parse(json) };
    }

    /**
     * Load a Lottie onto a canvas and report its timing.
     *
     * Returns the drawing context too, because the fast path reads raw pixels
     * straight out of it rather than encoding intermediate PNGs.
     */
    async _openLottie(tgsBuffer, size) {
        const { json, lottie } = this._readLottie(tgsBuffer);
        const srcFps = lottie.fr || 60;

        // Square canvas at sticker resolution — Lottie scales to fit the
        // canvas, and TGS is square by spec.
        const canvas = createCanvas(size, size);
        const dot = new DotLottie({ canvas, data: json, autoplay: false, loop: false });

        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('dotlottie load timeout')), 15_000);
            dot.addEventListener('load', () => { clearTimeout(timer); resolve(); });
            dot.addEventListener('loadError', (e) => {
                clearTimeout(timer);
                reject(new Error(`lottie load error: ${e?.error?.message || 'unknown'}`));
            });
        });

        const totalFrames = dot.totalFrames || (lottie.op - lottie.ip) || srcFps;
        const durationSec = Math.min(MAX_ANIM_SECONDS, Math.max(0.2, totalFrames / srcFps));

        return { canvas, ctx: canvas.getContext('2d'), dot, totalFrames, srcFps, durationSec };
    }

    /** How many output frames to sample for a given duration and fps. */
    _frameCount(durationSec, fps) {
        return Math.max(2, Math.min(120, Math.round(durationSec * fps)));
    }

    /**
     * Render a TGS into PNG frame buffers.
     *
     * Only used by the static-frame path and the node-webpmux fallback — the
     * main encoder streams raw pixels instead, because PNG-encoding every
     * frame and round-tripping it through disk costs more than the WebP
     * encode itself (~11ms/frame, ~2.5x the total pipeline time).
     */
    async _renderLottieFrames(tgsBuffer, { fps = 20, size = STICKER_SIZE } = {}) {
        const { canvas, dot, totalFrames, durationSec } = await this._openLottie(tgsBuffer, size);
        const frameCount = this._frameCount(durationSec, fps);

        // Sampling spans the whole animation even when durationSec clamps, so an
        // over-long source plays slightly fast rather than being cut off — a
        // truncated loop looks broken every time a sticker repeats. Telegram caps
        // TGS at 3s anyway, so the clamp rarely bites.
        const frames = [];
        for (let i = 0; i < frameCount; i++) {
            // Fractional frames are fine — ThorVG interpolates.
            dot.setFrame((i / frameCount) * totalFrames);
            frames.push(await canvas.encode('png'));
        }
        dot.destroy();

        if (!frames.length) throw new Error('lottie produced no frames');
        return { frames, size, fps, durationSec, totalFrames };
    }

    /** Write rendered PNG frames to a scratch dir for ffmpeg to consume. */
    _writeFrameDir(frames) {
        const frameDir = path.join(this.tempDir, `frames_${crypto.randomBytes(6).toString('hex')}`);
        fs.mkdirSync(frameDir, { recursive: true });
        for (let i = 0; i < frames.length; i++) {
            fs.writeFileSync(path.join(frameDir, `f_${String(i + 1).padStart(4, '0')}.png`), frames[i]);
        }
        return frameDir;
    }

    _rmFrameDir(frameDir) {
        try {
            for (const f of fs.readdirSync(frameDir)) fs.unlinkSync(path.join(frameDir, f));
            fs.rmdirSync(frameDir);
        } catch {}
    }

    /**
     * Rasterise a Lottie straight into ffmpeg's stdin as raw RGBA and get back
     * an animated WebP. This is the hot path.
     *
     * Why raw pixels instead of PNG frames on disk: PNG-encoding each frame
     * costs ~11ms and the disk round-trip another ~3ms, together roughly 1.5x
     * the WebP encode itself. Streaming removes both and lets ffmpeg encode
     * frame N while frame N+1 rasterises — measured ~2.5x faster end to end at
     * byte-identical output size.
     *
     * Pixels come from getImageData(), NOT canvas.data(): the latter hands back
     * premultiplied alpha, which ffmpeg reads as straight RGBA and turns into
     * colour-fringed, ~18% larger output.
     *
     * Memory stays at one frame (~1MB at 512²) rather than the ~75MB a full
     * raw frame set would need — this runs on a 450MB heap.
     */
    async _streamEncodeAnimatedWebp(tgsBuffer, { fps, quality, size }) {
        const { ctx, dot, totalFrames, durationSec } = await this._openLottie(tgsBuffer, size);
        const frameCount = this._frameCount(durationSec, fps);
        const outputPath = path.join(this.tempDir, `anim_${crypto.randomBytes(6).toString('hex')}.webp`);

        let child = null;
        try {
            child = spawn(this.ffmpegPath, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-f', 'rawvideo', '-pix_fmt', 'rgba',
                '-s', `${size}x${size}`,
                '-framerate', String(fps),
                '-i', 'pipe:0',
                '-vcodec', 'libwebp_anim',
                '-lossless', '0',
                '-q:v', String(quality),
                // compression_level 2: measured ~30-45% faster than 3 for
                // ~+4% size, zero visible quality change; 5 doubles time.
                '-compression_level', '2',
                '-loop', '0',
                '-pix_fmt', 'yuva420p',
                '-an', '-vsync', '0',
                outputPath,
            ], { windowsHide: true });

            let stderr = '';
            child.stderr.on('data', (d) => { if (stderr.length < 4096) stderr += d.toString(); });

            const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 60_000);
            const exited = new Promise((resolve, reject) => {
                child.on('error', reject);           // ENOENT etc — ffmpeg unusable
                child.on('close', (code) => code === 0
                    ? resolve()
                    : reject(new Error(`ffmpeg exited ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`)));
            });

            // A broken pipe (ffmpeg died early) must surface as the exit error,
            // not an unhandled 'error' event on stdin.
            child.stdin.on('error', () => {});

            const pump = (async () => {
                for (let i = 0; i < frameCount; i++) {
                    if (child.exitCode !== null || child.killed) break;
                    dot.setFrame((i / frameCount) * totalFrames);
                    const raw = Buffer.from(ctx.getImageData(0, 0, size, size).data.buffer);
                    if (!child.stdin.write(raw)) {
                        await new Promise((r) => child.stdin.once('drain', r));
                    } else if ((i & 7) === 7) {
                        // Rasterising is synchronous; yield periodically so a
                        // long pack import doesn't starve the rest of the bot.
                        await new Promise((r) => setImmediate(r));
                    }
                }
                child.stdin.end();
            })();

            try { await Promise.all([pump, exited]); } finally { clearTimeout(killTimer); }
            return await fs.promises.readFile(outputPath);
        } finally {
            try { dot.destroy(); } catch {}
            if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
            this._cleanup(outputPath);
        }
    }

    /** Pure-JS animated WebP assembly, for hosts whose ffmpeg lacks libwebp. */
    async _framesToAnimatedWebpMux(frames, { fps, quality, size }) {
        const sharp = await loadSharp();
        // node-webpmux is CommonJS — the named export is only reachable
        // through `.default` under ESM.
        const mod = await import('node-webpmux');
        const WebpImage = (mod.default ?? mod).Image;
        if (typeof WebpImage?.initLib !== 'function') {
            throw new Error('node-webpmux Image unavailable');
        }
        await WebpImage.initLib();

        const delay = Math.round(1000 / fps);
        const webpFrames = [];
        for (const png of frames) {
            webpFrames.push(
                await sharp(png)
                    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
                    .webp({ quality, alphaQuality: 100, effort: 2 })
                    .toBuffer()
            );
        }

        const img = new WebpImage();
        await img.load(webpFrames[0]);
        if (!img.hasAnim) await img.convertToAnim();

        return await img.save(null, {
            frames: await Promise.all(
                webpFrames.map((buffer) => WebpImage.generateFrame({ buffer, delay }))
            ),
            width: size,
            height: size,
            loops: 0,
            bgColor: [0, 0, 0, 0],
        });
    }

    /** True if the buffer is an animated WebP (has an ANIM chunk). */
    _hasAnimChunk(buffer) {
        // Walk the RIFF chunk list (ANIM sits right after VP8X) instead of
        // scanning the whole buffer for the bytes 'ANIM', which could also
        // match inside compressed frame data.
        if (!Buffer.isBuffer(buffer) || buffer.length < 20) return false;
        if (buffer.toString('ascii', 0, 4) !== 'RIFF'
            || buffer.toString('ascii', 8, 12) !== 'WEBP') return false;
        let offset = 12;
        while (offset + 8 <= buffer.length) {
            const type = buffer.toString('ascii', offset, offset + 4);
            if (type === 'ANIM') return true;
            const size = buffer.readUInt32LE(offset + 4);
            offset += 8 + size + (size % 2);   // chunks are word-aligned
        }
        return false;
    }

    /**
     * Walk the quality ladder until the animated WebP fits WhatsApp's limit.
     *
     * Each rung re-rasterises through the streaming encoder. That sounds
     * wasteful, but rasterising is only ~1.5ms/frame — far cheaper than
     * keeping PNG frames around to re-encode from, which is what the previous
     * version did. Rungs are skipped predictively too, so an over-budget
     * sticker jumps to a rung that can actually fit instead of inching down.
     */
    async tgsToAnimatedWebp(tgsBuffer) {
        // Rough bits-per-output cost of a rung, used only to rank them.
        const weight = (r) => r.fps * r.size * r.size * (r.quality + 25);
        const topWeight = weight(ANIM_LADDER[0]);

        let best = null;
        let ffmpegUsable = false;
        let attempts = 0;

        for (let i = 0; i < ANIM_LADDER.length; i++) {
            const rung = ANIM_LADDER[i];
            try {
                attempts++;
                const out = await this._streamEncodeAnimatedWebp(tgsBuffer, rung);
                if (!out?.length || !this._hasAnimChunk(out)) {
                    throw new Error('encoder produced no ANIM chunk');
                }
                ffmpegUsable = true;
                if (!best || out.length < best.length) best = out;

                if (out.length <= ANIM_BUDGET) {
                    logger.info(
                        `TGS → animated WebP: ${out.length}b, ${rung.fps}fps, q${rung.quality}, `
                        + `${rung.size}px (${attempts} encode${attempts > 1 ? 's' : ''})`
                    );
                    return out;
                }

                // Skip ahead to the first rung light enough to plausibly fit.
                const needed = (ANIM_BUDGET / out.length) * (weight(rung) / topWeight);
                while (i + 1 < ANIM_LADDER.length && weight(ANIM_LADDER[i + 1]) / topWeight > needed) {
                    i++;
                }
                logger.info(`TGS → ${out.length}b at ${rung.fps}fps/q${rung.quality} — over limit, stepping down`);
            } catch (err) {
                logger.warn(`TGS ladder rung ${rung.fps}fps/q${rung.quality} failed: ${err.message}`);
            }
        }

        // Everything overshot the limit — send the smallest we managed rather
        // than dropping to a static frame; WhatsApp usually still accepts it.
        if (best) {
            logger.warn(`TGS → animated WebP stayed over limit (${best.length}b), sending smallest attempt`);
            return best;
        }

        if (!ffmpegUsable) {
            logger.warn('libwebp_anim unavailable, falling back to node-webpmux');
            const { frames } = await this._renderLottieFrames(tgsBuffer, { fps: 15, size: STICKER_SIZE });
            return await this._framesToAnimatedWebpMux(frames, { fps: 15, quality: 60, size: STICKER_SIZE });
        }
        throw new Error('all animated WebP encodings failed');
    }

    /**
     * Convert a Telegram video sticker (WEBM/VP9, sometimes MP4) into an
     * animated WebP so WhatsApp renders it as a sticker instead of a video.
     */
    async videoToAnimatedWebp(buffer, ext = '.webm') {
        const inputPath = path.join(this.tempDir, `vin_${crypto.randomBytes(6).toString('hex')}${ext}`);
        await fs.promises.writeFile(inputPath, buffer);
        let best = null;

        // Same predictive descent as the TGS ladder — decoding the source video
        // again for each rung is the expensive part, so don't inch down.
        const weight = (r) => r.fps * r.size * r.size * (r.quality + 25);
        const topWeight = weight(ANIM_LADDER[0]);

        try {
            for (let i = 0; i < ANIM_LADDER.length; i++) {
                const rung = ANIM_LADDER[i];
                const outputPath = path.join(this.tempDir, `vout_${crypto.randomBytes(6).toString('hex')}.webp`);
                try {
                    await this._runFfmpeg([
                        '-y',
                        '-i', inputPath,
                        '-vcodec', 'libwebp_anim',
                        '-lossless', '0',
                        '-q:v', String(rung.quality),
                        '-compression_level', '2',
                        '-loop', '0',
                        '-pix_fmt', 'yuva420p',
                        '-vf',
                        `fps=${rung.fps},scale=${rung.size}:${rung.size}:force_original_aspect_ratio=decrease:flags=lanczos,`
                        + `pad=${rung.size}:${rung.size}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
                        '-an', '-vsync', '0',
                        '-t', String(MAX_ANIM_SECONDS),
                        outputPath,
                    ]);
                    const out = await fs.promises.readFile(outputPath);
                    if (!out.length || !this._hasAnimChunk(out)) throw new Error('no ANIM chunk');
                    if (!best || out.length < best.length) best = out;
                    if (out.length <= ANIM_BUDGET) {
                        logger.info(`video → animated WebP: ${out.length}b at ${rung.fps}fps/q${rung.quality}`);
                        return out;
                    }
                    const needed = (ANIM_BUDGET / out.length) * (weight(rung) / topWeight);
                    while (i + 1 < ANIM_LADDER.length && weight(ANIM_LADDER[i + 1]) / topWeight > needed) {
                        i++;
                    }
                } catch (err) {
                    logger.warn(`video rung ${rung.fps}fps/q${rung.quality} failed: ${err.message}`);
                } finally {
                    this._cleanup(outputPath);
                }
            }
        } finally {
            this._cleanup(inputPath);
        }

        if (best) return best;
        throw new Error('video → animated WebP failed');
    }

    /** First-frame PNG for the static fallback path. */
    async tgsToStaticFrame(tgsBuffer) {
        const { frames } = await this._renderLottieFrames(tgsBuffer, { fps: 1, size: STICKER_SIZE });
        return frames[0];
    }

    /* ──────────────────────────────────────────────
     *  Sticker conversion pipeline
     * ────────────────────────────────────────────── */

    isStaticWebp(buffer) {
        if (!buffer || buffer.length < 12) return false;
        return buffer.slice(0, 4).toString() === 'RIFF' && buffer.slice(8, 12).toString() === 'WEBP';
    }

    /**
     * Convert a sticker buffer to a WhatsApp sticker.
     * Returns { buffer, type: 'sticker', isAnimated }.
     *
     * Everything becomes a WebP sticker — animated where the source was
     * animated. Nothing is emitted as a video message, because WhatsApp
     * renders those as attachments rather than stickers.
     */
    async convertToWhatsAppSticker(buffer, emoji, format) {

        // Telegram video sticker (WEBM/VP9, occasionally MP4) → animated WebP
        if (format === 'video' || format === 'mp4' || format === 'webm') {
            try {
                const animWebp = await this.videoToAnimatedWebp(buffer, format === 'mp4' ? '.mp4' : '.webm');
                return { buffer: animWebp, type: 'sticker', isAnimated: true };
            } catch (err) {
                logger.warn(`video → animated WebP failed: ${err.message}, falling back to first frame`);
                const still = await this._videoFirstFrameWebp(buffer, format === 'mp4' ? '.mp4' : '.webm');
                return { buffer: still, type: 'sticker', isAnimated: false };
            }
        }

        // Animated TGS → animated WebP, static first frame only as last resort
        if (format === 'tgs') {
            try {
                const animWebp = await this.tgsToAnimatedWebp(buffer);
                return { buffer: animWebp, type: 'sticker', isAnimated: true };
            } catch (err) {
                logger.warn(`TGS → animated WebP failed: ${err.message}`);
            }

            try {
                logger.info('TGS → static frame fallback');
                const sharp = await loadSharp();
                const pngBuffer = await this.tgsToStaticFrame(buffer);
                const fallback = await sharp(pngBuffer)
                    .resize(STICKER_SIZE, STICKER_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
                    .webp({ quality: 80, alphaQuality: 100 })
                    .toBuffer();
                return { buffer: fallback, type: 'sticker', isAnimated: false };
            } catch (e2) {
                throw new Error(`Animated sticker conversion failed: ${e2.message}`);
            }
        }

        // Static WebP — pass through when it already fits, else recompress.
        // An animated source WebP must keep its frames, so decode it animated.
        const sourceIsAnimated = this._hasAnimChunk(buffer);

        if (!sourceIsAnimated && buffer.length <= STATIC_BUDGET && this.isStaticWebp(buffer)) {
            return { buffer, type: 'sticker', isAnimated: false };
        }

        const limit = sourceIsAnimated ? ANIM_BUDGET : STATIC_BUDGET;
        const sharp = await loadSharp();
        for (const quality of [80, 60, 45]) {
            const out = await sharp(buffer, { animated: sourceIsAnimated })
                .resize(STICKER_SIZE, STICKER_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
                .webp({ quality, alphaQuality: quality >= 60 ? 100 : 80 })
                .toBuffer();
            if (out.length <= limit || quality === 45) {
                return { buffer: out, type: 'sticker', isAnimated: sourceIsAnimated };
            }
        }
    }

    /** Single frame of a video sticker as a static WebP, for the failure path. */
    async _videoFirstFrameWebp(buffer, ext) {
        const inputPath = path.join(this.tempDir, `vf_${crypto.randomBytes(6).toString('hex')}${ext}`);
        const outputPath = path.join(this.tempDir, `vf_${crypto.randomBytes(6).toString('hex')}.webp`);
        await fs.promises.writeFile(inputPath, buffer);
        try {
            await this._runFfmpeg([
                '-y', '-i', inputPath,
                '-frames:v', '1',
                '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '80',
                '-pix_fmt', 'yuva420p',
                '-vf',
                `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:flags=lanczos,`
                + `pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
                '-an',
                outputPath,
            ], 20000);
            return await fs.promises.readFile(outputPath);
        } finally {
            this._cleanup(inputPath);
            this._cleanup(outputPath);
        }
    }

    /** EXIF pack/author, memoised until the config values change. */
    _exifMeta() {
        const packName = config.STICKER_PACK_NAME;
        const authorName = config.STICKER_PACK_AUTHOR;
        if (this._exifMetaCache?.packName !== packName
            || this._exifMetaCache?.authorName !== authorName) {
            this._exifMetaCache = {
                packName,
                authorName,
                meta: stickerExifMetadata(packName, authorName),
            };
        }
        return this._exifMetaCache.meta;
    }

    /**
     * Cache key for a sticker's final stamped buffer. file_unique_id is
     * stable for the same file across bots and time; file_id is the fallback.
     * Format and EXIF pack/author are part of the key because they change the
     * output bytes. Emoji/index are not — they don't affect the buffer.
     * Returns null when the sticker carries no usable id (then no caching).
     */
    _convertedCacheKey(sticker) {
        const id = sticker?.file_unique_id || sticker?.file_id;
        if (!id) return null;
        const format = sticker.is_animated ? 'tgs' : sticker.is_video ? 'video' : 'webp';
        const { pack, author } = this._exifMeta();
        return `v1\0${format}\0${pack || ''}\0${author || ''}\0${id}`;
    }

    /**
     * Download + convert + stamp one sticker, serving repeats from cache.
     *
     * The cached entry's buffer is never handed out: every caller gets a
     * copy, so a caller mutating its buffer can't corrupt the cache or
     * another chat's sticker. A ~500KB copy is noise next to a ~1.4s encode.
     */
    async _fetchConvertCached(sticker, index, downloadGate) {
        const emoji = sticker.emoji || '❓';
        const key = this._convertedCacheKey(sticker);

        if (key) {
            const hit = convertedCache.get(key);
            if (hit) {
                return {
                    buffer: Buffer.from(hit.buffer),
                    emoji, index, type: hit.type,
                    isAnimated: hit.isAnimated, fromCache: true,
                };
            }
            const pending = convertedInflight.get(key);
            if (pending) {
                const entry = await pending;
                return {
                    buffer: Buffer.from(entry.buffer),
                    emoji, index, type: entry.type,
                    isAnimated: entry.isAnimated, fromCache: true,
                };
            }
        }

        const work = (async () => {
            let dl;
            try {
                dl = await downloadGate.run(() => this.downloadSticker(sticker, index));
            } catch (err) {
                err.phase = 'download';
                throw err;
            }
            // Static passthrough needs no CPU gate — don't queue it behind
            // ffmpeg encodes in a mixed pack.
            const cheapStatic = dl.format === 'webp' && !this._hasAnimChunk(dl.buffer)
                && dl.buffer.length <= STATIC_BUDGET && this.isStaticWebp(dl.buffer);
            const { buffer: converted, type, isAnimated } = cheapStatic
                ? await this.convertToWhatsAppSticker(dl.buffer, dl.emoji, dl.format)
                : await conversionGate.run(
                    () => this.convertToWhatsAppSticker(dl.buffer, dl.emoji, dl.format)
                );
            const waBuffer = await this.applyStickerMetadata(converted);
            const entry = { buffer: waBuffer, type, isAnimated: isAnimated || false };
            // Cache a private copy; `entry.buffer` itself is only ever
            // copied out (below and for inflight waiters), never exposed.
            if (key) convertedCache.set(key, { ...entry, buffer: Buffer.from(waBuffer) });
            return entry;
        })();

        if (key) {
            convertedInflight.set(key, work);
            work.catch(() => {}).finally(() => {
                if (convertedInflight.get(key) === work) convertedInflight.delete(key);
            });
        }

        const entry = await work;
        return {
            buffer: Buffer.from(entry.buffer),
            emoji, index, type: entry.type,
            isAnimated: entry.isAnimated, fromCache: false,
        };
    }

    /** Converted-sticker cache occupancy, for logs/diagnostics. */
    cacheStats() {
        return {
            entries: convertedCache.size,
            bytes: convertedCache.bytes,
            maxBytes: convertedCache.maxBytes,
            inflight: convertedInflight.size,
        };
    }

    /**
     * Fetch and convert an entire sticker pack.
     * @param {string} packName
     * @param {Function} onProgress - (convertedCount, failedCount, phase)
     * @param {AbortSignal} [signal] - AbortSignal to cancel
     * @param {{ skipIndices?: Set<number> }} [opts] - pack indices already
     *        delivered by an earlier run; skipped before download so a resumed
     *        import doesn't re-fetch or re-render work that is already done.
     * @returns {{ pack, stickers, errors, skipped }}
     */
    async fetchAndConvertPack(packName, onProgress, signal, { skipIndices, onSticker } = {}) {
        const report = (converted, failed, phase) => {
            try { onProgress?.(converted, failed, phase); } catch {}
        };

        const pack = await this.getStickerSet(packName);
        const totalStickers = pack.stickers?.length || 0;

        if (!totalStickers) {
            return { pack, stickers: [], errors: ['Empty sticker pack'], skipped: 0 };
        }

        // Carry the original pack index so resume checkpoints stay meaningful
        // even though the work list is now sparse.
        const skip = skipIndices instanceof Set ? skipIndices : new Set();
        const toProcess = pack.stickers
            .map((sticker, index) => ({ sticker, index }))
            .filter(({ index }) => !skip.has(index));
        const skipped = totalStickers - toProcess.length;

        if (skipped) {
            logger.info(`TG pack ${packName}: resuming, skipping ${skipped}/${totalStickers} already delivered`);
        }

        const results = [];
        const errors = [];
        let convertedCount = 0;
        let failedCount = 0;
        let cacheHits = 0;

        // Pipelined workers instead of download-batch → convert-batch: the
        // old barrier idled the conversion gate while a batch downloaded and
        // idled downloads while it converted, and one straggler held up the
        // whole next batch. Each worker takes the next sticker, downloads it
        // (bounded by downloadGate) and converts it through the shared
        // module-level conversionGate, so downloads overlap encodes while
        // total CPU work across all concurrent imports stays capped at
        // CONVERT_CONCURRENCY. In-flight buffers stay bounded by the worker
        // count, same as the old batch size. Cache hits skip both gates.
        // Warm lazy imports while downloads run, not on first sticker.
        void loadStickerFormatter().catch(() => {});
        if (toProcess.some(({ sticker }) => !sticker.is_animated)) void loadSharp().catch(() => {});
        const workerCount = Math.min(16, toProcess.length);
        let cursor = 0;
        // Rolling getFile prefetch: removes one RTT from each download's
        // critical path. Window-capped, cache-aware, errors swallowed
        // (real download retries; failures are not cached).
        let prefetchCursor = 0;
        const topUpPrefetch = () => {
            const limit = Math.min(toProcess.length, cursor + 24);
            while (prefetchCursor < limit) {
                const { sticker } = toProcess[prefetchCursor++];
                const key = this._convertedCacheKey(sticker);
                if (key && convertedCache.get(key)) continue;
                void prefetchGate.run(() => this.getFile(sticker.file_id)).catch(() => {});
            }
        };

        const worker = async () => {
            while (cursor < toProcess.length) {
                if (signal?.aborted) return;
                topUpPrefetch();
                const { sticker, index } = toProcess[cursor++];
                try {
                    const done = await this._fetchConvertCached(sticker, index, downloadGate);
                    if (signal?.aborted) return;
                    if (done.fromCache) cacheHits++;
                    const result = {
                        buffer: done.buffer,
                        emoji: done.emoji,
                        index: done.index,
                        type: done.type,
                        isAnimated: done.isAnimated,
                    };
                    results.push(result);
                    convertedCount++;
                    // Stream to sender immediately (normal/pack chunking in
                    // controller) instead of waiting for whole pack. Fire-
                    // and-forget: send errors must not fail conversion, and
                    // awaiting would stall CPU pipeline behind uploads.
                    try { onSticker?.(result); } catch {}
                    report(convertedCount, failedCount, 'convert');
                } catch (err) {
                    if (signal?.aborted) return;
                    failedCount++;
                    errors.push(err.phase === 'download'
                        ? `Sticker ${index + 1}: ${err.message || 'download failed'}`
                        : `Sticker ${index + 1} (${sticker.emoji || '❓'}): ${err.message}`);
                    report(convertedCount, failedCount, 'convert');
                }
            }
        };

        if (workerCount > 0) {
            await Promise.all(Array.from({ length: workerCount }, () => worker()));
        }
        if (signal?.aborted) errors.push('Import cancelled by user');

        if (cacheHits) {
            logger.info(
                `TG pack ${packName}: ${cacheHits}/${toProcess.length} stickers `
                + `served from converted cache (${convertedCache.size} entries, `
                + `${(convertedCache.bytes / 1024 / 1024).toFixed(1)}MB)`
            );
        }

        // Parallel conversion finishes out of order — restore pack order.
        results.sort((a, b) => a.index - b.index);

        report(convertedCount, failedCount, 'done');
        return { pack, stickers: results, errors, skipped };
    }

    /**
     * Stamp the bot's default pack/author EXIF onto a sticker, so imported
     * Telegram stickers carry the same attribution as ones the bot makes
     * itself (STICKER_PACK_NAME / STICKER_PACK_AUTHOR).
     *
     * Verified not to disturb the ANIM/ANMF chunks or the alpha channel of an
     * animated WebP — it only appends an EXIF chunk (~210 bytes). Best-effort:
     * a sticker without metadata still beats no sticker.
     */
    async applyStickerMetadata(buffer) {
        const { pack, author } = this._exifMeta();
        if (!pack && !author) return buffer;

        try {
            const WSF = await loadStickerFormatter();
            const exif = new WSF.Exif({ pack, author });
            const stamped = await exif.add(buffer);
            return stamped?.length ? stamped : buffer;
        } catch (err) {
            logger.warn(`Sticker metadata injection failed: ${err?.message || err}`);
            return buffer;
        }
    }

    _cleanup(filePath) {
        if (!filePath) return;
        try { fs.unlinkSync(filePath); } catch {}
    }

    /**
     * Sweep abandoned scratch files (e.g. after a crash mid-import).
     *
     * Age-gated deliberately: the temp dir is shared by every concurrent
     * import, so deleting indiscriminately would pull files out from under a
     * pack that is still converting.
     */
    cleanup(maxAgeMs = 30 * 60 * 1000) {
        const cutoff = Date.now() - maxAgeMs;
        let removed = 0;
        try {
            for (const entry of fs.readdirSync(this.tempDir, { withFileTypes: true })) {
                const full = path.join(this.tempDir, entry.name);
                try {
                    if (fs.statSync(full).mtimeMs > cutoff) continue;
                    if (entry.isDirectory()) fs.rmSync(full, { recursive: true, force: true });
                    else fs.unlinkSync(full);
                    removed++;
                } catch {}
            }
        } catch {}
        return removed;
    }
}

export const telegramStickerService = new TelegramStickerService();
export default TelegramStickerService;
