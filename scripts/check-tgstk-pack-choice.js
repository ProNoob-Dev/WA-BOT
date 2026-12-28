import assert from 'node:assert';
import { parseTgStkChoice, chunkStickers, pendingTgStkChoices } from '../src/controllers/CommandController.js';
import { getTextFromWAMessage } from '../src/utils/waMessage.js';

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
console.log('check-tgstk-pack-choice: OK');
