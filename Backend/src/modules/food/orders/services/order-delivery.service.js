import mongoose from 'mongoose';
import { FoodOrder } from '../models/order.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodTransaction } from '../models/foodTransaction.model.js';
import { FoodDeliveryPartner } from '../../delivery/models/deliveryPartner.model.js';
import {
  ValidationError,
  ForbiddenError,
  NotFoundError,
} from '../../../../core/auth/errors.js';
import { buildPaginatedResult, buildPaginationOptions } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { getFirebaseDB } from '../../../../config/firebase.js';
import { fetchPolyline } from '../utils/googleMaps.js';
import { sendDeliveryDropOtpSms } from '../../../taxi/services/smsService.js';

import * as foodTransactionService from './foodTransaction.service.js';
import * as dispatchService from './order-dispatch.service.js';
import * as performanceService from '../../performance/services/performance.service.js';
import { isPartnerInActiveZoneSync, isPartnerInZoneStrict, resolveRestaurantZoneId } from './order-dispatch.service.js';
import * as paymentService from './order-payment.service.js';
import { assertCashLimitNotBreached, enforceCashLimitAfterDelivery } from '../../delivery/services/deliveryCashLimit.service.js';
import { FoodZone } from '../../admin/models/zone.model.js';
import * as codVerificationService from './codVerification.service.js';

import {
  buildOrderIdentityFilter,
  buildRiderPaymentFields,
  emitDeliveryDropOtpToUser,
  enqueueOrderEvent,
  generateFourDigitDeliveryOtp,
  exceedsVehicleTripLimit,
  haversineKm,
  isScheduledOrderOnHold,
  SCHEDULED_DISPATCH_LEAD_MINUTES,
  notifyOwnerSafely,
  notifyOwnersSafely,
  pushStatusHistory,
  sanitizeOrderForExternal,
  isStatusAdvance,
} from './order.helpers.js';

function emitOrderUpdate(order, deliveryPartnerId, options = {}) {
  try {
    const io = getIO();
    if (io) {
      const dv =
        order.deliveryVerification?.toObject?.() || order.deliveryVerification;

      const partnerObj =
        order.dispatch?.deliveryPartnerId && typeof order.dispatch.deliveryPartnerId === 'object'
          ? {
              name: order.dispatch.deliveryPartnerId.name || order.dispatch.deliveryPartnerId.fullName || 'Delivery Partner',
              phone: order.dispatch.deliveryPartnerId.phone || order.dispatch.deliveryPartnerId.phoneNumber || '',
              avatar: order.dispatch.deliveryPartnerId.avatar || order.dispatch.deliveryPartnerId.profileImage || null
            }
          : undefined;

      const resolvedPartnerId =
        deliveryPartnerId?.toString?.() ||
        order.dispatch?.deliveryPartnerId?._id?.toString?.() ||
        order.dispatch?.deliveryPartnerId?.toString?.();

      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order.order_id || order._id.toString(),
        orderStatus: order.orderStatus,
        // Explicitly include delivery sub-status so restaurant frontend can detect
        // picked_up / reached_drop / delivered and stop its alert loop.
        status: order.deliveryState?.status || order.orderStatus,
        deliveryState: order.deliveryState,
        deliveryVerification: dv,
        dispatch: order.dispatch,
        assignmentInfo: order.assignmentInfo,
        deliveryPartnerId: resolvedPartnerId,
        deliveryPartner: partnerObj,
        handoverOtp: String(order.deliveryOtp || '').trim() || undefined,
      };

      if (resolvedPartnerId) {
        io.to(rooms.delivery(resolvedPartnerId)).emit('order_status_update', payload);
      }
      if (order.restaurantId) {
        io.to(rooms.restaurant(order.restaurantId)).emit('order_status_update', payload);
      }
      if (order.userId) {
        io.to(rooms.user(order.userId)).emit('order_status_update', payload);
      }
      if (order._id) {
        io.to(rooms.tracking(order._id)).emit('order_status_update', payload);
      }
      if (order.order_id) {
        io.to(rooms.tracking(order.order_id)).emit('order_status_update', payload);
      }
    }

    if (options.skipPush) return;

    // Only send push notifications for key delivery milestones
    const status = order.deliveryState?.status || order.orderStatus;
    if (!['picked_up', 'reached_drop', 'delivered'].includes(status)) return;

    let userTitle = '';
    let userBody = '';
    let restTitle = '';
    let restBody = '';
    let riderTitle = '';
    let riderBody = '';

    const displayOrderId = order.order_id || order.orderId || order._id?.toString?.() || '';

    if (status === 'picked_up') {
      userTitle = 'Order Picked Up! 🛵';
      userBody = 'Your order has been picked up by the delivery partner and is on the way to deliver your order.';
      restTitle = '';
      restBody = '';
      riderTitle = '';
      riderBody = '';
    } else if (status === 'reached_drop') {
      const billAmount = order.pricing?.total || order.amounts?.totalCustomerPaid || order.total || 0;
      const otpCode = String(order.deliveryOtp || '').trim() || '----';
      userTitle = '🚚 Your Delivery Partner Has Arrived!';
      userBody = `Your order has reached your location. Please come to the door to receive your order.\n\n💰 Total Bill: ₹${billAmount}\n🔐 Delivery OTP: ${otpCode}\n\nPlease share this OTP with the delivery partner to confirm and receive your order.\n\nThank you for choosing Eqosy! ❤️`;
      restTitle = '';
      restBody = '';
      riderTitle = '';
      riderBody = '';
    } else if (status === 'delivered') {
      userTitle = 'Order Completed! 🎉';
      userBody = 'Your order is completed, now enjoy your meal';
      restTitle = `Order #${displayOrderId} Delivered! ✅`;
      restBody = `Order #${displayOrderId} has been successfully delivered to customer.`;
      riderTitle = '';
      riderBody = '';
    }

    if (userTitle) {
      void notifyOwnerSafely(
        { ownerType: 'USER', ownerId: order.userId },
        {
          title: userTitle,
          body: userBody,
          dataOnly: false,
          data: {
            type: 'order_status_update',
            orderId: displayOrderId,
            orderMongoId: order._id?.toString?.() || '',
            orderStatus: status,
          },
        },
      );
    }

    if (restTitle) {
      void notifyOwnerSafely(
        { ownerType: 'RESTAURANT', ownerId: order.restaurantId },
        {
          title: restTitle,
          body: restBody,
          dataOnly: false,
          data: {
            type: 'order_status_update',
            orderId: displayOrderId,
            orderMongoId: order._id?.toString?.() || '',
            orderStatus: status,
          },
        },
      );
    }

    if (riderTitle) {
      void notifyOwnerSafely(
        { ownerType: 'DELIVERY_PARTNER', ownerId: deliveryPartnerId },
        {
          title: riderTitle,
          body: riderBody,
          dataOnly: false,
          data: {
            type: status === 'delivered' ? 'order_completed' : 'order_status_update',
            orderId: displayOrderId,
            orderMongoId: order._id?.toString?.() || '',
            paymentMethod: order.payment?.method || order.paymentMethod,
            amountCollected: String(order.pricing?.total || order.amounts?.totalCustomerPaid || 0),
          },
        },
      );
    }
  } catch (error) {
    logger.error(`Error emitting delivery order update: ${error?.message || error}`);
  }
}



