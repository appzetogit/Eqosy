import express from 'express';
import { upload } from '../../../../middleware/upload.js';
import { authMiddleware } from '../../../../core/auth/auth.middleware.js';
import { requireRoles } from '../../../../core/roles/role.middleware.js';
import * as orderController from '../../orders/controllers/order.controller.js';
import { deliveryPerformanceRouter } from '../../performance/routes/performance.routes.js';
import { reverifyDeliveryBankDetailsController, registerDeliveryPartnerController, updateDeliveryPartnerProfileController, updateDeliveryPartnerBankDetailsController,listSupportTicketsController, createSupportTicketController, getSupportTicketByIdController, updateDeliveryPartnerDetailsController, updateDeliveryPartnerProfilePhotoBase64Controller, updateAvailabilityController, getWalletController, createWithdrawalRequestController, createCashDepositOrderController, submitCashDepositRequestController, verifyCashDepositPaymentController, getEarningsController, getTripHistoryController, getPocketDetailsController, getEmergencyHelpController, getCashLimitController, getDeliveryReferralStatsController, getActiveEarningAddonsController, deleteDeliveryPartnerAccountController, getDeliveryPartnerReviewsController, requestEmergencyOfflineController, getEmergencyOfflineStatusController } from '../controllers/delivery.controller.js';

const router = express.Router();

const uploadFields = upload.fields([
    { name: 'profilePhoto', maxCount: 1 },
    { name: 'aadharPhoto', maxCount: 1 },
    { name: 'aadharPhotoBack', maxCount: 1 },
    { name: 'panPhoto', maxCount: 1 },
    { name: 'panPhotoBack', maxCount: 1 },
    { name: 'drivingLicensePhoto', maxCount: 1 },
    { name: 'drivingLicensePhotoBack', maxCount: 1 },
    { name: 'bankPassbookPhoto', maxCount: 1 },
    { name: 'upiQrCode', maxCount: 1 }
]);

router.post('/register', uploadFields, registerDeliveryPartnerController);

router.patch('/profile', authMiddleware, requireRoles('DELIVERY_PARTNER'), uploadFields, updateDeliveryPartnerProfileController);

// JSON-only profile updates (no files) – safe for web updates like vehicle number.
router.patch('/profile/details', authMiddleware, requireRoles('DELIVERY_PARTNER'), updateDeliveryPartnerDetailsController);

// Base64 profile photo update – designed for Flutter in-app WebView camera handler.
router.post('/profile/photo-base64', authMiddleware, requireRoles('DELIVERY_PARTNER'), updateDeliveryPartnerProfilePhotoBase64Controller);

router.patch('/profile/bank-details', authMiddleware, requireRoles('DELIVERY_PARTNER'), uploadFields, updateDeliveryPartnerBankDetailsController);
router.post('/profile/bank-details/verify', authMiddleware, requireRoles('DELIVERY_PARTNER'), reverifyDeliveryBankDetailsController);
router.delete('/profile/account', authMiddleware, requireRoles('DELIVERY_PARTNER'), deleteDeliveryPartnerAccountController);

router.patch('/availability', authMiddleware, requireRoles('DELIVERY_PARTNER'), updateAvailabilityController);
router.post('/emergency-offline-request', authMiddleware, requireRoles('DELIVERY_PARTNER'), requestEmergencyOfflineController);
router.get('/emergency-offline-status', authMiddleware, requireRoles('DELIVERY_PARTNER'), getEmergencyOfflineStatusController);

router.get('/support-tickets', authMiddleware, requireRoles('DELIVERY_PARTNER'), listSupportTicketsController);
router.post('/support-tickets', authMiddleware, requireRoles('DELIVERY_PARTNER'), createSupportTicketController);
router.get('/support-tickets/:id', authMiddleware, requireRoles('DELIVERY_PARTNER'), getSupportTicketByIdController);

// ----- Performance, penalties & appeals -----
router.use('/performance', authMiddleware, requireRoles('DELIVERY_PARTNER'), deliveryPerformanceRouter);

