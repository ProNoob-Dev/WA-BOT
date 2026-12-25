/**
 * Self-check for the Telegram movie search (/tgmovie, /tglink).
 *
 * 1. Pure helpers: link extraction (deduped, trailing punctuation trimmed),
 *    file entries (video/document only, deduped by Telegram document id —
 *    same file reposted forwards once, different qualities are different
 *    files and all come back).
 * 2. Service with a fake gramJS client (no network): channel search returns
 *    deduped files; each file is forwarded once to the link bot and the
 *    bot's reply links are collected.
 * 3. Login flow with the fake client: beginLogin requests a code,
 *    completeLogin finishes it and returns the account name.
 * 4. /tgmovie, /tm and /tglink are registered (tglink is owner-only) and
 *    wired to handlers; /tgmovie replies with the found files and links.
 *
 * Run: node scripts/check-telegram-movie.js
 */
import assert from 'node:assert';

// config.js reads env at import time, so the test credentials go in first
// and everything below is imported dynamically.
process.env.TG_API_ID = '604512';
process.env.TG_API_HASH = 'test-hash-for-checks';
// Pin the link-bot order the mocks below were written against, so a
// production order change in config.js does not break this check.
process.env.TG_LINK_BOTS = 'FileToLinkNTXBot,PublicDirectFileToLinkBot,cinebox_node1_2gv6_bot,reaperfiletolinkbot,FileToLinkV5Bot,HyperLinkGenXBot';
// Forward pacing is tested explicitly below with its own gap; the rest of
// the suite must not sleep 3s between every fake forward.
process.env.TG_FORWARD_GAP_MS = '0';

const {
    TelegramMovieService,
    extractLinks,
    extractUrlsFromMessage,
    isLimitReply,
    isDeadLink,
    floodWaitSeconds,
    mediaEntries,
    mergeEntries,
    pickOnePerQuality,
    audioOf,
    formatSize,
    parseMovieQuery,
} = await import('../src/services/TelegramMovieService.js');
const { findCommand } = await import('../src/commands/registry.js');
const { COMMAND_HANDLERS } = await import('../src/controllers/CommandController.js');
const {
    handleTgMovie,
    handlePendingTelegramInput,
} = await import('../src/controllers/handlers/telegramMovieHandlers.js');

// Link validation HEAD-checks every link before caching/sending. Stub the
// network: every link is alive unless a test below overrides this.
globalThis.fetch = async () => ({ status: 200 });

const msg = (id, documentId, caption, fileName) => ({
    id,
    message: caption,
    date: 1764000000,
    media: {
        className: 'MessageMediaDocument',
        document: {
            id: BigInt(documentId),
            size: 12345,
            attributes: [{ className: 'DocumentAttributeFilename', fileName }],
        },
    },
});

function fakeClient({ searchMessages = [], searchByChannel = null, failEntityIds = [], botReplies = {} } = {}) {
    // botReplies: { botName: (forwardCount) => [messages] }
    // searchByChannel: { channelId: [messages] } — per-channel search results
    const calls = { forwards: [] };
    let forwardCount = 0;
    return {
        calls,
        async connect() {},
        async disconnect() {},
        async getMe() {
            return { username: 'testuser', firstName: 'Test', id: 1 };
        },
        async getEntity(id) {
            if (failEntityIds.includes(id)) throw new Error('CHANNEL_PRIVATE');
            return { __entity: id };
        },
        async getDialogs() {
            return [];
        },
        async getMessages(entity, { limit } = {}) {
            const fn = botReplies[entity?.__entity];
            if (!fn) {
                if (searchByChannel) {
                    const per = searchByChannel[entity?.__entity];
                    if (per !== undefined) return per;
                }
                return searchMessages;
            }
            // The pre-forward baseline read (limit 1) sees only the old
            // message already in the chat; the poll reads the bot's replies.
            if (limit === 1) return [{ id: 10, date: 1, message: 'old message' }];
            return fn(forwardCount);
        },
        async forwardMessages(entity, { messages, fromPeer }) {
            forwardCount += 1;
            calls.forwards.push({ entity, messages, fromPeer });
            return [{ id: 10 }];
        },
        async invoke(req) {
            if (req?.className === 'auth.SendCode') {
                return { phoneCodeHash: 'HASH1', type: { className: 'auth.SentCodeTypeApp' } };
            }
            return {};
        },
        session: { save: () => 'FAKE-SESSION' },
    };
}

// The link-bot poll sleeps 3s per file and only three tests exercise the
// poll itself (first-link-only, stale reply, bot fallback + cooldown).
// Every other search test stubs it so this script keeps a margin under the
// suite's 120s per-check budget. Forwarding (and its fromPeer) still runs
// for real.
const instantLinks = (svc) => {
    svc._waitForLinks = async () => ({ links: ['https://public.example.com/dl/abc123'], limited: false });
};

const linkReply = (url) => ({
    id: 50, date: 9999999999, message: 'Here is your file, tap below',
    replyMarkup: { rows: [{ buttons: [{ url }] }] },
});
const limitReply = { id: 51, date: 9999999999, message: 'Sorry, you have reached the limit of 2 links per minute. Try again later.' };

// 1. Pure helpers -----------------------------------------------------------
assert.deepStrictEqual(
    extractLinks('get it here https://example.com/a and https://example.com/a and http://x.io/b.'),
    ['https://example.com/a', 'http://x.io/b'],
    'extractLinks must dedupe and trim trailing punctuation',
);
assert.deepStrictEqual(extractLinks('no links here'), []);