// Lazy wrapper to avoid circular ESM init race condition
async function syncRazorpayQrPayment(orderDoc) {
  return paymentService.syncRazorpayQrPayment(orderDoc);
}




export async function getCurrentTripDelivery(deliveryPartnerId) {
  if (!deliveryPartnerId) {
    throw new ValidationError('Delivery partner ID required');
  }

  const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
  const order = await FoodOrder.findOne({
    'dispatch.deliveryPartnerId': partnerId,
    'dispatch.status': { $in: ['assigned', 'accepted', 'reaching_pickup', 'reached_pickup', 'picked_up', 'reaching_drop', 'reached_drop'] },
    orderStatus: {
      $nin: [
        'delivered',
        'returned_to_restaurant',
        'cancelled_by_user',
        'cancelled_by_restaurant',
        'cancelled_by_admin',
        'rejected',
        'Rejected'
      ],
    },
  })
    .populate({
      path: 'restaurantId',
      select: 'restaurantName name phone location addressLine1 area city state profileImage',
    })
    .populate({ path: 'userId', select: 'name phone' })
    .sort({ updatedAt: -1 })
    .lean();

  if (!order) return null;
  const tx = await FoodTransaction.findOne({ orderId: order._id }).lean();
  const out = sanitizeOrderForExternal(order);
  if (tx) {
    out.paymentMethod = tx.payment?.method || tx.paymentMethod || out.paymentMethod;
    out.payment = tx.payment || out.payment;
    out.pricing = tx.pricing || out.pricing;
    out.amounts = tx.amounts || out.amounts;
    out.transactionStatus = tx.status || out.transactionStatus;
    if (tx.payment?.status) out.paymentStatus = tx.payment.status;
  }
  // Recompute after the transaction override so "paid / collect cash" reflects the final payment data.
  Object.assign(out, buildRiderPaymentFields(out));
  return out;
}

/** Restaurant -> customer straight-line km for an order, 0 when coordinates are missing. */
function getOrderTripKm(order) {
  const storedDist = Number(order?.distanceKm ?? order?.pricing?.distanceKm ?? order?.pricing?.deliveryFeeBreakdown?.distanceKm);
  if (Number.isFinite(storedDist) && storedDist > 0) return storedDist;
  const rest = order?.restaurantId?.location?.coordinates;
  const cust = order?.deliveryAddress?.location?.coordinates || order?.address?.location?.coordinates;
  if (!Array.isArray(rest) || !Array.isArray(cust)) return 0;
  const km = haversineKm(rest[1], rest[0], cust[1], cust[0]);
  return Number.isFinite(km) ? km : 0;
}

