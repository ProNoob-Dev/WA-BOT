/**
 * Agent skills auto-post (/skills, /skillson) — real GitHub data only.
 * Mix per post, total 4: 2 most popular (stars) + 1 community trending
 * (Reddit r/claudeskills top-of-week first; Reddit 403s from Koyeb, so
 * Hacker News stories fill that slot, tagged 🔥 Trending · Hacker News)
 * + 1 GitHub trending (fresh
 * repos created <=90d, stars>50, ranked by stars/day, tagged
 * 🔥 Trending · GitHub). Missing slots fill from the other pools.
 * Pools from GitHub Search API, cached per IST day. Never invented.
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
const TRENDING_TOPICS = ['agent-skills', 'claude-skills'];
const REDDIT_URL = 'https://www.reddit.com/r/claudeskills/top.json';
const REDDIT_HEADERS = {
    Accept: 'application/json',
    'User-Agent': 'whatsapp-course-bot/1.0 (agent skills trending)',
};
const HN_URL = 'https://hn.algolia.com/api/v1/search';
const HN_QUERIES = ['claude skills', 'agent skills', 'SKILL.md'];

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

export function velocity(repo, base = Date.now()) {
    const ageDays = Math.max(1, (base - Date.parse(repo.createdAt)) / 86400000);
    return repo.stars / ageDays;
}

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
        createdAt: item.created_at || '',
        url: item.html_url,
        fork: !!item.fork,
        archived: !!item.archived,
    };
}

const GH_RESERVED = new Set(['topics', 'search', 'orgs', 'users', 'features', 'about', 'login', 'join', 'settings', 'marketplace', 'explore', 'sponsors', 'collections', 'trending', 'apps']);

/** owner/repo pairs from github.com links in text, deduped. */
export function extractGithubRepos(text) {
    const out = [];
    const seen = new Set();
    for (const m of String(text || '').matchAll(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/g)) {
        const owner = m[1];
        const repo = m[2].replace(/\.git$/, '').replace(/[.)\]]+$/, '');
        const full = `${owner}/${repo}`;
        if (GH_RESERVED.has(owner.toLowerCase()) || !repo || seen.has(full.toLowerCase())) continue;
        seen.add(full.toLowerCase());
        out.push(full);
    }
    return out;
}

/** Reddit Listing -> posts with GitHub links, upvotes desc, newest tie-break. */
export function parseRedditPosts(data) {
    const children = data?.data?.children || [];
    return children
        .map((c) => c.data || {})
        .filter((d) => !d.stickied)
        .map((d) => ({
            title: d.title || '',
            ups: d.ups || d.score || 0,
            createdUtc: d.created_utc || 0,
            repos: extractGithubRepos(`${d.title || ''} ${d.selftext || ''} ${d.url || ''}`),
        }))
        .filter((d) => d.repos.length)
        .sort((a, b) => b.ups - a.ups || b.createdUtc - a.createdUtc);
}

/** HN Algolia hits -> stories with GitHub links, points desc, newest tie-break. */
export function parseHnStories(hits) {
    const byId = new Map();
    for (const h of hits || []) {
        const story = {
            title: h.title || '',
            ups: h.points || 0,
            createdUtc: h.created_at_i || 0,
            repos: extractGithubRepos(`${h.title || ''} ${h.story_text || ''} ${h.url || ''}`),
        };
        if (!story.repos.length) continue;
        const key = h.objectID || story.title;
        if (!byId.has(key) || byId.get(key).ups < story.ups) byId.set(key, story);
    }
    return [...byId.values()].sort((a, b) => b.ups - a.ups || b.createdUtc - a.createdUtc);
}

