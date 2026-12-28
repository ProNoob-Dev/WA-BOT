/**
 * Sticker Controller
 * Handles sticker creation, conversion, and metadata management
 */

import { downloadMediaMessage, downloadContentFromMessage, normalizeMessageContent } from 'baileys';
import { getTextFromWAMessage, buildQuotedTargetMessage } from '../utils/waMessage.js';
import { downloadStickerBuffer, createDownloadContext, isValidWebpBuffer, tryDownloadMediaMessage } from '../utils/stickerDownload.js';
import { sendAudioSticker, stampSoundStickerExif } from '../utils/audioSticker.js';
import { extractStickerFromMessage } from '../utils/stickerExtract.js';
import { stickerExifMetadata } from '../config/config.js';
import fs from 'fs';
import { writeFile } from 'fs/promises';
import { logger } from '../utils/logger.js';
import crypto from 'crypto';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

// Get directory path for bundled assets
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BUNDLED_FONT_PATH = path.resolve(__dirname, '../../fonts/Roboto-Bold.ttf');
const BUNDLED_EMOJI_FONT_PATH = path.resolve(__dirname, '../../fonts/NotoColorEmoji.ttf');
const CIRCLE_MASK_PATH = path.resolve(__dirname, '../../assets/circle-mask-512.png');

/** Lazy ffmpeg — avoid loading fluent-ffmpeg/ffmpeg-static at boot. */
let _ffmpeg = null;
let _ffmpegReady = null;
let _ffmpegPath = null;
async function getFfmpeg() {
    if (_ffmpeg) return _ffmpeg;
    if (!_ffmpegReady) {
        _ffmpegReady = (async () => {
            const ffmpeg = (await import('fluent-ffmpeg')).default;
            let ffmpegPath = process.env.FFMPEG_PATH;
            if (!ffmpegPath) {
                try {
                    const { default: ffmpegStatic } = await import('ffmpeg-static');
                    ffmpegPath =
                        ffmpegStatic && fs.existsSync(ffmpegStatic) ? ffmpegStatic : 'ffmpeg';
                } catch {
                    ffmpegPath = 'ffmpeg';
                }
            }
            ffmpeg.setFfmpegPath(ffmpegPath);
            _ffmpegPath = ffmpegPath;
            logger.info(`🎬 Sticker functionality using FFmpeg: ${ffmpegPath}`);
            _ffmpeg = ffmpeg;
            return ffmpeg;
        })();
    }
    return _ffmpegReady;
}

async function getStickerExif() {
    const WSF = (await import('wa-sticker-formatter')).default;
    return WSF.Exif;
}

class StickerController {
    constructor(config = {}) {
        this.defaultPack = config.STICKER_PACK_NAME || '';
        this.defaultAuthor = config.STICKER_PACK_AUTHOR || '';
        this.tempDir = path.join(os.tmpdir(), 'whatsapp-bot-stickers');
        this._ffmpegQueue = [];
        this._ffmpegActive = 0;
        // ponytail: live instance is Koyeb free tier, a fraction of a vCPU —
        // two encodes at once just split it and both get slower. Raise when the instance grows.
        this._ffmpegMax = 1;
        this._connectionProvider = null;
        this._ensureTempDir();
    }

    /** @param {{ getSock: () => import('baileys').WASocket, getIsReady: () => boolean }} provider */
    setConnectionProvider(provider) {
        this._connectionProvider = provider;
    }

    async _activeSock(fallbackSock, maxWaitMs = 20000) {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            const sock = this._connectionProvider?.getSock?.() ?? fallbackSock;
            const ready = this._connectionProvider?.getIsReady?.() ?? Boolean(sock?.user);
            if (sock?.user && ready) {
                return sock;
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return this._connectionProvider?.getSock?.() ?? fallbackSock;
    }

    _ensureTempDir() {
        if (!fs.existsSync(this.tempDir)) {
            fs.mkdirSync(this.tempDir, { recursive: true });
        }
    }

    _generateTempFileName(ext = '') {
        const randomId = crypto.randomBytes(8).toString('hex');
        return path.join(this.tempDir, `${randomId}${ext}`);
    }

    _safeUnlink(filePath) {
        try {
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        } catch (err) {
            logger.warn(`Failed to delete temp file ${filePath}: ${err.message}`);
        }
    }

    _runFfmpeg(command) {
        return new Promise((resolve, reject) => {
            command.on('end', resolve).on('error', reject);
        });
    }

    _enqueueFfmpeg(task) {
        return new Promise((resolve, reject) => {
            this._ffmpegQueue.push({ task, resolve, reject });
            this._pumpFfmpegQueue();
        });
    }

    _pumpFfmpegQueue() {
        while (this._ffmpegActive < this._ffmpegMax && this._ffmpegQueue.length > 0) {
            const job = this._ffmpegQueue.shift();
            this._ffmpegActive++;
            Promise.resolve()
                .then(job.task)
                .then(job.resolve, job.reject)
                .finally(() => {
                    this._ffmpegActive--;
                    this._pumpFfmpegQueue();
                });
        }
    }

    async _downloadStickerBuffer(sock, primaryMessage, stickerPayload = null) {
        const activeSock = await this._activeSock(sock);
        const ctx = createDownloadContext(activeSock);
        let lastError = null;

        const payload = stickerPayload || (primaryMessage && extractStickerFromMessage(primaryMessage.message));

        if (payload) {
            try {
                const stream = await downloadContentFromMessage(payload, 'sticker', ctx);
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(chunk);
                }
                const buffer = Buffer.concat(chunks);
                if (buffer.length) {
                    return buffer;
                }
            } catch (err) {
                lastError = err;
            }
        }

        if (primaryMessage) {
            try {
                return await downloadStickerBuffer(activeSock, primaryMessage);
            } catch (err) {
                lastError = err;
            }

            try {
                const buffer = await downloadMediaMessage(primaryMessage, 'buffer', {}, ctx);
                if (buffer?.length) {
                    return buffer;
                }
            } catch (err) {
                lastError = err;
            }
        }

        throw lastError || new Error('Failed to download sticker');
    }