// ----- Orders -----
router.get('/orders/current', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.getCurrentTripDeliveryController);
router.get('/orders/available', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.listOrdersAvailableDeliveryController);
router.get('/orders/:orderId', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.getOrderByIdDeliveryController);
router.patch('/orders/:orderId/accept', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.acceptOrderDeliveryController);
router.patch('/orders/:orderId/reject', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.rejectOrderDeliveryController);
// COD orders: rider confirms with the customer by phone before the order reaches the restaurant.
router.post('/orders/:orderId/cod-verification/call', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.logCodCallAttemptController);
router.post('/orders/:orderId/cod-verification/confirm', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.confirmCodOrderController);
router.post('/orders/:orderId/cod-verification/not-reachable', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.markCodCustomerUnreachableController);
router.post('/orders/:orderId/cod-verification/cancel', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.cancelCodOrderByRiderController);
router.post('/orders/:orderId/handover', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.handoverDeliveryOrderController);
router.post('/orders/:orderId/customer-unreachable', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.requestUndeliveredReturnController);
router.post('/orders/:orderId/return/verify-otp', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.verifyReturnOtpDeliveryController);
router.patch('/orders/:orderId/reached-pickup', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.confirmReachedPickupDeliveryController);
router.patch('/orders/:orderId/confirm-pickup', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.confirmPickupDeliveryController);
router.patch('/orders/:orderId/reached-drop', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.confirmReachedDropDeliveryController);
router.post('/orders/:orderId/resend-drop-otp', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.resendDropOtpDeliveryController);
router.post('/orders/:orderId/verify-drop-otp', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.verifyDropOtpDeliveryController);
router.patch('/orders/:orderId/complete', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.completeDeliveryController);
router.patch('/orders/:orderId/status', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.updateOrderStatusDeliveryController);
router.post('/orders/:orderId/collect/qr', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.createCollectQrController);

router.get('/orders/:orderId/payment-status', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.getPaymentStatusController);
router.post('/orders/:orderId/collect/cash', authMiddleware, requireRoles('DELIVERY_PARTNER'), orderController.switchToCashController);


// ----- Earnings / Settings -----
router.get('/earning-addons/active', authMiddleware, requireRoles('DELIVERY_PARTNER'), getActiveEarningAddonsController);
router.post('/reverify', authMiddleware, requireRoles('DELIVERY_PARTNER'), (req, res) => res.json({ success: true, message: 'Submitted' })); // Stub

// Pocket / requests page – wallet, earnings, and admin-set delivery settings
router.get('/wallet', authMiddleware, requireRoles('DELIVERY_PARTNER'), getWalletController);
router.post('/wallet/withdraw', authMiddleware, requireRoles('DELIVERY_PARTNER'), createWithdrawalRequestController);
router.post('/wallet/deposit/order', authMiddleware, requireRoles('DELIVERY_PARTNER'), createCashDepositOrderController);
router.post('/wallet/deposit/request', authMiddleware, requireRoles('DELIVERY_PARTNER'), submitCashDepositRequestController);
router.post('/wallet/deposit/verify', authMiddleware, requireRoles('DELIVERY_PARTNER'), verifyCashDepositPaymentController);
router.get('/earnings', authMiddleware, requireRoles('DELIVERY_PARTNER'), getEarningsController);
router.get('/trip-history', authMiddleware, requireRoles('DELIVERY_PARTNER'), getTripHistoryController);
router.get('/pocket-details', authMiddleware, requireRoles('DELIVERY_PARTNER'), getPocketDetailsController);
router.get('/emergency-help', authMiddleware, requireRoles('DELIVERY_PARTNER'), getEmergencyHelpController);
router.get('/cash-limit', authMiddleware, requireRoles('DELIVERY_PARTNER'), getCashLimitController);
router.get('/referrals/stats', authMiddleware, requireRoles('DELIVERY_PARTNER'), getDeliveryReferralStatsController);
router.get('/reviews', authMiddleware, requireRoles('DELIVERY_PARTNER'), getDeliveryPartnerReviewsController);

export default router;

