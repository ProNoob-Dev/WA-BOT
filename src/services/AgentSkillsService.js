/**
 * Agent skills auto-post (/skills, /skillson) — real GitHub data only.
 * Pool from GitHub Search API (topic:agent-skills / claude-skills),
 * cached per IST day. Stars/links always live-fetched, never invented.
 * Explanation: LLM English rewrite grounded strictly in the repo
 * description + README excerpt; falls back to the raw description.
 * If GitHub is unreachable, seed repos are fetched individually, then a
 * bundled real snapshot (agentSkillsSnapshot.json, fetched 2026-12-17).
 * A bad GITHUB_TOKEN (401) is dropped and the call retried unauthenticated:
 * the Koyeb env token was invalid and broke every call on 17 Dec 2026.
 */

import axios from 'axios';
import AssistLlmRouter from './AssistLlmRouter.js';
import { logger } from '../utils/logger.js';
import snapshot from './agentSkillsSnapshot.json' with { type: 'json' };

const SEARCH_URL = 'https://api.github.com/search/repositories';
const API_HEADERS = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'whatsapp-course-bot',
};
// Optional token lifts the unauthenticated search rate limit (10/min).
if (process.env.GITHUB_TOKEN) {
    API_HEADERS.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
}

const QUERIES = [
    'topic:agent-skills stars:>100 fork:false archived:false',
    'topic:claude-skills stars:>100 fork:false archived:false',
    'topic:cursor-rules stars:>100 fork:false archived:false',
];

// Known real repos, only used when search fails (stars still live-fetched).
const SEED_REPOS = [
    'DietrichGebert/ponytail',
    'Leonxlnx/taste-skill',
    'addyosmani/agent-skills',
    'anthropics/skills',
    'morluto/rea',
];

const AGENT_KEYWORDS = [
    [/claude/, 'Claude'],
    [/cursor/, 'Cursor'],
    [/gemini/, 'Gemini'],
    [/codex|openai/, 'Codex'],
    [/copilot/, 'Copilot'],
    [/windsurf/, 'Windsurf'],
    [/antigravity/, 'Antigravity'],
];

const SYSTEM = [
    'You explain a GitHub agent-skill repo for WhatsApp, in simple English.',
    'Write exactly 2-3 short lines: what it is, what it helps with, who it is best for.',
    'Use ONLY facts from the given description/README. Never invent features, numbers or claims.',
    'Plain text, no markdown, no headings, no bullet points.',
].join(' ');

