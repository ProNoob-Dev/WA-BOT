/**
 * Self-check for /roast (AI resume roast).
 *
 * Exercises the REAL RoastService + handler code with fakes only at the
 * boundaries (Mongo collection, LLM router, WhatsApp send).
 *
 * Run: node scripts/check-roast.js
 */
import assert from 'node:assert/strict';
process.on('unhandledRejection', (e) => {
    console.error('✖ unhandled rejection:', e?.message || e);
    process.exit(1);
});
import RoastService, { parseRoastOutput } from '../src/services/RoastService.js';
import { handleRoast } from '../src/controllers/handlers/roastBirthdayHandlers.js';
import { getTodayDateStrIST } from '../src/utils/dateIST.js';

// ── in-memory Mongo shim ────────────────────────────────────────────────────
function makeDb() {
    const collections = new Map();
    const get = (name) => {
        if (!collections.has(name)) {
            const docs = [];
            collections.set(name, {
                docs,
                async createIndex() {},
                async countDocuments(filter = {}) {
                    return docs.filter((d) =>
                        Object.entries(filter).every(([k, v]) => d[k] === v)
                    ).length;
                },
                async insertOne(doc) {
                    docs.push({ ...doc, _id: `id-${docs.length + 1}` });
                    return { insertedId: docs.length };
                },
                async findOne(filter = {}, options = {}) {
                    const rows = docs.filter((d) =>
                        Object.entries(filter).every(([k, v]) => d[k] === v)
                    );
                    if (options.sort) {
                        const [[key, dir]] = Object.entries(options.sort);
                        const num = (d) => Number(String(d._id || '').split('-')[1]) || 0;
                        rows.sort((a, b) => {
                            if (a[key] < b[key]) return -dir;
                            if (a[key] > b[key]) return dir;
                            // Same timestamp: later insert is newer.
                            return (num(b) - num(a)) * -dir;
                        });
                    }
                    return rows[0] || null;
                },
            });
        }
        return collections.get(name);
    };
    return { collection: (name) => get(name) };
}

// ── fakes ───────────────────────────────────────────────────────────────────
const fakeRoast = (score) => [
    `🔥 *ROAST SCORE: ${score}/100* — this resume needs a fire extinguisher.`,
    '',
    '*What works*',
    '- It exists.',
    '',
    '*Getting roasted*',
    '- "Worked on project X" — did you? Or did X work on you?',
    '',
    '*Fix list (do these)*',
    '1. Quantify everything.',
    '2. Kill "hardworking".',
    '',
    `_Verdict:_ brutal, but fixable — go get that ${score} to 85.`,
].join('\n');

const FAKE_ROAST = fakeRoast(42);

const llm = {
    isConfigured: () => true,
    calls: 0,
    async completeChat() {
        this.calls += 1;
        return { text: FAKE_ROAST, provider: 'fake', model: 'roast-1' };
    },
};

const service = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: true, ROAST_DAILY_LIMIT: 2 } });
service.llm = llm;
await service.init();

const JID = '919999000001@s.whatsapp.net';

// ── 1) parseRoastOutput ─────────────────────────────────────────────────────
{
    const { score } = parseRoastOutput(FAKE_ROAST);
    assert.equal(score, 42);
    assert.equal(parseRoastOutput('no score here').score, null);
    assert.equal(parseRoastOutput('ROAST SCORE: 999/100').score, 100); // clamped
    console.log('✅ parseRoastOutput extracts + clamps score');
}

// ── 2) roastText happy path + logging ───────────────────────────────────────
{
    const out = await service.roastText({ resumeText: 'A. B. C. skills etc.', senderJid: JID, displayName: 'Test' });
    assert.match(out.text, /ROAST SCORE: 42\/100/);
    assert.equal(out.provider, 'fake');
    const usage = await service.usageToday('919999000001');
    assert.equal(usage.used, 1);
    assert.equal(usage.limit, 2);
    console.log('✅ roastText returns LLM card and logs usage');
}

// ── 3) fresh-roast daily limit still enforced ──────────────────────────────
// Score 90 on purpose: the loop closes above 85, so every roast here is a
// fresh one and the 2/day limit must bite.
{
    const fake90 = {
        isConfigured: () => true,
        calls: 0,
        async completeChat() {
            this.calls += 1;
            return { text: fakeRoast(90), provider: 'fake', model: 'roast-1' };
        },
    };
    const svc = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: true, ROAST_DAILY_LIMIT: 2 } });
    svc.llm = fake90;
    await svc.init();
    await svc.roastText({ resumeText: 'first roast today', senderJid: JID });
    await svc.roastText({ resumeText: 'second roast today', senderJid: JID });
    await assert.rejects(
        () => svc.roastText({ resumeText: 'third roast today', senderJid: JID }),
        /Daily roast limit reached \(2\/2\)/
    );
    assert.equal(fake90.calls, 2, 'LLM must not be called once the limit is hit');
    console.log('✅ fresh-roast daily limit enforced without burning LLM calls');

    // owner bypass: limit already exhausted, bypassLimit still roasts
    const out = await svc.roastText({ resumeText: 'owner roast', senderJid: JID, bypassLimit: true });
    assert.match(out.text, /ROAST SCORE: 90\/100/);
    assert.equal(fake90.calls, 3, 'bypass must reach the LLM despite a full quota');
    console.log('✅ owner bypass roasts unlimited (limit already exhausted)');
}

