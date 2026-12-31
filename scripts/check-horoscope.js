/**
 * Self-check for HoroscopeService source selection.
 *
 * Regression: on 14 Dec 2026 ohmanda.com started answering with the
 * placeholder text "NEW", which passed the old non-empty check and
 * blocked the fallbacks, so /horo replied "Today's Horoscope: NEW".
 * Placeholder/short text must be treated as a failed source.
 *
 * No network: the three fetchers are stubbed per case.
 * Run: node scripts/check-horoscope.js
 */
import assert from 'node:assert';
import HoroscopeService from '../src/services/HoroscopeService.js';

const OHMANDA_TEXT = 'A steady day for Capricorn, with practical wins at work and a calm evening at home with family.';
const APP_TEXT = 'Capricorn, today is a good day to focus on your work and responsibilities and long-term goals.';
const VEDIKA_TEXT = "Today's focus is on wealth. Energy rating: 2/5. Lucky color: Blue, lucky number: 1.";

function serviceWith({ ohmanda, app, vedika }) {
    const svc = new HoroscopeService();
    svc._fetchOhmanda = async () => {
        if (ohmanda instanceof Error) throw ohmanda;
        return ohmanda;
    };
    svc._fetchHoroscopeApp = async () => {
        if (app instanceof Error) throw app;
        return app;
    };
    svc._fetchVedikaExtras = async () => {
        if (vedika instanceof Error) throw vedika;
        return {
            horoscope: vedika,
            apiSign: 'capricorn',
            luckyNumber: 1,
            luckyColor: 'Blue',
            mood: null,
            compatibility: 'Scorpio',
        };
    };
    return svc;
}

// 1. Placeholder from the primary source must not block fallbacks,
//    and the readable app paragraph beats Vedika's stats summary.
{
    const svc = serviceWith({ ohmanda: 'NEW', app: APP_TEXT, vedika: VEDIKA_TEXT });
    const data = await svc.fetchHoroscope('capricorn');
    assert.strictEqual(data.horoscope, APP_TEXT, 'placeholder ohmanda text must fall through to horoscope-app');
    console.log('ok 1 - placeholder primary falls through to app paragraph');
}

// 2. A real ohmanda paragraph is still preferred.
{
    const svc = serviceWith({ ohmanda: OHMANDA_TEXT, app: APP_TEXT, vedika: VEDIKA_TEXT });
    const data = await svc.fetchHoroscope('capricorn');
    assert.strictEqual(data.horoscope, OHMANDA_TEXT);
    console.log('ok 2 - real ohmanda text preferred');
}

// 3. Vedika is the last resort when both paragraph sources fail.
{
    const svc = serviceWith({ ohmanda: 'NEW', app: new Error('down'), vedika: VEDIKA_TEXT });
    const data = await svc.fetchHoroscope('capricorn');
    assert.strictEqual(data.horoscope, VEDIKA_TEXT);
    console.log('ok 3 - vedika summary as last resort');
}

// 4. Everything placeholder/down -> api_error, never placeholder text.
{
    const svc = serviceWith({ ohmanda: 'NEW', app: 'soon', vedika: new Error('down') });
    const data = await svc.fetchHoroscope('capricorn');
    assert.strictEqual(data.error, 'api_error');
    console.log('ok 4 - all sources unusable gives api_error');
}

// 5. Guard itself.
{
    const svc = new HoroscopeService();
    assert.strictEqual(svc._isUsableHoroscope('NEW'), false);
    assert.strictEqual(svc._isUsableHoroscope(''), false);
    assert.strictEqual(svc._isUsableHoroscope(null), false);
    assert.strictEqual(svc._isUsableHoroscope(APP_TEXT), true);
    console.log('ok 5 - usable-text guard');
}


