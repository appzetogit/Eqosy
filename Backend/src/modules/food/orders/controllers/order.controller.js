import { sendResponse } from '../../../../utils/response.js';
import * as orderService from '../services/order.service.js';
import { stopOrderRing } from '../services/orderRingStop.service.js';
import * as codVerificationService from '../services/codVerification.service.js';
import * as foodOrderPaymentService from '../services/foodOrderPayment.service.js';
import {
    validateCalculateOrderDto,
    validateCreateOrderDto,
    validateVerifyPaymentDto,
    validateFailPaymentDto,
    validateCancelOrderDto,
    validateOrderStatusDto,
    validateAssignDeliveryDto,
    validateDispatchSettingsDto,
    validateOrderRatingsDto
} from '../validators/order.validator.js';

export async function calculateOrderController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateCalculateOrderDto(req.body);
        const result = await orderService.calculateOrder(userId, dto);
        return sendResponse(res, 200, 'Pricing calculated', result);
    } catch (err) {
        next(err);
    }
}

export async function createOrderController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateCreateOrderDto(req.body);
        const result = await orderService.createOrder(userId, dto);
        return sendResponse(res, 201, 'Order placed successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function verifyPaymentController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateVerifyPaymentDto(req.body);
        const result = await orderService.verifyPayment(userId, dto);
        return sendResponse(res, 200, 'Payment verified', result);
    } catch (err) {
        next(err);
    }
}

export async function failPaymentController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateFailPaymentDto(req.body);
        const result = await orderService.failOrderPayment(userId, dto);
        return sendResponse(res, 200, 'Payment failure recorded', result);
    } catch (err) {
        next(err);
    }
}

export async function listOrdersUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const result = await orderService.listOrdersUser(userId, req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { userId });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}

export async function getOrderDropOtpUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.getDropOtpUser(orderId, userId);
        return sendResponse(res, 200, 'Drop OTP retrieved', result);
    } catch (err) {
        next(err);
    }
}

/** Ledger rows from `food_order_payments` (append-only audit trail) */
export async function getOrderPaymentsUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await foodOrderPaymentService.listFoodOrderPaymentsForUser(orderId, userId);
        return sendResponse(res, 200, 'Payment history', result);
    } catch (err) {
        next(err);
    }
}

