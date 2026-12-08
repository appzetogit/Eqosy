import mongoose from 'mongoose';
import { FoodDeliveryPartner } from '../models/deliveryPartner.model.js';
import { FoodDeliveryCashDeposit } from '../models/foodDeliveryCashDeposit.model.js';
import { DeliverySupportTicket } from '../models/supportTicket.model.js';
import { DeliveryBonusTransaction } from '../../admin/models/deliveryBonusTransaction.model.js';
import { FoodEarningAddon } from '../../admin/models/earningAddon.model.js';
import { FoodOrder } from '../../orders/models/order.model.js';
import { FoodPenaltyLedger } from '../../performance/models/performance.models.js';
import { uploadImageBuffer } from '../../../../services/cloudinary.service.js';
import { logger } from '../../../../utils/logger.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { getDeliveryCashLimitSettings } from '../../admin/services/admin.service.js';
import { emitToAdmins } from '../../../taxi/services/dispatchService.js';
import { verifyPayoutAccount } from '../../../../core/payments/payoutAccount.service.js';

export const registerDeliveryPartner = async (payload, files) => {
    const {
        name, phone, email, countryCode, address, city, state, zoneId, zoneName,
        vehicleType, vehicleName, vehicleNumber, drivingLicenseNumber, panNumber, aadharNumber,
        fcmToken, platform
    } = payload;
    const refRaw = typeof payload?.ref === 'string' ? String(payload.ref).trim() : '';

    const existing = await FoodDeliveryPartner.findOne({ phone });
    if (existing) {
        if (existing.status !== 'rejected') {
            throw new ValidationError('Delivery partner with this phone already exists');
        }
        // If rejected, delete the old record so they can start fresh with same phone
        await FoodDeliveryPartner.deleteMany({ phone });
    }

    // Upload all document photos at the same time (they used to go one by one, which could exceed the request timeout).
    const uploadPlan = [
        ['profilePhoto', 'food/delivery/profile'],
        ['aadharPhoto', 'food/delivery/aadhar'],
        ['aadharPhotoBack', 'food/delivery/aadhar'],
        ['panPhoto', 'food/delivery/pan'],
        ['panPhotoBack', 'food/delivery/pan'],
        ['drivingLicensePhoto', 'food/delivery/license'],
        ['drivingLicensePhotoBack', 'food/delivery/license'],
        ['bankPassbookPhoto', 'food/delivery/bank'],
    ].filter(([field]) => files?.[field]?.[0]);
    const uploaded = await Promise.all(
        uploadPlan.map(([field, folder]) => uploadImageBuffer(files[field][0].buffer, folder)),
    );
    const images = {};
    uploadPlan.forEach(([field], index) => {
        images[field] = uploaded[index];
    });

    const partner = await FoodDeliveryPartner.create({
        name,
        phone,
        email: email && String(email).trim() ? String(email).trim() : undefined,
        countryCode,
        address,
        city,
        state,
        zoneId: zoneId && mongoose.Types.ObjectId.isValid(zoneId) ? zoneId : null,
        zoneName: zoneName ? String(zoneName).trim() : '',
        vehicleType,
        vehicleName,
        // Blank must be stored as "missing": vehicleNumber is unique+sparse, so "" would collide between riders (e.g. cycle riders).
        vehicleNumber: vehicleNumber && String(vehicleNumber).trim() ? String(vehicleNumber).trim() : undefined,
        drivingLicenseNumber,
        panNumber,
        aadharNumber,
        status: 'pending',
        ...images
    });

    // Update FCM token if provided
    if (fcmToken) {
        if (platform === 'mobile') {
            partner.fcmTokenMobile = [fcmToken];
        } else {
            partner.fcmTokens = [fcmToken];
        }
    }

    // Ensure referralCode exists for sharing.
    if (!partner.referralCode) {
        partner.referralCode = String(partner._id);
    }

    // Store referredBy (no credit here; credit happens on admin approval).
    if (refRaw && mongoose.Types.ObjectId.isValid(refRaw) && String(refRaw) !== String(partner._id)) {
        const referrer = await FoodDeliveryPartner.findById(refRaw).select('_id').lean();
        if (referrer) {
            partner.referredBy = referrer._id;
        }
    }

    await partner.save();

    try {
        emitToAdmins('new_registration_alert', {
            id: String(partner._id),
            type: 'delivery_partner',
            role: 'delivery_partner',
            title: 'New Food Delivery Partner Registered',
            name: partner.name || 'Delivery Partner',
            phone: partner.phone || '',
            createdAt: new Date().toISOString()
        });

        const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
        void notifyAdminsSafely({
            title: 'New Delivery Partner Registration 🚲',
            body: `A new delivery partner "${partner.name}" has signed up and is pending approval.`,
            data: {
                type: 'new_registration',
                subType: 'delivery_partner',
                id: String(partner._id)
            }
        });
    } catch (e) {
        // eslint-disable-next-line no-console
        console.error('Failed to notify admins of new delivery partner registration:', e);
    }

    return partner.toObject();
};

export const updateDeliveryPartnerProfile = async (userId, payload, files) => {
    const partner = await FoodDeliveryPartner.findById(userId);
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }

    const {
        name, countryCode, address, city, state,
        vehicleType, vehicleName, vehicleNumber, drivingLicenseNumber, panNumber, aadharNumber,
        fcmToken, platform
    } = payload;

    if (name) partner.name = name;
    if (countryCode !== undefined) partner.countryCode = countryCode;
    if (address !== undefined) partner.address = address;
    if (city !== undefined) partner.city = city;
    if (state !== undefined) partner.state = state;
    if (vehicleType !== undefined) partner.vehicleType = vehicleType;
    if (vehicleName !== undefined) partner.vehicleName = vehicleName;
    if (vehicleNumber !== undefined) partner.vehicleNumber = String(vehicleNumber || "").trim() || undefined;
    if (drivingLicenseNumber !== undefined) partner.drivingLicenseNumber = drivingLicenseNumber;

    if (fcmToken) {
        if (platform === 'mobile') {
            if (!partner.fcmTokenMobile) partner.fcmTokenMobile = [];
            if (!partner.fcmTokenMobile.includes(fcmToken)) {
                partner.fcmTokenMobile.push(fcmToken);
            }
        } else {
            if (!partner.fcmTokens) partner.fcmTokens = [];
            if (!partner.fcmTokens.includes(fcmToken)) {
                partner.fcmTokens.push(fcmToken);
            }
        }
    }

    let updatedDocsRequiringReapproval = false;

    if (files?.profilePhoto?.[0]) {
        partner.profilePhoto = await uploadImageBuffer(files.profilePhoto[0].buffer, 'food/delivery/profile');
    }

    await partner.save();
    return {
        partner: partner.toObject(),
        requiresReapproval: false
    };
};

