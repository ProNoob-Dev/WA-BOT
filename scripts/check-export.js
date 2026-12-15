/**
 * Check: /export real-data service with fake LLM + fake HTTP.
 * Run: node scripts/check-export.js
 */
import assert from 'node:assert';
import { ExportService } from '../src/services/ExportService.js';

let llmCalls = 0;
const fakeLlm = {
    async completeChat({ userBlock }) {
        llmCalls += 1;
        assert.ok(userBlock.includes('HS 09') || userBlock.includes('Deep dive'),
            'daily prompt carries real Comtrade lines');
        return { text: '1. *Turmeric*\nDemand: UAE\n💡 Best pick today: Turmeric -> UAE' };
    },
};

const fakeHttp = {
    async get(url) {
        if (url.includes('comtradeapi')) {
            const year = Number(url.match(/period=(\d+)/)[1]);
            const base = year >= 2025 ? 2e9 : 1.5e9;
            return { data: { data: [
                { cmdCode: '09', primaryValue: base },
                { cmdCode: '61', primaryValue: 8e9 },
                { cmdCode: '27', primaryValue: 58e9 },
            ] } };
        }
        return { data: '<html><body>' +
            '<div>Looking for Finger Turmeric</div><div>Noida, Uttar Pradesh, India</div>' +
            '<div>Looking for Turmeric Powder</div><div>Dubai, UAE</div>' +
            '</body></html>' };
    },
};

const svc = new ExportService({ llm: fakeLlm, http: fakeHttp });

const daily1 = await svc.dailyProducts();
assert.ok(daily1.includes('EXPORT DAILY'), 'daily header');
assert.ok(daily1.includes('UN Comtrade'), 'daily cites real source');
const daily2 = await svc.dailyProducts();
assert.strictEqual(daily1, daily2, 'daily cached same day');
assert.strictEqual(llmCalls, 1, 'one LLM call for two daily requests');

const buyers = await svc.weeklyBuyers();
assert.ok(buyers.includes('EXPORT BUYERS'), 'buyers header');
assert.ok(buyers.includes('Finger Turmeric — Noida'), 'real lead parsed');
assert.ok(buyers.includes('exportersindia.com/buyers/'), 'lead page linked');
const buyers2 = await svc.weeklyBuyers();
assert.strictEqual(buyers, buyers2, 'buyers cached same week');

const deep = await svc.productDeepDive('turmeric');
assert.ok(deep.includes('EXPORT: TURMERIC'), 'deep dive header');
assert.ok(deep.includes('Live buy leads'), 'deep dive includes real leads');

// 429 from Comtrade: stop after one call, no other-year retry burst,
// and fall back to the bundled annual snapshot (still real data).
let comtradeCalls = 0;
const limited = new ExportService({
    llm: { async completeChat() { return { text: '1. *Turmeric*' }; } },
    http: { async get() {
        comtradeCalls += 1;
        const err = new Error('Request failed with status code 429');
        err.response = { status: 429 };
        throw err;
    } },
});
const fallback = await limited.dailyProducts();
assert.ok(fallback.includes('UN Comtrade'), '429 falls back to bundled snapshot');
assert.strictEqual(comtradeCalls, 1, 'one Comtrade call before cooldown');
await limited.dailyProducts();
assert.strictEqual(comtradeCalls, 1, 'cooldown blocks repeat Comtrade calls');

// Scheduler: rescheduling just after the 9:00 post must land on tomorrow
// 9:00 IST, not 9:01 today (double post, 15 Dec 2026).
const { msUntilSlot, shouldPostOnBoot } = await import('../src/utils/exportScheduler.js');
// One-shot boot post fires only when env date is today IST.
const bootNow = new Date('2026-12-15T04:30:00Z'); // 10:00 IST 15 Dec
assert.strictEqual(shouldPostOnBoot('2026-12-15', 'Asia/Kolkata', bootNow), true, 'boot post today');
assert.strictEqual(shouldPostOnBoot('2026-12-14', 'Asia/Kolkata', bootNow), false, 'stale date never refires');
assert.strictEqual(shouldPostOnBoot('', 'Asia/Kolkata', bootNow), false, 'empty env no boot post');
assert.strictEqual(shouldPostOnBoot(undefined, 'Asia/Kolkata', bootNow), false, 'unset env no boot post');
const slot = { hour: 9, minute: 0, weekday: null };
const afterPost = Date.parse('2026-12-15T03:30:30Z'); // 9:00:30 IST
assert.strictEqual(msUntilSlot(slot, 'Asia/Kolkata', afterPost),
    Date.parse('2026-12-16T03:30:00Z') - afterPost, 'next slot is tomorrow 9:00 IST');
const beforePost = Date.parse('2026-12-15T03:29:30Z'); // 8:59:30 IST
assert.strictEqual(msUntilSlot(slot, 'Asia/Kolkata', beforePost), 30_000,
    'fires at 9:00:00 IST sharp');

console.log('✓ export checks passed');