    _parseStickerShape(args) {
        const circleMode = args.some((a) => ['circle', 'round', 'circular', 'c'].includes(String(a).toLowerCase()));
        const cropMode = !circleMode && args.includes('crop');
        if (circleMode) return 'circle';
        if (cropMode) return 'crop';
        return 'default';
    }

    _parsePackAuthor(argsText) {
        // Each value runs until the next keyword or end of text. The old
        // [^author] / [^pack] character classes cut names at those letters
        // (pack "Deepak" became "Deep", author "Sassy" became "S").
        const grab = (key, other) => {
            const m = argsText.match(new RegExp(`\\b${key}\\s+(.+?)(?=\\s+\\b${other}\\s+|$)`, 'i'));
            if (!m) return null;
            return m[1].replace(/\s+(circle|round|circular|crop|nometadata|stealn)$/i, '').trim() || null;
        };
        return { pack: grab('pack', 'author'), author: grab('author', 'pack') };
    }

    _isAnimatedWebp(buffer) {
        return Buffer.isBuffer(buffer) && buffer.includes(Buffer.from('ANIM'));
    }

    async _renderCircleStickerSharp(inputBuffer, outputPath) {
        const { default: sharp } = await import('sharp');
        const mask = Buffer.from('<svg width="512" height="512"><circle cx="256" cy="256" r="252" fill="white"/></svg>');
        const out = await sharp(inputBuffer, { animated: true })
            .resize(512, 512, { fit: 'cover' })
            .composite([{ input: mask, blend: 'dest-in' }])
            .webp({ quality: 90 })
            .toBuffer();
        await writeFile(outputPath, out);
    }

