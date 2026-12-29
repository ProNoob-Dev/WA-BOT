/**
 * Auto-Delete Utility
 * Schedules bot messages for automatic deletion after a specified time.
 *
 * Deletions are PERSISTED. A bare `setTimeout` is lost on deploy or restart, so
 * anything pending at that moment was never deleted at all. Each schedule is
 * written to Mongo and restored at startup: entries whose time already passed
 * while the bot was down are deleted immediately, the rest are re-armed.
 *
 * The socket is resolved at delete time, never captured per message —
 * `sock` is replaced on every reconnect, so a captured reference goes stale and
 * the delete silently fails even without a restart. A wired provider wins;
 * otherwise the most recently seen socket (updated on every schedule) is used,
 * which is at least as fresh as any per-message capture.
 *
 * One sweeper timer total, armed for the earliest due entry — not one
 * setTimeout per pending message.
 */

import { logger } from './logger.js';
import { safeSendMessage } from './waMessage.js';

const AUTO_DELETE_MS = 5 * 60 * 60 * 1000; // 5 hours default
/** setTimeout overflows past 2^31-1 ms and fires immediately. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Spacing when clearing a restart backlog, so we don't burst at WhatsApp. */
const BACKLOG_SPACING_MS = 400;
/**
 * WhatsApp refuses delete-for-everyone on very old messages, so a long outage
 * would produce a burst of guaranteed failures. Drop those instead.
 */
const MAX_OVERDUE_MS = 48 * 60 * 60 * 1000;
/** A hung delete must not stall the single sweeper (matches waMessage). */
const DELETE_TIMEOUT_MS = 5000;

/** @type {import('mongodb').Collection|null} */
let _col = null;
/** @type {(() => object|null)|null} */
let _getSock = null;
/** Most recent socket seen on any schedule — fallback when no provider wired. */
let _lastSock = null;
/** @type {Map<string, { chatId: string, messageKey: object, deleteAt: number }>} docId → entry */
const entries = new Map();
/** The one sweeper timer, armed for the earliest due entry. */
let sweepTimer = null;
let sweepDueAt = Infinity;
let sweeping = false;

function docIdFor(chatId, messageKey) {
    return `${chatId}:${messageKey?.id || ''}`;
}

function resolveSock() {
    if (_getSock) {
        try {
            const live = _getSock();
            if (live) return live;
        } catch {
            // fall through to the last-seen socket
        }
    }
    return _lastSock || null;
}

/**
 * Wire persistence. Safe to skip — without Mongo the module behaves exactly as
 * before (in-memory only), just without surviving restarts.
 * @param {{ mongoDb?: object, getSock?: () => object|null }} opts
 */
export function initAutoDelete({ mongoDb = null, getSock = null } = {}) {
    if (getSock) _getSock = getSock;
    if (!mongoDb) return;

    _col = mongoDb.collection('pending_deletes');
    // Safety net: rows self-expire well after they should have been processed.
    _col.createIndex({ created_at: 1 }, { name: 'pending_deletes_ttl', expireAfterSeconds: 7 * 24 * 60 * 60 })
        .catch((err) => logger.debug(`pending_deletes index: ${err.message}`));
    _col.createIndex({ delete_at: 1 }, { name: 'pending_deletes_due' })
        .catch(() => {});
}

/** Remove the persisted row for a delete that is done (or no longer wanted). */
async function forget(docId) {
    entries.delete(docId);
    if (!_col) return;
    try {
        await _col.deleteOne({ _id: docId });
    } catch (err) {
        logger.debug(`pending_deletes cleanup failed: ${err.message}`);
    }
}

/** Perform the actual delete-for-everyone, then drop the row. */
async function runDelete(docId, chatId, messageKey) {
    const sock = resolveSock();
    if (!sock) {
        // No live socket — leave the row so the next startup retries it.
        return;
    }
    try {
        await Promise.race([
            sock.sendMessage(chatId, { delete: messageKey }),
            new Promise((_, reject) => {
                const t = setTimeout(() => reject(new Error('delete timeout')), DELETE_TIMEOUT_MS);
                if (typeof t.unref === 'function') t.unref();
            }),
        ]);
        logger.info(`🗑️ Auto-deleted message in ${chatId}`);
    } catch {
        // Already deleted, chat gone, too old, or timed out — nothing to retry.
    }
    await forget(docId);
}

