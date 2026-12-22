/**
 * Self-check for /epicon + /epicfree (Epic free games).
 *
 * Exercises the REAL EpicGamesService + formatter + controller + handlers
 * against the LIVE Epic feed, with fakes only at the boundaries (Mongo
 * collection, WhatsApp send). Fixtures pin the exact approved caption format
 * so it stays byte-stable across weeks.
 *
 * Run: node scripts/check-epicfree.js
 */
import assert from 'node:assert/strict';

process.on('unhandledRejection', (e) => {
    console.error('✖ unhandled rejection:', e?.message || e);
    process.exit(1);
});

import { fetchEpicFreeGames, parseEpicFeed } from '../src/services/EpicGamesService.js';
import { formatEpicGameCaption, formatEpicDateIST, EPIC_NONE_FREE_TEXT } from '../src/utils/epicFormatter.js';
import EpicGamesController from '../src/controllers/EpicGamesController.js';
import EpicGamesDatabase from '../src/models/EpicGamesDatabase.js';
import { handleEpicOn, handleEpicOff, handleEpicFree } from '../src/controllers/handlers/epicHandlers.js';
import { msUntilNextEpicCheck } from '../src/utils/epicScheduler.js';
import { config } from '../src/config/config.js';

let passed = 0;
function ok(name) {
    passed += 1;
    console.log(`✓ ${name}`);
}
function fail(name, err) {
    console.error(`✖ ${name}: ${err?.message || err}`);
    process.exit(1);
}
async function test(name, fn) {
    try {
        await fn();
        ok(name);
    } catch (err) {
        fail(name, err);
    }
}

// ── in-memory Mongo shim ────────────────────────────────────────────────────
function makeDb() {
    const collections = new Map();
    const get = (name) => {
        if (!collections.has(name)) {
            const docs = [];
            collections.set(name, {
                docs,
                async createIndex() {},
                async findOne(filter = {}) {
                    return docs.find((d) => Object.entries(filter).every(([k, v]) => d[k] === v)) || null;
                },
                async bulkWrite(ops) {
                    for (const op of ops) {
                        const { filter, update, upsert } = op.updateOne;
                        const existing = docs.find((d) =>
                            Object.entries(filter).every(([k, v]) => d[k] === v)
                        );
                        if (!existing && upsert) {
                            docs.push({ ...update.$setOnInsert });
                        }
                    }
                },
                async deleteMany(filter = {}) {
                    let removed = 0;
                    for (let i = docs.length - 1; i >= 0; i--) {
                        const d = docs[i];
                        const match = Object.entries(filter).every(([k, v]) => {
                            if (v && typeof v === 'object' && '$lt' in v) return d[k] < v.$lt;
                            return d[k] === v;
                        });
                        if (match) {
                            docs.splice(i, 1);
                            removed += 1;
                        }
                    }
                    return { deletedCount: removed };
                },
            });
        }
        return collections.get(name);
    };
    return { collection: (name) => get(name) };
}

// ── fakes ───────────────────────────────────────────────────────────────────
function makeSock(groupName = 'Test Group') {
    const sent = [];
    return {
        sent,
        async sendMessage(chatId, msg) {
            sent.push({ chatId, ...msg });
            return { key: { id: `msg-${sent.length}` } };
        },
        async groupMetadata() {
            return { subject: groupName };
        },
    };
}

function makeGroupManager() {
    const groups = new Map();
    return {
        groups,
        async isGroupActive(id) {
            return groups.get(id)?.is_active === true;
        },
        async setEpicEnabled(id, name, enabled, by) {
            const g = groups.get(id) || {};
            g.epic_enabled = enabled;
            g.group_name = name;
            groups.set(id, g);
        },
        async isEpicEnabled(id) {
            const g = groups.get(id);
            if (!g?.is_active) return false;
            return g.epic_enabled === true;
        },
        async getEpicEnabledGroups() {
            return [...groups.entries()]
                .filter(([, g]) => g.is_active && g.epic_enabled === true)
                .map(([id, g]) => ({ group_id: id, group_name: g.group_name }));
        },
    };
}

// ── fixtures (shaped like the real feed, 9 Dec 2026) ───────────────────────
function element(over) {
    return {
        id: 'id-1',
        title: 'Game',
        description: 'A game. More words here.',
        productSlug: null,
        urlSlug: 'game-slug',
        price: { totalPrice: { fmtPrice: { originalPrice: '$9.99' } } },
        keyImages: [
            { type: 'OfferImageTall', url: 'https://cdn.example/tall.png' },
            { type: 'Thumbnail', url: 'https://cdn.example/thumb.png' },
        ],
        promotions: { promotionalOffers: [], upcomingPromotionalOffers: [] },
        ...over,
    };
}

