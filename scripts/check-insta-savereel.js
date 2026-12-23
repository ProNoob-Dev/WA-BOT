/**
 * Self-check: /insta resolver chain — SaveReel first, snapsave fallback.
 *
 * snapsave (the old only resolver) hangs past its 30s timeout on some reels,
 * so /insta answered "Could not fetch media. Upstream media service timed
 * out" (6 Dec 2026, reel Dgg-Bvqy00o). SaveReel resolves the same reel in
 * ~1s, so it runs first and snapsave stays as the fallback.
 *
 * Live test: calls the real savereelResolver with the reel URL, asserts it
 * returns the video fast, and verifies the returned URL serves a real MP4.
 *
 * NOTE: the full handleInsta end-to-end cannot run on this VM — the VM's
 * egress proxy breaks axios (Node rejects the Host header axios sets for
 * proxied requests) while fetch works fine through it. The bot runs on Koyeb
 * with no proxy, where the shared axios download works. So this check tests
 * the resolver (the fix) and the media URL directly, and skips the axios
 * download step that the VM cannot exercise.
 *
 * Run: node scripts/check-insta-savereel.js
 */
import assert from 'node:assert/strict';
import { savereelResolver, resolveMediaList, normalizeVideoAudio } from '../src/controllers/handlers/instaHandlers.js';

const REEL_URL = 'https://www.instagram.com/reel/Dgg-Bvqy00o/?avpt=dmM4MTc1N3BlYWUz';

const start = Date.now();
const media = await savereelResolver(REEL_URL);
const elapsed = Date.now() - start;

assert.ok(Array.isArray(media) && media.length >= 1, 'savereel must return media');
assert.ok(media.some((m) => m.type === 'video' && m.url), 'expected a video URL');
assert.ok(elapsed < 15_000, `must resolve before the 15s SaveReel timeout (took ${elapsed}ms)`);

const videoUrl = media.find((m) => m.type === 'video').url;
assert.match(videoUrl, /^https:\/\/savereel\.genuinetv\.workers\.dev\/api\/dl\?u=/, 'video must come from SaveReel download proxy');

// The returned URL must serve a real MP4. Fetch just the first bytes with a
// Range request (HEAD is rejected by the proxy, GET of the whole file hangs
// the process). Cancel the body right after headers arrive.
const res = await fetch(videoUrl, {
    headers: { Range: 'bytes=0-1023' },
    signal: AbortSignal.timeout(15_000),
});
assert.ok(res.ok || res.status === 206, `media URL must answer 200/206, got ${res.status}`);
assert.match(res.headers.get('content-type') || '', /video\/mp4/, 'media must be an MP4');
await res.body?.cancel().catch(() => {});

// Regression (23 Dec 2026, reel DTAnDyKjrPx): a ?l=1 tracking param made
// SaveReel return only the thumbnail image, and /insta sent that image.
// The resolver must strip params, and the chain must reject image-only
// results for reel links and fall through to the next resolver.
const tracked = await savereelResolver('https://www.instagram.com/reel/DTAnDyKjrPx/?l=1');
assert.ok(tracked.some((m) => m.type === 'video'), '?l=1 reel must resolve to a video, not the thumbnail');

const imageOnly = async () => [{ url: 'https://example.com/thumb.jpg', type: 'image' }];
imageOnly.resolverName = 'image-only';
const videoNext = async () => [{ url: 'https://example.com/v.mp4', type: 'video' }];
videoNext.resolverName = 'video-next';
const chained = await resolveMediaList(
    'https://www.instagram.com/reel/DTAnDyKjrPx/', [imageOnly, videoNext], 'InstaCheck',
);
assert.equal(chained.media[0]?.type, 'video', 'image-only result must fall through to the next resolver');

// Regression (23 Dec 2026, same reel, retry): SaveReel answered
// thumbnail-only on Koyeb, snapsave "resolved" a video with url="&dl=1",
// and download died with "Invalid URL" -> "could not download any item".
// Junk URLs must be dropped at resolve time so the chain falls through.
const junkUrl = async () => [{ url: '&dl=1', type: 'video' }];
junkUrl.resolverName = 'junk-url';
const afterJunk = await resolveMediaList(
    'https://www.instagram.com/reel/DTAnDyKjrPx/', [junkUrl, videoNext], 'InstaCheck',
);
assert.equal(afterJunk.media[0]?.url, 'https://example.com/v.mp4', 'junk &dl=1 URL must fall through');

// Actual download-stage proof for the failing reel: first bytes of the
// resolved video must arrive as MP4 (metadata only, body cancelled).
const reelVideo = tracked.find((m) => m.type === 'video').url;
const dl = await fetch(reelVideo, {
    headers: { Range: 'bytes=0-1023' },
    signal: AbortSignal.timeout(15_000),
});
assert.ok(dl.ok || dl.status === 206, `reel download must answer 200/206, got ${dl.status}`);
assert.match(dl.headers.get('content-type') || '', /video\/mp4/, 'reel download must be MP4');
await dl.body?.cancel().catch(() => {});

// Regression (23 Dec 2026, same reel): downloaded video had no audio on
// WhatsApp. Stream existed as HE-AAC (SBR), which WhatsApp plays silent.
// normalizeVideoAudio must produce AAC-LC.
{
    const { writeFileSync, rmSync } = await import('fs');
    const { execFileSync } = await import('child_process');
    const buf = Buffer.from(await (await fetch(reelVideo)).arrayBuffer());
    writeFileSync('/tmp/check-reel.mp4', buf);
    const out = await normalizeVideoAudio('/tmp/check-reel.mp4', 'InstaCheck');
    assert.ok(out, 'reel with audio must normalize to a path, not null');
    const probe = execFileSync('ffprobe', ['-v','error','-select_streams','a','-show_entries','stream=codec_name,profile','-of','csv', out], {encoding:'utf8'});
    assert.match(probe, /aac,LC/, `audio must be AAC-LC after normalize, got ${probe.trim()}`);
    rmSync('/tmp/check-reel.mp4', {force:true}); rmSync(out, {force:true});
}

// Regression (23 Dec 2026, same reel, 11:46 IST retest): SaveReel on Koyeb
// returned a video-only rendition — no audio stream at all — and /insta
// sent it silent. normalizeVideoAudio must return null for a silent file
// so the handler tries the next resolver before sending it.
{
    const { rmSync } = await import('fs');
    const { execFileSync } = await import('child_process');
    execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=1', '-c:v', 'libx264', '/tmp/check-silent.mp4'], { stdio: 'ignore' });
    const out = await normalizeVideoAudio('/tmp/check-silent.mp4', 'InstaCheck');
    assert.equal(out, null, 'silent video must return null so the next resolver is tried');
    rmSync('/tmp/check-silent.mp4', { force: true });
}

console.log(`OK — SaveReel resolved the reel in ${(elapsed / 1000).toFixed(1)}s, video URL serves MP4, ?l=1 and image-only regressions pass.`);
process.exit(0);
