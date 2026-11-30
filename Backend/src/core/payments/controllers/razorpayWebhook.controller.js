import crypto from 'crypto';
import mongoose from 'mongoose';
import { FoodOrder } from '../../../modules/food/orders/models/order.model.js';
import * as foodTransactionService from '../../../modules/food/orders/services/foodTransaction.service.js';
import {
    markOnlinePaymentFailedOrder,
    recoverCapturedRazorpayOrder
} from '../../../modules/food/orders/services/order.service.js';
import { config } from '../../../config/env.js';
import { logger } from '../../../utils/logger.js';

/**
 * ✅ NEW: Centralized Razorpay Webhook Handler (Core Layer)
 * Manages atomic updates for order payments and refunds across all modules.
 */
export const handleRazorpayWebhook = async (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    const secret = config.razorpayWebhookSecret;

    // 1. Verify Signature using raw body buffer
    if (!signature || !secret || !req.rawBody) {
        logger.warn('Razorpay Webhook: Missing signature or rawBody buffer.');
        return res.status(400).send('Invalid signature');
    }

    const expected = crypto
        .createHmac('sha256', secret)
        .update(req.rawBody)
        .digest('hex');

    if (expected !== signature) {
        logger.warn('Razorpay Webhook: Signature verification failed.');
        return res.status(400).send('Invalid signature');
    }

    const { event, payload } = req.body;
    logger.info(`Razorpay Webhook Received: ${event}`);

    try {
        // --- 🟢 Handle Payment Captured (Success) ---
        if (event === 'payment.captured') {
            const paymentObj = payload.payment.entity;
            const rzOrderId = paymentObj.order_id;
            const rzPaymentId = paymentObj.id;

            const existingOrder = await FoodOrder.findOne({
                "payment.razorpay.orderId": rzOrderId,
                "payment.status": { $ne: 'paid' }
            });

            if (existingOrder) {
                await recoverCapturedRazorpayOrder(existingOrder, paymentObj, {
                    byRole: 'SYSTEM',
                    note: 'Payment status synced via Webhook (payment.captured)'
                });
                logger.info(`Webhook [payment.captured]: Synced Order ${existingOrder.order_id || existingOrder._id} (Status=paid)`);
            } else {
                logger.warn(`Webhook [payment.captured]: Order not found or already paid for RZ-Order: ${rzOrderId}`);
            }
        }

        // --- 🔴 Handle Payment Failed ---
        if (event === 'payment.failed') {
            const paymentObj = payload?.payment?.entity || {};
            const rzOrderId = paymentObj.order_id;
            const failReason =
                paymentObj.error_description ||
                paymentObj.error_reason ||
                paymentObj.error_code ||
                'Online payment failed';

            if (rzOrderId) {
                const order = await FoodOrder.findOne({ "payment.razorpay.orderId": rzOrderId });
                if (order) {
                    const result = await markOnlinePaymentFailedOrder(order, {
                        byRole: 'SYSTEM',
                        reason: failReason,
                        code: paymentObj.error_code || '',
                        verifyGateway: true
                    });
                    logger.info(`Webhook [payment.failed]: Order ${order.order_id || order._id} updated=${result.updated}`);
                } else {
                    logger.warn(`Webhook [payment.failed]: Order not found for RZ-Order: ${rzOrderId}`);
                }
            }
        }

        // --- 🔴 Handle Refund Processed ---
        if (event === 'refund.processed') {
            const refundObj = payload.refund.entity;
            const rzPaymentId = refundObj.payment_id;
            const rzRefundId = refundObj.id;
            const refundAmount = refundObj.amount / 100; // to major unit

            // Sync refund fields in the order
            const order = await FoodOrder.findOneAndUpdate(
                { 
                    "payment.razorpay.paymentId": rzPaymentId,
                    "payment.refund.status": { $ne: 'processed' }
                },
                { 
                    $set: { 
                        "payment.status": 'refunded',
                        "payment.refund": {
                            status: 'processed',
                            amount: refundAmount,
                            refundId: rzRefundId,
                            processedAt: new Date()
                        }
                    } 
                },
                { new: true }
            );

            if (order) {
                logger.info(`Webhook [refund.processed]: Synced Order ${order.orderId} (Refunded)`);
            } else {
                // ✅ ADDED: Log warn if order not found for refund
                logger.warn(`Webhook [refund.processed]: Order not found or already refunded for RZ-Payment: ${rzPaymentId}`);
            }
        }

        res.status(200).json({ status: 'ok' });
    } catch (err) {
        logger.error(`Razorpay Webhook Logic Error: ${err.message}`);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};
