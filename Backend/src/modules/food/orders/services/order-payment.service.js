import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { FoodOrder } from '../models/order.model.js';
import { FoodTransaction } from '../models/foodTransaction.model.js';
import {
  ValidationError,
  ForbiddenError,
  NotFoundError,
} from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';
import {
  createPaymentLink,
  createUpiQrCode,
  fetchRazorpayPaymentLink,
  fetchRazorpayQrCode,
  isRazorpayConfigured,
} from '../helpers/razorpay.helper.js';
import * as foodTransactionService from './foodTransaction.service.js';
import {
  buildOrderIdentityFilter,
  enqueueOrderEvent,
  sanitizeOrderForExternal,
} from './order.helpers.js';

export async function syncRazorpayQrPayment(orderDoc) {
  const orderId = orderDoc?._id;
  // FoodTransaction is source of truth; FoodOrder.payment is fallback
  const tx = await FoodTransaction.findOne({ orderId }).lean();
  const payment = tx?.payment || orderDoc?.payment || null;
  if (!payment) {
    logger.warn(`[QrSync] No payment found for order ${orderId}`);
    return null;
  }

  // Allow sync if either tx OR FoodOrder has razorpay_qr method
  const isQrMethod = payment.method === 'razorpay_qr';
  if (!isQrMethod) return payment;
  if (payment.status === 'paid') return payment;

  const paymentLinkId = payment?.qr?.paymentLinkId;
  if (!paymentLinkId) {
    logger.warn(`[QrSync] No paymentLinkId for order ${orderId}`);
    return payment;
  }
  if (!isRazorpayConfigured()) {
    logger.warn(`[QrSync] Razorpay not configured – cannot sync order ${orderId}`);
    return payment;
  }

  let link;
  try {
    if (String(paymentLinkId).startsWith('qr_')) {
      // Razorpay UPI QR code: normalise its state to the payment-link statuses used below.
      const qr = await fetchRazorpayQrCode(paymentLinkId);
      const received = Number(qr?.payments_amount_received) || 0;
      const due = Number(qr?.payment_amount) || 0;
      const paid = Number(qr?.payments_count_received) > 0 && (!due || received >= due);
      const closed = String(qr?.status || '').toLowerCase() === 'closed';
      link = { status: paid ? 'paid' : closed ? 'expired' : 'created' };
    } else {
      link = await fetchRazorpayPaymentLink(paymentLinkId);
    }
    logger.info(`[QrSync] Razorpay link status for ${paymentLinkId}: ${link?.status}`);
  } catch (error) {
    logger.error(
      `[QrSync] Razorpay payment-link fetch FAILED for ${paymentLinkId}: ${
        error?.message || error
      }`,
    );
    return payment;
  }

  const linkStatus = String(link?.status || '').toLowerCase();
  if (!linkStatus) {
    logger.warn(`[QrSync] Empty linkStatus for ${paymentLinkId}`);
    return payment;
  }

  // Razorpay Payment Link statuses: created, partially_paid, paid, expired, cancelled
  const isPaid = ['paid', 'partially_paid', 'captured', 'authorized'].includes(linkStatus);
  const isFailed = ['expired', 'cancelled', 'canceled', 'failed'].includes(linkStatus);
  const newPaymentStatus = isPaid ? 'paid' : isFailed ? 'failed' : (payment.status || 'pending_qr');

  logger.info(`[QrSync] Updating order ${orderId} payment.status from '${payment.status}' to '${newPaymentStatus}'`);

  // Update FoodTransaction (upsert in case it didn't exist)
  await FoodTransaction.updateOne(
    { orderId },
    {
      $set: {
        'payment.qr.status': linkStatus,
        'payment.status': newPaymentStatus,
      },
    },
  );

  // Keep FoodOrder in sync too
  if (isPaid) {
    await FoodOrder.updateOne(
      { _id: orderId },
      {
        $set: {
          'payment.method': 'razorpay_qr',
          'payment.status': 'paid',
          'payment.qr.status': 'paid',
        },
      }
    );
  }

  const updatedTx = await FoodTransaction.findOne({ orderId }).lean();
  return updatedTx?.payment || payment;
}



