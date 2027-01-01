import mongoose from 'mongoose';
import { FoodOrder, FoodSettings } from '../models/order.model.js';
import { FoodReview } from '../models/foodReview.model.js';
// import { paymentSnapshotFromOrder } from './foodOrderPayment.service.js';
import { logger } from '../../../../utils/logger.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodDeliveryPartner } from '../../delivery/models/deliveryPartner.model.js';
import { FoodZone } from '../../admin/models/zone.model.js';
import { getZoneOrderingState } from '../../utils/zoneOrderingSchedule.js';
import { ValidationError, ForbiddenError, NotFoundError } from '../../../../core/auth/errors.js';
import { buildPaginationOptions, buildPaginatedResult } from '../../../../utils/helpers.js';
import { isSuperAdminLike, normalizeObjectIdList } from '../../../../core/admin/adminHierarchy.service.js';
import { FoodOffer } from '../../admin/models/offer.model.js';
import { FoodOfferUsage } from '../../admin/models/offerUsage.model.js';
import { FoodRestaurantCommission } from '../../admin/models/restaurantCommission.model.js';
import { FoodTransaction } from '../models/foodTransaction.model.js';
import { FoodUserPenalty } from '../models/userPenalty.model.js';
import { releasePenaltiesForCancelledOrder, withReturnOtpForRestaurant } from './order-return.service.js';
import { FoodSupportTicket } from '../../user/models/supportTicket.model.js';
import { config } from '../../../../config/env.js';
import {
  createRazorpayCheckoutOrder,
  verifyPaymentSignature,
  isRazorpayConfigured,
  initiateRazorpayRefund,
  fetchRazorpayOrderPayments
} from '../helpers/razorpay.helper.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { addOrderJob } from '../../../../queues/producers/order.producer.js';
import { fetchPolyline } from '../utils/googleMaps.js';
import { getFirebaseDB } from '../../../../config/firebase.js';
import * as foodTransactionService from './foodTransaction.service.js';
import * as userWalletService from '../../user/services/userWallet.service.js';
import { calculateOrderPricing, resolveOrderZoneId } from './order-pricing.service.js';
import { applyDemoLocationBypass } from '../../admin/services/demoMode.service.js';
import * as dispatchService from './order-dispatch.service.js';
import * as performanceService from '../../performance/services/performance.service.js';
import * as cancellationService from '../../cancellation/services/cancellation.service.js';
import * as deliveryService from './order-delivery.service.js';
import * as paymentService from './order-payment.service.js';
import * as partialFulfilmentService from './partialFulfilment.service.js';
import * as codVerificationService from './codVerification.service.js';
import { stopOrderRing } from './orderRingStop.service.js';
import { createShareTrackingId, getRecipientShareText, notifyRecipientOrderPlaced } from './recipientNotify.service.js';
import { normalizeRecipientLanguage } from '../utils/recipientMessages.js';
import { withoutCustomerPhone } from '../utils/customerContact.js';
import {
  enqueueOrderEvent,
  generateFourDigitDeliveryOtp,
  sanitizeOrderForExternal,
  emitDeliveryDropOtpToUser,
  notifyOwnersSafely,
  notifyAdminsSafely,
  notifyOwnerSafely,
  buildOrderIdentityFilter,
  toGeoPoint,
  pushStatusHistory,
  normalizeOrderForClient,
  applyAggregateRating,
  buildDeliverySocketPayload,
  notifyRestaurantNewOrder,
  canExposeOrderToRestaurant,
  isScheduledOrderOnHold,
  SCHEDULED_DISPATCH_LEAD_MINUTES,
  SCHEDULED_DISPATCH_LEAD_MS,
  isStatusAdvance,
  emitOrderStatusSocket,
} from './order.helpers.js';
// ðŸ—‘ï¸ Moved to foodTransaction.service.js to centralize finance logic.

/** Append-only food_order_payments row; never blocks main flow on failure */
// ðŸ—‘ï¸ Deprecated in favor of FoodTransaction system.

// ----- Settings -----
export async function getDispatchSettings() {
  return dispatchService.getDispatchSettings();
}

export async function updateDispatchSettings(dispatchMode, adminId) {
  return dispatchService.updateDispatchSettings(dispatchMode, adminId);
}

// ----- Calculate (validation + return pricing from payload) -----
export async function calculateOrder(userId, dto) {
  return calculateOrderPricing(userId, dto);
}

// Helper to safely convert string to ObjectId or throw ValidationError (400)
function toObjectId(id, fieldName = 'ID') {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  if (typeof id !== 'string' || !/^[0-9a-fA-F]{24}$/.test(id)) {
    throw new ValidationError(`Invalid ${fieldName} format`);
  }
  return new mongoose.Types.ObjectId(id);
}

