/**
 * Export business intel for /export:
 *   /export            -> today's top export products from India
 *   /export buyers     -> this week's buyers for those products
 *   /export <product>  -> deep dive on one product
 *
 * Data comes from the bot's LLM router (no live trade-data API), so
 * prices/margins are estimates and buyer names are well-known importers
 * from model knowledge — the messages say so plainly. Products are
 * cached per IST day and buyers per ISO week so repeat commands in a
 * group do not burn LLM quota or give different answers.
 */

import AssistLlmRouter from './AssistLlmRouter.js';
import { logger } from '../utils/logger.js';

const BAR = '━'.repeat(27);

function istDateKey(now = new Date()) {
    return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function istWeekKey(now = new Date()) {
    const d = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const day = (d.getDay() + 6) % 7; // Mon=0
    d.setDate(d.getDate() - day);
    return `week-${istDateKey(d)}`;
}

const SYSTEM = [
    'You are an export business advisor for a beginner exporter in India.',
    'Write for WhatsApp: plain text, short lines, no markdown tables, no code blocks.',
    'Use *bold* only for product/company names. Prices in USD with ~ for estimates.',
    'Never invent a company, email, phone or website. Only name real, well-known',
    'importer/distributor companies you are confident exist, and never give contact',
    'details you are not sure of — say "search on Google/LinkedIn" instead.',
].join(' ');

export class ExportService {
    constructor({ llm = null } = {}) {
        this.llm = llm || new AssistLlmRouter();
        this._cache = new Map();
    }

    async _ask(userBlock, maxTokens = 900) {
        const { text } = await this.llm.completeChat({
            systemPrompt: SYSTEM,
            history: [],
            userBlock,
            maxTokens,
            temperature: 0.6,
            maxChars: 3500,
        });
        return String(text || '').trim();
    }

    async dailyProducts() {
        const key = `products-${istDateKey()}`;
        if (this._cache.has(key)) return this._cache.get(key);
        const today = new Date().toLocaleDateString('en-IN', {
            timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
        });
        const body = await this._ask([
            `Today is ${today}. Give the top 5 products a beginner in India can export right now`,
            'with low starting investment. Mix categories (agri/spices, textiles, handicraft,',
            'food, home goods) and rotate picks day to day. For each product, exactly this shape:',
            '',
            '1. *Product name*',
            'Demand: top 2-3 importing countries + why demand is strong',
            'Export price: ~$X per ton/kg/piece',
            'Margin: approx % for a small exporter',
            'Start cost: rough INR needed for first small shipment',
            'Competition: low/medium/high + main rival country',
            '',
            'End with one line: "💡 Best pick today: <product> -> <country>, <one-line reason>".',
            'Keep the whole answer under 2200 characters.',
        ].join('\n'));
        const msg = `${BAR}\n🌍 *EXPORT DAILY — ${today}*\n${BAR}\n\n${body}\n\n` +
            'ℹ️ Prices/margins are estimates. `/export buyers` for buyers, `/export <product>` for details.';
        this._cache.set(key, msg);
        return msg;
    }

    async weeklyBuyers() {
        const key = `buyers-${istWeekKey()}`;
        if (this._cache.has(key)) return this._cache.get(key);
        const products = await this.dailyProducts();
        const body = await this._ask([
            'Below is today\'s export product list for a beginner in India.',
            'For the top 3 products, list 2-3 real, well-known importer/distributor',
            'companies each that buy this product. Shape per product:',
            '',
            '*Product name*',
            '1. Company name — Country',
            '   Buys: what exactly, approx scale if known',
            '   Reach: their official website domain if you are sure, else "search Google/LinkedIn"',
            '',
            'End with 3 short tips for first outreach to these buyers.',
            'Keep the whole answer under 2600 characters.',
            '',
            'PRODUCT LIST:',
            products.slice(0, 2200),
        ].join('\n'), 1100);
        const msg = `${BAR}\n👥 *EXPORT BUYERS — THIS WEEK*\n${BAR}\n\n${body}\n\n` +
            'ℹ️ Verify every buyer on Google/LinkedIn before sending money or goods. ' +
            'Never pay an advance to an unknown "buyer".';
        this._cache.set(key, msg);
        return msg;
    }

    async productDeepDive(product) {
        const name = String(product || '').trim().slice(0, 60);
        const key = `product-${istDateKey()}-${name.toLowerCase()}`;
        if (this._cache.has(key)) return this._cache.get(key);
        const body = await this._ask([
            `Deep dive for a beginner in India who wants to export: ${name}`,
            'Cover, in short WhatsApp-friendly sections:',
            '1. Demand: top importing countries + market size trend',
            '2. Price: India buying price vs export price, margin %',
            '3. Quality/packing: grades, packing, shelf life, certificates needed',
            '4. Start: minimum order, rough first-shipment cost in INR, documents (IEC etc.)',
            '5. Buyers: 3 real well-known importer companies + country (no invented contacts)',
            '6. Risks: 2-3 honest risks',
            'Keep the whole answer under 2600 characters.',
        ].join('\n'), 1100);
        const msg = `${BAR}\n📦 *EXPORT: ${name.toUpperCase()}*\n${BAR}\n\n${body}\n\n` +
            'ℹ️ Estimates only — verify prices and buyers before investing.';
        this._cache.set(key, msg);
        return msg;
    }
}

export const exportService = new ExportService();