export const updateDeliveryPartnerDetails = async (userId, payload) => {
    const partner = await FoodDeliveryPartner.findById(userId);
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }

    const vehicle = payload?.vehicle;
    if (vehicle && typeof vehicle === 'object') {
        if (vehicle.number !== undefined) partner.vehicleNumber = String(vehicle.number || '').trim() || undefined;
        if (vehicle.type !== undefined) partner.vehicleType = String(vehicle.type || '').trim();
        if (vehicle.brand !== undefined) partner.vehicleName = String(vehicle.brand || '').trim();
        if (vehicle.model !== undefined) partner.vehicleName = String(vehicle.model || '').trim();
    }

    if (payload?.profilePhoto !== undefined) {
        partner.profilePhoto = payload.profilePhoto ? String(payload.profilePhoto).trim() : '';
    }

    await partner.save();
    return partner.toObject();
};

export const updateDeliveryPartnerProfilePhotoBase64 = async (userId, payload) => {
    const partner = await FoodDeliveryPartner.findById(userId);
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }
    const base64 = payload?.base64;
    const mimeType = payload?.mimeType || 'image/jpeg';
    if (!base64 || typeof base64 !== 'string') {
        throw new ValidationError('base64 is required');
    }
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer || !buffer.length) {
        throw new ValidationError('Invalid base64 image');
    }
    if (buffer.length > 8 * 1024 * 1024) {
        throw new ValidationError('Image too large (max 8MB)');
    }
    // uploadImageBuffer expects raw bytes; mimeType is ignored by current implementation, but buffer is valid.
    partner.profilePhoto = await uploadImageBuffer(buffer, 'food/delivery/profile');
    await partner.save();
    return partner.toObject();
};

export const updateDeliveryPartnerBankDetails = async (userId, payload, files) => {
    const partner = await FoodDeliveryPartner.findById(userId);
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }

    // Handle both nested JSON and flat FormData from multer
    let bankDetails = payload?.documents?.bankDetails;
    let panDetails = payload?.documents?.pan;

    // Multer flattens FormData keys like 'documents[bankDetails][accountNumber]'
    if (!bankDetails && payload) {
        const b = {};
        if (payload['documents[bankDetails][accountHolderName]'] !== undefined) b.accountHolderName = payload['documents[bankDetails][accountHolderName]'];
        if (payload['documents[bankDetails][accountNumber]'] !== undefined) b.accountNumber = payload['documents[bankDetails][accountNumber]'];
        if (payload['documents[bankDetails][ifscCode]'] !== undefined) b.ifscCode = payload['documents[bankDetails][ifscCode]'];
        if (payload['documents[bankDetails][bankName]'] !== undefined) b.bankName = payload['documents[bankDetails][bankName]'];
        if (payload['documents[bankDetails][upiId]'] !== undefined) b.upiId = payload['documents[bankDetails][upiId]'];
        if (Object.keys(b).length > 0) bankDetails = b;
    }

    if (!panDetails && payload?.['documents[pan][number]'] !== undefined) {
        panDetails = { number: payload['documents[pan][number]'] };
    }

    if (bankDetails) {
        const b = bankDetails;
        if (b.accountHolderName !== undefined) partner.bankAccountHolderName = b.accountHolderName ? String(b.accountHolderName).trim() : '';
        if (b.accountNumber !== undefined) partner.bankAccountNumber = b.accountNumber ? String(b.accountNumber).trim() : '';
        if (b.ifscCode !== undefined) partner.bankIfscCode = b.ifscCode ? String(b.ifscCode).trim().toUpperCase() : '';
        if (b.bankName !== undefined) partner.bankName = b.bankName ? String(b.bankName).trim() : '';
        if (b.upiId !== undefined) partner.upiId = b.upiId ? String(b.upiId).trim() : '';
    }

    if (panDetails?.number !== undefined) {
        partner.panNumber = panDetails.number ? String(panDetails.number).trim().toUpperCase() : '';
    }

    if (files?.upiQrCode?.[0]) {
        partner.upiQrCode = await uploadImageBuffer(files.upiQrCode[0].buffer, 'food/delivery/upi');
    }

    await partner.save();

    // Safety check: prove the account/UPI belongs to this partner (bank-registered name must match their name).
    if (bankDetails) {
        await verifyPayoutAccount({
            Model: FoodDeliveryPartner,
            docId: partner._id,
            ownerType: 'delivery',
            identityNames: [partner.name],
            phone: partner.phone,
            input: { accountNumber: partner.bankAccountNumber, ifsc: partner.bankIfscCode, upiId: partner.upiId },
        });
        const fresh = await FoodDeliveryPartner.findById(partner._id).lean();
        if (fresh) return fresh;
    }
    return partner.toObject();
};

/** Re-runs the ownership check on the bank/UPI details already saved (e.g. accounts added before verification existed). */
export const reverifyDeliveryPartnerBankDetails = async (userId) => {
    const partner = await FoodDeliveryPartner.findById(userId).lean();
    if (!partner) throw new ValidationError('Delivery partner not found');
    if (!partner.bankAccountNumber && !partner.upiId) {
        throw new ValidationError('Please add your bank details first');
    }
    await verifyPayoutAccount({
        Model: FoodDeliveryPartner,
        docId: partner._id,
        ownerType: 'delivery',
        identityNames: [partner.name],
        phone: partner.phone,
        input: { accountNumber: partner.bankAccountNumber, ifsc: partner.bankIfscCode, upiId: partner.upiId },
    });
    return FoodDeliveryPartner.findById(userId).lean();
};

function generateTicketId() {
    const n = Date.now().toString(36).slice(-6).toUpperCase();
    const r = Math.random().toString(36).slice(2, 6).toUpperCase();
    return `TKT-${n}${r}`;
}

export const listSupportTicketsByPartner = async (deliveryPartnerId) => {
    const list = await DeliverySupportTicket.find({ deliveryPartnerId })
        .sort({ createdAt: -1 })
        .lean();
    return list;
};