// 6. Option 1 picker/buttons: list rows, tap ids, iPhone typed fallback.
{
    const { parseHoroAction, sendHoroPicker, sendHoroResult } =
        await import('../src/controllers/CommandController.js');
    const { horoscopeService } = await import('../src/services/HoroscopeService.js');
    const { getTextFromWAMessage } = await import('../src/utils/waMessage.js');

    assert.deepEqual(parseHoroAction('horo:sign:capricorn'), { type: 'sign', sign: 'capricorn' });
    assert.deepEqual(parseHoroAction('horo:match:scorpio'), { type: 'sign', sign: 'scorpio' });
    assert.deepEqual(parseHoroAction('horo:another'), { type: 'another' });
    assert.strictEqual(parseHoroAction('horo:sign:banana'), null);
    assert.strictEqual(parseHoroAction('capricorn'), null, 'plain typed sign is not a tap');

    // Tap extraction: list row id, button id (not label, label loses sign)
    assert.strictEqual(getTextFromWAMessage({
        listResponseMessage: { singleSelectReply: { selectedRowId: 'horo:sign:leo' }, title: '♌ Leo' },
    }), 'horo:sign:leo');
    assert.strictEqual(getTextFromWAMessage({
        templateButtonReplyMessage: { selectedDisplayText: '💞 Best match', selectedId: 'horo:match:scorpio' },
    }), 'horo:match:scorpio');
    assert.strictEqual(getTextFromWAMessage({
        interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{"id":"horo:another"}' } },
    }), 'horo:another');

    const sent = [];
    const sock = { sendMessage: async (jid, content) => { sent.push(content); return { key: {} }; } };

    await sendHoroPicker(sock, '123@g.us', null);
    assert.strictEqual(sent[0].list.sections[0].rows.length, 12, 'all 12 signs in one list');
    assert.strictEqual(sent[0].list.sections[0].rows[9].id, 'horo:sign:capricorn');
    assert.strictEqual(sent[0].list.title, '🌟 Daily Horoscope');
    assert.strictEqual(sent[0].list.body, 'Choose your zodiac sign 👇', 'picker text is English, title not repeated');
    assert.strictEqual(sent[0].list.footer, 'If the list does not appear on iPhone, type /horo capricorn');
    assert.strictEqual(`${sent[0].list.body}\n${sent[0].list.footer}`.match(/If the list does not appear/g).length, 1, 'iPhone fallback shown once');
    assert.doesNotMatch(`${sent[0].list.body}\n${sent[0].list.footer}`, /Apna|choose karo|na dikhe|type karo/);

    // List send fails -> full text sign list fallback
    const badSock = { sendMessage: async () => { throw new Error('no list'); } };
    // safeSendMessage needs a real-ish sock; picker fallback goes through it,
    // so only assert the throw path is attempted via a recording sock instead:
    let attempts = 0;
    const flaky = { sendMessage: async (jid, content) => {
        attempts++;
        if (content.list) throw new Error('no list');
        sent.push(content); return { key: { id: 'x', remoteJid: jid } };
    } };
    await sendHoroPicker(flaky, '123@g.us', null);
    assert.match(sent.at(-1).text, /ZODIAC SIGNS/, 'text sign list fallback');
    assert.match(sent.at(-1).text, /\/horo capricorn/);

    horoscopeService.fetchHoroscope = async (sign) => ({
        sign, emoji: '♑', dates: 'Dec 22 - Jan 19', horoscope: OHMANDA_TEXT,
        mood: 'Calm', luckyNumber: 7, luckyColor: 'Blue',
        compatibility: 'Scorpio', date: 'Thursday',
    });
    await sendHoroResult(sock, '123@g.us', 'capricorn', null);
    const btns = sent.at(-1).replyButtons;
    assert.deepEqual(btns.buttons.map(b => b.id), ['horo:another', 'horo:match:scorpio']);
    assert.match(btns.footer, /\/horo scorpio/, 'iPhone typed fallback on result');
    assert.match(btns.body, /CAPRICORN/);

    horoscopeService.fetchHoroscope = async () => ({ error: 'invalid_sign' });
    await sendHoroResult(sock, '123@g.us', 'banana', null);
    assert.ok(sent.at(-1).list, 'invalid sign shows picker, not long text list');
    assert.match(sent.at(-1).list.body, /Invalid zodiac sign/);
    console.log('ok 6 - picker list, result buttons, tap ids, iPhone fallback');
}

console.log('\n6/6 horoscope checks passed');
process.exit(0);