export async function listOrdersAvailableDelivery(deliveryPartnerId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const partnerObjId = new mongoose.Types.ObjectId(deliveryPartnerId);

  // Fetch the delivery partner's zone info for filtering
  const partner = await FoodDeliveryPartner.findById(partnerObjId)
    .select('zoneId lastLat lastLng vehicleType availabilityStatus')
    .lean();

  const isOnline = partner?.availabilityStatus === 'online';

  const filter = {
    // Exclude orders that the current driver has explicitly handed over or rejected
    'dispatch.offeredTo': {
      $not: {
        $elemMatch: {
          partnerId: partnerObjId,
          action: { $in: ['handover', 'handed_over', 'rejected'] }
        }
      }
    },
    $or: isOnline
      ? [
          {
            'dispatch.status': { $in: ['unassigned', 'assigned'] },
            // Open orders only reach riders AFTER the restaurant has accepted them (never while still 'created' / 'pending_payment').
            orderStatus: { $in: ['confirmed', 'preparing', 'ready_for_pickup', 'ready'] },
          },
          {
            orderStatus: 'pending_cod_verification',
            'codVerification.state': 'awaiting_rider',
            'codVerification.currentOfferPartnerId': partnerObjId,
            'codVerification.offerExpiresAt': { $gt: new Date() },
          },
          {
            'dispatch.deliveryPartnerId': partnerObjId,
            orderStatus: {
              $nin: [
                'delivered',
                'returned_to_restaurant',
                'cancelled_by_user',
                'cancelled_by_restaurant',
                'cancelled_by_admin',
                'rejected',
                'Rejected'
              ],
            },
          },
        ]
      : [
          {
            'dispatch.deliveryPartnerId': partnerObjId,
            orderStatus: {
              $nin: [
                'delivered',
                'returned_to_restaurant',
                'cancelled_by_user',
                'cancelled_by_restaurant',
                'cancelled_by_admin',
                'rejected',
                'Rejected'
              ],
            },
          },
        ],
  };

  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('userId', 'name phone email')
      .populate(
        'restaurantId',
        'restaurantName name address phone ownerPhone location profileImage zoneId',
      )
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);

  // Scheduled orders stay hidden from delivery partners until 20 min before scheduledAt.
  let filteredDocs = (docs || []).filter((doc) => !isScheduledOrderOnHold(doc));
  if (partner) {
    const activeZones = await FoodZone.find({ isActive: true }).select('_id coordinates').lean();
    if (activeZones.length > 0) {
      // Strict: a rider only sees open orders of restaurants in their own zone.
      filteredDocs = filteredDocs.filter((doc) => {
        // Orders already assigned or offered directly (COD verification) to this partner always show
        if (doc.dispatch?.deliveryPartnerId && String(doc.dispatch.deliveryPartnerId) === String(deliveryPartnerId)) {
          return true;
        }
        if (doc.orderStatus === 'pending_cod_verification' && String(doc.codVerification?.currentOfferPartnerId) === String(deliveryPartnerId)) {
          return true;
        }
        const restZoneId = resolveRestaurantZoneId(doc.restaurantId, activeZones);
        return isPartnerInZoneStrict(partner, restZoneId, activeZones);
      });
    }
  }

  // Cycle / electric scooter riders only see trips they are allowed to take (orders already assigned to them stay visible).
  if (partner?.vehicleType) {
    const dispatchSettings = await dispatchService.getDispatchSettings();
    filteredDocs = filteredDocs.filter((doc) => {
      if (doc.dispatch?.deliveryPartnerId && String(doc.dispatch.deliveryPartnerId) === String(deliveryPartnerId)) return true;
      if (doc.orderStatus === 'pending_cod_verification' && String(doc.codVerification?.currentOfferPartnerId) === String(deliveryPartnerId)) {
        return true;
      }
      return !exceedsVehicleTripLimit(partner.vehicleType, { deliveryKm: getOrderTripKm(doc) }, dispatchSettings);
    });
  }

  const orderIds = filteredDocs.map((d) => d?._id).filter(Boolean);
  const txRows = orderIds.length
    ? await FoodTransaction.find({ orderId: { $in: orderIds } }).lean()
    : [];
  const txByOrderId = new Map(txRows.map((t) => [String(t.orderId), t]));

  const enriched = filteredDocs.map((doc) => {
    const tx = txByOrderId.get(String(doc?._id)) || null;
    const merged = tx
      ? {
          ...doc,
          paymentMethod: tx.payment?.method || tx.paymentMethod || doc.paymentMethod,
          payment: tx.payment || doc.payment,
          pricing: tx.pricing || doc.pricing,
          amounts: tx.amounts || doc.amounts,
          transactionStatus: tx.status || doc.transactionStatus,
        }
      : doc;
    const isCodOffer = merged.orderStatus === 'pending_cod_verification';
    // Rider must see "PAID online" vs "COLLECT ₹X" on every card.
    return {
      ...merged,
      ...buildRiderPaymentFields(merged),
      ...(isCodOffer
        ? {
            isCodVerification: true,
            codCharge: Number(merged.pricing?.codCharge) || 0,
            offerExpiresAt: merged.codVerification?.offerExpiresAt || null,
            offerWindowSec: Math.round(codVerificationService.COD_OFFER_WINDOW_MS / 1000),
          }
        : {}),
    };
  });

  return buildPaginatedResult({ docs: enriched, total: filteredDocs.length, page, limit });
}

