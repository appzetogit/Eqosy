import { isValidTimeString, isWithinDailyWindow } from './zoneOrderingSchedule.js';

/**
 * Zone surge rules.
 *
 * - Manual surge (isEnabled / surgeAmount / surgeTitle): always on while the admin keeps it enabled.
 * - Automatic surges (autoSurges.rain / hot / night): charged only while the condition is true in that zone.
 *
 * Only ONE surge is ever charged: the highest amount among the ones that are active.
 */

/** Weather older than this is ignored, so a weather outage can never keep a surge running. */
export const SURGE_WEATHER_MAX_AGE_MS = 45 * 60 * 1000;
/** Orders scheduled further ahead than this skip rain/heat: today's weather says nothing about them. */
const WEATHER_SCHEDULE_HORIZON_MS = 60 * 60 * 1000;

export const AUTO_SURGE_DEFAULTS = {
    rain: { isEnabled: false, amount: 0, title: 'Rain Surge' },
    hot: { isEnabled: false, amount: 0, title: 'Heat Surge', minTempC: 40 },
    night: { isEnabled: false, amount: 0, title: 'Night Surge', startTime: '22:00', endTime: '06:00' }
};

const toAmount = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};

/** Saved auto surge config with defaults filled in (zones saved before this feature have none). */
export function withAutoSurgeDefaults(autoSurges) {
    return Object.fromEntries(
        Object.entries(AUTO_SURGE_DEFAULTS).map(([type, defaults]) => {
            const saved = autoSurges?.[type] || {};
            const merged = { ...defaults };
            for (const key of Object.keys(defaults)) {
                if (saved[key] !== undefined && saved[key] !== null && saved[key] !== '') merged[key] = saved[key];
            }
            return [type, merged];
        })
    );
}

export const needsWeather = (config) =>
    config?.autoSurges?.rain?.isEnabled === true || config?.autoSurges?.hot?.isEnabled === true;

const freshWeather = (config, now) => {
    const checkedAt = config?.weather?.checkedAt ? new Date(config.weather.checkedAt).getTime() : NaN;
    return now.getTime() - checkedAt <= SURGE_WEATHER_MAX_AGE_MS ? config.weather : null;
};

/**
 * @param {object|null} config food_delivery_surge_zones document
 * @param {{ now?: Date, scheduledAt?: Date|string|null }} options
 * @returns {{ surgeAmount: number, surgeTitle: string, surgeType: 'manual'|'rain'|'hot'|'night'|null }}
 */
export function resolveZoneSurge(config, { now = new Date(), scheduledAt = null } = {}) {
    const none = { surgeAmount: 0, surgeTitle: '', surgeType: null };
    if (!config) return none;

    const scheduled = scheduledAt ? new Date(scheduledAt) : null;
    const serviceTime = scheduled && !Number.isNaN(scheduled.getTime()) ? scheduled : now;
    const { rain, hot, night } = withAutoSurgeDefaults(config.autoSurges);
    const weather =
        serviceTime.getTime() - now.getTime() <= WEATHER_SCHEDULE_HORIZON_MS ? freshWeather(config, now) : null;

    const active = [];
    if (config.isEnabled === true) {
        active.push({ type: 'manual', amount: config.surgeAmount, title: config.surgeTitle });
    }
    if (rain.isEnabled === true && weather?.isRaining === true) {
        active.push({ type: 'rain', amount: rain.amount, title: rain.title });
    }
    if (hot.isEnabled === true && Number.isFinite(weather?.tempC) && weather.tempC >= Number(hot.minTempC)) {
        active.push({ type: 'hot', amount: hot.amount, title: hot.title });
    }
    if (
        night.isEnabled === true &&
        isValidTimeString(night.startTime) &&
        isValidTimeString(night.endTime) &&
        isWithinDailyWindow(night.startTime, night.endTime, serviceTime)
    ) {
        active.push({ type: 'night', amount: night.amount, title: night.title });
    }

    return active.reduce((best, s) => {
        const amount = toAmount(s.amount);
        return amount > best.surgeAmount
            ? { surgeAmount: amount, surgeTitle: String(s.title || '').trim(), surgeType: s.type }
            : best;
    }, none);
}