// ----- Create order -----
export async function createOrder(userId, dto) {
  try {
    if (dto.scheduledAt) {
      const scheduledTs = new Date(dto.scheduledAt).getTime();
      if (!Number.isFinite(scheduledTs)) {
        throw new ValidationError("Invalid scheduled time. Please select a valid delivery time.");
      }
      // 1 minute grace for clock skew / slot rounding; anything earlier is in the past.
      if (scheduledTs < Date.now() - 60 * 1000) {
        throw new ValidationError("Scheduled time has already passed. Please select a future time.");
      }
    }

    const restaurantId = toObjectId(dto.restaurantId, 'Restaurant ID');
    const restaurant = await FoodRestaurant.findById(restaurantId)
      .select("status restaurantName zoneId location isAcceptingOrders isActive openingTime closingTime outletTimings deliveryTimings openDays")
      .lean();

    if (!restaurant) throw new ValidationError("Restaurant not found");

    // Dev Mode: keep the saved delivery address consistent with the bypassed pricing location.
    await applyDemoLocationBypass(dto, restaurant);

    try {
      const { FoodRestaurantOutletTimings } = await import('../../restaurant/models/outletTimings.model.js');
      const timingsDoc = await FoodRestaurantOutletTimings.findOne({ restaurantId }).lean();
      if (timingsDoc?.timings) {
        restaurant.outletTimings = timingsDoc.timings;
      }
    } catch {
      // ignore
    }

    const { getRestaurantAvailabilityStatusServer } = await import('../../utils/foodAvailability.js');
    const availabilityDate = dto.scheduledAt ? new Date(dto.scheduledAt) : new Date();
    const availability = getRestaurantAvailabilityStatusServer(restaurant, availabilityDate);
    if (!availability.isOpen) {
      throw new ValidationError(availability.message || "Restaurant is currently closed and not accepting orders");
    }

    // Admin paused new orders for this zone (e.g. heavy rain): block before pricing / payment.
    try {
      const pauseZoneId = await resolveOrderZoneId(
        { ...dto, address: dto.address || dto.deliveryAddress, deliveryAddress: dto.deliveryAddress || dto.address },
        restaurant
      ) || restaurant.zoneId;
      if (pauseZoneId && mongoose.Types.ObjectId.isValid(String(pauseZoneId))) {
        const pausedZone = await FoodZone.findById(pauseZoneId).select("orderingPaused orderingPausedMessage orderingSchedule").lean();
        // Manual pause overrides the daily schedule.
        const orderingState = getZoneOrderingState(pausedZone);
        if (orderingState.blocked) {
          throw new ValidationError(
            orderingState.message ||
              "We are not taking orders in your area right now. Please try again later."
          );
        }
      }
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      logger.warn(`Zone ordering-pause check failed: ${err.message}`);
    }

    const settings = await getDispatchSettings();
    const dispatchMode = settings.dispatchMode;

    // For "order for someone else" the rider calls / hands over to the recipient, not the payer.
    const forOther = Boolean(dto.orderForSomeoneElse);
    const deliveryAddress = {
      label: dto.address?.label || "Home",
      name: forOther ? dto.recipientName : (dto.address?.name || dto.address?.fullName || dto.customerName || ""),
      fullName: forOther ? dto.recipientName : (dto.address?.fullName || dto.address?.name || dto.customerName || ""),
      street: dto.address?.street || "",
      additionalDetails: dto.address?.additionalDetails || "",
      city: dto.address?.city || "",
      state: dto.address?.state || "",
      zipCode: dto.address?.zipCode || "",
      phone: forOther ? dto.recipientPhone : (dto.address?.phone || ""),
      location: dto.address?.location?.coordinates
        ? { type: "Point", coordinates: dto.address.location.coordinates }
        : undefined,
    };

    const paymentMethod = dto.paymentMethod === "card" ? "razorpay" : dto.paymentMethod;
    const isCash = paymentMethod === "cash";
    const isWallet = paymentMethod === "wallet";

    // Ensure pricing is present and consistent.
    const computedSubtotal = (dto.items || []).reduce((sum, item) => {
      const price = Number(item?.price);
      const qty = Number(item?.quantity);
      if (!Number.isFinite(price) || !Number.isFinite(qty)) return sum;
      return sum + Math.max(0, price) * Math.max(0, qty);
    }, 0);

    const pricingResult = await calculateOrderPricing(userId, {
      ...dto,
      restaurantId: String(restaurantId),
      address: dto.address || dto.deliveryAddress,
      deliveryAddress: dto.deliveryAddress || dto.address,
    });
    if (!pricingResult?.pricing) {
      throw new ValidationError("Unable to calculate order pricing from fee settings");
    }
    // Store the server-priced lines, never the prices the client sent.
    dto.items = pricingResult.items;
    // Reject a payment method the admin has switched off (razorpay_qr is the COD-style flow).
    const allowedMethods = pricingResult.pricing.paymentMethods;
    const methodKey = paymentMethod === "razorpay_qr" ? "cash" : paymentMethod;
    if (allowedMethods && allowedMethods[methodKey] === false) {
      if (methodKey === "cash" && pricingResult.pricing.codRestaurantEnabled === false) {
        const max = Number(pricingResult.pricing.codRestaurantMaxAmount);
        throw new ValidationError(
          Number.isFinite(max) && max > 0
            ? `This restaurant accepts Cash on Delivery only for orders up to Rs ${max}. Please pay online.`
            : "This restaurant doesn't accept COD orders."
        );
      }
      const label = methodKey === "cash" ? "Cash on Delivery" : methodKey === "wallet" ? "Wallet payment" : "Online payment";
      throw new ValidationError(`${label} is currently unavailable. Please choose another payment method.`);
    }

    const normalizedPricing = {
      subtotal: Number(pricingResult.pricing.subtotal ?? computedSubtotal) || 0,
      tax: Number(pricingResult.pricing.tax ?? 0) || 0,
      gstRate: Number(pricingResult.pricing.gstRate ?? 0) || 0,
      gstBreakdown: pricingResult.pricing.gstBreakdown || null,
      isGrocery: Boolean(pricingResult.pricing.isGrocery),
      userDeliveryFee: Number(pricingResult.pricing.userDeliveryFee ?? pricingResult.pricing.deliveryFee ?? 0) || 0,
      userTax: Number(pricingResult.pricing.userTax ?? pricingResult.pricing.tax ?? 0) || 0,
      packagingFee: Number(pricingResult.pricing.packagingFee ?? 0) || 0,
      deliveryFee: Number(pricingResult.pricing.deliveryFee ?? 0) || 0,
      distanceKm: Math.round(Number(pricingResult.pricing.distanceKm ?? pricingResult.pricing.deliveryFeeBreakdown?.distanceKm ?? 0) * 100) / 100,
      deliveryFeeBreakdown: pricingResult.pricing.deliveryFeeBreakdown || null,
      adminDeliveryCommissionEnabled: Boolean(pricingResult.pricing.adminDeliveryCommissionEnabled || false),
      adminDeliveryCommissionPercent: Number(pricingResult.pricing.adminDeliveryCommissionPercent ?? 0) || 0,
      adminDeliveryCommissionAmount: Number(pricingResult.pricing.adminDeliveryCommissionAmount ?? 0) || 0,
      riderDeliveryEarningAfterAdminCommission: Number(pricingResult.pricing.riderDeliveryEarningAfterAdminCommission ?? 0) || 0,
      deliveryPartnerIncentiveEnabled: Boolean(pricingResult.pricing.deliveryPartnerIncentiveEnabled || false),
      deliveryPartnerIncentivePercent: Number(pricingResult.pricing.deliveryPartnerIncentivePercent ?? 0) || 0,
      deliveryPartnerIncentiveAmount: Number(pricingResult.pricing.deliveryPartnerIncentiveAmount ?? 0) || 0,
      deliveryPartnerIncentiveEligible: Boolean(pricingResult.pricing.deliveryPartnerIncentiveEligible || false),
      platformFee: Number(pricingResult.pricing.platformFee ?? 0) || 0,
      surgeAmount: Number(pricingResult.pricing.surgeAmount ?? 0) || 0,
      surgeTitle: pricingResult.pricing.surgeTitle || undefined,
      additionalCharges: Array.isArray(pricingResult.pricing.additionalCharges) ? pricingResult.pricing.additionalCharges : [],
      additionalChargesTotal: Number(pricingResult.pricing.additionalChargesTotal ?? 0) || 0,
      discount: Number(pricingResult.pricing.discount ?? 0) || 0,
      prepaidDiscount: 0,
      deliveryPartnerTip: 0,
      total: Number(pricingResult.pricing.total ?? 0) || 0,
      currency: String(pricingResult.pricing.currency || "INR"),
      couponCode: pricingResult.pricing.couponCode || null,
      appliedCoupon: pricingResult.pricing.appliedCoupon || null,
    };

    const resolvedOrderZoneId = await resolveOrderZoneId(
      {
        ...dto,
        address: dto.address || dto.deliveryAddress,
        deliveryAddress: dto.deliveryAddress || dto.address,
      },
      restaurant
    );
    const orderZoneId = resolvedOrderZoneId
      ? toObjectId(resolvedOrderZoneId, 'Zone ID')
      : toObjectId(restaurant.zoneId, 'Restaurant Zone ID');

    normalizedPricing.deliveryPartnerTip = Math.round(
      Math.max(0, Number(dto.pricing?.deliveryPartnerTip ?? 0) || 0) * 100,
    ) / 100;

    const computedTotal = Math.max(
      0,
      (Number.isFinite(normalizedPricing.subtotal) ? normalizedPricing.subtotal : 0) +
      (Number.isFinite(normalizedPricing.tax) ? normalizedPricing.tax : 0) +
      (Number.isFinite(normalizedPricing.packagingFee) ? normalizedPricing.packagingFee : 0) +
      (Number.isFinite(normalizedPricing.deliveryFee) ? normalizedPricing.deliveryFee : 0) +
      (Number.isFinite(normalizedPricing.platformFee) ? normalizedPricing.platformFee : 0) +
      (Number.isFinite(normalizedPricing.surgeAmount) ? normalizedPricing.surgeAmount : 0) +
      (Number.isFinite(normalizedPricing.additionalChargesTotal) ? normalizedPricing.additionalChargesTotal : 0) +
      (Number.isFinite(normalizedPricing.deliveryPartnerTip) ? normalizedPricing.deliveryPartnerTip : 0) -
      (Number.isFinite(normalizedPricing.discount) ? normalizedPricing.discount : 0),
    );

    normalizedPricing.total = Math.round(computedTotal * 100) / 100;

    if (
      paymentMethod === "cash" &&
      pricingResult.pricing.codLimit !== null &&
      pricingResult.pricing.codLimit !== undefined &&
      normalizedPricing.total >= pricingResult.pricing.codLimit
    ) {
      throw new ValidationError('COD unavailable for this order amount');
    }

    // Final total can differ from the quote (tip etc.), so check the restaurant's COD maximum again.
    const restaurantCodMax = Number(pricingResult.pricing.codRestaurantMaxAmount);
    if (
      (paymentMethod === "cash" || paymentMethod === "razorpay_qr") &&
      Number.isFinite(restaurantCodMax) &&
      (restaurantCodMax <= 0 || normalizedPricing.total > restaurantCodMax)
    ) {
      throw new ValidationError(
        restaurantCodMax > 0
          ? `This restaurant accepts Cash on Delivery only for orders up to Rs ${restaurantCodMax}. Please pay online.`
          : "This restaurant doesn't accept COD orders."
      );
    }

    if (paymentMethod === "razorpay" && !isRazorpayConfigured()) {
      throw new ValidationError("Razorpay payment gateway is not configured");
    }

    // COD handling charge (admin-set, + 18% GST) is added to cash orders only; online/wallet orders never carry it.
    // The COD limits above are checked on the food bill without it, matching what checkout showed.
    if (isCash && Number(pricingResult.pricing.codChargeTotal) > 0) {
      normalizedPricing.codCharge = Number(pricingResult.pricing.codCharge) || 0;
      normalizedPricing.codChargeGstRate = Number(pricingResult.pricing.codChargeGstRate) || 0;
      normalizedPricing.codChargeGst = Number(pricingResult.pricing.codChargeGst) || 0;
      normalizedPricing.total = Math.round(
        (normalizedPricing.total + normalizedPricing.codCharge + normalizedPricing.codChargeGst) * 100,
      ) / 100;
    }

    // Prepaid discount applies only to online (razorpay) and wallet orders.
    if ((paymentMethod === "razorpay" || isWallet) && Number(pricingResult.pricing.prepaidDiscount) > 0) {
      const appliedPrepaid = Math.min(Number(pricingResult.pricing.prepaidDiscount) || 0, normalizedPricing.total);
      normalizedPricing.prepaidDiscount = Math.round(appliedPrepaid * 100) / 100;
      normalizedPricing.total = Math.max(
        0,
        Math.round((normalizedPricing.total - normalizedPricing.prepaidDiscount) * 100) / 100,
      );
    }

    const payment = {
      method: paymentMethod,
      status: isCash ? "cod_pending" : isWallet ? "paid" : "created",
      amountDue: normalizedPricing.total || 0,
      razorpay: {},
      qr: {},
    };

    const riderBasePay = Math.round((Number(normalizedPricing.deliveryFeeBreakdown?.basePayout || 0) * 100)) / 100;
    const riderDeliveryFeeShare = Math.round((Number(normalizedPricing.riderDeliveryEarningAfterAdminCommission || 0) * 100)) / 100;
    const riderSurgePay = Number(normalizedPricing.surgeAmount) || 0;
    const riderIncentivePay = Math.round((Number(normalizedPricing.deliveryPartnerIncentiveAmount || 0) * 100)) / 100;
    const riderTipPay = Math.round((Number(normalizedPricing.deliveryPartnerTip || 0) * 100)) / 100;
    // riderDeliveryFeeShare already includes base pay + per-km delivery earnings after admin commission.
    // Do NOT add riderBasePay again to prevent double payout.
    const riderTotalPayout = Math.round((riderDeliveryFeeShare + riderSurgePay + riderIncentivePay + riderTipPay) * 100) / 100;
    const riderEarning = riderTotalPayout;

    // Calculate restaurant commission from subtotal
    let restaurantCommission = 0;
    try {
      const snapshot = await foodTransactionService.getRestaurantCommissionSnapshot({
        pricing: normalizedPricing,
        restaurantId: restaurantId
      });
      restaurantCommission = Number(snapshot?.commissionAmount) || 0;
      // Freeze how the commission was derived so later league changes never rewrite this order.
      normalizedPricing.restaurantCommissionRate = Number(snapshot?.commissionRate) || 0;
      normalizedPricing.restaurantCommissionType = snapshot?.commissionType || 'percentage';
      normalizedPricing.restaurantCommissionSource = snapshot?.source || 'default';
      normalizedPricing.restaurantCommissionLeague = snapshot?.leagueKey || '';
      normalizedPricing.restaurantCommissionMonth = snapshot?.monthKey || '';
    } catch (err) {
      logger.error(`Commission calculation failed for order: ${err.message}`);
    }

    normalizedPricing.restaurantCommission = restaurantCommission;

    // Admin gets platform fee + additional charges + restaurant commission (delivery fee, surge & tip go 100% directly to delivery partner)
    const platformProfit = Math.max(
      0,
      (Number.isFinite(normalizedPricing.platformFee) ? normalizedPricing.platformFee : 0) +
      (Number.isFinite(normalizedPricing.additionalChargesTotal) ? normalizedPricing.additionalChargesTotal : 0) +
      restaurantCommission,
    );

    // Cash orders are first confirmed with the customer by a delivery partner (codVerification.service.js);
    // they reach the restaurant only after that. Future scheduled ones start verifying 20 min before the slot.
    const needsCodVerification = isCash;
    const isScheduledFutureAtCreate =
      Boolean(dto.scheduledAt) && new Date(dto.scheduledAt).getTime() - Date.now() > SCHEDULED_DISPATCH_LEAD_MS;
    const initialStatus = (paymentMethod === "razorpay" || paymentMethod === "card")
      ? "pending_payment"
      : needsCodVerification
        ? codVerificationService.PENDING_COD_STATUS
        : "created";

    const order = new FoodOrder({
      userId: toObjectId(userId, 'User ID'),
      restaurantId: restaurantId,
      zoneId: orderZoneId,
      items: (dto.items || []).map(item => ({
        ...item,
        itemId: toObjectId(item.itemId, 'Item ID')
      })),
      deliveryAddress,
      customerName: String((forOther ? dto.recipientName : dto.customerName) || deliveryAddress.fullName || ""),
      customerPhone: String((forOther ? dto.recipientPhone : dto.customerPhone) || deliveryAddress.phone || ""),
      ...(dto.orderForSomeoneElse
        ? {
            recipient: {
              isSomeoneElse: true,
              name: dto.recipientName,
              phone: dto.recipientPhone,
              language: normalizeRecipientLanguage(dto.language),
            },
          }
        : {}),
      pricing: normalizedPricing,
      payment,
      orderStatus: initialStatus,
      ...(needsCodVerification
        ? { codVerification: codVerificationService.buildInitialCodVerification({ scheduled: isScheduledFutureAtCreate }) }
        : {}),
      dispatch: { modeAtCreation: dispatchMode, status: "unassigned" },
      statusHistory: [
        {
          at: new Date(),
          byRole: "SYSTEM",
          from: "",
          to: initialStatus,
          note: initialStatus === "pending_payment"
            ? "Order created, awaiting payment"
            : needsCodVerification
              ? "Order placed, awaiting COD confirmation by delivery partner"
              : "Order placed",
        },
      ],
      note: String(dto.note || ""),
      sendCutlery: dto.sendCutlery !== false,
      deliveryFleet: String(dto.deliveryFleet || "standard"),
      scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
      riderBasePay: Number(riderBasePay) || 0,
      riderSurgePay: Number(riderSurgePay) || 0,
      riderDeliveryFeeShare: Number(riderDeliveryFeeShare) || 0,
      riderIncentivePay: Number(riderIncentivePay) || 0,
      riderTotalPayout: Number(riderTotalPayout) || 0,
      riderEarning: Number(riderEarning) || 0,
      platformProfit: Number(platformProfit) || 0,
    });

    let razorpayPayload = null;

    if (paymentMethod === "razorpay") {
      const amountPaise = Math.round((normalizedPricing.total || 0) * 100);
      try {
        razorpayPayload = await createRazorpayCheckoutOrder(amountPaise, "INR", order._id.toString());
        payment.razorpay = { orderId: razorpayPayload.orderId, paymentId: "", signature: "" };
        payment.status = "created";
        // Update order payment state before saving
        order.payment = payment;
      } catch (err) {
        logger.error(`Razorpay order creation failed: ${err.message}`);
        throw new ValidationError(err?.message || "Payment gateway error");
      }
    }

    if (!order.shareTrackingId) {
      order.shareTrackingId = createShareTrackingId();
    }

    await order.save();

    // The customer's pending penalty is now part of this order's bill.
    if (Array.isArray(pricingResult.penaltyIds) && pricingResult.penaltyIds.length > 0) {
      try {
        await FoodUserPenalty.updateMany(
          { _id: { $in: pricingResult.penaltyIds }, paidAt: null, $or: [{ status: 'pending' }, { source: 'cancellation_policy', status: 'applied' }] },
          { $set: { status: 'applied', appliedOrderId: order._id, appliedAt: new Date() } },
        );
        // Wallet orders are paid immediately; online orders are marked paid only after payment verification.
        if (String(order.payment?.status || '').toLowerCase() === 'paid') {
          await cancellationService.markPenaltiesPaidForOrder(order._id, 'wallet');
        }
      } catch (penaltyErr) {
        logger.error(`Failed to mark penalties applied for order ${order._id}: ${penaltyErr.message}`);
      }
    }

    // Automatic Inventory Control: Deduct ordered stock and notify if out of stock or low stock
    try {
      const { FoodItem } = await import('../../admin/models/food.model.js');
      const { notifyInventoryControl } = await import('../../restaurant/services/restaurantFood.service.js');
      for (const item of (dto.items || [])) {
        if (item?.itemId && mongoose.Types.ObjectId.isValid(String(item.itemId))) {
          const foodDoc = await FoodItem.findById(item.itemId);
          if (foodDoc && typeof foodDoc.stockQuantity === 'number' && foodDoc.stockQuantity !== null) {
            const prevStock = foodDoc.stockQuantity;
            const prevAvailable = foodDoc.isAvailable;
            const newStock = Math.max(0, foodDoc.stockQuantity - (Number(item.quantity) || 1));
            foodDoc.stockQuantity = newStock;
            if (newStock === 0) {
              foodDoc.isAvailable = false;
            }
            await foodDoc.save();

            void notifyInventoryControl({
              foodItem: foodDoc,
              previousIsAvailable: prevAvailable,
              currentIsAvailable: foodDoc.isAvailable,
              stockQuantity: newStock,
              restaurantId
            });
          }
        }
      }
    } catch (invErr) {
      logger.error(`Inventory control update error for order ${order._id}: ${invErr.message}`);
    }

    if (isWallet) {
      try {
        await userWalletService.deductWalletBalance(userId, order.pricing.total, `Payment for order #${order.order_id || order._id}`, { orderId: order._id });
      } catch (err) {
        await FoodOrder.deleteOne({ _id: order._id });
        throw err;
      }
    }

    // Phase 2: Create initial transaction (Non-blocking but logged)
    try {
      await foodTransactionService.createInitialTransaction(order);
    } catch (err) {
      logger.error(`[CRITICAL] Initial transaction failed for order ${order._id}: ${err.message}`);
      // We don't throw here to avoid failing the whole order if transaction logging fails
    }

    // Realtime + push notifications.
    try {
      const isAwaitingOnlinePayment =
        String(paymentMethod || "").toLowerCase() === "razorpay" &&
        String(payment?.status || "").toLowerCase() !== "paid";

      const isScheduledFutureOrder =
        Boolean(order.scheduledAt) &&
        (new Date(order.scheduledAt).getTime() - Date.now() > SCHEDULED_DISPATCH_LEAD_MS);

      const formattedScheduledTime = order.scheduledAt
        ? new Date(order.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';
      const isCodConfirmNow = needsCodVerification && !isScheduledFutureOrder;
      const codConfirmBody = `Order #${order.order_id || order._id} is placed. Our delivery partner will call you in a moment to confirm your Cash on Delivery order. Please keep your phone nearby.`;

      await notifyOwnersSafely([{ ownerType: "USER", ownerId: userId }], {
        title: isAwaitingOnlinePayment
          ? "Complete Payment to Confirm Order"
          : isScheduledFutureOrder
          ? `Order Scheduled for ${formattedScheduledTime} ⏰`
          : isCodConfirmNow
          ? "Order Placed - Please answer our call 📞"
          : "Order Confirmed! 🎉",
        body: isAwaitingOnlinePayment
          ? `Order #${order.order_id || order._id} is created. Please complete payment to send it to ${restaurant.restaurantName || "the restaurant"}.`
          : isCodConfirmNow
          ? codConfirmBody
          : isScheduledFutureOrder
          ? `Your order #${order.order_id || order._id} is scheduled for ${formattedScheduledTime}. It will be sent to the restaurant ${SCHEDULED_DISPATCH_LEAD_MINUTES} minutes before your scheduled time.`
          : `Your order #${order.order_id || order._id} from ${restaurant.restaurantName || "the restaurant"} has been placed successfully.`,
        image: "https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png",
        data: {
          type: isAwaitingOnlinePayment ? "order_created_pending_payment" : "order_created",
          orderId: String(order._id),
          orderMongoId: order._id.toString(),
          link: `/food/user/orders/${order._id.toString()}`,
        },
      });

      // Online orders wait for Razorpay verification / webhook before dispatching.
      // Restaurant gets new-order request only if NOT a future scheduled order (> 20 mins away).
      // Cash orders go to a delivery partner for phone confirmation first (restaurant is notified after that).
      if (isAwaitingOnlinePayment) {
        logger.info(`[Online Payment Pending] Order #${order.order_id || order._id} awaiting payment confirmation before restaurant dispatch.`);
      } else if (isCodConfirmNow) {
        void codVerificationService.startCodVerification(order._id).catch((err) =>
          logger.error(`COD verification start failed for order ${order._id}: ${err.message}`),
        );
      } else if (!isScheduledFutureOrder) {
        order.scheduledDispatched = true;
        await order.save();
        await notifyRestaurantNewOrder(order);
      } else {
        logger.info(`[Scheduled Order Created] Order #${order.order_id || order._id} is scheduled for ${order.scheduledAt}. Dispatch to restaurant deferred to ${SCHEDULED_DISPATCH_LEAD_MINUTES} minutes prior.`);
      }

      emitOrderStatusSocket(
        { userId },
        {
          orderMongoId: order._id.toString(),
          orderId: order.order_id || order._id.toString(),
          orderStatus: order.orderStatus,
          title: isAwaitingOnlinePayment
            ? "Complete Payment to Confirm Order"
            : isScheduledFutureOrder
            ? "Order Scheduled!"
            : isCodConfirmNow
            ? "Order Placed!"
            : "Order Confirmed!",
          message: isAwaitingOnlinePayment
            ? `Order #${order.order_id || order._id} is created. Please complete payment to send it to ${restaurant.restaurantName || "the restaurant"}.`
            : isCodConfirmNow
            ? codConfirmBody
            : isScheduledFutureOrder
            ? `Your order #${order.order_id || order._id} is scheduled for ${formattedScheduledTime}. It will be sent to the restaurant ${SCHEDULED_DISPATCH_LEAD_MINUTES} minutes before scheduled time.`
            : `Your order #${order.order_id || order._id} from ${restaurant.restaurantName || "the restaurant"} has been placed successfully.`,
        },
      );
    } catch (err) {
      logger.warn(`Notifications failed for order ${order._id}: ${err.message}`);
    }

    // Handle Coupon usage (only record when the coupon actually applied to the order)
    const couponCode = normalizedPricing.appliedCoupon?.code
      ? String(normalizedPricing.appliedCoupon.code).trim().toUpperCase()
      : "";
    if (couponCode) {
      try {
        const offer = await FoodOffer.findOne({ couponCode }).lean();
        if (offer) {
          await FoodOffer.updateOne({ _id: offer._id }, { $inc: { usedCount: 1 } });
          await FoodOfferUsage.updateOne(
            { offerId: offer._id, userId: toObjectId(userId, 'User ID') },
            { $inc: { count: 1 }, $set: { lastUsedAt: new Date() } },
            { upsert: true },
          );
        }
      } catch (err) {
        logger.error(`Coupon usage update failed: ${err.message}`);
      }
    }

    const saved = normalizeOrderForClient(order);
    if (forOther) {
      // Online orders: the receiver is told only after the payment succeeds (verifyPayment / Razorpay recovery).
      if (paymentMethod !== "razorpay") void notifyRecipientOrderPlaced(order._id);
      try {
        saved.recipientShareText = await getRecipientShareText(order, restaurant.restaurantName);
      } catch (err) {
        logger.warn(`Recipient share text failed for order ${order._id}: ${err.message}`);
      }
    }
    return { order: saved, razorpay: razorpayPayload };
  } catch (err) {
    logger.error(`Order placement error: ${err.message}`, { stack: err.stack, userId, dto });
    if (err instanceof ValidationError || err instanceof ForbiddenError || err instanceof NotFoundError) {
      throw err;
    }
    // Transform system errors to Generic validation error with 500 logging
    throw new ValidationError(err.message || "Something went wrong while placing your order. Please try again.");
  }
}

// ----- Verify payment -----
export async function verifyPayment(userId, dto) {
  const identity = buildOrderIdentityFilter(dto.orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (order.payment.status === "paid")
    return { order: normalizeOrderForClient(order), payment: order.payment };
  if (order.payment.status === "refunded") {
    throw new ValidationError("Order payment has already been refunded");
  }
  if (["cancelled_by_restaurant", "cancelled_by_admin"].includes(order.orderStatus)) {
    throw new ValidationError("Order was already cancelled");
  }

  const valid = verifyPaymentSignature(
    dto.razorpayOrderId,
    dto.razorpayPaymentId,
    dto.razorpaySignature,
  );
  if (!valid) throw new ValidationError("Payment verification failed");

  order.payment.status = "paid";
  order.payment.razorpay.paymentId = dto.razorpayPaymentId;
  order.payment.razorpay.signature = dto.razorpaySignature;

  const from = order.orderStatus;
  order.orderStatus = "created";
  if (from === "cancelled_by_user" || from === "pending_payment") {
    order.cancelledAt = null;
    order.cancelledBy = "";
    order.cancellationReason = "";
    order.cancellationComment = "";
  }

  pushStatusHistory(order, {
    byRole: "USER",
    byId: userId,
    from: from,
    to: "created",
    note: "Payment verified, order confirmed",
  });
  await order.save();

  await foodTransactionService.updateTransactionStatus(order._id, 'captured', {
    status: 'captured',
    razorpayPaymentId: dto.razorpayPaymentId,
    razorpaySignature: dto.razorpaySignature,
    recordedByRole: "USER",
    recordedById: new mongoose.Types.ObjectId(userId)
  });

  // The money for any cancellation charge on this order has now really arrived: clear it (re-enables COD).
  void cancellationService.markPenaltiesPaidForOrder(order._id, 'online');
  void notifyRecipientOrderPlaced(order._id);

  // After online payment is verified, now notify restaurant about the new order.
  // Scheduled orders stay on hold until 20 min before scheduledAt (released by processScheduledFoodOrders).
  if (!isScheduledOrderOnHold(order)) {
    if (order.scheduledAt) {
      order.scheduledDispatched = true;
      await order.save();
    }
    await notifyRestaurantNewOrder(order);
  }

  // Notify Customer about payment success
  await notifyOwnersSafely([{ ownerType: "USER", ownerId: userId }], {
    title: "Payment Successful! ✅",
    body: `We have received your payment of ₹${order.payment.amountDue} for Order #${order._id.toString()}.`,
    image: "https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png",
    data: {
      type: "payment_success",
      orderId: String(order._id.toString()),
      orderMongoId: String(order._id),
    },
  });

  emitOrderStatusSocket(
    { userId },
    {
      orderMongoId: order._id.toString(),
      orderId: order.order_id || order._id.toString(),
      orderStatus: order.orderStatus,
      paymentMethod: order.payment?.method || "razorpay",
      paymentStatus: "paid",
      title: "Payment Successful!",
      message: `We have received your payment for Order #${order._id.toString()}.`,
    },
  );

  try {
    const io = getIO();
    if (io) {
      io.to("admin_room").emit("order_status_update", {
        orderMongoId: order._id.toString(),
        orderId: order.order_id || order._id.toString(),
        orderStatus: order.orderStatus,
        status: order.orderStatus,
        paymentMethod: order.payment?.method || "razorpay",
        paymentStatus: "paid",
      });
    }
  } catch (err) {
    logger.warn(`verifyPayment admin socket emit failed: ${err?.message || err}`);
  }

  return { order: normalizeOrderForClient(order), payment: order.payment };
}

const ABANDONED_ONLINE_PAYMENT_MS = 5 * 60 * 1000;
let abandonedPaymentSweepRunning = false;

async function findRazorpayPaidAttempt(order) {
  const rzOrderId = order?.payment?.razorpay?.orderId;
  if (!rzOrderId || !isRazorpayConfigured()) return null;
  try {
    const paymentsResp = await fetchRazorpayOrderPayments(rzOrderId);
    const items = Array.isArray(paymentsResp?.items) ? paymentsResp.items : [];
    return items.find((p) => ["captured", "authorized"].includes(String(p?.status || "").toLowerCase())) || null;
  } catch (err) {
    logger.warn(`Razorpay payment lookup failed for order ${order?._id}: ${err?.message || err}`);
    return null;
  }
}

export async function recoverCapturedRazorpayOrder(order, paymentObj = {}, { byRole = "SYSTEM", note = "Payment synced from Razorpay" } = {}) {
  if (!order) return null;
  const rzPaymentId = paymentObj?.id || paymentObj?.razorpayPaymentId || order.payment?.razorpay?.paymentId || "";
  const from = order.orderStatus;

  order.payment.status = "paid";
  if (rzPaymentId) order.payment.razorpay.paymentId = rzPaymentId;

  const shouldActivate = from === "pending_payment" || (from === "cancelled_by_user" && order.payment?.status !== "refunded");
  if (shouldActivate) {
    order.orderStatus = "created";
    order.cancelledAt = null;
    order.cancelledBy = "";
    order.cancellationReason = "";
    order.cancellationComment = "";
    pushStatusHistory(order, {
      byRole,
      from,
      to: "created",
      note,
    });
  }

  await order.save();

  try {
    await foodTransactionService.updateTransactionStatus(order._id, "captured", {
      status: "captured",
      ...(rzPaymentId ? { razorpayPaymentId: rzPaymentId } : {}),
      note,
      recordedByRole: byRole,
    });
  } catch (err) {
    logger.warn(`recoverCapturedRazorpayOrder ledger sync failed: ${err?.message || err}`);
  }

  void cancellationService.markPenaltiesPaidForOrder(order._id, "online");
  if (shouldActivate) void notifyRecipientOrderPlaced(order._id);

  if (shouldActivate && !isScheduledOrderOnHold(order)) {
    if (!order.scheduledDispatched) {
      order.scheduledDispatched = true;
      await order.save();
    }
    await notifyRestaurantNewOrder(order);
  }

  try {
    const io = getIO();
    if (io) {
      const displayId = order.order_id || order._id.toString();
      const payload = {
        orderMongoId: order._id.toString(),
        orderId: displayId,
        displayId,
        orderStatus: order.orderStatus,
        status: order.orderStatus,
        paymentMethod: order.payment?.method || "razorpay",
        paymentStatus: "paid",
      };
      if (order.userId) io.to(rooms.user(order.userId)).emit("order_status_update", payload);
      io.to("admin_room").emit("order_status_update", payload);
    }
  } catch (err) {
    logger.warn(`recoverCapturedRazorpayOrder socket emit failed: ${err?.message || err}`);
  }

  return order;
}

export async function markOnlinePaymentFailedOrder(
  orderDoc,
  { byRole = "USER", byId = null, reason = "", code = "", verifyGateway = false } = {},
) {
  if (!orderDoc) return { order: null, updated: false };
  const order = typeof orderDoc.save === "function" ? orderDoc : await FoodOrder.findById(orderDoc._id || orderDoc);
  if (!order) return { order: null, updated: false };

  const payMethod = String(order.payment?.method || "").toLowerCase();
  const payStatus = String(order.payment?.status || "").toLowerCase();
  if (payMethod !== "razorpay") {
    return { order: normalizeOrderForClient(order), updated: false };
  }
  if (payStatus === "paid" || payStatus === "refunded") {
    return { order: normalizeOrderForClient(order), updated: false, alreadyPaid: true };
  }

  const allowedStatuses = ["pending_payment", "created", "placed", "pending", "cancelled_by_user"];
  if (!allowedStatuses.includes(order.orderStatus)) {
    return { order: normalizeOrderForClient(order), updated: false };
  }
  if (payStatus === "failed" && order.orderStatus === "cancelled_by_user") {
    return { order: normalizeOrderForClient(order), updated: false, alreadyFailed: true };
  }

  if (verifyGateway) {
    const paidAttempt = await findRazorpayPaidAttempt(order);
    if (paidAttempt) {
      const recovered = await recoverCapturedRazorpayOrder(order, paidAttempt, {
        byRole: "SYSTEM",
        note: "Payment recovered from Razorpay gateway",
      });
      return { order: normalizeOrderForClient(recovered), updated: true, recoveredAsPaid: true };
    }
  }

  const cleanReason = String(reason || "").trim() || "Online payment failed or cancelled by customer";
  const noteText = code ? `${cleanReason} (${code})` : cleanReason;
  const from = order.orderStatus;

  order.payment.status = "failed";
  if (order.orderStatus !== "cancelled_by_user") {
    order.orderStatus = "cancelled_by_user";
  }
  order.cancelledAt = order.cancelledAt || new Date();
  order.cancelledBy = order.cancelledBy || (byRole === "SYSTEM" ? "SYSTEM" : "USER");
  order.cancellationReason = order.cancellationReason || cleanReason;

  pushStatusHistory(order, {
    byRole,
    byId: byId || undefined,
    from,
    to: order.orderStatus,
    note: noteText,
  });

  await order.save();
  void releasePenaltiesForCancelledOrder(order._id);

  try {
    await foodTransactionService.updateTransactionStatus(order._id, "payment_failed", {
      status: "failed",
      note: noteText,
      recordedByRole: byRole,
      ...(byId ? { recordedById: byId } : {}),
    });
  } catch (err) {
    logger.warn(`markOnlinePaymentFailedOrder transaction sync failed: ${err?.message || err}`);
  }

  try {
    const io = getIO();
    if (io) {
      const displayId = order.order_id || order._id.toString();
      const payload = {
        orderMongoId: order._id.toString(),
        orderId: displayId,
        displayId,
        orderStatus: order.orderStatus,
        status: order.orderStatus,
        paymentMethod: order.payment?.method || "razorpay",
        paymentStatus: "failed",
        cancelledBy: String(order.cancelledBy || byRole || "USER").toLowerCase(),
        cancellationReason: order.cancellationReason || cleanReason,
        message: `Online payment failed for Order #${displayId}.`,
      };
      if (order.userId) {
        io.to(rooms.user(order.userId)).emit("order_payment_failed", payload);
        io.to(rooms.user(order.userId)).emit("order_status_update", payload);
      }
      io.to("admin_room").emit("order_payment_failed", payload);
      io.to("admin_room").emit("order_status_update", payload);
    }
  } catch (err) {
    logger.warn(`markOnlinePaymentFailedOrder socket emit failed: ${err?.message || err}`);
  }

  return { order: normalizeOrderForClient(order), updated: true };
}

export async function failOrderPayment(userId, dto) {
  const userObjId = new mongoose.Types.ObjectId(userId);
  const identity = dto.orderId ? buildOrderIdentityFilter(dto.orderId) : null;
  const filter = identity
    ? { ...identity, userId: userObjId }
    : { "payment.razorpay.orderId": String(dto.razorpayOrderId).trim(), userId: userObjId };

  const order = await FoodOrder.findOne(filter);
  if (!order) throw new NotFoundError("Order not found");

  return markOnlinePaymentFailedOrder(order, {
    byRole: "USER",
    byId: userObjId,
    reason: dto.reason,
    code: dto.code,
    verifyGateway: true,
  });
}

export async function expireAbandonedOnlineOrders() {
  if (abandonedPaymentSweepRunning) return 0;
  abandonedPaymentSweepRunning = true;
  try {
    const cutoff = new Date(Date.now() - ABANDONED_ONLINE_PAYMENT_MS);
    const recentGatewayCutoff = Date.now() - 24 * 60 * 60 * 1000;
    const staleOrders = await FoodOrder.find({
      "payment.method": "razorpay",
      $or: [
        {
          orderStatus: "pending_payment",
          "payment.status": { $in: ["created", "failed"] },
          createdAt: { $lte: cutoff },
        },
        {
          orderStatus: "cancelled_by_user",
          "payment.status": "created",
        },
      ],
    }).limit(50);

    if (!staleOrders.length) return 0;

    let processed = 0;
    for (const order of staleOrders) {
      try {
        const isRecent = order.createdAt && new Date(order.createdAt).getTime() >= recentGatewayCutoff;
        const result = await markOnlinePaymentFailedOrder(order, {
          byRole: "SYSTEM",
          reason: "Online payment not completed",
          verifyGateway: Boolean(isRecent && order.orderStatus === "pending_payment"),
        });
        if (result?.updated) processed += 1;
      } catch (orderErr) {
        logger.warn(`expireAbandonedOnlineOrders error for ${order._id}: ${orderErr?.message || orderErr}`);
      }
    }

    if (processed > 0) {
      logger.info(`[Online Payment Watchdog] Marked ${processed} abandoned/unpaid online order(s) as failed.`);
    }
    return processed;
  } catch (err) {
    logger.error(`expireAbandonedOnlineOrders error: ${err?.message || err}`);
    return 0;
  } finally {
    abandonedPaymentSweepRunning = false;
  }
}

// ----- Auto-assign -----

/**
 * Start or continue a smart cascading dispatch.
 * @param {string} orderId - Mongo ID of the order.
 * @param {object} options - Options (retry count, etc)
 */
export async function tryAutoAssign(orderId, options = {}) {
  return dispatchService.tryAutoAssign(orderId, options);
}

/**
 * Triggered by worker after 60 seconds of zero response.
 */
export async function processDispatchTimeout(orderId, partnerId, options = {}) {
  return dispatchService.processDispatchTimeout(orderId, partnerId, options);
}

// ----- User: list, get, cancel -----
export async function listOrdersUser(userId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return buildPaginatedResult({
      docs: [],
      total: 0,
      page,
      limit,
    });
  }
  const filter = {
    userId: new mongoose.Types.ObjectId(userId),
    orderStatus: { $ne: 'pending_payment' }
  };
  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate(
        "restaurantId",
        "restaurantName profileImage area city location rating totalRatings isActive isRestaurant zoneId status slug coverImages cuisines estimatedDeliveryTime pricingAttributes menuImages",
      )
      .populate("dispatch.deliveryPartnerId", "name phone rating totalRatings")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  return buildPaginatedResult({
    docs: docs.map((doc) => normalizeOrderForClient(doc)),
    total,
    page,
    limit,
  });
}

async function ensureShareTrackingId(order) {
  if (!order || order.shareTrackingId) return order;
  const shareTrackingId = createShareTrackingId();
  await FoodOrder.updateOne(
    { _id: order._id },
    { $set: { shareTrackingId } },
  );
  return { ...order, shareTrackingId };
}

export async function getOrderById(
  orderId,
  { userId, restaurantId, deliveryPartnerId, admin, adminContext } = {},
) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");
  const order = await FoodOrder.findOne(identity)
    .populate(
      "restaurantId",
      "restaurantName ownerPhone profileImage area city location rating totalRatings primaryContactNumber zoneId",
    )
    .populate("dispatch.deliveryPartnerId", "name fullName phone phoneNumber rating totalRatings profileImage avatar lastLocation lastLat lastLng lastLocationAt")
    .populate("userId", "name fullName phone email")
    .select("+deliveryOtp")
    .lean();
  if (!order) throw new NotFoundError("Order not found");

  if (admin) {
    if (adminContext && !isSuperAdminLike(adminContext)) {
      const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
      const allowedZoneIdsStr = normalizeObjectIdList(rawZoneIds).map(String);
      if (allowedZoneIdsStr.length === 0) {
        throw new ForbiddenError("You do not have permission to view orders in this zone");
      }

      let orderZoneIdStr = order.zoneId ? String(order.zoneId) : null;
      if (!orderZoneIdStr && order.restaurantId?.zoneId) {
        orderZoneIdStr = String(order.restaurantId.zoneId);
      }

      if (orderZoneIdStr && !allowedZoneIdsStr.includes(orderZoneIdStr)) {
        throw new ForbiddenError("You do not have permission to view orders in this zone");
      }
    }
    return normalizeOrderForClient(order);
  }

  const orderUserId = order.userId?._id?.toString() || order.userId?.toString();
  const orderRestaurantId = order.restaurantId?._id?.toString() || order.restaurantId?.toString();
  const orderPartnerId = order.dispatch?.deliveryPartnerId?._id?.toString() || order.dispatch?.deliveryPartnerId?.toString();

  if (userId && orderUserId !== userId.toString())
    throw new ForbiddenError("Not your order");
  if (restaurantId && orderRestaurantId !== restaurantId.toString())
    throw new ForbiddenError("Not your restaurant order");
  if (restaurantId && (!canExposeOrderToRestaurant(order) || isScheduledOrderOnHold(order)))
    throw new NotFoundError("Order not found");
  if (deliveryPartnerId && orderPartnerId !== deliveryPartnerId.toString())
    throw new ForbiddenError("Not assigned to you");

  if (deliveryPartnerId || restaurantId) {
    return sanitizeOrderForExternal(order);
  }

  if (userId) {
    const orderWithShare = await ensureShareTrackingId(order);
    const drop = orderWithShare.deliveryVerification?.dropOtp || {};
    const secret = String(orderWithShare.deliveryOtp || "").trim();
    const out = normalizeOrderForClient(orderWithShare);
    delete out.deliveryOtp;
    out.deliveryVerification = {
      ...(orderWithShare.deliveryVerification || {}),
      dropOtp: {
        required: Boolean(drop.required),
        verified: Boolean(drop.verified),
      },
    };
    if (!drop.verified && secret) {
      out.handoverOtp = secret;
    }
    return out;
  }

  return sanitizeOrderForExternal(order);
}

