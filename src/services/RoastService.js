/**
 * /roast — AI resume roast for students.
 *
 * Member sends a resume PDF/DOCX/TXT (attached, or quoted after /roast) and the
 * bot replies with a funny-but-usable roast: an ATS-style score, formatting and
 * impact-verb feedback, and a concrete fix list — all from the same multi-
 * provider LLM router as the resume tailor (gemini → groq → nvidia →
 * openrouter), so one provider's rate limit never kills the feature.
 *
 * Anti-abuse: per-phone daily limit (IST day) stored in Mongo.
 */

import { logger } from '../utils/logger.js';
import { config } from '../config/config.js';
import { extractResumeText } from '../utils/resumeTextExtract.js';
import { extractPhoneNumber } from '../utils/permissions.js';
import { getTodayDateStrIST } from '../utils/dateIST.js';
import AssistLlmRouter from './AssistLlmRouter.js';

const MAX_PDF_BYTES = 8 * 1024 * 1024;
// Improvement loop: keep re-roasting the fixed resume till it scores above this.
const TARGET_SCORE = 85;
// First roast + up to 5 improvement rounds per IST day (the fresh-roast daily
// limit still guards brand-new roasts — see roastText).
const MAX_ROASTS_PER_DAY = 6;
// Previous resume text kept for comparison (the new one is sent in full).
const PREV_RESUME_CHARS = 4000;

const SYSTEM_PROMPT = [
    'You are "Roast Master", a senior technical recruiter who reviews resumes of Indian college students.',
    'Your roasts are funny and a little savage but ALWAYS useful — every joke must be attached to a concrete fix.',
    'Never invent facts about the candidate; comment only on what is in the resume text.',
    'Keep the whole reply under 2200 characters so it fits one WhatsApp message.',
    'Format your reply EXACTLY like this (WhatsApp markdown, *bold*, _italic_):',
    '🔥 *ROAST SCORE: <0-100>/100* — <one-line verdict with a joke>',
    '',
    '*What works*',
    '- <1-2 short bullets, may be absent if truly nothing does>',
    '',
    '*Getting roasted*',
    '- <3-5 bullets: the funniest real problems — vague bullets, filler skills, formatting, typos>',
    '',
    '*Fix list (do these)*',
    '1. <highest-impact fix>',
    '2. <second fix>',
    '3. <third fix>',
    '',
    '_Verdict:_ <one funny closing line + one encouraging line>',
].join('\n');

function userBlock(resumeText, displayName, prev = null) {
    const trimmed = String(resumeText || '').slice(0, 24_000);
    const roastBlock = [
        `Roast this resume. The candidate's name (if present) is "${displayName || 'unknown'}".`,
        'Score honestly: 90+ means recruiter-ready, 60-75 is a typical student resume, below 40 needs a rewrite.',
        'If the text looks like it is not a resume at all, say so in the verdict line and score it 0-10.',
        '',
        '--- RESUME TEXT START ---',
        trimmed,
        '--- RESUME TEXT END ---',
    ];
    if (!prev) return roastBlock.join('\n');
    // Improvement round: compare against the previous version, don't start over.
    return [
        `This is an IMPROVED version of the same resume — the candidate fixed things after your last roast (previous score ${prev.score}/100).`,
        'If this is clearly a different resume, say so in one line and roast it fresh.',
        'Otherwise compare it with the previous version and score the NEW version honestly:',
        '',
        '*What changed* (insert this section right after the score line):',
        '- ✅ Fixed: <each fix from the previous fix list that is actually done now>',
        '- ❌ Still broken: <each previous fix that is still not done>',
        '',
        'The new score must reflect real improvement — do not inflate it. 85+ means recruiter-ready.',
        '',
        '--- PREVIOUS ROAST (score + fix list) ---',
        String(prev.roast_text || '').slice(0, 2000),
        '--- PREVIOUS RESUME TEXT (excerpt) ---',
        String(prev.resume_text || '').slice(0, PREV_RESUME_CHARS),
        '',
        ...roastBlock,
    ].join('\n');
}

/** Parse the LLM reply into { score, body } so the footer can append provider info. */
export function parseRoastOutput(text) {
    const raw = String(text || '').trim();
    const m = /ROAST SCORE:\s*(\d{1,3})\s*\/\s*100/i.exec(raw);
    const score = m ? Math.max(0, Math.min(100, Number(m[1]))) : null;
    return { score, body: raw };
}

export default class RoastService {
    constructor({ mongoDb, cfg = config } = {}) {
        this.cfg = cfg;
        this.llm = new AssistLlmRouter(cfg);
        this.mongoDb = mongoDb || null;
        this.col = null;
    }

    async init() {
        if (!this.mongoDb) return;
        this.col = this.mongoDb.collection('resume_roasts');
        await this.col.createIndex(
            { phone: 1, day: 1 },
            { name: 'roast_phone_day' }
        );
        await this.col.createIndex(
            { created_at: 1 },
            { name: 'roast_created_at', expireAfterSeconds: 60 * 60 * 24 * 45 }
        );
        logger.info('Roast service ready');
    }

    isConfigured() {
        return this.cfg.ROAST_ENABLED !== false && this.llm.isConfigured();
    }

    /** @returns {Promise<{ used: number, limit: number }>} */
    async usageToday(phone) {
        const limit = Math.max(1, Number(this.cfg.ROAST_DAILY_LIMIT) || 2);
        if (!this.col) return { used: 0, limit };
        const day = getTodayDateStrIST();
        const used = await this.col.countDocuments({ phone: String(phone), day });
        return { used, limit };
    }

