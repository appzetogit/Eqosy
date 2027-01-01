import { config } from '../../../../config/env.js';
import { logger } from '../../../../utils/logger.js';
import { FoodDeliverySurgeZone } from '../models/deliverySurgeZone.model.js';
import { FoodZone } from '../models/zone.model.js';

const WEATHER_URL = 'https://api.openweathermap.org/data/2.5/weather';
const REQUEST_TIMEOUT_MS = 8000;
const CONCURRENCY = 5;

let missingKeyWarned = false;

export const isSurgeWeatherConfigured = () => Boolean(config.openWeatherApiKey);

/** Centre of the zone polygon; one reading is taken per zone. */
export function zoneCenter(coordinates = []) {
    const points = coordinates
        .map((c) => ({ lat: Number(c?.latitude), lng: Number(c?.longitude) }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    if (!points.length) return null;
    return {
        lat: points.reduce((sum, p) => sum + p.lat, 0) / points.length,
        lng: points.reduce((sum, p) => sum + p.lng, 0) / points.length
    };
}

// OpenWeather condition ids: 200-202 / 230-232 thunderstorm with rain or drizzle, 3xx drizzle, 5xx rain.
const isRainId = (id) =>
    (id >= 200 && id <= 202) || (id >= 230 && id <= 232) || (id >= 300 && id < 400) || (id >= 500 && id < 600);

export function parseOpenWeather(data, now = new Date()) {
    const conditions = Array.isArray(data?.weather) ? data.weather : [];
    const tempC = data?.main?.temp;
    if (!conditions.length || !Number.isFinite(tempC)) throw new Error('Unexpected weather response');
    return {
        isRaining: conditions.some((c) => isRainId(Number(c?.id))),
        tempC: Math.round(tempC * 10) / 10,
        description: String(conditions[0]?.description || ''),
        checkedAt: now
    };
}

async function fetchWeather({ lat, lng }) {
    const params = new URLSearchParams({
        lat: lat.toFixed(4),
        lon: lng.toFixed(4),
        units: 'metric',
        appid: config.openWeatherApiKey
    });
    const res = await fetch(`${WEATHER_URL}?${params}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`OpenWeather responded with HTTP ${res.status}`);
    return parseOpenWeather(await res.json());
}

/**
 * Stores the current weather on every zone whose rain or heat surge is switched on.
 * Checkout only reads the stored value, so a slow weather API never delays an order.
 */
export async function refreshSurgeWeather({ zoneId = null } = {}) {
    const surgeZones = await FoodDeliverySurgeZone.find({
        ...(zoneId ? { zoneId } : {}),
        $or: [{ 'autoSurges.rain.isEnabled': true }, { 'autoSurges.hot.isEnabled': true }]
    })
        .select('zoneId')
        .lean();
    if (!surgeZones.length) return;

    if (!isSurgeWeatherConfigured()) {
        if (!missingKeyWarned) {
            missingKeyWarned = true;
            logger.warn('Rain/heat surge is switched on but OPENWEATHER_API_KEY is not set; it will not be applied.');
        }
        return;
    }

    const zones = await FoodZone.find({ _id: { $in: surgeZones.map((s) => s.zoneId) }, isActive: true })
        .select('name coordinates')
        .lean();

    for (let i = 0; i < zones.length; i += CONCURRENCY) {
        await Promise.all(
            zones.slice(i, i + CONCURRENCY).map(async (zone) => {
                try {
                    const center = zoneCenter(zone.coordinates);
                    if (!center) return;
                    const weather = await fetchWeather(center);
                    await FoodDeliverySurgeZone.updateOne({ zoneId: zone._id }, { $set: { weather } }, { timestamps: false });
                } catch (err) {
                    logger.warn(`Surge weather check failed for zone ${zone.name}: ${err.message}`);
                }
            })
        );
    }
}