export async function getDropOtpUser(orderId, userId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");
  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  }).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");

  const phase = order.deliveryState?.currentPhase;
  const status = order.orderStatus;
  const eligiblePhases = ["at_drop", "en_route_to_delivery"];
  const isEligible = eligiblePhases.includes(phase) || status === "picked_up";

  if (!isEligible) {
    throw new ValidationError(
      "Rider is still at the restaurant. Wait for them to pick up your order to see the OTP."
    );
  }

  return { otp: order.deliveryOtp };
}

/**
 * Watchdog: Recovers orders stuck in 'assigned' or 'preparing' status for too long.
 * Should be called on server startup.
 */
export async function recoverStuckOrders() {
  const now = new Date();
  const FIVE_MIN = 5 * 60 * 1000;
  const TWO_MIN = 2 * 60 * 1000;

  try {
    // 1. Stuck in 'assigned' (partner never accepted) for > 2m
    const stuckAssigned = await FoodOrder.find({
      'dispatch.status': 'assigned',
      'dispatch.acceptedAt': { $exists: false },
      'dispatch.assignedAt': { $lt: new Date(now - TWO_MIN) },
      orderStatus: { $nin: ['delivered', 'returned_to_restaurant', 'cancelled_by_user', 'cancelled_by_restaurant'] }
    });

    if (stuckAssigned.length > 0) {
      logger.info(`Watchdog: Healing ${stuckAssigned.length} stuck assigned orders.`);
      for (const order of stuckAssigned) {
        // Reset status to unassigned and re-trigger auto-assign
        order.dispatch.status = 'unassigned';
        order.dispatch.deliveryPartnerId = null;
        await order.save();
        await tryAutoAssign(order._id);
      }
    }

    // 2. Clear old dispatching locks (cleanup in case of crash)
    await FoodOrder.updateMany(
      { 'dispatch.dispatchingAt': { $lt: new Date(now - FIVE_MIN) } },
      { $unset: { 'dispatch.dispatchingAt': '' } }
    );

  } catch (err) {
    logger.error(`Watchdog recovery error: ${err.message}`);
  }
}

