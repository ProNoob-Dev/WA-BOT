import assert from 'node:assert';
import { parseTgStkChoice, parseTgStkCancel, chunkStickers, pendingTgStkChoices, pendingTgStkCancels } from '../src/controllers/CommandController.js';
import { getTextFromWAMessage } from '../src/utils/waMessage.js';
import { stickerPackAuthor, DEFAULT_STICKER_PACK_AUTHOR } from '../src/config/config.js';

// Default pack author carries the leaf SassyBot credit (env may override)
assert.equal(DEFAULT_STICKER_PACK_AUTHOR, 'Created By Sassy Bot 🍃');
delete process.env.STICKER_PACK_AUTHOR;
assert.equal(stickerPackAuthor(), 'Created By Sassy Bot 🍃');
process.env.STICKER_PACK_AUTHOR = '  ';
assert.equal(stickerPackAuthor(), 'Created By Sassy Bot 🍃', 'blank env falls back');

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
console.log('check-tgstk-pack-choice: OK');

process.exit(0);
