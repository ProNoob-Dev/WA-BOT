/**
 * Check: /skills real-data service with fake GitHub HTTP + fake LLM.
 * Run: node scripts/check-skills.js
 */
import assert from 'node:assert';
process.env.GITHUB_TOKEN = 'bad-token-for-check';
const { AgentSkillsService, formatStars, agentsFor, extractGithubRepos, parseRedditPosts, parseHnStories } = await import('../src/services/AgentSkillsService.js');

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const item = (full_name, stars, description, topics = [], createdDaysAgo = 400) => ({
    full_name,
    name: full_name.split('/')[1],
    description,
    stargazers_count: stars,
    topics,
    pushed_at: new Date().toISOString(),
    created_at: daysAgo(createdDaysAgo),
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
// Trending: fresh-fast wins on velocity (900/10d=90) over fresh-slow (2000/80d=25).
const TRENDING_ITEMS = [
    item('someone/fresh-slow', 2000, 'A slower fresh skill for Claude.', ['claude'], 80),
    item('someone/fresh-fast', 900, 'A fast-rising fresh skill for Cursor agents.', ['cursor'], 10),
    item('someone/fresh-tiny', 40, 'Too few stars for trending.', [], 5),
];

let searchCalls = 0;
const fakeHttp = {
    async get(url, opts) {
        if (url.includes('reddit.com') || url.includes('hn.algolia.com')) {
            assert.ok(!opts?.headers?.Authorization, 'github token never sent to reddit/hn');
            const e = new Error('Request failed with status code 403');
            e.response = { status: 403 };
            throw e;
        }
        if (url.includes('/search/repositories')) {
            searchCalls += 1;
            const q = opts?.params?.q || '';
            return { data: { items: q.includes('created:') ? TRENDING_ITEMS : ITEMS } };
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
assert.strictEqual(searchCalls, 5, 'pools cached per IST day (3 popular + 2 trending queries once)');

assert.strictEqual(formatStars(215228), '215k');
assert.strictEqual(formatStars(1500), '1.5k');
assert.strictEqual(formatStars(500), '500');
assert.ok(agentsFor(pool[0]).includes('Claude'), 'agents from topics');
assert.ok(agentsFor(pool[0]).includes('Cursor'), 'cursor from topics');
assert.strictEqual(agentsFor(pool.find((r) => r.fullName === 'anthropics/skills')),
    'AI agents', 'unknown agents fallback');

// Mix pick total 4, Reddit + HN both blocked: 2 popular + 2 GitHub
// trending (community slot fills from GitHub velocity pool).
const mix = await svc.pick();
assert.deepStrictEqual(mix.map((r) => r.fullName),
    ['DietrichGebert/ponytail', 'anthropics/skills', 'someone/fresh-fast', 'someone/fresh-slow'],
    'mix total 4, reddit+hn down fills from github trending');
assert.ok(mix[2].trending && mix[3].trending, 'trending picks tagged');
assert.strictEqual(mix[2].source, 'github');
assert.ok(!mix[0].trending && !mix[1].trending, 'popular picks untagged');

// Dedup: exclude posted popular + trending, pick next ones.
const picked = await svc.pick(new Set(['DietrichGebert/ponytail', 'anthropics/skills', 'someone/fresh-fast']));
assert.deepStrictEqual(picked.map((r) => r.fullName),
    ['Leonxlnx/taste-skill', 'someone/gemini-skill', 'someone/fresh-slow'], 'dedup mix skips posted, only 3 left');

// Trending empty: fill all 4 from popular, no tag.
const noTrendHttp = {
    async get(url, opts) {
        if (url.includes('/search/repositories') && (opts?.params?.q || '').includes('created:')) {
            return { data: { items: [] } };
        }
        return fakeHttp.get(url, opts);
    },
};
const noTrendSvc = new AgentSkillsService({ llm: fakeLlm, http: noTrendHttp });
const noTrendPick = await noTrendSvc.pick();
assert.deepStrictEqual(noTrendPick.map((r) => r.fullName),
    ['DietrichGebert/ponytail', 'anthropics/skills', 'Leonxlnx/taste-skill', 'someone/gemini-skill'],
    'no trending -> 4 popular');
assert.ok(noTrendPick.every((r) => !r.trending), 'fallback picks untagged');

const { text } = await svc.postForGroup(null, null);
assert.ok(text.includes("Today's Best Agent Skills"), 'english header');
assert.ok(text.includes('*Ponytail* — Claude, Cursor'), 'name + agents line');
assert.ok(text.includes('write less, better code'), 'well-explained description');
assert.ok(text.includes('⭐ 215k stars | github.com/DietrichGebert/ponytail'), 'stars + link');
assert.ok(text.includes('/skillsoff'), 'footer');
assert.ok(text.includes('🔥 Trending · GitHub'), 'github trending tag visible in post');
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
        if (url.includes('reddit.com') || url.includes('hn.algolia.com')) throw new Error('blocked');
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
const snapMix = await downSvc.pick();
assert.strictEqual(snapMix.length, 4, 'snapshot mix has 4');
assert.ok(snapMix[2].trending && snapMix[3].trending, 'snapshot fallback still mixes trending');
assert.strictEqual(snapMix[2].source, 'github', 'snapshot community slot fills from github');

// Reddit trending: extract, parse/rank, enrich, tag, fallback.
assert.deepStrictEqual(
    extractGithubRepos('see https://github.com/foo/bar-skill. and github.com/foo/bar-skill/tree/main and github.com/topics/claude'),
    ['foo/bar-skill'], 'extract dedupes, strips punctuation, skips reserved');
const redditListing = { data: { children: [
    { data: { title: 'Low post', selftext: 'github.com/low/skill', url: '', ups: 10, created_utc: 2000 } },
    { data: { title: 'Top skill share', selftext: 'Try https://github.com/redditstar/hot-skill today', url: '', ups: 900, created_utc: 1000 } },
    { data: { title: 'No link post', selftext: 'just talk', url: '', ups: 5000, created_utc: 3000 } },
    { data: { title: 'Stickied', selftext: 'github.com/mod/post', url: '', ups: 9999, created_utc: 4000, stickied: true } },
] } };
const parsed = parseRedditPosts(redditListing);
assert.deepStrictEqual(parsed.map((x) => x.repos[0]), ['redditstar/hot-skill', 'low/skill'],
    'reddit posts ranked by upvotes, linkless/stickied dropped');

const redditHttp = {
    async get(url, opts) {
        if (url.includes('reddit.com')) {
            assert.ok(url.includes('/r/claudeskills/top.json'), 'reddit top endpoint');
            assert.strictEqual(opts.params.t, 'week');
            return { data: redditListing };
        }
        if (url.includes('/repos/redditstar/hot-skill/readme')) return { data: 'real readme text' };
        if (url.includes('/repos/redditstar/hot-skill')) {
            return { data: item('redditstar/hot-skill', 321, 'A hot skill shared on Reddit for Claude.', ['claude'], 20) };
        }
        if (url.includes('/repos/low/skill')) {
            return { data: item('low/skill', 5, 'Too few stars.', ['claude'], 20) };
        }
        return fakeHttp.get(url, opts);
    },
};
let redditExplainBlock = '';
const redditLlm = { async completeChat({ userBlock }) {
    redditExplainBlock += userBlock + '\n';
    return { text: 'A hot skill for Claude users.\nIt helps with daily work.\nBest for Claude Code users.' };
} };
const redditSvc = new AgentSkillsService({ llm: redditLlm, http: redditHttp });
const redditMix = await redditSvc.pick();
assert.deepStrictEqual(redditMix.map((r) => r.fullName),
    ['DietrichGebert/ponytail', 'anthropics/skills', 'redditstar/hot-skill', 'someone/fresh-fast'],
    'mix total 4: 2 popular + 1 reddit + 1 github trending');
assert.strictEqual(redditMix[2].source, 'reddit');
assert.strictEqual(redditMix[3].source, 'github');
const redditText = await redditSvc.formatPost(redditMix);
assert.ok(redditText.includes('🔥 Trending · Reddit'), 'reddit trending tag in post');
assert.ok(redditText.includes('🔥 Trending · GitHub'), 'github trending tag in post');
assert.ok(redditExplainBlock.includes('Reddit post title: Top skill share'), 'explain grounded in reddit title');

// Reddit + HN both blocked (default fakeHttp 403): slot from GitHub.
assert.strictEqual(mix[2].source, 'github', 'reddit+hn down -> github fills slot');

// Hacker News fallback: parse/rank, Reddit blocked -> HN slot + tag.
const hnHits = [
    { objectID: '1', title: 'Low story', story_text: 'github.com/low/skill', url: '', points: 5, created_at_i: 2000 },
    { objectID: '2', title: 'Show HN: Hot Skill', story_text: '', url: 'https://github.com/hnstar/hot-skill', points: 340, created_at_i: 1000 },
    { objectID: '2', title: 'Show HN: Hot Skill', story_text: '', url: 'https://github.com/hnstar/hot-skill', points: 340, created_at_i: 1000 },
    { objectID: '3', title: 'No link story', story_text: 'just talk', url: 'https://example.com', points: 999, created_at_i: 3000 },
];
assert.deepStrictEqual(parseHnStories(hnHits).map((x) => x.repos[0]),
    ['hnstar/hot-skill', 'low/skill'], 'hn stories ranked by points, dup/linkless dropped');
const hnHttp = {
    async get(url, opts) {
        if (url.includes('reddit.com')) throw new Error('blocked 403');
        if (url.includes('hn.algolia.com')) {
            assert.ok(!opts?.headers?.Authorization, 'github token never sent to hn');
            assert.strictEqual(opts.params.tags, 'story');
            return { data: { hits: hnHits } };
        }
        if (url.includes('/repos/hnstar/hot-skill/readme')) return { data: 'real readme text' };
        if (url.includes('/repos/hnstar/hot-skill')) {
            return { data: item('hnstar/hot-skill', 69, 'A hot skill shared on Hacker News for Claude.', ['claude'], 20) };
        }
        if (url.includes('/repos/low/skill')) {
            return { data: item('low/skill', 5, 'Too few stars.', ['claude'], 20) };
        }
        return fakeHttp.get(url, opts);
    },
};
let hnExplainBlock = '';
const hnLlm = { async completeChat({ userBlock }) {
    hnExplainBlock += userBlock + '\n';
    return { text: 'A hot skill for Claude users.\nIt helps with daily work.\nBest for Claude Code users.' };
} };
const hnSvc = new AgentSkillsService({ llm: hnLlm, http: hnHttp });
const hnMix = await hnSvc.pick();
assert.deepStrictEqual(hnMix.map((r) => r.fullName),
    ['DietrichGebert/ponytail', 'anthropics/skills', 'hnstar/hot-skill', 'someone/fresh-fast'],
    'mix total 4: 2 popular + 1 hacker news + 1 github trending');
assert.strictEqual(hnMix[2].source, 'hackernews');
const hnText = await hnSvc.formatPost(hnMix);
assert.ok(hnText.includes('🔥 Trending · Hacker News'), 'hacker news trending tag in post');
assert.ok(hnExplainBlock.includes('Hacker News post title: Show HN: Hot Skill'), 'explain grounded in hn title');
// Dedup still holds with HN slot: posted HN pick is skipped.
const hnDedup = await hnSvc.pick(new Set(['hnstar/hot-skill']));
assert.ok(!hnDedup.some((r) => r.fullName === 'hnstar/hot-skill'), 'dedup skips posted hn pick');
assert.strictEqual(hnDedup.length, 4, 'dedup mix still total 4');

// Scheduler slots: Mon/Wed/Fri 10:17 IST only (real SLOTS from scheduler).
const { msUntilSlot } = await import('../src/utils/exportScheduler.js');
const { SLOTS: slots } = await import('../src/utils/skillsScheduler.js');
const nextDelay = (from) => Math.min(...slots.map((s) => msUntilSlot(s, 'Asia/Kolkata', from)));
const thu = Date.parse('2026-12-17T04:47:30Z'); // Thu 10:17:30 IST
assert.strictEqual(nextDelay(thu),
    Date.parse('2026-12-18T04:47:00Z') - thu, 'Thu -> Fri 10:17 IST');
const friAfter = Date.parse('2026-12-18T04:47:30Z'); // Fri 10:17:30 IST
assert.strictEqual(nextDelay(friAfter),
    Date.parse('2026-12-21T04:47:00Z') - friAfter, 'Fri after post -> Mon 10:17 IST');

console.log('✓ agent skills checks passed');
