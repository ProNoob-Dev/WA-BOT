/**
 * Persist view-once media metadata so /vv survives restarts / cache eviction.
 * Quoted stubs strip url/directPath; the original message has them.
 */
import { getMongoDb } from '../db/mongo.js';
import { logger } from './logger.js';

function serialize(value) {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return { _b64: Buffer.from(value).toString('base64') };
    }
    if (Array.isArray(value)) return value.map(serialize);
    if (value && typeof value === 'object') {
        if (typeof value.toNumber === 'function' && 'low' in value && 'high' in value) {
            return value.toNumber();
        }
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v)]));
    }
    return value;
}

function deserialize(value) {
    if (Array.isArray(value)) return value.map(deserialize);
    if (value && typeof value === 'object') {
        if (typeof value._b64 === 'string' && Object.keys(value).length === 1) {
            return Buffer.from(value._b64, 'base64');
        }
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deserialize(v)]));
    }
    return value;
}

export async function saveViewOnceMedia(remoteJid, id, extracted) {
    if (!remoteJid || !id || !extracted?.ok) return;
    if (!extracted.media?.url && !extracted.media?.directPath) return;
    try {
        await getMongoDb().collection('viewonce_media').updateOne(
            { remoteJid, id },
            {
                $set: {
                    remoteJid,
                    id,
                    kind: extracted.kind,
                    caption: extracted.caption || '',
                    media: serialize(extracted.media),
                    savedAt: new Date(),
                },
            },
            { upsert: true }
        );
    } catch (err) {
        logger.debug(`ViewOnce persist skipped: ${err.message}`);
    }
}

export async function loadViewOnceMedia(remoteJid, id) {
    if (!id) return null;
    try {
        const col = getMongoDb().collection('viewonce_media');
        const doc =
            (remoteJid && (await col.findOne({ remoteJid, id }))) ||
            (await col.findOne({ id }));
        if (!doc?.media) return null;
        return { ok: true, kind: doc.kind, caption: doc.caption || '', media: deserialize(doc.media) };
    } catch (err) {
        logger.debug(`ViewOnce load skipped: ${err.message}`);
        return null;
    }
}