// Links can hide in a TextUrl entity or an inline button, not just the text.
assert.deepStrictEqual(
    extractUrlsFromMessage({
        message: 'Here is your file',
        entities: [{ className: 'MessageEntityTextUrl', url: 'https://files.example.com/x' }],
    }),
    ['https://files.example.com/x'],
    'TextUrl entity links must be picked up',
);
assert.deepStrictEqual(
    extractUrlsFromMessage({
        message: 'Tap below to download',
        replyMarkup: {
            rows: [{ buttons: [
                { className: 'KeyboardButtonUrl', text: 'Download', url: 'https://cdn.example.com/dl/1' },
                { className: 'KeyboardButtonUrl', text: 'Watch', url: 'https://cdn.example.com/watch/1' },
            ] }],
        },
    }),
    ['https://cdn.example.com/dl/1', 'https://cdn.example.com/watch/1'],
    'inline button links must be picked up',
);
// PublicDirect's real reply shape: no URL in the text at all, the link only
// in Download/Watch inline buttons — the Download button must be the one taken.
assert.deepStrictEqual(
    extractUrlsFromMessage({
        message: 'Your Link Generated!',
        replyMarkup: {
            rows: [{ buttons: [
                { className: 'KeyboardButtonUrl', text: 'Download', url: 'https://cdn.example.com/dl/1' },
                { className: 'KeyboardButtonUrl', text: 'Watch', url: 'https://cdn.example.com/watch/1' },
            ] }],
        },
    }),
    ['https://cdn.example.com/dl/1', 'https://cdn.example.com/watch/1'],
    'a button-only reply must yield the Download button link',
);
assert.deepStrictEqual(
    extractUrlsFromMessage({
        message: 'Your Link Generated!',
        replyMarkup: {
            rows: [{ buttons: [
                { className: 'KeyboardButtonUrl', text: 'Watch', url: 'https://cdn.example.com/watch/1' },
                { className: 'KeyboardButtonUrl', text: 'Download', url: 'https://cdn.example.com/dl/1' },
            ] }],
        },
    }),
    ['https://cdn.example.com/dl/1', 'https://cdn.example.com/watch/1'],
    'the Download button must win even when Watch is listed first',
);
assert.deepStrictEqual(
    extractUrlsFromMessage({ message: 'nothing here' }),
    [],
    'a reply with no links anywhere must yield none',
);

// A bot's own profile link is never a download link — PublicDirect's reply
// leads with https://t.me/PublicDirectFileToLinkBot (text footer / TextUrl),
// so the extractor must skip it and take the real download link instead.
assert.deepStrictEqual(
    extractUrlsFromMessage({
        message: 'Share our bot https://t.me/PublicDirectFileToLinkBot\nDownload https://cdn.example.com/dl/1',
    }),
    ['https://cdn.example.com/dl/1'],
    'a bare t.me profile link in the text must be skipped',
);
assert.deepStrictEqual(
    extractUrlsFromMessage({
        message: 'Here is your file',
        entities: [{ className: 'MessageEntityTextUrl', url: 'https://t.me/PublicDirectFileToLinkBot' }],
        replyMarkup: { rows: [{ buttons: [{ url: 'https://cdn.example.com/dl/1' }] }] },
    }),
    ['https://cdn.example.com/dl/1'],
    'a t.me profile TextUrl must be skipped in favour of the button link',
);
assert.deepStrictEqual(
    extractUrlsFromMessage({ message: 'https://t.me/PublicDirectFileToLinkBot' }),
    [],
    'a reply with only a profile link must yield none',
);
assert.deepStrictEqual(
    extractUrlsFromMessage({ message: 'Get it here https://t.me/PublicDirectFileToLinkBot?start=abc123' }),
    ['https://t.me/PublicDirectFileToLinkBot?start=abc123'],
    'a bot deep link (with a start payload) is a delivery link, not a profile link',
);

const entries = mediaEntries([
    msg(1, 111, 'Hanu-Man 2024 720p', 'Hanu-Man.2024.720p.mkv'),
    msg(2, 111, 'Hanu-Man 2024 720p (repost)', 'Hanu-Man.2024.720p.mkv'),
    msg(3, 222, 'Hanu-Man 2024 1080p', 'Hanu-Man.2024.1080p.mkv'),
    { id: 4, message: 'just a text post', date: 1764000000, media: null },
]);assert.strictEqual(entries.length, 2, 'same document id twice must dedupe to one entry');
assert.deepStrictEqual(
    entries.map((e) => e.documentId),
    ['111', '222'],
    'different qualities are different files and both stay',
);
assert.strictEqual(entries[0].fileName, 'Hanu-Man.2024.720p.mkv');

// Audio details come from the name — languages and codec.
assert.strictEqual(audioOf('Special.Monster.2025.1080p.Hindi.DDP2.0-Chinese.DDP2.0.mkv'), 'Hindi + Chinese • DDP 2.0');
assert.strictEqual(audioOf('Mad Max 1979 Hin Eng Esub 720p BluRay.mkv'), 'Hindi + English');
assert.strictEqual(audioOf('Death Hunt 2022 720p Dual Audio Hindi English.mkv'), 'Hindi + English');
assert.strictEqual(audioOf('Some.Movie.2024.1080p.AAC.mkv'), 'AAC');
assert.strictEqual(audioOf('Movie Dual Audio.mkv'), 'Dual Audio');
assert.strictEqual(audioOf('Plain.Movie.2024.1080p.mkv'), null, 'no audio info must yield nothing');

// Sizes print readable.
assert.strictEqual(formatSize(12345), '12.1 KB');
assert.strictEqual(formatSize(2901000000), '2.7 GB');
assert.strictEqual(formatSize(1720350000), '1.6 GB');
assert.strictEqual(formatSize(500), '500 B');
assert.strictEqual(formatSize(null), null);
assert.strictEqual(formatSize(0), null);