const NOW = new Date('2026-12-09T13:00:00.000Z'); // Wed, still Strange Antiquities week

const fixtureFeed = {
    data: {
        Catalog: {
            searchStore: {
                elements: [
                    element({
                        id: '72bd05148adb4e2cacb8b2efaa4c0297',
                        title: 'Strange Antiquities',
                        description:
                            'Strange Antiquities is a game set in Undermere, where you explore occult artifacts and solve dark mysteries. As an apprentice thaumaturge you run the shop.',
                        urlSlug: 'e87a7fa33e704dedb97a9927f0750857',
                        offerMappings: [{ pageSlug: 'strange-antiquities-e37660', pageType: 'productHome' }],
                        price: { totalPrice: { fmtPrice: { originalPrice: '$17.99' } } },
                        keyImages: [
                            { type: 'OfferImageWide', url: 'https://cdn.example/wide.png' },
                            { type: 'OfferImageTall', url: 'https://cdn.example/strange-tall.png' },
                            { type: 'Thumbnail', url: 'https://cdn.example/strange-thumb.png' },
                        ],
                        promotions: {
                            promotionalOffers: [
                                {
                                    promotionalOffers: [
                                        {
                                            discountSetting: { discountPercentage: 0 },
                                            startDate: '2026-12-03T16:00:00.000Z',
                                            endDate: '2026-12-10T16:00:00.000Z',
                                        },
                                    ],
                                },
                            ],
                            upcomingPromotionalOffers: [],
                        },
                    }),
                    element({
                        id: 'terra',
                        title: 'TerraScape',
                        urlSlug: 'terrascape',
                        price: { totalPrice: { fmtPrice: { originalPrice: '$16.99' } } },
                        promotions: {
                            promotionalOffers: [
                                {
                                    promotionalOffers: [
                                        {
                                            discountSetting: { discountPercentage: 70 },
                                            startDate: '2026-11-21T16:00:00.000Z',
                                            endDate: '2026-12-21T16:00:00.000Z',
                                        },
                                    ],
                                },
                            ],
                            upcomingPromotionalOffers: [],
                        },
                    }),
                    element({
                        id: 'eternal',
                        title: 'Eternal Threads',
                        urlSlug: 'eternal-threads',
                        promotions: {
                            promotionalOffers: [],
                            upcomingPromotionalOffers: [
                                {
                                    promotionalOffers: [
                                        {
                                            discountSetting: { discountPercentage: 20 },
                                            startDate: '2026-12-10T16:00:00.000Z',
                                            endDate: '2027-01-07T16:00:00.000Z',
                                        },
                                    ],
                                },
                            ],
                        },
                    }),
                    element({
                        id: 'mystery',
                        title: 'Mystery Game 1 - Holiday Sale 2026',
                        description: 'Mystery Game 1 - Holiday Sale 2026',
                        productSlug: [],
                        urlSlug: 'holidaysale-mysterygame1-2026',
                        price: { totalPrice: { fmtPrice: { originalPrice: '0' } } },
                        keyImages: [
                            { type: 'OfferImageTall', url: 'https://cdn.example/mystery-tall.png' },
                        ],
                        promotions: {
                            promotionalOffers: [],
                            upcomingPromotionalOffers: [
                                {
                                    promotionalOffers: [
                                        {
                                            discountSetting: { discountPercentage: 0 },
                                            startDate: '2026-12-10T16:00:00.000Z',
                                            endDate: '2026-12-17T16:00:00.000Z',
                                        },
                                    ],
                                },
                            ],
                        },
                    }),
                ],
            },
        },
    },
};

// Controller/handler tests parse against the real clock, so shift the
// fixture's offer windows to "now" (parse tests above pin NOW explicitly).
const stubFetch = async () => {
    const feed = structuredClone(fixtureFeed);
    const shiftMs = Date.now() - NOW.getTime();
    for (const el of feed.data.Catalog.searchStore.elements) {
        for (const key of ['promotionalOffers', 'upcomingPromotionalOffers']) {
            for (const group of el.promotions[key] || []) {
                for (const offer of group.promotionalOffers || []) {
                    offer.startDate = new Date(new Date(offer.startDate).getTime() + shiftMs).toISOString();
                    offer.endDate = new Date(new Date(offer.endDate).getTime() + shiftMs).toISOString();
                }
            }
        }
    }
    return { ok: true, json: async () => feed };
};
const GROUP = '120363000000000000@g.us';
const DM = '918830285258@s.whatsapp.net';
const SENDER = '917887499710@s.whatsapp.net';