export const createSupportTicket = async (deliveryPartnerId, payload) => {
    const { subject, description, category = 'other', priority = 'medium' } = payload;
    if (!subject || !description || subject.trim().length < 3) {
        throw new ValidationError('Subject is required (min 3 characters)');
    }
    if (description.trim().length < 10) {
        throw new ValidationError('Description must be at least 10 characters');
    }
    let ticketId = generateTicketId();
    let exists = await DeliverySupportTicket.findOne({ ticketId }).lean();
    while (exists) {
        ticketId = generateTicketId();
        exists = await DeliverySupportTicket.findOne({ ticketId }).lean();
    }
    const ticket = await DeliverySupportTicket.create({
        deliveryPartnerId,
        ticketId,
        subject: subject.trim(),
        description: description.trim(),
        category: ['payment', 'account', 'technical', 'order', 'other'].includes(category) ? category : 'other',
        priority: ['low', 'medium', 'high', 'urgent'].includes(priority) ? priority : 'medium',
        status: 'open'
    });
    return ticket.toObject();
};

export const getSupportTicketByIdAndPartner = async (ticketId, deliveryPartnerId) => {
    const ticket = await DeliverySupportTicket.findOne({
        _id: ticketId,
        deliveryPartnerId
    }).lean();
    return ticket;
};

export const updateDeliveryAvailability = async (userId, payload) => {
    let partner = await FoodDeliveryPartner.findById(userId);
    if (!partner && mongoose.Types.ObjectId.isValid(userId)) {
        partner = await FoodDeliveryPartner.findOne({ userId: new mongoose.Types.ObjectId(userId) });
    }
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }
    const { status, latitude, longitude, selfieImageUrl, forceBypassForDev, heading, speed, accuracy, orderId } = payload || {};
    let validStatus = 'offline';
    if (status === 'online' || status === true) validStatus = 'online';
    else if (status === 'offline' || status === false) validStatus = 'offline';

    const numLat = Number(latitude);
    const numLng = Number(longitude);
    const hasValidCoords =
        Number.isFinite(numLat) &&
        Number.isFinite(numLng) &&
        numLat >= -90 &&
        numLat <= 90 &&
        numLng >= -180 &&
        numLng <= 180;

    // Look up active order early so background location heartbeats while delivering an order
    // are never blocked by gig-window or selfie checks (even if shift ended mid-delivery).
    let activeOrderForPing = null;
    if (validStatus === 'online' && hasValidCoords) {
        const activeOrderQuery = {
            'dispatch.deliveryPartnerId': partner._id,
            orderStatus: {
                $in: ['confirmed', 'preparing', 'ready_for_pickup', 'reached_pickup', 'picked_up', 'reached_drop']
            },
        };
        if (orderId) {
            if (mongoose.Types.ObjectId.isValid(String(orderId))) {
                activeOrderQuery._id = new mongoose.Types.ObjectId(String(orderId));
            } else {
                activeOrderQuery.orderId = String(orderId);
            }
        }
        activeOrderForPing = await FoodOrder.findOne(activeOrderQuery)
            .select('_id orderId userId restaurantId')
            .sort({ createdAt: -1 })
            .lean();
    }

    const isAlreadyOnlineLocationPing =
        validStatus === 'online' &&
        hasValidCoords &&
        (partner.availabilityStatus === 'online' || Boolean(activeOrderForPing));

    const todayKey = new Date().toISOString().slice(0, 10);

    if (validStatus === 'online') {
        if (partner.status === 'on_hold') {
            const err = new ValidationError('Your account is on hold. You cannot go online or receive orders until it is released.');
            err.code = 'ACCOUNT_ON_HOLD';
            throw err;
        }
        if (!isAlreadyOnlineLocationPing) {
            // COD cash limit: must deposit (and be admin-verified) before going online again.
            const { assertCashLimitNotBreached } = await import('./deliveryCashLimit.service.js');
            await assertCashLimitNotBreached(partner._id);
        }
    }

    if (validStatus === 'online' && !forceBypassForDev && !isAlreadyOnlineLocationPing) {
        // Step 0: Enforce GPS Location Check (Must have valid GPS coordinates to go online)
        if (!hasValidCoords) {
            const err = new ValidationError('GPS location is required to go online. Please turn on your GPS/Location and try again.');
            err.code = 'GPS_REQUIRED';
            throw err;
        }

        // Step 1: Enforce Active Gig Check (Online status allowed 15-30 mins before gig start)
        const { getActiveGigForPartner, getUpcomingGigLoginDetails } = await import('./gig.service.js');
        const activeGig = await getActiveGigForPartner(partner._id);

        if (!activeGig) {
            const upcomingInfo = await getUpcomingGigLoginDetails(partner._id);
            if (upcomingInfo) {
                const startTimeStr = upcomingInfo.startTime || 'scheduled time';
                const err = new ValidationError(
                    `Your shift starts at ${startTimeStr}. You can go online only 30 minutes before the shift starts.`
                );
                err.code = 'GIG_LOGIN_TOO_EARLY';
                err.details = {
                    startTime: startTimeStr,
                    minutesUntilStart: upcomingInfo.minutesUntilStart,
                    minutesUntilAllowed: upcomingInfo.minutesUntilAllowed,
                    allowedTimeMs: upcomingInfo.allowedTimeMs
                };
                throw err;
            }
            const err = new ValidationError("You have no active gig right now. Book a gig first to go online.");
            err.code = 'NO_ACTIVE_GIG';
            throw err;
        }

        // Step 2: Enforce Verified Selfie Check for Today
        const onlineSelfie = partner.onlineSelfie || {};
        const isVerifiedToday =
            onlineSelfie.forDate === todayKey &&
            onlineSelfie.imageUrl &&
            onlineSelfie.verifiedStatus === 'verified';

        if (!isVerifiedToday && !String(selfieImageUrl || '').trim()) {
            const err = new ValidationError('Selfie verification is required before going online today.');
            err.code = 'SELFIE_REQUIRED';
            throw err;
        }

        // Re-sending the selfie we already hold must not refresh its timestamps (it would never expire).
        if (String(selfieImageUrl || '').trim() && String(selfieImageUrl).trim() !== String(onlineSelfie.imageUrl || '')) {
            partner.onlineSelfie = {
                ...(onlineSelfie || {}),
                imageUrl: selfieImageUrl.trim(),
                capturedAt: new Date(),
                uploadedAt: new Date(),
                forDate: todayKey,
                verifiedStatus: 'verified'
            };
        }

        // Step 3: Mark gig booking status to completed
        const { FoodGigBooking } = await import('../models/foodGigBooking.model.js');
        await FoodGigBooking.updateOne(
            { gigId: activeGig._id, deliveryPartnerId: partner._id, status: 'booked' },
            { $set: { status: 'completed', completedAt: new Date() } }
        );
    }

    if (validStatus === 'offline') {
        // Guard 1: Active Order Running Check
        const { FoodOrder } = await import('../../orders/models/order.model.js');
        const activeRunningOrder = await FoodOrder.findOne({
            'dispatch.deliveryPartnerId': partner._id,
            orderStatus: {
                $in: ['confirmed', 'preparing', 'ready_for_pickup', 'reached_pickup', 'picked_up', 'reached_drop']
            }
        }).select('orderId _id order_id').lean();

        if (activeRunningOrder) {
            const displayId = activeRunningOrder.order_id || activeRunningOrder.orderId || activeRunningOrder._id;
            const err = new ValidationError(
                `You cannot go offline while you have an active order (#${displayId}) in progress.`
            );
            err.code = 'ACTIVE_ORDER_IN_PROGRESS';
            throw err;
        }

        // Guard 2: Active Scheduled Gig Shift Emergency Admin Approval Check
        const { getActiveGigForPartner } = await import('./gig.service.js');
        const activeGig = await getActiveGigForPartner(partner._id);

        if (activeGig && !partner.emergencyOfflineApproved && !forceBypassForDev) {
            const err = new ValidationError(
                'You are currently working an active gig shift. You can only go offline during an active shift in an emergency situation with Admin approval.'
            );
            err.code = 'EMERGENCY_OFFLINE_REQUIRED';
            err.canRequestEmergency = true;
            throw err;
        }

        // Reset emergency offline approval flag after successfully turning offline
        if (partner.emergencyOfflineApproved) {
            partner.emergencyOfflineApproved = false;
        }
    }

    partner.availabilityStatus = validStatus;
    if (hasValidCoords) {
        partner.lastLocation = {
            type: 'Point',
            coordinates: [numLng, numLat]
        };
        partner.lastLat = numLat;
        partner.lastLng = numLng;
        partner.lastLocationAt = new Date();
    } else if (validStatus === 'online') {
        partner.lastLocationAt = new Date();
    }
    await partner.save();

    if (validStatus === 'online' && hasValidCoords) {
        try {
            if (activeOrderForPing) {
                const { syncRiderTrackingUpdate } = await import('../../orders/services/riderTrackingSync.service.js');
                await syncRiderTrackingUpdate({
                    deliveryPartnerId: partner._id,
                    orderId: activeOrderForPing.orderId || activeOrderForPing._id,
                    trackingIds: [activeOrderForPing.orderId, String(activeOrderForPing._id)].filter(Boolean),
                    userId: activeOrderForPing.userId || null,
                    restaurantId: activeOrderForPing.restaurantId || null,
                    lat: numLat,
                    lng: numLng,
                    heading,
                    speed,
                    accuracy,
                });
            }
        } catch (trackErr) {
            logger.warn(`Background location tracking sync skipped: ${trackErr.message}`);
        }
    }

    return {
        availabilityStatus: partner.availabilityStatus,
        onlineSelfie: partner.onlineSelfie || {}
    };
};