/** Arm the single sweeper for the earliest due entry (no-op if already sooner). */
function armSweeper() {
    if (!entries.size) {
        if (sweepTimer) clearTimeout(sweepTimer);
        sweepTimer = null;
        sweepDueAt = Infinity;
        return;
    }
    let earliest = Infinity;
    for (const entry of entries.values()) {
        if (entry.deleteAt < earliest) earliest = entry.deleteAt;
    }
    if (sweepTimer && sweepDueAt <= earliest) return; // already armed soon enough
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepDueAt = earliest;
    const delay = Math.max(0, Math.min(earliest - Date.now(), MAX_TIMEOUT_MS));
    sweepTimer = setTimeout(() => {
        sweepTimer = null;
        sweepDueAt = Infinity;
        void sweepDue();
    }, delay);
    // Never hold the process open just for a pending delete.
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

/** Delete everything due, oldest first, sequentially so we never burst. */
async function sweepDue() {
    if (sweeping) return;
    sweeping = true;
    try {
        for (;;) {
            const now = Date.now();
            const due = [...entries.entries()]
                .filter(([, entry]) => entry.deleteAt <= now)
                .sort((a, b) => a[1].deleteAt - b[1].deleteAt);
            if (!due.length) break;
            for (const [docId, entry] of due) {
                // Skip if rescheduled/cleared while an earlier delete ran.
                if (entries.get(docId) !== entry) continue;
                entries.delete(docId);
                await runDelete(docId, entry.chatId, entry.messageKey);
            }
        }
    } finally {
        sweeping = false;
        armSweeper();
    }
}

/** Upsert one pending delete and make sure the sweeper will reach it. */
function scheduleEntry(docId, chatId, messageKey, deleteAt) {
    entries.set(docId, { chatId, messageKey, deleteAt });
    armSweeper();
}

/**
 * Schedule a message for deletion.
 * @param {object} sock - WhatsApp socket (a live provider is preferred if set)
 * @param {string} chatId - Chat ID
 * @param {object} messageKey - Message key from sent message
 * @param {number} delayMs - Delay in milliseconds (default 5 hours)
 */
export function scheduleAutoDelete(sock, chatId, messageKey, delayMs = AUTO_DELETE_MS) {
    if ((!sock && !_getSock) || !chatId || !messageKey?.id) return;
    if (sock) _lastSock = sock;

    const docId = docIdFor(chatId, messageKey);
    const deleteAt = Date.now() + delayMs;

    scheduleEntry(docId, chatId, messageKey, deleteAt);

    if (_col) {
        // Fire-and-forget: persistence must never slow the reply path.
        _col.updateOne(
            { _id: docId },
            {
                $set: {
                    chat_id: chatId,
                    message_key: messageKey,
                    delete_at: new Date(deleteAt),
                },
                $setOnInsert: { created_at: new Date() },
            },
            { upsert: true }
        ).catch((err) => logger.debug(`pending_deletes persist failed: ${err.message}`));
    }
}

/**
 * Re-arm everything that was pending when the process stopped. Anything already
 * due is deleted now — that is the case a plain setTimeout loses on every deploy.
 * @returns {Promise<{ restored: number, overdue: number, expired: number }>}
 */
export async function restorePendingDeletes() {
    if (!_col) return { restored: 0, overdue: 0, expired: 0 };

    let rows;
    try {
        rows = await _col.find({}).toArray();
    } catch (err) {
        logger.warn(`Auto-delete restore failed: ${err.message}`);
        return { restored: 0, overdue: 0, expired: 0 };
    }
    if (!rows.length) return { restored: 0, overdue: 0, expired: 0 };

    const now = Date.now();
    let restored = 0;
    let overdue = 0;
    let expired = 0;
    const staleIds = [];

    for (const row of rows) {
        const chatId = row.chat_id;
        const messageKey = row.message_key;
        const dueAt = row.delete_at ? new Date(row.delete_at).getTime() : 0;
        if (!chatId || !messageKey?.id || !dueAt) {
            staleIds.push(row._id);
            continue;
        }

        const lateBy = now - dueAt;
        if (lateBy > MAX_OVERDUE_MS) {
            // WhatsApp would reject these anyway.
            staleIds.push(row._id);
            expired += 1;
            continue;
        }

        if (lateBy >= 0) {
            // Due while we were down — stagger so a long outage does not burst.
            scheduleEntry(row._id, chatId, messageKey, now + overdue * BACKLOG_SPACING_MS);
            overdue += 1;
        } else {
            scheduleEntry(row._id, chatId, messageKey, dueAt);
            restored += 1;
        }
    }

    if (staleIds.length) {
        await _col.deleteMany({ _id: { $in: staleIds } }).catch(() => {});
    }

    if (restored || overdue || expired) {
        logger.info(
            `🗑️ Auto-delete restored: ${restored} pending, ${overdue} overdue (clearing now), ${expired} too old`
        );
    }
    return { restored, overdue, expired };
}

/**
 * Helper to send a message and schedule it for auto-deletion
 * @param {object} sock - WhatsApp socket
 * @param {string} chatId - Chat ID
 * @param {object} content - Message content
 * @param {object} options - Send options (quoted, etc)
 * @param {number} deleteAfterMs - Delete after this many ms (default 5 hours)
 * @returns {Promise<object>} - Sent message info
 */
export async function sendAndDelete(sock, chatId, content, originalMsg = null, deleteAfterMs = AUTO_DELETE_MS) {
    const sent = await safeSendMessage(sock, chatId, content, originalMsg);
    if (sent?.key) {
        scheduleAutoDelete(sock, sent.key.remoteJid || chatId, sent.key, deleteAfterMs);
    }
    return sent;
}

/**
 * Clear in-memory timers (shutdown). Persisted rows are intentionally kept so
 * the next start picks them up — that is the whole point of the journal.
 */
export function clearAllScheduledDeletes() {
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = null;
    sweepDueAt = Infinity;
    entries.clear();
    logger.info('🗑️ Cleared in-memory auto-delete timers (persisted rows kept)');
}

/** Pending delete count — useful for /status style diagnostics. */
export function pendingDeleteCount() {
    return entries.size;
}

export const AUTO_DELETE_5_HOURS = AUTO_DELETE_MS;
export const AUTO_DELETE_1_HOUR = 60 * 60 * 1000;
export const AUTO_DELETE_30_MIN = 30 * 60 * 1000;
export const AUTO_DELETE_2_MIN = 2 * 60 * 1000;