// ── 1. live feed ────────────────────────────────────────────────────────────
await test('live feed: at least one free game with sane fields', async () => {
    const { current, nextUp } = await fetchEpicFreeGames();
    assert.ok(current.length >= 1, `expected >=1 free game, got ${current.length}`);
    for (const game of current) {
        assert.ok(typeof game.title === 'string' && game.title.length > 0, 'title');
        // Feed sometimes reports "0" for a free game; caption omits it.
        assert.match(game.originalPrice || '0', /^(\$\d|0$)/, 'originalPrice like $17.99 or feed 0');
        assert.ok(!Number.isNaN(new Date(game.endDate).getTime()), 'endDate parses');
        assert.ok(new Date(game.endDate).getTime() > Date.now(), 'endDate is in the future');
        assert.ok(game.posterUrl?.startsWith('https://'), 'posterUrl is https');
        assert.ok(game.claimUrl?.startsWith('https://store.epicgames.com/p/'), 'claimUrl is Epic store product link');
    }
    if (nextUp) {
        assert.ok(nextUp.title.length > 0, 'nextUp title');
        assert.ok(!Number.isNaN(new Date(nextUp.startDate).getTime()), 'nextUp startDate parses');
    }
    // Poster must actually serve an image (fetch, not axios — axios honours
    // this sandbox's egress proxy env vars and is refused here; on Koyeb the
    // same axios downloadMediaBuffer already posts news images fine).
    const posterRes = await fetch(current[0].posterUrl, { signal: AbortSignal.timeout(15_000) });
    assert.ok(posterRes.ok, `poster HTTP ${posterRes.status}`);
    assert.match(posterRes.headers.get('content-type') || '', /^image\//, 'poster content-type is image');
    const posterBytes = Buffer.from(await posterRes.arrayBuffer());
    assert.ok(posterBytes.length > 10_000, `poster too small: ${posterBytes.length} bytes`);
    // The claim link must not be a dead page (a /p/<hash> slug 404s — 9 Dec 2026).
    // Epic's store front bot-walls this sandbox with 403; the live browser
    // verified this same URL loads the product page, so 403 counts as
    // "exists" and only 404 fails.
    const claimRes = await fetch(current[0].claimUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SassyBot/1.0' },
        signal: AbortSignal.timeout(15_000),
    });
    assert.notEqual(claimRes.status, 404, `claim page 404 for ${current[0].claimUrl}`);
    console.log(`  live: ${current.map((g) => g.title).join(', ')}${nextUp ? ` | next: ${nextUp.title}` : ''}`);
});

// ── 2. fixture parse ────────────────────────────────────────────────────────
await test('parse: only 0% current offers count, next-up is 0% upcoming only', async () => {
    const { current, nextUp } = parseEpicFeed(fixtureFeed, NOW);
    assert.deepEqual(current.map((g) => g.title), ['Strange Antiquities']);
    assert.equal(nextUp?.title, 'Mystery Game 1 - Holiday Sale 2026');
    assert.equal(nextUp?.startDate, '2026-12-10T16:00:00.000Z');
});

await test('parse: claim link uses offerMappings pageSlug, hash urlSlug ignored', async () => {
    const { current } = parseEpicFeed(fixtureFeed, NOW);
    const game = current[0];
    assert.equal(game.claimUrl, 'https://store.epicgames.com/p/strange-antiquities-e37660');
    assert.equal(game.posterUrl, 'https://cdn.example/strange-tall.png');
    assert.equal(game.originalPrice, '$17.99');
    assert.equal(game.endDate, '2026-12-10T16:00:00.000Z');
});

await test('parse: hash-only slugs fall back to the free-games hub, never /p/<hash>', async () => {
    const feed = structuredClone(fixtureFeed);
    const el = feed.data.Catalog.searchStore.elements[0];
    delete el.offerMappings;
    el.productSlug = null;
    // urlSlug stays the bare hash e87a7fa33e704dedb97a9927f0750857
    const { current } = parseEpicFeed(feed, NOW);
    assert.equal(current[0].claimUrl, 'https://store.epicgames.com/en-US/free-games');
    assert.ok(!current[0].claimUrl.includes('e87a7fa33e704dedb97a9927f0750857'), 'hash must not appear in claim link');
});