/**
 * Watchdog / Worker: Processes scheduled food orders whose scheduledAt time is within the configured lead window (20 minutes).
 * Dispatches them to the restaurant (or starts COD rider verification) if not already dispatched.
 */
export async function processScheduledFoodOrders() {
  try {
    const dispatchCutoff = new Date(Date.now() + SCHEDULED_DISPATCH_LEAD_MS);
    const dueOrders = await FoodOrder.find({
      scheduledAt: { $exists: true, $ne: null, $lte: dispatchCutoff },
      scheduledDispatched: { $ne: true },
      orderStatus: { $nin: ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin', 'pending_payment'] }
    });

    if (!dueOrders.length) return;

    logger.info(`[Scheduled Orders Watchdog] Processing ${dueOrders.length} scheduled order(s) due for restaurant dispatch.`);

    for (const order of dueOrders) {
      try {
        if (codVerificationService.isAwaitingCodVerification(order)) {
          await codVerificationService.startCodVerification(order._id);
          logger.info(`[Scheduled Order] COD order #${order.order_id || order._id} released for delivery-partner confirmation.`);
          continue;
        }
        const claimed = await FoodOrder.findOneAndUpdate(
          {
            _id: order._id,
            scheduledDispatched: { $ne: true },
            orderStatus: { $nin: ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin', 'pending_payment'] },
          },
          { $set: { scheduledDispatched: true } },
          { new: true },
        );
        if (!claimed) continue;
        await notifyRestaurantNewOrder(claimed);
        logger.info(`[Scheduled Order Dispatched] Order #${claimed.order_id || claimed._id} sent to restaurant.`);
      } catch (orderErr) {
        logger.error(`[Scheduled Order Dispatch Error] Order #${order._id}: ${orderErr.message}`);
      }
    }
  } catch (err) {
    logger.error(`[Scheduled Orders Process Error]: ${err.message}`);
  }
}


export async function resyncState(userId, role) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return { activeOrder: null };
  }
  if (role === "USER") {
    const order = await FoodOrder.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      orderStatus: {
        $nin: [
          "pending_payment",
          "delivered",
          "returned_to_restaurant",
          "cancelled_by_user",
          "cancelled_by_restaurant",
          "cancelled_by_admin",
        ],
      },
    })
      .select("+deliveryOtp")
      .sort({ createdAt: -1 })
      .lean();

    if (order) {
      const out = normalizeOrderForClient(order);
      // Re-add handover OTP if order is picked up
      if (
        (order.deliveryState?.currentPhase === "at_drop" || order.orderStatus === "picked_up") &&
        !order.deliveryVerification?.dropOtp?.verified &&
        order.deliveryOtp
      ) {
        out.handoverOtp = order.deliveryOtp;
      }
      return { activeOrder: out };
    }
    return { activeOrder: null };
  }

  if (role === "DELIVERY_PARTNER") {
    const order = await FoodOrder.findOne({
      "dispatch.deliveryPartnerId": new mongoose.Types.ObjectId(userId),
      "dispatch.status": { $in: ["assigned", "accepted"] },
      orderStatus: {
        $nin: ["delivered", "returned_to_restaurant", "cancelled_by_user", "cancelled_by_restaurant", "cancelled_by_admin"],
      },
    })
      .populate("restaurantId")
      .lean();
    return { activeOrder: order ? sanitizeOrderForExternal(order) : null };
  }

  return {};
}

export async function cancelOrder(orderId, userId, payload = {}) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");

  // Stage-based cancellation policy (after the restaurant accepted): charges + Food Rescue. Returns early.
  const policy = await cancellationService.evaluateForOrder(order);
  if (policy.applies && policy.stage >= 2) {
    const reasonCode = typeof payload === 'object' ? (payload.reasonCode || '') : '';
    const comment = typeof payload === 'object' ? (payload.cancellationComment || payload.cancellationReason || '') : String(payload || '');
    await cancellationService.cancelWithPolicy(order._id, userId, {
      reasonCode, comment, acknowledgePenalty: typeof payload === 'object' && payload.acknowledgePenalty === true,
    });
    return normalizeOrderForClient(await FoodOrder.findById(order._id));
  }

  const allowed = ["created", "placed", "pending", "pending_payment", codVerificationService.PENDING_COD_STATUS];
  if (!allowed.includes(order.orderStatus))
    throw new ValidationError("Order cannot be cancelled because the restaurant has already accepted or processed it.");

  const cancellationReason = typeof payload === 'string' ? payload : (payload.cancellationReason || payload.reason || '');
  const cancellationComment = typeof payload === 'object' ? (payload.cancellationComment || '') : '';
  const displayReason = cancellationReason === 'Other' && cancellationComment ? cancellationComment : (cancellationReason || cancellationComment || 'No reason provided');

  const from = order.orderStatus;
  // Rider(s) offered / verifying a COD order; they are released below.
  const codRiderIds = from === codVerificationService.PENDING_COD_STATUS
    ? [order.codVerification?.currentOfferPartnerId, order.codVerification?.approvedBy].filter(Boolean).map(String)
    : [];
  if (from === codVerificationService.PENDING_COD_STATUS && order.codVerification) {
    order.codVerification.state = "cancelled";
    order.codVerification.cancelledAt = new Date();
    order.codVerification.cancelReason = "Cancelled by customer";
    order.codVerification.offerExpiresAt = null;
    order.dispatch.status = "cancelled";
  }
  order.orderStatus = "cancelled_by_user";
  order.cancellationReason = cancellationReason;
  order.cancellationComment = cancellationComment;
  order.cancelledAt = new Date();
  order.cancelledBy = "USER";
  void releasePenaltiesForCancelledOrder(order._id);

  pushStatusHistory(order, {
    byRole: "USER",
    byId: userId,
    from,
    to: "cancelled_by_user",
    note: displayReason,
  });

  const paymentMethod = String(order.payment?.method || "cash").toLowerCase();
  const paymentStatus = String(order.payment?.status || "cod_pending").toLowerCase();
  const isUnpaidOnlineBeforeCancel =
    paymentMethod === "razorpay" &&
    !["paid", "refunded", "authorized", "captured", "settled"].includes(paymentStatus);
  if (isUnpaidOnlineBeforeCancel) {
    order.payment.status = "failed";
    if (!order.cancellationReason) {
      order.cancellationReason = "Online payment not completed";
    }
  }
  const hasRefundProcessed =
    String(order.payment?.refund?.status || "none").toLowerCase() === "processed";

  // ✅ NEW: Automated Razorpay Refund on User Cancel
  if (
    paymentStatus === "paid" &&
    paymentMethod === "razorpay" &&
    order.payment?.razorpay?.paymentId &&
    !hasRefundProcessed
  ) {
    try {
      const refundResult = await initiateRazorpayRefund(
        order.payment.razorpay.paymentId,
        order.pricing.total
      );

      if (refundResult.success) {
        order.payment.status = "refunded";
        order.payment.refund = {
          status: "processed",
          amount: order.pricing.total,
          refundId: refundResult.refundId,
          processedAt: new Date()
        };
      } else {
        // Log failure but let order cancellation proceed
        order.payment.refund = {
          status: "failed",
          amount: order.pricing.total
        };
      }
    } catch (err) {
      console.error(`Refund processing error for Order ${orderId}:`, err);
      order.payment.refund = { status: "failed", amount: order.pricing.total };
    }
  } else if (
    paymentStatus === "paid" &&
    paymentMethod === "wallet" &&
    !hasRefundProcessed
  ) {
    try {
      await userWalletService.refundWalletBalance(userId, order.pricing.total, `Refund for cancelled order #${order.order_id || order._id}`, { orderId: order._id });
      order.payment.status = "refunded";
      order.payment.refund = {
        status: "processed",
        amount: order.pricing.total,
        processedAt: new Date()
      };
    } catch (err) {
      console.error(`Wallet refund processing error for Order ${orderId}:`, err);
      order.payment.refund = { status: "failed", amount: order.pricing.total };
    }
  }

  await order.save();

  enqueueOrderEvent("order_cancelled_by_user", {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    userId,
    reason: displayReason || cancellationReason || "",
  });

  // Sync transaction status
  try {
    const finalPaymentMethod = String(order.payment?.method || paymentMethod || "cash").toLowerCase();
    const finalPaymentStatus = String(order.payment?.status || paymentStatus || "cod_pending").toLowerCase();
    const isOnlinePaid =
      finalPaymentMethod === "razorpay" &&
      (finalPaymentStatus === "paid" || finalPaymentStatus === "refunded");
    await foodTransactionService.updateTransactionStatus(order._id, 'cancelled_by_user', {
      status: isOnlinePaid ? 'refunded' : 'failed',
      note: `Order cancelled by user: ${displayReason || cancellationReason || "No reason"}`,
      recordedByRole: 'USER',
      recordedById: userId
    });
  } catch (err) {
    logger.warn(`cancelOrder transaction sync failed: ${err?.message || err}`);
  }

  // Notify User, Restaurant, and Delivery Partner about the cancellation
  const finalPaymentMethod = String(order.payment?.method || paymentMethod || "cash").toLowerCase();
  const finalPaymentStatus = String(order.payment?.status || paymentStatus || "cod_pending").toLowerCase();
  const isOnlinePaid =
    finalPaymentMethod === "razorpay" &&
    (finalPaymentStatus === "paid" || finalPaymentStatus === "refunded");
  const refundDetail = isOnlinePaid ? ` Your refund of ₹${order.pricing?.total} is being processed and will be credited to your original payment method within 5-7 working days.` : "";

  const wasExposedToRestaurant = canExposeOrderToRestaurant({ orderStatus: from, payment: order.payment });
  const notificationTargets = [
    { ownerType: "USER", ownerId: userId },
    ...(wasExposedToRestaurant ? [{ ownerType: "RESTAURANT", ownerId: order.restaurantId }] : []),
  ];
  const allRiderIds = new Set(
    [
      order.deliveryPartnerId,
      order.dispatch?.deliveryPartnerId,
      order.codVerification?.currentOfferPartnerId,
      order.codVerification?.approvedBy,
      ...codRiderIds,
    ]
      .filter(Boolean)
      .map(String),
  );
  for (const riderId of allRiderIds) {
    notificationTargets.push({ ownerType: "DELIVERY_PARTNER", ownerId: riderId });
  }
  // COD verification / offered riders: stop the ring immediately.
  for (const riderId of codRiderIds) {
    stopOrderRing("DELIVERY_PARTNER", riderId, String(order._id), { order, body: "Order cancelled by customer" });
  }

  // Stage 1 (restaurant has not accepted): free cancellation with the admin-configured messages.
  let stage1Handled = false;
  if (policy.applies && policy.stage === 1) {
    stage1Handled = await cancellationService
      .recordFreeCancellation(order, userId, { reasonCode: cancellationReason, reasonLabel: displayReason })
      .catch((err) => { logger.warn(`stage-1 cancellation record failed: ${err?.message || err}`); return false; });
  }

  await notifyOwnersSafely(
    stage1Handled ? [] : notificationTargets,
    {
      title: "Order Cancelled ❌",
      body: `Order #${order.order_id || order._id} has been cancelled by customer.${refundDetail}`,
      image: "https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png",
      data: {
        type: "order_cancelled",
        orderId: String(order.order_id || order._id),
        orderMongoId: String(order._id),
      },
    },
  );

  // Real-time: status update via socket
  try {
    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order.order_id || order._id.toString(),
        displayId: order.order_id || order._id.toString(),
        orderStatus: order.orderStatus,
        status: order.orderStatus,
        paymentMethod: finalPaymentMethod,
        paymentStatus: finalPaymentStatus,
        cancelledBy: "user",
        cancellationReason: order.cancellationReason || "",
        message:
          finalPaymentMethod === "razorpay" && finalPaymentStatus === "failed"
            ? `Online payment failed / cancelled for order #${order.order_id || order._id}.`
            : `User cancelled order #${order.order_id || order._id}.${refundDetail}`
      };
      io.to(rooms.user(userId)).emit("order_status_update", payload);
      io.to(rooms.user(userId)).emit("order_cancelled", payload);

      if (finalPaymentMethod === "razorpay" && finalPaymentStatus === "failed") {
        io.to("admin_room").emit("order_payment_failed", payload);
      } else {
        io.to("admin_room").emit("order_cancelled", payload);
      }
      io.to("admin_room").emit("order_status_update", payload);

      if (wasExposedToRestaurant && order.restaurantId) {
        io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", payload);
        io.to(rooms.restaurant(order.restaurantId)).emit("order_cancelled", payload);
      }

      for (const riderId of allRiderIds) {
        io.to(rooms.delivery(riderId)).emit("order_status_update", payload);
        io.to(rooms.delivery(riderId)).emit("order_cancelled", payload);
      }

      // Also broadcast to delivery_partners room if subscribed
      io.to("delivery_partners").emit("order_cancelled", payload);
      io.to("delivery_partners").emit("order_status_update", payload);
    }
  } catch (err) {
    logger.warn(`cancelOrder socket emit failed: ${err?.message || err}`);
  }

  return normalizeOrderForClient(order);
}

export async function submitOrderRatings(orderId, userId, dto) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (String(order.orderStatus) !== "delivered") {
    throw new ValidationError("You can rate only delivered orders");
  }

  const hasDeliveryPartner = !!order.dispatch?.deliveryPartnerId;
  if (hasDeliveryPartner && !dto.deliveryPartnerRating) {
    throw new ValidationError("Delivery partner rating is required");
  }

  const restaurantAlreadyRated = Number.isFinite(
    Number(order?.ratings?.restaurant?.rating),
  );
  const deliveryAlreadyRated = Number.isFinite(
    Number(order?.ratings?.deliveryPartner?.rating),
  );
  if (restaurantAlreadyRated || (hasDeliveryPartner && deliveryAlreadyRated)) {
    throw new ValidationError("Ratings already submitted for this order");
  }

  const now = new Date();
  order.ratings = order.ratings || {};
  order.ratings.restaurant = {
    rating: dto.restaurantRating,
    comment: dto.restaurantComment || "",
    ratedAt: now,
  };

  if (hasDeliveryPartner) {
    order.ratings.deliveryPartner = {
      rating: dto.deliveryPartnerRating,
      comment: dto.deliveryPartnerComment || "",
      ratedAt: now,
    };
  }

  await Promise.all([
    applyAggregateRating(
      FoodRestaurant,
      order.restaurantId,
      dto.restaurantRating,
    ),
    hasDeliveryPartner
      ? applyAggregateRating(
        FoodDeliveryPartner,
        order.dispatch.deliveryPartnerId,
        dto.deliveryPartnerRating,
      )
      : Promise.resolve(),
    FoodReview.create({
      orderId: order._id,
      userId: new mongoose.Types.ObjectId(userId),
      restaurantId: order.restaurantId,
      targetType: 'restaurant',
      rating: dto.restaurantRating,
      comment: dto.restaurantComment || '',
    }),
    hasDeliveryPartner
      ? FoodReview.create({
        orderId: order._id,
        userId: new mongoose.Types.ObjectId(userId),
        deliveryPartnerId: order.dispatch.deliveryPartnerId,
        targetType: 'delivery_partner',
        rating: dto.deliveryPartnerRating,
        comment: dto.deliveryPartnerComment || '',
      })
      : Promise.resolve(),
  ]);

  await order.save();

  try {
    const { invalidateCache } = await import('../../../../middleware/cache.js');
    await invalidateCache('restaurants:*');
    await invalidateCache('restaurant_detail:*');
  } catch (cacheErr) {
    // ignore cache invalidation errors
  }

  enqueueOrderEvent('order_ratings_submitted', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    userId,
    restaurantRating: dto.restaurantRating,
    deliveryPartnerRating: hasDeliveryPartner ? dto.deliveryPartnerRating : null
  });
}