// ── 4) improvement loop: follow-ups compare, run past the fresh limit, cap at 6 ──
{
    const seenBlocks = [];
    const fake42 = {
        isConfigured: () => true,
        calls: 0,
        async completeChat({ userBlock }) {
            this.calls += 1;
            seenBlocks.push(userBlock);
            return { text: FAKE_ROAST, provider: 'fake', model: 'roast-1' };
        },
    };
    const svc = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: true, ROAST_DAILY_LIMIT: 2 } });
    svc.llm = fake42;
    await svc.init();
    const r1 = await svc.roastText({ resumeText: 'resume v1', senderJid: JID });
    assert.equal(r1.isFollowUp, false);
    assert.equal(r1.prevScore, null);
    const r2 = await svc.roastText({ resumeText: 'resume v2 improved', senderJid: JID });
    assert.equal(r2.isFollowUp, true);
    assert.equal(r2.prevScore, 42);
    assert.equal(r2.score, 42);
    assert.match(seenBlocks[1], /IMPROVED/);
    assert.match(seenBlocks[1], /42\/100/);
    assert.match(seenBlocks[1], /What changed/);
    // rounds 3–6 still allowed despite the 2/day fresh limit
    await svc.roastText({ resumeText: 'v3', senderJid: JID });
    await svc.roastText({ resumeText: 'v4', senderJid: JID });
    await svc.roastText({ resumeText: 'v5', senderJid: JID });
    await svc.roastText({ resumeText: 'v6', senderJid: JID });
    await assert.rejects(
        () => svc.roastText({ resumeText: 'v7', senderJid: JID }),
        /6 roasts today/
    );
    assert.equal(fake42.calls, 6, 'only 6 LLM calls before the session cap');
    console.log('✅ improvement loop compares, runs past the fresh limit, caps at 6/day');
}

// ── 5) crossing 85 closes the loop — the next roast is fresh again ─────────
{
    const texts = [FAKE_ROAST, fakeRoast(88)]; // 42, then 88
    const fake = {
        isConfigured: () => true,
        calls: 0,
        async completeChat() {
            const t = texts[Math.min(this.calls, texts.length - 1)];
            this.calls += 1;
            return { text: t, provider: 'fake', model: 'roast-1' };
        },
    };
    const svc = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: true, ROAST_DAILY_LIMIT: 2 } });
    svc.llm = fake;
    await svc.init();
    const r1 = await svc.roastText({ resumeText: 'v1', senderJid: JID });
    assert.equal(r1.score, 42);
    const r2 = await svc.roastText({ resumeText: 'v2', senderJid: JID });
    assert.equal(r2.isFollowUp, true);
    assert.equal(r2.prevScore, 42);
    assert.equal(r2.score, 88);
    // loop closed (88 > 85): the next one is a fresh roast, so the 2/day limit bites
    await assert.rejects(
        () => svc.roastText({ resumeText: 'v3', senderJid: JID }),
        /Daily roast limit reached \(2\/2\)/
    );
    console.log('✅ crossing 85 closes the loop; next roast is fresh and limited');
}

// ── 6) failed LLM attempts do not consume quota ─────────────────────────────
{
    const svc2 = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: true, ROAST_DAILY_LIMIT: 1 } });
    svc2.llm = {
        isConfigured: () => true,
        async completeChat() {
            throw new Error('all providers rate-limited');
        },
    };
    await svc2.init();
    await assert.rejects(() => svc2.roastText({ resumeText: 'boom', senderJid: JID }), /rate-limited/);
    const usage = await svc2.usageToday('919999000001');
    assert.equal(usage.used, 0, 'failures must not count toward the limit');
    console.log('✅ failed roasts do not consume the daily quota');
}

// ── 7) handler: no document → usage text, no LLM call ───────────────────────
{
    const sent = [];
    const sock = { sendMessage: async (jid, content) => { sent.push(content); return { key: { id: 'k1' } }; } };
    const before = llm.calls;
    await handleRoast({
        sock,
        chatId: '919999000001@s.whatsapp.net',
        senderJid: JID,
        originalMsg: { key: { id: 'm1' }, message: { conversation: '/roast' } },
        pushName: 'Tester',
        ctx: { roastService: service },
    });
    assert.equal(llm.calls, before, 'no LLM call without a document');
    assert.match(sent[0]?.text || '', /AI Resume Roast/);
    console.log('✅ /roast without a document replies with usage, no LLM call');
}

// ── 8) disabled service → offline message ───────────────────────────────────
{
    const svcOff = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: false } });
    assert.equal(svcOff.isConfigured(), false);
    console.log('✅ ROAST_ENABLED=false switches the feature off');
}

// ── 9) incomplete quoted stub → actionable error (not "LLM hiccup") ─────────
{
    const svc = new RoastService({ mongoDb: makeDb(), cfg: { ROAST_ENABLED: true, ROAST_DAILY_LIMIT: 2 } });
    svc.llm = llm;
    await svc.init();
    const stubMsg = {
        key: { id: 'CMD', remoteJid: 'g@g.us' },
        message: {
            extendedTextMessage: {
                text: '/roast',
                contextInfo: {
                    stanzaId: 'OLD',
                    remoteJid: 'g@g.us',
                    quotedMessage: {
                        documentMessage: { fileName: 'Resume.pdf', mimetype: 'application/pdf' },
                    },
                },
            },
        },
    };
    await assert.rejects(
        () => svc.roastDocument({ sock: {}, waMessage: stubMsg, senderJid: JID }),
        /Re-send the resume|media unavailable|caption/i
    );
    console.log('✅ incomplete quoted PDF returns an actionable download error');
}

console.log(`✅ check-roast passed (day key ${getTodayDateStrIST()})`);
process.exit(0);