export async function cancelOrderController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateCancelOrderDto(req.body);
        const order = await orderService.cancelOrder(orderId, userId, dto);
        return sendResponse(res, 200, 'Order cancelled successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function submitOrderRatingsController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateOrderRatingsDto(req.body);
        const order = await orderService.submitOrderRatings(orderId, userId, dto);
        return sendResponse(res, 200, 'Ratings submitted successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function getUnratedOrderUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const result = await orderService.getUnratedOrderUser(userId);
        return sendResponse(res, 200, 'Unrated order retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function skipOrderRatingController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.skipOrderRating(orderId, userId);
        return sendResponse(res, 200, 'Rating skipped successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function updateOrderInstructionsController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const instructions = req.body.instructions;
        const order = await orderService.updateOrderInstructions(orderId, userId, instructions);
        return sendResponse(res, 200, 'Instructions updated successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function getDispatchSettingsController(req, res, next) {
    try {
        const result = await orderService.getDispatchSettings();
        return sendResponse(res, 200, 'Dispatch settings retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function updateDispatchSettingsController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const dto = validateDispatchSettingsDto(req.body);
        const result = await orderService.updateDispatchSettings(dto, adminId);
        return sendResponse(res, 200, 'Dispatch settings updated', result);
    } catch (err) {
        next(err);
    }
}

export async function listOrdersRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const result = await orderService.listOrdersRestaurant(restaurantId, req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { restaurantId });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}

export async function updateOrderStatusRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateOrderStatusDto(req.body);
        const order = await orderService.updateOrderStatusRestaurant(orderId, restaurantId, dto.orderStatus, dto.note, dto.reasonCode, dto.prepMinutes);
        // Accept / reject inside the app must also silence the ringing new-order notification on the phone.
        const nextStatus = String(dto.orderStatus || '').toLowerCase();
        if (nextStatus === 'preparing' || nextStatus === 'confirmed' || nextStatus.includes('cancel') || nextStatus.includes('reject')) {
            stopOrderRing('RESTAURANT', restaurantId, orderId, {
                order,
                body: nextStatus === 'preparing' || nextStatus === 'confirmed' ? 'Order accepted' : 'Order rejected',
            });
        }
        return sendResponse(res, 200, 'Order status updated', { order });
    } catch (err) {
        next(err);
    }
}

export async function listOrdersAvailableDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const result = await orderService.listOrdersAvailableDelivery(deliveryPartnerId, req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function acceptOrderDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.acceptOrderDelivery(orderId, deliveryPartnerId);
        stopOrderRing('DELIVERY_PARTNER', deliveryPartnerId, orderId, { order, body: 'Order accepted' });
        return sendResponse(res, 200, 'Order accepted', { order });
    } catch (err) {
        next(err);
    }
}

// ----- COD phone verification (delivery partner) -----
export async function logCodCallAttemptController(req, res, next) {
    try {
        const data = await codVerificationService.logCodCallAttempt(req.params.orderId, req.user?.userId);
        return sendResponse(res, 200, 'Call attempt recorded', data);
    } catch (err) {
        next(err);
    }
}

export async function confirmCodOrderController(req, res, next) {
    try {
        const order = await codVerificationService.confirmCodOrderByRider(req.params.orderId, req.user?.userId);
        return sendResponse(res, 200, 'Order confirmed and sent to the restaurant', { order });
    } catch (err) {
        next(err);
    }
}

export async function markCodCustomerUnreachableController(req, res, next) {
    try {
        const order = await codVerificationService.markCodCustomerUnreachable(req.params.orderId, req.user?.userId);
        return sendResponse(res, 200, 'Order cancelled: customer not reachable', { order });
    } catch (err) {
        next(err);
    }
}

export async function cancelCodOrderByRiderController(req, res, next) {
    try {
        const order = await codVerificationService.cancelCodOrderByRider(
            req.params.orderId,
            req.user?.userId,
            {
                reasonType: req.body?.reasonType,
                reason: req.body?.reason,
            },
        );
        return sendResponse(res, 200, 'COD order cancelled', { order });
    } catch (err) {
        next(err);
    }
}

export async function rejectOrderDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.rejectOrderDelivery(orderId, deliveryPartnerId, {
            reason: String(req.body?.reason || req.body?.note || '').slice(0, 300),
            reasonCode: String(req.body?.reasonCode || '').slice(0, 60)
        });
        stopOrderRing('DELIVERY_PARTNER', deliveryPartnerId, orderId, { order, body: 'Order rejected' });
        return sendResponse(res, 200, 'Order rejected', { order });
    } catch (err) {
        next(err);
    }
}

export async function confirmReachedPickupDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.confirmReachedPickupDelivery(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Reached pickup confirmed', { order });
    } catch (err) {
        next(err);
    }
}

export async function confirmPickupDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const { billImageUrl } = req.body;
        const order = await orderService.confirmPickupDelivery(orderId, deliveryPartnerId, billImageUrl);
        return sendResponse(res, 200, 'Pickup confirmed', { order });
    } catch (err) {
        next(err);
    }
}

export async function confirmReachedDropDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.confirmReachedDropDelivery(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Reached drop confirmed', { order });
    } catch (err) {
        next(err);
    }
}

export async function resendDropOtpDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.resendDropOtpDelivery(orderId, deliveryPartnerId);
        return sendResponse(res, 200, `OTP resent to ${result.maskedPhone}`, result);
    } catch (err) {
        next(err);
    }
}