// Quality is found ANYWHERE in the query, not only as the last word —
// "Eetha 2026 1080p 10Bit" wants 1080p and keeps "10Bit" in the title.
assert.deepStrictEqual(parseMovieQuery('Eetha 2026 1080p 10Bit'), { wanted: '1080p', titleQuery: 'Eetha 2026 10Bit' });
assert.deepStrictEqual(parseMovieQuery('Rise of the Sword Queen 720p'), { wanted: '720p', titleQuery: 'Rise of the Sword Queen' });
assert.deepStrictEqual(parseMovieQuery('1080p Eetha'), { wanted: '1080p', titleQuery: 'Eetha' });
assert.deepStrictEqual(parseMovieQuery('Eetha 2026 4K HDR'), { wanted: '2160p', titleQuery: 'Eetha 2026 HDR' });
assert.deepStrictEqual(parseMovieQuery('Lucifer S01'), { wanted: null, titleQuery: 'Lucifer S01' });
assert.deepStrictEqual(parseMovieQuery('1080p'), { wanted: '1080p', titleQuery: '1080p' }, 'a query that is only a quality keeps the old behaviour');

// 2. Service with a fake client --------------------------------------------
// Limit detection: a throttling reply counts, a plain "please wait" does not.
assert.strictEqual(isLimitReply('Sorry, you have reached the limit of 2 links per minute'), true);
assert.strictEqual(isLimitReply('You can generate only 2 Links / Min'), true);
assert.strictEqual(isLimitReply('Please wait, generating your link'), false);
assert.strictEqual(isLimitReply('Here is your file'), false);

// One file per quality: the same movie in 720p HDR / 10-bit / HEVC is one file.
const qualityFiles = [
    { fileName: 'Avengers Endgame Encore (2026) 720p HDR.mkv', messageId: 1, documentId: 201 },
    { fileName: 'Avengers Endgame Encore (2026) 720p 10b.mkv', messageId: 2, documentId: 202 },
    { fileName: 'Avengers Endgame Encore (2026) 720p HEV.mkv', messageId: 3, documentId: 203 },
    { fileName: 'Avengers Endgame Encore (2026) 1080p HD.mkv', messageId: 4, documentId: 204 },
    { fileName: 'Avengers Endgame Encore (2026) 480p.mkv', messageId: 5, documentId: 205 },
    { fileName: 'Some Series S01E01 720p.mkv', messageId: 6, documentId: 206 },
    { fileName: 'Some Series S01E02 720p.mkv', messageId: 7, documentId: 207 },
];
const picked = pickOnePerQuality(qualityFiles);
assert.deepStrictEqual(picked.map((f) => f.documentId), [201, 204, 205, 206, 207],
    'one file per quality; episodes keep their own slot');

// Merge across channels: a file in both keeps its first copy, the rest stay.
assert.deepStrictEqual(
    mergeEntries(
        [{ documentId: '1' }, { documentId: '2' }],
        [{ documentId: '1' }, { documentId: '3' }, { documentId: null }],
    ).map((f) => f.documentId),
    ['1', '2', '3', null],
    'mergeEntries must keep the first copy of a file in both channels',
);

