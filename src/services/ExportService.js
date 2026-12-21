/**
 * Export business intel for /export, grounded in real public data:
 *   /export            today's products — UN Comtrade India export data
 *                      (official trade stats) explained by the LLM
 *   /export buyers     real buy leads from ExportersIndia for this
 *                      week's rotating beginner products
 *   /export <product>  deep dive + real buy leads for that product
 *
 * If the live fetch fails, a bundled annual Comtrade snapshot
 * (comtradeSnapshot.json) grounds the answer instead. Products cached per IST day,
 * buyers per ISO week, so repeat commands give the same answer.
 */

import axios from 'axios';
import AssistLlmRouter from './AssistLlmRouter.js';
import { logger } from '../utils/logger.js';
// Annual Comtrade snapshot bundled as fallback: Koyeb's shared egress IP
// gets 429 from the preview API even on the first call of the day
// (seen 14 + 15 Dec 2026), while the same call works from elsewhere.
// Live API is still tried first; refresh this file when a new year lands.
import BUNDLED_SNAP from './comtradeSnapshot.json' with { type: 'json' };

const BAR = '━'.repeat(27);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

// HS chapters a beginner can realistically start with.
const CHAPTERS = {
    '09': 'Coffee, tea, spices', '10': 'Cereals (rice, wheat)', '12': 'Oil seeds',
    '13': 'Gums, resins, herbal extracts', '15': 'Oils and fats', '17': 'Sugar',
    '19': 'Cereal preparations', '20': 'Fruit/veg preparations', '21': 'Food preparations',
    '30': 'Pharma', '33': 'Cosmetics, essential oils', '42': 'Leather goods, bags',
    '52': 'Cotton', '57': 'Carpets', '61': 'Knitted garments', '62': 'Woven garments',
    '63': 'Home textiles', '64': 'Footwear', '69': 'Ceramics', '71': 'Gems, jewellery',
    '73': 'Iron/steel articles', '83': 'Metal hardware', '85': 'Electronics',
    '94': 'Furniture, lamps', '95': 'Toys, games', '96': 'Misc manufactured (pens, brushes)',
};


// Jaikishan's own export watchlist (his notes, 21 Dec 2026). HS codes
// as written in the notes; slug = ExportersIndia buy-lead page verified
// live 21 Dec 2026 (null = no page, link the buyers home instead).
export const WATCHLIST = [
    ['Cotton Kitchen Towel', '630260', 'kitchen-towels'],
    ['Cotton Aprons', '630291', 'cotton-aprons'],
    ['Oven Mitts & Gloves', '630291', 'oven-mitts'],
    ['Pot Holders', '630291', 'pot-holders'],
    ['Kitchen Linen Sets (towel+apron+mitts+pot holder)', '630260', 'kitchen-linen'],
    ['Cotton Terry Towels — bath/hand/face/hotel/beach', '630260', 'terry-towels',
        'Solapur supplier; China & Pakistan are competitors'],
    ['Cotton Hand/Shopping Bags', '42022220', 'cotton-bags'],
    ['Jute Hand/Shopping Bags', '42022230 / 42029200', 'jute-bags'],
    ['Sugar Bagasse Plates & Paper Pulp Moulded Trays', '48237010', 'paper-plates'],
    ['HPL Decorative Laminates', '48239019', null],
    ['Institutional White Hotel Bedsheets & Pillowcases', '63023100', 'bed-sheets'],
    ['Hospitality Linen Packs (bath+hand towel+barmop+200TC bedsheet)', '63023100', 'towels'],
    ['Cotton Bar Mops & Industrial Shop Wipers', '63071010', 'shop-towels'],
    ['Non-Woven Disposable Salon & Spa Towels', '63071030', 'spa-towels'],
    ['Institutional Polar Fleece / Relief Blankets', '', 'fleece-blankets'],
    ['Drawstring Cotton Produce & Laundry Bags', '', 'drawstring-bags'],
    ['Perforated Microfiber Cloth Roll', '63071090', 'cleaning-cloth'],
    ['100% Cotton Microfiber Cleaning Roll', '63071010', 'cleaning-cloth'],
    ['Ribbon Cotton Bar Mops', '63071010', 'shop-towels'],
    ['Industrial Cotton Shop Towels', '63071010', 'shop-towels'],
    ['200TC White Bedsheet', '63023100', 'bed-sheets'],
    ["Men's/Boys Knitted Cotton Shirts", '610910 / 61051010', 'cotton-shirts'],
];