export async function verifyDropOtpDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const { otp } = req.body;
        const result = await orderService.verifyDropOtpDelivery(orderId, deliveryPartnerId, otp);
        return sendResponse(res, 200, 'OTP verified', { order: result.order });
    } catch (err) {
        next(err);
    }
}

export async function completeDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.completeDelivery(orderId, deliveryPartnerId, req.body || {});
        return sendResponse(res, 200, 'Delivery completed', { order });
    } catch (err) {
        next(err);
    }
}

export async function updateOrderStatusDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateOrderStatusDto(req.body);
        const order = await orderService.updateOrderStatusDelivery(orderId, deliveryPartnerId, dto.orderStatus);
        return sendResponse(res, 200, 'Order status updated', { order });
    } catch (err) {
        next(err);
    }
}

export async function getCurrentTripDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const order = await orderService.getCurrentTripDelivery(deliveryPartnerId);
        return sendResponse(res, 200, 'Current trip retrieved', { activeOrder: order });
    } catch (err) {
        next(err);
    }
}

export async function createCollectQrController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const customerInfo = req.body || {};
        const result = await orderService.createCollectQr(orderId, deliveryPartnerId, customerInfo);
        return sendResponse(res, 200, 'QR created', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { deliveryPartnerId });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}


export async function getPaymentStatusController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.getPaymentStatus(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Payment status retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function switchToCashController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.switchToCash(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Switched to cash collection', result);
    } catch (err) {
        next(err);
    }
}


export async function listOrdersAdminController(req, res, next) {
    try {
        const result = await orderService.listOrdersAdmin(req.query, req.adminContext);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdAdminController(req, res, next) {
    try {
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { admin: true, adminContext: req.adminContext });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}

export async function assignDeliveryPartnerController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateAssignDeliveryDto(req.body);
        const order = await orderService.assignDeliveryPartnerAdmin(orderId, dto.deliveryPartnerId, adminId, req.adminContext);
        return sendResponse(res, 200, 'Delivery partner assigned', { order });
    } catch (err) {
        next(err);
    }
}

export async function deleteOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.deleteOrderAdmin(orderId, adminId, req.adminContext);
        return sendResponse(res, 200, 'Order deleted successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function cancelOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const result = await orderService.cancelOrderAdmin(req.params.orderId, adminId, req.body || {}, req.adminContext);
        const refundNote = result.refund?.attempted
            ? (result.refund.success ? ' Refund processed.' : ` Refund failed: ${result.refund.message}`)
            : '';
        return sendResponse(res, 200, `Order cancelled.${refundNote}`, result);
    } catch (err) {
        next(err);
    }
}

export async function acceptOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const order = await orderService.acceptOrderAdmin(req.params.orderId, adminId, req.body || {}, req.adminContext);
        const restaurantId = String(order?.restaurantId?._id || order?.restaurantId || '');
        if (restaurantId) {
            stopOrderRing('RESTAURANT', restaurantId, String(order?._id || order?.orderMongoId || req.params.orderId), {
                order,
                body: 'Order accepted by admin',
            });
        }
        return sendResponse(res, 200, 'Order accepted successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function rejectOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const result = await orderService.rejectOrderAdmin(req.params.orderId, adminId, req.body || {}, req.adminContext);
        const order = result?.order;
        const restaurantId = String(order?.restaurantId?._id || order?.restaurantId || '');
        if (restaurantId) {
            stopOrderRing('RESTAURANT', restaurantId, String(order?._id || order?.orderMongoId || req.params.orderId), {
                order,
                body: 'Order rejected by admin',
            });
        }
        const refundNote = result?.refund?.attempted
            ? (result.refund.success ? ' Refund processed.' : ` Refund failed: ${result.refund.message}`)
            : '';
        return sendResponse(res, 200, `Order rejected.${refundNote}`, result);
    } catch (err) {
        next(err);
    }
}

