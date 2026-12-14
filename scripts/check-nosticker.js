/**
 * Self-check for /nosticker auto-moderation.
 * No network: fake sock, fake GroupManager, in-memory warn store.
 * The moderator's delete delay is injected short (30ms) for the test.
 * Run: node scripts/check-nosticker.js
 */
import assert from 'node:assert';
import { handleNoSticker, NoStickerModerator } from '../src/controllers/handlers/noStickerHandlers.js';
import { findCommand } from '../src/commands/registry.js';
import { checkCommandAccess } from '../src/commands/access.js';

const GROUP = '120363000000000000@g.us';
const BOT = '919999999999@s.whatsapp.net';
const MEMBER = '911111111111@s.whatsapp.net';
const ADMIN = '912222222222@s.whatsapp.net';
const STAFF = '913333333333@s.whatsapp.net';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWorld({ botAdmin = true } = {}) {
    const sent = [];
    const removed = [];
    let seq = 0;
    const participants = [
        { id: BOT, admin: botAdmin ? 'superadmin' : null },
        { id: MEMBER, admin: null },
        { id: ADMIN, admin: 'admin' },
        { id: STAFF, admin: null },
    ];
    const sock = {
        user: { id: '919999999999:1@s.whatsapp.net' },
        async sendMessage(chatId, content, opts) {
            const key = { remoteJid: chatId, id: `bot${++seq}`, fromMe: true };
            sent.push({ chatId, content, opts, key });
            return { key };
        },
        async groupMetadata() {
            return { subject: 'Test Group', participants };
        },
        async groupParticipantsUpdate(chatId, jids, action) {
            removed.push({ chatId, jids, action });
            return jids.map((jid) => ({ jid, status: '200' }));
        },
    };
    const enabled = new Set();
    const groupManager = {
        async isNoStickerEnabled(g) { return enabled.has(g); },
        async setNoStickerEnabled(g, _name, on) { on ? enabled.add(g) : enabled.delete(g); },
        async isStaffAsync(_sock, _g, jid) { return jid === ADMIN || jid === STAFF; },
        async isBotGroupAdminAsync() { return botAdmin; },
        async getGroupMetadataCached() { return { subject: 'Test Group', participants }; },
        async resolveParticipantPhoneCached() { return ''; },
        async isGroupAdmin() { return false; },
    };
    const counts = new Map();
    const noStickerDatabase = {
        async addWarn({ groupId, memberKey }) {
            const k = `${groupId}|${memberKey}`;
            const count = (counts.get(k) || 0) + 1;
            counts.set(k, count);
            return { count };
        },
        async countWarns(groupId, memberKey) {
            return counts.get(`${groupId}|${memberKey}`) || 0;
        },
        seed(groupId, memberKey, n) { counts.set(`${groupId}|${memberKey}`, n); },
    };
    const moderator = new NoStickerModerator({
        groupManager, noStickerDatabase, deleteDelayMs: 30,
    });
    return { sock, sent, removed, groupManager, noStickerDatabase, moderator, enabled };
}

let stickerSeq = 0;
function stickerMsg(senderJid, { fromMe = false } = {}) {
    return {
        key: { remoteJid: GROUP, id: `stk${++stickerSeq}`, participant: senderJid, fromMe },
        message: { stickerMessage: { mimetype: 'image/webp', isAnimated: true } },
    };
}
const texts = (sent) => sent.filter((s) => s.content.text).map((s) => s.content.text);
const deletes = (sent) => sent.filter((s) => s.content.delete).map((s) => s.content.delete.id);