export async function acceptOrderDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');
  await performanceService.assertNotSuspended('DELIVERY_PARTNER', deliveryPartnerId);
  {
    const acct = await FoodDeliveryPartner.findById(deliveryPartnerId).select('status').lean();
    if (acct?.status === 'on_hold') throw new ForbiddenError('Your account is on hold. You cannot accept new orders.');
    if (acct?.status === 'terminated') throw new ForbiddenError('Your account has been terminated.');
  }
  // Above the COD cash limit: no new orders until a deposit is verified by admin.
  await assertCashLimitNotBreached(deliveryPartnerId);

  // COD order still waiting for phone confirmation: accepting = approving it and calling the customer.
  {
    const pending = await FoodOrder.findOne(identity).select('orderStatus scheduledAt scheduledDispatched').lean();
    if (isScheduledOrderOnHold(pending)) {
      throw new ValidationError(`This is a scheduled order and will be available ${SCHEDULED_DISPATCH_LEAD_MINUTES} minutes before the scheduled time.`);
    }
    if (codVerificationService.isAwaitingCodVerification(pending)) {
      return codVerificationService.approveCodOrderByRider(orderId, deliveryPartnerId);
    }
  }

  const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);

  // Cycle / electric scooter riders cannot take long trips, even if the order reached their app some other way.
  {
    const [riderForLimit, orderForLimit] = await Promise.all([
      FoodDeliveryPartner.findById(partnerId).select('vehicleType').lean(),
      FoodOrder.findOne(identity).select('restaurantId deliveryAddress address').populate('restaurantId', 'location').lean(),
    ]);
    if (riderForLimit?.vehicleType && orderForLimit) {
      const dispatchSettings = await dispatchService.getDispatchSettings();
      if (exceedsVehicleTripLimit(riderForLimit.vehicleType, { deliveryKm: getOrderTripKm(orderForLimit) }, dispatchSettings)) {
        throw new ValidationError('This order is too far for your vehicle. Please skip it; a rider with a bike will get it.');
      }
    }
  }

  const activeZones = await FoodZone.find({ isActive: true }).select('_id coordinates').lean();
  if (activeZones && activeZones.length > 0) {
    const partner = await FoodDeliveryPartner.findById(partnerId).select('lastLat lastLng name zoneId').lean();
    const targetOrder = await FoodOrder.findOne(identity).select('restaurantId dispatch.deliveryPartnerId').lean();
    const alreadyMine = targetOrder?.dispatch?.deliveryPartnerId
      && String(targetOrder.dispatch.deliveryPartnerId) === String(partnerId);
    const restaurant = targetOrder?.restaurantId
      ? await FoodRestaurant.findById(targetOrder.restaurantId).select('zoneId zone location').lean()
      : null;
    const targetZoneId = resolveRestaurantZoneId(restaurant, activeZones);
    if (!alreadyMine && !isPartnerInZoneStrict(partner, targetZoneId, activeZones)) {
      throw new ValidationError('This order is outside your delivery zone.');
    }
  }
  const now = new Date();
  // 'created' is excluded on purpose: a rider can only take an order once the restaurant has accepted it.
  const acceptedStatuses = ['confirmed', 'preparing', 'ready_for_pickup', 'picked_up'];
  const cancellableStatuses = [
    'cancelled_by_user',
    'cancelled_by_restaurant',
    'cancelled_by_admin',
  ];

  const statusHistoryEntry = {
    byRole: 'DELIVERY_PARTNER',
    byId: partnerId,
    from: 'dispatchable',
    to: 'accepted',
    note: 'Delivery partner accepted order',
    at: now,
  };

  const order = await FoodOrder.findOneAndUpdate(
    {
      $and: [
        identity,
        {
          orderStatus: { $in: acceptedStatuses },
          $or: [
            { 'dispatch.status': 'unassigned' },
            {
              'dispatch.status': 'assigned',
              'dispatch.deliveryPartnerId': partnerId,
            },
          ],
        },
      ],
    },
    {
      $set: {
        'dispatch.deliveryPartnerId': partnerId,
        'dispatch.status': 'accepted',
        'dispatch.assignedAt': now,
        'dispatch.acceptedAt': now,
      },
      $push: {
        statusHistory: statusHistoryEntry,
      },
    },
    { new: true },
  ).populate('restaurantId userId');

  if (!order) {
    const existing = await FoodOrder.findOne(identity)
      .select('orderStatus dispatch')
      .lean();

    if (!existing) throw new NotFoundError('Order not found');
    if (cancellableStatuses.includes(existing.orderStatus)) {
      throw new ValidationError('Order was cancelled');
    }
    if (existing.orderStatus === 'delivered') {
      throw new ValidationError('Order already delivered');
    }
    if (!acceptedStatuses.includes(existing.orderStatus)) {
      throw new ValidationError('Order not ready for delivery assignment');
    }
    if (
      existing.dispatch?.status === 'accepted' &&
      String(existing.dispatch?.deliveryPartnerId || '') === String(deliveryPartnerId)
    ) {
      const acceptedOrder = await FoodOrder.findOne(identity)
        .populate('restaurantId userId');
      return acceptedOrder
        ? sanitizeOrderForExternal(acceptedOrder)
        : null;
    }
    if (
      existing.dispatch?.status === 'accepted' &&
      String(existing.dispatch?.deliveryPartnerId || '') !== String(deliveryPartnerId)
    ) {
      throw new ForbiddenError('Order already accepted by another partner');
    }

    throw new ValidationError('Order is no longer available to accept');
  }

  const responseOrder = sanitizeOrderForExternal(order);

  void (async () => {
    try {
      const rest = order.restaurantId;
      const userLoc = order.deliveryAddress?.location?.coordinates;
      const restLoc = rest?.location?.coordinates;

      if (restLoc?.[0] && userLoc?.[0]) {
        const polyline = await fetchPolyline(
          { lat: restLoc[1], lng: restLoc[0] },
          { lat: userLoc[1], lng: userLoc[0] },
        );

        const db = getFirebaseDB();
        if (db) {
          const orderRef = db.ref(`active_orders/${order._id.toString()}`);
          await orderRef
            .set({
              polyline,
              lat: restLoc[1],
              lng: restLoc[0],
              boy_lat: restLoc[1],
              boy_lng: restLoc[0],
              restaurant_lat: restLoc[1],
              restaurant_lng: restLoc[0],
              customer_lat: userLoc[1],
              customer_lng: userLoc[0],
              status: 'accepted',
              last_updated: Date.now(),
            })
            .catch((error) =>
              logger.error(`Firebase orderRef set error: ${error.message}`),
            );
        }
      }
    } catch (error) {
      logger.error(
        `Error initializing Firebase order tracking: ${error?.message || error}`,
      );
    }

    try {
      await foodTransactionService.updateTransactionRider(order._id, deliveryPartnerId);
    } catch (error) {
      logger.error(
        `Error updating delivery rider transaction for ${order._id}: ${error?.message || error
        }`,
      );
    }

    try {
      const io = getIO();
      if (io) {
        emitOrderUpdate(order, deliveryPartnerId);

        // Notify ALL delivery partners in the room/system that this order was claimed
        const claimedPayload = {
          orderId: order._id.toString(),
          orderMongoId: order._id?.toString?.(),
          claimedBy: deliveryPartnerId.toString(),
          status: 'accepted_by_other',
          message: 'Accepted by other driver',
        };
        io.to('delivery_partners').emit('order_claimed', claimedPayload);
        io.to('delivery_partners').emit('order_accepted_by_other', claimedPayload);

        const offeredPartners = order.dispatch?.offeredTo || [];
        for (const offer of offeredPartners) {
          const pid = offer.partnerId?.toString?.();
          if (pid && pid !== deliveryPartnerId.toString()) {
            io.to(rooms.delivery(pid)).emit('order_claimed', claimedPayload);
            io.to(rooms.delivery(pid)).emit('order_accepted_by_other', claimedPayload);
          }
        }
        logger.info(`[DeliveryDispatch] Broadcasted order_claimed to delivery_partners for order ${order._id.toString()}`);
      }

      // Synchronize OrderConversation to new delivery partner
      try {
        const { OrderConversation } = await import('../models/orderConversation.model.js');
        const { OrderMessage } = await import('../models/orderMessage.model.js');
        const conv = await OrderConversation.findOne({ orderId: order._id });
        if (conv) {
          conv.deliveryPartnerId = deliveryPartnerId;
          conv.partnerUnreadCount = 0;
          conv.status = 'CHAT_ACTIVE';
          await conv.save();

          const partnerDoc = await FoodDeliveryPartner.findById(deliveryPartnerId).select('fullName name').lean();
          const partnerName = partnerDoc?.fullName || partnerDoc?.name || 'Delivery Partner';

          const sysMsg = await OrderMessage.create({
            conversationId: conv._id,
            orderId: order._id,
            senderId: deliveryPartnerId,
            senderRole: 'SYSTEM',
            text: `${partnerName} has accepted your order as your delivery partner.`,
            messageType: 'system',
            status: 'sent',
          });

          if (io) {
            io.to(`order-chat:${order._id}`).emit('new-order-chat-message', {
              orderId: String(order._id),
              message: sysMsg.toObject(),
              conversation: conv.toObject(),
            });
          }
        }
      } catch (convErr) {
        logger.warn(`Accept order chat update error: ${convErr.message}`);
      }

      // Store does NOT get notified when rider accepts (Store gets 1. New Order, 2. Rider Reached Pickup, 3. Order Delivered)
      // Rider gets Notification #1: Order Accepted
      await notifyOwnersSafely(
        [
          { ownerType: 'USER', ownerId: order.userId },
        ],
        {
          title: 'Delivery Partner Assigned 🛵',
          body: 'A delivery partner has accepted your order.',
          data: {
            type: 'delivery_accepted',
            orderId: order._id.toString(),
            orderMongoId: order._id?.toString?.() || '',
            dispatchStatus: order.dispatch?.status,
            link: '/food/user/orders',
          },
        },
      );

      await notifyOwnerSafely(
        { ownerType: 'DELIVERY_PARTNER', ownerId: deliveryPartnerId },
        {
          title: 'Order Accepted! 🛵',
          body: `You have accepted Order #${order.order_id || order.orderId || order._id.toString()}. Head to the restaurant for pickup.`,
          data: {
            type: 'delivery_accepted',
            orderId: order.order_id || order.orderId || order._id.toString(),
            orderMongoId: order._id?.toString?.() || '',
          },
        },
      );
    } catch (error) {
      logger.error(
        `Error notifying delivery acceptance for ${order._id}: ${error?.message || error
        }`,
      );
    }
  })();

  enqueueOrderEvent('delivery_accepted', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    dispatchStatus: order.dispatch?.status,
    orderStatus: order.orderStatus,
  });

  return responseOrder;
}