export async function refundOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const amount = req.body?.refundAmount;
        const result = await orderService.refundOrderAdmin(req.params.orderId, adminId, amount, req.adminContext, {
            manual: req.body?.manual === true,
            reference: req.body?.reference || '',
        });
        return sendResponse(res, 200, 'Refund processed successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function resendDeliveryNotificationRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.resendDeliveryNotificationRestaurant(orderId, restaurantId);
        return sendResponse(res, 200, 'Notification resent successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function listAvailableDeliveryPartnersForOrderController(req, res, next) {
    try {
        const orderId = req.params.orderId;
        const onlineOnly = req.query.onlineOnly !== 'false';
        const partners = await orderService.listAvailableDeliveryPartnersForOrder(orderId, { onlineOnly }, req.adminContext);
        return sendResponse(res, 200, 'Available delivery partners retrieved', { deliveryPartners: partners });
    } catch (err) {
        next(err);
    }
}

export async function handoverDeliveryOrderController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.handoverDeliveryOrder(orderId, deliveryPartnerId, req.body || {});
        return sendResponse(res, 200, 'Handover request submitted to Admin for approval. You have been set offline.', result);
    } catch (err) {
        next(err);
    }
}

export async function approveOrderHandoverAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.approveOrderHandoverAdmin(orderId, adminId, req.adminContext);
        return sendResponse(res, 200, 'Order handover approved by Admin', { order });
    } catch (err) {
        next(err);
    }
}

export async function rejectOrderHandoverAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const { reason } = req.body || {};
        const order = await orderService.rejectOrderHandoverAdmin(orderId, adminId, reason, req.adminContext);
        return sendResponse(res, 200, 'Order handover rejected by Admin', { order });
    } catch (err) {
        next(err);
    }
}

export async function listPendingHandoverRequestsAdminController(req, res, next) {
    try {
        const orders = await orderService.listPendingHandoverRequestsAdmin(req.adminContext);
        return sendResponse(res, 200, 'Pending handover requests retrieved', { orders });
    } catch (err) {
        next(err);
    }
}

// ----- Customer unreachable -> return to restaurant -----
export async function requestUndeliveredReturnController(req, res, next) {
    try {
        const result = await orderService.requestUndeliveredReturn(req.params.orderId, req.user?.userId, req.body || {});
        return sendResponse(res, 200, 'Request sent to Admin. Please wait for approval.', result);
    } catch (err) {
        next(err);
    }
}

export async function verifyReturnOtpDeliveryController(req, res, next) {
    try {
        const result = await orderService.verifyReturnOtpDelivery(req.params.orderId, req.user?.userId, req.body?.otp);
        return sendResponse(res, 200, 'Order returned to restaurant. Your earning has been credited.', result);
    } catch (err) {
        next(err);
    }
}

export async function listPendingReturnRequestsAdminController(req, res, next) {
    try {
        const orders = await orderService.listPendingReturnRequestsAdmin(req.adminContext);
        return sendResponse(res, 200, 'Pending return requests retrieved', { orders });
    } catch (err) {
        next(err);
    }
}

export async function approveUndeliveredReturnAdminController(req, res, next) {
    try {
        const order = await orderService.approveUndeliveredReturnAdmin(req.params.orderId, req.user?.userId, req.body || {}, req.adminContext);
        return sendResponse(res, 200, 'Return to restaurant approved', { order });
    } catch (err) {
        next(err);
    }
}

export async function approveNoShowRescueAdminController(req, res, next) {
    try {
        const result = await orderService.approveNoShowRescueAdmin(req.params.orderId, req.user?.userId, req.body || {}, req.adminContext);
        return sendResponse(res, 200, 'Food sent to Food Rescue', result);
    } catch (err) {
        next(err);
    }
}

export async function rejectUndeliveredReturnAdminController(req, res, next) {
    try {
        const order = await orderService.rejectUndeliveredReturnAdmin(req.params.orderId, req.user?.userId, req.body?.reason, req.adminContext);
        return sendResponse(res, 200, 'Return request rejected', { order });
    } catch (err) {
        next(err);
    }
}