const searchMsgs = entries.map((e, i) => msg(i + 1, e.documentId, e.caption, e.fileName));
const client = fakeClient({
    searchMessages: searchMsgs,
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const service = new TelegramMovieService({ createClient: () => client });
instantLinks(service);

const found = await service.searchChannel('Hanuman');
assert.strictEqual(found.length, 2, 'searchChannel must return the deduped files');

const result = await service.searchWithLinks('Hanuman');
assert.strictEqual(result.files.length, 2, 'searchWithLinks must return one result per file');
assert.strictEqual(client.calls.forwards.length, 2, 'each file must be forwarded once');
assert.deepStrictEqual(result.files[0].links, ['https://public.example.com/dl/abc123']);
assert.deepStrictEqual(result.files[1].links, ['https://public.example.com/dl/abc123']);

// Only the first link per file — a bot that answers with three links
// (download + watch + mirror) sends just the download link on.
const threeLinkClient = fakeClient({
    searchMessages: searchMsgs,
    botReplies: {
        FileToLinkNTXBot: () => [{ id: 50, date: 9999999999, message: 'Download https://public.example.com/dl/first Watch https://public.example.com/watch/second Mirror https://public.example.com/dl/third' }],
        PublicDirectFileToLinkBot: () => [{ id: 50, date: 9999999999, message: 'Download https://public.example.com/dl/first Watch https://public.example.com/watch/second Mirror https://public.example.com/dl/third' }],
    },
});
const threeLinkService = new TelegramMovieService({ createClient: () => threeLinkClient });
const threeLinkResult = await threeLinkService.searchWithLinks('Hanuman');
assert.deepStrictEqual(threeLinkResult.files[0].links, ['https://public.example.com/dl/first'],
    'only the first link per file is kept');

// PublicDirect's real reply shape: its own profile link first in the text,
// the download link in a button. The file must come back with the download
// link, never the profile URL.
const profileFirstClient = fakeClient({
    searchMessages: searchMsgs,
    botReplies: {
        FileToLinkNTXBot: () => [{ id: 50, date: 9999999999, message: 'Share our bot https://t.me/FileToLinkNTXBot', replyMarkup: { rows: [{ buttons: [{ url: 'https://public.example.com/dl/abc123' }] }] } }],
        PublicDirectFileToLinkBot: () => [{ id: 50, date: 9999999999, message: 'Share our bot https://t.me/PublicDirectFileToLinkBot', replyMarkup: { rows: [{ buttons: [{ url: 'https://public.example.com/dl/abc123' }] }] } }],
    },
});
const profileFirstService = new TelegramMovieService({ createClient: () => profileFirstClient });
const profileFirstResult = await profileFirstService.searchWithLinks('Hanuman');
assert.deepStrictEqual(profileFirstResult.files[0].links, ['https://public.example.com/dl/abc123'],
    'a reply leading with the bot profile link must still yield the download link');

// PublicDirect's button-only reply: "Your Link Generated!" with no URL in
// the text, the link only in Download/Watch buttons. The file must come
// back with the Download button link from the first bot, not fall through.
const buttonOnlyClient = fakeClient({
    searchMessages: searchMsgs,
    botReplies: {
        FileToLinkNTXBot: () => [{ id: 50, date: 9999999999, message: 'Your Link Generated!', replyMarkup: { rows: [{ buttons: [
            { className: 'KeyboardButtonUrl', text: 'Download', url: 'https://public.example.com/dl/abc123' },
            { className: 'KeyboardButtonUrl', text: 'Watch', url: 'https://public.example.com/watch/abc123' },
        ] }] } }],
        PublicDirectFileToLinkBot: () => [{ id: 50, date: 9999999999, message: 'Your Link Generated!', replyMarkup: { rows: [{ buttons: [
            { className: 'KeyboardButtonUrl', text: 'Download', url: 'https://public.example.com/dl/abc123' },
            { className: 'KeyboardButtonUrl', text: 'Watch', url: 'https://public.example.com/watch/abc123' },
        ] }] } }],
    },
});
const buttonOnlyService = new TelegramMovieService({ createClient: () => buttonOnlyClient });
const buttonOnlyResult = await buttonOnlyService.searchWithLinks('Hanuman');
assert.deepStrictEqual(buttonOnlyResult.files[0].links, ['https://public.example.com/dl/abc123'],
    'a button-only reply must yield the Download button link from the first bot');

// A reply older than the forward (a previous file's links) is ignored,
// even when it is still among the latest messages.
const staleClient = fakeClient({
    searchMessages: searchMsgs,
    botReplies: {
        FileToLinkNTXBot: () => [
            { id: 5, date: 9999999999, message: 'Download https://stale.example.com/old' },
            { id: 50, date: 9999999999, message: 'Download https://public.example.com/dl/fresh' },
        ],
        PublicDirectFileToLinkBot: () => [
            { id: 5, date: 9999999999, message: 'Download https://stale.example.com/old' },
            { id: 50, date: 9999999999, message: 'Download https://public.example.com/dl/fresh' },
        ],
    },
});
const staleService = new TelegramMovieService({ createClient: () => staleClient });
const staleResult = await staleService.searchWithLinks('Hanuman');
assert.deepStrictEqual(staleResult.files[0].links, ['https://public.example.com/dl/fresh'],
    'an older reply must not stand in for this forward');

// No shortening: /tgmovie sends the link-bot URLs as-is — the handler
// must put the raw link in the message, never a shortener's version.
// (The shortenUrl method was removed with the feature; see handler test.)
// must go to the next bot, and no link may be sent twice.
const fallbackClient = fakeClient({
    searchMessages: searchMsgs,
    botReplies: {
        FileToLinkNTXBot: (forwards) => (forwards <= 1
            ? [linkReply('https://public.example.com/dl/xyz789')]
            : [limitReply]),
        PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')],
        cinebox_node1_2gv6_bot: () => [linkReply('https://public.example.com/dl/abc123')],
    },
});
const fallbackService = new TelegramMovieService({ createClient: () => fallbackClient });
const streamed = [];
const fallbackResult = await fallbackService.searchWithLinks('Hanuman', async (entry) => {
    streamed.push(entry);
});
assert.strictEqual(streamed.length, 2, 'onFile must fire once per file, as each finishes');
assert.strictEqual(streamed[0].bot, 'FileToLinkNTXBot');
assert.strictEqual(streamed[1].bot, 'PublicDirectFileToLinkBot', 'throttled bot must fall through to the next one');
assert.deepStrictEqual(streamed[1].links, ['https://public.example.com/dl/abc123']);
assert.strictEqual(fallbackClient.calls.forwards.length, 3, 'file 1 -> bot 1, file 2 -> bot 1 (limited) -> bot 2');
assert.ok(
    (fallbackService._limitedUntil.get('FileToLinkNTXBot') || 0) > Date.now() + 100_000,
    'a throttled bot must stay out for the 2-minute cooldown',
);
const allLinks = fallbackResult.files.flatMap((f) => f.links);
assert.strictEqual(new Set(allLinks).size, allLinks.length, 'no link may be sent twice');

// Telegram FLOOD_WAIT on forwarding is account-level: one error must stop
// every other bot and file (not 6 bots x N files of doomed retries), and
// each entry must carry the wait so the reply can say when to retry.
assert.strictEqual(floodWaitSeconds(new Error('A wait of 1744 seconds is required (caused by messages.ForwardMessages)')), 1744);
assert.strictEqual(floodWaitSeconds(Object.assign(new Error('FLOOD_WAIT'), { seconds: 90 })), 90);
assert.strictEqual(floodWaitSeconds(new Error('CHANNEL_PRIVATE')), 0);
const floodClient = fakeClient({ searchMessages: searchMsgs });
let floodAttempts = 0;
floodClient.forwardMessages = async () => {
    floodAttempts += 1;
    throw new Error('A wait of 1744 seconds is required (caused by messages.ForwardMessages)');
};
const floodService = new TelegramMovieService({ createClient: () => floodClient });
const floodResult = await floodService.searchWithLinks('Hanuman');
assert.strictEqual(floodAttempts, 1, 'flood wait must stop all further forwards');
assert.ok(floodResult.files.length > 1, 'flood test needs multiple files');
assert.ok(floodResult.files.every((f) => !f.links.length && f.floodWaitSeconds > 1700),
    'every file must report the flood wait');

// Link cache: a repeat search forwards nothing — the links come back from
// cache, and they keep answering even while a flood pause is active.
const cacheClient = fakeClient({ searchMessages: searchMsgs });
const cacheService = new TelegramMovieService({ createClient: () => cacheClient });
instantLinks(cacheService);
await cacheService.searchWithLinks('Hanuman');
const forwardsAfterFirst = cacheClient.calls.forwards.length;
assert.ok(forwardsAfterFirst > 0, 'first search must forward');
const cachedResult = await cacheService.searchWithLinks('Hanuman');
assert.strictEqual(cacheClient.calls.forwards.length, forwardsAfterFirst,
    'repeat search must not forward again');
assert.ok(cachedResult.files.every((f) => f.links.length), 'cached search must return links');
cacheService._floodUntil = Date.now() + 1744_000;
const cachedDuringFlood = await cacheService.searchWithLinks('Hanuman');
assert.ok(cachedDuringFlood.files.every((f) => f.links.length && !f.floodWaitSeconds),
    'cached links must answer during a flood pause');
assert.strictEqual(cacheClient.calls.forwards.length, forwardsAfterFirst,
    'no forward may be attempted for cached files during a flood pause');

// Persistent cache: a fresh service (restart) reads links from Mongo and
// forwards nothing.
const linkDocs = new Map();
const fakeDb = {
    collection: () => ({
        async createIndex() {},
        async findOne(q) { return linkDocs.get(q.document_id) || null; },
        async updateOne(q, update) { linkDocs.set(q.document_id, { ...update.$set }); },
        async deleteOne(q) { linkDocs.delete(q.document_id); },
    }),
};
await cacheService.init(fakeDb);
await cacheService._storeLinks({ documentId: 'persist-1', fileName: 'x.mkv' }, ['https://public.example.com/dl/persist'], 'bot');
const restartedService = new TelegramMovieService({ createClient: () => cacheClient });
await restartedService.init(fakeDb);
const persisted = await restartedService._cachedLinks({ documentId: 'persist-1' });
assert.deepStrictEqual(persisted.links, ['https://public.example.com/dl/persist'],
    'links must survive a restart via Mongo');

// Dead-link validation: only a definite 404/410 or a past exp= counts.
// 403/timeout/network errors keep the link (CDNs often refuse HEAD).
assert.strictEqual(await isDeadLink('https://x.example/dl/1', async () => ({ status: 404 })), true);
assert.strictEqual(await isDeadLink('https://x.example/dl/1', async () => ({ status: 410 })), true);
assert.strictEqual(await isDeadLink('https://x.example/dl/1', async () => ({ status: 200 })), false);
assert.strictEqual(await isDeadLink('https://x.example/dl/1', async () => ({ status: 403 })), false);
assert.strictEqual(await isDeadLink('https://x.example/dl/1', async () => { throw new Error('timeout'); }), false);
let expFetched = false;
assert.strictEqual(
    await isDeadLink(`https://x.example/d/1?exp=${Math.floor(Date.now() / 1000) - 60}`, async () => { expFetched = true; return { status: 200 }; }),
    true, 'a past exp= is dead without any request');
assert.strictEqual(expFetched, false, 'expired link must not even be fetched');
assert.strictEqual(
    await isDeadLink(`https://x.example/d/1?exp=${Math.floor(Date.now() / 1000) + 3600}`, async () => ({ status: 200 })),
    false, 'a future exp= with a live HEAD is alive');

// A bot that hands back a dead link (cinebox 404) falls through to the
// next bot, and the dead link is never cached.
globalThis.fetch = async (url) => ({ status: String(url).includes('/dead') ? 404 : 200 });
const deadFirstClient = fakeClient({
    searchMessages: [msg(1, 601, 'King 2026 1080p', 'King.2026.1080p.mkv')],
    botReplies: {
        FileToLinkNTXBot: () => [linkReply('https://gateway.example.com/d/dead')],
        PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/alive')],
    },
});
const deadFirstService = new TelegramMovieService({ createClient: () => deadFirstClient });
const deadFirst = await deadFirstService.searchWithLinks('King 2026 1080p');
assert.deepStrictEqual(deadFirst.files[0].links, ['https://public.example.com/dl/alive'],
    'a dead link from the first bot must fall through to the next bot');
assert.strictEqual(deadFirst.files[0].bot, 'PublicDirectFileToLinkBot');
assert.strictEqual(deadFirstClient.calls.forwards.length, 2, 'dead link costs one extra forward, not a dead reply');
const deadCached = await deadFirstService._cachedLinks({ documentId: '601' });
assert.deepStrictEqual(deadCached.links, ['https://public.example.com/dl/alive'],
    'the alive link is cached, the dead one never was');

// A cached link that has since died is evicted (memory + Mongo) and the
// file is refetched instead of serving the 404 again.
const staleCacheClient = fakeClient({
    searchMessages: [msg(1, 602, 'King 2026 1080p', 'King.2026.1080p.mkv')],
    botReplies: { FileToLinkNTXBot: () => [linkReply('https://public.example.com/dl/fresh')] },
});
const staleCacheService = new TelegramMovieService({ createClient: () => staleCacheClient });
await staleCacheService.init(fakeDb);
await staleCacheService._storeLinks(
    { documentId: '602', fileName: 'King.2026.1080p.mkv' },
    ['https://gateway.example.com/d/dead'], 'cinebox_node1_2gv6_bot');
// Age the validation stamp so the next serve re-checks the link.
staleCacheService._linkCache.get('602').checkedAt = 0;
const refetched = await staleCacheService.searchWithLinks('King 2026 1080p');
assert.deepStrictEqual(refetched.files[0].links, ['https://public.example.com/dl/fresh'],
    'a dead cached link must be evicted and refetched, not served');
assert.strictEqual(staleCacheClient.calls.forwards.length, 1, 'eviction must trigger exactly one refetch forward');
assert.deepStrictEqual(linkDocs.get('602').links, ['https://public.example.com/dl/fresh'],
    'Mongo cache must hold the fresh link after eviction');
globalThis.fetch = async () => ({ status: 200 });

// Pacing + queue: concurrent fetches serialise and forwards keep the
// minimum gap, so two searches at once cannot burst.
const paceClient = fakeClient({ searchMessages: searchMsgs });
const paceService = new TelegramMovieService({ createClient: () => paceClient, forwardGapMs: 200 });
instantLinks(paceService);
const paceStart = Date.now();
await Promise.all([
    paceService.linksForFile({ messageId: 1, documentId: 'pace-1', fileName: 'a.mkv' }, { __entity: 'chan' }),
    paceService.linksForFile({ messageId: 2, documentId: 'pace-2', fileName: 'b.mkv' }, { __entity: 'chan' }),
    paceService.linksForFile({ messageId: 3, documentId: 'pace-3', fileName: 'c.mkv' }, { __entity: 'chan' }),
]);
assert.strictEqual(paceClient.calls.forwards.length, 3, 'each uncached file forwards once');
assert.ok(Date.now() - paceStart >= 400,
    'three forwards with a 200ms gap must span at least two gaps');

// Quality is matched in memory: the search runs on the title, so the
// wanted quality is picked from what came back.
const qualityClient = fakeClient({
    searchMessages: searchMsgs,
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const qualityService = new TelegramMovieService({ createClient: () => qualityClient });
instantLinks(qualityService);
const only720 = await qualityService.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(only720.files.length, 1, '720p asked and present — only the 720p file comes back');
assert.ok(only720.files[0].file.fileName.includes('720p'));
assert.strictEqual(only720.fellBack, false);

// A quality that was asked for returns every file of that quality —
// four 720p uploads of the same movie are four results, not one.
const four720Client = fakeClient({
    searchMessages: [
        msg(1, 301, 'Mad Max 1979 720p', 'Mad.Max.1979.720p.BluRay.mkv'),
        msg(2, 302, 'Mad Max 1979 720p', 'Mad.Max.1979.720p.WEB-DL.mkv'),
        msg(3, 303, 'Mad Max 1979 720p', 'Mad.Max.1979.720p.HDR.mkv'),
        msg(4, 304, 'Mad Max 1979 720p', 'Mad.Max.1979.720p.10bit.mkv'),
        msg(5, 305, 'Mad Max 1979 1080p', 'Mad.Max.1979.1080p.BluRay.mkv'),
    ],
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const four720Service = new TelegramMovieService({ createClient: () => four720Client });
instantLinks(four720Service);
const all720 = await four720Service.searchWithLinks('Mad Max 1979 720p', async () => {});
assert.strictEqual(all720.files.length, 4, '720p asked and four 720p files exist — all four come back');
assert.strictEqual(all720.fellBack, false);
assert.strictEqual(four720Client.calls.forwards.length, 4, 'each 720p file must be forwarded once');

// Quality in the middle of the query: "Eetha 2026 1080p 10Bit" wants
// 1080p, and the trailing "10Bit" stays in the title search.
const eethaClient = fakeClient({
    searchMessages: [
        msg(1, 501, 'Eetha 2026 1080p 10Bit', 'Eetha.2026.1080p.10Bit.WEB-DL.mkv'),
        msg(2, 502, 'Eetha 2026 720p', 'Eetha.2026.720p.WEB-DL.mkv'),
    ],
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const eethaService = new TelegramMovieService({ createClient: () => eethaClient });
instantLinks(eethaService);
let eethaTitle = null;
const origChannelEntries = eethaService._channelEntries.bind(eethaService);
eethaService._channelEntries = async (...a) => { eethaTitle = a[2]; return origChannelEntries(...a); };
const eetha = await eethaService.searchWithLinks('Eetha 2026 1080p 10Bit', async () => {});
assert.strictEqual(eetha.wantedQuality, '1080p', 'quality mid-query must be the wanted quality');
assert.strictEqual(eethaTitle, 'Eetha 2026 10Bit', 'trailing descriptors after the quality must stay in the title search');
assert.strictEqual(eetha.files.length, 1, 'only the 1080p file comes back');
assert.ok(eetha.files[0].file.fileName.includes('1080p'));
assert.strictEqual(eetha.fellBack, false);

// A file whose name has no quality still matches when its caption does.
const captionQualityClient = fakeClient({
    searchMessages: [
        msg(1, 401, 'The Lord of the Rings The Rings of Power S01 COMBiNED\n480p | Hindi', 'The Lord of the Rings The Rings of Power S01 COMBiNED.mkv'),
        msg(2, 402, 'The Lord of the Rings The Rings of Power S01 COMBiNED\n480p | Hindi', '480p.mkv'),
    ],
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const captionQualityService = new TelegramMovieService({ createClient: () => captionQualityClient });
instantLinks(captionQualityService);
const caption480 = await captionQualityService.searchWithLinks('Lord of the Rings Rings of Power S01 480p', async () => {});
assert.strictEqual(caption480.files.length, 2, 'a file with no quality in its name must still match via its caption');
assert.strictEqual(caption480.fellBack, false);

// Wanted quality missing — the available quality comes back instead.
const only1080Client = fakeClient({
    searchMessages: [msg(3, 222, 'Hanu-Man 2024 1080p', 'Hanu-Man.2024.1080p.mkv')],
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const only1080Service = new TelegramMovieService({ createClient: () => only1080Client });
instantLinks(only1080Service);
const fellBack = await only1080Service.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(fellBack.files.length, 1, '720p asked but only 1080p exists — the 1080p file comes back');
assert.ok(fellBack.files[0].file.fileName.includes('1080p'));
assert.strictEqual(fellBack.fellBack, true, 'missing quality must flag the fallback');
assert.strictEqual(fellBack.wantedQuality, '720p');

// Fallback channel: searched only when the main channel has no file of
// the wanted quality — and a file in both channels is forwarded once.
const MAIN = '-1001707605233';
const FALLBACK = '-1004405519833';
const byChannel = (mainMsgs, fallbackMsgs) => ({ [MAIN]: mainMsgs, [FALLBACK]: fallbackMsgs });

// Main has only 1080p, fallback has the wanted 720p.
const fallbackQualityClient = fakeClient({
    searchByChannel: byChannel(
        [msg(3, 222, 'Hanu-Man 2024 1080p', 'Hanu-Man.2024.1080p.mkv')],
        [msg(7, 777, 'Hanu-Man 2024 720p', 'Hanu-Man.2024.720p.mkv')],
    ),
});
const fallbackQualityService = new TelegramMovieService({ createClient: () => fallbackQualityClient });
instantLinks(fallbackQualityService);
const fromFallback = await fallbackQualityService.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(fromFallback.files.length, 1, 'main lacks 720p, fallback has it — the 720p file comes back');
assert.ok(fromFallback.files[0].file.fileName.includes('720p'));
assert.strictEqual(fromFallback.fellBack, false, 'a fallback-channel hit is not a quality fallback');
assert.strictEqual(fallbackQualityClient.calls.forwards[0].fromPeer.__entity, FALLBACK,
    'a fallback-channel file must be forwarded from the fallback channel');

// Main has nothing at all — the fallback channel fills in.
const emptyMainClient = fakeClient({
    searchByChannel: byChannel(
        [],
        [msg(7, 777, 'Hanu-Man 2024 720p', 'Hanu-Man.2024.720p.mkv')],
    ),
});
const emptyMainService = new TelegramMovieService({ createClient: () => emptyMainClient });
instantLinks(emptyMainService);
const fromEmptyMain = await emptyMainService.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(fromEmptyMain.files.length, 1, 'empty main channel — the fallback file comes back');
assert.strictEqual(fromEmptyMain.fellBack, false);

// Neither channel has the wanted quality — what's available comes back,
// deduped: the same file in both channels is sent once.
const both1080Client = fakeClient({
    searchByChannel: byChannel(
        [msg(3, 222, 'Hanu-Man 2024 1080p', 'Hanu-Man.2024.1080p.mkv')],
        [
            msg(8, 222, 'Hanu-Man 2024 1080p', 'Hanu-Man.2024.1080p.mkv'),
            msg(9, 444, 'Hanu-Man 2024 480p', 'Hanu-Man.2024.480p.mkv'),
        ],
    ),
});
const both1080Service = new TelegramMovieService({ createClient: () => both1080Client });
instantLinks(both1080Service);
const merged = await both1080Service.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(merged.files.length, 2, 'same file in both channels must come back once');
assert.deepStrictEqual(merged.files.map((f) => f.file.documentId), ['222', '444']);
assert.strictEqual(merged.fellBack, true);
assert.strictEqual(both1080Client.calls.forwards.length, 2, 'each merged file must be forwarded once');

// The fallback channel is never searched when the main channel has the
// wanted quality — its copy of the same file must not appear twice.
const mainHasItClient = fakeClient({
    searchByChannel: byChannel(
        [msg(1, 111, 'Hanu-Man 2024 720p', 'Hanu-Man.2024.720p.mkv')],
        [msg(7, 111, 'Hanu-Man 2024 720p', 'Hanu-Man.2024.720p.mkv')],
    ),
});
const mainHasItService = new TelegramMovieService({ createClient: () => mainHasItClient });
instantLinks(mainHasItService);
const mainOnly = await mainHasItService.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(mainOnly.files.length, 1, 'main has the wanted quality — fallback must not add a second copy');
assert.strictEqual(mainHasItClient.calls.forwards[0].fromPeer.__entity, MAIN);

// An unreachable fallback channel must not break the main-channel search.
const deadFallbackClient = fakeClient({
    searchMessages: [msg(3, 222, 'Hanu-Man 2024 1080p', 'Hanu-Man.2024.1080p.mkv')],
    failEntityIds: [FALLBACK],
});
const deadFallbackService = new TelegramMovieService({ createClient: () => deadFallbackClient });
instantLinks(deadFallbackService);
const mainStillWorks = await deadFallbackService.searchWithLinks('Hanuman 720p', async () => {});
assert.strictEqual(mainStillWorks.files.length, 1, 'unreachable fallback must not break the main search');
assert.ok(mainStillWorks.files[0].file.fileName.includes('1080p'));
assert.strictEqual(mainStillWorks.fellBack, true);

// 3. Login flow --------------------------------------------------------------
const loginClient = fakeClient();
const loginService = new TelegramMovieService({ createClient: () => loginClient });
await loginService.beginLogin('+918830285258', 'chat1', 'owner@lid');
assert.ok(loginService.hasPendingLogin('chat1', 'owner@lid'), 'login must be pending after beginLogin');
assert.ok(!loginService.hasPendingLogin('chat1', 'someone-else@lid'), 'pending login is bound to the requester');
const done = await loginService.completeLogin('12345');
assert.strictEqual(done.username, 'testuser');
assert.strictEqual(done.persisted, false, 'no Koyeb key in tests — session must not be persisted');
assert.ok(loginService.isLoggedIn(), 'service must be logged in after completeLogin');

// 4. Registry + handlers ----------------------------------------------------
assert.strictEqual(findCommand('/tgmovie')?.key, 'tgmovie');
assert.strictEqual(findCommand('/tm')?.key, 'tgmovie');
assert.strictEqual(findCommand('/tglink')?.key, 'tglink');
assert.strictEqual(findCommand('/tglink')?.role, 'owner', '/tglink must be owner-only');
assert.strictEqual(typeof COMMAND_HANDLERS.tgmovie, 'function');
assert.strictEqual(typeof COMMAND_HANDLERS.tglink, 'function');

const sent = [];
const sock = {
    async sendMessage(chatId, content) {
        sent.push({ chatId, text: content.text, edit: !!content.edit });
        return { key: { id: 'x' } };
    },
};
await handleTgMovie(sock, 'chat1', 'owner@lid', ['Hanuman', '720p'], { telegramMovieService: service });
const fresh = sent.filter((s) => !s.edit);
assert.strictEqual(fresh.length, 1, 'only one fresh message — everything else must be an edit of it');
assert.ok(fresh[0].text.includes('Searching Universe Database for *Hanuman 720p*'), 'first message must name Universe Database');
const finalText = sent.at(-1)?.text || '';
assert.ok(finalText.includes('Hanu-Man.2024.720p.mkv'), 'final message must list the 720p file');
assert.ok(finalText.includes('https://public.example.com/dl/abc123'), 'final message must include the direct link, not a shortened one');
assert.ok(finalText.includes('💾 12.1 KB'), 'final message must show the file size');
assert.ok(/Sent all links/.test(finalText), 'final message must say all links were sent');

// Same remaining-count footer as /movie (/search): with 1 of 5 searches
// already used, this search leaves 3.
const fakeMovieController = {
    async _resolvePhoneNumber() { return '918830285258'; },
    async isUnlimitedUser() { return false; },
    async getUserSearchCount() { return 1; },
    async incrementSearchCount() {},
};
const sentLimit = [];
const sockLimit = {
    async sendMessage(chatId, content) {
        sentLimit.push({ chatId, text: content.text, edit: !!content.edit });
        return { key: { id: 'x' } };
    },
};
await handleTgMovie(sockLimit, 'chat1', 'owner@lid', ['Hanuman', '720p'], { telegramMovieService: service, movieController: fakeMovieController });
const limitText = sentLimit.at(-1)?.text || '';
assert.ok(limitText.includes('Searches left today: *3* / 5'), 'final message must show the remaining daily limit like /search does');

// Each result shows its audio and size.
const audioClient = fakeClient({
    searchMessages: [msg(1, 501, 'Mad Max 1979 Hin Eng Esub 720p', 'Mad.Max.1979.Hin.Eng.Esub.720p.BluRay.mkv')],
    botReplies: { PublicDirectFileToLinkBot: () => [linkReply('https://public.example.com/dl/abc123')] },
});
const audioService = new TelegramMovieService({ createClient: () => audioClient });
instantLinks(audioService);
const sent5 = [];
const sock5 = {
    async sendMessage(chatId, content) {
        sent5.push({ chatId, text: content.text, edit: !!content.edit });
        return { key: { id: 'x' } };
    },
};
await handleTgMovie(sock5, 'chat1', 'owner@lid', ['Mad', 'Max', '1979', '720p'], { telegramMovieService: audioService });
const audioText = sent5.at(-1)?.text || '';
assert.ok(audioText.includes('🎧 Hindi + English'), 'result must show the audio languages');
assert.ok(audioText.includes('💾 12.1 KB'), 'result must show the file size');

const sent2 = [];
const sock2 = {
    async sendMessage(chatId, content) {
        sent2.push({ chatId, text: content.text });
        return { key: { id: 'x' } };
    },
};
await handleTgMovie(sock2, 'chat1', 'owner@lid', [], { telegramMovieService: service });
assert.ok(/Usage: `\/tgmovie/.test(sent2.at(-1)?.text || ''), 'no query must show usage');

// A query with no quality must not search — it asks for the quality instead.
const sent3 = [];
const sock3 = {
    async sendMessage(chatId, content) {
        sent3.push({ chatId, text: content.text, edit: !!content.edit });
        return { key: { id: 'x' } };
    },
};
const noQualityClient = fakeClient({ searchMessages: searchMsgs });
const noQualityService = new TelegramMovieService({ createClient: () => noQualityClient });
await handleTgMovie(sock3, 'chat1', 'owner@lid', ['Lucifer', 'S01'], { telegramMovieService: noQualityService });
assert.strictEqual(sent3.length, 1, 'no-quality query must send exactly one reply');
assert.ok(/quality/i.test(sent3[0].text), 'reply must ask for the quality');
assert.ok(sent3[0].text.includes('720p'), 'reply must show an example with a quality');
assert.strictEqual(noQualityClient.calls.forwards.length, 0, 'no-quality query must not forward anything');

// Quality in the middle of the query must search, not ask for a quality.
const sent3b = [];
const sock3b = {
    async sendMessage(chatId, content) {
        sent3b.push({ chatId, text: content.text, edit: !!content.edit });
        return { key: { id: 'x' } };
    },
};
const midQualityService = new TelegramMovieService({ createClient: () => eethaClient });
instantLinks(midQualityService);
await handleTgMovie(sock3b, 'chat1', 'owner@lid', ['Eetha', '2026', '1080p', '10Bit'], { telegramMovieService: midQualityService });
assert.ok(sent3b.length > 0, 'mid-query quality must produce replies');
assert.ok(!/Add the quality/i.test(sent3b.map((s) => s.text).join('\n')), 'mid-query quality must not ask for a quality');
assert.ok(/Searching Universe Database/i.test(sent3b[0].text), 'mid-query quality must start a search');

// Missing quality at the handler level — the available file comes back
// with a note saying the wanted quality was not found.
const sent4 = [];
const sock4 = {
    async sendMessage(chatId, content) {
        sent4.push({ chatId, text: content.text, edit: !!content.edit });
        return { key: { id: 'x' } };
    },
};
const fallbackHandlerService = new TelegramMovieService({ createClient: () => only1080Client });
instantLinks(fallbackHandlerService);
await handleTgMovie(sock4, 'chat1', 'owner@lid', ['Hanuman', '720p'], { telegramMovieService: fallbackHandlerService });
const fallbackText = sent4.at(-1)?.text || '';
assert.ok(fallbackText.includes('Hanu-Man.2024.1080p.mkv'), 'fallback reply must list the available 1080p file');
assert.ok(/720p not found/i.test(fallbackText), 'fallback reply must say the wanted quality was not found');

const handled = await handlePendingTelegramInput(
    sock2, 'chat1', 'owner@lid', '12345', { telegramMovieService: loginService },
);
assert.strictEqual(handled, false, 'no pending login on this service — must not consume the message');

console.log('✓ telegram movie search (/tgmovie, /tglink) checks passed');
process.exit(0);
