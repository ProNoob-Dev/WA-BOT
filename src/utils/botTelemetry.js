/**
 * In-memory bot telemetry — live feed + counters for the mission-control dashboard.
 * Optional Mongo persist for longer analytics windows.
 */

import { getTodayDateStrIST } from './dateIST.js';
import { logger } from './logger.js';

const MAX_EVENTS = 400;
// Buffered Mongo persist: one insertMany per FLUSH_SIZE events or FLUSH_MS,
// instead of an insertOne per command. Tradeoff: a hard crash / kill -9 loses
// at most the unflushed window (<=5s, <50 events); graceful SIGTERM/SIGINT
// flushes first. Insert failures requeue for the next flush (capped at
// MAX_PENDING, oldest dropped with a warning — never silently, never throws).
const FLUSH_SIZE = 50;
const FLUSH_MS = 5000;
const MAX_PENDING = 1000;

class BotTelemetry {
    constructor() {
        /** @type {object[]} */
        this.events = [];
        /** @type {Set<(ev: object) => void>} */
        this.listeners = new Set();
        /** @type {Map<string, number>} */
        this.commandCounts = new Map();
        /** @type {Map<string, number>} */
        this.postCounts = new Map();
        this.errorCount = 0;
        this.commandOk = 0;
        this.commandFail = 0;
        this.latencySum = 0;
        this.latencyN = 0;
        this._day = '';
        /** @type {import('mongodb').Collection|null} */
        this._col = null;
        /** @type {object[]} docs awaiting insertMany */
        this._pending = [];
        this._flushTimer = null;
        this._flushing = null;
        this._shutdownHooked = false;
    }

    async init(mongoDb) {
        if (!mongoDb) return;
        this._col = mongoDb.collection('bot_events');
        this._hookShutdown();
        await this._col.createIndex({ at: 1 }, { expireAfterSeconds: 14 * 24 * 3600, name: 'bot_events_ttl' });
        await this._col.createIndex({ type: 1, at: -1 }, { name: 'bot_events_type_at' });
        await this.hydrateToday();
    }

    /** Rebuild today's counters + recent feed after redeploy. */
    async hydrateToday() {
        if (!this._col) return;
        this._rollDay();
        const day = this._day;
        const start = new Date(`${day}T00:00:00+05:30`);
        try {
            const rows = await this._col
                .find({ created_at: { $gte: start } })
                .sort({ created_at: 1 })
                .limit(2000)
                .toArray();

            this.commandCounts.clear();
            this.postCounts.clear();
            this.errorCount = 0;
            this.commandOk = 0;
            this.commandFail = 0;
            this.latencySum = 0;
            this.latencyN = 0;
            this.events = [];

            for (const row of rows) {
                const ev = {
                    id: row.id || String(row._id),
                    type: row.type,
                    at: row.at || (row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()),
                    cmd: row.cmd,
                    chatId: row.chatId,
                    senderJid: row.senderJid,
                    pushName: row.pushName,
                    kind: row.kind,
                    status: row.status,
                    ms: row.ms,
                    query: row.query,
                    title: row.title,
                    message: row.message,
                };
                this.events.push(ev);
                if (ev.type === 'command') {
                    const key = String(ev.cmd || 'unknown');
                    this.commandCounts.set(key, (this.commandCounts.get(key) || 0) + 1);
                    if (ev.status === 'ok') {
                        this.commandOk += 1;
                        if (Number.isFinite(ev.ms)) {
                            this.latencySum += ev.ms;
                            this.latencyN += 1;
                        }
                    } else if (ev.status === 'err') {
                        this.commandFail += 1;
                    }
                } else if (ev.type === 'post') {
                    const key = String(ev.kind || 'other');
                    this.postCounts.set(key, (this.postCounts.get(key) || 0) + 1);
                } else if (ev.type === 'error') {
                    this.errorCount += 1;
                }
            }
            if (this.events.length > MAX_EVENTS) {
                this.events = this.events.slice(-MAX_EVENTS);
            }
            logger.info(`📡 Telemetry hydrated: ${this.events.length} event(s) for ${day}`);
        } catch (err) {
            logger.warn(`Telemetry hydrate skipped: ${err.message}`);
        }
    }

    _rollDay() {
        const day = getTodayDateStrIST();
        if (day === this._day) return;
        this._day = day;
        this.commandCounts.clear();
        this.postCounts.clear();
        this.errorCount = 0;
        this.commandOk = 0;
        this.commandFail = 0;
        this.latencySum = 0;
        this.latencyN = 0;
    }

    _enqueue(doc) {
        this._pending.push(doc);
        this._capPending();
        if (this._pending.length >= FLUSH_SIZE) {
            void this.flush();
        } else {
            this._scheduleFlush();
        }
    }

