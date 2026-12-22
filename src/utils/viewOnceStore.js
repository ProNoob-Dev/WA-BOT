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

export async function saveViewOnceMedia(remoteJid, id, extracted, buffer = null) {
    if (!remoteJid || !id || !extracted?.ok) return;
    if (!buffer?.length && !extracted.media?.url && !extracted.media?.directPath) return;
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
                    // ponytail: base64 in one doc, capped by caller (~11MB buffer);
                    // GridFS only if big view-once videos must survive restarts.
                    ...(buffer?.length ? { bufferB64: buffer.toString('base64') } : {}),
                    savedAt: new Date(),
                },
            },
            { upsert: true }
        );
    } catch (err) {
        logger.warn(`ViewOnce persist failed: ${err.message}`);
    }
}

export async function loadViewOnceMedia(remoteJid, id) {
    if (!id) return null;
    try {
        const col = getMongoDb().collection('viewonce_media');
        const doc =
            (remoteJid && (await col.findOne({ remoteJid, id }))) ||
            (await col.findOne({ id }));
        if (!doc?.media && !doc?.bufferB64) return null;
        return {
            ok: true,
            kind: doc.kind,
            caption: doc.caption || '',
            media: doc.media ? deserialize(doc.media) : {},
            buffer: doc.bufferB64 ? Buffer.from(doc.bufferB64, 'base64') : null,
        };
    } catch (err) {
        logger.warn(`ViewOnce load failed: ${err.message}`);
        return null;
    }
}
