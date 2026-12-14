/**
 * Check: /export service routing + caching with a fake LLM.
 * Run: node scripts/check-export.js
 */
import assert from 'node:assert';
import { ExportService } from '../src/services/ExportService.js';

let calls = 0;
const fakeLlm = {
    async completeChat({ userBlock }) {
        calls += 1;
        if (userBlock.includes('PRODUCT LIST:')) return { text: '*Haldi*\n1. Acme — UAE' };
        if (userBlock.includes('Deep dive')) return { text: 'Demand: UAE' };
        return { text: '1. *Haldi*\nDemand: UAE\n💡 Best pick today: Haldi -> UAE' };
    },
};

const svc = new ExportService({ llm: fakeLlm });

const daily1 = await svc.dailyProducts();
assert.ok(daily1.includes('EXPORT DAILY'), 'daily header');
assert.ok(daily1.includes('Haldi'), 'daily body');
const daily2 = await svc.dailyProducts();
assert.strictEqual(daily1, daily2, 'daily cached same day');
assert.strictEqual(calls, 1, 'one LLM call for two daily requests');

const buyers = await svc.weeklyBuyers();
assert.ok(buyers.includes('EXPORT BUYERS'), 'buyers header');
assert.ok(buyers.includes('Acme'), 'buyers body');
const buyers2 = await svc.weeklyBuyers();
assert.strictEqual(buyers, buyers2, 'buyers cached same week');

const deep = await svc.productDeepDive('haldi');
assert.ok(deep.includes('EXPORT: HALDI'), 'deep dive header');

console.log('✓ export checks passed');