    _capPending() {
        if (this._pending.length <= MAX_PENDING) return;
        const dropped = this._pending.length - MAX_PENDING;
        this._pending.splice(0, dropped);
        logger.warn(`Telemetry buffer full: dropped ${dropped} oldest event(s)`);
    }

    _scheduleFlush() {
        if (this._flushTimer) return;
        this._flushTimer = setTimeout(() => {
            this._flushTimer = null;
            void this.flush();
        }, FLUSH_MS);
        this._flushTimer.unref?.(); // never keep the process alive for telemetry
    }

    /** Flush buffered docs in one insertMany. Never throws. */
    async flush() {
        if (!this._col || this._pending.length === 0) return;
        if (this._flushing) return this._flushing;
        if (this._flushTimer) {
            clearTimeout(this._flushTimer);
            this._flushTimer = null;
        }
        const batch = this._pending.splice(0, this._pending.length);
        let ok = false;
        this._flushing = (async () => {
            try {
                await this._col.insertMany(batch, { ordered: false });
                ok = true;
            } catch (err) {
                // Requeue for next flush; a partial ordered:false insert may
                // duplicate some docs on retry — acceptable for analytics.
                logger.warn(`Telemetry flush failed (${batch.length} event(s) requeued): ${err.message}`);
                this._pending.unshift(...batch);
                this._capPending();
                this._scheduleFlush(); // retry after FLUSH_MS, no hot loop
            } finally {
                this._flushing = null;
                if (ok && this._pending.length >= FLUSH_SIZE) void this.flush();
                else if (ok && this._pending.length > 0) this._scheduleFlush();
            }
        })();
        return this._flushing;
    }

    _hookShutdown() {
        if (this._shutdownHooked) return;
        this._shutdownHooked = true;
        for (const signal of ['SIGTERM', 'SIGINT']) {
            process.once(signal, async () => {
                // `once` already removed us: remaining listeners own shutdown.
                const othersOwnShutdown = process.listenerCount(signal) > 0;
                try {
                    await Promise.race([
                        this.flush(),
                        new Promise((resolve) => setTimeout(resolve, 3000).unref?.()),
                    ]);
                } catch {
                    // flush() never throws; belt-and-braces, shutdown must proceed
                }
                // Sole listener: restore default termination we suppressed.
                if (!othersOwnShutdown) process.kill(process.pid, signal);
            });
        }
        process.once('beforeExit', () => void this.flush());
    }

    /**
     * @param {string} type command|post|error|system|movie
     * @param {object} [payload]
     */
    track(type, payload = {}) {
        this._rollDay();
        const ev = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            type,
            at: new Date().toISOString(),
            ...payload,
        };

        this.events.push(ev);
        if (this.events.length > MAX_EVENTS) {
            this.events.splice(0, this.events.length - MAX_EVENTS);
        }

        if (type === 'command') {
            const key = String(payload.cmd || 'unknown');
            this.commandCounts.set(key, (this.commandCounts.get(key) || 0) + 1);
            if (payload.status === 'ok') {
                this.commandOk += 1;
                if (Number.isFinite(payload.ms)) {
                    this.latencySum += payload.ms;
                    this.latencyN += 1;
                }
            } else if (payload.status === 'err') {
                this.commandFail += 1;
            }
        } else if (type === 'post') {
            const key = String(payload.kind || 'other');
            this.postCounts.set(key, (this.postCounts.get(key) || 0) + 1);
        } else if (type === 'error') {
            this.errorCount += 1;
        }

        for (const fn of this.listeners) {
            try {
                fn(ev);
            } catch {
                // ignore listener errors
            }
        }

        if (this._col && (type === 'command' || type === 'post' || type === 'error')) {
            this._enqueue({ ...ev, created_at: new Date() });
        }

        return ev;
    }

    subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    recent(limit = 80) {
        return this.events.slice(-limit).reverse();
    }

    liveStats() {
        this._rollDay();
        const commands = [...this.commandCounts.entries()]
            .map(([cmd, count]) => ({ cmd, count }))
            .sort((a, b) => b.count - a.count);
        const posts = Object.fromEntries(this.postCounts);
        return {
            day: this._day,
            commandsToday: commands,
            postsToday: posts,
            commandOk: this.commandOk,
            commandFail: this.commandFail,
            errorsToday: this.errorCount,
            avgLatencyMs: this.latencyN ? Math.round(this.latencySum / this.latencyN) : 0,
            recent: this.recent(60),
        };
    }
}

export const botTelemetry = new BotTelemetry();
export default botTelemetry;