// ----- Delivery partner wallet (Pocket / requests page) -----
export const getDeliveryPartnerWallet = async (deliveryPartnerId) => {
    if (!deliveryPartnerId || !mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        throw new ValidationError('Delivery partner not found');
    }
    const partner = await FoodDeliveryPartner.findById(deliveryPartnerId).lean();
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }

    const cashLimitSettings = await getDeliveryCashLimitSettings();
    const { getCodCashLimit } = await import('./deliveryCashLimit.service.js');
    const totalCashLimit = await getCodCashLimit();
    const deliveryWithdrawalLimit = Number(cashLimitSettings.deliveryWithdrawalLimit) || 100;

    const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);

    // Earnings paid to rider through completed deliveries
    const [earningsAgg, cashAgg, cashDepositsAgg] = await Promise.all([
        FoodOrder.aggregate([
            {
                $match: {
                    'dispatch.deliveryPartnerId': partnerId,
                    orderStatus: { $in: ['delivered', 'returned_to_restaurant'] },
                }
            },
            {
                $group: {
                    _id: null,
                    totalEarned: { $sum: { $ifNull: ['$riderEarning', '$pricing.deliveryFee'] } }
                }
            }
        ]),
        FoodOrder.aggregate([
            {
                $match: {
                    'dispatch.deliveryPartnerId': partnerId,
                    orderStatus: 'delivered',
                    'payment.method': 'cash'
                }
            },
            {
                $group: {
                    _id: null,
                    cashCollected: { $sum: { $ifNull: ['$pricing.total', '$totalAmount', 0] } }
                }
            }
        ]),
        FoodDeliveryCashDeposit.aggregate([
            {
                $match: {
                    deliveryPartnerId: partnerId,
                    status: 'Completed'
                }
            },
            {
                $group: {
                    _id: null,
                    depositedCash: { $sum: { $ifNull: ['$amount', 0] } }
                }
            }
        ])
    ]);

    const totalEarned = Number(earningsAgg?.[0]?.totalEarned) || 0;
    const grossCashCollected = Number(cashAgg?.[0]?.cashCollected) || 0;
    const totalDepositedCash = Number(cashDepositsAgg?.[0]?.depositedCash) || 0;
    const cashInHand = Math.max(0, grossCashCollected - totalDepositedCash);

    // Admin-set delivery bonuses / earning addons
    const bonusAgg = await DeliveryBonusTransaction.aggregate([
        { $match: { deliveryPartnerId: partnerId } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const totalBonus = bonusAgg?.[0] ? Number(bonusAgg[0].total) : 0;

    // Keep transactions list reasonably small (UI only needs recent data for charts)
    const [paymentTxList, bonusTxList] = await Promise.all([
        FoodOrder.find({
            'dispatch.deliveryPartnerId': partnerId,
            orderStatus: { $in: ['delivered', 'returned_to_restaurant'] },
        })
            .sort({ 'deliveryState.deliveredAt': -1, createdAt: -1 })
            .select('orderId riderEarning payment orderStatus deliveryState createdAt deliveryState.deliveredAt')
            .limit(2000)
            .lean(),
        DeliveryBonusTransaction.find({ deliveryPartnerId: partnerId })
            .sort({ createdAt: -1 })
            .limit(1000)
            .lean(),
    ]);

    const paymentTransactions = (paymentTxList || []).map((o) => {
        const deliveredAt = o?.deliveryState?.deliveredAt || o?.deliveredAt || null;
        const date = deliveredAt || o?.createdAt || new Date();
        return {
            _id: o._id,
            type: 'payment',
            amount: Number(o.riderEarning) || Number(o?.pricing?.deliveryFee) || 0,
            status: 'Completed',
            date,
            createdAt: date,
            orderId: o.orderId || String(o._id),
            paymentMethod: o?.payment?.method || '',
            metadata: { orderId: o.orderId || String(o._id) },
            description: o?.orderStatus === 'returned_to_restaurant' ? 'Earning for order returned to restaurant' : (o?.payment?.method === 'cash' ? 'COD delivery earning' : 'Online delivery earning')
        };
    });

    // Frontend weekly earnings expects bonus transactions as `earning_addon`.
    const bonusTransactions = (bonusTxList || []).map((t) => ({
        _id: t._id,
        type: 'earning_addon',
        amount: Number(t.amount) || 0,
        status: 'Completed',
        date: t.createdAt,
        createdAt: t.createdAt,
        metadata: { reference: t.reference || '' },
        description: t.reference ? `Bonus - ${t.reference}` : 'Bonus'
    }));

    const penaltyDeductions = await getAppliedPenaltyDeductions(partnerId);
    const totalPenalties = penaltyDeductions.total;

    const totalWithdrawn = 0;
    const totalBalance = totalEarned + totalBonus - totalPenalties;
    const availableCashLimit = Math.max(0, totalCashLimit - cashInHand);

    return {
        totalBalance,
        pocketBalance: totalBalance,
        cashInHand,
        totalWithdrawn,
        totalEarned,
        totalPenalties,
        totalCashLimit,
        availableCashLimit,
        deliveryWithdrawalLimit,
        transactions: [...paymentTransactions, ...bonusTransactions, ...penaltyDeductions.items].sort((a, b) => {
            const ad = a?.date ? new Date(a.date).getTime() : 0;
            const bd = b?.date ? new Date(b.date).getTime() : 0;
            return bd - ad;
        }),
        joiningBonusClaimed: false,
        joiningBonusAmount: 0
    };
};

/**
 * Admin-approved penalties already cut from this rider's wallet (status applied + walletDebited).
 * Returned as statement rows so the app can show exactly where money was deducted.
 */
const getAppliedPenaltyDeductions = async (partnerId, range = null) => {
    const match = {
        partyType: 'DELIVERY_PARTNER',
        partyId: partnerId,
        stage: 'penalty',
        status: 'applied',
        walletDebited: true,
    };
    if (range) match.walletDebitedAt = { $gte: range.start, $lte: range.end };
    const rows = await FoodPenaltyLedger.find(match)
        .sort({ walletDebitedAt: -1 })
        .limit(1000)
        .select('violationType orderId amount walletDebitedAmount walletDebitedAt delayMinutes')
        .lean();
    const items = rows.map((r) => {
        const label = String(r.violationType || 'penalty').replace(/_/g, ' ').toLowerCase();
        const amount = Number(r.walletDebitedAmount) || Number(r.amount) || 0;
        const when = r.walletDebitedAt || new Date();
        const orderRef = r.orderId ? String(r.orderId) : '';
        return {
            _id: r._id,
            type: 'penalty',
            amount,
            status: 'Completed',
            date: when,
            createdAt: when,
            orderId: orderRef,
            metadata: { orderId: orderRef, violationType: r.violationType },
            description: `Penalty deducted: ${label}${r.delayMinutes ? ` (${r.delayMinutes} min late)` : ''}${orderRef ? `, order ${orderRef.slice(-6)}` : ''}`,
        };
    });
    const total = items.reduce((sum, i) => sum + i.amount, 0);
    return { items, total };
};

// ----- Delivery partner earnings summary (Pocket / requests page) -----
export const getDeliveryPartnerEarnings = async (deliveryPartnerId, query = {}) => {
    if (!deliveryPartnerId || !mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        throw new ValidationError('Delivery partner not found');
    }
    const period = String(query.period || 'week').toLowerCase();
    const date = query.date ? new Date(query.date) : new Date();
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);

    const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);

    let range = null;
    if (period === 'today') {
        range = { start: toStartOfDay(date), end: toEndOfDay(date) };
    } else if (period === 'week') {
        range = getWeekRange(date);
    } else if (period === 'month') {
        range = getMonthRange(date);
    } else if (period === 'all') {
        range = null;
    } else {
        // fallback to week
        range = getWeekRange(date);
    }

    const match = {
        'dispatch.deliveryPartnerId': partnerId,
        orderStatus: { $in: ['delivered', 'returned_to_restaurant'] },
    };
    if (range) {
        match['deliveryState.deliveredAt'] = { $gte: range.start, $lte: range.end };
    }

    const [totalOrders, agg] = await Promise.all([
        FoodOrder.countDocuments(match),
        FoodOrder.aggregate([
            { $match: match },
            {
                $group: {
                    _id: null,
                    totalEarnings: { $sum: { $ifNull: ['$riderEarning', '$pricing.deliveryFee'] } }
                }
            }
        ])
    ]);

    const grossEarnings = Number(agg?.[0]?.totalEarnings) || 0;
    // Admin-approved penalties cut in this period come off the earnings shown to the rider.
    const penaltyDeductions = await getAppliedPenaltyDeductions(partnerId, range);
    const penaltyDeducted = penaltyDeductions.total;
    const totalEarnings = grossEarnings - penaltyDeducted;

    // Frontend only strongly relies on totalEarnings + totalOrders.
    const summary = {
        totalEarnings,
        grossEarnings,
        penaltyDeducted,
        penalties: penaltyDeductions.items,
        totalOrders,
        totalHours: 0,
        totalMinutes: 0,
        orderEarning: grossEarnings,
        incentive: 0,
        otherEarnings: 0
    };

    return {
        summary,
        period,
        date: date.toISOString(),
        pagination: { page, limit, total: totalOrders }
    };
};