export class AgentSkillsService {
    constructor({ llm = null, http = axios } = {}) {
        this.llm = llm || new AssistLlmRouter();
        this.http = http;
        this._poolCache = null; // { day, pool, trending, communityTrending }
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

    /** Enrich community posts (Reddit/HN) via GitHub, same filters/rank. */
    async _enrichCommunity(posts, source) {
        const out = [];
        const seen = new Set();
        for (const post of posts) {
            for (const fullName of post.repos) {
                if (out.length >= 10 || seen.has(fullName.toLowerCase())) continue;
                seen.add(fullName.toLowerCase());
                try {
                    const resp = await this._get(`https://api.github.com/repos/${fullName}`);
                    if (!resp.data?.full_name) continue;
                    const repo = mapItem(resp.data);
                    if (!repo.description || repo.stars < 25 || repo.fork || repo.archived) continue;
                    if (repo.pushedAt && Date.parse(repo.pushedAt) < Date.now() - 180 * 86400000) continue;
                    out.push({ ...repo, source, communityTitle: post.title, communityScore: post.ups });
                } catch (err) {
                    logger.warn(`Agent skills ${source} enrich ${fullName} failed: ${err.message}`);
                }
            }
            if (out.length >= 10) break;
        }
        return out;
    }

    /**
     * Trending from Reddit r/claudeskills top-of-week. Returns [] on any
     * failure. Never sends the GitHub token to Reddit (own headers).
     */
    async _redditTrending() {
        try {
            const resp = await this.http.get(REDDIT_URL, {
                params: { t: 'week', limit: 50, raw_json: 1 },
                headers: REDDIT_HEADERS,
                timeout: 10000,
            });
            const out = await this._enrichCommunity(parseRedditPosts(resp.data), 'reddit');
            if (out.length) logger.info(`Agent skills trending source: Reddit r/claudeskills (${out.length} repos)`);
            return out;
        } catch (err) {
            logger.warn(`Agent skills Reddit fetch failed: ${err.message}`);
            return [];
        }
    }

    /**
     * Hacker News fallback for the community slot (Reddit 403s from Koyeb):
     * recent stories via Algolia, no login, GitHub links enriched as above.
     * Returns [] on any failure. Never sends the GitHub token to HN.
     */
    async _hackerNewsTrending() {
        const since = Math.floor(Date.now() / 1000) - 30 * 86400;
        const hits = [];
        for (const query of HN_QUERIES) {
            try {
                const resp = await this.http.get(HN_URL, {
                    params: { query, tags: 'story', hitsPerPage: 50, numericFilters: `created_at_i>${since}` },
                    headers: REDDIT_HEADERS,
                    timeout: 10000,
                });
                hits.push(...(resp.data?.hits || []));
            } catch (err) {
                logger.warn(`Agent skills Hacker News fetch failed (${query}): ${err.message}`);
            }
        }
        const out = await this._enrichCommunity(parseHnStories(hits), 'hackernews');
        if (out.length) logger.info(`Agent skills trending source: Hacker News (${out.length} repos)`);
        return out;
    }

    /** Today's pools: popular + community trending (Reddit, else HN) + GitHub trending. */
    async pools() {
        const day = istDateKey();
        if (this._poolCache?.day === day) return this._poolCache;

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

        // Fresh trending: created <=90d, stars>50, pushed <=45d, by velocity.
        const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
        const trendByName = new Map();
        for (const topic of TRENDING_TOPICS) {
            const query = `topic:${topic} stars:>50 created:>=${since} fork:false archived:false`;
            try {
                for (const repo of await this._search(query)) {
                    if (!trendByName.has(repo.fullName)) trendByName.set(repo.fullName, repo);
                }
            } catch (err) {
                logger.warn(`Agent skills trending search failed (${topic}): ${err.message}`);
            }
        }
        let trending = [...trendByName.values()];
        let base = Date.now();
        let fromSnapshot = false;
        if (!pool.length && !trending.length) {
            fromSnapshot = true;
            logger.warn(`Agent skills: GitHub unreachable, using bundled snapshot (${snapshot.fetchedAt})`);
            pool = snapshot.pool;
            trending = snapshot.trending || [];
            base = Date.parse(snapshot.fetchedAt); // snapshot was fresh at fetch
        }
        // Trending search failed but popular worked: derive from pool ages.
        if (!trending.length) trending = pool;
        // Community slot: Reddit first, Hacker News if Reddit is blocked/
        // empty. Skipped on snapshot (GitHub down, enrich would fail).
        // Both empty -> slot fills from GitHub trending.
        let communityTrending = [];
        if (!fromSnapshot) {
            communityTrending = await this._redditTrending();
            if (!communityTrending.length) communityTrending = await this._hackerNewsTrending();
        }
        if (!communityTrending.length && !fromSnapshot) {
            logger.info('Agent skills community trending unavailable, slot fills from GitHub trending');
        }

        pool = pool
            .filter((r) => r.description && r.stars >= 100)
            .filter((r) => !r.pushedAt || Date.parse(r.pushedAt) >= base - 180 * 86400000)
            .sort((a, b) => b.stars - a.stars)
            .slice(0, 60);
        trending = trending
            .filter((r) => r.description && r.stars > 50 && r.createdAt)
            .filter((r) => Date.parse(r.createdAt) >= base - 90 * 86400000)
            .filter((r) => !r.pushedAt || Date.parse(r.pushedAt) >= base - 45 * 86400000)
            .sort((a, b) => velocity(b, base) - velocity(a, base))
            .slice(0, 30);
        if (!pool.length && !trending.length) throw new Error('No agent skills repos passed filters');

        this._poolCache = { day, pool, trending, communityTrending };
        return this._poolCache;
    }

    async pool() {
        return (await this.pools()).pool;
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
                userBlock: `Repo: ${repo.fullName}\nDescription: ${repo.description}${repo.communityTitle ? `\n${repo.source === 'hackernews' ? 'Hacker News' : 'Reddit'} post title: ${repo.communityTitle}` : ''}\nREADME excerpt: ${readme || '(none)'}`,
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

    /** Mix total 4: 2 popular + 1 community trending + 1 GitHub trending. */
    async pick(exclude = new Set(), count = 4) {
        const { pool, trending, communityTrending = [] } = await this.pools();
        const take = (list, n, taken, tagSource = null) => {
            const out = [];
            for (const r of list) {
                if (out.length >= n) break;
                if (exclude.has(r.fullName) || taken.has(r.fullName)) continue;
                taken.add(r.fullName);
                out.push(tagSource ? { ...r, trending: true, source: tagSource === 'community' ? (r.source || 'reddit') : tagSource } : r);
            }
            return out;
        };
        const attempt = () => {
            const taken = new Set();
            const picked = take(pool, Math.min(2, count), taken);
            if (count >= 3) picked.push(...take(communityTrending, 1, taken, 'community'));
            if (count >= 4) picked.push(...take(trending, 1, taken, 'github'));
            // Fill missing slots from other pools, tags kept honest.
            if (picked.length < count) picked.push(...take(trending, count - picked.length, taken, 'github'));
            if (picked.length < count) picked.push(...take(communityTrending, count - picked.length, taken, 'community'));
            if (picked.length < count) picked.push(...take(pool, count - picked.length, taken));
            return picked;
        };
        const picked = attempt();
        if (picked.length) return picked;
        // Pool exhausted for this group: start over from the top.
        exclude = new Set();
        return attempt();
    }

    async formatPost(repos) {
        const lines = ["🤖 *Today's Best Agent Skills*", ''];
        for (let i = 0; i < repos.length; i++) {
            const repo = repos[i];
            lines.push(`${i + 1}. *${prettyName(repo.name)}* — ${agentsFor(repo)}${repo.trending ? ` · 🔥 Trending · ${repo.source === 'reddit' ? 'Reddit' : repo.source === 'hackernews' ? 'Hacker News' : 'GitHub'}` : ''}`);
            lines.push(await this.explain(repo));
            lines.push(`⭐ ${formatStars(repo.stars)} stars | github.com/${repo.fullName}`);
            lines.push('');
        }
        lines.push('New skills here every Mon, Wed and Fri at 10:17 AM. Use `/skillsoff` to stop.');
        return lines.join('\n').trim();
    }

    /** Post text for a group (dedup-aware) or DM (today's top 4). */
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
