/**
 * Interview Q poll-vote helpers: decrypt, map A–D, weekly leaderboard.
 */

import { createHash } from 'crypto';
import { decryptPollVote, getKeyAuthor, jidNormalizedUser } from 'baileys';

const LETTERS = ['A', 'B', 'C', 'D'];

export function sha256Hex(text) {
    return createHash('sha256').update(Buffer.from(String(text || ''), 'utf8')).digest().toString();
}

/** Map poll option display strings → A/B/C/D via the same hash Baileys uses. */
export function buildOptionLetterMap(optionNames) {
    const map = new Map();
    (optionNames || []).slice(0, 4).forEach((name, i) => {
        map.set(sha256Hex(name), LETTERS[i]);
    });
    return map;
}

/**
 * Try LID/PN JID combos until AES-GCM decrypt succeeds (Baileys poll vote quirk).
 * @returns {import('baileys').proto.Message.IPollVoteMessage | null}
 */
export function decryptInterviewPollVote({
    voteEnc,
    pollEncKey,
    pollMsgId,
    pollCreatorJids = [],
    voterJids = [],
}) {
    if (!voteEnc?.encPayload || !voteEnc?.encIv || !pollEncKey || !pollMsgId) return null;
    const creators = [...new Set(pollCreatorJids.filter(Boolean).map((j) => jidNormalizedUser(j) || j))];
    const voters = [...new Set(voterJids.filter(Boolean).map((j) => jidNormalizedUser(j) || j))];
    for (const pollCreatorJid of creators) {
        for (const voterJid of voters) {
            try {
                return decryptPollVote(
                    { encPayload: voteEnc.encPayload, encIv: voteEnc.encIv },
                    { pollCreatorJid, pollMsgId, pollEncKey, voterJid }
                );
            } catch {
                /* try next combo */
            }
        }
    }
    return null;
}

/** First selected option letter (A–D) from a decrypted poll vote. */
export function selectedOptionLetter(voteMsg, optionNames) {
    const map = buildOptionLetterMap(optionNames);
    const selected = voteMsg?.selectedOptions || [];
    for (const opt of selected) {
        // Same encoding Baileys getAggregateVotesInPollMessage uses (Buffer#toString).
        const hash = Buffer.from(opt).toString();
        const letter = map.get(hash);
        if (letter) return letter;
    }
    return null;
}

export function voterCandidatesFromMsg(msg, meId) {
    const me = jidNormalizedUser(meId) || meId;
    const author = getKeyAuthor(msg?.key, me);
    const out = [author];
    if (msg?.key?.participant) out.push(jidNormalizedUser(msg.key.participant) || msg.key.participant);
    if (msg?.key?.remoteJid && !String(msg.key.remoteJid).endsWith('@g.us')) {
        out.push(jidNormalizedUser(msg.key.remoteJid) || msg.key.remoteJid);
    }
    return [...new Set(out.filter(Boolean))];
}

const TITLES = [
    { min: 140, name: 'GURU' },
    { min: 80, name: 'EXPERT' },
    { min: 30, name: 'HELPER' },
    { min: 0, name: 'NEWBIE' },
];
const LEVEL_XP = [0, 20, 40, 70, 100, 140, 180, 230];

export function titleForXp(xp) {
    return TITLES.find((t) => xp >= t.min).name;
}

export function levelForXp(xp) {
    let level = 1;
    LEVEL_XP.forEach((min, i) => { if (xp >= min) level = i + 1; });
    return level;
}

function progressBar(level) {
    const filled = Math.min(level, 8);
    return '▰'.repeat(filled) + '▱'.repeat(8 - filled);
}

function nextTitle(xp) {
    return [...TITLES].reverse().find((t) => xp < t.min) || null;
}

/**
 * Build ranked weekly standings from question docs that carry `votes[]`.
 * XP: correct +10, first correct vote (speed) +5, streak day beyond
 * the first +5, Daily Star day (3+ correct same IST day) +20.
 * @param {object[]} docs
 * @param {{ nowMs?: number, timezone?: string }} [opts]
 */