const normalizeStatusFilter = (status) => {
    if (!status) return null;
    const s = String(status || '').trim();
    if (!s || s.toUpperCase() === 'ALL TRIPS') return null;
    // UI uses Completed/Cancelled/Pending
    return s;
};

// Day boundaries are calculated in IST (the operating timezone) so a "day" in the
// partner's history matches the day shown on their phone regardless of server timezone.
const IST_OFFSET_MS = 330 * 60 * 1000;
const istParts = (d) => {
    const shifted = new Date(new Date(d).getTime() + IST_OFFSET_MS);
    return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth(), day: shifted.getUTCDate(), dow: shifted.getUTCDay() };
};
const istMidnightUtc = (y, m, day) => new Date(Date.UTC(y, m, day) - IST_OFFSET_MS);

const toStartOfDay = (d) => {
    const { y, m, day } = istParts(d);
    return istMidnightUtc(y, m, day);
};

const toEndOfDay = (d) => {
    const { y, m, day } = istParts(d);
    return new Date(istMidnightUtc(y, m, day + 1).getTime() - 1);
};

const getWeekRange = (anchorDate) => {
    const { y, m, day, dow } = istParts(anchorDate); // week starts Sunday
    return {
        start: istMidnightUtc(y, m, day - dow),
        end: new Date(istMidnightUtc(y, m, day - dow + 7).getTime() - 1),
    };
};