export async function createCollectQr(
  orderId,
  deliveryPartnerId,
  customerInfo = {},
) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity)
    .populate('userId', 'name email phone')
    .lean();

  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }
  const tx = await FoodTransaction.findOne({ orderId: order._id }).lean();
  const payment = tx?.payment || order.payment || {};
  if (
    payment.method !== 'cash' &&
    ['paid', 'partially_paid', 'captured', 'authorized', 'settled'].includes(String(payment.status || '').toLowerCase())
  ) {
    throw new ValidationError('Order already paid');
  }

  const amountDue = payment.amountDue ?? tx?.pricing?.total ?? order.pricing?.total ?? 0;
  if (amountDue < 1) throw new ValidationError('No amount due');
  if (!isRazorpayConfigured()) {
    throw new ValidationError('QR payment not configured');
  }

  const user = order.userId || {};

  // Rider tapped "Show QR" again: reuse the live link instead of creating a new one every time.
  const existingQr = payment.qr || {};
  const existingExpiry = existingQr.expiresAt ? new Date(existingQr.expiresAt).getTime() : null;
  if (
    existingQr.shortUrl && existingQr.paymentLinkId &&
    String(existingQr.status || '').toLowerCase() === 'created' &&
    payment.status === 'pending_qr' &&
    Number(payment.amountDue) === Number(amountDue) &&
    (existingExpiry === null || existingExpiry > Date.now() + 2 * 60 * 1000)
  ) {
    return {
      shortUrl: existingQr.shortUrl,
      imageUrl: existingQr.shortUrl,
      qrDataUrl: String(existingQr.paymentLinkId).startsWith('qr_')
        ? existingQr.shortUrl
        : await QRCode.toDataURL(existingQr.shortUrl, { width: 480, margin: 2, errorCorrectionLevel: 'M' }),
      amount: amountDue,
      expiresAt: existingQr.expiresAt || null,
      reused: true,
    };
  }

  // Prefer the person actually receiving the order; never send placeholder contact details.
  const frontendBase = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const description = `Order ${order.order_id || order._id.toString()} - pay on delivery`;

  // Preferred: a real UPI QR, so GPay/PhonePe open the payment directly (no browser / Razorpay page).
  let link;
  try {
    const qr = await createUpiQrCode({
      amountPaise: Math.round(amountDue * 100),
      description,
      orderId: order._id.toString(),
    });
    if (qr?.id && qr?.image_url) {
      link = {
        id: qr.id,
        short_url: qr.image_url,
        image_url: qr.image_url,
        status: 'created',
        expire_by: qr.close_by,
      };
    }
  } catch (e) {
    logger.warn(`[CollectQr] UPI QR unavailable, using payment link: ${e?.message}`);
  }

  if (!link) {
    link = await createPaymentLink({
      amountPaise: Math.round(amountDue * 100),
      currency: 'INR',
      description,
      orderId: order._id.toString(),
      referenceId: `${order._id.toString()}-${Date.now().toString(36)}`,
      customerName: customerInfo.name || order.customerName || user.name,
      customerEmail: customerInfo.email || user.email,
      customerPhone: customerInfo.phone || order.customerPhone || order.deliveryAddress?.phone || user.phone,
      callbackUrl: frontendBase && order.shareTrackingId ? `${frontendBase}/food/user/track-shared/${order.shareTrackingId}` : '',
    });
  }
  const isUpiQr = String(link.id || '').startsWith('qr_');


  // CRITICAL: use upsert so this works even if FoodTransaction was never created at order placement
  const upsertData = {
    $set: {
      paymentMethod: 'razorpay_qr',
      'payment.method': 'razorpay_qr',
      'payment.status': 'pending_qr',
      'payment.amountDue': amountDue,
      'payment.qr': {
        paymentLinkId: link.id,
        shortUrl: link.short_url,
        imageUrl: link.short_url,
        status: link.status || 'created',
        expiresAt: link.expire_by ? new Date(link.expire_by * 1000) : null,
      },
    },
    $setOnInsert: {
      orderId: order._id,
      userId: order.userId?._id || order.userId,
      restaurantId: order.restaurantId,
      deliveryPartnerId: order.dispatch?.deliveryPartnerId,
      currency: 'INR',
      status: 'pending',
      pricing: {
        subtotal: order.pricing?.subtotal || 0,
        tax: order.pricing?.tax || 0,
        packagingFee: order.pricing?.packagingFee || 0,
        deliveryFee: order.pricing?.deliveryFee || 0,
        deliveryFeeBreakdown: order.pricing?.deliveryFeeBreakdown || null,
        adminDeliveryCommissionEnabled: order.pricing?.adminDeliveryCommissionEnabled || false,
        adminDeliveryCommissionPercent: order.pricing?.adminDeliveryCommissionPercent || 0,
        adminDeliveryCommissionAmount: order.pricing?.adminDeliveryCommissionAmount || 0,
        riderDeliveryEarningAfterAdminCommission: order.pricing?.riderDeliveryEarningAfterAdminCommission || 0,
        deliveryPartnerIncentiveEnabled: order.pricing?.deliveryPartnerIncentiveEnabled || false,
        deliveryPartnerIncentivePercent: order.pricing?.deliveryPartnerIncentivePercent || 0,
        deliveryPartnerIncentiveAmount: order.pricing?.deliveryPartnerIncentiveAmount || 0,
        deliveryPartnerIncentiveEligible: order.pricing?.deliveryPartnerIncentiveEligible || false,
        platformFee: order.pricing?.platformFee || 0,
        surgeAmount: order.pricing?.surgeAmount || 0,
        restaurantCommission: order.pricing?.restaurantCommission || 0,
        discount: order.pricing?.discount || 0,
        total: order.pricing?.total || 0,
        currency: 'INR',
      },
      amounts: {
        totalCustomerPaid: order.pricing?.total || 0,
        restaurantShare: Math.max(0, (Number(order.pricing?.subtotal) || 0) + (Number(order.pricing?.packagingFee) || 0) - (Number(order.pricing?.restaurantCommission) || 0)),
        riderShare: Number(order.riderTotalPayout || order.riderEarning || 0),
        riderBasePay: Number(order.riderBasePay || 0),
        riderSurgePay: Number(order.riderSurgePay || 0),
        riderTotalPayout: Number(order.riderTotalPayout || order.riderEarning || 0),
        restaurantCommission: Number(order.pricing?.restaurantCommission || 0),
        platformNetProfit: Number(order.pricing?.platformFee || 0) + Number(order.pricing?.additionalChargesTotal || 0) + Number(order.pricing?.restaurantCommission || 0),
        riderDeliveryFeeShare: Number(order.riderDeliveryFeeShare || order.pricing?.riderDeliveryEarningAfterAdminCommission || 0),
        adminDeliveryCommissionAmount: Number(order.pricing?.adminDeliveryCommissionAmount || 0),
        riderIncentivePay: Number(order.riderIncentivePay || order.pricing?.deliveryPartnerIncentiveAmount || 0),
      },
      history: [{ kind: 'created', amount: amountDue, note: 'Transaction auto-created at QR generation' }],
    },
  };

  await FoodTransaction.updateOne(
    { orderId: order._id },
    upsertData,
    { upsert: true }
  );

  // Also write to FoodOrder so sync can find paymentLinkId even without a TX doc
  await FoodOrder.updateOne(
    { _id: order._id },
    {
      $set: {
        'payment.method': 'razorpay_qr',
        'payment.status': 'pending_qr',
        'payment.qr.paymentLinkId': link.id,
        'payment.qr.shortUrl': link.short_url,
        'payment.qr.imageUrl': link.short_url,
        'payment.qr.status': link.status || 'created',
        'payment.qr.expiresAt': link.expire_by ? new Date(link.expire_by * 1000) : null,
      }
    }
  );

  const updatedTx = await FoodTransaction.findOne({ orderId: order._id }).lean();


  if (updatedTx) {
    await foodTransactionService.updateTransactionStatus(
      order._id,
      'cod_collect_qr_created',
      {
        recordedByRole: 'DELIVERY_PARTNER',
        recordedById: deliveryPartnerId,
        note: 'COD collection QR created',
      },
    );
  }

  enqueueOrderEvent('collect_qr_created', {
    orderMongoId: String(orderId),
    orderId: order?.orderId || null,
    deliveryPartnerId,
    paymentLinkId: link.id,
    shortUrl: link.short_url,
    amountDue,
  });

  const finalUrl = link?.short_url ?? link?.shortUrl ?? link?.short_url_path ?? null;
  let qrDataUrl = null;
  try {
    // A Razorpay UPI QR already comes as a ready image; only payment links need a QR drawn from the URL.
    if (finalUrl && isUpiQr) qrDataUrl = finalUrl;
    else if (finalUrl) qrDataUrl = await QRCode.toDataURL(finalUrl, { width: 480, margin: 2, errorCorrectionLevel: 'M' });
  } catch (e) {
    logger.warn(`[CollectQr] QR image generation failed: ${e?.message}`);
  }

  return {
    qrDataUrl,
    shortUrl:
      link?.short_url ?? link?.shortUrl ?? link?.short_url_path ?? null,
    imageUrl:
      link?.short_url ??
      link?.image_url ??
      link?.imageUrl ??
      link?.image ??
      null,
    amount: amountDue,
    expiresAt: link?.expire_by
      ? new Date(link.expire_by * 1000)
      : link?.expiresAt
        ? new Date(link.expiresAt)
        : null,
  };
}

