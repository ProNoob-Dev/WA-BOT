import assert from 'node:assert';
import { deflateRawSync } from 'node:zlib';
import {
    parseTakePackName,
    unzipStickerPack,
    buildRenamedStickerPack,
    handleTakeStickerPack,
} from '../src/controllers/handlers/takeStickerPackHandler.js';
import { findCommand } from '../src/commands/registry.js';

// Minimal ZIP builder (stored + deflated) for the pack fixture.
function buildZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data, deflate } of entries) {
        const nameBytes = Buffer.from(name);
        const stored = deflate ? deflateRawSync(data) : data;
        const method = deflate ? 8 : 0;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(stored.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(stored.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBytes, stored);
        centrals.push(central, nameBytes);
        offset += local.length + nameBytes.length + stored.length;
    }
    const centralDir = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralDir.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralDir, end]);
}

const webp = (tag) => Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from(tag),
]);
const tray = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const zip = buildZip([
    { name: 'a.webp', data: webp('aaaa') },
    { name: 'b.webp', data: webp('bbbb'), deflate: true },
    { name: 'pack.png', data: tray },
]);
const packMessage = {
    name: 'plushies @soha0soha 1',
    publisher: 'DASHUBOSS',
    trayIconFileName: 'pack.png',
    stickers: [
        { fileName: 'b.webp', emojis: ['😀'] },
        { fileName: 'a.webp', emojis: [] },
    ],
};

assert.equal(parseTakePackName(['dashuDADDY']), 'dashuDADDY');
assert.equal(parseTakePackName(['my', '  pack ']), 'my pack');
assert.equal(parseTakePackName([]), null);
assert.equal(parseTakePackName(['x'.repeat(65)]), null);
assert.equal(findCommand('/take')?.key, 'take', '/take registered (so .take normalizes too)');

const entries = unzipStickerPack(zip);
assert.equal(entries.size, 3);
assert.ok(entries.get('b.webp').equals(webp('bbbb')), 'deflated entry round-trips');

const renamed = buildRenamedStickerPack(packMessage, zip, 'dashuDADDY', 'Sassy Bot');
assert.equal(renamed.name, 'dashuDADDY');
assert.equal(renamed.publisher, 'Sassy Bot', 'bot author, not DASHUBOSS');
assert.equal(renamed.description, 'Sassy Bot', 'card subtitle carries the author');

// Leaf credit: description carries it once, publisher stays short.
const leafRenamed = buildRenamedStickerPack(packMessage, zip, 'dashuDADDY', 'Created By Sassy Bot 🍁');
assert.equal(leafRenamed.publisher, 'Sassy Bot', 'publisher not a second full credit');
assert.equal(leafRenamed.description, 'Created By Sassy Bot 🍁', 'leaf credit once, on the card');
assert.ok(renamed.cover.equals(tray), 'tray icon kept as cover');
assert.deepEqual(renamed.stickers.map((s) => s.data.toString('latin1').slice(-4)), ['bbbb', 'aaaa'],
    'metadata order preserved');
assert.deepEqual(renamed.stickers[0].emojis, ['😀']);

// End to end: reply to a pack, cached original supplies media fields.
process.env.STICKER_PACK_AUTHOR = 'Sassy Bot';
const sent = [];
const cachedMessage = { stickerPackMessage: { ...packMessage, directPath: '/v/pack', mediaKey: Buffer.from('k') } };
const sock = {
    sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); return { key: { id: 'out1' } }; },
    __getCachedMessage: () => cachedMessage,
    __findCachedMessageById: () => undefined,
};
const originalMsg = {
    key: { remoteJid: '123@g.us', id: 'cmd1', participant: '919000000000@s.whatsapp.net' },
    message: {
        extendedTextMessage: {
            text: '.take dashuDADDY',
            contextInfo: {
                stanzaId: 'pack1',
                remoteJid: '123@g.us',
                participant: '917000000000@s.whatsapp.net',
                quotedMessage: { stickerPackMessage: packMessage },
            },
        },
    },
};
let downloadedFrom = null;
await handleTakeStickerPack(sock, '123@g.us', ['dashuDADDY'], originalMsg, {
    downloadMediaMessage: async (target) => { downloadedFrom = target; return zip; },
});
assert.equal(sent.length, 1);
assert.equal(sent[0].content.stickerPack.name, 'dashuDADDY');
assert.equal(sent[0].content.stickerPack.publisher, 'Sassy Bot');
assert.equal(sent[0].content.stickerPack.stickers.length, 2);
assert.equal(downloadedFrom.message, cachedMessage, 'downloads the cached original, not the quoted stub');
assert.equal(sent[0].opts.quoted, originalMsg);

// Not replying to a pack / no name: usage text, no pack sent.
sent.length = 0;
await handleTakeStickerPack(sock, '123@g.us', ['x'], { key: {}, message: { conversation: '.take x' } });
assert.match(sent[0].content.text, /sticker pack/i);
sent.length = 0;
await handleTakeStickerPack(sock, '123@g.us', [], originalMsg);
assert.match(sent[0].content.text, /\.take <name>/);

console.log('check-take-sticker-pack: OK');

process.exit(0);