export async function rejectOrderDelivery(orderId, deliveryPartnerId, details = {}) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (codVerificationService.isAwaitingCodVerification(order)) {
    return codVerificationService.rejectCodOrderByRider(orderId, deliveryPartnerId);
  }
  if (order.dispatch.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()) {
    throw new ForbiddenError('Not your order');
  }

  const wasAccepted = order.dispatch.status === 'accepted';
  if (!Array.isArray(order.dispatch.offeredTo)) {
    order.dispatch.offeredTo = [];
  }
  const offer = order.dispatch.offeredTo.find(
    (item) => String(item.partnerId) === String(deliveryPartnerId)
  );
  if (offer) {
    offer.action = 'rejected';
    offer.at = new Date();
  } else {
    order.dispatch.offeredTo.push({
      partnerId: new mongoose.Types.ObjectId(deliveryPartnerId),
      at: new Date(),
      action: 'rejected',
    });
  }

  order.dispatch.status = 'unassigned';
  order.dispatch.deliveryPartnerId = undefined;
  order.dispatch.assignedAt = undefined;
  order.dispatch.acceptedAt = undefined;
  pushStatusHistory(order, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from: 'assigned',
    to: 'unassigned',
    note: 'Rejected',
  });
  await order.save();

  void performanceService.onAssignmentRejected(order._id, deliveryPartnerId, { ...details, wasAccepted });

  enqueueOrderEvent('delivery_rejected', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
  });

  void dispatchService
    .tryAutoAssign(order._id)
    .catch((error) =>
      logger.error(`SmartDispatch: Auto-assign after reject failed: ${error.message}`),
    );

  return order.toObject();
}

export async function confirmReachedPickupDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }
  if (['pending_cod_verification', 'pending_payment'].includes(String(order.orderStatus || '').toLowerCase())) {
    throw new ValidationError('Confirm the COD order with the customer before arriving at the restaurant.');
  }
  if (order.orderStatus === 'delivered') {
    throw new ValidationError('Order already delivered');
  }

  const currentPhase = order.deliveryState?.currentPhase || '';
  const currentStatus = order.deliveryState?.status || '';
  if (currentPhase === 'at_pickup' || currentStatus === 'reached_pickup') {
    return order.toObject();
  }

  const from = currentStatus || currentPhase || order.orderStatus;
  order.deliveryState = {
    ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
    currentPhase: 'at_pickup',
    status: 'reached_pickup',
    reachedPickupAt: order.deliveryState?.reachedPickupAt || new Date(),
  };
  pushStatusHistory(order, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: 'reached_pickup',
    note: 'Reached pickup location',
  });
  await order.save();

  emitOrderUpdate(order, deliveryPartnerId);

  try {
    const restaurant = await FoodRestaurant.findById(order.restaurantId)
      .select('restaurantName')
      .lean();
    const partner = await FoodDeliveryPartner.findById(deliveryPartnerId)
      .select('name')
      .lean();

    const isFoodPreparing = ['confirmed', 'preparing'].includes(order.orderStatus);

    await notifyOwnersSafely(
      [
        { ownerType: 'RESTAURANT', ownerId: order.restaurantId },
        ...(isFoodPreparing ? [{ ownerType: 'USER', ownerId: order.userId }] : []),
      ],
      {
        title: isFoodPreparing ? 'Food preparation is taking longer 🟠' : 'Rider arrived!',
        body: isFoodPreparing
          ? 'Your delivery partner has arrived at the restaurant and is waiting for your order to be ready.'
          : `${partner?.name || 'The delivery partner'} has arrived at ${restaurant?.restaurantName || 'your restaurant'} to pick up Order #${order.order_id || order.orderId || order._id.toString()}.`,
        data: {
          type: 'rider_arrived',
          orderId: String(order.order_id || order.orderId || order._id.toString()),
          orderMongoId: String(order._id),
          partnerName: partner?.name || '',
          riderWaiting: isFoodPreparing,
        },
      },
    );
  } catch (error) {
    logger.error(
      `Error notifying restaurant/customer about rider arrival for ${order._id}: ${error?.message || error}`,
    );
  }

  enqueueOrderEvent('reached_pickup', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    orderStatus: order.orderStatus,
    deliveryPhase: order.deliveryState?.currentPhase,
    deliveryStatus: order.deliveryState?.status,
  });
  return order.toObject();
}

