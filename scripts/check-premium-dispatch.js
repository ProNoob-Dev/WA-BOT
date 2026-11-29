/**
 * Regression check for the owner premium/mod dispatch wiring.
 *
 * /addpremium, /removepremium, /addmod and /removemod all take a quoted
 * message (5th arg) plus an options object { groupManager, isOwnerFromJid }
 * (6th arg). The dispatch once passed `ctx` as the 5th arg and nothing as
 * the 6th, so every call crashed with:
 *   Cannot destructure property 'groupManager' of 'undefined'
 * (seen live 2026-11-29 07:36 UTC when the owner ran /addpremium).
 *
 * This drives the four dispatch entries with stubbed sock/ctx and asserts
 * each reaches its groupManager method and sends a success message.
 *
 * Run: node scripts/check-premium-dispatch.js
 */
import assert from 'node:assert';
import { COMMAND_HANDLERS } from '../src/controllers/CommandController.js';

const sent = [];
const sock = {
    sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { id: 'fake' } };
    },
};

const calls = [];
const ctx = {
    groupManager: {
        addPremiumUser: async (phone) => { calls.push(['addPremiumUser', phone]); return { ok: true, reason: 'added', phone_number: phone }; },
        removePremiumUser: async (phone) => { calls.push(['removePremiumUser', phone]); return { ok: true, reason: 'removed', phone_number: phone }; },
        addDynamicModerator: async (phone) => { calls.push(['addDynamicModerator', phone]); return { ok: true, reason: 'added', phone_number: phone }; },
        removeDynamicModerator: async (phone) => { calls.push(['removeDynamicModerator', phone]); return { ok: true, reason: 'removed', phone_number: phone }; },
    },
    isOwnerFromJid: async () => true,
};

const base = {
    sock,
    chatId: '917887499710-1627237107@g.us',
    senderJid: '918830285258@s.whatsapp.net',
    args: ['919876543210'],
    originalMsg: null,
    ctx,
};

const cases = [
    ['addpremium', 'addPremiumUser', 'PREMIUM UPGRADE'],
    ['removepremium', 'removePremiumUser', 'Premium revoked'],
    ['addmod', 'addDynamicModerator', 'NEW MODERATOR'],
    ['removemod', 'removeDynamicModerator', 'removed as *Moderator*'],
];

for (const [key, method, marker] of cases) {
    sent.length = 0;
    calls.length = 0;
    await COMMAND_HANDLERS[key](base);
    assert.deepStrictEqual(
        calls.map(([m]) => m),
        [method],
        `/${key} did not call groupManager.${method} (calls: ${JSON.stringify(calls)})`
    );
    assert.ok(
        sent.some((s) => String(s.content?.text || '').includes(marker)),
        `/${key} sent no message containing "${marker}" (sent: ${JSON.stringify(sent.map((s) => s.content?.text))})`
    );
}

console.log('check-premium-dispatch: ok (4 dispatch entries reach groupManager + reply)');
process.exit(0);