function istDateKey(now = new Date()) {
    return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

export function formatStars(n) {
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k`;
    return String(n);
}

export function agentsFor(repo) {
    const hay = `${repo.fullName} ${repo.description} ${(repo.topics || []).join(' ')}`.toLowerCase();
    const agents = AGENT_KEYWORDS.filter(([re]) => re.test(hay)).map(([, name]) => name);
    return agents.length ? agents.join(', ') : 'AI agents';
}

export function prettyName(name) {
    return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function mapItem(item) {
    return {
        fullName: item.full_name,
        name: item.name,
        description: (item.description || '').trim(),
        stars: item.stargazers_count || 0,
        topics: item.topics || [],
        pushedAt: item.pushed_at || '',
        url: item.html_url,
    };
}

export class AgentSkillsService {
    constructor({ llm = null, http = axios } = {}) {
        this.llm = llm || new AssistLlmRouter();
        this.http = http;
        this._poolCache = null; // { day, pool }
        this._explainCache = new Map(); // fullName -> text (per process)
    }

    /** GET GitHub; on 401 drop the (bad) token and retry unauthenticated. */
    async _get(url, opts = {}) {
        try {
            return await this.http.get(url, { ...opts, headers: { ...API_HEADERS, ...opts.headers }, timeout: 15000 });
        } catch (err) {
            if (err.response?.status !== 401 || !API_HEADERS.Authorization) throw err;
            logger.warn('Agent skills: GITHUB_TOKEN rejected (401), retrying without auth');
            delete API_HEADERS.Authorization;
            return this.http.get(url, { ...opts, headers: { ...API_HEADERS, ...opts.headers }, timeout: 15000 });
        }
    }

    async _search(query) {
        const resp = await this._get(SEARCH_URL, {
            params: { q: query, sort: 'stars', order: 'desc', per_page: 30 },
        });
        return (resp.data?.items || []).map(mapItem);
    }

    async _seedPool() {
        const pool = [];
        for (const fullName of SEED_REPOS) {
            try {
                const resp = await this._get(`https://api.github.com/repos/${fullName}`);
                if (resp.data?.full_name) pool.push(mapItem(resp.data));
            } catch (err) {
                logger.warn(`Agent skills seed ${fullName} failed: ${err.message}`);
            }
        }
        return pool;
    }

    /** Today's pool: deduped, described, recently pushed, stars desc. */
    async pool() {
        const day = istDateKey();
        if (this._poolCache?.day === day) return this._poolCache.pool;

        const byName = new Map();
        for (const query of QUERIES) {
            try {
                for (const repo of await this._search(query)) {
                    if (!byName.has(repo.fullName)) byName.set(repo.fullName, repo);
                }
            } catch (err) {
                logger.warn(`Agent skills search failed (${query}): ${err.message}`);
            }
        }
        let pool = [...byName.values()];
        if (pool.length < 3) pool = await this._seedPool();
        if (!pool.length) {
            logger.warn(`Agent skills: GitHub unreachable, using bundled snapshot (${snapshot.fetchedAt})`);
            pool = snapshot.pool;
        }

        // Snapshot entries were fresh at fetch time; don't age them out.
        const cutoff = (pool === snapshot.pool ? Date.parse(snapshot.fetchedAt) : Date.now()) - 180 * 86400000;
        pool = pool
            .filter((r) => r.description && r.stars >= 100)
            .filter((r) => !r.pushedAt || Date.parse(r.pushedAt) >= cutoff)
            .sort((a, b) => b.stars - a.stars)
            .slice(0, 60);
        if (!pool.length) throw new Error('No agent skills repos passed filters');

        this._poolCache = { day, pool };
        return pool;
    }

    async _readmeExcerpt(fullName) {
        try {
            const resp = await this._get(`https://api.github.com/repos/${fullName}/readme`, {
                headers: { Accept: 'application/vnd.github.raw+json' },
            });
            return String(resp.data || '')
                .replace(/<[^>]+>/g, ' ')
                .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 1500);
        } catch {
            return '';
        }
    }

    /** 2-3 line English explanation, grounded; raw description on failure. */
    async explain(repo) {
        if (this._explainCache.has(repo.fullName)) return this._explainCache.get(repo.fullName);
        let text = repo.description;
        try {
            const readme = await this._readmeExcerpt(repo.fullName);
            const { text: out } = await this.llm.completeChat({
                systemPrompt: SYSTEM,
                history: [],
                userBlock: `Repo: ${repo.fullName}\nDescription: ${repo.description}\nREADME excerpt: ${readme || '(none)'}`,
                maxTokens: 220,
                temperature: 0.5,
                maxChars: 600,
            });
            const clean = String(out || '').trim();
            if (clean.length >= 40) text = clean;
        } catch (err) {
            logger.warn(`Agent skills explain failed for ${repo.fullName}: ${err.message}`);
        }
        this._explainCache.set(repo.fullName, text);
        return text;
    }

    /** First `count` pool repos not in exclude (per-group dedup). */
    async pick(exclude = new Set(), count = 3) {
        const pool = await this.pool();
        const picked = pool.filter((r) => !exclude.has(r.fullName)).slice(0, count);
        // Pool exhausted for this group: start over from the top.
        return picked.length ? picked : pool.slice(0, count);
    }

    async formatPost(repos) {
        const lines = ["🤖 *Today's Best Agent Skills*", ''];
        for (let i = 0; i < repos.length; i++) {
            const repo = repos[i];
            lines.push(`${i + 1}. *${prettyName(repo.name)}* — ${agentsFor(repo)}`);
            lines.push(await this.explain(repo));
            lines.push(`⭐ ${formatStars(repo.stars)} stars | github.com/${repo.fullName}`);
            lines.push('');
        }
        lines.push('New skills here every Mon, Wed and Fri at 10 AM. Use `/skillsoff` to stop.');
        return lines.join('\n').trim();
    }

    /** Post text for a group (dedup-aware) or DM (today's top 3). */
    async postForGroup(groupManager, groupId) {
        const exclude = groupId
            ? await groupManager.getPostedSkillRepos(groupId)
            : new Set();
        const repos = await this.pick(exclude);
        const text = await this.formatPost(repos);
        return { text, repos };
    }
}

export const agentSkillsService = new AgentSkillsService();