export function buildWeeklyLeaderboard(docs, opts = {}) {
    const tz = opts.timezone || 'Asia/Kolkata';
    const nowMs = opts.nowMs || Date.now();
    const todayKey = istDayKey(nowMs, tz);
    let todayTotal = 0;
    /** @type {Map<string, object>} */
    const byKey = new Map();

    for (const doc of docs || []) {
        if (!doc || doc.type === 'Weekly Summary') continue;
        const correct = String(doc.correct_option || '').toUpperCase();
        if (!correct || !LETTERS.includes(correct)) continue;
        const dayKey = istDayKey(doc.question_posted_at || doc.created_at, tz);
        if (dayKey === todayKey) todayTotal += 1;

        const votes = doc.votes || [];
        // Speed bonus: earliest timestamped correct vote only.
        let speedKey = '';
        let speedAt = Infinity;
        for (const vote of votes) {
            if (String(vote.option || '').toUpperCase() !== correct) continue;
            const at = vote.voted_at ? new Date(vote.voted_at).getTime() : NaN;
            if (Number.isFinite(at) && at < speedAt) {
                speedAt = at;
                speedKey = String(vote.voter_phone || vote.voter_jid || '').trim();
            }
        }

        for (const vote of votes) {
            const key = String(vote.voter_phone || vote.voter_jid || '').trim();
            if (!key) continue;
            let row = byKey.get(key);
            if (!row) {
                row = {
                    key,
                    name: String(vote.voter_name || 'Member').slice(0, 32),
                    phone: String(vote.voter_phone || ''),
                    correct: 0,
                    attempted: 0,
                    speedBonus: 0,
                    todayCorrect: 0,
                    correctDays: new Set(),
                    correctByDay: new Map(),
                };
                byKey.set(key, row);
            }
            if (vote.voter_name) row.name = String(vote.voter_name).slice(0, 32);
            row.attempted += 1;
            if (String(vote.option || '').toUpperCase() === correct) {
                row.correct += 1;
                if (key === speedKey) row.speedBonus += 1;
                if (dayKey) {
                    row.correctDays.add(dayKey);
                    row.correctByDay.set(dayKey, (row.correctByDay.get(dayKey) || 0) + 1);
                    if (dayKey === todayKey) row.todayCorrect += 1;
                }
            }
        }
    }

    const rows = [...byKey.values()].map((r) => {
        const streak = computeStreak(r.correctDays, nowMs, tz);
        const dailyStars = [...r.correctByDay.values()].filter((n) => n >= 3).length;
        const xp = r.correct * 10
            + r.speedBonus * 5
            + Math.max(0, streak - 1) * 5
            + dailyStars * 20;
        return {
            name: r.name,
            phone: r.phone,
            correct: r.correct,
            attempted: r.attempted,
            accuracy: r.attempted ? r.correct / r.attempted : 0,
            streak,
            speedBonus: r.speedBonus,
            dailyStars,
            todayCorrect: r.todayCorrect,
            todayTotal,
            xp,
            title: titleForXp(xp),
            level: levelForXp(xp),
        };
    });

    rows.sort(
        (a, b) =>
            b.xp - a.xp ||
            b.correct - a.correct ||
            b.accuracy - a.accuracy ||
            b.streak - a.streak ||
            b.attempted - a.attempted ||
            a.name.localeCompare(b.name)
    );
    return rows;
}

function samePerson(rowPhone, callerPhone) {
    const a = String(rowPhone || '').replace(/\D/g, '');
    const b = String(callerPhone || '').replace(/\D/g, '');
    if (!a || !b) return false;
    return a === b || a.slice(-10) === b.slice(-10);
}