export async function getUnratedOrderUser(userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return { order: null };
  }

  const uid = new mongoose.Types.ObjectId(userId);
  const pending = {
    userId: uid,
    orderStatus: "delivered",
    "ratings.isSkipped": { $ne: true },
    "ratings.restaurant.rating": { $exists: false },
  };

  // Only a freshly delivered order is worth a prompt; older unrated orders must not queue up
  // and show one after another on every refresh.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const order = await FoodOrder.findOne({
    ...pending,
    $or: [
      { "deliveryState.deliveredAt": { $gte: since } },
      { "deliveryState.deliveredAt": null, updatedAt: { $gte: since } },
    ],
  })
    .populate("restaurantId", "restaurantName profileImage")
    .populate("dispatch.deliveryPartnerId", "name profileImage avatar")
    .sort({ createdAt: -1 })
    .lean();

  // The prompt is shown once: mark this order and every older pending one as prompted right here,
  // so a page reload, another device or an older client build can never show it again.
  await FoodOrder.updateMany(pending, { $set: { "ratings.isSkipped": true } });

  if (!order) return { order: null };
  return { order: normalizeOrderForClient(order) };
}

export async function skipOrderRating(orderId, userId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  
  order.ratings = order.ratings || {};
  order.ratings.isSkipped = true;
  await order.save();
  return normalizeOrderForClient(order);
}

export async function updateOrderInstructions(orderId, userId, instructions) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");

  const allowedStatuses = ['created', 'confirmed', 'preparing'];
  if (!allowedStatuses.includes(order.orderStatus)) {
    throw new ValidationError("Instructions can no longer be updated for this order");
  }

  order.note = String(instructions || "").trim();
  await order.save();
  return order;
}

export async function getOrderPublic(shareId) {
  if (!shareId) throw new ValidationError('Share id required');

  const order = await FoodOrder.findOne({
    shareTrackingId: shareId,
  })
    .populate(
      'restaurantId',
      'restaurantName ownerPhone profileImage area city location rating totalRatings primaryContactNumber',
    )
    .populate(
      'dispatch.deliveryPartnerId',
      'name fullName phone phoneNumber rating totalRatings profileImage avatar',
    )
    .populate('userId', 'name fullName')
    .lean();

  if (!order) throw new NotFoundError('Order not found');

  const sanitized = sanitizeOrderForExternal(order);
  const normalized = normalizeOrderForClient(sanitized);

  // This link can be forwarded to anyone: strip payment, payout, commission and the payer's identity.
  for (const k of ['payment', 'transactionId', 'riderBasePay', 'riderSurgePay', 'riderDeliveryFeeShare', 'riderIncentivePay', 'riderTotalPayout', 'userId', 'deliveryOtp', 'statusHistory']) {
    delete normalized[k];
  }
  if (normalized.pricing) {
    normalized.pricing = {
      subtotal: normalized.pricing.subtotal, tax: normalized.pricing.tax, packagingFee: normalized.pricing.packagingFee,
      deliveryFee: normalized.pricing.deliveryFee, platformFee: normalized.pricing.platformFee,
      discount: normalized.pricing.discount, total: normalized.pricing.total, currency: normalized.pricing.currency,
    };
  }
  const maskPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length > 4 ? `${'X'.repeat(d.length - 4)}${d.slice(-4)}` : ''; };
  if (normalized.deliveryAddress) normalized.deliveryAddress = { ...normalized.deliveryAddress, phone: maskPhone(normalized.deliveryAddress.phone) };
  normalized.customerPhone = maskPhone(normalized.customerPhone);
  if (normalized.recipient) normalized.recipient = { isSomeoneElse: Boolean(normalized.recipient.isSomeoneElse), name: normalized.recipient.name || '', phone: maskPhone(normalized.recipient.phone), language: normalized.recipient.language || 'en' };

  return {
    shareTrackingId: order.shareTrackingId,
    order: {
      ...normalized,
      restaurantName:
        order.restaurantId?.restaurantName || order.restaurantName || '',
      customerName:
        order.customerName ||
        order.userId?.name ||
        order.userId?.fullName ||
        '',
      userName:
        order.customerName ||
        order.userId?.name ||
        order.userId?.fullName ||
        '',
      estimatedDeliveryTime: order.estimatedDeliveryTime || '25-30 mins',
      deliveryPartnerId:
        order.dispatch?.deliveryPartnerId || order.deliveryPartnerId || null,
      deliveryPartner: order.dispatch?.deliveryPartnerId
        ? {
          name:
            order.dispatch.deliveryPartnerId.name ||
            order.dispatch.deliveryPartnerId.fullName ||
            'Delivery Partner',
          phone:
            order.dispatch.deliveryPartnerId.phone ||
            order.dispatch.deliveryPartnerId.phoneNumber ||
            '',
          avatar:
            order.dispatch.deliveryPartnerId.avatar ||
            order.dispatch.deliveryPartnerId.profileImage ||
            null,
        }
        : null,
    },
  };
}

// ----- Restaurant -----
export async function listOrdersRestaurant(restaurantId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = {
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
    $and: [
      {
        $or: [
          { "payment.method": { $in: ["cash", "wallet"] } },
          { "payment.status": { $in: ["paid", "authorized", "captured", "settled", "refunded"] } },
        ],
      },
      // Cash orders reach the restaurant only after a delivery partner confirmed them with the customer.
      { orderStatus: { $ne: codVerificationService.PENDING_COD_STATUS } },
      // Hide scheduled orders that are still on hold (released 20 min before scheduledAt)
      {
        $or: [
          { scheduledAt: null },
          { scheduledDispatched: true },
          { scheduledAt: { $lte: new Date(Date.now() + SCHEDULED_DISPATCH_LEAD_MS) } },
        ],
      },
    ],
  };
  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate("userId", "name phone email profileImage")
      .populate("dispatch.deliveryPartnerId", "name fullName phone phoneNumber")
      .select("+returnOtp")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  return buildPaginatedResult({ docs: docs.map(d => normalizeOrderForClient(withReturnOtpForRestaurant(d))), total, page, limit });
}

export async function updateOrderStatusRestaurant(
  orderId,
  restaurantId,
  orderStatus,
  note = "",
  reasonCode = "",
  prepMinutes = undefined,
) {
  const identity = buildOrderIdentityFilter(orderId);
  let order = await FoodOrder.findOne({
    ...identity,
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (!canExposeOrderToRestaurant(order)) {
    throw new ValidationError(
      order.orderStatus === codVerificationService.PENDING_COD_STATUS
        ? "This Cash on Delivery order is still awaiting customer confirmation by the delivery partner."
        : "This order is not available to the restaurant yet.",
    );
  }
  if (isScheduledOrderOnHold(order)) {
    throw new ValidationError(`This is a scheduled order and will be available ${SCHEDULED_DISPATCH_LEAD_MINUTES} minutes before the scheduled time`);
  }
  // Partial fulfilment: the store cannot accept/prepare until the customer has decided and any extra payment is done.
  if (['confirmed', 'preparing'].includes(String(orderStatus))) {
    await partialFulfilmentService.assertStoreCanAccept(order);
  }
  const from = order.orderStatus;
  if (!isStatusAdvance(from, orderStatus)) {
    // Accepting an order that already moved on (stale popup / double tap) is a harmless no-op, not an error.
    const isAcceptRequest = ['confirmed', 'preparing'].includes(String(orderStatus));
    const isCancelledNow = String(from || '').includes('cancel');
    if (isAcceptRequest && !isCancelledNow) {
      return normalizeOrderForClient(order);
    }
    throw new ValidationError(
      `Current order status '${from}' is further ahead than '${orderStatus}'. Order cannot be moved backwards.`
    );
  }

  if (['picked_up', 'reached_drop', 'out_for_delivery'].includes(orderStatus) && !order.dispatch?.deliveryPartnerId) {
    throw new ValidationError('Cannot update status to out for delivery without an assigned delivery partner.');
  }

  // Rejecting (cancelling before acceptance) requires a reason so the performance system can judge it.
  const isPreAcceptRejection = orderStatus === 'cancelled_by_restaurant' && String(from) === 'created' && !order.prep?.acceptedAt;
  if (isPreAcceptRejection && !String(note || '').trim() && !reasonCode) {
    throw new ValidationError('A reason is required to reject an order.');
  }

  // Optional suspension enforcement (admin-controlled, off by default): a suspended restaurant cannot accept new orders.
  if (['confirmed', 'preparing'].includes(orderStatus) && !['confirmed', 'preparing'].includes(String(from))) {
    await performanceService.assertNotSuspended('RESTAURANT', restaurantId);
  }
  const isPostAcceptCancel = orderStatus === 'cancelled_by_restaurant' && !isPreAcceptRejection && Boolean(order.prep?.acceptedAt);

  order.orderStatus = orderStatus;
  if (note && String(note).trim()) {
    order.note = String(note).trim();
  }

  // Real-time preparation timestamp tracking
  order.deliveryState = order.deliveryState || {};
  if (['confirmed', 'preparing'].includes(orderStatus) && !order.deliveryState.foodPrepStartedAt) {
    order.deliveryState.foodPrepStartedAt = new Date();
  } else if (orderStatus === 'ready_for_pickup' || orderStatus === 'ready') {
    order.isFoodReady = true;
    order.deliveryState.isFoodReady = true;
    order.deliveryState.foodReadyAt = new Date();
  }

  pushStatusHistory(order, {
    byRole: "RESTAURANT",
    byId: restaurantId,
    from,
    to: orderStatus,
    note: note || "",
  });
  await order.save();

  // Partial fulfilment: record that the store confirmed the final (customer-modified) order.
  if (['confirmed', 'preparing'].includes(String(orderStatus)) && order.fulfilment?.state === 'resolved') {
    void partialFulfilmentService.onStoreConfirmed(order, restaurantId);
  }

  // Performance system hooks (non-blocking; never alter order flow, refunds or payments).
  if (['confirmed', 'preparing'].includes(orderStatus) && !['confirmed', 'preparing'].includes(String(from))) {
    await performanceService.onRestaurantAccept(order, { prepMinutes }); // swallows its own errors
  } else if (orderStatus === 'ready_for_pickup' || orderStatus === 'ready') {
    void performanceService.onFoodReady(order);
  } else if (isPreAcceptRejection) {
    void performanceService.onRestaurantReject(order, restaurantId, note, reasonCode);
  } else if (isPostAcceptCancel) {
    void performanceService.onRestaurantCancelAfterAccept(order, restaurantId, note, reasonCode);
  }

  // Custom messages / titles for status updates
  let title = `Order ${order._id.toString()} updated`;
  let body = `Status changed to ${String(orderStatus).replace(/_/g, " ")}`;

  if (orderStatus === "confirmed") {
    title = "Order Accepted! 🧑‍🍳";
    body = "The restaurant has accepted your order and is starting to prepare it.";
  } else if (orderStatus === "preparing") {
    title = "Food is being prepared! 🍳";
    body = "Your food is currently being prepared by the restaurant.";
  } else if (orderStatus === "ready_for_pickup") {
    title = "Food is ready! 🛍️";
    body = "Your order is ready and waiting to be picked up.";
  } else if (String(orderStatus).includes("cancel")) {
    const isOnlinePaid = order.payment.method === "razorpay" && (order.payment.status === "paid" || order.payment.status === "refunded");
    const refundDetail = isOnlinePaid ? ` Your refund of ₹${order.pricing.total} is being processed and will be credited to your original payment method within 5-7 working days.` : "";

    title = "Order Cancelled ❌";
    body = (note && String(note).trim()) ? note : `Unfortunately, your order has been cancelled by the restaurant.${refundDetail}`;
  }

  // Real-time: status update to restaurant room.
  try {
    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order._id.toString(),
        orderStatus: order.orderStatus,
        isFoodReady: orderStatus === 'ready_for_pickup' || orderStatus === 'ready' || Boolean(order.deliveryState?.isFoodReady),
        deliveryState: order.deliveryState,
        note: order.note || note || "",
        title,
        message: body,
      };

      const restRoom = rooms.restaurant(restaurantId);
      const userRoom = rooms.user(order.userId);

      io.to(restRoom).emit("order_status_update", payload);
      io.to(userRoom).emit("order_status_update", payload);
      if (order._id) {
        io.to(rooms.tracking(order._id)).emit("order_status_update", payload);
      }
      if (order.order_id) {
        io.to(rooms.tracking(order.order_id)).emit("order_status_update", payload);
      }

      // Notify assigned rider via socket if they exist
      const assignedRiderId = order.dispatch?.deliveryPartnerId;
      if (assignedRiderId) {
        const riderRoom = rooms.delivery(assignedRiderId);
        io.to(riderRoom).emit("order_status_update", payload);
      }
    }

    const isCancelStatus = String(orderStatus).includes("cancel");
    const isFoodReady = String(orderStatus) === "ready_for_pickup" || String(orderStatus) === "ready";

    const notifyList = [
      { ownerType: "USER", ownerId: order.userId },
    ];

    // Restaurant ONLY receives push notification on cancellation (New Order, Reached Pickup & Delivered are handled in their dedicated flows)
    if (isCancelStatus) {
      notifyList.push({ ownerType: "RESTAURANT", ownerId: restaurantId });
    }

    // Delivery partner ONLY receives push notification when food is ready (#2) or order is cancelled
    const assignedRiderId = order.dispatch?.deliveryPartnerId;
    if (assignedRiderId && (isFoodReady || isCancelStatus)) {
      notifyList.push({ ownerType: "DELIVERY_PARTNER", ownerId: assignedRiderId });
    }

    let riderTitle = `Order #${order.order_id || order._id} updated`;
    let riderBody = `The order status is now ${String(orderStatus).replace(/_/g, " ")}.`;

    if (isFoodReady) {
      riderTitle = "Order is Ready for Pickup! 🍳";
      riderBody = `Order #${order.order_id || order._id} is prepared and ready to be picked up at the restaurant.`;
    }

    if (isCancelStatus) {
      riderTitle = "Order Cancelled ❌";
      riderBody = `Order #${order.order_id || order._id} has been cancelled. Please stop your current task.`;

      // Sync transaction status
      try {
        const isOnlinePaid = order.payment.method === "razorpay" && (order.payment.status === "paid" || order.payment.status === "refunded");
        await foodTransactionService.updateTransactionStatus(order._id, 'cancelled_by_restaurant', {
          status: isOnlinePaid ? 'refunded' : 'failed',
          note: `Order cancelled by restaurant/admin`,
          recordedByRole: 'RESTAURANT',
          recordedById: restaurantId
        });
      } catch (err) {
        logger.warn(`updateOrderStatusRestaurant transaction sync failed: ${err?.message || err}`);
      }
    }

    if (notifyList.length > 0) {
      await notifyOwnersSafely(
        notifyList,
        {
          title: isFoodReady ? riderTitle : title,
          body: isFoodReady ? riderBody : body,
          image: "https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png",
          data: {
            type: "order_status_update",
            orderId: order._id.toString(),
            orderMongoId: order._id?.toString?.() || "",
            orderStatus: String(orderStatus || ""),
            link: `/food/user/orders/${order._id?.toString?.() || ""}`,
          },
        },
      );
    }
  } catch (err) {
    logger.warn(`Error emitting status update to restaurant: ${err?.message || err}`);
  }

  // Real-time: delivery request / ready notifications.
  try {
    // When ready for pickup (Mark Ready) -> trigger auto-assign dispatch to closest delivery partner.
    // NOTE: This must run REGARDLESS of socket.io availability — dispatch cannot depend on io.
    if (['ready_for_pickup', 'ready'].includes(String(orderStatus)) && !['ready_for_pickup', 'ready'].includes(String(from))) {
      const io = getIO();
      const assignedId = order.dispatch?.deliveryPartnerId?.toString?.() || order.dispatch?.deliveryPartnerId;
      const isAccepted = order.dispatch?.status === 'accepted';

      if (assignedId && isAccepted) {
        // Partner already accepted — just notify them food is ready
        const restaurant = await FoodRestaurant.findById(order.restaurantId).select('restaurantName location addressLine1 area city state').lean();
        const payload = buildDeliverySocketPayload(order, restaurant);
        logger.info(
          `[DeliveryDispatch] Emitting order_ready to ${rooms.delivery(assignedId)} for order ${order._id.toString()}`,
        );
        if (io) {
          io.to(rooms.delivery(assignedId)).emit('order_ready', payload);
        }
        try {
          await notifyOwnersSafely(
            [{ ownerType: 'DELIVERY_PARTNER', ownerId: assignedId }],
            {
              title: 'Order is Ready for Pickup! 🛍️',
              body: `Order #${order.order_id || order._id} is prepared and ready to be picked up at ${restaurant?.restaurantName || 'the restaurant'}.`,
              data: {
                type: 'order_ready',
                orderId: order._id.toString(),
                orderMongoId: order._id?.toString?.() || '',
              },
            }
          );
        } catch (pErr) {
          logger.warn(`Push notification on order_ready failed: ${pErr.message}`);
        }
      } else {
        // No partner accepted yet — run the exact same flow as the restaurant's "Resend" button
        // (fresh dispatch reset + offer to nearest online partner), so no manual resend is needed.
        try {
          logger.info(`[DeliveryDispatch] Mark Ready triggered — auto-resending delivery request. Order: ${order._id}`);
          // Release any in-flight dispatch lock first, otherwise tryAutoAssign silently skips.
          await FoodOrder.updateOne({ _id: order._id }, { $unset: { 'dispatch.dispatchingAt': 1 } });
          const result = await resendDeliveryNotificationRestaurant(order._id, restaurantId);
          if (!result?.notifiedCount) {
            // Lock was still held by a concurrent run — retry once shortly after it releases.
            setTimeout(() => {
              resendDeliveryNotificationRestaurant(order._id, restaurantId).catch((e) =>
                logger.warn(`Mark Ready delayed resend failed: ${e?.message || e}`),
              );
            }, 3000);
          }
        } catch (err) {
          logger.warn(`Auto-assign on ready_for_pickup failed: ${err?.message || err}`);
        }
      }
    }
  } catch (err) {
    logger.warn(`Error in delivery notification logic: ${err?.message || err}`);
  }

  // Store accepted the order -> automatically offer it to the nearest online delivery partner.
  // Runs regardless of socket.io; the store no longer needs to press "resend" manually.
  try {
    if (['confirmed', 'preparing'].includes(String(orderStatus)) && !['confirmed', 'preparing'].includes(String(from))) {
      const alreadyAccepted = order.dispatch?.status === 'accepted' && order.dispatch?.deliveryPartnerId;
      if (!alreadyAccepted) {
        void tryAutoAssign(order._id, { attempt: 1 }).catch((err) =>
          logger.warn(`Auto-assign on order accept failed: ${err?.message || err}`),
        );
      }
    }
  } catch (err) {
    logger.warn(`Auto-assign trigger on accept failed: ${err?.message || err}`);
  }

  enqueueOrderEvent('restaurant_order_status_updated', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    restaurantId,
    from,
    to: orderStatus
  });

  if (String(orderStatus).includes("cancel")) {
    void releasePenaltiesForCancelledOrder(order._id);
  }

  // ✅ NEW: Automated Razorpay Refund on Restaurant Cancel
  // Triggers if the restaurant sets status to a cancelled state (e.g., cancelled_by_restaurant)
  if (
    String(orderStatus).includes("cancel") &&
    order.payment.status === "paid" &&
    order.payment.method === "razorpay" &&
    order.payment.razorpay?.paymentId &&
    (!order.payment.refund || order.payment.refund.status !== "processed")
  ) {
    try {
      const refundResult = await initiateRazorpayRefund(
        order.payment.razorpay.paymentId,
        order.pricing.total
      );

      if (refundResult.success) {
        order.payment.status = "refunded";
        order.payment.refund = {
          status: "processed",
          amount: order.pricing.total,
          refundId: refundResult.refundId,
          processedAt: new Date()
        };
      } else {
        // Record failure so admin knows a manual refund might be needed
        order.payment.refund = {
          status: "failed",
          amount: order.pricing.total
        };
      }
    } catch (err) {
      console.error(`Automated refund failed for Order ${order._id.toString()} (Restaurant Cancel):`, err);
      order.payment.refund = { status: "failed", amount: order.pricing.total };
    }
    // Re-save order with updated payment status
    await order.save();
  } else if (
    String(orderStatus).includes("cancel") &&
    order.payment.status === "paid" &&
    order.payment.method === "wallet" &&
    (!order.payment.refund || order.payment.refund.status !== "processed")
  ) {
    try {
      await userWalletService.refundWalletBalance(order.userId, order.pricing.total, `Refund for order #${order.order_id || order._id} cancelled by restaurant`, { orderId: order._id });
      order.payment.status = "refunded";
      order.payment.refund = {
        status: "processed",
        amount: order.pricing.total,
        processedAt: new Date()
      };
    } catch (err) {
      console.error(`Wallet refund processing error for Order ${order._id.toString()}:`, err);
      order.payment.refund = { status: "failed", amount: order.pricing.total };
    }
    // Re-save order with updated payment status
    await order.save();
  }

  return normalizeOrderForClient(order);
}

