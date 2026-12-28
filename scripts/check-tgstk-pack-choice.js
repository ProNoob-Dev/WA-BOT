import assert from 'node:assert';
import { parseTgStkChoice, parseTgStkCancel, chunkStickers, pendingTgStkChoices, pendingTgStkCancels } from '../src/controllers/CommandController.js';
import { getTextFromWAMessage } from '../src/utils/waMessage.js';
import {
    stickerPackAuthor, DEFAULT_STICKER_PACK_AUTHOR,
    stickerExifMetadata, stickerPackPublisher,
} from '../src/config/config.js';
import StickerForwarder from '../src/services/StickerForwarder.js';

// Default pack author carries the leaf SassyBot credit (env may override)
assert.equal(DEFAULT_STICKER_PACK_AUTHOR, 'Created By Sassy Bot 🍁');
delete process.env.STICKER_PACK_AUTHOR;
assert.equal(stickerPackAuthor(), 'Created By Sassy Bot 🍁');
process.env.STICKER_PACK_AUTHOR = '  ';
assert.equal(stickerPackAuthor(), 'Created By Sassy Bot 🍁', 'blank env falls back');
process.env.STICKER_PACK_AUTHOR = 'Created By Sassy Bot 🍃';
assert.equal(stickerPackAuthor(), 'Created By Sassy Bot 🍁', 'stale 🍃 env normalized to 🍁');
delete process.env.STICKER_PACK_AUTHOR;

// Double credit regression: pack credit + author credit showed twice in
// sticker details ("pack • author"); collapse to one 🍁 credit. A stale
// 🍃 author (old env) is normalized to 🍁 too.
assert.deepEqual(
    stickerExifMetadata('Created By Sassy Bot 🍁', 'Created By Sassy Bot 🍃'),
    { pack: 'Created By Sassy Bot 🍁', author: '' },
    'duplicated Sassy Bot credit collapses to one leaf line'
);
assert.deepEqual(
    stickerExifMetadata('My Pack', 'Jaikishan'),
    { pack: 'My Pack', author: 'Jaikishan' },
    'distinct pack/author pass through'
);
assert.deepEqual(
    stickerExifMetadata('My Pack', 'Created By Sassy Bot 🍁'),
    { pack: 'My Pack', author: 'Created By Sassy Bot 🍁' },
    'real pack name plus credit both kept'
);
assert.equal(stickerPackPublisher('Created By Sassy Bot 🍁'), 'Sassy Bot',
    'pack publisher short, full credit stays in description');
assert.equal(stickerPackPublisher('Jaikishan'), 'Jaikishan');

// Text reply always works (iPhone buttons don't render)
assert.equal(parseTgStkChoice('1'), 'pack');
assert.equal(parseTgStkChoice('2'), 'normal');
assert.equal(parseTgStkChoice(' pack '), 'pack');
assert.equal(parseTgStkChoice('NORMAL'), 'normal');
assert.equal(parseTgStkChoice('📦 Sticker pack'), 'pack');
assert.equal(parseTgStkChoice('🎭 Normal stickers'), 'normal');
assert.equal(parseTgStkChoice('hello'), null);
assert.equal(parseTgStkChoice(''), null);

// Pack split at 30: 119 -> 30/30/30/29
const chunks = chunkStickers(Array.from({ length: 119 }, (_, i) => i), 30);
assert.deepEqual(chunks.map((c) => c.length), [30, 30, 30, 29]);
assert.deepEqual(chunkStickers([], 30), []);

// Button tap text extraction
assert.equal(getTextFromWAMessage({
    templateButtonReplyMessage: { selectedDisplayText: '📦 Sticker pack', selectedId: '1' },
}), '📦 Sticker pack');
assert.equal(getTextFromWAMessage({
    buttonsResponseMessage: { selectedButtonId: '2' },
}), '2');
assert.equal(getTextFromWAMessage({ conversation: '1' }), '1');

assert.ok(pendingTgStkChoices instanceof Map);
assert.ok(pendingTgStkCancels instanceof Map);

// Cancel button tap: id, label, and nothing else
assert.equal(parseTgStkCancel('tgstop'), true);
assert.equal(parseTgStkCancel('🛑 Cancel import'), true);
assert.equal(parseTgStkCancel('cancel'), false);
assert.equal(parseTgStkCancel('1'), false);

// Native-flow tap text extraction (replyButtons): params id wins
assert.equal(getTextFromWAMessage({
    interactiveResponseMessage: {
        body: { text: '🛑 Cancel import' },
        nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: JSON.stringify({ id: 'tgstop' }) },
    },
}), 'tgstop');
assert.equal(getTextFromWAMessage({
    interactiveResponseMessage: {
        body: { text: '📦 Sticker pack' },
        nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: JSON.stringify({ id: '1' }) },
    },
}), '1');
// Pack auto-forward: sticker-on groups only, origin excluded, cancel stops
{
    const fwd = new StickerForwarder({ envTargetGroups: ['origin@g.us', 'a@g.us', 'b@g.us'] });
    const calls = [];
    const sock = { sendMessage: async (jid, content) => { calls.push([jid, content]); } };
    const packs = [{ name: 'P 1', stickers: [] }, { name: 'P 2', stickers: [] }];
    const r = await fwd.broadcastStickerPacks(sock, packs, { exclude: ['origin@g.us'], gapMs: 0 });
    assert.deepEqual(r.targets, ['a@g.us', 'b@g.us']);
    assert.equal(r.sent, 4);
    assert.equal(r.failed, 0);
    assert.ok(calls.every(([, c]) => c.stickerPack), 'pack content, not loose stickers');
    assert.ok(!calls.some(([jid]) => jid === 'origin@g.us'), 'origin excluded');

    const ac = new AbortController();
    let n = 0;
    const sock2 = { sendMessage: async () => { n++; ac.abort(); } };
    const r2 = await fwd.broadcastStickerPacks(sock2, packs, { signal: ac.signal, exclude: ['origin@g.us'], gapMs: 0 });
    assert.equal(n, 1, 'cancel stops remaining forwards');
    assert.equal(r2.sent, 1);

    const ac3 = new AbortController(); ac3.abort();
    const r3 = await fwd.broadcastStickerPacks(sock, packs, { signal: ac3.signal, gapMs: 0 });
    assert.equal(r3.sent, 0, 'already cancelled sends nothing');
}

console.log('check-tgstk-pack-choice: OK');

process.exit(0);