const getMonthRange = (anchorDate) => {
    const { y, m } = istParts(anchorDate);
    return {
        start: istMidnightUtc(y, m, 1),
        end: new Date(istMidnightUtc(y, m + 1, 1).getTime() - 1),
    };
};

const computeRange = (period, date) => {
    const p = String(period || 'daily').toLowerCase();
    if (p === 'all') return { start: new Date(0), end: new Date(2100, 0, 1) };
    const anchor = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    if (p === 'weekly' || p === 'week') return getWeekRange(anchor);
    if (p === 'monthly' || p === 'month') return getMonthRange(anchor);
    // daily
    return { start: toStartOfDay(anchor), end: toEndOfDay(anchor) };
};

const toTripDto = (order) => {
    const createdAt = order?.createdAt || null;
    const deliveredAt = order?.deliveryState?.deliveredAt || order?.deliveredAt || order?.completedAt || null;
    const dateForUi = deliveredAt || createdAt || order?.updatedAt || null;

    const time = dateForUi
        ? new Date(dateForUi).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })
        : '';

    const orderStatus = String(order?.orderStatus || order?.status || '').toLowerCase();
    const isDelivered = orderStatus === 'delivered' || String(order?.deliveryState?.currentPhase || '').toLowerCase() === 'delivered';
    const isCancelled = orderStatus.startsWith('cancelled') || String(order?.deliveryState?.status || '').toLowerCase().includes('cancel');

    const status = isDelivered ? 'Completed' : isCancelled ? 'Cancelled' : 'Pending';

    const restaurantName =
        order?.restaurantId?.restaurantName ||
        order?.restaurantName ||
        order?.restaurant?.restaurantName ||
        '';

    const paymentMethod = order?.payment?.method || order?.paymentMethod || '';
    const pricingTotal = Number(order?.pricing?.total) || Number(order?.totalAmount) || 0;

    const earningAmount = Number(order?.riderEarning ?? order?.deliveryEarning ?? 0) || 0;
    const riderBasePay = Number(order?.riderBasePay) || Number(order?.pricing?.deliveryFeeBreakdown?.basePayout) || 0;
    const riderDeliveryFeeShare = Number(order?.riderDeliveryFeeShare) || Number(order?.pricing?.riderDeliveryEarningAfterAdminCommission) || 0;
    const riderSurgePay = Number(order?.riderSurgePay) || Number(order?.pricing?.surgeAmount) || 0;
    const riderIncentivePay = Number(order?.riderIncentivePay) || Number(order?.pricing?.deliveryPartnerIncentiveAmount) || 0;
    const riderTipPay = Number(order?.pricing?.deliveryPartnerTip) || 0;
    const computedTotalPayout = Math.round((riderDeliveryFeeShare + riderSurgePay + riderIncentivePay + riderTipPay) * 100) / 100;
    const riderTotalPayout =
        Number(order?.riderTotalPayout) ||
        computedTotalPayout ||
        earningAmount;
    const codAmount = paymentMethod === 'cash' ? Number(order?.payment?.amountDue) || 0 : 0;
    const codCollectedAmount = paymentMethod === 'cash' && order?.payment?.status === 'paid' ? codAmount : 0;
    return {
        id: order?._id,
        _id: order?._id,
        orderId: order?.orderId || order?._id,
        status,
        restaurantName,
        restaurant: restaurantName,
        items: order?.items || order?.orderItems || [],
        orderItems: order?.orderItems || order?.items || [],
        paymentMethod,
        totalAmount: pricingTotal,
        orderTotal: pricingTotal,
        codAmount: codAmount,
        codCollectedAmount,
        deliveryEarning: riderTotalPayout,
        earningAmount: riderTotalPayout,
        amount: riderTotalPayout, // legacy fallback
        riderBasePay,
        riderDeliveryFeeShare,
        riderSurgePay,
        riderIncentivePay,
        riderTipPay,
        deliveryPartnerTip: riderTipPay,
        riderTotalPayout,
        createdAt: order?.createdAt,
        deliveredAt: deliveredAt,
        completedAt: deliveredAt,
        date: dateForUi,
        time
    };
};