    /**
     * Full pipeline: download → extract → daily-limit → LLM roast.
     * Throws Error with a user-friendly message on any expected failure.
     * @returns {Promise<{ text: string, score: number|null, provider: string, model: string }>}
     */
    async roastDocument({ sock, waMessage, senderJid, displayName = '', bypassLimit = false }) {
        let buffer, fileName, mimetype;
        try {
            const { downloadWaDocument } = await import('../utils/waDocument.js');
            const dl = await downloadWaDocument(sock, waMessage);
            buffer = dl.buffer;
            fileName = dl.fileName;
            mimetype = dl.mimetype;
        } catch (err) {
            // Download failures are NOT LLM problems — keep the message actionable.
            const raw = String(err?.message || err);
            let tip = raw;
            if (/no document found/i.test(raw)) {
                tip =
                    'No resume file on that message. Send a PDF/DOCX with `/roast` as the caption, or reply to the file with `/roast`.';
            } else if (/media unavailable|not a media message|no media/i.test(raw)) {
                tip =
                    'WhatsApp did not give us the file bytes (common when *replying* to an old PDF). Re-send the resume *with* `/roast` in the caption.';
            } else if (/timed? ?out/i.test(raw)) {
                tip = 'Download timed out — try again with a smaller PDF (under 8 MB).';
            } else {
                tip = `Could not download the file: ${raw}`;
            }
            const e = new Error(tip);
            e.userFriendly = true;
            throw e;
        }
        if (buffer.length > MAX_PDF_BYTES) {
            const err = new Error('File too big (max 8 MB). Export a lighter PDF.');
            err.userFriendly = true;
            throw err;
        }

        let extracted;
        try {
            extracted = await extractResumeText(buffer, { fileName, mimetype });
        } catch (err) {
            const e = new Error(`Could not read that file: ${err.message}`);
            e.userFriendly = true;
            throw e;
        }

        return this.roastText({
            resumeText: extracted.text,
            senderJid,
            displayName,
            bypassLimit,
        });
    }

    /** Latest roast this phone got today (IST), or null. */
    async lastRoastToday(phone) {
        if (!this.col) return null;
        return this.col.findOne(
            { phone: String(phone), day: getTodayDateStrIST() },
            { sort: { created_at: -1 } }
        );
    }

    /** Daily-limit + LLM roast for already-extracted resume text. */
    async roastText({ resumeText, senderJid, displayName = '', bypassLimit = false }) {
        if (!this.isConfigured()) {
            const err = new Error('Roast is offline — no LLM key configured. Tell the bot owner.');
            err.userFriendly = true;
            throw err;
        }

        const phone = extractPhoneNumber(senderJid) || senderJid;
        // Improvement loop: a previous roast that hasn't crossed 85 yet means
        // this PDF is the fixed version — compare it instead of starting over.
        const last = await this.lastRoastToday(phone);
        const isFollowUp = !!last && Number.isFinite(last.score) && last.score <= TARGET_SCORE;
        if (!bypassLimit) {
            const { used, limit } = await this.usageToday(phone);
            if (isFollowUp) {
                // Follow-ups don't eat the fresh-roast quota (that's what the
                // loop needs), but the day still caps so one user can't spam.
                if (used >= MAX_ROASTS_PER_DAY) {
                    const err = new Error(`That's ${MAX_ROASTS_PER_DAY} roasts today — take the fix list, polish the resume, and come back tomorrow. The 85 will wait. 😄`);
                    err.userFriendly = true;
                    throw err;
                }
            } else if (used >= limit) {
                const err = new Error(`Daily roast limit reached (${used}/${limit}). Come back tomorrow — your resume is not going anywhere. 😄`);
                err.userFriendly = true;
                throw err;
            }
        }

        const { text, provider, model } = await this.llm.completeChat({
            systemPrompt: SYSTEM_PROMPT,
            history: [],
            userBlock: userBlock(resumeText, displayName, isFollowUp ? last : null),
            maxTokens: 1400,
            temperature: 0.85,
            maxChars: 2400,
        });

        const { score, body } = parseRoastOutput(text);

        // Log after success only — failed attempts do not consume the quota.
        await this._log({
            phone,
            chatJid: senderJid,
            score,
            provider,
            model,
            chars: String(resumeText).length,
            resumeText,
            roastText: body,
            prevScore: isFollowUp ? last.score : null,
        });

        return { text: body, score, provider, model, prevScore: isFollowUp ? last.score : null, isFollowUp };
    }

    async _log({ phone, chatJid, score, provider, model, chars, resumeText = '', roastText = '', prevScore = null }) {
        try {
            if (!this.col) return;
            await this.col.insertOne({
                phone: String(phone),
                chat_jid: chatJid,
                day: getTodayDateStrIST(),
                score: Number.isFinite(score) ? score : null,
                provider,
                model,
                resume_chars: chars,
                // Kept so the next roast can compare the improved version
                // against this one (45-day TTL on the collection).
                resume_text: String(resumeText).slice(0, 6000),
                roast_text: String(roastText).slice(0, 2400),
                prev_score: Number.isFinite(prevScore) ? prevScore : null,
                created_at: new Date(),
            });
        } catch (err) {
            logger.warn(`Roast log failed: ${err.message}`);
        }
    }
}