/**
 * Manually re-trigger delivery partner search for a restaurant order.
 * Only allowed if status is preparing/ready and no partner has accepted yet.
 */
export async function resendDeliveryNotificationRestaurant(orderId, restaurantId) {
  return dispatchService.resendDeliveryNotificationRestaurant(orderId, restaurantId);
}

export async function getCurrentTripDelivery(deliveryPartnerId) {
  return deliveryService.getCurrentTripDelivery(deliveryPartnerId);
}

// ----- Delivery: available, accept, reject, status -----
export async function listOrdersAvailableDelivery(deliveryPartnerId, query) {
  return deliveryService.listOrdersAvailableDelivery(deliveryPartnerId, query);
}

export async function acceptOrderDelivery(orderId, deliveryPartnerId) {
  return deliveryService.acceptOrderDelivery(orderId, deliveryPartnerId);
}

export async function rejectOrderDelivery(orderId, deliveryPartnerId, details = {}) {
  return deliveryService.rejectOrderDelivery(orderId, deliveryPartnerId, details);
}

export async function confirmReachedPickupDelivery(orderId, deliveryPartnerId) {
  return deliveryService.confirmReachedPickupDelivery(orderId, deliveryPartnerId);
}

/**
 * Slide to confirm pickup (Bill uploaded)
 */
export async function confirmPickupDelivery(
  orderId,
  deliveryPartnerId,
  billImageUrl,
) {
  return deliveryService.confirmPickupDelivery(
    orderId,
    deliveryPartnerId,
    billImageUrl,
  );
}

export async function confirmReachedDropDelivery(orderId, deliveryPartnerId) {
  return deliveryService.confirmReachedDropDelivery(orderId, deliveryPartnerId);
}

export async function resendDropOtpDelivery(orderId, deliveryPartnerId) {
  return deliveryService.resendDropOtpDelivery(orderId, deliveryPartnerId);
}

export async function verifyDropOtpDelivery(orderId, deliveryPartnerId, otp) {
  return deliveryService.verifyDropOtpDelivery(orderId, deliveryPartnerId, otp);
}

export async function completeDelivery(orderId, deliveryPartnerId, body = {}) {
  return deliveryService.completeDelivery(orderId, deliveryPartnerId, body);
}



export async function updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus) {
  return deliveryService.updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus);
}

// ----- COD QR collection -----
export async function createCollectQr(
  orderId,
  deliveryPartnerId,
  customerInfo = {},
) {
  return paymentService.createCollectQr(orderId, deliveryPartnerId, customerInfo);
}


export async function getPaymentStatus(orderId, deliveryPartnerId) {
  return paymentService.getPaymentStatus(orderId, deliveryPartnerId);
}

export async function switchToCash(orderId, deliveryPartnerId) {
  return paymentService.switchToCash(orderId, deliveryPartnerId);
}

// ----- Admin -----
export async function listOrdersAdmin(query = {}, adminContext = null) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = {};

  if (adminContext && !isSuperAdminLike(adminContext)) {
    const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
    const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
    if (zoneObjectIds.length === 0) {
      const emptyPaginated = buildPaginatedResult({ docs: [], total: 0, page, limit });
      return { ...emptyPaginated, orders: [] };
    }

    const zoneRestaurants = await FoodRestaurant.find({ zoneId: { $in: zoneObjectIds } }).select('_id').lean();
    const zoneRestaurantIds = zoneRestaurants.map(r => r._id);

    filter.$and = filter.$and || [];
    filter.$and.push({
      $or: [
        { zoneId: { $in: zoneObjectIds } },
        { restaurantId: { $in: zoneRestaurantIds } }
      ]
    });
  }

  // Zone filter (accepts zone ID or zone name string)
  const zoneRaw = typeof (query.zone || query.zoneId) === 'string' ? String(query.zone || query.zoneId).trim() : '';
  if (zoneRaw && zoneRaw !== 'All Zones') {
    let resolvedZoneId = null;
    if (mongoose.Types.ObjectId.isValid(zoneRaw)) {
      resolvedZoneId = new mongoose.Types.ObjectId(zoneRaw);
    } else {
      const matchedZone = await FoodZone.findOne({
        $or: [{ name: zoneRaw }, { zoneName: zoneRaw }]
      }).select('_id').lean();
      if (matchedZone?._id) {
        resolvedZoneId = matchedZone._id;
      }
    }

    if (resolvedZoneId) {
      if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIdsStr = normalizeObjectIdList(rawZoneIds).map(String);
        if (!zoneObjectIdsStr.includes(resolvedZoneId.toString())) {
          const emptyPaginated = buildPaginatedResult({ docs: [], total: 0, page, limit });
          return { ...emptyPaginated, orders: [] };
        }
      }
      const zoneRestaurants = await FoodRestaurant.find({ zoneId: resolvedZoneId }).select('_id').lean();
      const zoneRestaurantIds = zoneRestaurants.map(r => r._id);

      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { zoneId: resolvedZoneId },
          { restaurantId: { $in: zoneRestaurantIds } }
        ]
      });
    } else {
      const emptyPaginated = buildPaginatedResult({ docs: [], total: 0, page, limit });
      return { ...emptyPaginated, orders: [] };
    }
  }

  // Restaurant filter (accepts restaurant ID or restaurant name string)
  const restaurantRaw = typeof (query.restaurant || query.restaurantId) === 'string' ? String(query.restaurant || query.restaurantId).trim() : '';
  if (restaurantRaw && restaurantRaw !== 'All restaurants') {
    let resolvedRestId = null;
    if (mongoose.Types.ObjectId.isValid(restaurantRaw)) {
      resolvedRestId = new mongoose.Types.ObjectId(restaurantRaw);
    } else {
      const matchedRest = await FoodRestaurant.findOne({
        $or: [{ restaurantName: restaurantRaw }, { name: restaurantRaw }]
      }).select('_id').lean();
      if (matchedRest?._id) {
        resolvedRestId = matchedRest._id;
      }
    }

    if (resolvedRestId) {
      filter.restaurantId = resolvedRestId;
    } else {
      const emptyPaginated = buildPaginatedResult({ docs: [], total: 0, page, limit });
      return { ...emptyPaginated, orders: [] };
    }
  }

  // Customer filter (accepts user ID or customer name string)
  const customerRaw = typeof (query.customer || query.customerId || query.userId) === 'string' ? String(query.customer || query.customerId || query.userId).trim() : '';
  if (customerRaw && customerRaw !== 'All customers') {
    let resolvedUserId = null;
    if (mongoose.Types.ObjectId.isValid(customerRaw)) {
      resolvedUserId = new mongoose.Types.ObjectId(customerRaw);
    } else {
      const rx = new RegExp(`^${customerRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
      const matchedUser = await FoodUser.findOne({
        $or: [{ name: rx }, { fullName: rx }]
      }).select('_id').lean();
      if (matchedUser?._id) {
        resolvedUserId = matchedUser._id;
      }
    }

    if (resolvedUserId) {
      filter.userId = resolvedUserId;
    } else {
      const customerRx = new RegExp(customerRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { customerName: customerRx },
          { "deliveryAddress.contactName": customerRx }
        ]
      });
    }
  }

  const rawStatus =
    typeof query.status === "string" ? query.status.trim().toLowerCase() : "";
  const cancelledBy =
    typeof query.cancelledBy === "string"
      ? query.cancelledBy.trim().toLowerCase()
      : "";
  const startDateRaw =
    typeof (query.startDate || query.fromDate) === "string" ? String(query.startDate || query.fromDate).trim() : "";
  const endDateRaw =
    typeof (query.endDate || query.toDate) === "string" ? String(query.endDate || query.toDate).trim() : "";
  const searchTerm =
    typeof (query.search || query.q || query.orderId || query.order_id) === "string"
      ? String(query.search || query.q || query.orderId || query.order_id).trim()
      : "";

  if (searchTerm) {
    const rx = new RegExp(searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const searchConditions = [
      { order_id: rx },
      { orderId: rx },
      { customerName: rx },
      { customerPhone: rx }
    ];
    if (mongoose.isValidObjectId(searchTerm)) {
      searchConditions.push({ _id: new mongoose.Types.ObjectId(searchTerm) });
    }
    filter.$and = filter.$and || [];
    filter.$and.push({ $or: searchConditions });
  }

  if (rawStatus && rawStatus !== "all") {
    switch (rawStatus) {
      case "pending":
        filter.orderStatus = { $in: ["pending_payment", "pending_cod_verification", "created", "confirmed", "pending"] };
        break;
      case "pending_cod_verification":
        filter.orderStatus = "pending_cod_verification";
        break;
      case "pending_payment":
        filter.orderStatus = "pending_payment";
        break;
      case "accepted":
        filter.orderStatus = "confirmed";
        break;
      case "processing":
        filter.orderStatus = { $in: ["preparing", "ready_for_pickup"] };
        break;
      case "food-on-the-way":
        filter.orderStatus = { $in: ["picked_up", "en_route_to_delivery", "at_drop"] };
        break;
      case "delivered":
        filter.orderStatus = "delivered";
        break;
      case "canceled":
      case "cancelled":
        filter.orderStatus = {
          $in: [
            "cancelled_by_user",
            "cancelled_by_restaurant",
            "cancelled_by_admin",
          ],
        };
        break;
      case "restaurant-cancelled":
        filter.orderStatus = "cancelled_by_restaurant";
        break;
      case "payment-failed":
        filter.$and = filter.$and || [];
        filter.$and.push({ $or: [{ "payment.status": "failed" }, { orderStatus: "pending_payment" }] });
        break;
      case "refunded":
        filter["payment.status"] = "refunded";
        break;
      case "offline-payments":
        filter["payment.method"] = "cash";
        filter.orderStatus = {
          $in: ["created", "confirmed", "preparing", "ready_for_pickup", "ready", "reached_pickup", "picked_up", "reached_drop", "delivered"],
        };
        break;
      case "scheduled":
        filter.scheduledAt = { $ne: null };
        break;
      default:
        break;
    }
  }

  if (cancelledBy) {
    if (cancelledBy === "restaurant") {
      filter.orderStatus = "cancelled_by_restaurant";
    } else if (cancelledBy === "user" || cancelledBy === "customer") {
      filter.orderStatus = "cancelled_by_user";
    }
  }

  if (startDateRaw || endDateRaw) {
    const createdAt = {};
    if (startDateRaw) {
      const start = new Date(startDateRaw);
      if (!Number.isNaN(start.getTime())) {
        if (startDateRaw.length <= 10) start.setHours(0, 0, 0, 0);
        createdAt.$gte = start;
      }
    }
    if (endDateRaw) {
      const end = new Date(endDateRaw);
      if (!Number.isNaN(end.getTime())) {
        if (endDateRaw.length <= 10) end.setHours(23, 59, 59, 999);
        createdAt.$lte = end;
      }
    }
    if (Object.keys(createdAt).length > 0) {
      filter.createdAt = createdAt;
    }
  }

  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .select("+deliveryOtp")
      .populate("userId", "name phone email")
      .populate("restaurantId", "restaurantName area city ownerPhone zoneId")
      .populate("dispatch.deliveryPartnerId", "name phone")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  const paginated = buildPaginatedResult({ docs: docs.map(d => normalizeOrderForClient(d)), total, page, limit });
  return { ...paginated, orders: paginated.data };
}

async function assertSubadminOrderZoneAccess(order, adminContext) {
  if (!adminContext || isSuperAdminLike(adminContext)) return;
  const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
  const allowedZoneIdsStr = normalizeObjectIdList(rawZoneIds).map(String);
  if (allowedZoneIdsStr.length === 0) {
    throw new ForbiddenError("You do not have permission to perform this action in this zone");
  }

  let orderZoneIdStr = order.zoneId ? String(order.zoneId) : null;
  if (!orderZoneIdStr && order.restaurantId) {
    const restaurantIdVal = typeof order.restaurantId === 'object' ? order.restaurantId._id : order.restaurantId;
    if (restaurantIdVal) {
      const restaurant = await FoodRestaurant.findById(restaurantIdVal).select('zoneId').lean();
      if (restaurant?.zoneId) {
        orderZoneIdStr = String(restaurant.zoneId);
      }
    }
  }

  if (orderZoneIdStr && !allowedZoneIdsStr.includes(orderZoneIdStr)) {
    throw new ForbiddenError("You do not have permission to perform this action in this zone");
  }
}

export async function assignDeliveryPartnerAdmin(
  orderId,
  deliveryPartnerId,
  adminId,
  adminContext = null,
) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");
  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  const partner = await FoodDeliveryPartner.findById(deliveryPartnerId)
    .select("status name phone")
    .lean();
  if (!partner || partner.status !== "approved")
    throw new ValidationError("Delivery partner not available");

  order.dispatch.status = 'assigned';
  order.dispatch.deliveryPartnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
  order.dispatch.assignedAt = new Date();
  order.markModified('dispatch');
  pushStatusHistory(order, { byRole: 'ADMIN', byId: adminId, from: order.dispatch?.status, to: 'assigned', note: `Assigned manually by Admin to ${partner.name || 'partner'}` });
  await order.save();

  // Explicit update to guarantee MongoDB persistence for nested dispatch fields
  await FoodOrder.updateOne(
    { _id: order._id },
    {
      $set: {
        'dispatch.status': 'assigned',
        'dispatch.deliveryPartnerId': new mongoose.Types.ObjectId(deliveryPartnerId),
        'dispatch.assignedAt': new Date(),
      }
    }
  );

  // Socket & Push notifications to driver, restaurant, user
  try {
    const io = getIO();
    if (io) {
      const fullOrderDoc = await FoodOrder.findById(order._id)
        .populate("restaurantId", "name phone location logo address zoneId")
        .populate("userId", "name phone profileImage")
        .lean();

      const sanitizedPayload = sanitizeOrderForExternal(fullOrderDoc || order);
      const deliveryRoom = rooms.delivery(deliveryPartnerId);

      const { buildCashWarningForOffer } = await import('../../delivery/services/deliveryCashLimit.service.js');
      Object.assign(sanitizedPayload, await buildCashWarningForOffer(deliveryPartnerId, fullOrderDoc || order));
      io.to(deliveryRoom).emit("new_order", sanitizedPayload);
      io.to(deliveryRoom).emit("new_order_available", sanitizedPayload);
      io.to(deliveryRoom).emit("order_assigned", sanitizedPayload);
      io.to(deliveryRoom).emit("play_notification_sound", sanitizedPayload);
      io.to(rooms.user(order.userId)).emit("order_status_update", sanitizedPayload);
      io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", withoutCustomerPhone(sanitizedPayload));
    }

    await notifyOwnersSafely([{ ownerType: "DELIVERY_PARTNER", ownerId: deliveryPartnerId }], {
      title: "New Order Assigned! 📦",
      body: `You have been assigned order #${order.order_id || order._id} by Admin. Click to accept trip!`,
      data: {
        type: "new_order",
        orderId: String(order._id),
        orderMongoId: order._id.toString(),
      }
    });
  } catch (err) {
    logger.warn(`Admin assignment socket/notification error: ${err.message}`);
  }

  enqueueOrderEvent('delivery_partner_assigned', {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    deliveryPartnerId,
    adminId
  });
  return normalizeOrderForClient(order);
}

