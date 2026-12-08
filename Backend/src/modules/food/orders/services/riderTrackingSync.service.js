import mongoose from 'mongoose';
import { logger } from '../../../../utils/logger.js';
import { getFirebaseDB } from '../../../../config/firebase.js';
import { trackRiderDistance } from '../../cancellation/services/cancellation.service.js';
import { FoodOrder } from '../models/order.model.js';

const lastBroadcastByOrder = new Map();
const lastMongoPersistByOrder = new Map();
const BROADCAST_THROTTLE_MS = 2000;
const MONGO_PERSIST_THROTTLE_MS = 8000;

/**
 * Shared real-time location sync for active delivery orders (used by both Socket.IO and REST background heartbeats).
 */
export async function syncRiderTrackingUpdate({
    io = null,
    rooms = null,
    deliveryPartnerId,
    orderId,
    trackingIds = [],
    userId = null,
    restaurantId = null,
    lat,
    lng,
    heading = 0,
    speed = 0,
    accuracy = null,
    status = 'on_the_way',
    socketSender = null,
} = {}) {
    if (!orderId || !deliveryPartnerId) return false;

    const numLat = Number(lat);
    const numLng = Number(lng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) return false;
    if (numLat < -90 || numLat > 90 || numLng < -180 || numLng > 180) return false;

    const now = Date.now();
    const orderKey = String(orderId);
    const lastTs = lastBroadcastByOrder.get(orderKey) || 0;
    if (now - lastTs < BROADCAST_THROTTLE_MS) return false;
    lastBroadcastByOrder.set(orderKey, now);
    if (lastBroadcastByOrder.size > 5000) {
        const oldestKey = lastBroadcastByOrder.keys().next().value;
        if (oldestKey) lastBroadcastByOrder.delete(oldestKey);
    }

    const safeHeading = Number.isFinite(Number(heading)) ? Number(heading) : 0;
    const safeSpeed = Number.isFinite(Number(speed)) ? Number(speed) : 0;
    const safeAccuracy = Number.isFinite(Number(accuracy)) ? Number(accuracy) : null;
    const partnerIdStr = String(deliveryPartnerId);

    const payload = {
        orderId: orderKey,
        deliveryPartnerId: partnerIdStr,
        lat: numLat,
        lng: numLng,
        boy_lat: numLat,
        boy_lng: numLng,
        riderLocation: [numLat, numLng],
        heading: safeHeading,
        speed: safeSpeed,
        accuracy: safeAccuracy,
        timestamp: now,
    };

    trackRiderDistance(orderKey, numLat, numLng, safeAccuracy).catch(() => {});

    let activeIo = io;
    let activeRooms = rooms;
    if (!activeIo || !activeRooms) {
        try {
            const socketMod = await import('../../../../config/socket.js');
            if (!activeIo) activeIo = socketMod.getIO();
            if (!activeRooms) activeRooms = socketMod.rooms;
        } catch {}
    }

    if (activeIo && activeRooms) {
        const roomIds = Array.from(new Set([orderKey, ...(Array.isArray(trackingIds) ? trackingIds : [])].map((v) => String(v || '').trim()).filter(Boolean)));
        for (const id of roomIds) {
            activeIo.to(activeRooms.tracking(id)).emit('location-update', payload);
        }
        const peerTarget = socketSender || activeIo;
        if (userId) {
            peerTarget.to(activeRooms.user(userId)).emit('location-update', payload);
        }
        if (restaurantId) {
            peerTarget.to(activeRooms.restaurant(restaurantId)).emit('location-update', payload);
        }
    }

    // Persist lastRiderLocation directly on FoodOrder (throttled) so REST polling clients
    // always see fresh coordinates even without waiting 30s for BullMQ.
    const lastPersistTs = lastMongoPersistByOrder.get(orderKey) || 0;
    if (now - lastPersistTs >= MONGO_PERSIST_THROTTLE_MS) {
        lastMongoPersistByOrder.set(orderKey, now);
        if (lastMongoPersistByOrder.size > 5000) {
            const oldestPersistKey = lastMongoPersistByOrder.keys().next().value;
            if (oldestPersistKey) lastMongoPersistByOrder.delete(oldestPersistKey);
        }
        const filter = mongoose.Types.ObjectId.isValid(orderKey)
            ? { $or: [{ _id: new mongoose.Types.ObjectId(orderKey) }, { orderId: orderKey }] }
            : { orderId: orderKey };
        FoodOrder.updateOne(filter, {
            $set: {
                lastRiderLocation: {
                    type: 'Point',
                    coordinates: [numLng, numLat],
                },
            },
        }).catch(() => {});
    }

    try {
        const [{ getTrackingQueue }, { getRedisClient }] = await Promise.all([
            import('../../../../queues/index.js'),
            import('../../../../config/redis.js'),
        ]);
        const trackingQueue = getTrackingQueue();
        const redis = getRedisClient();

        if (trackingQueue && redis) {
            const coordString = JSON.stringify({ lat: numLat, lng: numLng, timestamp: now });
            await Promise.all([
                redis.hSet('rider:locations:hot', partnerIdStr, coordString),
                redis.hSet('order:locations:hot', orderKey, coordString),
            ]);

            trackingQueue
                .add(
                    'sync-hot-locations',
                    { userId: partnerIdStr, orderId: orderKey },
                    { jobId: `sync:loc:${orderKey}`, delay: 30000, removeOnComplete: true }
                )
                .catch((e) => logger.error(`BullMQ sync schedule failed: ${e.message}`));
        }
    } catch (err) {
        logger.error(`Real-time persistence layer error: ${err.message}`);
    }

    try {
        const db = getFirebaseDB();
        if (db) {
            db.ref(`active_orders/${orderKey}`)
                .update({
                    lat: numLat,
                    lng: numLng,
                    boy_lat: numLat,
                    boy_lng: numLng,
                    heading: safeHeading,
                    speed: safeSpeed,
                    accuracy: safeAccuracy,
                    last_updated: now,
                    status: status || 'on_the_way',
                })
                .catch((e) => logger.error(`Firebase orderRef update error: ${e.message}`));

            db.ref(`delivery_boys/${partnerIdStr}`)
                .update({
                    lat: numLat,
                    lng: numLng,
                    accuracy: safeAccuracy,
                    last_updated: now,
                    status: 'online',
                })
                .catch((e) => logger.error(`Firebase boyRef update error: ${e.message}`));
        }
    } catch (err) {
        if (!/not initialized/i.test(err?.message || '')) {
            logger.warn(`Firebase RTDB sync skipped: ${err.message}`);
        }
    }

    return true;
}