// Real chapter totals, UN Comtrade India exports fetched 21 Dec 2026
// (2025 vs 2024). Chapter-level demand context for watchlist items.
const CHAPTER_DEMAND = {
    '42': 'HS 42 bags: India exported $2.7B in 2025, +6.0% vs 2024 (UN Comtrade)',
    '48': 'HS 48 paper/paperboard: India exported $2.6B in 2025, +1.2% vs 2024 (UN Comtrade)',
    '61': 'HS 61 knitted garments: India exported $7.9B in 2025, +6.6% vs 2024 (UN Comtrade)',
    '63': 'HS 63 home textiles: India exported $6.1B in 2025, +2.7% vs 2024 (UN Comtrade)',
};

function watchlistLink(slug) {
    return slug ? `https://www.exportersindia.com/buyers/${slug}.htm`
        : 'https://www.exportersindia.com/buyers.htm';
}

/** Rotating slice of the watchlist so daily posts stay readable. */
export function watchlistPicks(count, dayNumber) {
    const start = ((dayNumber * count) % WATCHLIST.length + WATCHLIST.length) % WATCHLIST.length;
    return Array.from({ length: count }, (_, i) => WATCHLIST[(start + i) % WATCHLIST.length]);
}

function watchlistLines(items) {
    const seenChapters = new Set();
    return items.map(([name, hs, slug, note]) => {
        const chapter = hs.slice(0, 2);
        const demand = CHAPTER_DEMAND[chapter];
        // Chapter demand once per message, not repeated per product.
        const showDemand = demand && !seenChapters.has(chapter);
        if (demand) seenChapters.add(chapter);
        return `• *${name}*${hs ? ` (HS ${hs})` : ''}` +
            (note ? `\n  ${note}` : '') +
            (showDemand ? `\n  ${demand}`
                : demand ? ''
                    : '\n  Demand: estimate only — buyers link par real leads dekho') +
            `\n  🔗 ${watchlistLink(slug)}`;
    }).join('\n');
}