export async function confirmPickupDelivery(orderId, deliveryPartnerId, billImageUrl) {
  const identity = buildOrderIdentityFilter(orderId);
  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }

  const from = order.orderStatus;
  if (from === 'pending_cod_verification') {
    throw new ValidationError('Confirm the COD order with the customer before picking up.');
  }
  if (from === 'pending_payment') {
    throw new ValidationError('Payment is still pending for this order.');
  }
  if (from === 'created') {
    throw new ValidationError('Wait for the restaurant to accept this order before picking up.');
  }
  const nextStatus = 'picked_up';
  if (!isStatusAdvance(from, nextStatus)) {
    throw new ValidationError(`Order is already at status '${from}'. Cannot re-mark as '${nextStatus}'.`);
  }
  order.orderStatus = nextStatus;
  const pickedUpAt = new Date();
  const reachedPickupAt = order.deliveryState?.reachedPickupAt;
  const foodReadyAt = order.deliveryState?.foodReadyAt;
  const waitDurationMs = (reachedPickupAt && foodReadyAt)
    ? Math.max(0, new Date(foodReadyAt).getTime() - new Date(reachedPickupAt).getTime())
    : 0;

  order.deliveryState = {
    ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
    currentPhase: 'en_route_to_delivery',
    status: 'picked_up',
    pickedUpAt,
    // Restaurant handed the food over: its preparation clock stops here if "ready" was never tapped.
    foodReadyAt: foodReadyAt || pickedUpAt,
    riderWaitDurationMs: waitDurationMs,
    billImageUrl,
  };

  // Pre-generate handover OTP so user can see it as soon as food is on the way
  const existingOtp = String(order.deliveryOtp || '').trim();
  if (!existingOtp) {
    order.deliveryOtp = generateFourDigitDeliveryOtp();
    order.deliveryVerification = {
      ...(order.deliveryVerification?.toObject?.() ||
        order.deliveryVerification ||
        {}),
      dropOtp: { required: true, verified: false },
    };
  }

  emitDeliveryDropOtpToUser(order, String(order.deliveryOtp || "").trim());

  pushStatusHistory(order, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: 'picked_up',
    note: 'Order picked up',
  });
  await order.save();

  void performanceService.onOrderPickedUp(order, deliveryPartnerId);

  emitOrderUpdate(order, deliveryPartnerId);
  enqueueOrderEvent('picked_up', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    billImageUrl: billImageUrl || null,
  });
  return order.toObject();
}

const DROP_OTP_RESEND_COOLDOWN_MS = 30 * 1000;

export function resolveOtherRecipientPhone(order) {
  if (!order?.recipient?.isSomeoneElse) return '';
  const digits = String(order.recipient?.phone || '').replace(/\D/g, '').trim();
  return digits.length >= 10 ? digits : '';
}

export function isOrderForOther(order) {
  return Boolean(resolveOtherRecipientPhone(order));
}

function maskRecipientPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `******${digits.slice(-4)}` : '****';
}

async function dispatchOtherRecipientDropOtpSms(order, { throwOnError = false } = {}) {
  const recipientPhone = resolveOtherRecipientPhone(order);
  const otpCode = String(order?.deliveryOtp || '').trim();
  if (!recipientPhone || !otpCode) {
    return { sent: false, skipped: true };
  }

  try {
    await sendDeliveryDropOtpSms({
      phone: recipientPhone,
      otp: otpCode,
      orderId: order.order_id || order._id?.toString?.() || '',
    });

    if (!order.deliveryVerification) order.deliveryVerification = { dropOtp: {} };
    order.deliveryVerification.dropOtp = {
      ...(order.deliveryVerification?.dropOtp?.toObject?.() ||
        order.deliveryVerification?.dropOtp ||
        {}),
      required: true,
      verified: Boolean(order.deliveryVerification?.dropOtp?.verified),
      lastSmsSentAt: new Date(),
    };
    order.markModified('deliveryVerification');
    return { sent: true, maskedPhone: maskRecipientPhone(recipientPhone) };
  } catch (err) {
    logger.warn(
      `Delivery drop OTP SMS failed for order ${order?._id?.toString?.() || ''}: ${err?.message || err}`,
    );
    if (throwOnError) {
      throw err;
    }
    return { sent: false, error: err?.message || 'SMS dispatch failed' };
  }
}

export function resolveDropOtpForReachedDrop(existingOtp) {
  const normalized = String(existingOtp || '').trim();
  if (normalized) {
    return { otp: normalized, generated: false };
  }
  return { otp: generateFourDigitDeliveryOtp(), generated: true };
}

