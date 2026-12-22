/**
 * Caption for an Epic free game post — poster image + this text as caption.
 * Approved format (Strange Antiquities example, 9 Dec 2026). Keep the layout
 * byte-stable: the check script pins it exactly.
 */

const TIMEZONE = 'Asia/Kolkata';

function escapeWhatsApp(text) {
    return String(text).replace(/[*_~`]/g, (ch) => `\\${ch}`);
}

/** 'Thu, 10 Dec, 9:30 PM IST' */
export function formatEpicDateIST(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return '';
    }
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: TIMEZONE,
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value || '';
    return `${get('weekday')}, ${get('day')} ${get('month')}, ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()} IST`;
}

/**
 * @param {{ title: string, description?: string, originalPrice?: string|null, endDate: string, claimUrl?: string|null }} game
 * @param {{ title: string, startDate: string } | null} nextUp
 */
export function formatEpicGameCaption(game, nextUp = null) {
    const lines = [
        '🎮 *FREE GAME ALERT* 🎮',
        '',
        `*${escapeWhatsApp(game.title)}*`,
        '🏪 Epic Games Store • PC',
    ];
    // Feed sometimes reports originalPrice "0" for a free game — no price
    // line beats a wrong "~0~ → FREE" line.
    if (/^\$[1-9]/.test(game.originalPrice || '')) {
        lines.push(`💰 ~${escapeWhatsApp(game.originalPrice)}~ → *FREE*`);
    }
    lines.push(`⏰ Claim before: ${formatEpicDateIST(game.endDate)}`);
    if (game.description) {
        lines.push(`📝 ${escapeWhatsApp(game.description)}`);
    }
    lines.push('');
    if (game.claimUrl) {
        lines.push(`🔗 Claim: ${game.claimUrl}`);
    }
    if (nextUp?.title && nextUp?.startDate) {
        lines.push('');
        lines.push(
            `🎁 *Next up:* ${escapeWhatsApp(nextUp.title)} — reveals ${formatEpicDateIST(nextUp.startDate)}`
        );
    }
    return lines.join('\n');
}

export const EPIC_NONE_FREE_TEXT =
    '📭 No free Epic games right now. The bot checks every hour and posts new ones as soon as they drop.';