function istDateKey(now = new Date()) {
    return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function istWeekStart(now = new Date()) {
    const d = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d;
}

const SYSTEM = [
    'You are an export business advisor for a beginner exporter in India.',
    'Write for WhatsApp: plain text, short lines, no markdown tables, no code blocks.',
    'Use *bold* only for product/company names. Prices in USD with ~ for estimates.',
    'Never invent a company, email, phone or website.',
].join(' ');

export class ExportService {
    constructor({ llm = null, http = axios } = {}) {
        this.llm = llm || new AssistLlmRouter();
        this.http = http;
        this._cache = new Map();
        this._snap = null; // annual data — fetch once per process
        this._comtradeCooldownUntil = 0;
    }

    async _ask(userBlock, maxTokens = 900) {
        const { text } = await this.llm.completeChat({
            systemPrompt: SYSTEM, history: [], userBlock,
            maxTokens, temperature: 0.6, maxChars: 3500,
        });
        return String(text || '').trim();
    }

    /** Real India export totals by HS chapter from UN Comtrade (free preview API). */
    async _comtrade(year) {
        const url = 'https://comtradeapi.un.org/public/v1/preview/C/A/HS' +
            `?reporterCode=699&period=${year}&flowCode=X&partnerCode=0&cmdCode=AG2`;
        const { data } = await this.http.get(url, { timeout: 30000 });
        const rows = (data?.data || []).filter((r) => r.primaryValue > 0);
        if (!rows.length) throw new Error(`no Comtrade data for ${year}`);
        return new Map(rows.map((r) => [r.cmdCode, r.primaryValue]));
    }

    async _tradeSnapshot() {
        if (this._snap) return this._snap;
        // Preview API rate-limits hard (429 seen live 14 Dec): after a 429
        // stop calling it for hours instead of retrying other years.
        if (Date.now() < this._comtradeCooldownUntil) return BUNDLED_SNAP;
        const thisYear = new Date().getFullYear();
        for (const year of [thisYear - 1, thisYear - 2]) {
            try {
                // Sequential, not parallel — burst calls trip the limit.
                const now = await this._comtrade(year);
                const prev = await this._comtrade(year - 1);
                const lines = Object.entries(CHAPTERS)
                    .filter(([code]) => now.has(code))
                    .map(([code, name]) => {
                        const v = now.get(code);
                        const growth = prev.has(code)
                            ? ((v - prev.get(code)) / prev.get(code)) * 100 : 0;
                        return { code, name, v, growth };
                    })
                    .sort((a, b) => b.growth - a.growth)
                    .slice(0, 12)
                    .map((r) => `HS ${r.code} ${r.name}: $${(r.v / 1e9).toFixed(1)}B in ${year}, ` +
                        `${r.growth >= 0 ? '+' : ''}${r.growth.toFixed(1)}% vs ${year - 1}`);
                this._snap = { year, lines };
                return this._snap;
            } catch (err) {
                logger.warn(`Export Comtrade ${year} failed: ${err.message}`);
                if (err.response?.status === 429) {
                    this._comtradeCooldownUntil = Date.now() + 6 * 3600e3;
                    return BUNDLED_SNAP;
                }
            }
        }
        return BUNDLED_SNAP;
    }

    /** Real buy leads from an ExportersIndia product page. */
    async _buyLeads(slug, limit = 4) {
        const url = `https://www.exportersindia.com/buyers/${slug}.htm`;
        const { data } = await this.http.get(url, {
            timeout: 30000, headers: { 'User-Agent': UA },
        });
        const text = String(data)
            .replace(/<script.*?<\/script>|<style.*?<\/style>/gis, '')
            .replace(/<[^>]+>/g, '\n');
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const leads = [];
        for (let i = 0; i < lines.length && leads.length < limit; i += 1) {
            if (!/^Looking for /i.test(lines[i])) continue;
            const title = lines[i].replace(/^Looking for /i, '');
            let place = '';
            for (let j = i + 1; j < Math.min(i + 5, lines.length); j += 1) {
                if (/^[\w .'-]+,\s*[\w .'-]+(,\s*[\w .'-]+)?$/.test(lines[j]) &&
                    !/interested|buying/i.test(lines[j])) { place = lines[j]; break; }
            }
            if (place && !leads.some((l) => l.title === title && l.place === place)) {
                leads.push({ title, place });
            }
        }
        return { url, leads };
    }

    async dailyProducts() {
        const key = `products-${istDateKey()}`;
        if (this._cache.has(key)) return this._cache.get(key);
        const today = new Date().toLocaleDateString('en-IN', {
            timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
        });
        const snap = await this._tradeSnapshot().catch(() => null);
        const dataBlock = snap
            ? [`REAL DATA — India exports by category (UN Comtrade, official):`,
                ...snap.lines, '',
                'Pick the top 5 beginner-friendly products from these growing categories.']
            : ['Pick the top 5 products a beginner in India can export with low investment.'];
        const body = await this._ask([
            `Today is ${today}.`, ...dataBlock,
            'For each product, exactly this shape:',
            '',
            '1. *Product name*',
            'Demand: top 2-3 importing countries + why',
            'Export price: ~$X per ton/kg/piece (estimate)',
            'Margin: approx % for a small exporter',
            'Start cost: rough INR for first small shipment',
            '',
            'End with: "💡 Best pick today: <product> -> <country>, <one-line reason>".',
            'Keep under 2200 characters.',
        ].join('\n'));
        const source = snap
            ? `📊 Source: UN Comtrade India export data ${snap.year}. Prices/margins are estimates.`
            : 'ℹ️ Prices/margins are estimates.';
        const dayNumber = Math.floor(Date.parse(istDateKey()) / 86400e3);
        const watch = '👁 *YOUR WATCHLIST — aaj ke 5*\n' +
            watchlistLines(watchlistPicks(5, dayNumber));
        const msg = `${BAR}\n🌍 *EXPORT DAILY — ${today}*\n${BAR}\n\n${body}\n\n${watch}\n\n${source}\n` +
            '`/export buyers` for real buy leads, `/export watchlist` for full list, ' +
            '`/export <product>` for details.';
        // Estimates-only fallback is not cached for the day, so a later
        // /export can still pick up real data once the limit clears.
        // ponytail: repeat fallback calls re-run the LLM; add a short
        // TTL cache if that ever gets spammed.
        if (snap) this._cache.set(key, msg);
        return msg;
    }

    async weeklyBuyers() {
        const key = `buyers-${istDateKey(istWeekStart())}`;
        if (this._cache.has(key)) return this._cache.get(key);
        const weekNum = Math.floor(istWeekStart().getTime() / (7 * 86400e3));
        // Watchlist products first (rotating 3/week); slug-less entries
        // (HPL) are skipped for leads.
        const picks = watchlistPicks(6, weekNum)
            .filter(([, , slug]) => slug)
            .slice(0, 3)
            .map(([name, , slug]) => [name, slug]);
        const sections = [];
        for (const [name, slug] of picks) {
            try {
                const { url, leads } = await this._buyLeads(slug);
                if (!leads.length) continue;
                sections.push(`*${name}* — ${leads.length} live buy leads\n` +
                    leads.map((l, i) => `${i + 1}. ${l.title} — ${l.place}`).join('\n') +
                    `\n🔗 ${url}`);
            } catch (err) {
                logger.warn(`Export buy leads ${slug} failed: ${err.message}`);
            }
        }
        if (!sections.length) {
            // Real leads unreachable (site down/blocked): fall back to
            // well-known importers from the LLM, labelled as such.
            logger.warn('Export buy leads empty, using LLM fallback');
            const names = picks.map(([name]) => name).join(', ');
            const body = await this._ask([
                `List 2-3 real, well-known importer/distributor companies each for: ${names}.`,
                'Shape: *Product* then "1. Company — Country, buys what".',
                'No invented contact details. Keep under 2000 characters.',
            ].join('\n'));
            const msg = `${BAR}\n👥 *EXPORT BUYERS — THIS WEEK*\n${BAR}\n\n${body}\n\n` +
                'ℹ️ Live buy leads site abhi nahi khul raha, ye AI-suggested bade importers hain. ' +
                'Google/LinkedIn par verify karke hi contact karo.';
            this._cache.set(key, msg);
            return msg;
        }
        const msg = `${BAR}\n👥 *EXPORT BUYERS — THIS WEEK*\n${BAR}\n\n` +
            'Real buy leads posted on ExportersIndia:\n\n' + sections.join('\n\n') +
            '\n\nℹ️ Buyer contact details are on the linked page (free account needed there). ' +
            'Verify every buyer before sending money or goods. Never pay an advance to an unknown "buyer".';
        this._cache.set(key, msg);
        return msg;
    }

    watchlistMessage() {
        return `${BAR}\n👁 *EXPORT WATCHLIST* (${WATCHLIST.length} products)\n${BAR}\n\n` +
            watchlistLines(WATCHLIST) +
            '\n\nRoz subah 9 baje wale post mein inme se 5 rotate honge, ' +
            'Monday buyers bhi inhi products ke pehle aayenge.\n' +
            '`/export <product>` kisi ek ki detail ke liye.';
    }

    async productDeepDive(product) {
        const name = String(product || '').trim().slice(0, 60);
        const key = `product-${istDateKey()}-${name.toLowerCase()}`;
        if (this._cache.has(key)) return this._cache.get(key);
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        let leadsBlock = '';
        try {
            const { url, leads } = await this._buyLeads(slug);
            if (leads.length) {
                leadsBlock = `\n\n👥 *Live buy leads (${leads.length})*\n` +
                    leads.map((l, i) => `${i + 1}. ${l.title} — ${l.place}`).join('\n') +
                    `\n🔗 ${url}`;
            }
        } catch { /* no leads page for this product — deep dive only */ }
        const body = await this._ask([
            `Deep dive for a beginner in India who wants to export: ${name}`,
            'Short WhatsApp-friendly sections:',
            '1. Demand: top importing countries + trend',
            '2. Price: India buying price vs export price, margin %',
            '3. Quality/packing: grades, packing, certificates needed',
            '4. Start: minimum order, rough first-shipment cost in INR, documents (IEC etc.)',
            '5. Risks: 2-3 honest risks',
            'Keep under 2400 characters.',
        ].join('\n'), 1100);
        const msg = `${BAR}\n📦 *EXPORT: ${name.toUpperCase()}*\n${BAR}\n\n${body}${leadsBlock}\n\n` +
            'ℹ️ Prices are estimates — verify before investing.';
        this._cache.set(key, msg);
        return msg;
    }
}

export const exportService = new ExportService();
