/**
 * Check: /skills real-data service with fake GitHub HTTP + fake LLM.
 * Run: node scripts/check-skills.js
 */
import assert from 'node:assert';
process.env.GITHUB_TOKEN = 'bad-token-for-check';
const { AgentSkillsService, formatStars, agentsFor } = await import('../src/services/AgentSkillsService.js');

const item = (full_name, stars, description, topics = []) => ({
    full_name,
    name: full_name.split('/')[1],
    description,
    stargazers_count: stars,
    topics,
    pushed_at: new Date().toISOString(),
    html_url: `https://github.com/${full_name}`,
});

const ITEMS = [
    item('DietrichGebert/ponytail', 215228, 'Makes your AI agent think like the laziest senior dev.', ['agent-skills', 'claude-code', 'cursor-rules']),
    item('Leonxlnx/taste-skill', 130270, 'Agent skills that give coding agents taste.', ['agent-skills', 'claude-code', 'codex', 'cursor']),
    item('anthropics/skills', 208987, 'Public repository for Agent Skills', ['agent-skills']),
    item('someone/gemini-skill', 5000, 'A skill for Gemini CLI agents.', ['gemini']),
    item('someone/tiny', 50, 'Too few stars, filtered out.', []),
    item('someone/nodesc', 9999, '', []),
];

let searchCalls = 0;
const fakeHttp = {
    async get(url) {
        if (url.includes('/search/repositories')) {
            searchCalls += 1;
            return { data: { items: ITEMS } };
        }
        if (url.includes('/readme')) {
            return { data: '# Readme\nSome real readme text about the skill and how to use it.' };
        }
        throw new Error(`unexpected url ${url}`);
    },
};

let llmCalls = 0;
const fakeLlm = {
    async completeChat({ systemPrompt, userBlock }) {
        llmCalls += 1;
        assert.ok(systemPrompt.includes('simple English'), 'english explanation prompt');
        assert.ok(userBlock.includes('Description:'), 'grounded in repo description');
        assert.ok(userBlock.includes('real readme text'), 'grounded in README excerpt');
        return { text: 'This skill makes your coding agent write less, better code.\nIt helps you avoid over-engineering.\nBest for developers using Claude or Cursor daily.' };
    },
};

const svc = new AgentSkillsService({ llm: fakeLlm, http: fakeHttp });

const pool = await svc.pool();
assert.strictEqual(pool.length, 4, 'filters: stars>=100 and description required');
assert.strictEqual(pool[0].fullName, 'DietrichGebert/ponytail', 'sorted by stars desc');
await svc.pool();
assert.strictEqual(searchCalls, 3, 'pool cached per IST day (3 queries once)');

assert.strictEqual(formatStars(215228), '215k');
assert.strictEqual(formatStars(1500), '1.5k');
assert.strictEqual(formatStars(500), '500');
assert.ok(agentsFor(pool[0]).includes('Claude'), 'agents from topics');
assert.ok(agentsFor(pool[0]).includes('Cursor'), 'cursor from topics');
assert.strictEqual(agentsFor(pool.find((r) => r.fullName === 'anthropics/skills')),
    'AI agents', 'unknown agents fallback');

// Dedup: exclude already-posted, pick next ones.
const picked = await svc.pick(new Set(['DietrichGebert/ponytail', 'anthropics/skills']));
assert.deepStrictEqual(picked.map((r) => r.fullName),
    ['Leonxlnx/taste-skill', 'someone/gemini-skill'], 'dedup pick skips posted');

const { text } = await svc.postForGroup(null, null);
assert.ok(text.includes("Today's Best Agent Skills"), 'english header');
assert.ok(text.includes('*Ponytail* — Claude, Cursor'), 'name + agents line');
assert.ok(text.includes('write less, better code'), 'well-explained description');
assert.ok(text.includes('⭐ 215k stars | github.com/DietrichGebert/ponytail'), 'stars + link');
assert.ok(text.includes('/skillsoff'), 'footer');
console.log('--- sample post ---\n' + text + '\n-------------------');

// LLM down: fall back to raw repo description, never invent.
const noLlm = new AgentSkillsService({
    llm: { async completeChat() { throw new Error('llm down'); } },
    http: fakeHttp,
});
const fallbackText = await noLlm.formatPost([pool[0]]);
assert.ok(fallbackText.includes('laziest senior dev'), 'fallback to repo description');

// Search down: seed repos fetched individually, stars still real.
const seedHttp = {
    async get(url) {
        if (url.includes('/search/repositories')) throw new Error('rate limited');
        if (url.includes('/readme')) return { data: 'readme' };
        const full = url.split('/repos/')[1];
        return { data: item(full, 12345, 'Seed repo description here.', ['claude']) };
    },
};
const seedSvc = new AgentSkillsService({ llm: fakeLlm, http: seedHttp });
const seedPool = await seedSvc.pool();
assert.strictEqual(seedPool.length, 5, 'seed fallback pool');

// Bad token (401, the 17 Dec live failure): drop auth, retry, succeed.
let authSeen = 0;
const badTokenHttp = {
    async get(url, opts) {
        if (opts?.headers?.Authorization) {
            authSeen += 1;
            const e = new Error('Request failed with status code 401');
            e.response = { status: 401 };
            throw e;
        }
        return fakeHttp.get(url, opts);
    },
};
const badTokenSvc = new AgentSkillsService({ llm: fakeLlm, http: badTokenHttp });
assert.strictEqual((await badTokenSvc.pool()).length, 4, '401 -> unauthenticated retry works');
assert.strictEqual(authSeen, 1, 'bad token dropped after first 401');

// GitHub fully down: bundled real snapshot pool, no fake numbers invented.
const downSvc = new AgentSkillsService({
    llm: fakeLlm,
    http: { async get() { throw new Error('network down'); } },
});
const snapPool = await downSvc.pool();
assert.ok(snapPool.length >= 30, 'snapshot fallback pool');
assert.ok(snapPool.every((r) => r.stars >= 100 && r.description), 'snapshot entries real + described');

// Scheduler slots: Mon/Wed/Fri 10:00 IST only.
const { msUntilSlot } = await import('../src/utils/exportScheduler.js');
const slots = ['Mon', 'Wed', 'Fri'].map((weekday) => ({ hour: 10, minute: 0, weekday }));
const nextDelay = (from) => Math.min(...slots.map((s) => msUntilSlot(s, 'Asia/Kolkata', from)));
const thu = Date.parse('2026-12-17T04:30:30Z'); // Thu 10:00:30 IST
assert.strictEqual(nextDelay(thu),
    Date.parse('2026-12-18T04:30:00Z') - thu, 'Thu -> Fri 10:00 IST');
const friAfter = Date.parse('2026-12-18T04:30:30Z'); // Fri 10:00:30 IST
assert.strictEqual(nextDelay(friAfter),
    Date.parse('2026-12-21T04:30:00Z') - friAfter, 'Fri after post -> Mon 10:00 IST');

console.log('✓ agent skills checks passed');