export function formatWeeklyLeaderboard(rows, { weekLabel = '', limit = 10, callerPhone = '', todayTotal = null } = {}) {
    let text = '╭━━━━━━━━━━━━━━╮\n';
    text += '🏆 *INTERVIEW CHAMPIONS*\n';
    text += '╰━━━━━━━━━━━━━━╯\n';
    if (weekLabel) text += `_${weekLabel}_\n`;
    text += '\n';

    const all = (rows || []).filter((r) => r.attempted > 0);
    const list = all.slice(0, limit);
    if (!list.length) {
        text += '_No poll votes this week yet — answer the next MCQ!_\n';
    } else {
        const medals = ['👑', '🥈', '🥉'];
        list.forEach((r, i) => {
            const xp = r.xp ?? r.correct * 10;
            const title = r.title || titleForXp(xp);
            const level = r.level || levelForXp(xp);
            if (i < 3) {
                text += `${medals[i]} *${r.name}* · ${title}\n`;
                text += `Level ${level} ${progressBar(level)} ${xp} XP\n`;
                text += `✅ ${r.correct}/${r.attempted} sahi`;
                if (r.streak > 1) text += ` · 🔥 ${r.streak} din streak`;
                if (r.speedBonus) text += ` · ⚡ ${r.speedBonus} speed bonus`;
                text += '\n\n';
            } else {
                text += `${i + 1}. *${r.name}* · ${title} · Level ${level} · ${xp} XP · ✅ ${r.correct}/${r.attempted}\n`;
            }
        });
        if (all.length > limit) text += `\n_…and ${all.length - limit} more_\n`;
    }

    if (callerPhone) {
        const idx = all.findIndex((r) => samePerson(r.phone, callerPhone));
        const me = idx >= 0 ? all[idx] : null;
        const xp = me?.xp ?? 0;
        const title = me?.title || titleForXp(xp);
        const level = me?.level || levelForXp(xp);
        const next = nextTitle(xp);
        const total = todayTotal ?? me?.todayTotal ?? all[0]?.todayTotal ?? 0;
        const today = me?.todayCorrect ?? 0;
        text += '╭━━━━━━━━━━━━━━╮\n';
        text += `👤 *Tum* · Rank ${idx >= 0 ? idx + 1 : '—'} · ${title[0]}${title.slice(1).toLowerCase()}\n`;
        text += `Level ${level} ${progressBar(level)} ${xp} XP\n`;
        text += next
            ? `🎯 ${next.name[0]}${next.name.slice(1).toLowerCase()} ke liye ${next.min - xp} XP aur\n`
            : '🎯 Guru title unlock hai 👑\n';
        if (total > 0) {
            text += today >= 3
                ? `📅 Aaj ${today}/${total} sahi · Daily Star mil gaya ⭐\n`
                : `📅 Aaj ${today}/${total} sahi, ${3 - today} aur to Daily Star ⭐\n`;
        }
        text += '╰━━━━━━━━━━━━━━╯\n';
    }
    return text;
}

function istDayKey(ts, tz) {
    if (!ts) return '';
    const d = ts instanceof Date ? ts : new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(d);
}

/** Consecutive IST days (ending today or yesterday) with ≥1 correct vote. */
export function computeStreak(correctDaysSet, nowMs, tz = 'Asia/Kolkata') {
    const days = correctDaysSet instanceof Set ? correctDaysSet : new Set(correctDaysSet || []);
    if (!days.size) return 0;
    let streak = 0;
    let cursor = new Date(nowMs);
    // Allow streak to still count if they haven't played "today" yet (use yesterday as tip).
    const today = istDayKey(cursor, tz);
    if (!days.has(today)) {
        cursor = new Date(cursor.getTime() - 24 * 60 * 60 * 1000);
    }
    for (let i = 0; i < 60; i++) {
        const key = istDayKey(cursor, tz);
        if (!days.has(key)) break;
        streak += 1;
        cursor = new Date(cursor.getTime() - 24 * 60 * 60 * 1000);
    }
    return streak;
}