// 1. Toggle on/off + status, independent of activation.
{
    const w = makeWorld();
    const ctx = { groupManager: w.groupManager, originalMsg: stickerMsg(ADMIN) };
    await handleNoSticker(w.sock, GROUP, ADMIN, ['on'], ctx);
    assert.strictEqual(await w.groupManager.isNoStickerEnabled(GROUP), true);
    assert.ok(texts(w.sent).some((t) => t.includes('NO-STICKER MODE ON')));
    await handleNoSticker(w.sock, GROUP, ADMIN, [], ctx);
    assert.ok(texts(w.sent).some((t) => t.includes('Status:* ON')));
    await handleNoSticker(w.sock, GROUP, ADMIN, ['off'], ctx);
    assert.strictEqual(await w.groupManager.isNoStickerEnabled(GROUP), false);
    assert.ok(texts(w.sent).some((t) => t.includes('NO-STICKER MODE OFF')));
    console.log('ok 1 - toggle on/off + status');
}

// 2. Permission: regular member denied, staff allowed, DM rejected.
{
    const w = makeWorld();
    const def = findCommand('/nosticker');
    assert.ok(def, 'nosticker registered');
    assert.strictEqual((await checkCommandAccess(w.sock, GROUP, MEMBER, def, w.groupManager)).ok, false);
    assert.strictEqual((await checkCommandAccess(w.sock, GROUP, ADMIN, def, w.groupManager)).ok, true);
    assert.strictEqual((await checkCommandAccess(w.sock, MEMBER, ADMIN, def, w.groupManager)).ok, false);
    console.log('ok 2 - toggle permission (admins+staff, groups only)');
}

// 3. Sticker in ON group -> exact delete-warning; deleted in time -> no
//    warning and the bot's warning message is deleted.
{
    const w = makeWorld();
    w.enabled.add(GROUP);
    const msg = stickerMsg(MEMBER);
    assert.strictEqual(await w.moderator.maybeHandleSticker(w.sock, msg, GROUP, MEMBER), true);
    const warnMsg = w.sent.find((s) => s.content.text);
    assert.strictEqual(
        warnMsg.content.text,
        '🚫 @911111111111 Stickers are not allowed in this group.\n' +
        'Delete your sticker within 10 seconds, or you will get a warning.'
    );
    assert.deepStrictEqual(warnMsg.content.mentions, [MEMBER]);
    assert.strictEqual(await w.moderator.handleRevoke(w.sock, GROUP, msg.key.id), true);
    await sleep(70);
    assert.strictEqual(await w.noStickerDatabase.countWarns(GROUP, '911111111111'), 0);
    assert.deepStrictEqual(deletes(w.sent), [warnMsg.key.id], 'bot warning message deleted');
    assert.strictEqual(w.moderator.pending.size, 0);
    console.log('ok 3 - delete-warning sent; deleted in time = no warning');
}

// 4. Not deleted -> Warning 1/3 exact text; bot admin also deletes sticker.
{
    const w = makeWorld({ botAdmin: true });
    w.enabled.add(GROUP);
    const msg = stickerMsg(MEMBER);
    await w.moderator.maybeHandleSticker(w.sock, msg, GROUP, MEMBER);
    await sleep(70);
    assert.ok(texts(w.sent).includes(
        '⚠️ @911111111111 Warning 1/3\n' +
        'Reason: Sticker not deleted in a no-sticker group.\n' +
        '3 warnings = removal from the group.'
    ));
    assert.ok(deletes(w.sent).includes(msg.key.id), 'sticker deleted by bot admin');
    assert.strictEqual(w.removed.length, 0);
    console.log('ok 4 - not deleted = warning 1/3 + sticker deleted');
}

// 5. Third warning, bot admin -> member removed + exact removal message.
{
    const w = makeWorld({ botAdmin: true });
    w.enabled.add(GROUP);
    w.noStickerDatabase.seed(GROUP, '911111111111', 2);
    await w.moderator.maybeHandleSticker(w.sock, stickerMsg(MEMBER), GROUP, MEMBER);
    await sleep(70);
    assert.ok(texts(w.sent).some((t) => t.includes('Warning 3/3')));
    assert.deepStrictEqual(w.removed, [{ chatId: GROUP, jids: [MEMBER], action: 'remove' }]);
    assert.ok(texts(w.sent).includes('🚫 @911111111111 was removed — 3 sticker warnings.'));
    console.log('ok 5 - third warning removes member (bot admin)');
}