export async function listAvailableDeliveryPartnersForOrder(orderId, options = {}, adminContext = null) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).populate("restaurantId", "zoneId location").lean();
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  // Same zone rule as auto-dispatch: restaurant's Food zone, rider belongs to it if profile zone matches
  // OR their last GPS fix is inside the zone polygon. (Profile zoneId alone is unreliable - it can point to a
  // Taxi zone, which made online riders vanish from the reassign list.)
  const activeZones = await FoodZone.find({ isActive: true }).select("_id coordinates").lean();
  const restaurantZoneId = dispatchService.resolveRestaurantZoneId(order.restaurantId, activeZones);
  const resolvedZoneId =
    restaurantZoneId ||
    (order.zoneId && activeZones.some((z) => String(z._id) === String(order.zoneId)) ? String(order.zoneId) : null);

  const filter = { status: "approved" };

  if (options.onlineOnly !== false) {
    filter.availabilityStatus = "online";
  }

  let partners = await FoodDeliveryPartner.find(filter)
    .select("name phone vehicleType vehicleNumber availabilityStatus rating totalRatings zoneId profilePhoto lastLat lastLng")
    .sort({ availabilityStatus: -1, createdAt: -1 })
    .lean();

  if (resolvedZoneId) {
    partners = partners.filter((p) => dispatchService.isPartnerInZoneStrict(p, resolvedZoneId, activeZones));
  }

  const partnerIds = partners.map(p => p._id);
  const activeCounts = await FoodOrder.aggregate([
    {
      $match: {
        "dispatch.deliveryPartnerId": { $in: partnerIds },
        orderStatus: { $in: ["confirmed", "preparing", "ready_for_pickup", "picked_up", "reached_drop"] }
      }
    },
    {
      $group: {
        _id: "$dispatch.deliveryPartnerId",
        count: { $sum: 1 }
      }
    }
  ]);

  const countMap = {};
  for (const item of activeCounts) {
    countMap[item._id.toString()] = item.count;
  }

  return partners.map(p => ({
    _id: p._id.toString(),
    name: p.name || "Delivery Partner",
    phone: p.phone || "",
    vehicleType: p.vehicleType || "Bike",
    vehicleNumber: p.vehicleNumber || "N/A",
    availabilityStatus: p.availabilityStatus || "offline",
    isOnline: p.availabilityStatus === "online",
    rating: p.rating || 0,
    totalRatings: p.totalRatings || 0,
    activeOrdersCount: countMap[p._id.toString()] || 0,
    profilePhoto: p.profilePhoto || null,
    zoneId: p.zoneId ? String(p.zoneId) : null,
  }));
}

export async function handoverDeliveryOrder(orderId, partnerId, payload = {}) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const pIdStr = partnerId?.toString?.() || String(partnerId);
  const pIdObj = mongoose.Types.ObjectId.isValid(pIdStr) ? new mongoose.Types.ObjectId(pIdStr) : pIdStr;

  const order = await FoodOrder.findOne({
    ...identity,
    $or: [
      { "dispatch.deliveryPartnerId": pIdStr },
      { "dispatch.deliveryPartnerId": pIdObj },
      { "deliveryPartnerId": pIdStr },
      { "deliveryPartnerId": pIdObj }
    ]
  });

  if (!order) throw new NotFoundError("Order not found or not assigned to you");

  const emergencyReason = payload.emergencyReason || payload.reason || "Emergency situation";
  const note = payload.note || "";
  const displayNote = `Emergency Handover requested by driver: ${emergencyReason}${note ? ` (${note})` : ""}`;

  const fromStatus = order.orderStatus;
  const fromDispatchStatus = order.dispatch?.status;

  // Turn delivery partner OFFLINE immediately so they don't receive any more orders
  try {
    const partner = await FoodDeliveryPartner.findById(partnerId);
    if (partner) {
      partner.availabilityStatus = 'offline';
      partner.emergencyOfflineApproved = true;
      if (!partner.emergencyOfflineRequest) partner.emergencyOfflineRequest = {};
      partner.emergencyOfflineRequest = {
        status: 'pending',
        reason: emergencyReason,
        requestedAt: new Date()
      };
      await partner.save();
    }
  } catch (err) {
    logger.warn(`Failed to set partner ${partnerId} offline on handover request: ${err.message}`);
  }

  // Create pending handover request on order
  if (!order.dispatch) order.dispatch = {};
  order.dispatch.status = 'handover_requested';
  order.orderStatus = 'handover_requested';
  order.dispatch.handoverRequest = {
    status: 'pending',
    requestedBy: new mongoose.Types.ObjectId(pIdStr),
    reason: emergencyReason,
    note: note || '',
    previousOrderStatus: fromStatus !== 'handover_requested' ? fromStatus : 'ready_for_pickup',
    requestedAt: new Date()
  };

  pushStatusHistory(order, {
    byRole: "DELIVERY_PARTNER",
    byId: partnerId,
    from: fromDispatchStatus || fromStatus,
    to: "handover_requested",
    note: displayNote
  });

  order.markModified('dispatch');
  await order.save();

  // Socket & Push notification to Admin, Restaurant, and User
  try {
    const partnerDoc = partnerId ? await FoodDeliveryPartner.findById(partnerId).select('name fullName phone vehicleType vehicleNumber').lean() : null;
    const restDoc = order?.restaurantId ? await FoodRestaurant.findById(order.restaurantId).select('restaurantName name zoneId location area city').populate('zoneId', 'name').lean() : null;
    const userDoc = order?.userId ? await FoodUser.findById(order.userId).select('name fullName phone').lean() : null;

    const partnerName = partnerDoc?.name || partnerDoc?.fullName || "Delivery Partner";
    const partnerPhone = partnerDoc?.phone || "";
    const partnerVehicle = [partnerDoc?.vehicleType, partnerDoc?.vehicleNumber].filter(Boolean).join(" - ") || "";

    const restaurantName = restDoc?.restaurantName || restDoc?.name || "Restaurant";
    const zoneName = restDoc?.zoneId?.name || restDoc?.area || restDoc?.city || "Zone";

    const customerName = userDoc?.name || userDoc?.fullName || "Customer";
    const customerPhone = userDoc?.phone || order.deliveryAddress?.contactPhone || "";
    const customerAddress = order.deliveryAddress?.formattedAddress || [order.deliveryAddress?.addressLine1, order.deliveryAddress?.city].filter(Boolean).join(", ") || "";

    const io = getIO();
    if (io) {
      const adminPayload = {
        orderMongoId: order._id.toString(),
        orderId: order.order_id || order._id.toString(),
        requestedByPartnerId: partnerId.toString(),
        reason: emergencyReason,
        note,
        partnerName,
        partnerPhone,
        partnerVehicle,
        restaurantName,
        zoneName,
        customerName,
        customerPhone,
        customerAddress,
        message: `Driver ${partnerName}${partnerPhone ? ` (${partnerPhone})` : ""} requested handover for Order #${order.order_id || order._id}. Reason: ${emergencyReason}.`
      };
      io.to('admin_room').emit("admin_handover_request", adminPayload);
      io.to('admin_room').emit("admin_notification", adminPayload);
      io.to(rooms.delivery(partnerId)).emit("order_handover_requested", adminPayload);

      const restaurantPayload = {
        orderMongoId: order._id.toString(),
        orderId: order.order_id || order._id.toString(),
        orderStatus: 'handover_requested',
        dispatchStatus: 'handover_requested',
        deliveryPartnerId: null,
        deliveryPartner: null,
        message: `Driver requested emergency handover. Finding new partner...`
      };
      io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", restaurantPayload);
      io.to(rooms.user(order.userId)).emit("order_status_update", restaurantPayload);
    }

    await notifyAdminsSafely({
      title: '🚨 Emergency Handover Request!',
      body: `Order #${order.order_id || order._id} handover requested. Driver set Offline. Admin approval required.`,
      data: {
        type: 'handover_request',
        orderId: order._id.toString(),
        orderMongoId: order._id.toString()
      }
    });
  } catch (err) {
    logger.warn(`Handover request notification error: ${err.message}`);
  }

  return {
    success: true,
    pendingApproval: true,
    message: "Handover request submitted to Admin for approval. Your status has been set offline.",
    order: normalizeOrderForClient(order)
  };
}

export async function approveOrderHandoverAdmin(orderId, adminId, adminContext = null) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  const partnerId = order.dispatch?.handoverRequest?.requestedBy || order.dispatch?.deliveryPartnerId;
  if (!partnerId) throw new ValidationError("No delivery partner associated with this handover request");

  const fromStatus = order.orderStatus;
  const fromDispatchStatus = order.dispatch?.status;
  const emergencyReason = order.dispatch?.handoverRequest?.reason || "Emergency Handover Approved";

  // Ensure driver is OFFLINE
  try {
    const partner = await FoodDeliveryPartner.findById(partnerId);
    if (partner) {
      partner.availabilityStatus = 'offline';
      partner.emergencyOfflineApproved = true;
      if (partner.emergencyOfflineRequest) {
        partner.emergencyOfflineRequest.status = 'approved';
        partner.emergencyOfflineRequest.approvedAt = new Date();
        partner.emergencyOfflineRequest.approvedBy = adminId;
      }
      await partner.save();
    }
  } catch (err) {
    logger.warn(`Failed to update partner offline status on admin handover approve: ${err.message}`);
  }

  // Unassign partner and reset dispatch lock
  order.dispatch.status = "unassigned";
  order.dispatch.deliveryPartnerId = null;
  order.dispatch.dispatchingAt = null;
  if (!order.dispatch.handoverRequest) order.dispatch.handoverRequest = {};
  order.dispatch.handoverRequest.status = 'approved';
  order.dispatch.handoverRequest.approvedAt = new Date();
  order.dispatch.handoverRequest.approvedBy = adminId;

  // Record handover in offeredTo to prevent re-assigning this order back to the same partner,
  // and clear previous 'offered' entries for other partners so they become eligible for handover re-dispatch
  if (!Array.isArray(order.dispatch.offeredTo)) {
    order.dispatch.offeredTo = [];
  }
  const existingOffer = order.dispatch.offeredTo.find(
    (item) => String(item.partnerId) === String(partnerId)
  );
  if (existingOffer) {
    existingOffer.action = 'handover';
    existingOffer.at = new Date();
  } else {
    order.dispatch.offeredTo.push({
      partnerId: new mongoose.Types.ObjectId(partnerId),
      at: new Date(),
      action: 'handover',
    });
  }

  // Keep ONLY handover and rejected entries in offeredTo so all other online drivers are eligible for re-dispatch
  order.dispatch.offeredTo = order.dispatch.offeredTo.filter(
    (item) => item.action === 'handover' || item.action === 'rejected'
  );

  // Reset orderStatus to a dispatchable status so tryAutoAssign will assign/offer to other drivers
  const previousStatus = order.dispatch?.handoverRequest?.previousOrderStatus || 'ready_for_pickup';
  const DISPATCHABLE = ['confirmed', 'preparing', 'ready_for_pickup', 'ready'];
  if (DISPATCHABLE.includes(previousStatus)) {
    order.orderStatus = previousStatus;
  } else {
    order.orderStatus = "ready_for_pickup";
  }

  pushStatusHistory(order, {
    byRole: "ADMIN",
    byId: adminId,
    from: fromDispatchStatus || fromStatus,
    to: "unassigned",
    note: `Handover approved by Admin. Reason: ${emergencyReason}`
  });

  order.markModified('dispatch');
  await order.save();

  // Socket & Push notifications
  try {
    const io = getIO();
    if (io) {
      const socketPayload = {
        orderMongoId: order._id.toString(),
        orderId: order.order_id || order._id.toString(),
        orderStatus: order.orderStatus,
        dispatchStatus: 'unassigned',
        deliveryPartnerId: null,
        deliveryPartner: null,
        message: `Handover approved by Admin. Order released for re-dispatch.`
      };
      io.to(rooms.delivery(partnerId)).emit("order_handover_approved", socketPayload);
      io.to(rooms.user(order.userId)).emit("order_status_update", socketPayload);
      io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", socketPayload);
      io.to("admin").emit("admin_notification", socketPayload);
    }

    await notifyOwnersSafely(
      [{ ownerType: 'DELIVERY_PARTNER', ownerId: partnerId }],
      {
        title: 'Handover Approved ✓',
        body: `Your handover request for Order #${order.order_id || order._id} was approved by Admin. Your status is set to Offline.`,
        data: {
          type: 'handover_approved',
          orderId: order._id.toString(),
          orderMongoId: order._id.toString()
        }
      }
    );
  } catch (err) {
    logger.warn(`Handover approval notification error: ${err.message}`);
  }

  // Instantly re-trigger auto-assign search for other drivers in the zone!
  try {
    void dispatchService.tryAutoAssign(order._id, { forceRebroadcast: true });
  } catch (err) {
    logger.error(`Failed to restart auto-assign after handover approval for order ${order._id}: ${err.message}`);
  }

  return normalizeOrderForClient(order);
}

