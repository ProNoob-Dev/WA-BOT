/**
 * Check: IPO data source (ipowatch Next.js embedded JSON) + alert scheduler timing.
 * Run: node scripts/check-ipo.js
 */
import assert from 'node:assert';
import IndianIpoService, { parseIpoWatchList } from '../src/services/IndianIpoService.js';
import { msUntilTimeInTimezone } from '../src/utils/newsScheduler.js';

const obj = (over) => ({
    id: 1, slug: 'carlsberg-india-ipo-details', name: 'Carlsberg India', abbr: '',
    logo: '', type: 'Mainboard', issueStatus: 'Open', sector: 'Liquor',
    issuePrice: 425, estPrice: 515, premiumPct: 21.18,
    priceBand: '₹404.00 - ₹425.00', lotSize: '35 shares', issueSize: '3672.80 Cr',
    openDate: '17 Dec 2026', closeDate: '21 Dec 2026',
    allotmentDate: '2026-12-22T00:00:00', listingDate: '2026-12-24T00:00:00',
    applyUrl: null, dates: '17 Dec 2026 – 21 Dec 2026', gmp: 90, gmpGL: 2,
    minLots: 1, gmpDisplay: '₹90.00', gmpClass: 'text-success',
    subscription: 8.62, subDisplay: '8.62x', subClass: 'text-success', listPrice: null,
    ...over,
});
// RSC payload: objects escaped, repeated across sections
const esc = (o) => JSON.stringify(o).replace(/"/g, '\\"');
const html = `<script>self.__next_f.push([1,"x ${esc(obj())} y ${esc(obj())} z ${
    esc(obj({ id: 2, slug: 'sme-ipo-details', name: 'Sme Co', type: 'NSE Emerge' }))
}"])</script>`;

const parsed = parseIpoWatchList(html);
assert.equal(parsed.length, 2, 'dedupes repeated objects');
assert.equal(parsed[0].name, 'Carlsberg India');
assert.equal(parsed[0].closeDate, '21 Dec 2026');
assert.equal(parseIpoWatchList('<html>no data</html>').length, 0);

// Service mapping over fixture list (no network)
const svc = new IndianIpoService();
svc._fetchIpoList = async () => parsed;
svc._fetchChittorgarhDashboard = async () => ({});
const current = await svc.getCurrentIpos();
assert.equal(current.length, 1, 'SME filtered out of current list');
assert.equal(current[0].gmp, '₹90');
assert.equal(current[0].subscriptionData.data.Total[0], 8.62);
const full = await svc.getIpoByName('Carlsberg');
assert.equal(full.priceHigh, 425);
assert.equal(full.lotSize, 35);
assert.equal(full.closeDate, '21 Dec 2026');
assert.equal(full.listingDate, '2026-12-24');
assert.equal(full.latestGmp.gmp, '₹90');
assert.ok(svc.computeIpoScore(full).score > 50, 'score uses gmp+subscription');
const gmpList = await svc.getLiveGmpList();
assert.equal(gmpList[0].name, 'Carlsberg India');

// Scheduler timing regression: msUntilTimeInTimezone needs numeric
// hour/minute; the old code passed the "08:30" string, so it never matched.
const from = Date.parse('2026-12-21T00:00:00Z'); // 05:30 IST
assert.equal(msUntilTimeInTimezone(8, 30, 'Asia/Kolkata', from), 3 * 3600e3);
assert.equal(msUntilTimeInTimezone(9, 45, 'Asia/Kolkata', from), 4.25 * 3600e3);

console.log('✓ ipo checks passed');
