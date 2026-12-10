import mongoose from 'mongoose';
import { FoodOrder } from '../models/order.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { sendNotificationToOwner, stopOrderRingSafely } from '../../../../core/notifications/firebase.service.js';
import { logger } from '../../../../utils/logger.js';

const RING_REPEAT_INTERVAL_MS = 15_000;
const RING_REPEAT_MAX_ATTEMPTS = 5;
const activeRingTimers = new Map();

/** Cancel any pending repeat-ring push timers for this restaurant order. */
export const cancelRestaurantRingRepeat = (orderId) => {
    const id = String(orderId || '').trim();
    if (!id) return;
    const timer = activeRingTimers.get(id);
    if (timer) {
        clearTimeout(timer);
        activeRingTimers.delete(id);
    }
};

/**
 * Re-sends high-priority new-order FCM alerts every 15s (up to ~75s) while the order is still unactioned
 * ('created') and the restaurant is online/accepting orders, so closed/lockscreen devices keep alerting.
 */
export const scheduleRestaurantRingRepeat = ({ orderId, orderLabel, restaurantId } = {}) => {
    const id = String(orderId || '').trim();
    const restId = String(restaurantId || '').trim();
    if (!id || !restId || !mongoose.Types.ObjectId.isValid(id)) return;

    cancelRestaurantRingRepeat(id);
    const label = String(orderLabel || id);
    let attempt = 0;

    const scheduleNext = () => {
        if (attempt >= RING_REPEAT_MAX_ATTEMPTS) {
            activeRingTimers.delete(id);
            return;
        }
        const timer = setTimeout(async () => {
            if (activeRingTimers.get(id) !== timer) return;
            attempt += 1;
            try {
                const [orderDoc, restDoc] = await Promise.all([
                    FoodOrder.findById(id).select('orderStatus fulfilment.state').lean(),
                    FoodRestaurant.findById(restId).select('isAcceptingOrders status').lean(),
                ]);
                const fulfilmentState = String(orderDoc?.fulfilment?.state || '').toLowerCase();
                const isStillCreated =
                    orderDoc?.orderStatus === 'created' &&
                    !['awaiting_customer', 'awaiting_payment', 'applying'].includes(fulfilmentState);
                const isRestaurantOnline =
                    Boolean(restDoc) &&
                    restDoc.isAcceptingOrders !== false &&
                    String(restDoc.status || '').toLowerCase() !== 'inactive';

                if (!isStillCreated || !isRestaurantOnline) {
                    activeRingTimers.delete(id);
                    return;
                }

                await sendNotificationToOwner({
                    ownerType: 'RESTAURANT',
                    ownerId: restId,
                    payload: {
                        title: 'New order waiting 🔔',
                        body: `Order #${label} is waiting for your confirmation.`,
                        data: {
                            type: 'new_order',
                            orderId: id,
                            orderMongoId: id,
                            restaurantId: restId,
                            link: `/food/restaurant/orders/${id}`,
                            ringRepeat: String(attempt),
                        },
                    },
                });
                scheduleNext();
            } catch (err) {
                logger.warn(`[RingRepeat] order ${id} attempt ${attempt}: ${err?.message || err}`);
                activeRingTimers.delete(id);
            }
        }, RING_REPEAT_INTERVAL_MS);

        if (typeof timer.unref === 'function') timer.unref();
        activeRingTimers.set(id, timer);
    };

    scheduleNext();
};

/** New-order pushes are tagged with the order's Mongo _id, so resolve a route id / order label to it. */
const resolveOrder = async (orderRef, order) => {
    const fromDoc = order?._id || order?.orderMongoId || order?.id;
    if (fromDoc && mongoose.Types.ObjectId.isValid(String(fromDoc))) {
        return { id: String(fromDoc), label: order?.order_id || order?.orderId || String(fromDoc) };
    }
    const ref = String(orderRef || '').trim();
    if (!ref) return null;
    const filter = mongoose.Types.ObjectId.isValid(ref) ? { _id: ref } : { order_id: ref };
    const doc = await FoodOrder.findOne(filter).select('_id order_id').lean();
    return doc ? { id: String(doc._id), label: doc.order_id || String(doc._id) } : null;
};

/**
 * Fire-and-forget: silences the ringing new-order notification on that partner's phone.
 * Never throws and never delays the API response.
 */
export const stopOrderRing = (ownerType, ownerId, orderRef, { order, title, body } = {}) => {
    if (!ownerType || !ownerId) return;
    if (String(ownerType).toUpperCase() === 'RESTAURANT') {
        const directId = order?._id || order?.orderMongoId || order?.id || orderRef;
        if (directId) cancelRestaurantRingRepeat(directId);
    }
    Promise.resolve()
        .then(async () => {
            const resolved = await resolveOrder(orderRef, order);
            if (!resolved) return;
            if (String(ownerType).toUpperCase() === 'RESTAURANT') {
                cancelRestaurantRingRepeat(resolved.id);
            }
            await stopOrderRingSafely({
                ownerType,
                ownerId: String(ownerId),
                orderId: resolved.id,
                title: title || `Order #${resolved.label}`,
                body: body || 'This order has been handled.',
            });
        })
        .catch((err) => logger.warn(`[RingStop] ${ownerType}:${ownerId} order ${orderRef}: ${err?.message || err}`));
};