export async function getPaymentStatus(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  // Include payment field so syncRazorpayQrPayment can use it as fallback
  const order = await FoodOrder.findOne(identity).select(
    'dispatch riderEarning platformProfit payment',
  );
  if (!order) throw new NotFoundError('Order not found');
  if (
    order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError('Not your order');
  }

  let transaction = await FoodTransaction.findOne({ orderId: order._id }).lean();
  const effectiveMethod = transaction?.payment?.method || order.payment?.method;
  const hasPaymentLink = transaction?.payment?.qr?.paymentLinkId || order.payment?.qr?.paymentLinkId;
  
  logger.info(`[getPaymentStatus] order=${order._id} method=${effectiveMethod} txStatus=${transaction?.payment?.status} hasLink=${!!hasPaymentLink}`);

  // Sync if this is a QR payment (check both tx and order) and not already paid
  if (effectiveMethod === 'razorpay_qr' && transaction?.payment?.status !== 'paid' && hasPaymentLink) {
    await syncRazorpayQrPayment(order);
    // Re-fetch to get the latest status after sync
    transaction = await FoodTransaction.findOne({ orderId: order._id }).lean();
    logger.info(`[getPaymentStatus] After sync: tx.payment.status=${transaction?.payment?.status}`);
  }

  // If no transaction, fall back to FoodOrder.payment
  const paymentData = transaction?.payment || order.payment?.toObject?.() || {};

  const latestHistory =
    (transaction?.history || []).sort((a, b) => (b.at || 0) - (a.at || 0))[0] ||
    null;

  return {
    payment: paymentData,
    latestPaymentSnapshot: latestHistory,
    riderEarning: order.riderEarning ?? 0,
    platformProfit: order.platformProfit ?? 0,
    pricingTotal: transaction?.pricing?.total ?? 0,
    transactionStatus: transaction?.status ?? null,
  };
}