export async function confirmReachedDropDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }

  if (order.deliveryVerification?.dropOtp?.verified) {
    emitOrderUpdate(order, deliveryPartnerId);
    return sanitizeOrderForExternal(order);
  }

  const alreadyAtDrop =
    order.deliveryState?.currentPhase === 'at_drop' ||
    order.deliveryState?.status === 'reached_drop';
  const fromPhase =
    order.deliveryState?.status ||
    order.deliveryState?.currentPhase ||
    order.orderStatus ||
    '';

  const { otp: resolvedOtp, generated: shouldGenerateOtp } = resolveDropOtpForReachedDrop(
    order.deliveryOtp,
  );
  order.deliveryOtp = resolvedOtp;
  if (shouldGenerateOtp || !alreadyAtDrop || !order.deliveryVerification?.dropOtp?.required) {
    order.deliveryVerification = {
      ...(order.deliveryVerification?.toObject?.() ||
        order.deliveryVerification ||
        {}),
      dropOtp: {
        ...(order.deliveryVerification?.dropOtp?.toObject?.() ||
          order.deliveryVerification?.dropOtp ||
          {}),
        required: true,
        verified: Boolean(order.deliveryVerification?.dropOtp?.verified),
      },
    };
  }

  order.deliveryState = {
    ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
    currentPhase: 'at_drop',
    status: 'reached_drop',
    reachedDropAt: order.deliveryState?.reachedDropAt || new Date(),
  };

  if (!alreadyAtDrop) {
    pushStatusHistory(order, {
      byRole: 'DELIVERY_PARTNER',
      byId: deliveryPartnerId,
      from: fromPhase,
      to: 'reached_drop',
      note: 'Reached drop location',
    });
  }

  await order.save();

  // Only for "Order for someone else": send handover OTP SMS to recipient's registered phone.
  const shouldNotifyDropArrival = !alreadyAtDrop || shouldGenerateOtp;
  if (shouldNotifyDropArrival && isOrderForOther(order)) {
    const smsRes = await dispatchOtherRecipientDropOtpSms(order, { throwOnError: false });
    if (smsRes.sent) {
      await order.save();
    }
  }

  emitDeliveryDropOtpToUser(order, String(order.deliveryOtp || '').trim());
  emitOrderUpdate(order, deliveryPartnerId);
  enqueueOrderEvent('reached_drop', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    dropOtpRequired: order.deliveryVerification?.dropOtp?.required ?? true,
    dropOtpVerified: order.deliveryVerification?.dropOtp?.verified ?? false,
  });
  return sanitizeOrderForExternal(order);
}

export async function resendDropOtpDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }

  if (order.deliveryVerification?.dropOtp?.verified || order.orderStatus === 'delivered') {
    throw new ValidationError('Delivery OTP is already verified for this order.');
  }

  if (order.undeliveredReturn?.status === 'approved' || order.orderStatus === 'returned_to_restaurant') {
    throw new ValidationError('This order is being returned to the restaurant.');
  }

  if (!isOrderForOther(order)) {
    throw new ValidationError('OTP SMS resend is only available for orders placed for someone else.');
  }

  const lastSentAt = order.deliveryVerification?.dropOtp?.lastSmsSentAt
    ? new Date(order.deliveryVerification.dropOtp.lastSmsSentAt).getTime()
    : 0;
  if (lastSentAt > 0) {
    const elapsed = Date.now() - lastSentAt;
    if (elapsed < DROP_OTP_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((DROP_OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
      throw new ValidationError(`Please wait ${waitSec}s before resending OTP.`);
    }
  }

  if (!String(order.deliveryOtp || '').trim()) {
    order.deliveryOtp = generateFourDigitDeliveryOtp();
  }
  if (!order.deliveryVerification) order.deliveryVerification = { dropOtp: {} };
  order.deliveryVerification.dropOtp = {
    ...(order.deliveryVerification?.dropOtp?.toObject?.() ||
      order.deliveryVerification?.dropOtp ||
      {}),
    required: true,
    verified: false,
  };
  order.markModified('deliveryVerification');

  const smsRes = await dispatchOtherRecipientDropOtpSms(order, { throwOnError: true });
  await order.save();

  return {
    order: sanitizeOrderForExternal(order),
    maskedPhone: smsRes.maskedPhone,
  };
}

export async function verifyDropOtpDelivery(orderId, deliveryPartnerId, otp) {
  const identity = buildOrderIdentityFilter(orderId);
  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }

  if (order.deliveryVerification?.dropOtp?.verified) {
    return { order: sanitizeOrderForExternal(order) };
  }

  const otpStr = String(otp || '').trim();
  if (!otpStr) throw new ValidationError('OTP is required');

  if (!order.deliveryVerification?.dropOtp?.required) {
    throw new ValidationError(
      'OTP verification is not active for this order. Confirm reached drop first.',
    );
  }

  const expected = String(order.deliveryOtp || '').trim();
  if (!expected || expected !== otpStr) {
    throw new ValidationError(
      'Invalid OTP. Ask the customer for the code shown in their app.',
    );
  }

  if (!order.deliveryVerification) order.deliveryVerification = { dropOtp: {} };
  order.deliveryVerification.dropOtp = {
    ...(order.deliveryVerification?.dropOtp || {}),
    required: true,
    verified: true,
    verifiedAt: new Date()
  };
  order.markModified('deliveryVerification');
  await order.save();

  emitOrderUpdate(order, deliveryPartnerId, { skipPush: true });

  const sanitized = sanitizeOrderForExternal(order);
  const payMsg = sanitized.isPaid
    ? `OTP Verified! Payment is ALREADY PAID via ${String(sanitized.paymentMethod || 'online').toUpperCase()}. Collect ₹0 cash from customer.`
    : `OTP Verified! Please collect ₹${sanitized.collectCashAmount} cash from customer.`;

  return {
    order: sanitized,
    message: payMsg,
    paymentSummary: sanitized.paymentSummary
  };
}