export async function rejectOrderHandoverAdmin(orderId, adminId, reason = '', adminContext = null) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  const partnerId = order.dispatch?.handoverRequest?.requestedBy || order.dispatch?.deliveryPartnerId;
  if (!partnerId) throw new ValidationError("No delivery partner associated with this handover request");

  if (!order.dispatch) order.dispatch = {};
  if (!order.dispatch.handoverRequest) order.dispatch.handoverRequest = {};
  
  order.dispatch.handoverRequest.status = 'rejected';
  order.dispatch.handoverRequest.rejectionReason = reason || 'Rejected by Admin';
  order.dispatch.handoverRequest.rejectedAt = new Date();
  order.dispatch.handoverRequest.rejectedBy = adminId;

  // Revert orderStatus & dispatch.status back to active delivery state
  const previousStatus = order.dispatch?.handoverRequest?.previousOrderStatus || 'picked_up';
  order.dispatch.status = 'assigned';
  order.orderStatus = (previousStatus && previousStatus !== 'handover_requested') ? previousStatus : 'picked_up';

  pushStatusHistory(order, {
    byRole: "ADMIN",
    byId: adminId,
    from: 'handover_requested',
    to: order.dispatch?.status,
    note: `Handover request rejected by Admin: ${reason || 'Rejected'}`
  });

  order.markModified('dispatch');
  await order.save();

  try {
    const io = getIO();
    if (io) {
      const socketPayload = {
        orderMongoId: order._id.toString(),
        orderId: order.order_id || order._id.toString(),
        message: `Handover request rejected by Admin: ${reason || 'Please continue trip'}`
      };
      io.to(rooms.delivery(partnerId)).emit("order_handover_rejected", socketPayload);
      io.to("admin").emit("admin_notification", socketPayload);
    }

    await notifyOwnersSafely(
      [{ ownerType: 'DELIVERY_PARTNER', ownerId: partnerId }],
      {
        title: 'Handover Request Rejected ❌',
        body: `Your handover request for Order #${order.order_id || order._id} was rejected by Admin. Please complete your trip.`,
        data: {
          type: 'handover_rejected',
          orderId: order._id.toString(),
          orderMongoId: order._id.toString()
        }
      }
    );
  } catch (err) {
    logger.warn(`Handover rejection notification error: ${err.message}`);
  }

  return normalizeOrderForClient(order);
}

export async function listPendingHandoverRequestsAdmin(adminContext = null) {
  const filter = {
    'dispatch.handoverRequest.status': 'pending',
    'dispatch.status': { $ne: 'unassigned' }
  };

  if (adminContext && !isSuperAdminLike(adminContext)) {
    const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
    const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
    if (zoneObjectIds.length === 0) {
      return [];
    }

    const zoneRestaurants = await FoodRestaurant.find({ zoneId: { $in: zoneObjectIds } }).select('_id').lean();
    const zoneRestaurantIds = zoneRestaurants.map(r => r._id);

    filter.$or = [
      { zoneId: { $in: zoneObjectIds } },
      { restaurantId: { $in: zoneRestaurantIds } }
    ];
  }

  const orders = await FoodOrder.find(filter)
    .populate({
      path: 'restaurantId',
      select: 'restaurantName name phone location area city zoneId',
      populate: { path: 'zoneId', select: 'name' }
    })
    .populate('userId', 'name fullName phone')
    .populate('dispatch.handoverRequest.requestedBy', 'name fullName phone vehicleType vehicleNumber availabilityStatus')
    .sort({ 'dispatch.handoverRequest.requestedAt': -1 })
    .lean();

  return orders.map(o => normalizeOrderForClient(o));
}

export async function deleteOrderAdmin(orderId, adminId, adminContext = null) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).lean();
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  // Keep support tickets but detach deleted order reference.
  await Promise.all([
    FoodSupportTicket.updateMany(
      { orderId: order._id },
      { $set: { orderId: null } },
    ),
    FoodTransaction.deleteOne({
      $or: [{ orderId: order._id }, { orderReadableId: String(order._id.toString()) }],
    }),
    FoodOrder.deleteOne({ _id: order._id }),
  ]);

  // Remove realtime tracking node if present.
  try {
    const db = getFirebaseDB();
    if (db && order?.orderId) {
      await db.ref(`active_orders/${order._id.toString()}`).remove();
    }
  } catch (err) {
    logger.warn(`Delete order firebase cleanup failed: ${err?.message || err}`);
  }

  // Notify connected apps so stale UI entries can disappear without refresh.
  try {
    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: String(order._id),
        orderId: String(order._id.toString() || ""),
        deletedBy: "ADMIN",
        adminId: adminId ? String(adminId) : null,
      };

      if (order.userId) io.to(rooms.user(order.userId)).emit("order_deleted", payload);
      if (order.restaurantId) io.to(rooms.restaurant(order.restaurantId)).emit("order_deleted", payload);
      if (order.dispatch?.deliveryPartnerId) {
        io.to(rooms.delivery(order.dispatch.deliveryPartnerId)).emit("order_deleted", payload);
      }
    }
  } catch (err) {
    logger.warn(`Delete order socket emit failed: ${err?.message || err}`);
  }

  enqueueOrderEvent("order_deleted_by_admin", {
    orderMongoId: String(order._id),
    orderId: String(order._id.toString() || ""),
    adminId: adminId ? String(adminId) : null,
  });

  return {
    deleted: true,
    orderId: String(order._id.toString() || ""),
    orderMongoId: String(order._id),
  };
}



// ----- Admin: force cancel + refund -----

/**
 * Refund an order's online/wallet payment. Idempotent: does nothing if already refunded.
 * Returns { attempted, success, message } and mutates order.payment (caller saves).
 */
async function refundOrderPayment(order, { amount, reason = "", manual = false, reference = "" } = {}) {
  const method = String(order.payment?.method || "").toLowerCase();
  const status = String(order.payment?.status || "").toLowerCase();
  const alreadyRefunded =
    status === "refunded" || String(order.payment?.refund?.status || "").toLowerCase() === "processed";
  if (alreadyRefunded) return { attempted: false, success: true, message: "Already refunded" };
  if (status !== "paid" || !["razorpay", "razorpay_qr", "wallet"].includes(method)) {
    return { attempted: false, success: false, message: "Order has no online/wallet payment to refund" };
  }

  const total = Number(order.pricing?.total) || 0;
  const refundAmount = Number.isFinite(Number(amount)) && Number(amount) > 0 ? Number(amount) : total;
  if (refundAmount > total) throw new ValidationError(`Refund amount cannot exceed order total (₹${total})`);

  try {
    if (method === "wallet") {
      await userWalletService.refundWalletBalance(
        order.userId,
        refundAmount,
        `Refund for order #${order.order_id || order._id}${reason ? ` (${reason})` : ""}`,
        { orderId: order._id },
      );
      order.payment.refund = { status: "processed", amount: refundAmount, processedAt: new Date() };
    } else if (manual) {
      // Admin refunds the customer by hand (Razorpay dashboard / UPI / bank); we only record it. No Razorpay API call.
      order.payment.refund = {
        status: "processed",
        amount: refundAmount,
        refundId: String(reference || "").trim().slice(0, 100),
        manual: true,
        processedAt: new Date(),
      };
    } else {
      const paymentId = order.payment?.razorpay?.paymentId;
      if (!paymentId) {
        order.payment.refund = { status: "failed", amount: refundAmount };
        return { attempted: true, success: false, message: "Razorpay payment id missing for this order" };
      }
      const result = await initiateRazorpayRefund(paymentId, refundAmount);
      if (!result?.success) {
        order.payment.refund = { status: "failed", amount: refundAmount };
        return { attempted: true, success: false, message: result?.message || "Razorpay refund failed" };
      }
      order.payment.refund = {
        status: "processed",
        amount: refundAmount,
        refundId: result.refundId,
        processedAt: new Date(),
      };
    }
    order.payment.status = "refunded";
    return { attempted: true, success: true, message: `Refund of ₹${refundAmount} processed` };
  } catch (err) {
    logger.error(`refundOrderPayment failed for ${order._id}: ${err?.message || err}`);
    order.payment.refund = { status: "failed", amount: refundAmount };
    return { attempted: true, success: false, message: err?.message || "Refund failed" };
  }
}

/**
 * Admin force-cancel: works at any stage before delivery (e.g. restaurant never cancels,
 * or no rider is going to pick the order). Frees the rider, stops all rings and optionally refunds.
 */
export async function cancelOrderAdmin(orderId, adminId, payload = {}, adminContext = null) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  const terminal = ["delivered", "cancelled_by_user", "cancelled_by_restaurant", "cancelled_by_admin"];
  if (terminal.includes(order.orderStatus)) {
    throw new ValidationError(`Order is already ${String(order.orderStatus).replace(/_/g, " ")}`);
  }

  const reason = String(payload.reason || payload.cancellationReason || "").trim() || "Cancelled by admin";
  const from = order.orderStatus;
  const wasExposedToRestaurant = canExposeOrderToRestaurant({ orderStatus: from, payment: order.payment });
  const assignedRiderId = order.dispatch?.deliveryPartnerId || order.deliveryPartnerId || null;
  const codRiders = [order.codVerification?.currentOfferPartnerId, order.codVerification?.approvedBy].filter(Boolean);
  const allRiderIds = new Set(
    [assignedRiderId, ...codRiders, ...(order.dispatch?.offeredTo || []).map((o) => o?.partnerId)]
      .filter(Boolean)
      .map(String),
  );

  order.orderStatus = "cancelled_by_admin";
  order.cancellationReason = reason;
  order.cancelledAt = new Date();
  order.cancelledBy = "ADMIN";
  if (from === codVerificationService.PENDING_COD_STATUS && order.codVerification) {
    order.codVerification.state = "cancelled";
    order.codVerification.cancelledAt = order.cancelledAt;
    order.codVerification.cancelReason = reason;
    order.codVerification.offerExpiresAt = null;
  }
  void releasePenaltiesForCancelledOrder(order._id);
  if (order.dispatch) {
    order.dispatch.status = "cancelled";
    order.dispatch.deliveryPartnerId = null;
    order.dispatch.dispatchingAt = undefined;
  }
  pushStatusHistory(order, { byRole: "ADMIN", byId: adminId, from, to: "cancelled_by_admin", note: reason });

  // Refund only when the customer already paid online / by wallet, and admin asked for it.
  let refundResult = { attempted: false, success: false, message: "" };
  if (payload.refund !== false) {
    refundResult = await refundOrderPayment(order, { amount: payload.refundAmount, reason });
  }

  await order.save();

  for (const rId of allRiderIds) {
    stopOrderRing("DELIVERY_PARTNER", rId, String(order._id), { order, body: "Order cancelled by admin" });
  }

  try {
    const finalStatus = String(order.payment?.status || "").toLowerCase();
    const paidOnline = ["razorpay", "razorpay_qr", "wallet"].includes(String(order.payment?.method || "").toLowerCase())
      && ["paid", "refunded"].includes(finalStatus);
    await foodTransactionService.updateTransactionStatus(order._id, "cancelled_by_admin", {
      // Paid online but not (yet) refunded: keep the transaction status so admin can still refund it.
      status: finalStatus === "refunded" ? "refunded" : paidOnline ? undefined : "failed",
      note: `Order cancelled by admin: ${reason}`,
      recordedByRole: "ADMIN",
      recordedById: adminId,
    });
  } catch (err) {
    logger.warn(`cancelOrderAdmin transaction sync failed: ${err?.message || err}`);
  }

  const displayId = order.order_id || order._id;
  const refundLine = refundResult.success && refundResult.attempted
    ? ` Your refund of ₹${order.payment?.refund?.amount} has been initiated.`
    : "";
  const targets = [
    { ownerType: "USER", ownerId: order.userId },
    ...(wasExposedToRestaurant ? [{ ownerType: "RESTAURANT", ownerId: order.restaurantId }] : []),
  ];
  const notifyRiderIds = new Set([assignedRiderId, ...codRiders].filter(Boolean).map(String));
  for (const rId of notifyRiderIds) {
    targets.push({ ownerType: "DELIVERY_PARTNER", ownerId: rId });
  }
  await notifyOwnersSafely(targets, {
    title: "Order Cancelled ❌",
    body: `Order #${displayId} was cancelled by admin. ${reason}.${refundLine}`,
    image: "https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png",
    data: {
      type: "order_cancelled",
      orderId: String(order._id),
      orderMongoId: String(order._id),
      restaurantId: String(order.restaurantId?._id || order.restaurantId || ""),
    },
  });

  try {
    const io = getIO();
    if (io) {
      const socketPayload = {
        orderMongoId: order._id.toString(),
        orderId: order.order_id || order._id.toString(),
        displayId: order.order_id || order._id.toString(),
        orderStatus: order.orderStatus,
        status: order.orderStatus,
        cancelledBy: "admin",
        cancellationReason: reason,
        message: `Order #${displayId} was cancelled by admin.${refundLine}`,
      };
      const roomList = [rooms.user(order.userId), rooms.tracking(order._id)];
      if (wasExposedToRestaurant && order.restaurantId) roomList.push(rooms.restaurant(order.restaurantId));
      // Assigned rider, COD verification rider, and offered riders all dismiss/stop ringing.
      for (const rId of allRiderIds) {
        roomList.push(rooms.delivery(rId));
      }
      for (const room of new Set(roomList)) {
        io.to(room).emit("order_status_update", socketPayload);
        io.to(room).emit("order_cancelled", socketPayload);
      }
    }
  } catch (err) {
    logger.warn(`cancelOrderAdmin socket emit failed: ${err?.message || err}`);
  }

  return { order: normalizeOrderForClient(order), refund: refundResult };
}

/** Admin manual refund (for cancelled orders whose automatic refund did not happen / failed). */
export async function refundOrderAdmin(orderId, adminId, refundAmount = null, adminContext = null, { manual = false, reference = "" } = {}) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  if (!String(order.orderStatus || "").includes("cancel")) {
    throw new ValidationError("Only cancelled orders can be refunded. Cancel the order first.");
  }

  const result = await refundOrderPayment(order, { amount: refundAmount, reason: "admin refund", manual, reference });
  if (!result.success) throw new ValidationError(result.message || "Refund failed");

  pushStatusHistory(order, {
    byRole: "ADMIN",
    byId: adminId,
    from: order.orderStatus,
    to: order.orderStatus,
    note: `Refund processed: ₹${order.payment?.refund?.amount}`,
  });
  await order.save();

  try {
    await foodTransactionService.updateTransactionStatus(order._id, order.orderStatus, {
      status: "refunded",
      note: "Refund processed by admin",
      recordedByRole: "ADMIN",
      recordedById: adminId,
    });
  } catch (err) {
    logger.warn(`refundOrderAdmin transaction sync failed: ${err?.message || err}`);
  }

  await notifyOwnersSafely([{ ownerType: "USER", ownerId: order.userId }], {
    title: "Refund Processed! 💸",
    body: `Your refund of ₹${order.payment?.refund?.amount} for Order #${order.order_id || order._id} has been processed.`,
    image: "https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png",
    data: { type: "refund_processed", orderId: String(order._id), orderMongoId: String(order._id) },
  });

  return normalizeOrderForClient(order);
}

/**
 * Admin accept order on behalf of the restaurant (moves pending order to 'preparing',
 * notifies customer/restaurant, and starts auto-assign delivery dispatch).
 */
export async function acceptOrderAdmin(orderId, adminId, payload = {}, adminContext = null) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  await assertSubadminOrderZoneAccess(order, adminContext);

  const terminal = ["delivered", "cancelled_by_user", "cancelled_by_restaurant", "cancelled_by_admin"];
  if (terminal.includes(order.orderStatus)) {
    throw new ValidationError(`Order is already ${String(order.orderStatus).replace(/_/g, " ")}`);
  }

  const restaurantId = String(order.restaurantId?._id || order.restaurantId || "");
  if (!restaurantId) {
    throw new ValidationError("Restaurant not found for this order");
  }

  return updateOrderStatusRestaurant(
    String(order._id),
    restaurantId,
    "preparing",
    payload.note || "",
    "",
    payload.prepMinutes,
  );
}

/**
 * Admin reject pending order (delegates to cancelOrderAdmin with refund + notifications + ring stop).
 */
export async function rejectOrderAdmin(orderId, adminId, payload = {}, adminContext = null) {
  const reason = String(payload.reason || payload.note || "").trim() || "Order rejected by admin";
  return cancelOrderAdmin(
    orderId,
    adminId,
    { reason, refund: payload.refund },
    adminContext,
  );
}

// ----- Customer unreachable -> return to restaurant (see order-return.service.js) -----
export {
  requestUndeliveredReturn,
  listPendingReturnRequestsAdmin,
  approveUndeliveredReturnAdmin,
  approveNoShowRescueAdmin,
  rejectUndeliveredReturnAdmin,
  verifyReturnOtpDelivery,
} from './order-return.service.js';
