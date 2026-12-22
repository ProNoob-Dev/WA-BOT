/**
 * Self-check: view-once quote extraction (wrappers + viewOnce flag).
 * Run: node scripts/check-viewonce.js
 */
import assert from 'assert';
import { extractViewOnceMedia, hydrateViewOnceMedia } from '../src/controllers/handlers/viewOnceHandler.js';

// Legacy wrapper
{
    const r = extractViewOnceMedia({
        viewOnceMessageV2: {
            message: {
                imageMessage: { url: 'x', mediaKey: Buffer.from('a'), caption: 'hi' },
            },
        },
    });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'image');
    assert.equal(r.caption, 'hi');
}

// Modern: plain media with viewOnce flag (what WA often puts in quotedMessage)
{
    const r = extractViewOnceMedia({
        imageMessage: {
            viewOnce: true,
            url: 'x',
            mediaKey: Buffer.from('a'),
            caption: 'secret',
        },
    });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'image');
    assert.equal(r.caption, 'secret');
}

// Ephemeral + V2
{
    const r = extractViewOnceMedia({
        ephemeralMessage: {
            message: {
                viewOnceMessageV2: {
                    message: {
                        videoMessage: { viewOnce: true, url: 'v', mediaKey: Buffer.from('b') },
                    },
                },
            },
        },
    });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'video');
}

// Normal image reply — /vv still accepts downloadable media (DM quotes strip flags)
{
    const r = extractViewOnceMedia({
        imageMessage: { url: 'x', mediaKey: Buffer.from('a'), caption: 'normal' },
    });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'image');
}

// Empty / opened stub
{
    const r = extractViewOnceMedia({ conversation: 'View once photo' });
    assert.equal(r.ok, false);
}

// Quoted stub without url/directPath hydrates from cached original
{
    const stub = extractViewOnceMedia({
        imageMessage: { viewOnce: true, mediaKey: Buffer.from('a') },
    });
    assert.equal(stub.ok, true);
    assert.equal(Boolean(stub.media.url || stub.media.directPath), false);
    const sock = {
        __getCachedMessage: ({ remoteJid, id }) =>
            remoteJid === 'g@g.us' && id === 'ABC'
                ? { viewOnceMessageV2: { message: { imageMessage: { url: 'u', directPath: '/v/x', mediaKey: Buffer.from('a'), caption: 'c' } } } }
                : undefined,
    };
    const originalMsg = {
        key: { remoteJid: 'g@g.us', id: 'CMD' },
        message: { extendedTextMessage: { text: '/vv', contextInfo: { stanzaId: 'ABC', remoteJid: 'g@g.us', quotedMessage: { imageMessage: { viewOnce: true, mediaKey: Buffer.from('a') } } } } },
    };
    const hydrated = await hydrateViewOnceMedia(sock, originalMsg, stub);
    assert.equal(hydrated.media.directPath, '/v/x');
    assert.equal(hydrated.caption, 'c');
}

// Own view-once synced from phone: deviceSentMessage wrapper
{
    const r = extractViewOnceMedia({
        deviceSentMessage: {
            message: {
                viewOnceMessageV2: {
                    message: { imageMessage: { url: 'u', directPath: '/v/y', mediaKey: Buffer.from('a') } },
                },
            },
        },
    });
    assert.equal(r.ok, true);
    assert.equal(r.viewOnce, true);
    assert.equal(r.media.directPath, '/v/y');
}

console.log('OK viewonce extract');
process.exit(0);
process.exit(0);