    async _renderCircleSticker(mediaPath, outputPath, { animated = false, inputBuffer = null, seconds = null } = {}) {
        if (animated && /\.webp$/i.test(mediaPath)) {
            await this._renderCircleStickerSharp(inputBuffer || fs.readFileSync(mediaPath), outputPath);
            return;
        }

        // Static circle mask + alphamerge, not geq: the old per-pixel geq
        // expression ran on every frame (9s/15fps = 135 frames, ~1MB, so it
        // re-rendered twice) and a plain /astk rendered 9s of video for 5s
        // of audio. The mask is ~3x faster per frame and, for audio
        // stickers, the video is cut to the audio length so it fits first
        // try. Same 500KB cap — step down only if still too big.
        const attempts = seconds
            ? [{ fps: 10, seconds }, { fps: 8, seconds }]
            : [
                { fps: 15, seconds: 9 },
                { fps: 10, seconds: 6 },
                { fps: 8, seconds: 5 },
            ];
        for (const { fps, seconds: secs } of attempts) {
            const filter = [
                `[0:v]crop=w='min(iw,ih)':h='min(iw,ih)',scale=512:512,format=rgba,fps=${fps}[main]`,
                '[1:v]fps=10,format=rgba[mask]',
                '[main][mask]alphamerge',
            ].join(';');

            const ffmpeg = await getFfmpeg();
            const command = ffmpeg(mediaPath);
            if (/\.gif$/i.test(mediaPath)) {
                command.inputOptions(['-ignore_loop', '0']);
            }
            command.input(CIRCLE_MASK_PATH).inputOptions(['-loop', '1']);

            await this._enqueueFfmpeg(() => this._runFfmpeg(
                command
                    .addOutputOptions([
                        '-vcodec', 'libwebp',
                        '-filter_complex', filter,
                        '-loop', '0',
                        '-ss', '00:00:00.0',
                        '-t', String(secs),
                        '-compression_level', '2',
                        '-an',
                        '-fps_mode', 'passthrough',
                        '-threads', '0',
                    ])
                    .toFormat('webp')
                    .save(outputPath)
            ));
            if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size <= 480 * 1024) {
                break;
            }
        }
    }

    /**
     * Audio sticker (standard shape): ONE ffmpeg run producing BOTH the
     * animated WebP and the Opus audio. The old path ran two sequential
     * ffmpeg jobs (WebP, then audio) through the single-slot queue, decoding
     * the input twice — on the CPU-starved free instance that was ~15s for
     * /astk in a busy group. One run decodes once and uses one queue slot.
     * Lighter first attempt too: 8fps/448px (was 10fps/500px→512) — measured
     * ~33% faster to encode and ~31% smaller on the test clip, still sharp
     * on a phone (stickers display small) and well under the 500KB cap.
     * If the WebP still exceeds 480KB, retry WebP-only at lower quality;
     * the audio is already extracted, so it is not redone.
     */
    async _renderAudioStickerStandard(mediaPath, stickerPath, audioPath, seconds) {
        const ffmpeg = await getFfmpeg();
        // Sound stickers must be 512x512 like native ones (448 declared as
        // 512 in the proto also breaks tap-to-play on the phone).
        const webpOpts = (fps, quality) => [
            '-vcodec', 'libwebp',
            '-vf', `crop=w='min(min(iw,ih),512)':h='min(min(iw,ih),512)',scale=512:512,setsar=1,fps=${fps}`,
            '-loop', '0',
            '-ss', '00:00:00.0',
            '-t', `00:00:0${seconds}.0`,
            '-compression_level', '2',
            '-an',
            '-vsync', '0',
            '-s', '512:512',
            '-q:v', String(quality),
        ];
        const audioOpts = [
            '-vn', '-map', '0:a:0',
            '-af', 'afade=t=in:st=0:d=0.008',
            '-c:a', 'libopus',
            '-ar', '48000',
            '-ac', '1',
            '-b:a', '32k',
            '-vbr', 'on',
            '-compression_level', '10',
            '-frame_duration', '20',
            '-t', String(seconds),
        ];
        // Combined first attempt: WebP + audio in one ffmpeg run.
        // Handlers attach before .run() starts the process, so no 'end'
        // event can fire before the promise is listening.
        await this._enqueueFfmpeg(() => new Promise((resolve, reject) => {
            ffmpeg(mediaPath)
                .output(stickerPath).addOutputOptions(webpOpts(8, 60)).toFormat('webp')
                .output(audioPath).addOutputOptions(audioOpts).toFormat('ogg')
                .on('end', resolve).on('error', reject)
                .run();
        }));
        if (!fs.existsSync(stickerPath) || fs.statSync(stickerPath).size <= 480 * 1024) {
            return;
        }
        // Too big: retry WebP-only at lower quality; audio is already done.
        await this._enqueueFfmpeg(() => this._runFfmpeg(
            ffmpeg(mediaPath).addOutputOptions(webpOpts(8, 50)).toFormat('webp').save(stickerPath),
        ));
    }

    async _renderStandardSticker(mediaPath, outputPath, shape) {
        const ffmpeg = await getFfmpeg();
        if (shape === 'crop') {
            // WhatsApp won't display animated stickers over 500KB — the old
            // 9s/15fps render of a busy clip came out at ~880KB, so the
            // image never showed while the audio still played. First attempt
            // is 5s/10fps: measured ~32% faster to encode and ~38% smaller
            // than 6s/12fps on the test clip, so most clips fit first try
            // instead of re-rendering twice on a CPU-starved instance.
            const attempts = [
                { fps: 10, quality: 60, seconds: 5 },
                { fps: 8, quality: 50, seconds: 5 },
            ];
            for (const { fps, quality, seconds } of attempts) {
                await this._enqueueFfmpeg(() => this._runFfmpeg(
                    ffmpeg(mediaPath).addOutputOptions([
                        '-vcodec', 'libwebp',
                        '-vf', `crop=w='min(min(iw,ih),500)':h='min(min(iw,ih),500)',scale=500:500,setsar=1,fps=${fps}`,
                        '-loop', '0',
                        '-ss', '00:00:00.0',
                        '-t', `00:00:0${seconds}.0`,
                        '-compression_level', '2',
                        '-an',
                        '-vsync', '0',
                        '-s', '512:512',
                        '-q:v', String(quality),
                    ]).toFormat('webp').save(outputPath)
                ));
                if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size <= 480 * 1024) {
                    break;
                }
            }
            return;
        }

        const outputOptions = [
            '-vcodec', 'libwebp',
            '-vf', "scale='min(220,iw)':min'(220,ih)':force_original_aspect_ratio=decrease,fps=15, pad=220:220:-1:-1:color=white@0.0, split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse",
        ];

        await this._enqueueFfmpeg(() => this._runFfmpeg(
            ffmpeg(mediaPath).addOutputOptions(outputOptions).toFormat('webp').save(outputPath)
        ));
    }

    async _sendStickerFromPath(sock, chatId, stickerPath, packName, authorName, noMetadata, quotedMsg) {
        const activeSock = await this._activeSock(sock);
        let stickerBuffer = fs.readFileSync(stickerPath);

        if (!noMetadata) {
            try {
                const StickerExif = await getStickerExif();
                const exif = new StickerExif(stickerExifMetadata(packName, authorName));
                stickerBuffer = await exif.add(stickerBuffer);
            } catch (metaErr) {
                logger.warn(`Sticker metadata injection failed: ${metaErr?.message || metaErr}`);
            }
        }

        const rawBuffer = fs.readFileSync(stickerPath);
        try {
            await activeSock.sendMessage(chatId, { sticker: stickerBuffer }, { quoted: quotedMsg });
        } catch (wsError) {
            logger.warn(`Sticker send with quote failed: ${wsError?.message || wsError}`);
            await activeSock.sendMessage(chatId, { sticker: rawBuffer });
        }
    }

    /**
     * Create sticker from image or video
     */
    async handleSticker(sock, chatId, waMessage, args, textContent) {
        void sock.sendMessage(chatId, {
            text: '🎨 _Creating sticker... you can use other commands meanwhile._',
        }, { quoted: waMessage }).catch(() => {});

        try {
            const targetMessage = buildQuotedTargetMessage(waMessage) || {
                ...waMessage,
                message: waMessage.message.extendedTextMessage?.contextInfo?.quotedMessage
                    ? waMessage.message.extendedTextMessage.contextInfo.quotedMessage
                    : waMessage.message,
            };

            const normalized = normalizeMessageContent(targetMessage.message) || targetMessage.message;
            const messageType = Object.keys(normalized)[0];
            const isImage = messageType === 'imageMessage';
            const isVideo = messageType === 'videoMessage';

            if (!isImage && !isVideo) {
                await sock.sendMessage(chatId, {
                    text: '❌ Please reply to an image or video (max 10 seconds).'
                });
                return;
            }

            // Check video duration
            if (isVideo && normalized.videoMessage?.seconds > 10) {
                await sock.sendMessage(chatId, {
                    text: '❌ Video must be less than 10 seconds.'
                });
                return;
            }

            // Parse arguments
            let packName = this.defaultPack;
            let authorName = this.defaultAuthor;
            const shape = this._parseStickerShape(args);
            const noMetadata = args.includes('nometadata');

            if (!noMetadata) {
                const parsed = this._parsePackAuthor(textContent.replace(/^\/\w+\s*/, ''));
                if (parsed.pack) packName = parsed.pack;
                if (parsed.author) authorName = parsed.author;
            }

            // Download media
            const mediaPath = this._generateTempFileName(isImage ? '.png' : '.mp4');
            
            try {
                const activeSock = await this._activeSock(sock);
                const buffer = await downloadMediaMessage(
                    targetMessage,
                    'buffer',
                    {},
                    createDownloadContext(activeSock)
                );
                if (!buffer || buffer.length === 0) {
                    await sock.sendMessage(chatId, {
                        text: '❌ Failed to download media. Please try again.'
                    });
                    return;
                }

                await writeFile(mediaPath, buffer);

                if (!fs.existsSync(mediaPath)) {
                    await sock.sendMessage(chatId, {
                        text: '❌ Failed to save media file. Please try again.'
                    });
                    return;
                }

                // Create sticker
                await this._buildSticker(sock, chatId, mediaPath, packName, authorName, shape, noMetadata, waMessage, isVideo);
            } catch (error) {
                logger.error('Media download error:', error);
                await sock.sendMessage(chatId, {
                    text: '❌ Failed to process media. Please try again.'
                });
            }
        } catch (error) {
            logger.error('Sticker handler error:', error);
            await sock.sendMessage(chatId, {
                text: '⚠️ Failed to create sticker.'
            });
        }
    }

    /** `/astk [seconds] [circle]` — audio length 1–10s, default 5; add circle/c for a round sticker. */
    _parseAudioStickerSeconds(args) {
        const n = parseInt((args || []).find((a) => /^\d+$/.test(String(a))), 10);
        if (!Number.isFinite(n)) {
            return 5;
        }
        return Math.min(10, Math.max(1, n));
    }

    /** True when the file has an audio stream (ffmpeg -i lists it). */
    async _hasAudioTrack(mediaPath) {
        const { execFile } = await import('node:child_process');
        const stderr = await new Promise((resolve) => {
            execFile(_ffmpegPath || 'ffmpeg', ['-i', mediaPath], (_err, _stdout, errOut) => {
                resolve(errOut || '');
            });
        });
        return /Stream #\d+:\d+.*Audio:/.test(stderr);
    }

    /**
     * Pull the first `seconds` of audio out of a video as Opus in Ogg —
     * 48 kHz mono, the flags phones need to play the sound back.
     */
    async _extractAudioClip(mediaPath, outputPath, seconds) {
        const ffmpeg = await getFfmpeg();
        if (!(await this._hasAudioTrack(mediaPath))) {
            throw new Error('no audio track in video');
        }
        await this._enqueueFfmpeg(() => this._runFfmpeg(
            ffmpeg(mediaPath)
                .addOutputOptions([
                    '-vn', '-map', '0:a:0',
                    '-af', 'afade=t=in:st=0:d=0.008',
                    '-c:a', 'libopus',
                    '-ar', '48000',
                    '-ac', '1',
                    '-b:a', '32k',
                    '-vbr', 'on',
                    '-compression_level', '10',
                    '-frame_duration', '20',
                    '-t', String(seconds),
                ])
                .toFormat('ogg')
                .save(outputPath),
        ));
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
            throw new Error('no audio track in video');
        }
    }

    /**
     * Audio sticker from a video: animated WebP + the video's own sound
     * as a separate Opus track, sent as one audioStickerMessage.
     * Reply to a video — a bare voice note has no visual base.
     */
    async handleAudioSticker(sock, chatId, waMessage, args, textContent) {
        void sock.sendMessage(chatId, {
            text: '🔊 _Making your audio sticker... you can use other commands meanwhile._',
        }, { quoted: waMessage }).catch(() => {});

        try {
            const targetMessage = buildQuotedTargetMessage(waMessage) || {
                ...waMessage,
                message: waMessage.message.extendedTextMessage?.contextInfo?.quotedMessage
                    ? waMessage.message.extendedTextMessage.contextInfo.quotedMessage
                    : waMessage.message,
            };

            const normalized = normalizeMessageContent(targetMessage.message) || targetMessage.message;
            const messageType = Object.keys(normalized)[0];
            if (messageType !== 'videoMessage') {
                await sock.sendMessage(chatId, {
                    text: '❌ Please reply to a video with sound (max 60 seconds).\n\n💡 _Usage: reply to a video with_ `/astk` _or_ `/astk 7` _for 7 seconds of audio, add_ `circle` _for a round sticker._',
                });
                return;
            }

            if (normalized.videoMessage?.seconds > 60) {
                await sock.sendMessage(chatId, {
                    text: '❌ Video must be less than 60 seconds.',
                });
                return;
            }

            const seconds = this._parseAudioStickerSeconds(args);
            const shape = this._parseStickerShape(args);
            const mediaPath = this._generateTempFileName('.mp4');

            try {
                const t0 = Date.now();
                let activeSock = await this._activeSock(sock);
                const tSock = Date.now();
                let buffer = null;
                try {
                    buffer = await tryDownloadMediaMessage(activeSock, targetMessage);
                } catch (downloadErr) {
                    // The socket can drop mid-download (WhatsApp closes it,
                    // the bot reconnects) — the raw download hung ~109s on
                    // that once. One retry on the fresh socket beats failing
                    // a sticker the user already waited for.
                    logger.warn(`Audio sticker download failed, retrying: ${downloadErr?.message || downloadErr}`);
                    activeSock = await this._activeSock(sock);
                    buffer = await tryDownloadMediaMessage(activeSock, targetMessage);
                }
                if (!buffer || buffer.length === 0) {
                    await this._sendAstkError(sock, chatId, '❌ Failed to download video. Please try again.');
                    return;
                }

                await writeFile(mediaPath, buffer);
                const tDownload = Date.now();

                const stickerPath = this._generateTempFileName('.webp');
                const audioPath = this._generateTempFileName('.ogg');
                try {
                    if (shape === 'circle') {
                        await this._renderCircleSticker(mediaPath, stickerPath, { animated: true, seconds });
                        await this._extractAudioClip(mediaPath, audioPath, seconds);
                    } else {
                        // One ffmpeg run for both WebP + audio (see method) —
                        // the old two sequential runs were the 15s bottleneck.
                        await this._renderAudioStickerStandard(mediaPath, stickerPath, audioPath, seconds);
                    }

                    const webpBuffer = fs.readFileSync(stickerPath);
                    const audioBuffer = fs.readFileSync(audioPath);
                    if (!isValidWebpBuffer(webpBuffer)) {
                        throw new Error('sticker render did not produce WebP');
                    }

                    // Stamp pack/author + sound-sha256 EXIF — native sound
                    // stickers carry the audio hash in EXIF; without it the
                    // phone shows "Couldn't play" on tap.
                    let stampedWebp = webpBuffer;
                    try {
                        stampedWebp = await stampSoundStickerExif(webpBuffer, audioBuffer, {
                            pack: this.defaultPack,
                            author: this.defaultAuthor,
                        });
                    } catch (metaErr) {
                        logger.warn(`Audio sticker metadata injection failed: ${metaErr?.message || metaErr}`);
                    }

                    const tBuilt = Date.now();
                    // The socket can be replaced mid-render (drop + reconnect),
                    // so send on the live one, not the one from the start —
                    // sending on the stale socket is what failed with
                    // "Connection Closed" last time.
                    const sendSock = await this._activeSock(sock);
                    await sendAudioSticker(sendSock, chatId, {
                        webpBuffer: stampedWebp,
                        audioBuffer,
                        seconds,
                        isAnimated: true,
                        quoted: waMessage,
                    });
                    logger.info(
                        `Audio sticker timing: sock=${tSock - t0}ms download=${tDownload - tSock}ms ` +
                            `render+audio=${tBuilt - tDownload}ms send=${Date.now() - tBuilt}ms`,
                    );
                } catch (err) {
                    logger.error('Audio sticker build/send error:', err);
                    await this._sendAstkError(sock, chatId,
                        err?.message === 'no audio track in video'
                            ? '❌ That video has no sound — reply to a video with audio.'
                            : '❌ Failed to create audio sticker.');
                } finally {
                    this._safeUnlink(stickerPath);
                    this._safeUnlink(audioPath);
                }
            } catch (error) {
                logger.error('Audio sticker media error:', error);
                await this._sendAstkError(sock, chatId, '❌ Failed to process video.');
            } finally {
                this._safeUnlink(mediaPath);
            }
        } catch (error) {
            logger.error('Audio sticker handler error:', error);
            await this._sendAstkError(sock, chatId, '⚠️ Failed to create audio sticker.');
        }
    }

    /** Error reply that never throws and uses the live socket, so a dead
     * socket can't turn one failure into a cascade of failed replies. */
    async _sendAstkError(sock, chatId, text) {
        try {
            const liveSock = await this._activeSock(sock, 10000);
            await liveSock.sendMessage(chatId, { text }).catch(() => {});
        } catch {}
    }

    async _buildSticker(sock, chatId, mediaPath, packName, authorName, shape, noMetadata, quotedMsg, isAnimated = false) {
        const stickerPath = this._generateTempFileName('.webp');

        try {
            if (!fs.existsSync(mediaPath)) {
                throw new Error('Input media file not found');
            }

            if (shape === 'circle') {
                await this._renderCircleSticker(mediaPath, stickerPath, { animated: isAnimated });
            } else {
                await this._renderStandardSticker(mediaPath, stickerPath, shape);
            }

            if (!fs.existsSync(stickerPath)) {
                throw new Error('Output sticker file not created');
            }

            await this._sendStickerFromPath(sock, chatId, stickerPath, packName, authorName, noMetadata, quotedMsg);
        } catch (err) {
            logger.error('buildSticker error:', err);
            await sock.sendMessage(chatId, {
                text: '❌ Failed to create sticker.',
            });
        } finally {
            this._safeUnlink(mediaPath);
            this._safeUnlink(stickerPath);
        }
    }

    /**
     * Steal sticker (change metadata)
     */
    async handleSteal(sock, chatId, waMessage, args, textContent) {
        void sock.sendMessage(chatId, {
            text: '🎨 _Processing sticker... you can use other commands meanwhile._',
        }, { quoted: waMessage }).catch(() => {});

        try {
            const targetMessage = buildQuotedTargetMessage(waMessage);
            if (!targetMessage) {
                await sock.sendMessage(chatId, {
                    text: '❌ Please reply to a sticker.',
                });
                return;
            }

            const stickerPayload = extractStickerFromMessage(targetMessage.message);
            if (!stickerPayload) {
                await sock.sendMessage(chatId, {
                    text: '❌ Please reply to a sticker.',
                });
                return;
            }

            let packName = this.defaultPack;
            let authorName = this.defaultAuthor;
            const shape = this._parseStickerShape(args);
            const noMetadata = textContent.includes('stealn');

            if (!noMetadata) {
                const parsed = this._parsePackAuthor(textContent.replace(/^\/\w+\s*/, ''));
                if (parsed.pack) packName = parsed.pack;
                if (parsed.author) authorName = parsed.author;
            }

            let buffer;
            try {
                buffer = await this._downloadStickerBuffer(sock, targetMessage, stickerPayload);
            } catch (downloadErr) {
                logger.error(`Steal download failed: ${downloadErr.message}`);
                await sock.sendMessage(chatId, {
                    text: '❌ Failed to download sticker.',
                });
                return;
            }
            
            if (!buffer || buffer.length === 0) {
                await sock.sendMessage(chatId, {
                    text: '❌ Failed to download sticker.',
                });
                return;
            }

            const isAnimated = Boolean(stickerPayload.isAnimated) || this._isAnimatedWebp(buffer);
            
            if (shape === 'circle' && isAnimated) {
                await sock.sendMessage(chatId, {
                    text: '⚠️ Circle mode only works on static stickers.\n\n💡 _Tip:_ Reply to an image or video with `/stk c` to create your own circle sticker!',
                });
                return;
            }

            logger.info(`Steal: shape=${shape} animated=${isAnimated} bytes=${buffer.length} args=${args.join(' ') || '(none)'}`);

            const stickerPath = this._generateTempFileName('.webp');
            await writeFile(stickerPath, buffer);

            try {
                if (shape === 'circle') {
                    const circlePath = this._generateTempFileName('.webp');
                    try {
                        try {
                            await this._renderCircleSticker(stickerPath, circlePath, {
                                animated: isAnimated,
                                inputBuffer: buffer,
                            });
                            await this._sendStickerFromPath(sock, chatId, circlePath, packName, authorName, noMetadata || isAnimated, waMessage);
                            logger.info(`✓ Sticker converted to circle`);
                        } catch (circleErr) {
                            logger.warn({ err: circleErr }, 'Circle render failed, sending original sticker');
                            await this._sendStickerFromPath(sock, chatId, stickerPath, packName, authorName, noMetadata || isAnimated, waMessage);
                            logger.info('✓ Sticker sent (circle fallback to original)');
                        }
                    } finally {
                        this._safeUnlink(circlePath);
                    }
                } else {
                    await this._sendStickerFromPath(
                        sock,
                        chatId,
                        stickerPath,
                        packName,
                        authorName,
                        noMetadata || isAnimated,
                        waMessage
                    );
                    logger.info('✓ Sticker metadata updated successfully');
                }
            } catch (error) {
                logger.error({ err: error }, 'Error in steal handler');
                await sock.sendMessage(chatId, {
                    text: shape === 'circle'
                        ? '❌ Failed to convert sticker to circle.'
                        : '❌ Failed to modify sticker metadata.',
                });
            } finally {
                this._safeUnlink(stickerPath);
            }
        } catch (error) {
            logger.error('Steal handler error:', error);
            await sock.sendMessage(chatId, {
                text: '⚠️ Failed to steal sticker.'
            });
        }
    }

    /**
     * Convert sticker to image
     */
    async handleToImage(sock, chatId, waMessage) {
        void sock.sendMessage(chatId, {
            text: '🎨 _Converting sticker... you can use other commands meanwhile._',
        }, { quoted: waMessage }).catch(() => {});

        try {
            const targetMessage = buildQuotedTargetMessage(waMessage) || {
                ...waMessage,
                message: waMessage.message.extendedTextMessage?.contextInfo?.quotedMessage || waMessage.message,
            };

            const messageType = Object.keys(targetMessage.message)[0];
            if (messageType !== 'stickerMessage') {
                await sock.sendMessage(chatId, {
                    text: '❌ Please reply to a sticker.',
                });
                return;
            }

            let buffer;
            try {
                buffer = await this._downloadStickerBuffer(sock, targetMessage);
            } catch {
                await sock.sendMessage(chatId, {
                    text: '❌ Failed to download sticker.',
                });
                return;
            }
            
            if (!buffer || buffer.length === 0) {
                await sock.sendMessage(chatId, {
                    text: '❌ Failed to download sticker.',
                });
                return;
            }

            const stickerPath = this._generateTempFileName('.webp');
            const imagePath = this._generateTempFileName('.png');

            await writeFile(stickerPath, buffer);

            await this._enqueueFfmpeg(async () => {
                const ffmpeg = await getFfmpeg();
                return new Promise((resolve, reject) => {
                    const ffmpegProcess = ffmpeg(stickerPath)
                        .fromFormat('webp_pipe')
                        .save(imagePath);

                    ffmpegProcess.on('error', reject);
                    ffmpegProcess.on('end', resolve);
                });
            });

            if (!fs.existsSync(imagePath)) {
                throw new Error('Output image file not created');
            }

            const imageBuffer = fs.readFileSync(imagePath);
            await sock.sendMessage(chatId, {
                image: imageBuffer,
                caption: '✨ Sticker converted to image',
                mimetype: 'image/png',
            }, { quoted: waMessage });

            this._safeUnlink(stickerPath);
            this._safeUnlink(imagePath);
        } catch (error) {
            logger.error('ToImage handler error:', error);
            await sock.sendMessage(chatId, {
                text: '⚠️ Failed to convert sticker.',
            });
        }
    }

    /**
     * Generate animated RGB/rainbow text sticker
     */
    async handleRgbSticker(sock, chatId, args, originalMsg = null) {
        let text = args.join(' ').replace(/^["']|["']$/g, '').trim();

        // If no args, try to get text from the replied/quoted message
        if (!text && originalMsg) {
            const quotedMsg = originalMsg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            if (quotedMsg) {
                text = getTextFromWAMessage(quotedMsg).trim();
            }
        }

        if (!text) {
            await sock.sendMessage(chatId, {
                text: '━━━━━━━━━━━━━━━━━━━━━━━━━━━\n'
                    + '🌈 *RGB STICKER MAKER*\n'
                    + '━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n'
                    + '*Usage:*\n'
                    + '• `/rgb Hello World` — type your text\n'
                    + '• Reply to any message with `/rgb` — uses that message\'s text\n\n'
                    + '*Examples:*\n'
                    + '• `/rgb Sassy Bot`\n'
                    + '• `/rgb GG EZ`\n'
                    + '• `/rgb you 👍` — emoji blink too\n\n'
                    + '💡 _Reply to any message with `/rgb` to convert it!_',
            }, { quoted: originalMsg || undefined });
            return;
        }

        const processingMsg = await sock.sendMessage(chatId, {
            text: '🎨 _Generating RGB sticker..._',
        }, { quoted: originalMsg || undefined });

        const frameFiles = [];
        let outputPath = null;
        let concatFile = null;

        try {
            const { createCanvas, GlobalFonts } = await import('@napi-rs/canvas');

            // Register bundled font for cross-platform compatibility
            let fontFamily = 'sans-serif';
            try {
                if (fs.existsSync(BUNDLED_FONT_PATH)) {
                    GlobalFonts.registerFromPath(BUNDLED_FONT_PATH, 'RobotoBold');
                    // Bundled emoji font (tested, covers all WhatsApp emoji) so the
                    // sticker does not depend on the OS emoji package version
                    if (fs.existsSync(BUNDLED_EMOJI_FONT_PATH)) {
                        GlobalFonts.registerFromPath(BUNDLED_EMOJI_FONT_PATH, 'Noto Color Emoji');
                    }
                    // Also load system fonts as a fallback for any glyph the bundle lacks
                    GlobalFonts.loadSystemFonts();
                    fontFamily = 'RobotoBold';
                    logger.info('RGB sticker using bundled Roboto font');
                } else {
                    // Fallback to system fonts
                    GlobalFonts.loadSystemFonts();
                    fontFamily = 'Arial, DejaVu Sans, Liberation Sans, sans-serif';
                    logger.warn('Bundled font not found, using system fonts');
                }
            } catch (e) {
                logger.warn(`Font loading failed: ${e.message}, using fallback`);
                fontFamily = 'sans-serif';
            }

            const SIZE = 512;

            const COLORS = [
                '#FF0000', '#FF4500', '#FF8C00', '#FFD700',
                '#00FF00', '#00FFCD', '#00FFFF', '#0080FF',
                '#8B00FF', '#FF00FF', '#FF1493', '#FF6347',
            ];

            // Draw each frame
            for (let i = 0; i < COLORS.length; i++) {
                const canvas = createCanvas(SIZE, SIZE);
                const ctx = canvas.getContext('2d');

                // Transparent background
                ctx.clearRect(0, 0, SIZE, SIZE);

                const color = COLORS[i];

                // Dynamic font size: emoji-only text scales by emoji count —
                // one emoji fills the sticker, two or three share the width
                const EMOJI_SEQ_RE = /\p{Extended_Pictographic}(?:\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F)?)*/gu;
                const emojiList = text.match(EMOJI_SEQ_RE) || [];
                const nonEmoji = text.replace(EMOJI_SEQ_RE, '').replace(/\s+/g, '');
                let fontSize;
                if (nonEmoji.length === 0 && emojiList.length > 0) {
                    fontSize = emojiList.length === 1 ? 360
                        : emojiList.length === 2 ? 220
                        : emojiList.length === 3 ? 150
                        : emojiList.length === 4 ? 110
                        : 88;
                } else {
                    fontSize = text.length <= 4 ? 130
                        : text.length <= 6 ? 110
                        : text.length <= 10 ? 88
                        : text.length <= 16 ? 70
                        : text.length <= 25 ? 54
                        : text.length <= 40 ? 42
                        : 32;
                }

                // Use registered font; fall back to Noto Color Emoji so a lone emoji renders
                ctx.font = `${fontSize}px ${fontFamily}, "Noto Color Emoji", sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';

                // No glow — clean solid color fill
                ctx.shadowColor = 'transparent';
                ctx.shadowBlur = 0;
                ctx.fillStyle = color;

                // Word-wrap if needed
                const maxWidth = SIZE - 40;
                const words = text.split(' ');
                const lines = [];
                let cur = '';
                for (const word of words) {
                    const test = cur ? `${cur} ${word}` : word;
                    if (ctx.measureText(test).width > maxWidth && cur) {
                        lines.push(cur);
                        cur = word;
                    } else {
                        cur = test;
                    }
                }
                lines.push(cur);

                const lineH = fontSize * 1.35;
                const startY = SIZE / 2 - ((lines.length - 1) * lineH) / 2;
                for (let j = 0; j < lines.length; j++) {
                    ctx.fillText(lines[j], SIZE / 2, startY + j * lineH);
                }

                // Recolor everything (words + emoji) to this frame's hue,
                // keeping each pixel's own brightness so emoji keep their detail
                // (eyes, mouth, shading) instead of becoming a solid silhouette.
                // 'hue' alone would also paint the transparent background, so
                // mask it back to the original content shape afterwards.
                const copy = createCanvas(SIZE, SIZE);
                copy.getContext('2d').drawImage(canvas, 0, 0);
                ctx.globalCompositeOperation = 'hue';
                ctx.fillStyle = color;
                ctx.fillRect(0, 0, SIZE, SIZE);
                ctx.globalCompositeOperation = 'destination-in';
                ctx.drawImage(copy, 0, 0);
                ctx.globalCompositeOperation = 'source-over';

                const framePath = this._generateTempFileName('_rgb.png');
                fs.writeFileSync(framePath, canvas.toBuffer('image/png'));
                frameFiles.push(framePath);
            }

            // Write ffmpeg concat list (each frame shown for 0.1s → ~10fps)
            concatFile = this._generateTempFileName('.txt');
            const concatContent = frameFiles
                .map(f => `file '${f.replace(/\\/g, '/')}'\nduration 0.10`)
                .join('\n');
            fs.writeFileSync(concatFile, concatContent);

            outputPath = this._generateTempFileName('.webp');

            // Combine frames → animated WebP
            const ffmpeg = await getFfmpeg();
            await new Promise((resolve, reject) => {
                ffmpeg()
                    .input(concatFile)
                    .inputOptions(['-f', 'concat', '-safe', '0'])
                    .outputOptions([
                        '-vcodec', 'libwebp',
                        '-vf', 'scale=512:512',
                        '-loop', '0',
                        '-preset', 'default',
                        '-pix_fmt', 'yuva420p',
                        '-an',
                        '-vsync', '0',
                    ])
                    .output(outputPath)
                    .on('end', resolve)
                    .on('error', reject)
                    .run();
            });

            // Read WebP buffer and inject metadata via Exif
            let buffer = fs.readFileSync(outputPath);
            try {
                const StickerExif = await getStickerExif();
                const exif = new StickerExif(stickerExifMetadata(this.defaultPack, this.defaultAuthor));
                buffer = await exif.add(buffer);
            } catch (metaErr) {
                logger.warn(`RGB sticker metadata injection failed: ${metaErr.message}`);
            }
            try { await sock.sendMessage(chatId, { delete: processingMsg.key }); } catch {}
            await sock.sendMessage(chatId, { sticker: buffer }, { quoted: originalMsg || undefined });
            logger.info(`🌈 RGB sticker created for "${text}" in ${chatId}`);

        } catch (err) {
            logger.error('RGB sticker error:', err?.message || err);
            try { await sock.sendMessage(chatId, { delete: processingMsg.key }); } catch {}
            await sock.sendMessage(chatId, {
                text: '❌ Failed to generate RGB sticker. Try again!',
            }, { quoted: originalMsg || undefined });
        } finally {
            frameFiles.forEach(f => this._safeUnlink(f));
            if (outputPath) this._safeUnlink(outputPath);
            if (concatFile) this._safeUnlink(concatFile);
        }
    }
}

export default StickerController;