export async function switchToCash(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity).lean();
  if (!order) throw new NotFoundError('Order not found');
  if (order.dispatch?.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()) {
    throw new ForbiddenError('Not your order');
  }

  const tx = await FoodTransaction.findOne({ orderId: order._id }).lean();
  const currentMethod = String(tx?.payment?.method || order.payment?.method || 'cash').toLowerCase();
  const currentStatus = String(tx?.payment?.status || order.payment?.status || '').toLowerCase();
  const hasQrLink = Boolean(tx?.payment?.qr?.paymentLinkId || order.payment?.qr?.paymentLinkId);

  if (
    currentMethod === 'razorpay_qr' &&
    !['paid', 'partially_paid', 'captured', 'authorized', 'settled'].includes(currentStatus) &&
    hasQrLink
  ) {
    const syncedPayment = await syncRazorpayQrPayment(order);
    if (['paid', 'partially_paid', 'captured', 'authorized', 'settled'].includes(String(syncedPayment?.status || '').toLowerCase())) {
      throw new ValidationError('Order is already paid online via QR');
    }
  } else if (
    ['wallet', 'razorpay', 'razorpay_qr'].includes(currentMethod) &&
    ['paid', 'partially_paid', 'captured', 'authorized', 'settled'].includes(currentStatus)
  ) {
    throw new ValidationError('Order is already paid online');
  }

  // Reset payment method to cash in BOTH FoodOrder and FoodTransaction so cash-in-hand,
  // cash-limit checks, wallet statements, and trip history all recognize it as a COD cash order.
  await Promise.all([
    FoodOrder.updateOne(
      { _id: order._id },
      {
        $set: {
          'payment.method': 'cash',
          'payment.status': 'cod_pending',
          'payment.qr': {},
        },
      },
    ),
    FoodTransaction.updateOne(
      { orderId: order._id },
      {
        $set: {
          paymentMethod: 'cash',
          'payment.method': 'cash',
          'payment.status': 'cod_pending',
          'payment.qr': {},
        },
      },
    ),
  ]);

  await foodTransactionService.updateTransactionStatus(
    order._id,
    'cod_switched_to_cash',
    {
      recordedByRole: 'DELIVERY_PARTNER',
      recordedById: deliveryPartnerId,
      note: 'Rider switched from QR to Cash collection',
    }
  );

  const updatedOrder = await FoodOrder.findById(order._id)
    .populate('restaurantId', 'restaurantName name phone location addressLine1 area city state profileImage')
    .populate('userId', 'name phone')
    .lean();

  return {
    success: true,
    order: updatedOrder ? sanitizeOrderForExternal(updatedOrder) : null,
  };
}
