/**
 * Self-check: GDFlix /file/ mirror extraction (no network).
 *
 * The page's download buttons change hosts (Instant DL rotated
 * instant.busycdn → busycdn.instadl.rest → generate.foxcloud2.workers.dev
 * in Nov 2026) and some buttons are same-host relative links (/cloud/) or
 * hosts the old allowlist never knew (pixeldrain.dev, *.r2.dev). The
 * extractor must return EVERY button the page shows, labelled as the page
 * labels it — and must NOT return buttons the page has commented out
 * (the R2 /cflare/ link) or login-only links.
 *
 * Fixtures are real Wayback snapshots of new10.gdflix.io /file/ pages
 * (R2 presigned token scrubbed). Run: node scripts/check-gdflix-mirrors.js
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { bypassGdflixFromHtml } from '../src/services/HdHubBypassService.js';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const read = (f) => readFileSync(path.join(fixturesDir, f), 'utf8');

const labels = (links) => links.map((l) => l.label);
const has = (links, label) => links.some((l) => l.label === label);
const byLabel = (links, label) => links.find((l) => l.label === label);

// 17 Nov 2026 — Instant on busycdn.instadl.rest, no R2, no PixelDrain
{
    const links = bypassGdflixFromHtml(read('gdflix-file-2026-11-17.html'), 'https://new10.gdflix.io/file/1TCdndIvLaRFjwq');
    assert.deepEqual(labels(links), ['Instant ⚡', 'Fast Cloud / ZipDisk', 'Telegram', 'GoFile']);
    assert.match(byLabel(links, 'Instant ⚡').url, /^https:\/\/busycdn\.instadl\.rest\//);
    assert.equal(byLabel(links, 'Fast Cloud / ZipDisk').url, 'https://new10.gdflix.io/cloud/1794931152/1TCdndIvLaRFjwq');
    assert.ok(!has(links, 'Cloud R2'), 'R2 must not appear when the page does not offer it');
    assert.ok(!has(links, 'PixelDrain'), 'PixelDrain must not appear when the page does not offer it');
}

// 21 Nov 2026 — Instant on busycdn.instadl.rest, R2 live as a direct *.r2.dev link
{
    const links = bypassGdflixFromHtml(read('gdflix-file-2026-11-21.html'), 'https://new10.gdflix.io/file/6mAVUE4APOISDMb');
    assert.deepEqual(labels(links), ['Instant ⚡', 'Cloud R2', 'Fast Cloud / ZipDisk', 'Telegram', 'GoFile']);
    assert.match(byLabel(links, 'Cloud R2').url, /^https:\/\/pub-[a-z0-9]+\.r2\.dev\//);
    assert.equal(byLabel(links, 'Fast Cloud / ZipDisk').url, 'https://new10.gdflix.io/cloud/1795261806/6mAVUE4APOISDMb');
    assert.ok(!has(links, 'PixelDrain'));
    // the /cflare/ endpoint only exists inside an HTML comment on this page —
    // it must never leak into the result
    assert.ok(!links.some((l) => /cflare/.test(l.url)), 'commented-out /cflare/ link leaked');
}

// 29 Nov 2026 — Instant moved to generate.foxcloud2.workers.dev, PixelDrain offered, R2 commented out
{
    const links = bypassGdflixFromHtml(read('gdflix-file-2026-11-29.html'), 'https://new10.gdflix.io/file/dX4uN2r1CY21lsk');
    assert.deepEqual(labels(links), ['Instant ⚡', 'Fast Cloud / ZipDisk', 'PixelDrain', 'Telegram', 'GoFile']);
    assert.match(byLabel(links, 'Instant ⚡').url, /^https:\/\/generate\.foxcloud2\.workers\.dev\//);
    assert.match(byLabel(links, 'PixelDrain').url, /^https:\/\/pixeldrain\.dev\/u\//);
    assert.ok(!has(links, 'Cloud R2'), 'commented-out R2 must not appear');
    assert.ok(!links.some((l) => /cflare/.test(l.url)), 'commented-out /cflare/ link leaked');
}

// Never return login-only links, nav links, or uploader Telegram links
for (const f of ['gdflix-file-2026-11-17.html', 'gdflix-file-2026-11-21.html', 'gdflix-file-2026-11-29.html']) {
    const links = bypassGdflixFromHtml(read(f), 'https://new10.gdflix.io/file/x');
    assert.ok(!links.some((l) => /\/login/.test(l.url)), `${f}: login link leaked`);
    assert.ok(!links.some((l) => /t\.me\//.test(l.url)), `${f}: t.me link leaked`);
    assert.ok(links.every((l) => /^https:\/\//.test(l.url) && !/&amp;/.test(l.url)), `${f}: not a clean https link`);
}

console.log('gdflix mirror extraction: ok');