await test('parse: poster falls back to Thumbnail when no OfferImageTall', async () => {
    const feed = structuredClone(fixtureFeed);
    feed.data.Catalog.searchStore.elements[0].keyImages = [
        { type: 'Thumbnail', url: 'https://cdn.example/only-thumb.png' },
    ];
    const { current } = parseEpicFeed(feed, NOW);
    assert.equal(current[0].posterUrl, 'https://cdn.example/only-thumb.png');
});

// ── 3. exact approved caption ───────────────────────────────────────────────
await test('format: date renders as Thu, 10 Dec, 9:30 PM IST', async () => {
    assert.equal(formatEpicDateIST('2026-12-10T16:00:00.000Z'), 'Thu, 10 Dec, 9:30 PM IST');
});

await test('format: caption matches the approved format byte-for-byte', async () => {
    const { current, nextUp } = parseEpicFeed(fixtureFeed, NOW);
    const caption = formatEpicGameCaption(current[0], nextUp);
    const expected = [
        '🎮 *FREE GAME ALERT* 🎮',
        '',
        '*Strange Antiquities*',
        '🏪 Epic Games Store • PC',
        '💰 ~$17.99~ → *FREE*',
        '⏰ Claim before: Thu, 10 Dec, 9:30 PM IST',
        '📝 Strange Antiquities is a game set in Undermere, where you explore occult artifacts and solve dark mysteries.',
        '',
        '🔗 Claim: https://store.epicgames.com/p/strange-antiquities-e37660',
        '',
        '🎁 *Next up:* Mystery Game 1 - Holiday Sale 2026 — reveals Thu, 10 Dec, 9:30 PM IST',
    ].join('\n');
    assert.equal(caption, expected);
    assert.ok(caption.length <= 1024, `caption ${caption.length} chars exceeds WhatsApp caption limit`);
});

await test('format: Next up line omitted when feed has no upcoming free game', async () => {
    const feed = structuredClone(fixtureFeed);
    feed.data.Catalog.searchStore.elements[3].promotions.upcomingPromotionalOffers = [];
    const { current, nextUp } = parseEpicFeed(feed, NOW);
    assert.equal(nextUp, null);
    assert.ok(!formatEpicGameCaption(current[0], nextUp).includes('Next up'));
});

// ── 4. controller: dedup + send ─────────────────────────────────────────────
await test('controller: scheduled check posts once per group, never repeats', async () => {
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const gm = makeGroupManager();
    gm.groups.set(GROUP, { is_active: true, epic_enabled: true, group_name: 'Test Group' });
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, gm, stubFetch);
    // Poster URLs are fake cdn.example hosts — download fails, caption falls back to text.
    await controller.checkAndPostGames(sock, {});
    await controller.checkAndPostGames(sock, {});
    assert.equal(sock.sent.length, 1, `expected 1 post total, got ${sock.sent.length}`);
    assert.ok(sock.sent[0].text?.includes('*Strange Antiquities*'), 'caption sent as text fallback');
    assert.equal(await db.isGamePosted('72bd05148adb4e2cacb8b2efaa4c0297', GROUP), true);
});

await test('controller: poster failure falls back to text caption', async () => {
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const gm = makeGroupManager();
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, gm, stubFetch);
    const { current, nextUp } = await controller.fetchCurrentGames();
    const n = await controller.sendGameMessages(sock, DM, current, nextUp);
    assert.equal(n, 1);
    assert.equal(sock.sent.length, 1);
    assert.ok(sock.sent[0].text?.startsWith('🎮 *FREE GAME ALERT* 🎮'), 'text caption sent');
});

// ── 5. handlers ────────────────────────────────────────────────────────────
await test('handler: /epicfree sends the week\'s games on demand', async () => {
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, makeGroupManager(), stubFetch);
    await handleEpicFree(sock, DM, SENDER, { epicController: controller, originalMsg: null });
    assert.equal(sock.sent.length, 1);
    assert.ok(sock.sent[0].text?.includes('*Strange Antiquities*'));
    // On-demand must NOT mark posted — the auto-post still fires later.
    assert.equal(await db.isGamePosted('72bd05148adb4e2cacb8b2efaa4c0297', DM), false);
});

await test('handler: /epicfree with no free games replies the empty text', async () => {
    const emptyFetch = async () => ({
        ok: true,
        json: async () => ({ data: { Catalog: { searchStore: { elements: [] } } } }),
    });
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, makeGroupManager(), emptyFetch);
    await handleEpicFree(sock, DM, SENDER, { epicController: controller, originalMsg: null });
    assert.equal(sock.sent.length, 1);
    assert.equal(sock.sent[0].text, EPIC_NONE_FREE_TEXT);
});