export const getDeliveryPartnerTripHistory = async (deliveryPartnerId, query = {}) => {
    if (!deliveryPartnerId || !mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        throw new ValidationError('Delivery partner not found');
    }
    const period = query.period || 'daily';
    const date = query.date ? new Date(query.date) : new Date();
    const statusFilter = normalizeStatusFilter(query.status);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);

    const { start, end } = computeRange(period, date);

    const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
    const match = { 'dispatch.deliveryPartnerId': partnerId };

    const sf = String(statusFilter || '').toLowerCase();
    const inRange = { $gte: start, $lte: end };
    // A delivered order belongs to the day it was DELIVERED. Using updatedAt/createdAt for it
    // made an order delivered yesterday reappear on today whenever it was touched again today.
    const deliveredClause = {
        orderStatus: { $in: ['delivered', 'completed'] },
        $or: [
            { 'deliveryState.deliveredAt': inRange },
            {
                'deliveryState.deliveredAt': { $exists: false },
                $or: [{ deliveredAt: inRange }, { completedAt: inRange }, { updatedAt: inRange }],
            },
        ],
    };
    const cancelledClause = {
        orderStatus: { $regex: '^cancelled', $options: 'i' },
        $or: [{ updatedAt: inRange }, { createdAt: inRange }],
    };
    const pendingClause = {
        orderStatus: { $nin: ['delivered', 'completed'], $not: { $regex: '^cancelled', $options: 'i' } },
        $or: [{ updatedAt: inRange }, { createdAt: inRange }],
    };

    if (sf === 'completed') {
        match.$and = [deliveredClause];
    } else if (sf === 'cancelled') {
        match.$and = [cancelledClause];
    } else if (sf === 'pending') {
        match.$and = [pendingClause];
    } else {
        // ALL TRIPS
        match.$or = [deliveredClause, cancelledClause, pendingClause];
    }

    const orders = await FoodOrder.find(match)
        .populate({ path: 'restaurantId', select: 'restaurantName' })
        .sort({ 'deliveryState.deliveredAt': -1, deliveredAt: -1, createdAt: -1 })
        .limit(limit)
        .lean();

    return {
        period,
        date: (date || new Date()).toISOString(),
        range: { start: start.toISOString(), end: end.toISOString() },
        trips: (orders || []).map(toTripDto)
    };
};

export const getDeliveryPocketDetails = async (deliveryPartnerId, query = {}) => {
    if (!deliveryPartnerId || !mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        throw new ValidationError('Delivery partner not found');
    }
    const date = query.date ? new Date(query.date) : new Date();
    const { start, end } = getWeekRange(date);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 1000, 1), 2000);

    const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);

    const orders = await FoodOrder.find({
        'dispatch.deliveryPartnerId': partnerId,
        orderStatus: { $in: ['delivered', 'returned_to_restaurant'] },
        $or: [
            { 'deliveryState.deliveredAt': { $gte: start, $lte: end } },
            {
                'deliveryState.deliveredAt': { $exists: false },
                $or: [
                    { deliveredAt: { $gte: start, $lte: end } },
                    { completedAt: { $gte: start, $lte: end } },
                    { updatedAt: { $gte: start, $lte: end } }
                ]
            }
        ]
    })
        .populate({ path: 'restaurantId', select: 'restaurantName' })
        .sort({ 'deliveryState.deliveredAt': -1, deliveredAt: -1, completedAt: -1, updatedAt: -1, createdAt: -1 })
        .limit(limit)
        .lean();

    const bonusTxList = await DeliveryBonusTransaction.find({
        deliveryPartnerId: partnerId,
        createdAt: { $gte: start, $lte: end }
    })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();

    const trips = (orders || []).map(toTripDto);

    const paymentTransactions = (orders || []).map((o) => ({
        _id: o._id,
        type: 'payment',
        amount: Number(o.riderEarning) || 0,
        status: 'Completed',
        date: o?.deliveryState?.deliveredAt || o?.deliveredAt || o?.createdAt,
        createdAt: o?.deliveryState?.deliveredAt || o?.deliveredAt || o?.createdAt,
        orderId: o.orderId || String(o._id),
        metadata: { orderId: o.orderId || String(o._id) },
        description: o?.restaurantId?.restaurantName ? `Order earning - ${o.restaurantId.restaurantName}` : 'Order earning'
    }));

    const bonusTransactions = (bonusTxList || []).map((t) => ({
        _id: t._id,
        type: 'bonus',
        amount: Number(t.amount) || 0,
        status: 'Completed',
        date: t.createdAt,
        createdAt: t.createdAt,
        metadata: { reference: t.reference || '' },
        description: t.reference ? `Bonus - ${t.reference}` : 'Bonus'
    }));

    const totalEarning = paymentTransactions.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
    const totalBonus = bonusTransactions.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

    return {
        week: { start: start.toISOString(), end: end.toISOString() },
        summary: { totalEarning, totalBonus, grandTotal: totalEarning + totalBonus },
        trips,
        transactions: {
            payment: paymentTransactions,
            bonus: bonusTransactions
        }
    };
};

export const getActiveEarningAddonsForPartner = async (deliveryPartnerId) => {
    if (!deliveryPartnerId || !mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        throw new ValidationError('Delivery partner not found');
    }

    const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
    const now = new Date();

    const addons = await FoodEarningAddon.find({
        status: 'active',
        startDate: { $lte: now },
        endDate: { $gte: now }
    })
        .sort({ endDate: 1, createdAt: 1 })
        .lean();

    const liveAddons = (addons || []).filter((addon) => {
        if (!addon) return false;
        const maxRedemptions = Number(addon.maxRedemptions);
        if (!Number.isFinite(maxRedemptions) || maxRedemptions <= 0) return true;
        return Number(addon.currentRedemptions || 0) < maxRedemptions;
    });

    const offers = await Promise.all(
        liveAddons.map(async (addon) => {
            const startDate = addon.startDate ? new Date(addon.startDate) : null;
            const endDate = addon.endDate ? new Date(addon.endDate) : null;

            const baseMatch = {
                'dispatch.deliveryPartnerId': partnerId,
                orderStatus: 'delivered'
            };

            if (startDate && endDate) {
                baseMatch.$or = [
                    { 'deliveryState.deliveredAt': { $gte: startDate, $lte: endDate } },
                    { createdAt: { $gte: startDate, $lte: endDate } },
                    { updatedAt: { $gte: startDate, $lte: endDate } }
                ];
            }

            const currentOrders = await FoodOrder.countDocuments(baseMatch);
            const targetOrders = Number(addon.requiredOrders) || 0;
            const targetAmount = Number(addon.earningAmount) || 0;

            // Proportional bonus calculation: Each completed order earns (targetAmount / targetOrders)
            let currentEarnings = 0;
            if (targetOrders > 0 && targetAmount > 0) {
                const perOrderBonus = targetAmount / targetOrders;
                currentEarnings = Math.min(targetAmount, Math.round((currentOrders * perOrderBonus) * 100) / 100);
            }

            return {
                id: addon._id,
                title: addon.title || 'Earnings Guarantee',
                description: addon.description || '',
                targetAmount,
                targetOrders,
                currentOrders: Number(currentOrders) || 0,
                currentEarnings,
                startDate,
                endDate,
                validTill: endDate ? endDate.toISOString() : null,
                isLive: true
            };
        })
    );

    return {
        activeOffer: offers[0] || null,
        offers
    };
};