export async function completeDelivery(orderId, deliveryPartnerId, body = {}) {
  const identity = buildOrderIdentityFilter(orderId);
  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }

  if (order.undeliveredReturn?.status === 'approved' || order.orderStatus === 'returned_to_restaurant') {
    throw new ValidationError('This order is being returned to the restaurant, so it cannot be marked as delivered.');
  }

  const { otp, ratings, handoverImageUrl, handoverPhoto } = body;
  const photoUrl = handoverImageUrl || handoverPhoto || '';
  logger.info(`[DeliveryComplete] Attempting to complete order ${order._id} for partner ${deliveryPartnerId}. Status: ${order.orderStatus}`);

  if (photoUrl) {
    order.deliveryVerification = {
      ...(order.deliveryVerification?.toObject?.() || order.deliveryVerification || {}),
      handoverImageUrl: photoUrl,
      handoverUploadedAt: new Date(),
    };
    order.markModified('deliveryVerification');
  }

  if (
    otp &&
    order.deliveryVerification?.dropOtp?.required &&
    !order.deliveryVerification?.dropOtp?.verified
  ) {
    const orderWithSecret = await FoodOrder.findById(order._id).select('+deliveryOtp');
    const expected = String(orderWithSecret?.deliveryOtp || '').trim();
    if (expected && expected === String(otp).trim()) {
      order.deliveryVerification.dropOtp.verified = true;
      order.markModified('deliveryVerification.dropOtp.verified');
      logger.info(`[DeliveryComplete] OTP verified during completion call for ${order._id}`);
    } else {
      throw new ValidationError('Invalid handover OTP provided.');
    }
  }

  if (
    order.deliveryVerification?.dropOtp?.required &&
    !order.deliveryVerification?.dropOtp?.verified &&
    !otp
  ) {
    throw new ValidationError(
      'Customer handover OTP is required. Verify the OTP from the customer before completing delivery.',
    );
  }

  const from = order.orderStatus;
  const nextStatus = 'delivered';
  if (from !== 'delivered' && !isStatusAdvance(from, nextStatus)) {
    logger.warn(`[DeliveryComplete] Status advance check failed for ${order._id}. Current: ${from}`);
    throw new ValidationError(`Order is already at status '${from}'. Cannot re-mark as '${nextStatus}'.`);
  }

  const tx = await FoodTransaction.findOne({ orderId: order._id }).lean();
  const prevPayStatus = String(tx?.payment?.status || order?.payment?.status || 'unpaid').toLowerCase();
  const payMethod = String(tx?.payment?.method || order?.payment?.method || order?.paymentMethod || 'cash').toLowerCase();

  logger.info(`[DeliveryComplete] Order ${order._id} payment: ${payMethod}, status: ${prevPayStatus}`);

  if (payMethod === 'razorpay_qr') {
    const syncedPayment = await syncRazorpayQrPayment(order);
    if (String(syncedPayment?.status || '').toLowerCase() !== 'paid') {
      throw new ValidationError('QR payment not verified yet');
    }
    order.payment = {
      ...(order.payment?.toObject?.() || order.payment || {}),
      method: 'razorpay_qr',
      status: 'paid',
    };
    order.markModified('payment');
  } else if (payMethod === 'cash') {
    // Keep FoodOrder synced to cash/paid (e.g. if switched from QR to cash) so cash-in-hand & cash limit checks count it.
    order.payment = {
      ...(order.payment?.toObject?.() || order.payment || {}),
      method: 'cash',
      status: 'paid',
      qr: {},
    };
    order.markModified('payment');
  }

  order.orderStatus = 'delivered';
  order.deliveryState = {
    ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
    currentPhase: 'delivered',
    status: 'delivered',
    deliveredAt: new Date(),
  };

  if (ratings) {
    order.ratings = {
      ...(order.ratings?.toObject?.() || order.ratings || {}),
      ...ratings,
    };
  }

  pushStatusHistory(order, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: 'delivered',
    note: 'Delivery completed successfully',
  });

  await order.save();

  const ledgerKind =
    payMethod === 'cash' && prevPayStatus === 'cod_pending'
      ? 'cod_marked_paid_on_delivery'
      : 'payment_snapshot_sync';

  await foodTransactionService.updateTransactionStatus(order._id, ledgerKind, {
    status: 'captured',
    ...(payMethod === 'cash' || payMethod === 'razorpay_qr' ? { paymentStatus: 'paid' } : {}),
    recordedByRole: 'DELIVERY_PARTNER',
    recordedById: deliveryPartnerId,
    note: `Delivery completed. Prev status: ${prevPayStatus}`,
  });

  // COD limit: if this delivery pushed cash in hand above the limit the partner is forced offline now.
  const cashStatus = await enforceCashLimitAfterDelivery(order, deliveryPartnerId);

  void performanceService.onOrderDelivered(order);

  emitOrderUpdate(order, deliveryPartnerId);
  enqueueOrderEvent('delivery_completed', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    payMethod,
    prevPayStatus,
    paymentStatus: order.payment?.status,
  });
  void codVerificationService.wakeWaitingCodOrders().catch((err) =>
    logger.warn(`[CodVerify] wake on delivery completion failed: ${err.message}`),
  );
  const sanitized = sanitizeOrderForExternal(order);
  return cashStatus?.blocked
    ? { ...sanitized, cashLimitExceeded: true, wentOffline: true, cashInHand: cashStatus.cashInHand, cashLimit: cashStatus.limit }
    : sanitized;
}

export async function updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity).select('+deliveryOtp');
  if (!order) throw new NotFoundError('Order not found');
  if (order.dispatch.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()) {
    throw new ForbiddenError('Not your order');
  }

  const from = order.orderStatus;
  if (!isStatusAdvance(from, orderStatus)) {
    throw new ValidationError(`Current order status '${from}' is further ahead than '${orderStatus}'. Order cannot be moved backwards.`);
  }
  order.orderStatus = orderStatus;
  pushStatusHistory(order, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: orderStatus,
  });
  await order.save();

  enqueueOrderEvent('delivery_status_updated', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    from,
    to: orderStatus,
  });
  return order.toObject();
}
