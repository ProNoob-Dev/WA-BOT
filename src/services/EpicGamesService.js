/**
 * Epic Games Store free games — read Epic's own public free-games
 * promotions feed and normalize it into { current, nextUp }.
 *
 * A game counts as free only when its current promotional offer has
 * discountPercentage 0 and now is inside its start/end window.
 * No new dependency: Node's built-in fetch.
 */

export const EPIC_FEED_URL =
    'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=US&allowCountries=US';

const STORE_BASE = 'https://store.epicgames.com/p/';
const FREE_GAMES_URL = 'https://store.epicgames.com/en-US/free-games';

// The feed's urlSlug is often a bare 32-hex hash (e.g. the one for Strange
// Antiquities) and /p/<hash> is a 404; the real product-page slug lives in
// offerMappings (pageType productHome). productSlug/urlSlug are fallbacks,
// but only when they look like a real slug, never a bare hash.
function pickPageSlug(element) {
    const mappings = Array.isArray(element?.offerMappings) ? element.offerMappings : [];
    const home = mappings.find(
        (m) => m?.pageType === 'productHome' && typeof m?.pageSlug === 'string' && m.pageSlug.trim().length > 0
    );
    if (home) {
        return home.pageSlug.trim();
    }
    for (const s of [element?.productSlug, element?.urlSlug]) {
        if (typeof s === 'string' && s.trim().length > 0 && !/^[0-9a-f]{32}$/.test(s.trim())) {
            return s.trim();
        }
    }
    return null;
}

function offerGroups(element, key) {
    const groups = element?.promotions?.[key];
    if (!Array.isArray(groups)) {
        return [];
    }
    return groups.flatMap((group) => group?.promotionalOffers || []);
}

function findOffer(element, key) {
    return offerGroups(element, key)[0] || null;
}

function pickPoster(element) {
    const images = Array.isArray(element?.keyImages) ? element.keyImages : [];
    for (const type of ['OfferImageTall', 'Thumbnail', 'OfferImageWide']) {
        const hit = images.find((img) => img?.type === type && typeof img.url === 'string' && img.url.startsWith('http'));
        if (hit) {
            return hit.url;
        }
    }
    return null;
}

function firstSentence(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) {
        return '';
    }
    const match = clean.match(/^.*?[.!?](?=\s|$)/);
    const sentence = match ? match[0] : clean;
    return sentence.length > 140 ? `${sentence.slice(0, 137)}...` : sentence;
}

function normalizeElement(element) {
    if (!element || typeof element.title !== 'string' || !element.title.trim()) {
        return null;
    }
    const slug = pickPageSlug(element);
    return {
        offerId: String(element.id || element.title),
        title: element.title.trim(),
        description: firstSentence(element.description),
        originalPrice: element?.price?.totalPrice?.fmtPrice?.originalPrice || null,
        posterUrl: pickPoster(element),
        // No product slug at all → link the free-games hub, where the game
        // is listed, instead of a dead /p/<hash> link.
        claimUrl: slug ? `${STORE_BASE}${slug}` : FREE_GAMES_URL,
    };
}

/**
 * Pure parse of the feed JSON — no network, so the check script can feed it
 * fixtures. `now` defaults to the current time.
 * @returns {{ current: Array, nextUp: { title: string, startDate: string } | null }}
 */
export function parseEpicFeed(data, now = new Date()) {
    const elements = data?.data?.Catalog?.searchStore?.elements;
    if (!Array.isArray(elements)) {
        return { current: [], nextUp: null };
    }
    const nowMs = new Date(now).getTime();
    const current = [];
    let nextUp = null;
    for (const element of elements) {
        const game = normalizeElement(element);
        if (!game) {
            continue;
        }
        const cur = findOffer(element, 'promotionalOffers');
        if (cur?.discountSetting?.discountPercentage === 0) {
            const start = new Date(cur.startDate).getTime();
            const end = new Date(cur.endDate).getTime();
            if (!Number.isNaN(start) && !Number.isNaN(end) && start <= nowMs && nowMs < end) {
                current.push({ ...game, endDate: cur.endDate });
            }
        }
        const up = findOffer(element, 'upcomingPromotionalOffers');
        if (up?.discountSetting?.discountPercentage === 0) {
            const start = new Date(up.startDate).getTime();
            if (!Number.isNaN(start) && (!nextUp || start < new Date(nextUp.startDate).getTime())) {
                nextUp = { title: game.title, startDate: up.startDate };
            }
        }
    }
    return { current, nextUp };
}

/** Fetch the live feed and parse it. `fetchImpl` is injectable for tests. */
export async function fetchEpicFreeGames(fetchImpl = fetch) {
    const res = await fetchImpl(EPIC_FEED_URL, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SassyBot/1.0' },
        signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
        throw new Error(`Epic feed HTTP ${res.status}`);
    }
    return parseEpicFeed(await res.json());
}

export default { fetchEpicFreeGames, parseEpicFeed, EPIC_FEED_URL };
