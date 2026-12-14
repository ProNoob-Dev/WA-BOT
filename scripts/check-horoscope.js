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

console.log('\n5/5 horoscope checks passed');
process.exit(0);