/**
 * Delete a delivery partner and all associated data (wallet, tickets) permanently.
 */
export const deleteDeliveryPartnerAccount = async (partnerId) => {
    // Dynamic imports
    const { DeliverySupportTicket } = await import('../models/supportTicket.model.js');
    const { FoodDeliveryWallet } = await import('../models/deliveryWallet.model.js');

    const partner = await FoodDeliveryPartner.findById(partnerId);
    if (!partner) throw new ValidationError('Delivery partner not found');

    // Remove associated documents
    await FoodDeliveryWallet.findOneAndDelete({ deliveryPartnerId: partnerId });
    await DeliverySupportTicket.deleteMany({ deliveryPartnerId: partnerId });

    // Remove Partner
    await FoodDeliveryPartner.findByIdAndDelete(partnerId);

    return { success: true };
};

export const getDeliveryPartnerReviews = async (deliveryPartnerId) => {
    if (!deliveryPartnerId || !mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        throw new ValidationError('Delivery partner not found');
    }

    const partner = await FoodDeliveryPartner.findById(deliveryPartnerId).select('rating totalRatings name').lean();
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }

    const { FoodReview } = await import('../../orders/models/foodReview.model.js');
    const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);

    // Fetch from FoodReview collection
    const reviewDocs = await FoodReview.find({ deliveryPartnerId: partnerId })
        .populate('userId', 'name profileImage avatar')
        .populate('orderId', 'orderId order_id')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();

    let reviews = reviewDocs.map((doc) => ({
        _id: doc._id,
        rating: doc.rating,
        comment: doc.comment || '',
        customerName: doc.userId?.name || 'Customer',
        orderId: doc.orderId?.order_id || doc.orderId?.orderId || doc.orderId?._id || 'N/A',
        createdAt: doc.createdAt
    }));

    // If FoodReview table has no docs yet for this partner, fallback to historical FoodOrder.ratings.deliveryPartner
    if (reviews.length === 0) {
        const orderDocs = await FoodOrder.find({
            'dispatch.deliveryPartnerId': partnerId,
            'ratings.deliveryPartner.rating': { $exists: true, $ne: null }
        })
            .populate('userId', 'name profileImage avatar')
            .select('orderId order_id ratings.deliveryPartner createdAt')
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();

        reviews = orderDocs.map((o) => ({
            _id: o._id,
            rating: o.ratings?.deliveryPartner?.rating || 0,
            comment: o.ratings?.deliveryPartner?.comment || '',
            customerName: o.userId?.name || 'Customer',
            orderId: o.order_id || o.orderId || o._id,
            createdAt: o.ratings?.deliveryPartner?.ratedAt || o.createdAt
        }));
    }

    const overallRating = Number(partner.rating || 0);
    const totalRatings = Number(partner.totalRatings || reviews.length || 0);

    return {
        rating: overallRating,
        totalRatings: totalRatings,
        reviews
    };
};

/**
 * Request emergency offline permission during an active gig shift
 */
export const requestEmergencyOffline = async (partnerId, reason) => {
    const partner = await FoodDeliveryPartner.findById(partnerId);
    if (!partner) throw new ValidationError('Delivery partner not found');

    if (!reason || !String(reason).trim()) {
        throw new ValidationError('Emergency reason is required');
    }

    partner.emergencyOfflineRequest = {
        status: 'pending',
        reason: String(reason).trim(),
        requestedAt: new Date()
    };
    await partner.save();

    return {
        success: true,
        message: 'Emergency offline request submitted to Admin successfully',
        emergencyOfflineRequest: partner.emergencyOfflineRequest
    };
};

/**
 * Get emergency offline request status for delivery partner
 */
export const getEmergencyOfflineStatus = async (partnerId) => {
    const partner = await FoodDeliveryPartner.findById(partnerId).select('emergencyOfflineRequest emergencyOfflineApproved availabilityStatus').lean();
    if (!partner) throw new ValidationError('Delivery partner not found');

    return {
        emergencyOfflineApproved: Boolean(partner.emergencyOfflineApproved),
        emergencyOfflineRequest: partner.emergencyOfflineRequest || { status: 'none' },
        availabilityStatus: partner.availabilityStatus
    };
};

/**
 * Admin approves emergency offline request
 */
export const approveEmergencyOfflineByAdmin = async (partnerId, adminId) => {
    const partner = await FoodDeliveryPartner.findById(partnerId);
    if (!partner) throw new ValidationError('Delivery partner not found');

    partner.emergencyOfflineApproved = true;
    partner.availabilityStatus = 'offline';
    partner.emergencyOfflineRequest = {
        ...(partner.emergencyOfflineRequest || {}),
        status: 'approved',
        approvedAt: new Date(),
        approvedBy: adminId || null
    };

    await partner.save();

    // Send real-time socket events so delivery partner automatically switches to offline
    try {
        const { getIO, rooms } = await import('../../../../config/socket.js');
        const io = getIO();
        if (io) {
            io.to(rooms.delivery(partner._id)).emit('delivery:status_changed', {
                availabilityStatus: 'offline'
            });
            io.to(rooms.delivery(partner._id)).emit('emergency_offline_approved', {
                availabilityStatus: 'offline',
                message: 'Your emergency offline request has been approved by Admin. You are now offline.'
            });
        }
    } catch (socketErr) {
        logger.warn(`Socket notification failed for emergency offline approval: ${socketErr.message}`);
    }

    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: String(partner._id) },
            {
                title: 'Emergency Offline Approved 🛑',
                body: 'Your request to go offline has been approved by Admin. You are now offline.',
                data: {
                    type: 'emergency_offline_approved',
                    partnerId: String(partner._id)
                }
            }
        );
    } catch (pushErr) {
        logger.warn(`Push notification failed for emergency offline approval: ${pushErr.message}`);
    }

    return {
        success: true,
        message: 'Emergency offline request approved by Admin',
        partnerId: partner._id
    };
};