// 6. Third warning, bot NOT admin -> admins tagged, no removal, sticker kept.
{
    const w = makeWorld({ botAdmin: false });
    w.enabled.add(GROUP);
    w.noStickerDatabase.seed(GROUP, '911111111111', 2);
    const msg = stickerMsg(MEMBER);
    await w.moderator.maybeHandleSticker(w.sock, msg, GROUP, MEMBER);
    await sleep(70);
    assert.strictEqual(w.removed.length, 0);
    assert.ok(!deletes(w.sent).includes(msg.key.id), 'sticker not deleted when bot not admin');
    const tagMsg = w.sent.find((s) => s.content.text?.startsWith('⚠️ Admins,'));
    assert.ok(tagMsg, 'admin tag message sent');
    assert.ok(tagMsg.content.text.startsWith(
        '⚠️ Admins, @911111111111 has reached 3 sticker warnings. Please remove them.'
    ));
    assert.ok(tagMsg.content.mentions.includes(ADMIN), 'group admin tagged');
    assert.ok(tagMsg.content.mentions.includes(MEMBER), 'member tagged');
    console.log('ok 6 - third warning tags admins (bot not admin)');
}

// 7. Nobody exempt: admin + staff senders get the delete warning too.
//    Non-sticker ignored; bot's own sent sticker ignored; owner's manual
//    sticker (fromMe, not bot-sent) warned; OFF group ignored.
{
    const w = makeWorld();
    w.enabled.add(GROUP);
    const adminMsg = stickerMsg(ADMIN);
    assert.strictEqual(await w.moderator.maybeHandleSticker(w.sock, adminMsg, GROUP, ADMIN), true);
    await w.moderator.handleRevoke(w.sock, GROUP, adminMsg.key.id);
    const staffMsg = stickerMsg(STAFF);
    assert.strictEqual(await w.moderator.maybeHandleSticker(w.sock, staffMsg, GROUP, STAFF), true);
    await w.moderator.handleRevoke(w.sock, GROUP, staffMsg.key.id);
    const textMsg = {
        key: { remoteJid: GROUP, id: 'txt1', participant: MEMBER, fromMe: false },
        message: { conversation: 'hello' },
    };
    assert.strictEqual(await w.moderator.maybeHandleSticker(w.sock, textMsg, GROUP, MEMBER), false);
    const botSticker = stickerMsg(BOT, { fromMe: true });
    w.moderator.noteBotSentSticker(botSticker.key.id);
    assert.strictEqual(
        await w.moderator.maybeHandleSticker(w.sock, botSticker, GROUP, BOT),
        false,
        'bot-sent sticker ignored'
    );
    const ownerSticker = stickerMsg(BOT, { fromMe: true });
    assert.strictEqual(
        await w.moderator.maybeHandleSticker(w.sock, ownerSticker, GROUP, BOT),
        true,
        'owner manual sticker warned'
    );
    await w.moderator.handleRevoke(w.sock, GROUP, ownerSticker.key.id);
    w.enabled.delete(GROUP);
    assert.strictEqual(await w.moderator.maybeHandleSticker(w.sock, stickerMsg(MEMBER), GROUP, MEMBER), false);
    await sleep(70);
    assert.strictEqual(w.moderator.pending.size, 0);
    console.log('ok 7 - admins/staff/owner warned, bot-sent/off/non-sticker ignored');
}

// 8. Audio sticker counts as a sticker.
{
    const w = makeWorld();
    w.enabled.add(GROUP);
    const msg = {
        key: { remoteJid: GROUP, id: 'astk1', participant: MEMBER, fromMe: false },
        message: { audioStickerMessage: { message: { stickerMessage: { mimetype: 'image/webp' } } } },
    };
    assert.strictEqual(await w.moderator.maybeHandleSticker(w.sock, msg, GROUP, MEMBER), true);
    await w.moderator.handleRevoke(w.sock, GROUP, 'astk1');
    console.log('ok 8 - audio sticker detected');
}

console.log('\n8/8 nosticker checks passed');
process.exit(0);
