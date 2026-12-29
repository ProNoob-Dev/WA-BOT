/**
 * Per-chat send queue (ported from WhatsAppBotMultiDevice).
 * Serializes sends per chat to avoid delivery races.
 * Lower priority number = sent sooner (cmds before bulk dumps).
 *
 * Bounded + timed: a hung send (the DM path in waMessage has no timeout of
 * its own) used to block its chat's queue forever, and a stuck chat could
 * accumulate pending sends without limit. Each item now runs under a
 * timeout, and pending depth is capped per chat and overall — when full,
 * the lowest-priority pending item is dropped (rejected) in favour of a
 * higher-priority arrival, otherwise the arrival itself is rejected.
 */

import { logger } from './logger.js';

/** Pending cap per chat. Normal bursts are a handful; 100 is far above that. */
const MAX_PENDING_PER_CHAT = 100;
/** Pending cap across all chats, so many stuck chats can't grow memory either. */
const MAX_PENDING_TOTAL = 1000;
/**
 * Per-item run timeout. Must exceed the slowest legitimate queued send:
 * group sends already time out at 20s per attempt (up to 2 attempts) plus
 * optional delivery verification, so 60s only fires on a genuine hang.
 * On timeout the item rejects and the queue moves on; the underlying send
 * may still land later, so callers must not blindly retry a timed-out send.
 */
const ITEM_TIMEOUT_MS = 60 * 1000;

export class MessageQueue {
    constructor({
        maxPendingPerChat = MAX_PENDING_PER_CHAT,
        maxPendingTotal = MAX_PENDING_TOTAL,
        itemTimeoutMs = ITEM_TIMEOUT_MS,
        messageDelayMs = 50,
    } = {}) {
        /** @type {Map<string, Array<{ run: () => Promise<unknown>, resolve: Function, reject: Function, priority: number, timeoutMs: number }>>} */
        this.queues = new Map();
        /** @type {Map<string, boolean>} */
        this.processing = new Map();
        this.maxPendingPerChat = maxPendingPerChat;
        this.maxPendingTotal = maxPendingTotal;
        this.itemTimeoutMs = itemTimeoutMs;
        this.messageDelayMs = messageDelayMs;
        this.pendingTotal = 0;
        this.dropped = 0;
        this._cleanupInterval = setInterval(() => this.cleanupEmptyQueues(), 5 * 60 * 1000);
        // Housekeeping must never keep an otherwise-idle process alive.
        if (typeof this._cleanupInterval.unref === 'function') this._cleanupInterval.unref();
    }

    cleanupEmptyQueues() {
        for (const [chatId, queue] of this.queues.entries()) {
            if (!queue.length && !this.processing.get(chatId)) {
                this.queues.delete(chatId);
                this.processing.delete(chatId);
            }
        }
    }

    /** Run one send under its timeout (timeoutMs <= 0 or non-finite disables). */
    async _runWithTimeout(item, chatId) {
        const timeoutMs = item.timeoutMs;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return item.run();
        let timer;
        try {
            return await Promise.race([
                // Deferred so a sync throw becomes a rejection, same as before.
                Promise.resolve().then(item.run),
                new Promise((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error(`messageQueue send timeout after ${timeoutMs}ms (${chatId})`)),
                        timeoutMs
                    );
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Lower number = sent sooner. Typical: DM/cmds 0–1, progress 2, bulk dumps 3+.
     * @param {string} chatId
     * @param {() => Promise<unknown>} sendFunction
     * @param {number} [priority]
     * @param {number} [timeoutMs] per-item timeout override (0 disables)
     * @returns {Promise<unknown>} rejects if dropped by the cap or timed out
     */
    enqueue(chatId, sendFunction, priority = 1, timeoutMs = this.itemTimeoutMs) {
        if (!chatId) {
            return this._runWithTimeout({ run: sendFunction, timeoutMs }, chatId);
        }

        return new Promise((resolve, reject) => {
            if (!this.queues.has(chatId)) {
                this.queues.set(chatId, []);
            }
            const queue = this.queues.get(chatId);

            if (queue.length >= this.maxPendingPerChat || this.pendingTotal >= this.maxPendingTotal) {
                // Full: only a strictly higher-priority arrival may displace
                // the worst pending item in this chat; otherwise it is dropped.
                const worst = queue[queue.length - 1]; // queue stays priority-sorted
                if (worst && priority < worst.priority) {
                    queue.pop();
                    this.pendingTotal -= 1;
                    this.dropped += 1;
                    worst.reject(new Error(`messageQueue full for ${chatId}: dropped low-priority send`));
                } else {
                    this.dropped += 1;
                    reject(new Error(`messageQueue full for ${chatId}: send dropped (pending cap reached)`));
                    return;
                }
            }

            queue.push({ run: sendFunction, resolve, reject, priority, timeoutMs });
            this.pendingTotal += 1;
            queue.sort((a, b) => a.priority - b.priority);

            if (!this.processing.get(chatId)) {
                // Claim + microtask so a sync burst of enqueues can all land before drain
                this.processing.set(chatId, true);
                queueMicrotask(() => {
                    void this.processQueue(chatId);
                });
            }
        });
    }

    async processQueue(chatId) {
        const queue = this.queues.get(chatId);
        try {
            while (queue?.length) {
                const item = queue.shift();
                this.pendingTotal -= 1;
                if (!item) continue;
                try {
                    const result = await this._runWithTimeout(item, chatId);
                    item.resolve(result);
                } catch (err) {
                    item.reject(err);
                }
                if (queue.length > 0) {
                    await new Promise((r) => setTimeout(r, this.messageDelayMs));
                }
            }
        } catch (err) {
            logger.warn(`messageQueue drain error for ${chatId}: ${err?.message || err}`);
        } finally {
            this.processing.set(chatId, false);
            if (this.queues.get(chatId)?.length) {
                this.processing.set(chatId, true);
                queueMicrotask(() => {
                    void this.processQueue(chatId);
                });
            } else {
                this.queues.delete(chatId);
                this.processing.delete(chatId);
            }
        }
    }

    destroy() {
        clearInterval(this._cleanupInterval);
        // Reject pending items instead of leaving their promises hanging.
        for (const queue of this.queues.values()) {
            for (const item of queue) item.reject(new Error('messageQueue destroyed'));
        }
        this.queues.clear();
        this.processing.clear();
        this.pendingTotal = 0;
    }

    /** Live queue depth for dashboard. */
    stats() {
        let processing = 0;
        for (const on of this.processing.values()) {
            if (on) processing += 1;
        }
        return { chats: this.queues.size, pending: this.pendingTotal, processing, dropped: this.dropped };
    }
}

export const messageQueue = new MessageQueue();
