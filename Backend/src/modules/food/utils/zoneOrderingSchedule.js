/**
 * Zone daily ordering schedule.
 *
 * zone.orderingSchedule = { enabled, openTime: "HH:mm", closeTime: "HH:mm", timezone }
 *
 * Precedence: a manual pause (zone.orderingPaused) ALWAYS wins over the schedule.
 * Otherwise, when the schedule is enabled, ordering is only allowed between openTime and closeTime
 * (overnight windows such as 18:00 -> 02:00 are supported).
 */

export const DEFAULT_ZONE_TIMEZONE = 'Asia/Kolkata';
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isValidTimeString = (v) => typeof v === 'string' && TIME_RE.test(v);

const toMinutes = (v) => {
    const m = TIME_RE.exec(String(v || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

const minutesNowInZone = (now, timezone) => {
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: timezone || DEFAULT_ZONE_TIMEZONE,
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(now);
        const h = Number(parts.find((p) => p.type === 'hour')?.value);
        const mi = Number(parts.find((p) => p.type === 'minute')?.value);
        if (Number.isFinite(h) && Number.isFinite(mi)) return h * 60 + mi;
    } catch {
        // fall through to default timezone
    }
    return timezone === DEFAULT_ZONE_TIMEZONE ? now.getHours() * 60 + now.getMinutes() : minutesNowInZone(now, DEFAULT_ZONE_TIMEZONE);
};

const to12h = (hhmm) => {
    const mins = toMinutes(hhmm);
    if (mins == null) return hhmm;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

/** True when `now` falls inside the daily HH:mm window; windows may cross midnight (22:00 -> 06:00). */
export function isWithinDailyWindow(startTime, endTime, now = new Date(), timezone = DEFAULT_ZONE_TIMEZONE) {
    const start = toMinutes(startTime);
    const end = toMinutes(endTime);
    if (start == null || end == null || start === end) return false;
    const cur = minutesNowInZone(now, timezone);
    return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** True when the schedule is enabled, valid, and the current time is OUTSIDE the open window. */
export function isClosedBySchedule(zone, now = new Date()) {
    const s = zone?.orderingSchedule;
    if (!s?.enabled) return false;
    const open = toMinutes(s.openTime);
    const close = toMinutes(s.closeTime);
    if (open == null || close == null || open === close) return false; // invalid -> never block
    const cur = minutesNowInZone(now, s.timezone);
    const isOpen = open < close ? cur >= open && cur < close : cur >= open || cur < close;
    return !isOpen;
}

/**
 * Effective ordering state for a zone.
 * @returns {{ blocked: boolean, reason: 'manual'|'schedule'|null, message: string }}
 */
export function getZoneOrderingState(zone, now = new Date()) {
    if (zone?.orderingPaused) {
        return { blocked: true, reason: 'manual', message: zone.orderingPausedMessage || '' };
    }
    if (isClosedBySchedule(zone, now)) {
        const s = zone.orderingSchedule;
        return {
            blocked: true,
            reason: 'schedule',
            message:
                `Ordering in your area is closed right now. We take orders daily from ${to12h(s.openTime)} to ${to12h(s.closeTime)}.`
        };
    }
    return { blocked: false, reason: null, message: '' };
}

/** Adds computed fields so clients can disable the Place Order button without knowing the timezone rules. */
export function withOrderingState(zone, now = new Date()) {
    if (!zone) return zone;
    const state = getZoneOrderingState(zone, now);
    return {
        ...zone,
        orderingBlocked: state.blocked,
        orderingBlockedReason: state.reason,
        orderingBlockedMessage: state.message
    };
}