await test('handler: /epicon confirms, enables, and posts the current game immediately', async () => {
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const gm = makeGroupManager();
    gm.groups.set(GROUP, { is_active: true, group_name: 'Test Group' });
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, gm, stubFetch);
    await handleEpicOn(sock, GROUP, SENDER, { groupManager: gm, epicController: controller, originalMsg: null });
    assert.equal(gm.groups.get(GROUP).epic_enabled, true);
    assert.equal(sock.sent.length, 2, `expected confirmation + game post, got ${sock.sent.length}`);
    assert.ok(sock.sent[0].text?.includes('✅ *EPIC FREE GAMES ON* ✅'), 'ON confirmation');
    assert.ok(sock.sent[0].text?.includes('checked every hour'), 'ON confirmation says hourly checks');
    assert.ok(sock.sent[0].text?.includes('💡 Use `/epicoff` to stop'), 'ON confirmation footer');
    assert.ok(sock.sent[1].text?.includes('*Strange Antiquities*'), 'immediate game post');
    assert.equal(await db.isGamePosted('72bd05148adb4e2cacb8b2efaa4c0297', GROUP), true);
});

await test('handler: /epicon in a non-activated group asks for /activate', async () => {
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const gm = makeGroupManager();
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, gm, stubFetch);
    await handleEpicOn(sock, GROUP, SENDER, { groupManager: gm, epicController: controller, originalMsg: null });
    assert.equal(sock.sent.length, 1);
    assert.ok(sock.sent[0].text?.includes('Use `/activate` first, then `/epicon`.'));
});

await test('handler: /epicoff disables and reports already-off', async () => {
    const db = new EpicGamesDatabase(makeDb());
    await db.init();
    const gm = makeGroupManager();
    gm.groups.set(GROUP, { is_active: true, group_name: 'Test Group' });
    const sock = makeSock();
    const controller = new EpicGamesController(db, config, gm, stubFetch);
    await handleEpicOn(sock, GROUP, SENDER, { groupManager: gm, epicController: controller, originalMsg: null });
    await handleEpicOff(sock, GROUP, SENDER, { groupManager: gm, originalMsg: null });
    assert.equal(gm.groups.get(GROUP).epic_enabled, false);
    const offMsg = sock.sent[sock.sent.length - 1].text;
    assert.ok(offMsg.includes('🛑 *EPIC FREE GAMES OFF* 🛑'), 'OFF confirmation');
    assert.ok(offMsg.includes('💡 Use `/epicon` to enable again'), 'OFF footer');
    await handleEpicOff(sock, GROUP, SENDER, { groupManager: gm, originalMsg: null });
    assert.ok(sock.sent[sock.sent.length - 1].text.includes('EPIC FREE GAMES ALREADY OFF'), 'already-off reply');
});

// ── 6. scheduler: hourly at :35, no Thursday wait ─────────────────────────
await test('scheduler: next check is the next :35, at most an hour away', async () => {
    const ist = (iso) => msUntilNextEpicCheck('Asia/Kolkata', new Date(iso).getTime());
    // 18:30 IST → 18:35 IST; 21:30 IST swap → 21:35 IST check.
    assert.equal(ist('2026-12-22T13:00:00.000Z'), 5 * 60_000);
    assert.equal(ist('2026-12-22T16:00:00.000Z'), 5 * 60_000);
    // Exactly on a slot → next hour's slot; just past → 59 minutes.
    assert.equal(ist('2026-12-22T13:05:00.000Z'), 60 * 60_000);
    assert.equal(ist('2026-12-22T13:06:00.000Z'), 59 * 60_000);
    // Any weekday works — Tuesday night included, no Thursday wait.
    assert.ok(ist('2026-12-22T18:45:00.000Z') <= 60 * 60_000);
});

await test('format: feed originalPrice "0" omits the price line', async () => {
    const caption = formatEpicGameCaption(
        { title: 'Demonic Mahjong', description: '', originalPrice: '0', endDate: '2026-12-22T16:00:00.000Z', claimUrl: 'https://store.epicgames.com/p/demonic-mahjong-b2778d' },
        null
    );
    assert.ok(!caption.includes('💰'), 'no wrong ~0~ price line');
    assert.ok(caption.includes('*Demonic Mahjong*'));
});

console.log(`\n${passed} Epic checks passed`);
