import mongoose from 'mongoose';
import { invalidateCategoryCache } from '../../restaurant/services/restaurantCategory.service.js';
import { ValidationError, ForbiddenError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';
import { isSuperAdminLike, normalizeObjectIdList } from '../../../../core/admin/adminHierarchy.service.js';
import { FoodRestaurant, RESTAURANT_BANNED_REASON, RESTAURANT_BLOCKED_MESSAGE } from '../../restaurant/models/restaurant.model.js';
import { FoodRestaurantChangeRequest } from '../../restaurant/models/restaurantChangeRequest.model.js';
import { FoodDeliveryPartner } from '../../delivery/models/deliveryPartner.model.js';
import { DeliverySupportTicket } from '../../delivery/models/supportTicket.model.js';
import { FoodZone } from '../models/zone.model.js';
import { isValidTimeString, withOrderingState } from '../../utils/zoneOrderingSchedule.js';
import { FoodCategory, categorySectionFilter, normalizeCategorySection } from '../models/category.model.js';
import { FoodItem } from '../models/food.model.js';
import { FoodOffer } from '../models/offer.model.js';
import { FoodOfferUsage } from '../models/offerUsage.model.js';
import { DeliveryBonusTransaction } from '../models/deliveryBonusTransaction.model.js';
import { FoodEarningAddon } from '../models/earningAddon.model.js';
import { FoodEarningAddonHistory } from '../models/earningAddonHistory.model.js';
import { FoodRestaurantCommission } from '../models/restaurantCommission.model.js';
import { auditLegacyCommissionChange } from './commissionLeague.service.js';
import { FoodDeliveryCommissionRule } from '../models/deliveryCommissionRule.model.js';
import { FoodDeliverySurgeZone } from '../models/deliverySurgeZone.model.js';
import { isSurgeWeatherConfigured, refreshSurgeWeather } from './surgeWeather.service.js';
import { needsWeather, resolveZoneSurge, withAutoSurgeDefaults } from '../../utils/zoneSurge.js';
import { FoodFeeSettings } from '../models/feeSettings.model.js';
import { FeedbackExperience } from '../models/feedbackExperience.model.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { FoodRefreshToken } from '../../../../core/refreshTokens/refreshToken.model.js';
import { FoodDeliveryCashLimit } from '../models/deliveryCashLimit.model.js';
import { FoodRestaurantWithdrawalSetting } from '../models/restaurantWithdrawalSetting.model.js';
import { FoodDeliveryEmergencyHelp } from '../models/deliveryEmergencyHelp.model.js';
import { FoodReferralSettings } from '../models/referralSettings.model.js';
import { FoodReferralLog } from '../models/referralLog.model.js';
import { FoodSafetyEmergencyReport } from '../models/safetyEmergencyReport.model.js';
import { FoodAddon } from '../../restaurant/models/foodAddon.model.js';
import { FoodSupportTicket } from '../../user/models/supportTicket.model.js';
import { FoodRestaurantSupportTicket } from '../../restaurant/models/supportTicket.model.js';
import { FoodOrder } from '../../orders/models/order.model.js';
import { FoodTransaction } from '../../orders/models/foodTransaction.model.js';
import { FoodRestaurantWithdrawal } from '../../restaurant/models/foodRestaurantWithdrawal.model.js';
import { FoodDeliveryWithdrawal } from '../../delivery/models/foodDeliveryWithdrawal.model.js';
import { FoodDeliveryWallet } from '../../delivery/models/deliveryWallet.model.js';
import { APPROVED_STATUSES, createPayoutForWithdrawal } from './withdrawalPayout.service.js';
import { FoodDeliveryCashDeposit } from '../../delivery/models/foodDeliveryCashDeposit.model.js';
import {
    backfillLegacyCategoryWorkflow,
    categoryAllowsFoodType,
    normalizeCategoryFoodTypeScope,
    serializeCategoryForResponse
} from '../../shared/categoryWorkflow.js';
import {
    extractRawFoodVariants,
    getFoodDisplayPrice,
    hasFoodVariants,
    normalizeFoodVariantsInput,
    serializeFoodVariants
} from './foodVariant.service.js';

const parseBooleanLike = (value, fieldName) => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes', 'y', 'on', 'active'].includes(normalized)) return true;
        if (['false', '0', 'no', 'n', 'off', 'inactive'].includes(normalized)) return false;
    }
    throw new ValidationError(`${fieldName} must be a boolean`);
};

const toFiniteNumber = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const num = typeof value === 'number' ? value : Number(String(value).trim());
    return Number.isFinite(num) ? num : null;
};

const normalizeRestaurantTime = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';

    const toHHMM = (hour, minute) => {
        const h = Number(hour);
        const m = Number(minute);
        if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
        if (h < 0 || h > 23 || m < 0 || m > 59) return '';
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    };

    const hhmm = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (hhmm) return toHHMM(hhmm[1], hhmm[2]);

    const ampm = raw.match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])$/);
    if (ampm) {
        let hour = Number(ampm[1]);
        const minute = Number(ampm[2]);
        const period = ampm[3].toUpperCase();
        if (!Number.isFinite(hour) || !Number.isFinite(minute)) return '';
        if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return '';
        if (period === 'AM') hour = hour === 12 ? 0 : hour;
        if (period === 'PM') hour = hour === 12 ? 12 : hour + 12;
        return toHHMM(hour, minute);
    }

    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
        return toHHMM(parsed.getHours(), parsed.getMinutes());
    }

    return '';
};

const timeToMinutes = (value) => {
    const normalized = normalizeRestaurantTime(value);
    if (!normalized) return null;
    const [h, m] = normalized.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return h * 60 + m;
};

const validateOpeningClosingTimes = (openingTime, closingTime) => {
    const open = timeToMinutes(openingTime);
    const close = timeToMinutes(closingTime);
    if (open === null || close === null) return;
    if (open === close) {
        throw new ValidationError('Opening time and closing time cannot be same');
    }
    if (close < open) {
        throw new ValidationError('Closing time cannot be less than opening time');
    }
};

export async function getRestaurantComplaints(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 500);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = { type: 'order' };
    if (query.status && query.status !== 'all') filter.status = query.status;
    if (query.complaintType && query.complaintType !== 'all') filter.issueType = query.complaintType;
    if (query.restaurantId && mongoose.Types.ObjectId.isValid(query.restaurantId)) {
        filter.restaurantId = new mongoose.Types.ObjectId(query.restaurantId);
    }
    if (query.search) {
        const searchRegex = { $regex: query.search, $options: 'i' };
        const restaurantIds = await FoodRestaurant.find({ restaurantName: searchRegex }).select('_id').lean();
        const userIds = await FoodUser.find({ name: searchRegex }).select('_id').lean();
        const orderIds = await FoodOrder.find({ orderId: searchRegex }).select('_id').lean();

        filter.$or = [
            { restaurantId: { $in: restaurantIds.map(r => r._id) } },
            { userId: { $in: userIds.map(u => u._id) } },
            { orderId: { $in: orderIds.map(o => o._id) } },
            { description: searchRegex },
            { issueType: searchRegex }
        ];
    }
    const fromDate = query.fromDate || query.startDate;
    const toDate = query.toDate || query.endDate;
    if (fromDate && toDate) {
        filter.createdAt = { $gte: new Date(fromDate), $lte: new Date(toDate) };
    }

    const [complaints, total] = await Promise.all([
        FoodSupportTicket.find(filter)
            .populate('userId', 'name phone profileImage')
            .populate('restaurantId', 'restaurantName profileImage area city')
            .populate('orderId', 'orderId orderStatus pricing createdAt')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        FoodSupportTicket.countDocuments(filter)
    ]);

    return { complaints, total, page, limit };
}

export async function globalSearch(query = '') {
    const term = String(query).trim();
    if (!term) return [];
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = { $regex: escaped, $options: 'i' };

    const [orders, users, restaurants, items, categories, addons] = await Promise.all([
        FoodOrder.find({
            $or: [{ orderId: regex }, { orderStatus: regex }]
        })
            .limit(5)
            .select('orderId orderStatus createdAt')
            .lean(),
        FoodUser.find({
            $or: [{ name: regex }, { email: regex }, { phone: regex }],
            role: 'USER'
        })
            .limit(5)
            .select('name email phone')
            .lean(),
        FoodRestaurant.find({
            $or: [{ restaurantName: regex }, { ownerName: regex }, { city: regex }]
        })
            .limit(5)
            .select('restaurantName city area status')
            .lean(),
        FoodItem.find({
            $or: [{ name: regex }, { description: regex }]
        })
            .limit(5)
            .select('name description price')
            .lean(),
        FoodCategory.find({ name: regex })
            .limit(3)
            .select('name image')
            .lean(),
        FoodAddon.find({ name: regex })
            .limit(3)
            .select('name price')
            .lean()
    ]);

    const results = [];

    orders.forEach(o => results.push({
        id: o._id,
        type: 'Order',
        title: `#${o.orderId}`,
        description: `Status: ${o.orderStatus}`,
        path: `/admin/food/orders/all?orderId=${o._id}`
    }));

    users.forEach(u => results.push({
        id: u._id,
        type: 'User',
        title: u.name || 'Unnamed',
        description: `${u.email || u.phone || ''}`,
        path: `/admin/food/customers?userId=${u._id}`
    }));

    restaurants.forEach(r => results.push({
        id: r._id,
        type: 'Restaurant',
        title: r.restaurantName,
        description: `${r.area || ''}, ${r.city || ''} (${r.status})`,
        path: `/admin/food/restaurants?restaurantId=${r._id}`
    }));

    items.forEach(i => results.push({
        id: i._id,
        type: 'Product',
        title: i.name,
        description: `Price: ₹${i.price}`,
        path: `/admin/food/foods?productId=${i._id}`
    }));

    categories.forEach(c => results.push({
        id: c._id,
        type: 'Category',
        title: c.name,
        description: 'Menu Category',
        path: `/admin/food/categories`
    }));

    addons.forEach(a => results.push({
        id: a._id,
        type: 'Addon',
        title: a.name,
        description: `Price: ₹${a.price}`,
        path: `/admin/food/addons`
    }));

    return results;
}

export async function updateRestaurantComplaint(id, updateData) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        throw new ValidationError('Invalid complaint ID');
    }
    const update = {};
    if (updateData.status) update.status = updateData.status;
    if (updateData.adminResponse !== undefined) update.adminResponse = updateData.adminResponse;

    const updated = await FoodSupportTicket.findByIdAndUpdate(
        id,
        { $set: update },
        { new: true }
    ).lean();

    if (!updated) throw new ValidationError('Complaint not found');
    return updated;
}

export async function getRestaurants(query = {}, adminContext = null) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;
    const status = query.status;
    const filter = {};
    if (status && ['pending', 'approved', 'rejected'].includes(status)) {
        filter.status = status;
    }

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return { restaurants: [], total: 0, page, limit };
        }
        if (query.zoneId && mongoose.Types.ObjectId.isValid(query.zoneId)) {
            const reqZoneIdStr = String(query.zoneId).trim();
            if (!rawZoneIds.map(String).includes(reqZoneIdStr)) {
                return { restaurants: [], total: 0, page, limit };
            }
            filter.zoneId = new mongoose.Types.ObjectId(reqZoneIdStr);
        } else {
            filter.zoneId = { $in: zoneObjectIds };
        }
    } else if (query.zoneId && mongoose.Types.ObjectId.isValid(query.zoneId)) {
        filter.zoneId = new mongoose.Types.ObjectId(query.zoneId);
    }
    const [restaurants, total] = await Promise.all([
        FoodRestaurant.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select('restaurantName slug location area city status ownerName ownerPhone zoneId zoneFeaturedRank profileImage coverImages menuImages isRestaurant isSponsored isDemo codEnabled codMaxOrderAmount rejectionReason')
            .populate('zoneId', 'name zoneName')
            .lean(),
        FoodRestaurant.countDocuments(filter)
    ]);
    return { restaurants, total, page, limit };
}

const applyZoneFeaturedRanks = async (zoneObjectId, orderedIds) => {
    const top10Ids = orderedIds.slice(0, 10);
    const top10ObjectIds = top10Ids.map((id) => new mongoose.Types.ObjectId(id));

    const updates = top10Ids.map((id, index) =>
        FoodRestaurant.updateOne(
            { _id: id, zoneId: zoneObjectId },
            { $set: { zoneFeaturedRank: index + 1 } }
        )
    );

    updates.push(
        FoodRestaurant.updateMany(
            {
                zoneId: zoneObjectId,
                zoneFeaturedRank: { $gte: 1, $lte: 10 },
                _id: { $nin: top10ObjectIds }
            },
            { $unset: { zoneFeaturedRank: 1 } }
        )
    );

    await Promise.all(updates);
};

export async function updateRestaurantZoneFeaturedRank(restaurantId, body = {}) {
    if (!restaurantId || !mongoose.Types.ObjectId.isValid(restaurantId)) {
        return { error: 'Invalid restaurant id' };
    }

    const zoneIdRaw = String(body.zoneId || '').trim();
    if (!zoneIdRaw || !mongoose.Types.ObjectId.isValid(zoneIdRaw)) {
        return { error: 'Invalid zoneId' };
    }
    const zoneObjectId = new mongoose.Types.ObjectId(zoneIdRaw);

    const target = await FoodRestaurant.findById(restaurantId).select('zoneId').lean();
    if (!target) return { error: 'Restaurant not found' };
    if (!target.zoneId || String(target.zoneId) !== String(zoneObjectId)) {
        return { error: 'Restaurant is not pinned to this zone' };
    }

    const ranked = await FoodRestaurant.find({
        zoneId: zoneObjectId,
        zoneFeaturedRank: { $gte: 1, $lte: 10 }
    })
        .select('_id zoneFeaturedRank')
        .sort({ zoneFeaturedRank: 1, _id: 1 })
        .lean();

    let orderedIds = ranked
        .filter((row) => String(row._id) !== String(restaurantId))
        .map((row) => String(row._id));

    const rankRaw = body.rank;
    if (rankRaw === null || rankRaw === '' || rankRaw === undefined) {
        await applyZoneFeaturedRanks(zoneObjectId, orderedIds);
        const restaurant = await FoodRestaurant.findById(restaurantId)
            .select('restaurantName slug location area city status ownerName ownerPhone zoneId zoneFeaturedRank profileImage coverImages menuImages isRestaurant')
            .lean();
        return { restaurant };
    }

    const newRank = parseInt(rankRaw, 10);
    if (!Number.isFinite(newRank) || newRank < 1 || newRank > 10) {
        return { error: 'Rank must be between 1 and 10' };
    }

    const insertIndex = Math.min(Math.max(newRank - 1, 0), orderedIds.length);
    orderedIds.splice(insertIndex, 0, String(restaurantId));

    await applyZoneFeaturedRanks(zoneObjectId, orderedIds);

    const restaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName slug location area city status ownerName ownerPhone zoneId zoneFeaturedRank profileImage coverImages menuImages isRestaurant')
        .lean();
    return { restaurant };
}

const CANCELLED_ORDER_STATUSES = ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'];
const PENDING_ORDER_STATUSES = ['created', 'confirmed', 'preparing', 'ready_for_pickup', 'picked_up'];

const getDateRangeByPeriod = (periodRaw) => {
    const period = String(periodRaw || 'overall').trim().toLowerCase();
    if (!period || period === 'overall' || period === 'all') return null;

    const now = new Date();
    const start = new Date(now);
    const end = new Date(now);

    if (period === 'today') {
        start.setHours(0, 0, 0, 0);
        end.setHours(23, 59, 59, 999);
        return { start, end };
    }

    if (period === 'week') {
        start.setHours(0, 0, 0, 0);
        start.setDate(start.getDate() - start.getDay());
        end.setTime(start.getTime());
        end.setDate(start.getDate() + 6);
        end.setHours(23, 59, 59, 999);
        return { start, end };
    }

    if (period === 'month') {
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
        return { start: monthStart, end: monthEnd };
    }

    if (period === 'year') {
        const yearStart = new Date(now.getFullYear(), 0, 1);
        const yearEnd = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
        return { start: yearStart, end: yearEnd };
    }

    return null;
};

const formatMonthShort = (year, monthIndex) =>
    new Date(year, monthIndex, 1).toLocaleString('en-IN', { month: 'short' });

export async function getDashboardStats(query = {}, adminContext = null) {
    const periodRange = getDateRangeByPeriod(query.period);

    let zoneObjectIdsToFilter = null;
    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return {
                orders: { total: 0, byStatus: { delivered: 0, cancelled: 0, pending: 0 } },
                revenue: { total: 0 },
                commission: { total: 0 },
                platformFee: { total: 0 },
                deliveryFee: { total: 0 },
                gst: { total: 0 },
                totalAdminEarnings: 0,
                deliveryProfit: 0,
                restaurants: { total: 0, pendingRequests: 0 },
                deliveryBoys: { total: 0, pendingRequests: 0 },
                foods: { total: 0 },
                addons: { total: 0 },
                customers: { total: 0 },
                orderStats: { pending: 0, completed: 0 },
                monthlyData: [],
                liveSignals: []
            };
        }
        if (query.zoneId && mongoose.Types.ObjectId.isValid(query.zoneId)) {
            const reqZoneIdStr = String(query.zoneId).trim();
            if (rawZoneIds.map(String).includes(reqZoneIdStr)) {
                zoneObjectIdsToFilter = [new mongoose.Types.ObjectId(reqZoneIdStr)];
            } else {
                zoneObjectIdsToFilter = zoneObjectIds;
            }
        } else {
            zoneObjectIdsToFilter = zoneObjectIds;
        }
    } else if (query.zoneId && mongoose.Types.ObjectId.isValid(query.zoneId)) {
        zoneObjectIdsToFilter = [new mongoose.Types.ObjectId(query.zoneId)];
    }

    const orderMatch = {
        $or: [
            { "payment.method": { $in: ["cash", "wallet"] } },
            { "payment.status": { $in: ["paid", "authorized", "captured", "settled", "refunded"] } },
        ],
    };
    if (periodRange) {
        orderMatch.createdAt = { $gte: periodRange.start, $lte: periodRange.end };
    }

    const restaurantMatch = {};
    if (zoneObjectIdsToFilter) {
        restaurantMatch.zoneId = { $in: zoneObjectIdsToFilter };
    }

    const zoneRestaurantIds = zoneObjectIdsToFilter
        ? await FoodRestaurant.find({ zoneId: { $in: zoneObjectIdsToFilter } }).distinct('_id')
        : null;

    if (zoneObjectIdsToFilter) {
        orderMatch.$and = orderMatch.$and || [];
        orderMatch.$and.push({
            $or: [
                { zoneId: { $in: zoneObjectIdsToFilter } },
                { restaurantId: { $in: zoneRestaurantIds || [] } }
            ]
        });
    }

    const zoneScopedRestaurantMatch = zoneObjectIdsToFilter
        ? { restaurantId: { $in: zoneRestaurantIds || [] } }
        : {};

    const [
        orderTotalsAgg,
        monthlyAgg,
        restaurantsTotal,
        restaurantsPending,
        deliveryTotal,
        deliveryPending,
        foodsTotal,
        addonsTotal,
        customersTotal,
        recentPendingRestaurants,
        recentPendingDelivery,
        recentPendingOrders,
        recentDeliveredOrders,
        recentCancelledOrders,
        recentCustomers
    ] = await Promise.all([
        FoodOrder.aggregate([
            { $match: orderMatch },
            {
                $group: {
                    _id: null,
                    totalOrders: { $sum: 1 },
                    delivered: { $sum: { $cond: [{ $eq: ['$orderStatus', 'delivered'] }, 1, 0] } },
                    cancelled: {
                        $sum: {
                            $cond: [{ $in: ['$orderStatus', CANCELLED_ORDER_STATUSES] }, 1, 0]
                        }
                    },
                    pending: {
                        $sum: {
                            $cond: [{ $in: ['$orderStatus', PENDING_ORDER_STATUSES] }, 1, 0]
                        }
                    },
                    revenueTotal: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$pricing.total', 0] }, 0]
                        }
                    },
                    commissionTotal: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$pricing.restaurantCommission', 0] }, 0]
                        }
                    },
                    platformFeeTotal: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$pricing.platformFee', 0] }, 0]
                        }
                    },
                    deliveryFeeTotal: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$pricing.deliveryFee', 0] }, 0]
                        }
                    },
                    gstTotal: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$pricing.tax', 0] }, 0]
                        }
                    },
                    adminNetProfit: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$platformProfit', 0] }, 0]
                        }
                    }
                }
            }
        ]),
        FoodOrder.aggregate([
            {
                $match: {
                    ...orderMatch,
                    createdAt: {
                        $gte: new Date(new Date().getFullYear(), new Date().getMonth() - 11, 1),
                        $lte: new Date()
                    }
                }
            },
            {
                $group: {
                    _id: {
                        year: { $year: '$createdAt' },
                        month: { $month: '$createdAt' }
                    },
                    orders: { $sum: 1 },
                    revenue: {
                        $sum: {
                            $cond: [{ $eq: ['$orderStatus', 'delivered'] }, { $ifNull: ['$pricing.total', 0] }, 0]
                        }
                    },
                    commission: {
                        $sum: {
                            $cond: [
                                { $eq: ['$orderStatus', 'delivered'] },
                                { $ifNull: ['$platformProfit', { $ifNull: ['$pricing.platformFee', 0] }] },
                                0
                            ]
                        }
                    }
                }
            },
            { $sort: { '_id.year': 1, '_id.month': 1 } }
        ]),
        FoodRestaurant.countDocuments({ ...restaurantMatch, status: 'approved' }),
        FoodRestaurant.countDocuments({ ...restaurantMatch, status: 'pending' }),
        FoodDeliveryPartner.countDocuments({ status: 'approved' }),
        FoodDeliveryPartner.countDocuments({ status: 'pending' }),
        FoodItem.countDocuments({ approvalStatus: 'approved', ...zoneScopedRestaurantMatch }),
        FoodAddon.countDocuments({ approvalStatus: 'approved', isDeleted: { $ne: true }, ...zoneScopedRestaurantMatch }),
        zoneObjectIdsToFilter
            ? FoodOrder.distinct('userId', { ...orderMatch, userId: { $ne: null } }).then((ids) => ids.length)
            : FoodUser.countDocuments({}),
        FoodRestaurant.find({ ...restaurantMatch, status: 'pending' }).sort({ createdAt: -1 }).limit(5).select('restaurantName createdAt').lean(),
        FoodDeliveryPartner.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(5).select('name createdAt').lean(),
        FoodOrder.find({
            ...orderMatch,
            orderStatus: { $in: PENDING_ORDER_STATUSES },
        }).sort({ createdAt: -1 }).limit(5).select('orderId createdAt').lean(),
        FoodOrder.find({ ...orderMatch, orderStatus: 'delivered' }).sort({ updatedAt: -1 }).limit(5).select('orderId updatedAt').lean(),
        FoodOrder.find({
            ...orderMatch,
            orderStatus: { $in: CANCELLED_ORDER_STATUSES },
        }).sort({ updatedAt: -1 }).limit(5).select('orderId updatedAt').lean(),
        zoneObjectIdsToFilter
            ? FoodOrder.aggregate([
                { $match: { ...orderMatch, userId: { $ne: null } } },
                { $sort: { createdAt: -1 } },
                {
                    $group: {
                        _id: '$userId',
                        createdAt: { $first: '$createdAt' }
                    }
                },
                { $sort: { createdAt: -1 } },
                { $limit: 5 },
                {
                    $lookup: {
                        from: 'users',
                        localField: '_id',
                        foreignField: '_id',
                        as: 'user'
                    }
                },
                { $unwind: '$user' },
                {
                    $project: {
                        _id: '$user._id',
                        name: '$user.name',
                        createdAt: 1
                    }
                }
            ])
            : FoodUser.find({}).sort({ createdAt: -1 }).limit(5).select('name createdAt').lean()
    ]);

    const liveSignals = [];

    (recentPendingRestaurants || []).forEach(r => {
        liveSignals.push({
            type: 'restaurant',
            title: 'New Restaurant Request',
            detail: `${r.restaurantName} is waiting for approval`,
            time: formatTimeAgo(r.createdAt),
            timestamp: r.createdAt
        });
    });

    (recentPendingDelivery || []).forEach(d => {
        liveSignals.push({
            type: 'delivery',
            title: 'New Delivery Partner',
            detail: `${d.name} requested to join`,
            time: formatTimeAgo(d.createdAt),
            timestamp: d.createdAt
        });
    });

    (recentPendingOrders || []).forEach(o => {
        liveSignals.push({
            type: 'order_pending',
            title: 'New Order Received',
            detail: `Order #${o.orderId} is pending`,
            time: formatTimeAgo(o.createdAt),
            timestamp: o.createdAt
        });
    });

    (recentDeliveredOrders || []).forEach(o => {
        liveSignals.push({
            type: 'order_delivered',
            title: 'Order Delivered',
            detail: `Order #${o.orderId} was successful`,
            time: formatTimeAgo(o.updatedAt),
            timestamp: o.updatedAt
        });
    });

    (recentCancelledOrders || []).forEach(o => {
        liveSignals.push({
            type: 'order_cancelled',
            title: 'Order Cancelled',
            detail: `Order #${o.orderId} was cancelled`,
            time: formatTimeAgo(o.updatedAt),
            timestamp: o.updatedAt
        });
    });

    (recentCustomers || []).forEach(c => {
        liveSignals.push({
            type: 'customer',
            title: 'New Customer',
            detail: `${c.name} just registered`,
            time: formatTimeAgo(c.createdAt),
            timestamp: c.createdAt
        });
    });

    // Sort by timestamp and take top 15
    liveSignals.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    const finalLiveSignals = liveSignals.slice(0, 15);

    const totals = orderTotalsAgg?.[0] || {};

    const now = new Date();
    const monthlyMap = new Map(
        (monthlyAgg || []).map((row) => {
            const key = `${row._id?.year}-${row._id?.month}`;
            return [key, row];
        })
    );

    const monthlyData = [];
    for (let i = 11; i >= 0; i -= 1) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const year = d.getFullYear();
        const month = d.getMonth() + 1;
        const key = `${year}-${month}`;
        const row = monthlyMap.get(key);
        monthlyData.push({
            month: formatMonthShort(year, month - 1),
            orders: Number(row?.orders || 0),
            revenue: Number(row?.revenue || 0),
            commission: Number(row?.commission || 0)
        });
    }

    return {
        orders: {
            total: Number(totals.totalOrders || 0),
            byStatus: {
                delivered: Number(totals.delivered || 0),
                cancelled: Number(totals.cancelled || 0),
                pending: Number(totals.pending || 0)
            }
        },
        revenue: { total: Number(totals.revenueTotal || 0) },
        commission: { total: Number(totals.commissionTotal || 0) },
        platformFee: { total: Number(totals.platformFeeTotal || 0) },
        deliveryFee: { total: Number(totals.deliveryFeeTotal || 0) },
        gst: { total: Number(totals.gstTotal || 0) },
        totalAdminEarnings: Number(totals.adminNetProfit || 0) + Number(totals.gstTotal || 0),
        deliveryProfit: Number(totals.adminNetProfit || 0) - Number(totals.commissionTotal || 0) - Number(totals.platformFeeTotal || 0),
        restaurants: {
            total: Number(restaurantsTotal || 0),
            pendingRequests: Number(restaurantsPending || 0)
        },
        deliveryBoys: {
            total: Number(deliveryTotal || 0),
            pendingRequests: Number(deliveryPending || 0)
        },
        foods: { total: Number(foodsTotal || 0) },
        addons: { total: Number(addonsTotal || 0) },
        customers: { total: Number(customersTotal || 0) },
        orderStats: {
            pending: Number(totals.pending || 0),
            completed: Number(totals.delivered || 0)
        },
        monthlyData,
        liveSignals: finalLiveSignals
    };
}

function formatTimeAgo(date) {
    if (!date) return '';
    const seconds = Math.floor((new Date() - new Date(date)) / 1000);
    let interval = seconds / 31536000;
    if (interval > 1) return Math.floor(interval) + ' years ago';
    interval = seconds / 2592000;
    if (interval > 1) return Math.floor(interval) + ' months ago';
    interval = seconds / 86400;
    if (interval > 1) return Math.floor(interval) + ' days ago';
    interval = seconds / 3600;
    if (interval > 1) return Math.floor(interval) + ' hours ago';
    interval = seconds / 60;
    if (interval > 1) return Math.floor(interval) + ' minutes ago';
    return Math.floor(seconds) + ' seconds ago';
}


// Orders that count for new/repeat analytics: actually placed and not cancelled.
const CUSTOMER_REPORT_EXCLUDED_STATUSES = ['pending_payment', 'cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'];
const REPORT_TZ = 'Asia/Kolkata';
const REPORT_TZ_OFFSET = '+05:30';
const REPORT_MAX_DAYS = 366;

const toReportDayKey = (date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

/**
 * New vs repeat orders per day (IST).
 * An order is "new" when it is the customer's first valid order on the whole platform
 * (any restaurant, any zone, any time); every later valid order is "repeat".
 * Query: fromDate, toDate (YYYY-MM-DD, inclusive), zoneId, restaurantId.
 */
export async function getCustomerOrdersReport(query = {}, adminContext = null) {
    const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    const todayKey = toReportDayKey(new Date());
    const fromKey = isDay(query.fromDate) ? String(query.fromDate) : todayKey;
    const toKey = isDay(query.toDate) ? String(query.toDate) : fromKey;
    if (fromKey > toKey) throw new ValidationError('From date must be on or before To date.');

    const start = new Date(`${fromKey}T00:00:00.000${REPORT_TZ_OFFSET}`);
    const end = new Date(`${toKey}T23:59:59.999${REPORT_TZ_OFFSET}`);
    const dayCount = Math.round((end - start) / 86400000);
    if (dayCount > REPORT_MAX_DAYS) throw new ValidationError(`Please choose a range of ${REPORT_MAX_DAYS} days or less.`);

    const match = {
        createdAt: { $gte: start, $lte: end },
        orderStatus: { $nin: CUSTOMER_REPORT_EXCLUDED_STATUSES },
        userId: { $ne: null },
    };

    // Restaurant scope: sub-admin zones, then the zone / restaurant filters.
    const restFilter = {};
    if (adminContext && !isSuperAdminLike(adminContext)) {
        const zoneIds = normalizeObjectIdList(adminContext.food_zone_ids || adminContext.zone_ids || [])
            .map((id) => new mongoose.Types.ObjectId(id));
        if (zoneIds.length === 0) restFilter.zoneId = { $in: [] };
        else restFilter.zoneId = { $in: zoneIds };
    }
    if (query.zoneId && mongoose.Types.ObjectId.isValid(String(query.zoneId))) {
        const zoneId = new mongoose.Types.ObjectId(String(query.zoneId));
        if (restFilter.zoneId && !restFilter.zoneId.$in.some((z) => String(z) === String(zoneId))) {
            restFilter.zoneId = { $in: [] };
        } else {
            restFilter.zoneId = zoneId;
        }
    }
    if (query.restaurantId && mongoose.Types.ObjectId.isValid(String(query.restaurantId))) {
        restFilter._id = new mongoose.Types.ObjectId(String(query.restaurantId));
    }
    if (Object.keys(restFilter).length > 0) {
        const allowed = await FoodRestaurant.find(restFilter).select('_id').lean();
        match.restaurantId = { $in: allowed.map((r) => r._id) };
    }

    const orders = await FoodOrder.find(match).select('_id userId createdAt').lean();

    // First valid order of each customer across the whole platform.
    const userIds = [...new Set(orders.map((o) => String(o.userId)))].map((id) => new mongoose.Types.ObjectId(id));
    const firstOrders = userIds.length
        ? await FoodOrder.aggregate([
            { $match: { userId: { $in: userIds }, orderStatus: { $nin: CUSTOMER_REPORT_EXCLUDED_STATUSES } } },
            { $sort: { createdAt: 1, _id: 1 } },
            { $group: { _id: '$userId', firstOrderId: { $first: '$_id' } } },
        ])
        : [];
    const firstOrderIds = new Set(firstOrders.map((f) => String(f.firstOrderId)));

    // One row per day in the range, including days with no orders.
    const days = new Map();
    for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
        const key = toReportDayKey(new Date(t));
        days.set(key, { date: key, totalOrders: 0, newOrders: 0, repeatOrders: 0, customers: new Set() });
    }

    const repeatCustomerIds = new Set();
    for (const order of orders) {
        const day = days.get(toReportDayKey(order.createdAt));
        if (!day) continue;
        day.totalOrders += 1;
        day.customers.add(String(order.userId));
        if (firstOrderIds.has(String(order._id))) {
            day.newOrders += 1;
        } else {
            day.repeatOrders += 1;
            repeatCustomerIds.add(String(order.userId));
        }
    }

    const daily = [...days.values()].map(({ customers, ...d }) => ({
        ...d,
        uniqueCustomers: customers.size,
        repeatPercent: d.totalOrders ? Math.round((d.repeatOrders / d.totalOrders) * 1000) / 10 : 0,
    }));

    const totalOrders = orders.length;
    const newOrders = daily.reduce((s, d) => s + d.newOrders, 0);
    const repeatOrders = totalOrders - newOrders;

    return {
        range: { fromDate: fromKey, toDate: toKey, timezone: REPORT_TZ },
        summary: {
            totalOrders,
            newOrders,
            repeatOrders,
            repeatPercent: totalOrders ? Math.round((repeatOrders / totalOrders) * 1000) / 10 : 0,
            uniqueCustomers: userIds.length,
            newCustomers: newOrders, // each new order is one customer's first order
            repeatCustomers: repeatCustomerIds.size,
        },
        daily,
    };
}

export async function getTransactionReport(query = {}, adminContext = null) {
    const { fromDate, toDate, zone, restaurant, search } = query;
    const match = {};

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return [];
        }
        const restFilter = { zoneId: { $in: zoneObjectIds } };
        const restaurantsList = await FoodRestaurant.find(restFilter).select('_id').lean();
        const restaurantIds = restaurantsList.map(r => r._id);
        match.restaurantId = { $in: restaurantIds };
    }

    if (fromDate && toDate) {
        match.createdAt = { $gte: new Date(fromDate), $lte: new Date(toDate) };
    }

    if (search) {
        const searchRegex = new RegExp(String(search).trim(), "i");
        const matchingOrders = await FoodOrder.find({ orderId: { $regex: searchRegex } })
            .select('_id')
            .lean();

        match.$or = [
            { orderReadableId: { $regex: searchRegex } },
            { orderId: { $in: matchingOrders.map((order) => order._id) } }
        ];
    }

    let restaurantIds = null;
    if ((zone && zone !== 'All Zones') || (restaurant && restaurant !== 'All restaurants')) {
        const restFilter = {};
        if (zone && zone !== 'All Zones') {
            const zoneRaw = String(zone).trim();
            if (mongoose.Types.ObjectId.isValid(zoneRaw)) {
                restFilter.zoneId = new mongoose.Types.ObjectId(zoneRaw);
            } else {
                const matchedZone = await FoodZone.findOne({
                    $or: [{ name: zoneRaw }, { zoneName: zoneRaw }]
                }).select('_id').lean();
                if (matchedZone?._id) {
                    restFilter.zoneId = matchedZone._id;
                } else {
                    return { transactions: [], summary: { completedTransaction: 0, refundedTransaction: 0, adminEarning: 0, restaurantEarning: 0, deliverymanEarning: 0 } };
                }
            }
        }
        if (restaurant && restaurant !== 'All restaurants') {
            const restDoc = await FoodRestaurant.findOne({ restaurantName: restaurant }).lean();
            if (restDoc) restFilter._id = restDoc._id;
            else return { transactions: [], summary: { completedTransaction: 0, refundedTransaction: 0, adminEarning: 0, restaurantEarning: 0, deliverymanEarning: 0 } };
        }

        if (Object.keys(restFilter).length > 0) {
            const restaurantsList = await FoodRestaurant.find(restFilter).select('_id').lean();
            restaurantIds = restaurantsList.map(r => r._id);
            match.restaurantId = { $in: restaurantIds };
        }
    }

    // Include only resolved transactions for reports (or all to match orders)
    // We will query the FoodTransaction table directly as it is the ledger
    const transactionRows = await FoodTransaction.find(match)
        .populate('orderId')
        .populate('userId', 'name')
        .populate('restaurantId', 'restaurantName')
        .sort({ createdAt: -1 })
        .lean();

    const transactions = transactionRows.map((tx) => {
        const order = tx.orderId || {};
        const pricing = order.pricing || {};
        const subtotal = Number(pricing.subtotal || 0) || 0;
        const packagingFee = Number(pricing.packagingFee || 0) || 0;
        const deliveryFee = Number(pricing.deliveryFee || 0) || 0;
        const tax = Number(pricing.tax || 0) || 0;
        const discount = Number(pricing.discount || 0) || 0;
        const total = Number(pricing.total || 0) || 0;

        // "Platform fee" should come from pricing.platformFee when available.
        // For older orders where pricing.platformFee isn't stored, derive it from the pricing equation:
        // total = subtotal + packagingFee + deliveryFee + platformFee + tax - discount
        const platformFeeDerived = Math.max(
            0,
            total - subtotal - packagingFee - deliveryFee - tax + discount
        );
        const platformFee =
            pricing.platformFee !== undefined && pricing.platformFee !== null
                ? Number(pricing.platformFee || 0) || 0
                : platformFeeDerived;
        return {
            id: tx._id,
            orderId: tx.orderReadableId || order.orderId || 'N/A',
            restaurant: tx.restaurantId?.restaurantName || 'N/A',
            customerName: tx.userId?.name || 'Guest',
            totalItemAmount: subtotal,
            itemDiscount: pricing.discount || 0,
            couponDiscount: 0, // Placeholder if you add coupon logic
            referralDiscount: 0, // Placeholder
            discountedAmount: Math.max(0, (pricing.subtotal || 0) - (pricing.discount || 0)),
            vatTax: tx.amounts?.taxAmount || pricing.tax || 0,
            deliveryCharge: pricing.deliveryFee || 0,
            platformFee,
            orderAmount: tx.amounts?.totalCustomerPaid || pricing.total || 0,
            status: tx.status
        };
    });

    let completedTransaction = 0;
    let refundedTransaction = 0;
    let adminEarning = 0;
    let restaurantEarning = 0;
    let deliverymanEarning = 0;

    for (const tx of transactionRows) {
        // Calculate Summary
        if (tx.status === 'captured' || tx.status === 'settled' || (tx.orderId && tx.orderId.orderStatus === 'delivered')) {
            completedTransaction += tx.amounts?.totalCustomerPaid || 0;
            adminEarning += tx.amounts?.platformNetProfit || 0;
            restaurantEarning += tx.amounts?.restaurantShare || 0;
            deliverymanEarning += tx.amounts?.riderShare || 0;
        }
        if (tx.status === 'refunded' || (tx.orderId && tx.orderId.orderStatus === 'cancelled_by_admin')) {
            // Count number of refunded transactions according to old logic or sum them
            refundedTransaction += tx.amounts?.totalCustomerPaid || 0;
        }
    }

    const summary = {
        completedTransaction,
        refundedTransaction, // Returning amount instead of count for consistency, frontend might expect count though
        adminEarning,
        restaurantEarning,
        deliverymanEarning,
    };

    return { transactions, summary };
}

export async function getRestaurantReport(query = {}) {
    const parseTimeRange = (timeLabel) => {
        const now = new Date();
        const start = new Date(now);
        const end = new Date(now);

        const value = String(timeLabel || '').trim().toLowerCase();
        if (!value || value === 'all time') return null;

        if (value === 'today') {
            start.setHours(0, 0, 0, 0);
            end.setHours(23, 59, 59, 999);
            return { $gte: start, $lte: end };
        }

        if (value === 'this week') {
            const day = start.getDay(); // 0=Sun
            const diffToMonday = day === 0 ? 6 : day - 1;
            start.setDate(start.getDate() - diffToMonday);
            start.setHours(0, 0, 0, 0);
            end.setHours(23, 59, 59, 999);
            return { $gte: start, $lte: end };
        }

        if (value === 'this month') {
            start.setDate(1);
            start.setHours(0, 0, 0, 0);
            end.setHours(23, 59, 59, 999);
            return { $gte: start, $lte: end };
        }

        if (value === 'this year') {
            start.setMonth(0, 1);
            start.setHours(0, 0, 0, 0);
            end.setHours(23, 59, 59, 999);
            return { $gte: start, $lte: end };
        }

        return null;
    };

    const formatCurrency = (value) => `\u20B9${Number(value || 0).toFixed(2)}`;

    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 1000, 1), 5000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const restaurantFilter = {};
    const allFilter = String(query.all || '').trim().toLowerCase();
    if (allFilter === 'active') {
        restaurantFilter.status = 'approved';
    } else if (allFilter === 'inactive') {
        restaurantFilter.status = { $ne: 'approved' };
    }

    const zoneRaw = String(query.zone || '').trim();
    if (zoneRaw) {
        if (mongoose.Types.ObjectId.isValid(zoneRaw)) {
            restaurantFilter.zoneId = new mongoose.Types.ObjectId(zoneRaw);
        } else {
            const matchedZone = await FoodZone.findOne({
                $or: [{ name: zoneRaw }, { zoneName: zoneRaw }]
            })
                .select('_id')
                .lean();
            if (matchedZone?._id) {
                restaurantFilter.zoneId = matchedZone._id;
            } else {
                return { restaurants: [], total: 0, page, limit };
            }
        }
    }

    const typeRaw = String(query.type || '').trim().toLowerCase();
    if (typeRaw === 'commission') {
        const commissionRows = await FoodRestaurantCommission.find({ status: { $ne: false } })
            .select('restaurantId')
            .lean();
        const commissionRestaurantIds = commissionRows
            .map((row) => row?.restaurantId)
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        if (!commissionRestaurantIds.length) {
            return { restaurants: [], total: 0, page, limit };
        }
        restaurantFilter._id = { $in: commissionRestaurantIds };
    }

    const searchRaw = String(query.search || '').trim();
    if (searchRaw) {
        const escaped = searchRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        restaurantFilter.$or = [
            { restaurantName: { $regex: escaped, $options: 'i' } },
            { ownerName: { $regex: escaped, $options: 'i' } },
            { ownerPhone: { $regex: escaped, $options: 'i' } },
            { city: { $regex: escaped, $options: 'i' } },
            { area: { $regex: escaped, $options: 'i' } }
        ];
    }

    const [restaurantDocs, total] = await Promise.all([
        FoodRestaurant.find(restaurantFilter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select('restaurantName profileImage rating totalRatings status zoneId')
            .populate('zoneId', 'name zoneName')
            .lean(),
        FoodRestaurant.countDocuments(restaurantFilter)
    ]);

    const restaurantIds = restaurantDocs.map((r) => r._id).filter(Boolean);
    if (!restaurantIds.length) {
        return { restaurants: [], total, page, limit };
    }

    const orderCreatedAtFilter = parseTimeRange(query.time);
    const orderMatch = {
        restaurantId: { $in: restaurantIds },
        $or: [
            { "payment.method": { $in: ["cash", "wallet"] } },
            { "payment.status": { $in: ["paid", "authorized", "captured", "settled", "refunded"] } },
        ],
    };
    if (orderCreatedAtFilter) {
        orderMatch.createdAt = orderCreatedAtFilter;
    }

    const [foodsAgg, ordersAgg] = await Promise.all([
        FoodItem.aggregate([
            {
                $match: {
                    restaurantId: { $in: restaurantIds },
                    approvalStatus: 'approved'
                }
            },
            {
                $group: {
                    _id: '$restaurantId',
                    totalFood: { $sum: 1 }
                }
            }
        ]),
        FoodOrder.aggregate([
            { $match: orderMatch },
            {
                $group: {
                    _id: '$restaurantId',
                    totalOrder: { $sum: 1 },
                    totalOrderAmount: { $sum: { $ifNull: ['$pricing.total', 0] } },
                    totalDiscountGiven: { $sum: { $ifNull: ['$pricing.discount', 0] } },
                    totalVATTAX: { $sum: { $ifNull: ['$pricing.tax', 0] } },
                    totalAdminCommissionFromPlatformProfit: { $sum: { $ifNull: ['$platformProfit', 0] } },
                    totalAdminCommissionFromPlatformFee: { $sum: { $ifNull: ['$pricing.platformFee', 0] } }
                }
            }
        ])
    ]);

    const foodMap = new Map(foodsAgg.map((x) => [String(x._id), Number(x.totalFood || 0)]));
    const orderMap = new Map(
        ordersAgg.map((x) => [
            String(x._id),
            {
                totalOrder: Number(x.totalOrder || 0),
                totalOrderAmount: Number(x.totalOrderAmount || 0),
                totalDiscountGiven: Number(x.totalDiscountGiven || 0),
                totalVATTAX: Number(x.totalVATTAX || 0),
                totalAdminCommission:
                    Number(x.totalAdminCommissionFromPlatformProfit || 0) > 0
                        ? Number(x.totalAdminCommissionFromPlatformProfit || 0)
                        : Number(x.totalAdminCommissionFromPlatformFee || 0)
            }
        ])
    );

    const restaurants = restaurantDocs.map((restaurant, index) => {
        const key = String(restaurant._id);
        const counts = orderMap.get(key) || {
            totalOrder: 0,
            totalOrderAmount: 0,
            totalDiscountGiven: 0,
            totalVATTAX: 0,
            totalAdminCommission: 0
        };

        return {
            _id: restaurant._id,
            sl: skip + index + 1,
            icon: restaurant.profileImage || '',
            restaurantName: restaurant.restaurantName || '',
            totalFood: foodMap.get(key) || 0,
            totalOrder: counts.totalOrder,
            totalOrderAmount: formatCurrency(counts.totalOrderAmount),
            totalDiscountGiven: formatCurrency(counts.totalDiscountGiven),
            totalAdminCommission: formatCurrency(counts.totalAdminCommission),
            totalVATTAX: formatCurrency(counts.totalVATTAX),
            averageRatings: Number(restaurant.rating || 0),
            reviews: Number(restaurant.totalRatings || 0),
            status: restaurant.status || 'pending',
            zoneName: restaurant.zoneId?.name || restaurant.zoneId?.zoneName || ''
        };
    });

    const sum = (key) => Math.round(restaurantDocs.reduce((a, r) => a + (orderMap.get(String(r._id))?.[key] || 0), 0) * 100) / 100;
    const summary = {
        totalRestaurants: total,
        totalOrder: sum('totalOrder'),
        totalOrderAmount: sum('totalOrderAmount'),
        totalDiscountGiven: sum('totalDiscountGiven'),
        totalAdminCommission: sum('totalAdminCommission'),
        totalVATTAX: sum('totalVATTAX')
    };

    return { restaurants, total, page, limit, summary };
}

export async function getTaxReport(query = {}) {
    const { groupBy = 'restaurant', search } = query;
    const match = {
        orderStatus: 'delivered'
    };

    const dateMatch = getReportDateFilter(query);
    if (dateMatch) {
        match.createdAt = dateMatch;
    }

    if (search && String(search).trim()) {
        const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matchingRestaurants = await FoodRestaurant.find({
            restaurantName: { $regex: escaped, $options: 'i' }
        }).select('_id').lean();
        const matchingIds = matchingRestaurants.map(r => r._id);
        
        match.$or = [
            { orderId: { $regex: escaped, $options: 'i' } },
            { restaurantId: { $in: matchingIds } }
        ];
    }

    let pipeline = [];

    if (groupBy === 'day') {
        pipeline = [
            { $match: match },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "+05:30" } },
                    totalIncome: { $sum: { $ifNull: ['$pricing.total', 0] } },
                    totalTax: { $sum: { $ifNull: ['$pricing.tax', 0] } },
                    orderCount: { $sum: 1 }
                }
            },
            { $sort: { _id: -1 } }
        ];
    } else if (groupBy === 'month') {
        pipeline = [
            { $match: match },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "+05:30" } },
                    totalIncome: { $sum: { $ifNull: ['$pricing.total', 0] } },
                    totalTax: { $sum: { $ifNull: ['$pricing.tax', 0] } },
                    orderCount: { $sum: 1 }
                }
            },
            { $sort: { _id: -1 } }
        ];
    } else {
        pipeline = [
            { $match: match },
            {
                $group: {
                    _id: '$restaurantId',
                    totalIncome: { $sum: { $ifNull: ['$pricing.total', 0] } },
                    totalTax: { $sum: { $ifNull: ['$pricing.tax', 0] } },
                    orderCount: { $sum: 1 }
                }
            },
            {
                $lookup: {
                    from: 'food_restaurants',
                    localField: '_id',
                    foreignField: '_id',
                    as: 'restaurant'
                }
            },
            { $unwind: { path: '$restaurant', preserveNullAndEmptyArrays: true } },
            {
                $project: {
                    incomeSource: { $ifNull: ['$restaurant.restaurantName', 'Unknown Restaurant'] },
                    totalIncome: 1,
                    totalTax: 1,
                    orderCount: 1
                }
            },
            { $sort: { totalTax: -1 } }
        ];
    }

    const taxData = await FoodOrder.aggregate(pipeline);

    let totalIncomeSum = 0;
    let totalTaxSum = 0;
    let totalOrderCountSum = 0;

    const reports = taxData.map((item, index) => {
        totalIncomeSum += Number(item.totalIncome || 0);
        totalTaxSum += Number(item.totalTax || 0);
        totalOrderCountSum += Number(item.orderCount || 0);

        let incomeSourceStr = item.incomeSource;
        if (groupBy === 'day') {
            const d = new Date(item._id);
            incomeSourceStr = !isNaN(d.getTime())
                ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) + ` (${item._id})`
                : String(item._id);
        } else if (groupBy === 'month') {
            const [yr, mo] = String(item._id).split('-');
            const d = new Date(Number(yr), Number(mo) - 1, 1);
            incomeSourceStr = !isNaN(d.getTime())
                ? d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
                : String(item._id);
        }

        return {
            sl: index + 1,
            id: String(item._id),
            incomeSource: incomeSourceStr,
            rawKey: item._id,
            totalIncome: `\u20B9${Number(item.totalIncome || 0).toFixed(2)}`,
            totalTax: `\u20B9${Number(item.totalTax || 0).toFixed(2)}`,
            rawTax: Number(item.totalTax || 0),
            rawIncome: Number(item.totalIncome || 0),
            orderCount: item.orderCount
        };
    });

    return {
        reports,
        stats: {
            totalIncome: `\u20B9${totalIncomeSum.toFixed(2)}`,
            totalTax: `\u20B9${totalTaxSum.toFixed(2)}`,
            totalOrders: totalOrderCountSum
        }
    };
}

function getReportDateFilter(query = {}) {
    const { dateRangeType, fromDate, toDate, selectedMonth, selectedYear } = query;
    const now = new Date();

    if (!dateRangeType || dateRangeType === 'All Time') {
        if (dateRangeType === 'All Time') return null;
        if (!fromDate && !toDate && !selectedMonth && !selectedYear) return null;
    }

    if (dateRangeType === 'Today') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Yesterday') {
        const y = new Date(now);
        y.setDate(y.getDate() - 1);
        const start = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 0, 0, 0, 0);
        const end = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'This Week') {
        const dayOfWeek = now.getDay();
        const diff = now.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1);
        const start = new Date(now.getFullYear(), now.getMonth(), diff, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), diff + 6, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Last Week') {
        const dayOfWeek = now.getDay();
        const diff = now.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1) - 7;
        const start = new Date(now.getFullYear(), now.getMonth(), diff, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), diff + 6, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'This Month') {
        const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Last Month') {
        const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Past 3 Months') {
        const start = new Date(now.getFullYear(), now.getMonth() - 3, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Past 6 Months') {
        const start = new Date(now.getFullYear(), now.getMonth() - 6, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'This Year') {
        const start = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Last Year') {
        const start = new Date(now.getFullYear() - 1, 0, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Specific Month & Year' || dateRangeType === 'Specific Month' || (selectedMonth !== undefined && selectedMonth !== null && String(selectedMonth).trim() !== '')) {
        const yr = parseInt(selectedYear || now.getFullYear(), 10);
        const mo = parseInt(selectedMonth, 10);
        const monthIdx = mo >= 1 ? mo - 1 : 0;
        const start = new Date(yr, monthIdx, 1, 0, 0, 0, 0);
        const end = new Date(yr, monthIdx + 1, 0, 23, 59, 59, 999);
        return { $gte: start, $lte: end };
    }

    if (dateRangeType === 'Specific Year' || (selectedYear && !selectedMonth)) {
        const yr = parseInt(selectedYear, 10);
        if (!isNaN(yr)) {
            const start = new Date(yr, 0, 1, 0, 0, 0, 0);
            const end = new Date(yr, 11, 31, 23, 59, 59, 999);
            return { $gte: start, $lte: end };
        }
    }

    if (fromDate || toDate) {
        const dateMatch = {};
        if (fromDate) {
            const fDate = new Date(fromDate);
            if (!isNaN(fDate.getTime())) dateMatch.$gte = fDate;
        }
        if (toDate) {
            const tDate = new Date(toDate);
            if (!isNaN(tDate.getTime())) dateMatch.$lte = tDate;
        }
        if (Object.keys(dateMatch).length > 0) return dateMatch;
    }

    return null;
}

export async function getTaxReportDetail(reportId, query = {}) {
    if (!reportId) {
        throw new ValidationError('Report ID or key required');
    }

    const { groupBy = 'restaurant' } = query;
    const match = {
        orderStatus: 'delivered'
    };

    let sourceTitle = 'Tax Details';

    if (groupBy === 'day' || /^\d{4}-\d{2}-\d{2}$/.test(reportId)) {
        const dayStr = reportId;
        const dayStart = new Date(`${dayStr}T00:00:00.000+05:30`);
        const dayEnd = new Date(`${dayStr}T23:59:59.999+05:30`);
        match.createdAt = { $gte: dayStart, $lte: dayEnd };
        sourceTitle = `Tax Details for Date: ${dayStr}`;
    } else if (groupBy === 'month' || /^\d{4}-\d{2}$/.test(reportId)) {
        const [yr, mo] = reportId.split('-').map(Number);
        const monthStart = new Date(yr, mo - 1, 1, 0, 0, 0, 0);
        const monthEnd = new Date(yr, mo, 0, 23, 59, 59, 999);
        match.createdAt = { $gte: monthStart, $lte: monthEnd };
        const d = new Date(yr, mo - 1, 1);
        sourceTitle = `Tax Details for Month: ${d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}`;
    } else if (mongoose.Types.ObjectId.isValid(reportId)) {
        match.restaurantId = new mongoose.Types.ObjectId(reportId);
        const restaurant = await FoodRestaurant.findById(reportId).select('restaurantName').lean();
        sourceTitle = `Tax Details: ${restaurant?.restaurantName || 'Restaurant'}`;

        const dateMatch = getReportDateFilter(query);
        if (dateMatch) {
            match.createdAt = dateMatch;
        }
    } else {
        const dateMatch = getReportDateFilter(query);
        if (dateMatch) {
            match.createdAt = dateMatch;
        }
    }

    const orders = await FoodOrder.find(match)
        .select('orderId pricing createdAt orderStatus restaurantId')
        .populate('restaurantId', 'restaurantName')
        .sort({ createdAt: -1 })
        .lean();

    return {
        restaurantName: sourceTitle,
        orders: orders.map(o => ({
            id: o._id,
            orderId: o.orderId,
            restaurantName: o.restaurantId?.restaurantName || 'Restaurant',
            totalAmount: `\u20B9${(o.pricing?.total || 0).toFixed(2)}`,
            taxAmount: `\u20B9${(o.pricing?.tax || 0).toFixed(2)}`,
            date: o.createdAt
        }))
    };
}

// ----- Customers / Users (admin) -----
export async function getCustomers(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = { role: 'USER' };

    if (query.status) {
        if (String(query.status) === 'active') filter.isActive = true;
        if (String(query.status) === 'inactive') filter.isActive = false;
    }

    if (query.joiningDate && String(query.joiningDate).trim()) {
        const d = new Date(String(query.joiningDate));
        if (!Number.isNaN(d.getTime())) {
            const start = new Date(d);
            start.setHours(0, 0, 0, 0);
            const end = new Date(d);
            end.setHours(23, 59, 59, 999);
            filter.createdAt = { $gte: start, $lte: end };
        }
    }

    if (query.search && String(query.search).trim()) {
        const raw = String(query.search).trim().slice(0, 80);
        const term = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
            { name: { $regex: term, $options: 'i' } },
            { email: { $regex: term, $options: 'i' } },
            { phone: { $regex: term, $options: 'i' } }
        ];
    }

    const sort = {};
    const sortBy = String(query.sortBy || '').trim();
    if (sortBy === 'name-asc') sort.name = 1;
    else if (sortBy === 'name-desc') sort.name = -1;
    else sort.createdAt = -1;

    const [docs, total] = await Promise.all([
        FoodUser.find(filter)
            .sort(sort)
            .skip(skip)
            .limit(limit)
            .select('name email phone countryCode isVerified isActive createdAt profileImage')
            .lean(),
        FoodUser.countDocuments(filter)
    ]);

    const sanitizeUrl = (s) => {
        if (!s) return '';
        const str = String(s).trim();
        return str.replace(/^`+|`+$/g, '').trim();
    };

    const userIds = docs.map((u) => u._id).filter(Boolean);
    const orderStats = userIds.length > 0
        ? await FoodOrder.aggregate([
            { $match: { userId: { $in: userIds } } },
            {
                $group: {
                    _id: '$userId',
                    totalOrder: { $sum: 1 },
                    totalOrderAmount: { $sum: { $ifNull: ['$pricing.total', 0] } }
                }
            }
        ])
        : [];

    const orderStatsMap = new Map(
        orderStats.map((x) => [
            String(x._id),
            {
                totalOrder: Number(x.totalOrder || 0),
                totalOrderAmount: Number(x.totalOrderAmount || 0)
            }
        ])
    );

    let customers = docs.map((u) => {
        const stats = orderStatsMap.get(String(u._id)) || { totalOrder: 0, totalOrderAmount: 0 };
        return ({
            id: u._id,
            _id: u._id,
            name: u.name || 'Unnamed',
            email: u.email || '',
            phone: u.phone || '',
            profileImage: sanitizeUrl(u.profileImage || ''),
            countryCode: u.countryCode || '+91',
            status: u.isActive !== false,
            isActive: u.isActive !== false,
            isVerified: u.isVerified === true,
            totalOrder: stats.totalOrder,
            totalOrderAmount: stats.totalOrderAmount,
            joiningDate: u.createdAt,
            createdAt: u.createdAt
        });
    });

    const chooseFirst = parseInt(query.chooseFirst, 10);
    if (Number.isFinite(chooseFirst) && chooseFirst > 0) {
        customers = customers.slice(0, chooseFirst);
    }

    return { customers, total, page, limit };
}

export async function getCustomerById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const u = await FoodUser.findById(id).select('-__v').lean();
    if (!u) return null;
    const customerObjectId = new mongoose.Types.ObjectId(id);
    const orderStats = await FoodOrder.aggregate([
        { $match: { userId: customerObjectId } },
        {
            $group: {
                _id: '$userId',
                totalOrders: { $sum: 1 },
                totalOrderAmount: { $sum: { $ifNull: ['$pricing.total', 0] } }
            }
        }
    ]);
    const stats = orderStats?.[0] || {};
    const sanitizeUrl = (s) => {
        if (!s) return '';
        const str = String(s).trim();
        return str.replace(/^`+|`+$/g, '').trim();
    };
    return {
        id: u._id,
        _id: u._id,
        name: u.name || 'Unnamed',
        email: u.email || '',
        phone: u.phone || '',
        profileImage: sanitizeUrl(u.profileImage || ''),
        countryCode: u.countryCode || '+91',
        status: u.isActive !== false,
        isActive: u.isActive !== false,
        isVerified: u.isVerified === true,
        totalOrders: Number(stats.totalOrders || 0),
        totalOrder: Number(stats.totalOrders || 0),
        totalOrderAmount: Number(stats.totalOrderAmount || 0),
        joiningDate: u.createdAt,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt
    };
}

export async function updateCustomerStatus(id, isActive) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const updatedDoc = await FoodUser.findByIdAndUpdate(
        id,
        { $set: { isActive: Boolean(isActive) } },
        { new: true }
    );
    if (!updatedDoc) return null;
    const updated = updatedDoc.toObject();
    if (updated.isActive === false) {
        await FoodRefreshToken.deleteMany({ userId: updated._id });
    }
    return updated;
}

export async function getSupportTickets(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;
    const source = String(query.source || 'all').toLowerCase();
    const search = String(query.search || '').trim();

    const userFilter = {};
    const restaurantFilter = {};
    if (query.status && ['open', 'in-progress', 'resolved'].includes(String(query.status))) {
        userFilter.status = String(query.status);
        restaurantFilter.status = String(query.status);
    }
    if (query.type && ['order', 'restaurant', 'other'].includes(String(query.type))) {
        userFilter.type = String(query.type);
    }
    if (query.category && ['orders', 'payments', 'menu', 'restaurant', 'technical', 'other', 'onboarding'].includes(String(query.category))) {
        restaurantFilter.category = String(query.category);
    }

    const userSearchOr = [];
    const restaurantSearchOr = [];
    if (search) {
        const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        userSearchOr.push(
            { issueType: searchRegex },
            { description: searchRegex }
        );
        restaurantSearchOr.push(
            { issueType: searchRegex },
            { contactName: searchRegex },
            { contactPhone: searchRegex },
            { subject: searchRegex },
            { description: searchRegex },
            { orderRef: searchRegex }
        );
        const [restaurantIds, userIds, orderIds] = await Promise.all([
            FoodRestaurant.find({ restaurantName: searchRegex }).select('_id').lean(),
            FoodUser.find({ name: searchRegex }).select('_id').lean(),
            FoodOrder.find({ orderId: searchRegex }).select('_id').lean()
        ]);
        if (restaurantIds.length) {
            const ids = restaurantIds.map((r) => r._id);
            userSearchOr.push({ restaurantId: { $in: ids } });
            restaurantSearchOr.push({ restaurantId: { $in: ids } });
        }
        if (userIds.length) {
            userSearchOr.push({ userId: { $in: userIds.map((u) => u._id) } });
        }
        if (orderIds.length) {
            userSearchOr.push({ orderId: { $in: orderIds.map((o) => o._id) } });
        }
    }
    if (userSearchOr.length) userFilter.$or = userSearchOr;
    if (restaurantSearchOr.length) restaurantFilter.$or = restaurantSearchOr;

    const shouldFetchUser = source === 'all' || source === 'user';
    const shouldFetchRestaurant = source === 'all' || source === 'restaurant';

    const [userList, userTotal, restaurantList, restaurantTotal] = await Promise.all([
        shouldFetchUser
            ? FoodSupportTicket.find(userFilter)
                .sort({ createdAt: -1 })
                .skip(source === 'all' ? 0 : skip)
                .limit(source === 'all' ? limit * page : limit)
                .populate('userId', 'name phone email')
                .populate('restaurantId', 'restaurantName city area')
                .populate({
                    path: 'orderId',
                    select: 'restaurantId',
                    populate: { path: 'restaurantId', select: 'restaurantName city area' }
                })
                .lean()
            : Promise.resolve([]),
        shouldFetchUser ? FoodSupportTicket.countDocuments(userFilter) : Promise.resolve(0),
        shouldFetchRestaurant
            ? FoodRestaurantSupportTicket.find(restaurantFilter)
                .sort({ createdAt: -1 })
                .skip(source === 'all' ? 0 : skip)
                .limit(source === 'all' ? limit * page : limit)
                .populate('restaurantId', 'restaurantName city area')
                .lean()
            : Promise.resolve([]),
        shouldFetchRestaurant ? FoodRestaurantSupportTicket.countDocuments(restaurantFilter) : Promise.resolve(0)
    ]);

    const mappedUserTickets = userList.map((t) => {
        const user =
            t.userId && typeof t.userId === 'object' && t.userId !== null
                ? {
                    _id: t.userId._id,
                    name: t.userId.name || '',
                    phone: t.userId.phone || '',
                    email: t.userId.email || ''
                }
                : null;
        const userId =
            t.userId && typeof t.userId === 'object' && t.userId !== null ? String(t.userId._id) : String(t.userId);

        let restaurantDoc = null;
        if (t.restaurantId && typeof t.restaurantId === 'object' && t.restaurantId !== null) {
            restaurantDoc = t.restaurantId;
        } else if (t.orderId && typeof t.orderId === 'object' && t.orderId !== null) {
            const rid = t.orderId.restaurantId;
            if (rid && typeof rid === 'object' && rid !== null) {
                restaurantDoc = rid;
            }
        }

        const restaurant =
            restaurantDoc && typeof restaurantDoc === 'object'
                ? {
                    _id: restaurantDoc._id,
                    name: restaurantDoc.restaurantName || '',
                    city: restaurantDoc.city || '',
                    area: restaurantDoc.area || ''
                }
                : null;

        const restaurantId =
            restaurant && restaurant._id
                ? String(restaurant._id)
                : t.restaurantId
                    ? String(t.restaurantId)
                    : t.orderId && typeof t.orderId === 'object' && t.orderId !== null && t.orderId.restaurantId
                        ? String(t.orderId.restaurantId)
                        : null;

        const restaurantName = restaurant ? restaurant.name : '';

        return {
            _id: t._id,
            source: 'user',
            userId,
            type: t.type,
            orderId: t.orderId || null,
            restaurantId,
            issueType: t.issueType,
            description: t.description,
            status: t.status,
            adminResponse: t.adminResponse,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
            user,
            restaurant,
            restaurantName
        };
    });

    const mappedRestaurantTickets = restaurantList.map((t) => {
        const restaurant =
            t.restaurantId && typeof t.restaurantId === 'object'
                ? {
                    _id: t.restaurantId._id,
                    name: t.restaurantId.restaurantName || '',
                    city: t.restaurantId.city || '',
                    area: t.restaurantId.area || ''
                }
                : null;
        const restaurantId =
            restaurant && restaurant._id ? String(restaurant._id) : t.restaurantId ? String(t.restaurantId) : null;
        return {
            _id: t._id,
            source: 'restaurant',
            userId: null,
            type: 'restaurant-support',
            category: t.category || 'other',
            orderId: null,
            orderRef: t.orderRef || '',
            restaurantId,
            issueType: t.issueType,
            subject: t.subject || '',
            description: t.description,
            priority: t.priority || 'medium',
            status: t.status,
            adminResponse: t.adminResponse,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
            user: !restaurant && (t.contactName || t.contactPhone)
                ? { _id: null, name: t.contactName || '', phone: t.contactPhone || '', email: t.contactEmail || '' }
                : null,
            contactName: t.contactName || '',
            contactPhone: t.contactPhone || '',
            contactEmail: t.contactEmail || '',
            restaurant,
            restaurantName: restaurant
                ? restaurant.name
                : t.contactName
                    ? `${t.contactName} (New applicant) ${t.contactPhone || ''}`.trim()
                    : ''
        };
    });

    let tickets = [];
    let total = 0;
    if (source === 'user') {
        tickets = mappedUserTickets;
        total = userTotal;
    } else if (source === 'restaurant') {
        tickets = mappedRestaurantTickets;
        total = restaurantTotal;
    } else {
        const merged = [...mappedUserTickets, ...mappedRestaurantTickets].sort(
            (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
        tickets = merged.slice(skip, skip + limit);
        total = userTotal + restaurantTotal;
    }

    return { tickets, total, page, limit };
}

export async function updateSupportTicket(id, body = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const source = String(body.source || 'user').toLowerCase();
    const set = {};
    if (body.status && ['open', 'in-progress', 'resolved'].includes(String(body.status))) {
        set.status = String(body.status);
    }
    if (typeof body.adminResponse === 'string') {
        set.adminResponse = body.adminResponse;
    }
    if (!Object.keys(set).length) return null;
    const model = source === 'restaurant' ? FoodRestaurantSupportTicket : FoodSupportTicket;
    const updated = await model.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();
    return updated || null;
}

// ----- Restaurant Commission (admin) -----
export async function getRestaurantCommissions() {
    const list = await FoodRestaurantCommission.find({})
        .sort({ createdAt: -1 })
        .populate({ path: 'restaurantId', select: 'restaurantName' })
        .lean();

    const commissions = list.map((c, index) => ({
        _id: c._id,
        sl: index + 1,
        restaurantId: c.restaurantId?._id ? String(c.restaurantId._id) : String(c.restaurantId),
        restaurantName: c.restaurantId?.restaurantName || '',
        restaurant: c.restaurantId?._id ? { _id: c.restaurantId._id, name: c.restaurantId.restaurantName } : null,
        defaultCommission: c.defaultCommission || { type: 'percentage', value: 0 },
        notes: c.notes || '',
        status: c.status !== false
    }));

    return { commissions };
}

export async function getRestaurantCommissionBootstrap() {
    const [commissionsData, restaurantsData] = await Promise.all([
        getRestaurantCommissions(),
        getRestaurants({ status: 'approved', limit: 1000, page: 1 })
    ]);

    const commissionByRestaurantId = new Set(
        (commissionsData.commissions || []).map((c) => String(c.restaurantId))
    );

    const restaurants = (restaurantsData.restaurants || []).map((r) => ({
        _id: r._id,
        name: r.restaurantName || r.name || '',
        restaurantId: r._id ? `REST${r._id.toString().slice(-6).padStart(6, '0')}` : '',
        ownerName: r.ownerName || '',
        hasCommissionSetup: commissionByRestaurantId.has(String(r._id))
    }));

    return { commissions: commissionsData.commissions || [], restaurants };
}

export async function getRestaurantCommissionById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodRestaurantCommission.findById(id)
        .populate({ path: 'restaurantId', select: 'restaurantName' })
        .lean();
    if (!doc) return null;
    return {
        _id: doc._id,
        restaurantId: doc.restaurantId?._id ? String(doc.restaurantId._id) : String(doc.restaurantId),
        restaurant: doc.restaurantId?._id ? { _id: doc.restaurantId._id, name: doc.restaurantId.restaurantName } : null,
        restaurantName: doc.restaurantId?.restaurantName || '',
        defaultCommission: doc.defaultCommission || { type: 'percentage', value: 0 },
        notes: doc.notes || '',
        status: doc.status !== false
    };
}

export async function createRestaurantCommission(body, actor = {}) {
    const exists = await FoodRestaurantCommission.findOne({ restaurantId: body.restaurantId }).lean();
    if (exists) {
        throw new ValidationError('Commission already exists for this restaurant');
    }
    const created = await FoodRestaurantCommission.create({
        restaurantId: body.restaurantId,
        defaultCommission: body.defaultCommission,
        notes: body.notes || '',
        status: true
    });
    await auditLegacyCommissionChange({
        action: 'restaurant_custom_set',
        restaurantId: body.restaurantId,
        before: { mode: 'league' },
        after: { mode: 'custom_admin', ...(body.defaultCommission || {}) },
        note: body.notes || '',
        actor
    });
    return created.toObject();
}

export async function updateRestaurantCommission(id, body, actor = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const prev = await FoodRestaurantCommission.findById(id).lean();
    const updated = await FoodRestaurantCommission.findByIdAndUpdate(
        id,
        { $set: { defaultCommission: body.defaultCommission, notes: body.notes || '' } },
        { new: true }
    ).lean();
    if (updated) {
        await auditLegacyCommissionChange({
            action: 'restaurant_custom_updated',
            restaurantId: updated.restaurantId,
            before: prev ? { mode: prev.status !== false ? 'custom_admin' : 'league', ...(prev.defaultCommission || {}) } : null,
            after: { mode: updated.status !== false ? 'custom_admin' : 'league', ...(updated.defaultCommission || {}) },
            note: body.notes || '',
            actor
        });
    }
    return updated;
}

export async function deleteRestaurantCommission(id, actor = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const deleted = await FoodRestaurantCommission.findByIdAndDelete(id).lean();
    if (deleted) {
        await auditLegacyCommissionChange({
            action: 'restaurant_league_enabled',
            restaurantId: deleted.restaurantId,
            before: { mode: deleted.status !== false ? 'custom_admin' : 'league', ...(deleted.defaultCommission || {}) },
            after: { mode: 'league' },
            note: 'Custom commission removed',
            actor
        });
    }
    return deleted ? { id } : null;
}

export async function toggleRestaurantCommissionStatus(id, actor = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodRestaurantCommission.findById(id);
    if (!doc) return null;
    const wasActive = doc.status !== false;
    doc.status = !wasActive;
    await doc.save();
    await auditLegacyCommissionChange({
        action: doc.status ? 'restaurant_custom_set' : 'restaurant_league_enabled',
        restaurantId: doc.restaurantId,
        before: { mode: wasActive ? 'custom_admin' : 'league', ...(doc.defaultCommission || {}) },
        after: { mode: doc.status ? 'custom_admin' : 'league', ...(doc.defaultCommission || {}) },
        note: doc.status ? 'Custom commission enabled' : 'Custom commission disabled - league rules apply',
        actor
    });
    return doc.toObject();
}

// ----- Delivery Boy Commission Rule (admin) -----
export async function getDeliveryCommissionRules() {
    const list = await FoodDeliveryCommissionRule.find({}).sort({ createdAt: -1 }).lean();
    const commissions = list.map((r, index) => ({
        _id: r._id,
        sl: index + 1,
        name: r.name || '',
        minDistance: r.minDistance,
        maxDistance: r.maxDistance ?? null,
        userDeliveryFee: r.userDeliveryFee ?? r.commissionPerKm ?? 0,
        commissionPerKm: r.commissionPerKm,
        basePayout: r.basePayout,
        status: r.status !== false
    }));
    return { commissions };
}

function validateCommissionRuleSet(rules) {
    const active = (rules || []).filter((r) => r && r.status !== false);
    if (!active.length) {
        throw new ValidationError('At least one active distance slab is required');
    }
    const sorted = [...active].sort((a, b) => Number(a.minDistance || 0) - Number(b.minDistance || 0));
    for (let i = 0; i < sorted.length; i += 1) {
        const current = sorted[i];
        const min = Number(current.minDistance || 0);
        const max = current.maxDistance == null ? null : Number(current.maxDistance);
        if (max != null && max <= min) {
            throw new ValidationError('maxDistance must be greater than minDistance');
        }
        if (i > 0) {
            const prev = sorted[i - 1];
            const prevMin = Number(prev.minDistance || 0);
            const prevMax = prev.maxDistance == null ? null : Number(prev.maxDistance);
            const effectivePrevMax = prevMax == null ? Infinity : prevMax;
            if (min < effectivePrevMax) {
                throw new ValidationError('Distance slabs must not overlap');
            }
            if (min === prevMin) {
                throw new ValidationError('Distance slabs must not share the same minDistance');
            }
        }
    }
}

export async function createDeliveryCommissionRule(body) {
    const existing = await FoodDeliveryCommissionRule.find({}).lean();
    const candidate = [
        ...existing,
        {
            minDistance: body.minDistance,
            maxDistance: body.maxDistance ?? null,
            userDeliveryFee: body.userDeliveryFee ?? body.commissionPerKm ?? 0,
            commissionPerKm: body.commissionPerKm,
            basePayout: body.basePayout,
            status: body.status ?? true
        }
    ];
    validateCommissionRuleSet(candidate);
    const created = await FoodDeliveryCommissionRule.create({
        name: body.name || '',
        minDistance: body.minDistance,
        maxDistance: body.maxDistance ?? null,
        userDeliveryFee: body.userDeliveryFee ?? body.commissionPerKm ?? 0,
        commissionPerKm: body.commissionPerKm,
        basePayout: body.basePayout,
        status: body.status ?? true
    });
    return created.toObject();
}

export async function updateDeliveryCommissionRule(id, body) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const existing = await FoodDeliveryCommissionRule.find({}).lean();
    const candidate = existing.map((r) =>
        String(r._id) === String(id)
            ? {
                ...r,
                minDistance: body.minDistance,
                maxDistance: body.maxDistance ?? null,
                userDeliveryFee: body.userDeliveryFee ?? body.commissionPerKm ?? 0,
                commissionPerKm: body.commissionPerKm,
                basePayout: body.basePayout,
                status: r.status !== false
            }
            : r
    );
    validateCommissionRuleSet(candidate);
    const updated = await FoodDeliveryCommissionRule.findByIdAndUpdate(
        id,
        {
            $set: {
                name: body.name || '',
                minDistance: body.minDistance,
                maxDistance: body.maxDistance ?? null,
                userDeliveryFee: body.userDeliveryFee ?? body.commissionPerKm ?? 0,
                commissionPerKm: body.commissionPerKm,
                basePayout: body.basePayout
            }
        },
        { new: true }
    ).lean();
    return updated;
}

export async function deleteDeliveryCommissionRule(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const deleted = await FoodDeliveryCommissionRule.findByIdAndDelete(id).lean();
    return deleted ? { id } : null;
}

export async function toggleDeliveryCommissionRuleStatus(id, status) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const updated = await FoodDeliveryCommissionRule.findByIdAndUpdate(
        id,
        { $set: { status: Boolean(status) } },
        { new: true }
    ).lean();
    return updated;
}

// ----- Fee Settings (admin) -----
export async function getFeeSettings() {
    const doc = await FoodFeeSettings.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
    // If not configured yet, return null so UI does not show defaults automatically.
    return { feeSettings: doc || null };
}

export async function upsertFeeSettings(body) {
    if (Array.isArray(body.distanceSlabAdminDeliveryCommission) && body.distanceSlabAdminDeliveryCommission.length) {
        const ids = body.distanceSlabAdminDeliveryCommission.map((r) => r.distanceRuleId);
        const existingRules = await FoodDeliveryCommissionRule.find({ _id: { $in: ids } }).select('_id').lean();
        const found = new Set(existingRules.map((r) => String(r._id)));
        const missing = ids.find((id) => !found.has(String(id)));
        if (missing) {
            throw new ValidationError(`Distance slab rule not found for admin delivery commission: ${missing}`);
        }
    }
    // Single active doc pattern: keep only one active record.
    const existing = await FoodFeeSettings.findOne({ isActive: true }).sort({ createdAt: -1 });
    const nextPlatformFee = body.platformFee !== undefined ? body.platformFee : existing?.platformFee;
    const nextGstRate = body.gstRate !== undefined ? body.gstRate : existing?.gstRate;
    if (!Number.isFinite(Number(nextPlatformFee)) || Number(nextPlatformFee) < 0) {
        throw new ValidationError('Platform fee is required and must be 0 or greater');
    }
    if (!Number.isFinite(Number(nextGstRate)) || Number(nextGstRate) < 0 || Number(nextGstRate) > 100) {
        throw new ValidationError('GST rate is required and must be between 0 and 100');
    }
    if (existing) {
        const $set = {};
        const $unset = {};

        if (body.deliveryFee === null) $unset.deliveryFee = 1;
        else if (body.deliveryFee !== undefined) $set.deliveryFee = body.deliveryFee;

        if (body.deliveryFeeRanges !== undefined) $set.deliveryFeeRanges = body.deliveryFeeRanges;
        if (body.deliveryFeeComputationMode !== undefined) $set.deliveryFeeComputationMode = body.deliveryFeeComputationMode;
        if (body.distanceSlabAdminDeliveryCommission !== undefined) $set.distanceSlabAdminDeliveryCommission = body.distanceSlabAdminDeliveryCommission;
        if (body.deliveryPartnerIncentiveRule !== undefined) $set.deliveryPartnerIncentiveRule = body.deliveryPartnerIncentiveRule;
        if (body.additionalCharges !== undefined) $set.additionalCharges = body.additionalCharges;
        // Legacy cleanup: this flow is removed, so always clear nested order-value slabs.
        $set.distanceOrderDeliveryFeeRules = [];

        if (body.freeDeliveryThreshold === null) $unset.freeDeliveryThreshold = 1;
        else if (body.freeDeliveryThreshold !== undefined) $set.freeDeliveryThreshold = body.freeDeliveryThreshold;

        if (body.platformFee === null) $unset.platformFee = 1;
        else if (body.platformFee !== undefined) $set.platformFee = body.platformFee;

        if (body.groceryFreePlatformFee !== undefined) {
            $set.groceryFreePlatformFee = Boolean(body.groceryFreePlatformFee);
        }

        if (body.surgeTitle === null) $unset.surgeTitle = 1;
        else if (body.surgeTitle !== undefined) $set.surgeTitle = body.surgeTitle;

        if (body.gstRate === null) $unset.gstRate = 1;
        else if (body.gstRate !== undefined) $set.gstRate = body.gstRate;

        if (body.codLimit === null) $unset.codLimit = 1;
        else if (body.codLimit !== undefined) $set.codLimit = body.codLimit;

        if (body.codCharge !== undefined) $set.codCharge = body.codCharge;
        if (body.prepaidDiscount !== undefined) $set.prepaidDiscount = body.prepaidDiscount;

        if (body.isActive !== undefined) $set.isActive = body.isActive;

        const update = {};
        if (Object.keys($set).length) update.$set = $set;
        if (Object.keys($unset).length) update.$unset = $unset;
        if (!Object.keys(update).length) return existing.toObject();

        const updated = await FoodFeeSettings.findByIdAndUpdate(existing._id, update, { new: true }).lean();
        return updated;
    }

    const payload = {
        deliveryFeeRanges: body.deliveryFeeRanges ?? [],
        deliveryFeeComputationMode: body.deliveryFeeComputationMode || 'distance_order_value',
        distanceOrderDeliveryFeeRules: [],
        distanceSlabAdminDeliveryCommission: body.distanceSlabAdminDeliveryCommission ?? [],
        additionalCharges: body.additionalCharges ?? [],
        deliveryPartnerIncentiveRule: body.deliveryPartnerIncentiveRule ?? {
            isEnabled: false,
            minOrderAmount: 0,
            incentivePercent: 0
        },
        isActive: body.isActive !== false
    };
    if (body.deliveryFee !== undefined && body.deliveryFee !== null) payload.deliveryFee = body.deliveryFee;
    if (body.freeDeliveryThreshold !== undefined && body.freeDeliveryThreshold !== null) payload.freeDeliveryThreshold = body.freeDeliveryThreshold;
    if (body.platformFee !== undefined && body.platformFee !== null) payload.platformFee = body.platformFee;
    if (body.groceryFreePlatformFee !== undefined) payload.groceryFreePlatformFee = Boolean(body.groceryFreePlatformFee);
    if (body.surgeTitle !== undefined && body.surgeTitle !== null) payload.surgeTitle = body.surgeTitle;
    if (body.gstRate !== undefined && body.gstRate !== null) payload.gstRate = body.gstRate;
    if (body.codLimit !== undefined && body.codLimit !== null) payload.codLimit = body.codLimit;
    if (body.codCharge !== undefined) payload.codCharge = body.codCharge;
    if (body.prepaidDiscount !== undefined) payload.prepaidDiscount = body.prepaidDiscount;

    const created = await FoodFeeSettings.create(payload);
    return created.toObject();
}

// ----- Referral Settings (admin) -----
export async function getReferralSettings() {
    const doc = await FoodReferralSettings.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
    return { referralSettings: doc || null };
}

export async function upsertReferralSettings(body = {}) {
    const existing = await FoodReferralSettings.findOne({ isActive: true }).sort({ createdAt: -1 });
    if (existing) {
        const $set = {};

        if (body.referralRewardUser !== undefined) $set.referralRewardUser = Math.max(0, Number(body.referralRewardUser) || 0);
        if (body.referralRewardDelivery !== undefined) $set.referralRewardDelivery = Math.max(0, Number(body.referralRewardDelivery) || 0);
        if (body.referralLimitUser !== undefined) $set.referralLimitUser = Math.max(0, Number(body.referralLimitUser) || 0);
        if (body.referralLimitDelivery !== undefined) $set.referralLimitDelivery = Math.max(0, Number(body.referralLimitDelivery) || 0);
        if (body.isActive !== undefined) $set.isActive = Boolean(body.isActive);

        if (!Object.keys($set).length) return existing.toObject();
        const updated = await FoodReferralSettings.findByIdAndUpdate(existing._id, { $set }, { new: true }).lean();
        return updated;
    }

    const created = await FoodReferralSettings.create({
        referralRewardUser: Math.max(0, Number(body.referralRewardUser) || 0),
        referralRewardDelivery: Math.max(0, Number(body.referralRewardDelivery) || 0),
        referralLimitUser: Math.max(0, Number(body.referralLimitUser) || 0),
        referralLimitDelivery: Math.max(0, Number(body.referralLimitDelivery) || 0),
        isActive: body.isActive !== false
    });
    return created.toObject();
}

// ----- Safety / Emergency Reports (admin) -----
export async function getSafetyEmergencyReports(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 100);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = {};
    if (query.status && ['unread', 'read', 'urgent', 'resolved'].includes(String(query.status))) {
        filter.status = String(query.status);
    }
    if (query.priority && ['low', 'medium', 'high', 'critical'].includes(String(query.priority))) {
        filter.priority = String(query.priority);
    }
    if (query.search && String(query.search).trim()) {
        const raw = String(query.search).trim().slice(0, 120);
        const term = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
            { userName: { $regex: term, $options: 'i' } },
            { userEmail: { $regex: term, $options: 'i' } },
            { message: { $regex: term, $options: 'i' } }
        ];
    }

    const [list, total] = await Promise.all([
        FoodSafetyEmergencyReport.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
        FoodSafetyEmergencyReport.countDocuments(filter)
    ]);

    return {
        safetyEmergencies: list || [],
        pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 }
    };
}

export async function updateSafetyEmergencyStatus(id, status) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) throw new ValidationError('Invalid report id');
    const next = String(status);
    if (!['unread', 'read', 'urgent', 'resolved'].includes(next)) throw new ValidationError('Invalid status');
    const updated = await FoodSafetyEmergencyReport.findByIdAndUpdate(
        id,
        { $set: { status: next } },
        { new: true }
    ).lean();
    return updated;
}

export async function updateSafetyEmergencyPriority(id, priority) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) throw new ValidationError('Invalid report id');
    const next = String(priority);
    if (!['low', 'medium', 'high', 'critical'].includes(next)) throw new ValidationError('Invalid priority');
    const updated = await FoodSafetyEmergencyReport.findByIdAndUpdate(
        id,
        { $set: { priority: next } },
        { new: true }
    ).lean();
    return updated;
}

export async function deleteSafetyEmergencyReport(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) throw new ValidationError('Invalid report id');
    const deleted = await FoodSafetyEmergencyReport.findByIdAndDelete(id).lean();
    return deleted;
}

export async function getContactMessages(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 100);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    // Fix old records with 'User' instead of 'FoodUser' for population to work
    await FeedbackExperience.updateMany({ userModel: 'User' }, { $set: { userModel: 'FoodUser' } });

    const filter = {};
    if (query.rating && !isNaN(query.rating)) {
        filter.rating = parseInt(query.rating);
    }

    if (query.search && String(query.search).trim()) {
        const term = String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(term, 'i');

        const [users, restaurants, partners] = await Promise.all([
            FoodUser.find({
                $or: [{ name: searchRegex }, { email: searchRegex }, { phone: searchRegex }]
            }).select('_id').lean(),
            FoodRestaurant.find({
                $or: [{ restaurantName: searchRegex }, { ownerEmail: searchRegex }, { ownerPhone: searchRegex }]
            }).select('_id').lean(),
            FoodDeliveryPartner.find({
                $or: [{ name: searchRegex }, { email: searchRegex }, { phone: searchRegex }]
            }).select('_id').lean()
        ]);

        filter.$or = [
            { comment: searchRegex },
            { userId: { $in: [...users.map(u => u._id), ...restaurants.map(r => r._id), ...partners.map(p => p._id)] } }
        ];
    }

    const [list, total] = await Promise.all([
        FeedbackExperience.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('userId')
            .lean(),
        FeedbackExperience.countDocuments(filter)
    ]);

    const reviews = list.map((doc) => {
        const user = (doc.userId && typeof doc.userId === 'object') ? doc.userId : {};
        return {
            _id: doc._id,
            customer: {
                name: user.name || user.restaurantName || 'Unknown',
                email: user.email || user.ownerEmail || 'N/A',
                phone: user.phone || user.ownerPhone || 'N/A'
            },
            comment: doc.comment || '',
            rating: doc.rating || 0,
            submittedAt: doc.createdAt,
            module: doc.module
        };
    });

    return {
        reviews,
        pagination: {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit) || 1
        }
    };
}

// ----- Delivery Cash Limit (admin) -----
export async function getDeliveryCashLimitSettings() {
    const doc = await FoodDeliveryCashLimit.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
    const settings = doc || { deliveryCashLimit: 0, deliveryWithdrawalLimit: 100, isActive: true };
    return {
        deliveryCashLimit: Number(settings.deliveryCashLimit) || 0,
        deliveryWithdrawalLimit: Number(settings.deliveryWithdrawalLimit) || 100
    };
}

export async function upsertDeliveryCashLimitSettings(body = {}) {
    const existing = await FoodDeliveryCashLimit.findOne({ isActive: true }).sort({ createdAt: -1 });
    const nextCashLimit = body.deliveryCashLimit;
    const nextWithdrawalLimit = body.deliveryWithdrawalLimit;

    if (existing) {
        if (nextCashLimit !== undefined) existing.deliveryCashLimit = Math.max(0, Number(nextCashLimit) || 0);
        if (nextWithdrawalLimit !== undefined) existing.deliveryWithdrawalLimit = Math.max(0, Number(nextWithdrawalLimit) || 0);
        await existing.save();
        return {
            deliveryCashLimit: existing.deliveryCashLimit,
            deliveryWithdrawalLimit: existing.deliveryWithdrawalLimit
        };
    }

    const created = await FoodDeliveryCashLimit.create({
        deliveryCashLimit: nextCashLimit !== undefined ? Math.max(0, Number(nextCashLimit) || 0) : 0,
        deliveryWithdrawalLimit: nextWithdrawalLimit !== undefined ? Math.max(0, Number(nextWithdrawalLimit) || 0) : 100,
        isActive: true
    });

    return {
        deliveryCashLimit: created.deliveryCashLimit,
        deliveryWithdrawalLimit: created.deliveryWithdrawalLimit
    };
}

export async function getRestaurantWithdrawalSettings() {
    const doc = await FoodRestaurantWithdrawalSetting.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
    const settings = doc || { minimumWithdrawalAmount: 0, isActive: true };
    return {
        minimumWithdrawalAmount: Number(settings.minimumWithdrawalAmount) || 0
    };
}

export async function upsertRestaurantWithdrawalSettings(body = {}) {
    const rawAmount = body.minimumWithdrawalAmount;
    const parsedAmount = Number(rawAmount);

    if (!Number.isInteger(parsedAmount) || parsedAmount < 0) {
        throw new ValidationError('Minimum withdrawal amount must be a whole number greater than or equal to 0');
    }

    const existing = await FoodRestaurantWithdrawalSetting.findOne({ isActive: true }).sort({ createdAt: -1 });

    if (existing) {
        existing.minimumWithdrawalAmount = parsedAmount;
        await existing.save();
        return {
            minimumWithdrawalAmount: existing.minimumWithdrawalAmount
        };
    }

    const created = await FoodRestaurantWithdrawalSetting.create({
        minimumWithdrawalAmount: parsedAmount,
        isActive: true
    });

    return {
        minimumWithdrawalAmount: created.minimumWithdrawalAmount
    };
}

// ----- Delivery Emergency Help (admin) -----
export async function getDeliveryEmergencyHelp() {
    const doc = await FoodDeliveryEmergencyHelp.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
    const data = doc || {
        medicalEmergency: '',
        accidentHelpline: '',
        contactPolice: '',
        insurance: '',
        isActive: true
    };
    return {
        medicalEmergency: data.medicalEmergency || '',
        accidentHelpline: data.accidentHelpline || '',
        contactPolice: data.contactPolice || '',
        insurance: data.insurance || ''
    };
}

export async function upsertDeliveryEmergencyHelp(body = {}) {
    const existing = await FoodDeliveryEmergencyHelp.findOne({ isActive: true }).sort({ createdAt: -1 });
    if (existing) {
        if (body.medicalEmergency !== undefined) existing.medicalEmergency = String(body.medicalEmergency || '').trim();
        if (body.accidentHelpline !== undefined) existing.accidentHelpline = String(body.accidentHelpline || '').trim();
        if (body.contactPolice !== undefined) existing.contactPolice = String(body.contactPolice || '').trim();
        if (body.insurance !== undefined) existing.insurance = String(body.insurance || '').trim();
        await existing.save();
        return {
            medicalEmergency: existing.medicalEmergency || '',
            accidentHelpline: existing.accidentHelpline || '',
            contactPolice: existing.contactPolice || '',
            insurance: existing.insurance || ''
        };
    }
    const created = await FoodDeliveryEmergencyHelp.create({
        medicalEmergency: String(body.medicalEmergency || '').trim(),
        accidentHelpline: String(body.accidentHelpline || '').trim(),
        contactPolice: String(body.contactPolice || '').trim(),
        insurance: String(body.insurance || '').trim(),
        isActive: true
    });
    return {
        medicalEmergency: created.medicalEmergency || '',
        accidentHelpline: created.accidentHelpline || '',
        contactPolice: created.contactPolice || '',
        insurance: created.insurance || ''
    };
}

export async function getRestaurantReviews(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = {
        'ratings.restaurant.rating': { $exists: true, $ne: null }
    };

    if (query.search && String(query.search).trim()) {
        const term = String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(term, 'i');

        const restaurants = await FoodRestaurant.find({
            $or: [{ restaurantName: searchRegex }]
        }).select('_id').lean();

        const customers = await FoodUser.find({
            $or: [{ name: searchRegex }, { email: searchRegex }]
        }).select('_id').lean();

        filter.$or = [
            { orderId: searchRegex },
            { 'ratings.restaurant.comment': searchRegex },
            { restaurantId: { $in: restaurants.map(r => r._id) } },
            { userId: { $in: customers.map(c => c._id) } }
        ];
    }

    const [docs, total] = await Promise.all([
        FoodOrder.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('userId', 'name email phone')
            .populate('restaurantId', 'restaurantName')
            .select('orderId userId restaurantId ratings.restaurant createdAt')
            .lean(),
        FoodOrder.countDocuments(filter)
    ]);

    const reviews = docs.map((doc, index) => ({
        sl: skip + index + 1,
        orderId: doc.orderId,
        restaurant: doc.restaurantId?.restaurantName || 'Unknown',
        restaurantId: doc.restaurantId?._id || 'N/A',
        customer: doc.userId?.name || 'Unknown',
        customerId: doc.userId?._id || 'N/A',
        review: doc.ratings?.restaurant?.comment || '',
        rating: doc.ratings?.restaurant?.rating || 0,
        submittedAt: doc.createdAt
    }));

    return { reviews, total, page, limit };
}

export async function getRestaurantById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    return FoodRestaurant.findById(id)
        .select('-__v')
        .populate('zoneId', 'name zoneName serviceLocation isActive')
        .lean();
}

export async function getRestaurantAnalytics(restaurantId) {
    if (!restaurantId || !mongoose.Types.ObjectId.isValid(restaurantId)) return null;
    const rId = new mongoose.Types.ObjectId(restaurantId);

    const [restaurant, commissionDoc, orders, txRows] = await Promise.all([
        FoodRestaurant.findById(rId).lean(),
        FoodRestaurantCommission.findOne({ restaurantId: rId, status: { $ne: false } }).lean(),
        FoodOrder.find({ restaurantId: rId }).lean(),
        FoodTransaction.find({ restaurantId: rId })
            .populate('orderId', 'orderStatus createdAt pricing')
            .sort({ createdAt: -1 })
            .lean(),
    ]);

    if (!restaurant) return null;

    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();

    const completedOrders = orders.filter(o => o.orderStatus === 'delivered');
    const cancelledOrders = orders.filter(o => ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'].includes(o.orderStatus));

    // Money metrics should come from the ledger (FoodTransaction), not FoodOrder.
    const completedTx = (txRows || []).filter((tx) => {
        const orderStatus = tx?.orderId?.orderStatus;
        if (orderStatus) return orderStatus === 'delivered';
        return tx?.status === 'captured' || tx?.status === 'authorized' || tx?.status === 'settled';
    });

    const sum = (arr, pick) => (arr || []).reduce((s, it) => s + (Number(pick(it)) || 0), 0);

    // 1) Total order value (gross customer paid)
    const totalRevenue = sum(completedTx, (tx) => tx?.amounts?.totalCustomerPaid ?? tx?.pricing?.total ?? tx?.orderId?.pricing?.total);

    // 2) Restaurant share (payout to restaurant)
    const restaurantEarning = sum(completedTx, (tx) => tx?.amounts?.restaurantShare);

    // 3) Restaurant commission paid to admin
    const totalCommission = sum(completedTx, (tx) => tx?.amounts?.restaurantCommission ?? tx?.pricing?.restaurantCommission);

    // 4) Restaurant profit (in this system, equals restaurant share)
    const restaurantProfit = restaurantEarning;

    const monthlyOrdersList = orders.filter(o => {
        const d = new Date(o.createdAt);
        return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
    });
    const monthlyCompletedTx = completedTx.filter((tx) => {
        const d = new Date(tx?.createdAt || tx?.orderId?.createdAt || 0);
        return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
    });
    const monthlyProfit = sum(monthlyCompletedTx, (tx) => tx?.amounts?.restaurantShare);

    const yearlyOrdersList = orders.filter(o => {
        const d = new Date(o.createdAt);
        return d.getFullYear() === currentYear;
    });
    const yearlyCompletedTx = completedTx.filter((tx) => {
        const d = new Date(tx?.createdAt || tx?.orderId?.createdAt || 0);
        return d.getFullYear() === currentYear;
    });
    const yearlyProfit = sum(yearlyCompletedTx, (tx) => tx?.amounts?.restaurantShare);

    const totalOrdersCount = orders.length;
    const avgOrderValue = completedTx.length > 0 ? totalRevenue / completedTx.length : 0;

    const uniqueCustomers = new Set(orders.map(o => String(o.userId))).size;
    const customerOrderCounts = orders.reduce((acc, o) => {
        const uid = String(o.userId);
        acc[uid] = (acc[uid] || 0) + 1;
        return acc;
    }, {});
    const repeatCustomers = Object.values(customerOrderCounts).filter(count => count > 1).length;

    // 5) Restaurant commission percent
    const commissionType = commissionDoc?.defaultCommission?.type || 'percentage';
    const commissionValue = Number(commissionDoc?.defaultCommission?.value || 0) || 0;
    const completedSubtotal = sum(completedTx, (tx) => tx?.pricing?.subtotal ?? tx?.orderId?.pricing?.subtotal);
    const computedCommissionPercent =
        commissionType === 'percentage'
            ? commissionValue
            : (completedSubtotal > 0 ? (totalCommission / completedSubtotal) * 100 : 0);

    const analytics = {
        totalOrders: totalOrdersCount,
        cancelledOrders: cancelledOrders.length,
        completedOrders: completedOrders.length,
        averageRating: Number(restaurant.rating || 0),
        totalRatings: Number(restaurant.totalRatings || 0),
        commissionPercentage: computedCommissionPercent,
        monthlyProfit,
        yearlyProfit,
        averageOrderValue: avgOrderValue,
        totalRevenue,
        totalCommission,
        restaurantEarning, // restaurant share
        restaurantProfit,
        monthlyOrders: monthlyOrdersList.length,
        yearlyOrders: yearlyOrdersList.length,
        averageMonthlyProfit: monthlyProfit, // Placeholder: can be improved if historical data exists
        averageYearlyProfit: yearlyProfit,   // Placeholder: can be improved if historical data exists
        status: restaurant.status === 'approved' ? 'active' : 'inactive',
        joinDate: restaurant.createdAt,
        totalCustomers: uniqueCustomers,
        repeatCustomers,
        cancellationRate: totalOrdersCount > 0 ? (cancelledOrders.length / totalOrdersCount) * 100 : 0,
        completionRate: totalOrdersCount > 0 ? (completedOrders.length / totalOrdersCount) * 100 : 0
    };

    const paymentSummary = {
        // Pricing (what customer paid components)
        subtotal: sum(completedTx, (tx) => tx?.pricing?.subtotal ?? tx?.orderId?.pricing?.subtotal),
        tax: sum(completedTx, (tx) => tx?.pricing?.tax ?? tx?.amounts?.taxAmount ?? tx?.orderId?.pricing?.tax),
        packagingFee: sum(completedTx, (tx) => tx?.pricing?.packagingFee ?? tx?.orderId?.pricing?.packagingFee),
        deliveryFee: sum(completedTx, (tx) => tx?.pricing?.deliveryFee ?? tx?.orderId?.pricing?.deliveryFee),
        platformFee: sum(completedTx, (tx) => tx?.pricing?.platformFee ?? tx?.orderId?.pricing?.platformFee),
        discount: sum(completedTx, (tx) => tx?.pricing?.discount ?? tx?.orderId?.pricing?.discount),
        total: totalRevenue,
        currency: 'INR',

        // Split (who got what)
        restaurantShare: restaurantEarning,
        restaurantCommission: totalCommission,
        riderShare: sum(completedTx, (tx) => tx?.amounts?.riderShare),
        platformNetProfit: sum(completedTx, (tx) => tx?.amounts?.platformNetProfit),
    };

    return { restaurant, analytics, paymentSummary };
}

export async function getRestaurantMenuById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodRestaurant.findById(id).select('menu').lean();
    if (!doc) return null;
    return doc.menu || { sections: [] };
}

export async function updateRestaurantMenuById(id, menu) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodRestaurant.findById(id);
    if (!doc) return null;
    const sections = Array.isArray(menu?.sections) ? menu.sections : [];
    doc.menu = { sections };
    await doc.save();
    return doc.menu || { sections: [] };
}

export async function getPendingRestaurants(adminContext = null) {
    // Demo (Dev Mode) outlets sit in 'pending' while switched off; they are not real applications.
    const filter = { status: { $in: ['pending', 'rejected'] }, isDemo: { $ne: true } };

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return [];
        }
        filter.zoneId = { $in: zoneObjectIds };
    }

    const restaurants = await FoodRestaurant.find(filter)
        .populate('zoneId', 'name zoneName')
        .sort({ createdAt: -1 })
        .lean();
    return restaurants.map((r, i) => ({
        ...r,
        sl: i + 1,
        zone: r.zoneId?.zoneName || r.zoneId?.name || null,
    }));
}

/**
 * Zone-restricted subadmins may only manage restaurants/stores inside their assigned zones.
 * Super admins (and callers without an admin context) are unrestricted.
 */
export async function assertAdminCanManageRestaurant(restaurantId, adminContext = null) {
    if (!adminContext || isSuperAdminLike(adminContext)) return;
    if (!restaurantId || !mongoose.Types.ObjectId.isValid(String(restaurantId))) return;
    const allowed = normalizeObjectIdList(adminContext.food_zone_ids || adminContext.zone_ids || []).map((z) => String(z));
    const restaurant = await FoodRestaurant.findById(restaurantId).select('zoneId').lean();
    if (!restaurant) return; // let the handler answer 404
    if (!restaurant.zoneId || !allowed.includes(String(restaurant.zoneId))) {
        throw new ForbiddenError('You do not have permission to manage restaurants outside your assigned zones');
    }
}

export async function assertAdminCanManageFood(foodId, adminContext = null) {
    if (!adminContext || isSuperAdminLike(adminContext)) return;
    if (!foodId || !mongoose.Types.ObjectId.isValid(String(foodId))) return;
    const food = await FoodItem.findById(foodId).select('restaurantId').lean();
    if (!food) return;
    await assertAdminCanManageRestaurant(food.restaurantId, adminContext);
}

export async function updateRestaurantById(id, body = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodRestaurant.findById(id);
    if (!doc) return null;

    const toStr = (v) => (v != null ? String(v).trim() : '');
    const toFinite = (v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    };

    if (body.name !== undefined || body.restaurantName !== undefined) {
        const name = toStr(body.name !== undefined ? body.name : body.restaurantName);
        if (!name) throw new ValidationError('Restaurant name cannot be empty');
        doc.restaurantName = name;
    }

    if (body.ownerName !== undefined) doc.ownerName = toStr(body.ownerName);
    if (body.ownerEmail !== undefined) doc.ownerEmail = toStr(body.ownerEmail).toLowerCase();
    if (body.ownerPhone !== undefined) doc.ownerPhone = toStr(body.ownerPhone);
    if (body.primaryContactNumber !== undefined) doc.primaryContactNumber = toStr(body.primaryContactNumber);

    if (body.pureVegRestaurant !== undefined) {
        doc.pureVegRestaurant = parseBooleanLike(body.pureVegRestaurant, 'pureVegRestaurant');
    }

    if (body.pricingAttributes !== undefined) {
        if (Array.isArray(body.pricingAttributes)) {
            doc.pricingAttributes = body.pricingAttributes.filter(a => ['same_price', 'no_packaging'].includes(a));
        } else if (typeof body.pricingAttributes === 'string') {
            doc.pricingAttributes = body.pricingAttributes
                .split(',')
                .map(s => s.trim())
                .filter(a => ['same_price', 'no_packaging'].includes(a));
        } else {
            throw new ValidationError('pricingAttributes must be an array or comma-separated string');
        }
    }

    if (body.isAcceptingOrders !== undefined) {
        doc.isAcceptingOrders = parseBooleanLike(body.isAcceptingOrders, 'isAcceptingOrders');
    }

    if (body.isSponsored !== undefined) {
        doc.isSponsored = parseBooleanLike(body.isSponsored, 'isSponsored');
    }

    if (body.isRestaurant !== undefined) {
        doc.isRestaurant = parseBooleanLike(body.isRestaurant, 'isRestaurant');
    }

    let accessChange = null;
    // The edit form sends `isActive`; a restaurant is "active" when its status is approved
    // (same mapping as updateRestaurantStatus). Only flip it when the value actually changes.
    if (body.isActive !== undefined) {
        const wantActive = parseBooleanLike(body.isActive, 'isActive');
        const currentlyActive = doc.status === 'approved';
        if (wantActive !== currentlyActive) {
            accessChange = { banned: !wantActive };
            doc.status = wantActive ? 'approved' : 'rejected';
            if (wantActive) {
                doc.approvedAt = new Date();
                doc.rejectedAt = undefined;
                doc.rejectionReason = undefined;
            } else {
                doc.rejectedAt = new Date();
                doc.rejectionReason = RESTAURANT_BANNED_REASON;
            }
        }
    }

    if (body.cuisines !== undefined) {
        if (Array.isArray(body.cuisines)) {
            doc.cuisines = body.cuisines
                .map((c) => toStr(c))
                .filter(Boolean)
                .slice(0, 50);
        } else if (typeof body.cuisines === 'string') {
            doc.cuisines = body.cuisines
                .split(',')
                .map((c) => toStr(c))
                .filter(Boolean)
                .slice(0, 50);
        } else {
            throw new ValidationError('cuisines must be an array or comma-separated string');
        }
    }

    if (body.openingTime !== undefined) doc.openingTime = normalizeRestaurantTime(body.openingTime) || '';
    if (body.closingTime !== undefined) doc.closingTime = normalizeRestaurantTime(body.closingTime) || '';
    validateOpeningClosingTimes(doc.openingTime, doc.closingTime);
    if (body.openDays !== undefined && Array.isArray(body.openDays)) {
        doc.openDays = body.openDays.map(d => toStr(d)).filter(Boolean);
    }
    if (body.offer !== undefined) doc.offer = toStr(body.offer);

    if (body.estimatedDeliveryTime !== undefined) {
        doc.estimatedDeliveryTime = toStr(body.estimatedDeliveryTime);
    }
    if (body.estimatedDeliveryTimeMinutes !== undefined) {
        const minutes = toFiniteNumber(body.estimatedDeliveryTimeMinutes);
        if (minutes === null) {
            doc.estimatedDeliveryTimeMinutes = undefined;
        } else if (minutes < 0) {
            throw new ValidationError('estimatedDeliveryTimeMinutes must be >= 0');
        } else {
            doc.estimatedDeliveryTimeMinutes = Math.round(minutes);
        }
    }

    // Business & Docs
    if (body.panNumber !== undefined) doc.panNumber = toStr(body.panNumber);
    if (body.nameOnPan !== undefined) doc.nameOnPan = toStr(body.nameOnPan);
    if (body.gstRegistered !== undefined) doc.gstRegistered = parseBooleanLike(body.gstRegistered, 'gstRegistered');
    if (body.gstNumber !== undefined) doc.gstNumber = toStr(body.gstNumber);
    if (body.gstLegalName !== undefined) doc.gstLegalName = toStr(body.gstLegalName);
    if (body.gstAddress !== undefined) doc.gstAddress = toStr(body.gstAddress);
    if (body.fssaiNumber !== undefined) doc.fssaiNumber = toStr(body.fssaiNumber);
    if (body.fssaiExpiry !== undefined) doc.fssaiExpiry = body.fssaiExpiry ? new Date(body.fssaiExpiry) : undefined;

    // Bank Details
    if (body.accountNumber !== undefined) doc.accountNumber = toStr(body.accountNumber);
    if (body.ifscCode !== undefined) doc.ifscCode = toStr(body.ifscCode);
    if (body.accountHolderName !== undefined) doc.accountHolderName = toStr(body.accountHolderName);
    if (body.accountType !== undefined) doc.accountType = toStr(body.accountType);

    // Featured Info
    if (body.featuredDish !== undefined) doc.featuredDish = toStr(body.featuredDish);
    if (body.featuredPrice !== undefined) doc.featuredPrice = toFinite(body.featuredPrice);

    // Images
    const getUrl = (v) => (v && typeof v === 'object' ? v.url : v);
    if (body.profileImage !== undefined) doc.profileImage = toStr(getUrl(body.profileImage)) || undefined;
    if (body.panImage !== undefined) doc.panImage = toStr(getUrl(body.panImage)) || undefined;
    if (body.gstImage !== undefined) doc.gstImage = toStr(getUrl(body.gstImage)) || undefined;
    if (body.fssaiImage !== undefined) doc.fssaiImage = toStr(getUrl(body.fssaiImage)) || undefined;

    if (body.menuImages !== undefined) {
        if (Array.isArray(body.menuImages)) {
            doc.menuImages = body.menuImages.map(m => toStr(getUrl(m))).filter(Boolean);
        } else {
            doc.menuImages = [toStr(getUrl(body.menuImages))].filter(Boolean);
        }
    }

    await doc.save();
    if (accessChange) await applyRestaurantAccessChange(doc._id, accessChange);

    // Bank/UPI details entered by an admin must also prove they belong to the restaurant.
    if (['accountNumber', 'ifscCode', 'upiId'].some((k) => body[k] !== undefined)) {
        const { verifyRestaurantPayoutAccount } = await import('../../restaurant/services/restaurant.service.js');
        await verifyRestaurantPayoutAccount(id);
    }
    return FoodRestaurant.findById(id).select('-__v').populate('zoneId', 'name zoneName serviceLocation isActive').lean();
}

/**
 * After a ban or unban: customers see the change at once, and a banned restaurant is logged out on every device
 * (live event for open apps, push for closed ones; the auth middleware rejects anything that still gets through).
 * Best effort: the saved status is what counts, so nothing here may fail the admin's request.
 */
async function applyRestaurantAccessChange(restaurantId, { banned }) {
    try {
        const { invalidateCache } = await import('../../../../middleware/cache.js');
        await Promise.all(['restaurants*', 'restaurant_detail:*', 'restaurant_menu:*'].map((key) => invalidateCache(key)));
    } catch (err) {
        logger.warn(`Restaurant cache refresh failed: ${err.message}`);
    }
    if (!banned) return;

    try {
        await FoodRefreshToken.deleteMany({ userId: restaurantId });
    } catch (err) {
        logger.warn(`Could not drop sessions of banned restaurant ${restaurantId}: ${err.message}`);
    }
    const data = { type: 'account_status_changed', status: 'banned' };
    try {
        const { getIO, rooms } = await import('../../../../config/socket.js');
        getIO()?.to(rooms.restaurant(restaurantId)).emit('account_status_changed', { ...data, message: RESTAURANT_BLOCKED_MESSAGE });
    } catch (err) {
        logger.warn(`Live logout of restaurant ${restaurantId} failed: ${err.message}`);
    }
    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'RESTAURANT', ownerId: restaurantId },
            { title: 'Account blocked', body: RESTAURANT_BLOCKED_MESSAGE, data },
        );
    } catch (err) {
        logger.warn(`Ban notification to restaurant ${restaurantId} failed: ${err.message}`);
    }
}

export async function updateRestaurantStatus(id, body = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const raw = body.status !== undefined ? body.status : body.isActive;
    const isActive = parseBooleanLike(raw, 'status');

    const updated = await FoodRestaurant.findByIdAndUpdate(
        id,
        isActive
            ? { $set: { status: 'approved', approvedAt: new Date() }, $unset: { rejectedAt: 1, rejectionReason: 1 } }
            : { $set: { status: 'rejected', rejectedAt: new Date(), rejectionReason: RESTAURANT_BANNED_REASON } },
        { new: true, runValidators: false }
    ).lean();
    if (updated) await applyRestaurantAccessChange(updated._id, { banned: !isActive });
    return updated;
}

export async function deleteRestaurant(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const deleted = await FoodRestaurant.findByIdAndDelete(id).lean();
    if (!deleted) return null;

    await Promise.allSettled([
        FoodItem.deleteMany({ restaurantId: id }),
        FoodCategory.deleteMany({ restaurantId: id }),
        FoodAddon.deleteMany({ restaurantId: id }),
        FoodOffer.deleteMany({ restaurantId: id }),
        FoodRestaurantCommission.deleteMany({ restaurantId: id })
    ]);

    return deleted;
}

export async function updateRestaurantLocation(id, body = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodRestaurant.findById(id);
    if (!doc) return null;

    const source = (body.location && typeof body.location === 'object') ? body.location : body;
    const toStr = (v) => (v != null ? String(v).trim() : '');

    const coordinates = Array.isArray(source.coordinates) ? source.coordinates : [];
    const lngFromCoordinates = toFiniteNumber(coordinates[0]);
    const latFromCoordinates = toFiniteNumber(coordinates[1]);
    const latitude = toFiniteNumber(source.latitude ?? latFromCoordinates);
    const longitude = toFiniteNumber(source.longitude ?? lngFromCoordinates);

    const addressLine1 = toStr(source.addressLine1 || source.formattedAddress || source.address);
    const addressLine2 = toStr(source.addressLine2);
    const area = toStr(source.area);
    const city = toStr(source.city);
    const state = toStr(source.state);
    const pincode = toStr(source.pincode || source.zipCode || source.postalCode);
    const landmark = toStr(source.landmark);
    const formattedAddress = toStr(source.formattedAddress || source.address || addressLine1);

    if (!doc.location || typeof doc.location !== 'object') {
        doc.location = { type: 'Point' };
    }
    doc.location.type = 'Point';
    if (latitude !== null && longitude !== null) {
        doc.location.latitude = latitude;
        doc.location.longitude = longitude;
        doc.location.coordinates = [longitude, latitude];
    }
    doc.location.formattedAddress = formattedAddress;
    doc.location.address = toStr(source.address || formattedAddress);
    doc.location.addressLine1 = addressLine1;
    doc.location.addressLine2 = addressLine2;
    doc.location.area = area;
    doc.location.city = city;
    doc.location.state = state;
    doc.location.pincode = pincode;
    doc.location.landmark = landmark;

    // Keep flat fields in sync for legacy readers.
    doc.addressLine1 = addressLine1;
    doc.addressLine2 = addressLine2;
    doc.area = area;
    doc.city = city;
    doc.state = state;
    doc.pincode = pincode;
    doc.landmark = landmark;

    if (body.zoneId !== undefined) {
        const zoneId = String(body.zoneId || '').trim();
        if (!zoneId) {
            doc.zoneId = undefined;
        } else if (!mongoose.Types.ObjectId.isValid(zoneId)) {
            throw new ValidationError('Invalid zoneId');
        } else {
            doc.zoneId = new mongoose.Types.ObjectId(zoneId);
        }
    }

    await doc.save();
    return FoodRestaurant.findById(id).select('-__v').populate('zoneId', 'name zoneName serviceLocation isActive').lean();
}

// ----- Categories -----
export async function getCategories(query, adminContext = null) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = {};

    // Subadmin zone-scoping
    const isSubadmin = adminContext && !isSuperAdminLike(adminContext);
    let zoneObjectIds = [];
    let zoneRestaurantIds = [];

    if (isSubadmin) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return { categories: [], total: 0, page, limit };
        }
        const zoneRestaurants = await FoodRestaurant.find({ zoneId: { $in: zoneObjectIds } }).select('_id').lean();
        zoneRestaurantIds = zoneRestaurants.map(r => r._id);
    }

    if (query.search && String(query.search).trim()) {
        const term = String(query.search).trim();
        filter.$or = [{ name: { $regex: term, $options: 'i' } }];
    }

    if (query.section === 'food' || query.section === 'grocery') {
        filter.$and = [...(filter.$and || []), categorySectionFilter(query.section)];
    }

    // globalOnly=true => hide restaurant/store-owned categories; only admin/global ones are returned.
    const globalOnly = query.globalOnly === true || query.globalOnly === 'true' || query.globalOnly === '1';
    if (globalOnly) {
        filter.$and = [...(filter.$and || []), {
            $or: [{ restaurantId: { $exists: false } }, { restaurantId: null }]
        }];
    }

    // Optional zone filter for admin list.
    // - zoneId=global => only global categories (zoneId missing)
    // - zoneId=<ObjectId> => only categories bound to that zone or restaurants in that zone
    if (query.zoneId && String(query.zoneId).trim()) {
        const zid = String(query.zoneId).trim();
        if (zid === 'global') {
            // Restaurant-owned categories are not global even when they have no zone.
            filter.$and = [...(filter.$and || []), {
                $or: [{ zoneId: { $exists: false } }, { zoneId: null }]
            }, {
                $or: [{ restaurantId: { $exists: false } }, { restaurantId: null }]
            }];
        } else if (mongoose.Types.ObjectId.isValid(zid)) {
            const reqZoneObjectId = new mongoose.Types.ObjectId(zid);
            if (isSubadmin && !zoneObjectIds.map(String).includes(zid)) {
                return { categories: [], total: 0, page, limit };
            }
            const reqZoneRestaurants = await FoodRestaurant.find({ zoneId: reqZoneObjectId }).select('_id').lean();
            const reqZoneRestIds = reqZoneRestaurants.map(r => r._id);

            filter.$and = [...(filter.$and || []), {
                $or: [
                    { zoneId: reqZoneObjectId },
                    { restaurantId: { $in: reqZoneRestIds } },
                    { createdByRestaurantId: { $in: reqZoneRestIds } }
                ]
            }];
        }
    } else if (isSubadmin) {
        filter.$and = [...(filter.$and || []), {
            $or: [
                { isGlobal: true },
                { zoneId: { $exists: false } },
                { zoneId: null },
                { zoneId: { $in: zoneObjectIds } },
                { restaurantId: { $in: zoneRestaurantIds } },
                { createdByRestaurantId: { $in: zoneRestaurantIds } }
            ]
        }];
    }

    if (query.approvalStatus) {
        const approvalStatus = String(query.approvalStatus);
        if (approvalStatus === 'pending') {
            filter.$and = [...(filter.$and || []), {
                $or: [
                    { approvalStatus: 'pending' },
                    { approvalStatus: { $exists: false }, isApproved: false }
                ]
            }];
        } else {
            filter.approvalStatus = approvalStatus;
        }
    } else if (query.isApproved !== undefined) {
        if (query.isApproved === true) {
            filter.$and = [...(filter.$and || []), {
                $or: [
                    { approvalStatus: 'approved' },
                    { approvalStatus: { $exists: false }, isApproved: { $ne: false } }
                ]
            }];
        } else {
            filter.$and = [...(filter.$and || []), {
                $or: [
                    { approvalStatus: 'pending' },
                    { approvalStatus: { $exists: false }, isApproved: false }
                ]
            }];
        }
    }

    const alphabetical = query.sort === 'name' || query.sort === 'alphabetical';
    let categoryQuery = FoodCategory.find(filter);
    categoryQuery = alphabetical
        ? categoryQuery.collation({ locale: 'en', strength: 2 }).sort({ name: 1 })
        : categoryQuery.sort({ sortOrder: 1, createdAt: -1 });

    const [list, total] = await Promise.all([
        categoryQuery.skip(skip).limit(limit).lean(),
        FoodCategory.countDocuments(filter)
    ]);

    const statsById = await backfillLegacyCategoryWorkflow(list);
    const restaurantIds = Array.from(
        new Set(
            list
                .flatMap((category) => [category?.restaurantId, category?.createdByRestaurantId])
                .map((value) => (value ? String(value) : ''))
                .filter(Boolean)
        )
    );
    const restaurants = restaurantIds.length
        ? await FoodRestaurant.find({ _id: { $in: restaurantIds } })
            .select('restaurantName ownerName ownerPhone')
            .lean()
        : [];
    const restaurantMap = new Map(restaurants.map((restaurant) => [String(restaurant._id), restaurant]));

    const hydratedList = list.map((category) => ({
        ...category,
        restaurantId: category?.restaurantId ? restaurantMap.get(String(category.restaurantId)) || category.restaurantId : category.restaurantId,
        createdByRestaurantId: category?.createdByRestaurantId ? restaurantMap.get(String(category.createdByRestaurantId)) || category.createdByRestaurantId : category.createdByRestaurantId
    }));
    const categories = hydratedList.map((category) => serializeCategoryForResponse(category, { includeCounts: true, statsById }));

    return { categories, total, page, limit };
}

export async function createCategory(body, adminContext = null) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw new ValidationError('Category name is required');

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => String(id));
        if (body.zoneId && String(body.zoneId).trim() && String(body.zoneId).trim() !== 'global') {
            const requestedZoneId = String(body.zoneId).trim();
            if (!zoneObjectIds.includes(requestedZoneId)) {
                throw new ValidationError('You do not have access to create a category in this zone');
            }
        }
    }

    const doc = new FoodCategory({
        name,
        image: typeof body.image === 'string' ? body.image.trim() : '',
        type: typeof body.type === 'string' ? body.type.trim() : '',
        section: normalizeCategorySection(body.section),
        foodTypeScope: normalizeCategoryFoodTypeScope(body.foodTypeScope, 'Both'),
        zoneId:
            body.zoneId && String(body.zoneId).trim()
                ? (() => {
                    const zid = String(body.zoneId).trim();
                    if (zid === 'global') return undefined;
                    if (!mongoose.Types.ObjectId.isValid(zid)) throw new ValidationError('Invalid zoneId');
                    return new mongoose.Types.ObjectId(zid);
                })()
                : undefined,
        isActive: body.isActive !== false,
        sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
        // Admin-created categories are globally available immediately.
        approvalStatus: 'approved',
        isApproved: true,
        approvedAt: new Date(),
        rejectionReason: '',
        restaurantId: undefined,
        createdByRestaurantId: undefined
    });
    await doc.save();
    await invalidateCategoryCache();
    return doc.toObject();
}

export async function approveCategory(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodCategory.findById(id);
    if (!doc) return null;

    if (!doc.createdByRestaurantId && doc.restaurantId) {
        doc.createdByRestaurantId = doc.restaurantId;
    }
    doc.approvalStatus = 'approved';
    doc.isApproved = true;
    doc.approvedAt = new Date();
    doc.rejectedAt = undefined;
    doc.rejectionReason = '';
    await doc.save();
    await invalidateCategoryCache();
    return doc.toObject();
}

export async function rejectCategory(id, reason) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodCategory.findById(id);
    if (!doc) return null;
    if (!doc.restaurantId && !doc.createdByRestaurantId) {
        throw new ValidationError('Only restaurant-created categories can be rejected');
    }

    if (!doc.createdByRestaurantId && doc.restaurantId) {
        doc.createdByRestaurantId = doc.restaurantId;
    }
    doc.approvalStatus = 'rejected';
    doc.isApproved = false;
    doc.rejectionReason = String(reason || '').trim();
    doc.rejectedAt = new Date();
    doc.approvedAt = undefined;
    await doc.save();
    await invalidateCategoryCache();
    return doc.toObject();
}

export async function makeCategoryGlobal(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodCategory.findById(id);
    if (!doc) return null;

    if (!doc.restaurantId && !doc.createdByRestaurantId) {
        return doc.toObject();
    }
    if (String(doc.approvalStatus || '') !== 'approved' && doc.isApproved !== true) {
        throw new ValidationError('Only approved categories can be made global');
    }

    doc.createdByRestaurantId = doc.createdByRestaurantId || doc.restaurantId;
    doc.restaurantId = undefined;
    doc.zoneId = undefined;
    doc.approvalStatus = 'approved';
    doc.isApproved = true;
    doc.rejectionReason = '';
    doc.globalizedAt = new Date();
    doc.approvedAt = doc.approvedAt || new Date();
    await doc.save();
    await invalidateCategoryCache();
    return doc.toObject();
}

export async function updateCategory(id, body, adminContext = null) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodCategory.findById(id);
    if (!doc) return null;

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => String(id));
        if (doc.zoneId && !zoneObjectIds.includes(String(doc.zoneId))) {
            throw new ValidationError('You do not have permission to modify categories outside your assigned zones');
        }
        if (body.zoneId && String(body.zoneId).trim() && String(body.zoneId).trim() !== 'global') {
            const requestedZoneId = String(body.zoneId).trim();
            if (!zoneObjectIds.includes(requestedZoneId)) {
                throw new ValidationError('You do not have access to assign a category to this zone');
            }
        }
    }

    const nextFoodTypeScope = body.foodTypeScope !== undefined
        ? normalizeCategoryFoodTypeScope(body.foodTypeScope, doc.foodTypeScope || 'Both')
        : normalizeCategoryFoodTypeScope(doc.foodTypeScope, 'Both');

    if (body.foodTypeScope !== undefined && nextFoodTypeScope !== 'Both') {
        const incompatibleFoods = await FoodItem.countDocuments({
            categoryId: doc._id,
            foodType: nextFoodTypeScope === 'Veg' ? 'Non-Veg' : 'Veg'
        });
        if (incompatibleFoods > 0) {
            throw new ValidationError(`This category already has ${incompatibleFoods} food item(s) outside the selected diet scope`);
        }
    }

    if (body.name !== undefined) doc.name = String(body.name || '').trim();
    if (body.image !== undefined) doc.image = String(body.image || '').trim();
    if (body.type !== undefined) doc.type = String(body.type || '').trim();
    if (body.section !== undefined) {
        doc.section = normalizeCategorySection(body.section, doc.section || 'food');
        // Legacy grocery categories were flagged by type; clear it so a move to food sticks.
        if (doc.section === 'food' && doc.type === 'grocery') doc.type = '';
    }
    if (body.foodTypeScope !== undefined) doc.foodTypeScope = nextFoodTypeScope;
    if (!doc.restaurantId && doc.createdByRestaurantId) {
        doc.zoneId = undefined;
    } else if (body.zoneId !== undefined) {
        const raw = String(body.zoneId || '').trim();
        if (!raw || raw === 'global') {
            doc.zoneId = undefined;
        } else {
            if (!mongoose.Types.ObjectId.isValid(raw)) throw new ValidationError('Invalid zoneId');
            doc.zoneId = new mongoose.Types.ObjectId(raw);
        }
    }
    if (body.isActive !== undefined) doc.isActive = body.isActive !== false;
    if (body.sortOrder !== undefined) doc.sortOrder = Number(body.sortOrder) || 0;
    if (!doc.createdByRestaurantId && doc.restaurantId) {
        doc.createdByRestaurantId = doc.restaurantId;
    }
    const nameChanged = doc.isModified('name');
    await doc.save();
    // Foods keep a copy of the category name; keep it in sync after a rename.
    if (nameChanged) await FoodItem.updateMany({ categoryId: doc._id }, { $set: { categoryName: doc.name } });
    await invalidateCategoryCache();
    return doc.toObject();
}

export async function deleteCategory(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const inUse = await FoodItem.countDocuments({ categoryId: id });
    if (inUse > 0) {
        throw new ValidationError('Cannot delete category while it has items');
    }
    const deleted = await FoodCategory.findByIdAndDelete(id).lean();
    await invalidateCategoryCache();
    return deleted ? { id } : null;
}

export async function toggleCategoryStatus(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodCategory.findById(id);
    if (!doc) return null;
    doc.isActive = !doc.isActive;
    if (!doc.createdByRestaurantId && doc.restaurantId) {
        doc.createdByRestaurantId = doc.restaurantId;
    }
    await doc.save();
    await invalidateCategoryCache();
    return doc.toObject();
}

// ----- Restaurant Add-ons approval (admin) -----
export async function getRestaurantAddonsAdmin(query = {}, adminContext = null) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = { isDeleted: { $ne: true } };

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return { addons: [], total: 0, page, limit };
        }
        const zoneRestaurants = await FoodRestaurant.find({ zoneId: { $in: zoneObjectIds } }).select('_id').lean();
        const zoneRestaurantIds = zoneRestaurants.map(r => r._id);
        filter.restaurantId = { $in: zoneRestaurantIds };
    }

    const approvalStatus = String(query.approvalStatus || '').trim();
    if (approvalStatus && ['pending', 'approved', 'rejected'].includes(approvalStatus)) {
        filter.approvalStatus = approvalStatus;
    }

    if (query.restaurantId && mongoose.Types.ObjectId.isValid(String(query.restaurantId))) {
        filter.restaurantId = new mongoose.Types.ObjectId(String(query.restaurantId));
    }

    if (query.search && String(query.search).trim()) {
        const raw = String(query.search).trim().slice(0, 80);
        const term = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matchingRestaurantIds = await FoodRestaurant.find({
            restaurantName: { $regex: term, $options: 'i' }
        })
            .select('_id')
            .lean();

        filter.$or = [
            { 'draft.name': { $regex: term, $options: 'i' } },
            { restaurantId: { $in: matchingRestaurantIds.map((restaurant) => restaurant._id) } }
        ];
    }

    const [list, total] = await Promise.all([
        FoodAddon.find(filter)
            .sort({ requestedAt: -1, createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('restaurantId', 'restaurantName ownerName ownerPhone')
            .lean(),
        FoodAddon.countDocuments(filter)
    ]);

    const addons = list.map((a) => ({
        id: a._id,
        _id: a._id,
        restaurantId: a.restaurantId?._id ? String(a.restaurantId._id) : String(a.restaurantId),
        restaurant: a.restaurantId?._id
            ? {
                _id: a.restaurantId._id,
                name: a.restaurantId.restaurantName || '',
                ownerName: a.restaurantId.ownerName || '',
                ownerPhone: a.restaurantId.ownerPhone || ''
            }
            : null,
        approvalStatus: a.approvalStatus || 'pending',
        rejectionReason: a.rejectionReason || '',
        requestedAt: a.requestedAt,
        approvedAt: a.approvedAt,
        rejectedAt: a.rejectedAt,
        isAvailable: a.isAvailable !== false,
        draft: a.draft || null,
        published: a.published || null,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt
    }));

    return { addons, total, page, limit };
}

export async function updateRestaurantAddonAdmin(addonId, body) {
    if (!addonId || !mongoose.Types.ObjectId.isValid(String(addonId))) return null;
    const _id = new mongoose.Types.ObjectId(String(addonId));

    const addon = await FoodAddon.findOne({ _id, isDeleted: { $ne: true } });
    if (!addon) return null;

    const updatePayload = {};
    if (body.name !== undefined) updatePayload.name = String(body.name || '').trim();
    if (body.description !== undefined) updatePayload.description = String(body.description || '').trim();
    if (body.price !== undefined) {
        const p = Number(body.price);
        if (!Number.isFinite(p) || p < 0) throw new ValidationError('Price must be a valid positive number');
        updatePayload.price = p;
    }
    if (body.image !== undefined) updatePayload.image = String(body.image || '').trim();
    if (body.images !== undefined && Array.isArray(body.images)) {
        updatePayload.images = body.images.map(img => typeof img === 'string' ? img : img?.url).filter(Boolean);
    } else if (updatePayload.image) {
        updatePayload.images = [updatePayload.image];
    }

    // Update draft fields
    if (addon.draft) {
        Object.assign(addon.draft, updatePayload);
    } else {
        addon.draft = updatePayload;
    }

    // If already approved, update published state as well
    if (addon.approvalStatus === 'approved') {
        if (addon.published) {
            Object.assign(addon.published, updatePayload);
        } else {
            addon.published = updatePayload;
        }
    }

    if (body.isAvailable !== undefined) {
        addon.isAvailable = body.isAvailable === true;
    }

    await addon.save();
    return addon.toObject();
}

export async function approveRestaurantAddon(addonId) {
    if (!addonId || !mongoose.Types.ObjectId.isValid(String(addonId))) return null;
    const _id = new mongoose.Types.ObjectId(String(addonId));

    // Use update pipeline to copy draft -> published atomically.
    const updated = await FoodAddon.findOneAndUpdate(
        { _id, isDeleted: { $ne: true } },
        [
            {
                $set: {
                    published: '$draft',
                    approvalStatus: 'approved',
                    approvedAt: '$$NOW',
                    rejectedAt: null,
                    rejectionReason: ''
                }
            }
        ],
        { new: true }
    ).lean();

    try {
        const { invalidateCache } = await import('../../../../middleware/cache.js');
        await invalidateCache('restaurant_addons:*');
    } catch (cacheErr) {
        console.error('Failed to invalidate addons cache after approval:', cacheErr);
    }

    if (updated?.restaurantId) {
        try {
            const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnersSafely(
                [{ ownerType: 'RESTAURANT', ownerId: updated.restaurantId }],
                {
                    title: 'Addon Approved! ✅',
                    body: `Your addon "${updated.published?.name || 'New Addon'}" has been approved and is now live.`,
                    image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                    data: {
                        type: 'addon_approved',
                        addonId: String(updated._id),
                        restaurantId: String(updated.restaurantId)
                    }
                }
            );
        } catch (e) {
            console.error('Failed to send addon approval notification:', e);
        }
    }

    return updated || null;
}

export async function rejectRestaurantAddon(addonId, reason) {
    if (!addonId || !mongoose.Types.ObjectId.isValid(String(addonId))) return null;
    const _id = new mongoose.Types.ObjectId(String(addonId));
    const rejectionReason = String(reason || '').trim();
    if (!rejectionReason) {
        throw new ValidationError('Rejection reason is required');
    }
    const updated = await FoodAddon.findOneAndUpdate(
        { _id, isDeleted: { $ne: true } },
        {
            $set: {
                approvalStatus: 'rejected',
                rejectionReason,
                rejectedAt: new Date()
            }
        },
        { new: true }
    ).lean();

    if (updated?.restaurantId) {
        try {
            const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnersSafely(
                [{ ownerType: 'RESTAURANT', ownerId: updated.restaurantId }],
                {
                    title: 'Addon Rejected Ã¢ÂÅ’',
                    body: `Your addon request for "${updated.draft?.name || 'New Addon'}" was rejected. Reason: ${rejectionReason}`,
                    image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                    data: {
                        type: 'addon_rejected',
                        addonId: String(updated._id),
                        restaurantId: String(updated.restaurantId),
                        reason: rejectionReason
                    }
                }
            );
        } catch (e) {
            console.error('Failed to send addon rejection notification:', e);
        }
    }

    return updated || null;
}

// ----- Foods (separate collection) -----
export async function getFoods(query = {}, adminContext = null) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;
    const filter = {};

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return { foods: [], total: 0, page, limit };
        }
        const zoneRestaurants = await FoodRestaurant.find({ zoneId: { $in: zoneObjectIds } }).select('_id').lean();
        const zoneRestaurantIds = zoneRestaurants.map(r => r._id);
        filter.restaurantId = { $in: zoneRestaurantIds };
    }

    if (query.restaurantId && mongoose.Types.ObjectId.isValid(query.restaurantId)) {
        filter.restaurantId = query.restaurantId;
    }
    if (query.search && String(query.search).trim()) {
        const term = String(query.search).trim();
        filter.$or = [
            { name: { $regex: term, $options: 'i' } },
            { categoryName: { $regex: term, $options: 'i' } }
        ];
    }
    if (query.approvalStatus && ['pending', 'approved', 'rejected'].includes(String(query.approvalStatus))) {
        filter.approvalStatus = String(query.approvalStatus);
    }

    const [list, total] = await Promise.all([
        FoodItem.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        FoodItem.countDocuments(filter)
    ]);

    const restaurantIds = Array.from(new Set(list.map((f) => String(f.restaurantId)).filter(Boolean)));
    const restaurants = restaurantIds.length
        ? await FoodRestaurant.find({ _id: { $in: restaurantIds } }).select('restaurantName').lean()
        : [];
    const restaurantMap = new Map(restaurants.map((r) => [String(r._id), r.restaurantName]));

    const foods = list.map((f) => ({
        id: f._id,
        _id: f._id,
        restaurantId: f.restaurantId,
        restaurantName: restaurantMap.get(String(f.restaurantId)) || 'Unknown Restaurant',
        categoryId: f.categoryId || null,
        categoryName: f.categoryName || '',
        name: f.name,
        description: f.description || '',
        price: getFoodDisplayPrice(f),
        variants: serializeFoodVariants(f.variants),
        variations: serializeFoodVariants(f.variants),
        image: f.image || '',
        foodType: f.foodType || 'Non-Veg',
        isAvailable: f.isAvailable !== false,
        preparationTime: f.preparationTime || '',
        // Needed by the edit form; without it saving an edit resets timed items to "all day".
        availableTime: f.availableTime || { isAllDay: true, startTime: '', endTime: '' },
        approvalStatus: f.approvalStatus || 'approved',
        createdAt: f.createdAt,
        updatedAt: f.updatedAt
    }));

    return { foods, total, page, limit };
}

const resolveAdminFoodCategory = async ({ categoryId, categoryName, foodType, pureVegRestaurant }) => {
    let resolvedCategoryId = null;
    let resolvedCategoryName = typeof categoryName === 'string' ? categoryName.trim() : '';
    let categoryDoc = null;

    if (categoryId) {
        if (!mongoose.Types.ObjectId.isValid(categoryId)) {
            throw new ValidationError('Invalid category id');
        }
        categoryDoc = await FoodCategory.findById(categoryId)
            .select('name foodTypeScope')
            .lean();
        if (!categoryDoc?._id) {
            throw new ValidationError('Category not found');
        }
        resolvedCategoryId = categoryDoc._id;
        resolvedCategoryName = categoryDoc.name || resolvedCategoryName;
    }

    if (!resolvedCategoryName) {
        throw new ValidationError('Category is required');
    }

    if (categoryDoc?.foodTypeScope) {
        if (pureVegRestaurant && String(categoryDoc.foodTypeScope || '') !== 'Veg') {
            throw new ValidationError('Pure veg restaurants can only use veg categories');
        }
        if (!categoryAllowsFoodType(categoryDoc.foodTypeScope, foodType)) {
            throw new ValidationError(`This ${categoryDoc.foodTypeScope} category cannot accept ${foodType} food`);
        }
    }

    return {
        categoryId: resolvedCategoryId,
        categoryName: resolvedCategoryName
    };
};

const getAdminFoodCreatePricing = (body = {}) => {
    const variants = normalizeFoodVariantsInput(extractRawFoodVariants(body));
    if (variants.length > 0) {
        return {
            price: getFoodDisplayPrice({ variants }),
            variants
        };
    }

    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) throw new ValidationError('Price must be greater than 0');
    return {
        price,
        variants: []
    };
};

const getAdminFoodUpdatedPricing = (existing = {}, body = {}) => {
    const variantsTouched = body.variants !== undefined || body.variations !== undefined;
    const existingHasVariants = hasFoodVariants(existing);
    const update = {};

    if (variantsTouched) {
        const variants = normalizeFoodVariantsInput(extractRawFoodVariants(body));
        update.variants = variants;

        if (variants.length > 0) {
            update.price = getFoodDisplayPrice({ variants });
            return update;
        }

        const nextBasePrice = body.price !== undefined ? Number(body.price) : Number(existingHasVariants ? NaN : existing.price);
        if (!Number.isFinite(nextBasePrice) || nextBasePrice <= 0) {
            throw new ValidationError('Base price must be greater than 0 when variants are removed');
        }
        update.price = nextBasePrice;
        return update;
    }

    if (body.price !== undefined) {
        if (existingHasVariants) {
            throw new ValidationError('Update variants instead of base price for foods with variants');
        }
        const price = Number(body.price);
        if (!Number.isFinite(price) || price <= 0) throw new ValidationError('Price must be greater than 0');
        update.price = price;
    }

    return update;
};

export async function createFood(body) {
    const restaurantId = body.restaurantId;
    if (!restaurantId || !mongoose.Types.ObjectId.isValid(restaurantId)) {
        throw new ValidationError('Valid restaurantId is required');
    }
    const restaurant = await FoodRestaurant.findById(restaurantId)
        .select('pureVegRestaurant')
        .lean();
    if (!restaurant?._id) {
        throw new ValidationError('Restaurant not found');
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw new ValidationError('Food name is required');
    const foodType = body.foodType === 'Veg' ? 'Veg' : 'Non-Veg';
    if (restaurant.pureVegRestaurant === true && foodType !== 'Veg') {
        throw new ValidationError('Pure veg restaurants can only use veg foods');
    }
    const { price, variants } = getAdminFoodCreatePricing(body);

    let categoryName = typeof body.categoryName === 'string' ? body.categoryName.trim() : '';
    if (!categoryName && typeof body.category === 'string') categoryName = body.category.trim();
    const { categoryId, categoryName: resolvedCategoryName } = await resolveAdminFoodCategory({
        categoryId: body.categoryId,
        categoryName,
        foodType,
        pureVegRestaurant: restaurant.pureVegRestaurant === true
    });

    const availableTime = body.availableTime && typeof body.availableTime === 'object'
        ? {
            isAllDay: body.availableTime.isAllDay !== false,
            startTime: body.availableTime.isAllDay !== false ? '' : String(body.availableTime.startTime || '').trim(),
            endTime: body.availableTime.isAllDay !== false ? '' : String(body.availableTime.endTime || '').trim()
        }
        : { isAllDay: true, startTime: '', endTime: '' };

    const doc = new FoodItem({
        restaurantId,
        categoryId,
        categoryName: resolvedCategoryName,
        name,
        description: typeof body.description === 'string' ? body.description.trim() : '',
        price,
        variants,
        image: typeof body.image === 'string' ? body.image.trim() : '',
        foodType,
        isAvailable: body.isAvailable !== false,
        preparationTime: typeof body.preparationTime === 'string' ? body.preparationTime.trim() : '',
        availableTime,
        approvalStatus: 'approved'
    });
    await doc.save();
    return doc.toObject();
}

export async function updateFood(id, body) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodItem.findById(id);
    if (!doc) return null;
    const restaurant = await FoodRestaurant.findById(doc.restaurantId)
        .select('pureVegRestaurant')
        .lean();
    if (!restaurant?._id) {
        throw new ValidationError('Restaurant not found');
    }
    if (body.name !== undefined) doc.name = String(body.name || '').trim();
    if (body.description !== undefined) doc.description = String(body.description || '').trim();
    const targetFoodType = body.foodType !== undefined ? (body.foodType === 'Veg' ? 'Veg' : 'Non-Veg') : (doc.foodType === 'Veg' ? 'Veg' : 'Non-Veg');
    if (restaurant.pureVegRestaurant === true && targetFoodType !== 'Veg') {
        throw new ValidationError('Pure veg restaurants can only use veg foods');
    }
    const pricingUpdate = getAdminFoodUpdatedPricing(doc.toObject(), body);
    if (pricingUpdate.price !== undefined) doc.price = pricingUpdate.price;
    if (pricingUpdate.variants !== undefined) doc.variants = pricingUpdate.variants;
    if (body.image !== undefined) doc.image = String(body.image || '').trim();
    if (body.foodType !== undefined) doc.foodType = targetFoodType;
    if (body.isAvailable !== undefined) doc.isAvailable = body.isAvailable !== false;
    if (body.preparationTime !== undefined) doc.preparationTime = String(body.preparationTime || '').trim();
    if (body.availableTime !== undefined) {
        if (body.availableTime && typeof body.availableTime === 'object') {
            const isAllDay = body.availableTime.isAllDay !== false;
            doc.availableTime = {
                isAllDay,
                startTime: isAllDay ? '' : String(body.availableTime.startTime || '').trim(),
                endTime: isAllDay ? '' : String(body.availableTime.endTime || '').trim()
            };
        } else {
            doc.availableTime = { isAllDay: true, startTime: '', endTime: '' };
        }
    }
    if (body.categoryId !== undefined || body.categoryName !== undefined || body.category !== undefined || body.foodType !== undefined) {
        const nextCategoryName = body.categoryName !== undefined
            ? String(body.categoryName || '').trim()
            : (body.category !== undefined ? String(body.category || '').trim() : doc.categoryName);
        const { categoryId, categoryName } = await resolveAdminFoodCategory({
            categoryId: body.categoryId !== undefined ? body.categoryId : doc.categoryId,
            categoryName: nextCategoryName,
            foodType: targetFoodType,
            pureVegRestaurant: restaurant.pureVegRestaurant === true
        });
        doc.categoryId = categoryId;
        doc.categoryName = categoryName;
    }
    await doc.save();
    return doc.toObject();
}

export async function deleteFood(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const deleted = await FoodItem.findByIdAndDelete(id).lean();
    return deleted ? { id } : null;
}

/** Admin creates a restaurant (JSON body with image URLs already uploaded). Single API. */
export async function createRestaurantByAdmin(body) {
    const loc = body.location || {};
    const toStr = (v) => (v != null && v !== undefined ? String(v).trim() : '');
    const toUrl = (v) => (v && (typeof v === 'string' ? v : v.url)) ? (typeof v === 'string' ? v : v.url) : undefined;
    const coordinates = Array.isArray(loc.coordinates) ? loc.coordinates : [];
    const lngFromCoordinates = toFiniteNumber(coordinates[0]);
    const latFromCoordinates = toFiniteNumber(coordinates[1]);
    const latitude = toFiniteNumber(loc.latitude ?? latFromCoordinates);
    const longitude = toFiniteNumber(loc.longitude ?? lngFromCoordinates);
    const menuUrls = Array.isArray(body.menuImages)
        ? body.menuImages.map((m) => toUrl(m)).filter(Boolean)
        : [];

    const normalizedOpeningTime = normalizeRestaurantTime(body.openingTime) || '09:00';
    const normalizedClosingTime = normalizeRestaurantTime(body.closingTime) || '22:00';
    validateOpeningClosingTimes(normalizedOpeningTime, normalizedClosingTime);

    const doc = {
        restaurantName: toStr(body.restaurantName) || toStr(body.name),
        ownerName: toStr(body.ownerName),
        ownerEmail: toStr(body.ownerEmail),
        ownerPhone: toStr(body.ownerPhone),
        primaryContactNumber: toStr(body.primaryContactNumber) || toStr(body.ownerPhone),
        pureVegRestaurant: body.pureVegRestaurant !== undefined
            ? parseBooleanLike(body.pureVegRestaurant, 'pureVegRestaurant')
            : false,
        pricingAttributes: Array.isArray(body.pricingAttributes)
            ? body.pricingAttributes.filter(a => ['same_price', 'no_packaging'].includes(a))
            : (typeof body.pricingAttributes === 'string' && body.pricingAttributes
                ? body.pricingAttributes.split(',').map(s => s.trim()).filter(a => ['same_price', 'no_packaging'].includes(a))
                : []),
        addressLine1: toStr(loc.addressLine1),
        addressLine2: toStr(loc.addressLine2),
        area: toStr(loc.area),
        city: toStr(loc.city),
        state: toStr(loc.state),
        pincode: toStr(loc.pincode),
        landmark: toStr(loc.landmark),
        cuisines: Array.isArray(body.cuisines) ? body.cuisines : [],
        openingTime: normalizedOpeningTime,
        closingTime: normalizedClosingTime,
        openDays: Array.isArray(body.openDays) ? body.openDays : [],
        panNumber: toStr(body.panNumber),
        nameOnPan: toStr(body.nameOnPan),
        gstRegistered: Boolean(body.gstRegistered),
        gstNumber: toStr(body.gstNumber),
        gstLegalName: toStr(body.gstLegalName),
        gstAddress: toStr(body.gstAddress),
        fssaiNumber: toStr(body.fssaiNumber),
        fssaiExpiry: body.fssaiExpiry ? new Date(body.fssaiExpiry) : undefined,
        accountNumber: toStr(body.accountNumber),
        ifscCode: toStr(body.ifscCode),
        accountHolderName: toStr(body.accountHolderName),
        accountType: toStr(body.accountType),
        menuImages: menuUrls,
        profileImage: toUrl(body.profileImage),
        panImage: toUrl(body.panImage),
        gstImage: toUrl(body.gstImage),
        fssaiImage: toUrl(body.fssaiImage),
        estimatedDeliveryTime: toStr(body.estimatedDeliveryTime),
        featuredDish: toStr(body.featuredDish),
        featuredPrice: typeof body.featuredPrice === 'number' ? body.featuredPrice : (parseFloat(body.featuredPrice) || undefined),
        offer: toStr(body.offer),
        diningSettings: body.diningSettings && typeof body.diningSettings === 'object'
            ? {
                isEnabled: Boolean(body.diningSettings.isEnabled),
                maxGuests: Math.max(1, parseInt(body.diningSettings.maxGuests, 10) || 6),
                diningType: toStr(body.diningSettings.diningType) || 'family-dining'
            }
            : undefined,
        status: 'approved',
        approvedAt: new Date()
    };

    let finalLat = latitude;
    let finalLng = longitude;

    if (body.zoneId !== undefined) {
        const zoneId = String(body.zoneId || '').trim();
        if (!zoneId) {
            doc.zoneId = undefined;
        } else if (!mongoose.Types.ObjectId.isValid(zoneId)) {
            throw new ValidationError('Invalid zoneId');
        } else {
            const zId = new mongoose.Types.ObjectId(zoneId);
            doc.zoneId = zId;
            const zoneDoc = await FoodZone.findById(zId).lean();
            if (zoneDoc) {
                if (!doc.city) doc.city = zoneDoc.serviceLocation || zoneDoc.zoneName || zoneDoc.name || '';
                if (!doc.area) doc.area = zoneDoc.name || zoneDoc.zoneName || '';
                if ((finalLat === null || finalLng === null) && Array.isArray(zoneDoc.coordinates) && zoneDoc.coordinates.length > 0) {
                    const avgLat = zoneDoc.coordinates.reduce((sum, c) => sum + Number(c.latitude || 0), 0) / zoneDoc.coordinates.length;
                    const avgLng = zoneDoc.coordinates.reduce((sum, c) => sum + Number(c.longitude || 0), 0) / zoneDoc.coordinates.length;
                    if (Number.isFinite(avgLat) && Number.isFinite(avgLng)) {
                        finalLat = Math.round(avgLat * 1000000) / 1000000;
                        finalLng = Math.round(avgLng * 1000000) / 1000000;
                    }
                }
            }
        }
    }

    if (finalLat !== null && finalLng !== null) {
        doc.location = {
            type: 'Point',
            coordinates: [finalLng, finalLat],
            latitude: finalLat,
            longitude: finalLng,
            formattedAddress: toStr(loc.formattedAddress || loc.address || loc.addressLine1),
            address: toStr(loc.address || loc.formattedAddress || loc.addressLine1),
            addressLine1: toStr(loc.addressLine1 || loc.formattedAddress || loc.address),
            addressLine2: toStr(loc.addressLine2),
            area: toStr(loc.area || doc.area),
            city: toStr(loc.city || doc.city),
            state: toStr(loc.state),
            pincode: toStr(loc.pincode || loc.zipCode || loc.postalCode),
            landmark: toStr(loc.landmark),
        };
    }

    if (!doc.restaurantName || !doc.ownerName) {
        throw new ValidationError('Restaurant name and owner name are required');
    }
    if (!doc.ownerPhone && !doc.primaryContactNumber) {
        throw new ValidationError('Owner phone or primary contact number is required');
    }

    const restaurant = await FoodRestaurant.create(doc);

    // Bank details entered by an admin must also prove they belong to the restaurant (runs in the background).
    if (doc.accountNumber || doc.ifscCode) {
        import('../../restaurant/services/restaurant.service.js')
            .then(({ verifyRestaurantPayoutAccount }) => verifyRestaurantPayoutAccount(restaurant._id))
            .catch((err) => logger.warn(`Restaurant bank verification skipped: ${err?.message || err}`));
    }

    try {
        const { invalidateCache } = await import('../../../../middleware/cache.js');
        await invalidateCache('restaurants*');
    } catch (_) { }

    return restaurant.toObject();
}

export async function approveRestaurant(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const updated = await FoodRestaurant.findByIdAndUpdate(
        id,
        {
            $set: {
                status: 'approved',
                approvedAt: new Date(),
                rejectedAt: undefined,
                rejectionReason: undefined
            }
        },
        { new: true, runValidators: false }
    ).lean();

    if (updated) {
        try {
            const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnersSafely(
                [{ ownerType: 'RESTAURANT', ownerId: updated._id }],
                {
                    title: 'Congratulations! 🎉',
                    body: `Your restaurant "${updated.restaurantName}" has been approved. You can now start receiving orders!`,
                    image: updated.profileImage || 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                    data: {
                        type: 'restaurant_approved',
                        restaurantId: String(updated._id)
                    }
                }
            );
        } catch (e) {
            console.error('Failed to send restaurant approval notification:', e);
        }
    }
    return updated;
}

export async function rejectRestaurant(id, reason) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const updated = await FoodRestaurant.findByIdAndUpdate(
        id,
        {
            $set: {
                status: 'rejected',
                rejectedAt: new Date(),
                rejectionReason: typeof reason === 'string' ? reason.trim() : undefined,
                approvedAt: null
            }
        },
        { new: true, runValidators: false }
    ).lean();

    if (updated) {
        try {
            const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnersSafely(
                [{ ownerType: 'RESTAURANT', ownerId: updated._id }],
                {
                    title: 'Update on Registration 📋',
                    body: `Your restaurant registration for "${updated.restaurantName}" has been rejected. Reason: ${reason || 'Incomplete documents'}.`,
                    image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                    data: {
                        type: 'restaurant_rejected',
                        restaurantId: String(updated._id),
                        reason: reason || ''
                    }
                }
            );
        } catch (e) {
            console.error('Failed to send restaurant rejection notification:', e);
        }
    }
    return updated;
}

// ----- Offers & Coupons -----
export async function getAllOffers(_query = {}) {
    const list = await FoodOffer.find({})
        .sort({ createdAt: -1 })
        .populate({ path: 'restaurantId', select: 'restaurantName' })
        .lean();

    const offers = list.map((o, index) => {
        const now = Date.now();
        const endTs = o.endDate ? new Date(o.endDate).getTime() : null;
        const isExpired = Boolean(endTs && now >= endTs);
        const restaurantName =
            o.restaurantScope === 'selected'
                ? (o.restaurantId?.restaurantName || 'Selected Restaurant')
                : 'All Restaurants';

        const discountPercentage = o.discountType === 'percentage' ? Number(o.discountValue) : 0;

        const originalPrice = o.discountType === 'flat-price' ? Number(o.discountValue) : 0;
        const discountedPrice = 0;

        return {
            sl: index + 1,
            offerId: String(o._id),
            dishId: 'all',
            restaurantName,
            dishName: 'All Items',
            couponCode: o.couponCode,
            customerGroup: o.customerScope === 'first-time' ? 'new' : 'all',
            discountType: o.discountType,
            discountValue: Number(o.discountValue || 0),
            discountPercentage,
            originalPrice,
            discountedPrice,
            status: isExpired ? 'inactive' : (o.status || 'active'),
            showInCart: o.showInCart !== false,
            startDate: o.startDate || null,
            endDate: o.endDate || null,
            // Additional info for admin UI (backward compatible)
            minOrderValue: o.minOrderValue ?? 0,
            maxDiscount: o.maxDiscount ?? null,
            usageLimit: o.usageLimit ?? null,
            perUserLimit: o.perUserLimit ?? null,
            usedCount: o.usedCount ?? 0,
            customerScope: o.customerScope || 'all',
            restaurantScope: o.restaurantScope,
            restaurantId: o.restaurantId?._id ? String(o.restaurantId._id) : (o.restaurantId ? String(o.restaurantId) : ''),
            isFirstOrderOnly: Boolean(o.isFirstOrderOnly),
            createdByRole: o.createdByRole || 'ADMIN'
        };
    });

    return { offers };
}

async function assertOfferRestaurantNotGrocery(restaurantScope, restaurantId) {
    if (restaurantScope !== 'selected' || !restaurantId) return;
    const rest = await FoodRestaurant.findById(restaurantId).select('isRestaurant').lean();
    if (!rest) {
        throw new ValidationError('Selected restaurant not found');
    }
    if (rest.isRestaurant === false) {
        throw new ValidationError('Admin offers cannot be applied to Grocery stores');
    }
}

export async function createAdminOffer(body) {
    const formattedCode = String(body.couponCode || '').trim().toUpperCase();
    if (!formattedCode) {
        throw new ValidationError('Coupon code is required');
    }
    await assertOfferRestaurantNotGrocery(body.restaurantScope, body.restaurantId);

    const existing = await FoodOffer.findOne({ couponCode: formattedCode });
    if (existing) {
        const now = Date.now();
        const isExpired = existing.status === 'inactive' || (existing.endDate && new Date(existing.endDate).getTime() <= now);

        if (isExpired) {
            existing.couponCode = formattedCode;
            existing.discountType = body.discountType;
            existing.discountValue = body.discountValue;
            existing.customerScope = body.customerScope;
            existing.restaurantScope = body.restaurantScope;
            existing.restaurantId = body.restaurantScope === 'selected' ? body.restaurantId : undefined;
            existing.minOrderValue = body.minOrderValue ?? 0;
            existing.maxDiscount = body.maxDiscount ?? null;
            existing.usageLimit = body.usageLimit ?? null;
            existing.perUserLimit = body.perUserLimit ?? null;
            existing.startDate = body.startDate;
            existing.isFirstOrderOnly = body.isFirstOrderOnly ?? false;
            existing.endDate = body.endDate;
            existing.status = body.endDate && new Date(body.endDate).getTime() <= now ? 'inactive' : 'active';
            existing.showInCart = true;
            existing.createdByRole = 'ADMIN';
            existing.usedCount = 0;

            await existing.save();
            return existing.toObject();
        } else {
            throw new ValidationError('An active coupon with this code already exists. Please choose a different code or wait until it expires.');
        }
    }

    const doc = await FoodOffer.create({
        couponCode: formattedCode,
        discountType: body.discountType,
        discountValue: body.discountValue,
        customerScope: body.customerScope,
        restaurantScope: body.restaurantScope,
        restaurantId: body.restaurantScope === 'selected' ? body.restaurantId : undefined,
        minOrderValue: body.minOrderValue ?? 0,
        maxDiscount: body.maxDiscount ?? null,
        usageLimit: body.usageLimit ?? null,
        perUserLimit: body.perUserLimit ?? null,
        startDate: body.startDate,
        isFirstOrderOnly: body.isFirstOrderOnly ?? false,
        endDate: body.endDate,
        status: body.endDate && new Date(body.endDate).getTime() <= Date.now() ? 'inactive' : 'active',
        showInCart: true,
        createdByRole: 'ADMIN'
    });

    if (doc.restaurantScope === 'selected' && doc.restaurantId) {
        try {
            const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnersSafely(
                [{ ownerType: 'RESTAURANT', ownerId: doc.restaurantId }],
                {
                    title: 'New Campaign Invitation! 📢',
                    body: `You have been invited to join a new campaign: "${doc.couponCode}". Check it out now!`,
                    image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                    data: {
                        type: 'campaign_invitation',
                        offerId: String(doc._id),
                        couponCode: doc.couponCode
                    }
                }
            );
        } catch (e) {
            console.error('Failed to send campaign invitation notification:', e);
        }
    }

    return doc.toObject();
}

export async function updateAdminOffer(offerId, body) {
    if (!offerId || !mongoose.Types.ObjectId.isValid(offerId)) {
        throw new ValidationError('Invalid offer id');
    }
    const doc = await FoodOffer.findById(offerId);
    if (!doc) return null;

    const formattedCode = String(body.couponCode || '').trim().toUpperCase();
    if (!formattedCode) {
        throw new ValidationError('Coupon code is required');
    }

    await assertOfferRestaurantNotGrocery(body.restaurantScope, body.restaurantId);

    if (formattedCode !== doc.couponCode) {
        const clash = await FoodOffer.findOne({ couponCode: formattedCode, _id: { $ne: doc._id } }).select('_id').lean();
        if (clash) {
            throw new ValidationError('Another coupon with this code already exists. Please choose a different code.');
        }
        doc.couponCode = formattedCode;
    }

    doc.discountType = body.discountType;
    doc.discountValue = body.discountValue;
    doc.customerScope = body.customerScope || 'all';
    doc.restaurantScope = body.restaurantScope || 'all';
    doc.restaurantId = doc.restaurantScope === 'selected' ? body.restaurantId : undefined;
    doc.minOrderValue = body.minOrderValue ?? 0;
    doc.maxDiscount = doc.discountType === 'percentage' ? (body.maxDiscount ?? null) : null;
    doc.usageLimit = body.usageLimit ?? null;
    doc.perUserLimit = body.perUserLimit ?? null;
    doc.startDate = body.startDate ?? null;
    doc.endDate = body.endDate ?? null;
    if (body.isFirstOrderOnly !== undefined) {
        doc.isFirstOrderOnly = Boolean(body.isFirstOrderOnly);
    }

    const now = Date.now();
    if (doc.endDate && new Date(doc.endDate).getTime() <= now) {
        doc.status = 'inactive';
    } else if (body.status && ['active', 'paused', 'inactive'].includes(body.status)) {
        doc.status = body.status;
    } else if (doc.status === 'inactive') {
        doc.status = 'active';
    }

    await doc.save();
    return doc.toObject();
}

export async function updateAdminOfferCartVisibility(offerId, itemId, showInCart) {
    if (!offerId || !mongoose.Types.ObjectId.isValid(offerId)) return null;
    if (!itemId) return null;
    const updated = await FoodOffer.findByIdAndUpdate(
        offerId,
        { $set: { showInCart: Boolean(showInCart) } },
        { new: true }
    ).lean();
    return updated;
}

export async function deleteAdminOffer(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const deleted = await FoodOffer.findByIdAndDelete(id).lean();
    if (!deleted) return null;
    await FoodOfferUsage.deleteMany({ offerId: new mongoose.Types.ObjectId(id) });
    return { id };
}

export async function expireExpiredOffers() {
    const now = new Date();
    await FoodOffer.updateMany(
        { status: 'active', endDate: { $lte: now } },
        { $set: { status: 'inactive' } }
    );
}
// ----- Delivery join requests -----
export async function getDeliveryJoinRequests(query) {
    const { status = 'pending', page = 1, limit = 1000, search, zone, vehicleType } = query;
    // Demo riders (Dev Mode) are not real join requests.
    const filter = { isDemo: { $ne: true } };
    if (status === 'pending') filter.status = 'pending';
    else if (status === 'denied' || status === 'rejected') filter.status = 'rejected';
    else filter.status = status;

    const andParts = [];
    if (search && typeof search === 'string' && search.trim()) {
        const term = search.trim();
        andParts.push({
            $or: [
                { name: { $regex: term, $options: 'i' } },
                { phone: { $regex: term, $options: 'i' } }
            ]
        });
    }
    if (zone && zone.trim()) {
        const z = zone.trim();
        andParts.push({
            $or: [
                { city: { $regex: z, $options: 'i' } },
                { state: { $regex: z, $options: 'i' } },
                { address: { $regex: z, $options: 'i' } }
            ]
        });
    }
    if (andParts.length) filter.$and = andParts;
    if (vehicleType && vehicleType.trim()) {
        filter.vehicleType = { $regex: vehicleType.trim(), $options: 'i' };
    }

    const skip = Math.max(0, (Number(page) || 1) - 1) * Math.max(1, Math.min(1000, Number(limit) || 100));
    const limitNum = Math.max(1, Math.min(1000, Number(limit) || 100));

    const list = await FoodDeliveryPartner.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean();

    const requests = list.map((doc, index) => ({
        _id: doc._id,
        sl: skip + index + 1,
        name: doc.name || '',
        email: doc.email || '',
        phone: doc.phone || '',
        zone: doc.city || doc.state || doc.address || '',
        jobType: doc.jobType || '',
        vehicleType: doc.vehicleType || '',
        status: doc.status === 'rejected' ? 'denied' : doc.status,
        rejectionReason: doc.rejectionReason || undefined,
        profilePhoto: doc.profilePhoto || null,
        profileImage: doc.profilePhoto ? { url: doc.profilePhoto } : null
    }));

    return { requests };
}

export function getDeliveryWalletsStub() {
    return {
        wallets: [],
        pagination: { page: 1, limit: 100, total: 0, pages: 0 }
    };
}

// ----- Support tickets -----
export async function getSupportTicketStats() {
    const [open, inProgress, resolved, closed] = await Promise.all([
        DeliverySupportTicket.countDocuments({ status: 'open' }),
        DeliverySupportTicket.countDocuments({ status: 'in_progress' }),
        DeliverySupportTicket.countDocuments({ status: 'resolved' }),
        DeliverySupportTicket.countDocuments({ status: 'closed' })
    ]);
    return {
        total: open + inProgress + resolved + closed,
        open,
        inProgress,
        resolved,
        closed
    };
}

export async function getDeliverySupportTickets(query = {}) {
    const { status, priority, search, page = 1, limit = 100 } = query;
    const filter = {};
    if (status && String(status).trim()) filter.status = String(status).trim();
    if (priority && String(priority).trim()) filter.priority = String(priority).trim();
    if (search && typeof search === 'string' && search.trim()) {
        const term = search.trim();
        filter.$or = [
            { subject: { $regex: term, $options: 'i' } },
            { description: { $regex: term, $options: 'i' } },
            { ticketId: { $regex: term, $options: 'i' } }
        ];
    }

    const skip = Math.max(0, (Number(page) || 1) - 1) * Math.max(1, Math.min(500, Number(limit) || 100));
    const limitNum = Math.max(1, Math.min(500, Number(limit) || 100));

    const [list, total] = await Promise.all([
        DeliverySupportTicket.find(filter)
            .populate('deliveryPartnerId', 'name phone email')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limitNum)
            .lean(),
        DeliverySupportTicket.countDocuments(filter)
    ]);

    const tickets = list.map((t) => ({
        _id: t._id,
        ticketId: t.ticketId,
        subject: t.subject,
        description: t.description,
        category: t.category,
        priority: t.priority,
        status: t.status,
        adminResponse: t.adminResponse,
        respondedAt: t.respondedAt,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        deliveryPartner: t.deliveryPartnerId
            ? {
                _id: t.deliveryPartnerId._id,
                name: t.deliveryPartnerId.name || '',
                phone: t.deliveryPartnerId.phone || '',
                email: t.deliveryPartnerId.email || ''
            }
            : null
    }));

    return {
        tickets,
        pagination: {
            page: Number(page) || 1,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum) || 1
        }
    };
}

export async function updateDeliverySupportTicket(id, body = {}) {
    const ticket = await DeliverySupportTicket.findById(id);
    if (!ticket) return null;
    const { status, adminResponse } = body || {};
    if (status !== undefined) {
        const allowed = ['open', 'in_progress', 'resolved', 'closed'];
        if (allowed.includes(String(status))) ticket.status = String(status);
    }
    if (adminResponse !== undefined) {
        ticket.adminResponse = typeof adminResponse === 'string' ? adminResponse.trim() : '';
        if (ticket.adminResponse) ticket.respondedAt = new Date();
    }
    await ticket.save();
    return ticket.toObject();
}

// ----- Delivery partners (approved list) -----
export async function getDeliveryPartners(query) {
    const { page = 1, limit = 1000, search } = query;
    const filter = { status: { $in: ['approved', 'on_hold'] } };
    if (search && typeof search === 'string' && search.trim()) {
        const term = search.trim();
        filter.$or = [
            { name: { $regex: term, $options: 'i' } },
            { phone: { $regex: term, $options: 'i' } },
            { email: { $regex: term, $options: 'i' } },
            { city: { $regex: term, $options: 'i' } },
            { state: { $regex: term, $options: 'i' } }
        ];
    }

    const skip = Math.max(0, (Number(page) || 1) - 1) * Math.max(1, Math.min(1000, Number(limit) || 100));
    const limitNum = Math.max(1, Math.min(1000, Number(limit) || 100));

    const [list, total] = await Promise.all([
        FoodDeliveryPartner.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limitNum)
            .lean(),
        FoodDeliveryPartner.countDocuments(filter)
    ]);

    const deliveryPartners = list.map((doc, index) => ({
        _id: doc._id,
        sl: skip + index + 1,
        name: doc.name || '',
        email: doc.email || '',
        phone: doc.phone || '',
        deliveryId: doc._id ? `DP-${doc._id.toString().slice(-8).toUpperCase()}` : null,
        zoneId: doc.zoneId || null,
        zoneName: doc.zoneName || '',
        zone: doc.zoneName || doc.city || doc.state || doc.address || '',
        vehicleType: doc.vehicleType || '',
        status: doc.status,
        availabilityStatus: doc.availabilityStatus || 'offline',
        emergencyOfflineRequest: doc.emergencyOfflineRequest || { status: 'none' },
        emergencyOfflineApproved: Boolean(doc.emergencyOfflineApproved),
        profilePhoto: doc.profilePhoto || null,
        profileImage: doc.profilePhoto ? { url: doc.profilePhoto } : null,
        onlineSelfie: doc.onlineSelfie || {
            imageUrl: '',
            capturedAt: null,
            uploadedAt: null,
            forDate: ''
        },
        latestSelfieImage: String(doc.onlineSelfie?.imageUrl || '').trim() || null,
        latestSelfieCapturedAt: doc.onlineSelfie?.capturedAt || null,
    }));

    return {
        deliveryPartners,
        pagination: {
            page: Number(page) || 1,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum) || 1
        }
    };
}

// ----- Delivery partner bonus (admin) -----
function generateBonusTransactionId() {
    const n = Date.now().toString(36).slice(-6).toUpperCase();
    const r = Math.random().toString(36).slice(2, 6).toUpperCase();
    return `BON-${n}${r}`;
}

export async function getDeliveryPartnerBonusTransactions(query = {}) {
    const { page = 1, limit = 1000, search } = query;
    const filter = {};

    // For search (name/phone/email/transactionId) we do a two-step lookup to keep it simple.
    if (search && typeof search === 'string' && search.trim()) {
        const term = search.trim();
        const partnerIds = await FoodDeliveryPartner.find({
            $or: [
                { name: { $regex: term, $options: 'i' } },
                { phone: { $regex: term, $options: 'i' } },
                { email: { $regex: term, $options: 'i' } }
            ]
        }).select('_id').lean();
        filter.$or = [
            { transactionId: { $regex: term, $options: 'i' } },
            { deliveryPartnerId: { $in: partnerIds.map((p) => p._id) } }
        ];
    }

    const skip = Math.max(0, (Number(page) || 1) - 1) * Math.max(1, Math.min(1000, Number(limit) || 100));
    const limitNum = Math.max(1, Math.min(1000, Number(limit) || 100));

    const [list, total] = await Promise.all([
        DeliveryBonusTransaction.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limitNum)
            .populate({ path: 'deliveryPartnerId', select: 'name phone email' })
            .lean(),
        DeliveryBonusTransaction.countDocuments(filter)
    ]);

    const transactions = list.map((t, index) => {
        const partner = t.deliveryPartnerId;
        const partnerId = partner?._id ? String(partner._id) : null;
        return {
            sl: skip + index + 1,
            transactionId: t.transactionId,
            deliveryPartnerId: partnerId,
            deliveryId: partnerId ? `DP-${partnerId.slice(-8).toUpperCase()}` : null,
            deliveryman: partner?.name || '',
            amount: t.amount,
            bonus: t.amount, // legacy compatibility
            reference: t.reference || '',
            createdAt: t.createdAt
        };
    });

    return {
        transactions,
        pagination: {
            page: Number(page) || 1,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum) || 1
        }
    };
}

export async function addDeliveryPartnerBonus(body, adminUser) {
    const partner = await FoodDeliveryPartner.findById(body.deliveryPartnerId).lean();
    if (!partner) {
        throw new ValidationError('Delivery partner not found');
    }
    if (partner.status !== 'approved') {
        throw new ValidationError('Delivery partner must be approved');
    }

    let transactionId = generateBonusTransactionId();
    let exists = await DeliveryBonusTransaction.findOne({ transactionId }).lean();
    while (exists) {
        transactionId = generateBonusTransactionId();
        exists = await DeliveryBonusTransaction.findOne({ transactionId }).lean();
    }

    const created = await DeliveryBonusTransaction.create({
        deliveryPartnerId: body.deliveryPartnerId,
        transactionId,
        amount: body.amount,
        reference: body.reference || '',
        createdByAdminId: adminUser?._id
    });

    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: body.deliveryPartnerId },
            {
                title: 'Bonus Credited! 🎊',
                body: `You have received a bonus of \u20B9${body.amount}. ${body.reference || 'Great job!'}`,
                image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                data: {
                    type: 'bonus_credited',
                    amount: String(body.amount),
                    transactionId: created.transactionId
                }
            }
        );
    } catch (e) {
        console.error('Failed to send bonus notification:', e);
    }

    return created.toObject();
}

// ----- Delivery Earnings (admin) -----
export async function getDeliveryEarnings(query = {}) {
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const limit = Math.max(1, Math.min(1000, parseInt(query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const filter = {
        'dispatch.deliveryPartnerId': { $ne: null }
    };

    const andConditions = [];

    // Zone / Area Filter
    const zoneRaw = String(query.zone || query.zoneId || '').trim();
    if (zoneRaw && zoneRaw.toLowerCase() !== 'all' && zoneRaw.toLowerCase() !== 'all zones') {
        let zoneObjectId = null;
        let matchedZoneName = '';

        if (mongoose.Types.ObjectId.isValid(zoneRaw)) {
            zoneObjectId = new mongoose.Types.ObjectId(zoneRaw);
            const zDoc = await FoodZone.findById(zoneObjectId).select('name zoneName').lean();
            if (zDoc) {
                matchedZoneName = zDoc.name || zDoc.zoneName || '';
            }
        } else {
            const zDoc = await FoodZone.findOne({
                $or: [{ name: zoneRaw }, { zoneName: zoneRaw }]
            }).select('_id name zoneName').lean();
            if (zDoc) {
                zoneObjectId = zDoc._id;
                matchedZoneName = zDoc.name || zDoc.zoneName || zoneRaw;
            } else {
                matchedZoneName = zoneRaw;
            }
        }

        const restFilter = zoneObjectId ? { zoneId: zoneObjectId } : { zoneName: matchedZoneName };
        const partnerFilter = zoneObjectId
            ? { $or: [{ zoneId: zoneObjectId }, { zoneName: matchedZoneName }] }
            : { zoneName: matchedZoneName };

        const [restaurantsInZone, partnersInZone] = await Promise.all([
            FoodRestaurant.find(restFilter).select('_id').lean(),
            FoodDeliveryPartner.find(partnerFilter).select('_id').lean()
        ]);

        const resIds = restaurantsInZone.map((r) => r._id);
        const partnerIds = partnersInZone.map((p) => p._id);

        const zoneOrConditions = [];
        if (zoneObjectId) {
            zoneOrConditions.push({ zoneId: zoneObjectId });
        }
        if (resIds.length > 0) {
            zoneOrConditions.push({ restaurantId: { $in: resIds } });
        }
        if (partnerIds.length > 0) {
            zoneOrConditions.push({ 'dispatch.deliveryPartnerId': { $in: partnerIds } });
        }

        if (zoneOrConditions.length > 0) {
            andConditions.push({ $or: zoneOrConditions });
        } else if (zoneObjectId) {
            andConditions.push({ zoneId: zoneObjectId });
        } else {
            andConditions.push({ _id: null });
        }
    }

    // Date range filters
    const createdAtFilter = {};
    if (query.fromDate) {
        const from = new Date(query.fromDate);
        if (!Number.isNaN(from.getTime())) {
            from.setHours(0, 0, 0, 0);
            createdAtFilter.$gte = from;
        }
    }
    if (query.toDate) {
        const to = new Date(query.toDate);
        if (!Number.isNaN(to.getTime())) {
            to.setHours(23, 59, 59, 999);
            createdAtFilter.$lte = to;
        }
    }

    // Period filters (only when explicit date range is not provided)
    if (!createdAtFilter.$gte && !createdAtFilter.$lte) {
        const period = String(query.period || 'all').trim().toLowerCase();
        const now = new Date();
        if (period === 'today') {
            const start = new Date(now);
            start.setHours(0, 0, 0, 0);
            const end = new Date(now);
            end.setHours(23, 59, 59, 999);
            createdAtFilter.$gte = start;
            createdAtFilter.$lte = end;
        } else if (period === 'week') {
            const start = new Date(now);
            start.setHours(0, 0, 0, 0);
            start.setDate(start.getDate() - start.getDay()); // Sunday
            const end = new Date(start);
            end.setDate(start.getDate() + 6);
            end.setHours(23, 59, 59, 999);
            createdAtFilter.$gte = start;
            createdAtFilter.$lte = end;
        } else if (period === 'month') {
            const start = new Date(now.getFullYear(), now.getMonth(), 1);
            start.setHours(0, 0, 0, 0);
            const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
            end.setHours(23, 59, 59, 999);
            createdAtFilter.$gte = start;
            createdAtFilter.$lte = end;
        }
    }

    if (createdAtFilter.$gte || createdAtFilter.$lte) {
        filter.createdAt = createdAtFilter;
    }

    if (query.deliveryPartnerId && mongoose.Types.ObjectId.isValid(query.deliveryPartnerId)) {
        filter['dispatch.deliveryPartnerId'] = new mongoose.Types.ObjectId(query.deliveryPartnerId);
    }

    const search = String(query.search || '').trim();
    if (search) {
        const regex = new RegExp(search, 'i');

        const [partners, restaurants] = await Promise.all([
            FoodDeliveryPartner.find({
                $or: [{ name: regex }, { phone: regex }, { email: regex }]
            }).select('_id').lean(),
            FoodRestaurant.find({
                $or: [{ restaurantName: regex }, { name: regex }]
            }).select('_id').lean()
        ]);

        const partnerIds = partners.map((p) => p._id);
        const restaurantIds = restaurants.map((r) => r._id);

        andConditions.push({
            $or: [
                { orderId: regex },
                { 'dispatch.deliveryPartnerId': { $in: partnerIds } },
                { restaurantId: { $in: restaurantIds } }
            ]
        });
    }

    if (andConditions.length > 0) {
        filter.$and = andConditions;
    }

    const [orders, total, earningsAgg, distinctPartners] = await Promise.all([
        FoodOrder.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select('orderId orderStatus createdAt pricing riderEarning deliveryPartnerSettlement dispatch.deliveryPartnerId restaurantId zoneId')
            .populate({ path: 'dispatch.deliveryPartnerId', select: 'name phone zoneName' })
            .populate({
                path: 'restaurantId',
                select: 'restaurantName name zoneId',
                populate: { path: 'zoneId', select: 'name zoneName' }
            })
            .populate({ path: 'zoneId', select: 'name zoneName' })
            .lean(),
        FoodOrder.countDocuments(filter),
        FoodOrder.aggregate([
            { $match: filter },
            {
                $group: {
                    _id: null,
                    totalEarnings: {
                        $sum: {
                            $ifNull: [
                                '$riderEarning',
                                {
                                    $ifNull: [
                                        '$deliveryPartnerSettlement',
                                        { $ifNull: ['$pricing.deliveryFee', 0] }
                                    ]
                                }
                            ]
                        }
                    },
                    totalOrders: { $sum: 1 }
                }
            }
        ]),
        FoodOrder.distinct('dispatch.deliveryPartnerId', filter)
    ]);

    const earnings = orders.map((order) => {
        const partner = order?.dispatch?.deliveryPartnerId;
        const amount = Number(
            order?.riderEarning ??
            order?.deliveryPartnerSettlement ??
            order?.pricing?.deliveryFee ??
            0
        ) || 0;

        const zoneName =
            order?.zoneId?.name ||
            order?.zoneId?.zoneName ||
            order?.restaurantId?.zoneId?.name ||
            order?.restaurantId?.zoneId?.zoneName ||
            partner?.zoneName ||
            'N/A';

        return {
            transactionId: String(order._id),
            orderId: order.orderId || 'N/A',
            deliveryPartnerId: partner?._id ? String(partner._id) : null,
            deliveryPartnerName: partner?.name || 'N/A',
            deliveryPartnerPhone: partner?.phone || 'N/A',
            restaurantName: order?.restaurantId?.restaurantName || order?.restaurantId?.name || 'N/A',
            zoneName,
            amount,
            orderTotal: Number(order?.pricing?.total || 0) || 0,
            deliveryFee: Number(order?.pricing?.deliveryFee || 0) || 0,
            orderStatus: order?.orderStatus || 'N/A',
            createdAt: order?.createdAt || null
        };
    });

    const agg = earningsAgg?.[0] || {};
    const totalDeliveryPartners = (distinctPartners || []).filter(Boolean).length;

    return {
        earnings,
        summary: {
            totalDeliveryPartners,
            totalEarnings: Number(agg.totalEarnings || 0),
            totalOrders: Number(agg.totalOrders || 0)
        },
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit) || 1
        }
    };
}

// ----- Earning Addon Offers (admin) -----
export async function getEarningAddons() {
    const list = await FoodEarningAddon.find({})
        .sort({ createdAt: -1 })
        .lean();

    const now = Date.now();
    const earningAddons = list.map((a) => {
        const start = a.startDate ? new Date(a.startDate).getTime() : 0;
        const end = a.endDate ? new Date(a.endDate).getTime() : 0;
        const isValid = Boolean(a.status === 'active' && start && end && now >= start && now <= end);
        const isExpired = Boolean(end && now > end);

        return {
            ...a,
            isValid,
            status: isExpired ? 'expired' : (a.status || 'inactive')
        };
    });

    return { earningAddons };
}

export async function createEarningAddon(body) {
    const created = await FoodEarningAddon.create({
        title: body.title,
        requiredOrders: body.requiredOrders,
        earningAmount: body.earningAmount,
        startDate: body.startDate,
        endDate: body.endDate,
        maxRedemptions: body.maxRedemptions ?? null,
        status: 'active'
    });
    return created.toObject();
}

export async function updateEarningAddon(id, body) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const doc = await FoodEarningAddon.findById(id);
    if (!doc) return null;
    doc.title = body.title;
    doc.requiredOrders = body.requiredOrders;
    doc.earningAmount = body.earningAmount;
    doc.startDate = body.startDate;
    doc.endDate = body.endDate;
    doc.maxRedemptions = body.maxRedemptions ?? null;
    await doc.save();
    return doc.toObject();
}

export async function deleteEarningAddon(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const deleted = await FoodEarningAddon.findByIdAndDelete(id).lean();
    return deleted ? { id } : null;
}

export async function toggleEarningAddonStatus(id, status) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    return FoodEarningAddon.findByIdAndUpdate(id, { $set: { status } }, { new: true }).lean();
}

// ----- Earning Addon History (admin) -----
export async function getEarningAddonHistory(query = {}) {
    const { page = 1, limit = 1000, search } = query;
    const filter = {};

    // Optional search by delivery partner name/phone/email or offer title.
    // Keep it simple and fast: only apply when search is provided.
    let partnerIds = null;
    let offerIds = null;
    if (search && typeof search === 'string' && search.trim()) {
        const term = search.trim();
        partnerIds = await FoodDeliveryPartner.find({
            $or: [
                { name: { $regex: term, $options: 'i' } },
                { phone: { $regex: term, $options: 'i' } },
                { email: { $regex: term, $options: 'i' } }
            ]
        }).select('_id').lean();
        offerIds = await FoodEarningAddon.find({ title: { $regex: term, $options: 'i' } }).select('_id').lean();
        filter.$or = [
            { deliveryPartnerId: { $in: (partnerIds || []).map((p) => p._id) } },
            { offerId: { $in: (offerIds || []).map((o) => o._id) } }
        ];
    }

    const skip = Math.max(0, (Number(page) || 1) - 1) * Math.max(1, Math.min(1000, Number(limit) || 100));
    const limitNum = Math.max(1, Math.min(1000, Number(limit) || 100));

    const [list, total] = await Promise.all([
        FoodEarningAddonHistory.find(filter)
            .sort({ completedAt: -1, createdAt: -1 })
            .skip(skip)
            .limit(limitNum)
            .populate({ path: 'deliveryPartnerId', select: 'name phone email' })
            .populate({ path: 'offerId', select: 'title requiredOrders earningAmount' })
            .lean(),
        FoodEarningAddonHistory.countDocuments(filter)
    ]);

    const history = list.map((h, index) => {
        const partner = h.deliveryPartnerId;
        const offer = h.offerId;
        const partnerId = partner?._id ? String(partner._id) : null;
        return {
            _id: h._id,
            sl: skip + index + 1,
            deliveryPartnerId: partnerId,
            deliveryId: partnerId ? `DP-${partnerId.slice(-8).toUpperCase()}` : null,
            deliveryman: partner?.name || '',
            deliveryPhone: partner?.phone || 'N/A',
            offerTitle: offer?.title || '',
            ordersCompleted: h.ordersCompleted ?? 0,
            ordersRequired: h.ordersRequired ?? offer?.requiredOrders ?? 0,
            earningAmount: h.earningAmount ?? offer?.earningAmount ?? 0,
            totalEarning: h.totalEarning ?? h.earningAmount ?? 0,
            status: h.status || 'pending',
            date: h.completedAt || h.createdAt,
            completedAt: h.completedAt || h.createdAt
        };
    });

    return {
        history,
        pagination: {
            page: Number(page) || 1,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum) || 1
        }
    };
}

export async function creditEarningAddonHistory(historyId, notes) {
    if (!historyId || !mongoose.Types.ObjectId.isValid(historyId)) return null;
    const doc = await FoodEarningAddonHistory.findById(historyId).populate('offerId');
    if (!doc) return null;
    if (doc.status !== 'pending') return doc.toObject();

    const amountToCredit = Number(doc.earningAmount || 0);

    // 1. Update history status
    doc.status = 'credited';
    doc.creditedAt = new Date();
    doc.creditedNotes = typeof notes === 'string' ? notes.trim() : '';
    await doc.save();

    // 2. Credit the wallet
    if (amountToCredit > 0) {
        await FoodDeliveryWallet.findOneAndUpdate(
            { deliveryPartnerId: doc.deliveryPartnerId },
            { $inc: { balance: amountToCredit, totalEarnings: amountToCredit } },
            { upsert: true }
        );

        // 3. Create a transaction for ledger
        try {
            await DeliveryBonusTransaction.create({
                deliveryPartnerId: doc.deliveryPartnerId,
                transactionId: `ADDON-${String(doc._id).slice(-8).toUpperCase()}-${Date.now().toString().slice(-4)}`,
                amount: amountToCredit,
                reference: `Earning Addon: ${doc.offerId?.title || 'Offer Reward'}`
            });
        } catch (txnError) {
            console.error('Failed to create bonus transaction:', txnError);
            // Non-blocking but should be logged.
        }
    }

    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: doc.deliveryPartnerId },
            {
                title: 'Incentive Credited! 🎯',
                body: `Your incentive for "${doc.offerId?.title || 'Earning Addon'}" has been approved and moved to your pocket.`,
                image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                data: {
                    type: 'incentive_credited',
                    historyId: String(doc._id),
                    amount: String(doc.earningAmount || 0)
                }
            }
        );
    } catch (e) {
        console.error('Failed to send incentive credited notification:', e);
    }

    return doc.toObject();
}

export async function cancelEarningAddonHistory(historyId, reason) {
    if (!historyId || !mongoose.Types.ObjectId.isValid(historyId)) return null;
    const doc = await FoodEarningAddonHistory.findById(historyId).populate('offerId');
    if (!doc) return null;
    if (doc.status !== 'pending') return doc.toObject();
    doc.status = 'cancelled';
    doc.cancelledAt = new Date();
    doc.cancelReason = typeof reason === 'string' ? reason.trim() : '';
    await doc.save();

    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: doc.deliveryPartnerId },
            {
                title: 'Incentive Update 📋',
                body: `Your incentive request for "${doc.offerId?.title || 'Earning Addon'}" was not approved. Reason: ${doc.cancelReason || 'Ineligible'}`,
                image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                data: {
                    type: 'incentive_rejected',
                    historyId: String(doc._id),
                    reason: doc.cancelReason
                }
            }
        );
    } catch (e) {
        console.error('Failed to send incentive rejection notification:', e);
    }

    return doc.toObject();
}

export async function checkEarningAddonCompletions(deliveryPartnerId, _force = false) {
    const now = new Date();

    // Only search for active offers that are currently running.
    const activeOffers = await FoodEarningAddon.find({
        status: 'active',
        startDate: { $lte: now },
        endDate: { $gte: now }
    }).lean();

    if (activeOffers.length === 0) return { completionsFound: 0 };

    let partnerIds = [];
    if (deliveryPartnerId === 'all') {
        const partners = await FoodDeliveryPartner.find({ status: 'approved' }).select('_id').lean();
        partnerIds = partners.map(p => p._id);
    } else if (deliveryPartnerId && mongoose.Types.ObjectId.isValid(deliveryPartnerId)) {
        partnerIds = [deliveryPartnerId];
    }

    if (partnerIds.length === 0) return { completionsFound: 0 };

    let globalCompletions = 0;

    for (const pId of partnerIds) {
        for (const offer of activeOffers) {
            // Find existing history so we don't grant it twice for the same offer.
            const existing = await FoodEarningAddonHistory.findOne({
                deliveryPartnerId: pId,
                offerId: offer._id,
                status: { $in: ['pending', 'credited'] }
            }).lean();

            if (existing) continue;

            // Count orders delivered by this partner during the offer period.
            const orderCount = await FoodOrder.countDocuments({
                'dispatch.deliveryPartnerId': pId,
                orderStatus: 'delivered',
                createdAt: { $gte: offer.startDate, $lte: offer.endDate }
            });

            if (orderCount >= (offer.requiredOrders || 1)) {
                // Requirement met!
                await FoodEarningAddonHistory.create({
                    offerId: offer._id,
                    deliveryPartnerId: pId,
                    ordersCompleted: orderCount,
                    ordersRequired: offer.requiredOrders,
                    earningAmount: offer.earningAmount,
                    totalEarning: offer.earningAmount,
                    status: 'pending',
                    completedAt: now
                });

                // Update current redemptions in addon
                await FoodEarningAddon.findByIdAndUpdate(offer._id, { $inc: { currentRedemptions: 1 } });

                globalCompletions++;
            }
        }
    }

    return { completionsFound: globalCompletions };
}

export async function getDeliveryPartnerById(id) {
    const partner = await FoodDeliveryPartner.findById(id).lean();
    if (!partner) return null;
    const deliveryId = partner._id ? `DP-${partner._id.toString().slice(-8).toUpperCase()}` : null;
    return {
        ...partner,
        email: partner.email || null,
        deliveryId,
        status: partner.status === 'rejected' ? 'blocked' : partner.status,
        profileImage: partner.profilePhoto ? { url: partner.profilePhoto } : null,
        documents: {
            aadhar: (partner.aadharPhoto || partner.aadharNumber)
                ? { number: partner.aadharNumber || null, document: partner.aadharPhoto || null }
                : null,
            pan: (partner.panPhoto || partner.panNumber)
                ? { number: partner.panNumber || null, document: partner.panPhoto || null }
                : null,
            drivingLicense: partner.drivingLicensePhoto ? { document: partner.drivingLicensePhoto } : null,
            bankDetails:
                partner.bankAccountHolderName || partner.bankAccountNumber || partner.bankIfscCode || partner.bankName
                    ? {
                        accountHolderName: partner.bankAccountHolderName || null,
                        accountNumber: partner.bankAccountNumber || null,
                        ifscCode: partner.bankIfscCode || null,
                        bankName: partner.bankName || null
                    }
                    : null
        },
        location: (partner.address || partner.city || partner.state)
            ? { addressLine1: partner.address, city: partner.city, state: partner.state }
            : null,
        vehicle: (partner.vehicleType || partner.vehicleName || partner.vehicleNumber)
            ? {
                type: partner.vehicleType,
                brand: partner.vehicleName,
                model: partner.vehicleName,
                number: partner.vehicleNumber
            }
            : null
    };
}

export async function getDeliverymanReviews(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = {
        'ratings.deliveryPartner.rating': { $exists: true, $ne: null }
    };

    if (query.search && String(query.search).trim()) {
        const term = String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(term, 'i');

        // Find delivery partners matching search
        const partners = await FoodDeliveryPartner.find({
            $or: [
                { name: searchRegex },
                { phone: searchRegex }
            ]
        }).select('_id').lean();

        // Find customers matching search
        const customers = await FoodUser.find({
            $or: [
                { name: searchRegex },
                { email: searchRegex }
            ]
        }).select('_id').lean();

        filter.$or = [
            { orderId: searchRegex },
            { 'ratings.deliveryPartner.comment': searchRegex },
            { 'dispatch.deliveryPartnerId': { $in: partners.map(p => p._id) } },
            { userId: { $in: customers.map(c => c._id) } }
        ];
    }

    const [docs, total] = await Promise.all([
        FoodOrder.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('userId', 'name email phone')
            .populate('dispatch.deliveryPartnerId', 'name phone')
            .select('orderId userId dispatch.deliveryPartnerId ratings.deliveryPartner createdAt deliveryState.deliveredAt')
            .lean(),
        FoodOrder.countDocuments(filter)
    ]);

    const reviews = docs.map((doc, index) => ({
        sl: skip + index + 1,
        orderId: doc.orderId,
        deliveryman: doc.dispatch?.deliveryPartnerId?.name || 'Unknown',
        deliverymanId: doc.dispatch?.deliveryPartnerId?._id || 'N/A',
        deliverymanPhone: doc.dispatch?.deliveryPartnerId?.phone || 'N/A',
        customer: doc.userId?.name || 'Unknown',
        customerId: doc.userId?._id || 'N/A',
        customerPhone: doc.userId?.phone || 'N/A',
        review: doc.ratings?.deliveryPartner?.comment || '',
        rating: doc.ratings?.deliveryPartner?.rating || 0,
        submittedAt: doc.createdAt,
        deliveredAt: doc.deliveryState?.deliveredAt
    }));

    return { reviews, total, page, limit };
}

export async function approveDeliveryPartner(id) {
    const partner = await FoodDeliveryPartner.findById(id);
    if (!partner) return null;
    partner.status = 'approved';
    partner.approvedAt = new Date();
    partner.rejectedAt = undefined;
    partner.rejectionReason = undefined;
    await partner.save();

    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: partner._id },
            {
                title: 'Welcome Aboard! 🚲',
                body: `Your delivery partner application has been approved. You can now go online and start earning!`,
                image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                data: {
                    type: 'onboarding_approved',
                    partnerId: String(partner._id)
                }
            }
        );
    } catch (e) {
        console.error('Failed to send delivery partner approval notification:', e);
    }

    // Referral crediting: on approval, credit the referrer partner's pocket balance via DeliveryBonusTransaction.
    try {
        const referrerId = partner.referredBy ? String(partner.referredBy) : '';
        if (referrerId && mongoose.Types.ObjectId.isValid(referrerId)) {
            const already = await FoodReferralLog.findOne({ refereeId: partner._id, role: 'DELIVERY_PARTNER' }).lean();
            if (!already) {
                const settingsDoc = await FoodReferralSettings.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
                const reward = Math.max(0, Number(settingsDoc?.referralRewardDelivery) || 0);
                const limit = Math.max(0, Number(settingsDoc?.referralLimitDelivery) || 0);
                const referrer = await FoodDeliveryPartner.findById(referrerId).select('_id referralCount status').lean();

                if (referrer && referrer.status === 'approved' && reward > 0 && limit > 0 && Number(referrer.referralCount || 0) < limit) {
                    const log = await FoodReferralLog.create({
                        referrerId: referrer._id,
                        refereeId: partner._id,
                        role: 'DELIVERY_PARTNER',
                        rewardAmount: reward,
                        status: 'credited'
                    });

                    await Promise.all([
                        FoodDeliveryPartner.updateOne({ _id: referrer._id }, { $inc: { referralCount: 1 } }),
                        addDeliveryPartnerBonus(
                            { deliveryPartnerId: String(referrer._id), amount: reward, reference: 'Referral bonus' },
                            null
                        )
                    ]);
                } else {
                    await FoodReferralLog.create({
                        referrerId: new mongoose.Types.ObjectId(referrerId),
                        refereeId: partner._id,
                        role: 'DELIVERY_PARTNER',
                        rewardAmount: reward,
                        status: 'rejected',
                        reason: !referrer ? 'referrer_not_found' : reward <= 0 ? 'reward_disabled' : limit <= 0 ? 'limit_disabled' : 'limit_reached'
                    });
                }
            }
        }
    } catch (e) {
        // Never fail approval due to referral errors.
        // eslint-disable-next-line no-console
        console.warn('Referral crediting failed (delivery approval):', e?.message || e);
    }
    return partner.toObject();
}

/** Tells the partner's device immediately (socket + push) that the account status changed. Best effort. */
async function notifyDeliveryPartnerAccountStatus(partner, status, reason) {
    const messages = {
        terminated: 'Your Eqosy delivery account has been terminated. You can no longer use this account.',
        on_hold: 'Your account is on hold. You will not receive new orders and cannot withdraw until it is released.',
        approved: 'Your account hold has been removed. You can go online and receive orders again.',
    };
    const message = `${messages[status] || 'Your account status changed.'}${reason && status !== 'approved' ? ` Reason: ${reason}` : ''}`;
    try {
        const { getIO, rooms } = await import('../../../../config/socket.js');
        getIO()?.to(rooms.delivery(partner._id)).emit('account_status_changed', { status, message, reason: reason || '' });
    } catch (_) { /* socket is best effort */ }
    try {
        const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: partner._id },
            { title: status === 'approved' ? 'Account active again' : status === 'on_hold' ? 'Account on hold' : 'Account terminated', body: message, data: { type: 'account_status_changed', status } },
        );
    } catch (_) { /* push is best effort */ }
}

/**
 * TERMINATE a delivery partner: account is closed. Profile, wallet and order history are kept, the partner is taken
 * offline, gets no further orders, and every API call from their device is rejected (they are logged out).
 */
export async function deactivateDeliveryPartner(id, reason = '') {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const text = typeof reason === 'string' ? reason.trim() : '';
    const updated = await FoodDeliveryPartner.findByIdAndUpdate(
        id,
        {
            $set: {
                status: 'terminated',
                terminatedAt: new Date(),
                terminationReason: text || 'Account terminated by admin',
                approvedAt: null,
                availabilityStatus: 'offline'
            }
        },
        { new: true }
    ).lean();
    if (updated) {
        // Drop saved sessions so the device cannot refresh its way back in.
        try { await FoodRefreshToken.deleteMany({ userId: updated._id }); } catch (_) { /* best effort */ }
        await notifyDeliveryPartnerAccountStatus(updated, 'terminated', text);
    }
    return updated;
}

/** PUT ON HOLD: partner can still log in and see the app, but gets no new orders and cannot withdraw. */
export async function holdDeliveryPartner(id, reason = '') {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const text = typeof reason === 'string' ? reason.trim() : '';
    const updated = await FoodDeliveryPartner.findOneAndUpdate(
        { _id: id, status: { $in: ['approved', 'on_hold'] } },
        { $set: { status: 'on_hold', holdAt: new Date(), holdReason: text, availabilityStatus: 'offline' } },
        { new: true }
    ).lean();
    if (updated) await notifyDeliveryPartnerAccountStatus(updated, 'on_hold', text);
    return updated;
}

/** Releases a hold (on_hold -> approved). */
export async function releaseDeliveryPartnerHold(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const updated = await FoodDeliveryPartner.findOneAndUpdate(
        { _id: id, status: 'on_hold' },
        { $set: { status: 'approved', holdReason: '', holdAt: null } },
        { new: true }
    ).lean();
    if (updated) await notifyDeliveryPartnerAccountStatus(updated, 'approved');
    return updated;
}

export async function rejectDeliveryPartner(id, reason) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const updated = await FoodDeliveryPartner.findByIdAndUpdate(
        id,
        {
            $set: {
                status: 'rejected',
                rejectedAt: new Date(),
                rejectionReason: typeof reason === 'string' ? reason.trim() : undefined,
                approvedAt: null
            }
        },
        { new: true }
    ).lean();

    if (updated) {
        try {
            const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnerSafely(
                { ownerType: 'DELIVERY_PARTNER', ownerId: updated._id },
                {
                    title: 'Onboarding Update 📋',
                    body: `Your application to join as a delivery partner was rejected. Reason: ${reason || 'Incomplete documents'}.`,
                    image: 'https://i.ibb.co/5GzXz7r/Eqosy-Brand-Image.png',
                    data: {
                        type: 'onboarding_rejected',
                        partnerId: String(updated._id),
                        reason: reason || ''
                    }
                }
            );
        } catch (e) {
            console.error('Failed to send delivery partner rejection notification:', e);
        }
    }
    return updated;
}

// ----- Zones CRUD -----
export async function getZones(query, adminContext = null) {
    const isPicker = query.picker === 'true' || query.picker === '1' || query.picker === true;
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || (isPicker ? 500 : 100), 1), isPicker ? 500 : 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;
    const isActive = query.isActive;
    const search = typeof query.search === 'string' ? query.search.trim() : '';

    const filter = {};

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
        const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map(id => new mongoose.Types.ObjectId(id));
        if (zoneObjectIds.length === 0) {
            return { zones: [], total: 0, page, limit };
        }
        filter._id = { $in: zoneObjectIds };
    }
    if (isActive !== undefined && isActive !== '') {
        filter.isActive = isActive === 'true' || isActive === '1';
    }
    if (search) {
        filter.$or = [
            { name: { $regex: search, $options: 'i' } },
            { zoneName: { $regex: search, $options: 'i' } },
            { serviceLocation: { $regex: search, $options: 'i' } },
            { country: { $regex: search, $options: 'i' } }
        ];
    }

    if (isPicker) {
        const [zones, total] = await Promise.all([
            FoodZone.find(filter)
                .select('_id name zoneName isActive')
                .sort({ name: 1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            FoodZone.countDocuments(filter),
        ]);

        return { zones, total, page, limit };
    }

    const [zones, total, countByZone] = await Promise.all([
        FoodZone.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
        FoodZone.countDocuments(filter),
        FoodRestaurant.aggregate([
            { $match: { zoneId: { $ne: null } } },
            { $group: { _id: '$zoneId', count: { $sum: 1 } } }
        ])
    ]);

    const countMap = new Map(
        countByZone.map((item) => [String(item._id), item.count])
    );

    const zonesWithCounts = zones.map((zone) => ({
        ...zone,
        restaurantsCount: countMap.get(String(zone._id)) || 0
    }));

    return { zones: zonesWithCounts, total, page, limit };
}

export async function getZoneById(id) {
    return FoodZone.findById(id).lean();
}

export async function createZone(body) {
    const name = typeof body.name === 'string' ? body.name.trim() : (body.zoneName && body.zoneName.trim()) || '';
    if (!name) return { error: 'Zone name is required' };
    const coordinates = Array.isArray(body.coordinates) ? body.coordinates : [];
    if (coordinates.length < 3) return { error: 'At least 3 coordinates (polygon points) are required' };

    const normalized = coordinates.map((c) => ({
        latitude: Number(c.latitude) || 0,
        longitude: Number(c.longitude) || 0
    }));

    const zone = new FoodZone({
        name,
        zoneName: body.zoneName && body.zoneName.trim() ? body.zoneName.trim() : name,
        country: (body.country && body.country.trim()) || 'India',
        serviceLocation: (body.serviceLocation && body.serviceLocation.trim()) || name,
        unit: body.unit === 'miles' ? 'miles' : 'kilometer',
        coordinates: normalized,
        isActive: body.isActive !== false
    });
    await zone.save();
    return { zone: zone.toObject() };
}

export async function updateZone(id, body) {
    const zone = await FoodZone.findById(id);
    if (!zone) return null;

    if (body.name !== undefined) zone.name = String(body.name).trim();
    if (body.zoneName !== undefined) zone.zoneName = String(body.zoneName).trim();
    if (body.country !== undefined) zone.country = String(body.country).trim();
    if (body.serviceLocation !== undefined) zone.serviceLocation = String(body.serviceLocation).trim();
    if (body.unit !== undefined) zone.unit = body.unit === 'miles' ? 'miles' : 'kilometer';
    if (body.isActive !== undefined) zone.isActive = body.isActive !== false;
    if (Array.isArray(body.coordinates) && body.coordinates.length >= 3) {
        zone.coordinates = body.coordinates.map((c) => ({
            latitude: Number(c.latitude) || 0,
            longitude: Number(c.longitude) || 0
        }));
    }
    if (zone.name) zone.serviceLocation = zone.serviceLocation || zone.name;

    await zone.save();
    return { zone: zone.toObject() };
}

export const DEFAULT_ORDERING_PAUSED_MESSAGE =
    'Due to heavy rain we are not taking orders in your area right now. Please try again a little later.';

/**
 * Pause / resume new orders for one zone and set the message customers see.
 * Zone-restricted subadmins can only change their own zones.
 */
export async function setZoneOrdering(id, body = {}, adminContext = null) {
    if (!mongoose.Types.ObjectId.isValid(id)) return { error: 'Invalid zone id' };

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const allowed = normalizeObjectIdList(adminContext.food_zone_ids || adminContext.zone_ids || []).map(String);
        if (!allowed.includes(String(id))) return { error: 'You do not have access to this zone', status: 403 };
    }

    const zone = await FoodZone.findById(id);
    if (!zone) return null;

    const paused = body.paused === true || body.paused === 'true' || body.paused === 1;
    zone.orderingPaused = paused;
    if (body.message !== undefined) {
        zone.orderingPausedMessage = String(body.message || '').trim().slice(0, 300);
    }
    if (paused && !zone.orderingPausedMessage) zone.orderingPausedMessage = DEFAULT_ORDERING_PAUSED_MESSAGE;
    zone.orderingPausedAt = paused ? new Date() : null;
    zone.orderingPausedBy = paused && adminContext?._id && mongoose.Types.ObjectId.isValid(adminContext._id)
        ? adminContext._id
        : null;
    await zone.save();
    return { zone: zone.toObject() };
}

/**
 * Set the daily auto open/close ordering schedule for one zone.
 * body: { enabled: boolean, openTime: "HH:mm", closeTime: "HH:mm" }
 */
export async function setZoneOrderingSchedule(id, body = {}, adminContext = null) {
    if (!mongoose.Types.ObjectId.isValid(id)) return { error: 'Invalid zone id' };

    if (adminContext && !isSuperAdminLike(adminContext)) {
        const allowed = normalizeObjectIdList(adminContext.food_zone_ids || adminContext.zone_ids || []).map(String);
        if (!allowed.includes(String(id))) return { error: 'You do not have access to this zone', status: 403 };
    }

    const enabled = body.enabled === true || body.enabled === 'true' || body.enabled === 1;
    const openTime = String(body.openTime || '').trim();
    const closeTime = String(body.closeTime || '').trim();
    if (enabled) {
        if (!isValidTimeString(openTime) || !isValidTimeString(closeTime)) {
            return { error: 'Opening and closing time must be in HH:mm format' };
        }
        if (openTime === closeTime) return { error: 'Opening and closing time cannot be the same' };
    }

    const zone = await FoodZone.findById(id);
    if (!zone) return null;

    zone.orderingSchedule = {
        enabled,
        openTime: isValidTimeString(openTime) ? openTime : zone.orderingSchedule?.openTime || '09:00',
        closeTime: isValidTimeString(closeTime) ? closeTime : zone.orderingSchedule?.closeTime || '23:00',
        timezone: zone.orderingSchedule?.timezone || 'Asia/Kolkata'
    };
    await zone.save();
    return { zone: withOrderingState(zone.toObject()) };
}

export async function deleteZone(id) {
    const zone = await FoodZone.findByIdAndDelete(id);
    return zone ? { id } : null;
}

// ----- Withdrawals (admin) -----
export async function getWithdrawals(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 500);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = {};
    if (query.status && query.status !== 'all') {
        filter.status = query.status.toLowerCase();
    }
    if (query.restaurantId && mongoose.Types.ObjectId.isValid(query.restaurantId)) {
        filter.restaurantId = new mongoose.Types.ObjectId(query.restaurantId);
    }

    const [withdrawals, total] = await Promise.all([
        FoodRestaurantWithdrawal.find(filter)
            .populate('restaurantId', 'restaurantName profileImage ownerName phone ownerPhone accountHolderName accountNumber ifscCode accountType upiId upiQrImage payoutVerification')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        FoodRestaurantWithdrawal.countDocuments(filter)
    ]);

    // UI expects status with first letter capitalized, and data in 'requests' key
    const requests = withdrawals.map((w) => ({
        ...w,
        id: w._id,
        restaurantName: w.restaurantId?.restaurantName || 'N/A',
        restaurantIdString: w.restaurantId ? `REST${w.restaurantId._id.toString().slice(-6).padStart(6, '0')}` : 'N/A',
        accountVerification: {
            status: w.restaurantId?.payoutVerification?.status || 'unverified',
            registeredName: w.restaurantId?.payoutVerification?.registeredName || '',
            failureReason: w.restaurantId?.payoutVerification?.failureReason || ''
        },
        restaurantBankDetails: {
            accountHolderName: w.restaurantId?.accountHolderName || '',
            accountNumber: w.restaurantId?.accountNumber || '',
            ifscCode: w.restaurantId?.ifscCode || '',
            accountType: w.restaurantId?.accountType || '',
            upiId: w.restaurantId?.upiId || '',
            upiQrImage: w.restaurantId?.upiQrImage || ''
        },
        status: w.status.charAt(0).toUpperCase() + w.status.slice(1)
    }));

    return { requests, total, page, limit };
}

export async function updateWithdrawalStatus(id, { status, adminNote, rejectionReason, transactionId }) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) throw new ValidationError('Invalid withdrawal ID');

    const nextStatus = String(status).toLowerCase();
    const update = {
        status: nextStatus,
        adminNote,
        rejectionReason,
        transactionId,
        processedAt: new Date()
    };

    const existingWithdrawal = await FoodRestaurantWithdrawal.findById(id).lean();
    if (!existingWithdrawal) throw new ValidationError('Withdrawal request not found');

    const isApproval = ['approved', 'completed', 'settled'].includes(nextStatus);
    if (isApproval && APPROVED_STATUSES.includes(existingWithdrawal.status)) {
        // Already approved (payout in progress / done): never pay or settle twice.
        return FoodRestaurantWithdrawal.findById(id).populate('restaurantId', 'restaurantName').lean();
    }

    // Auto payout: verified account only. Throws (withdrawal stays pending) if it cannot be paid.
    let payoutDoc = null;
    if (isApproval) {
        payoutDoc = await createPayoutForWithdrawal('restaurant', existingWithdrawal);
        if (payoutDoc) {
            update.status = 'approved';
            update.payout = payoutDoc;
            update.transactionId = payoutDoc.utr || payoutDoc.razorpayPayoutId;
        }
    }

    const updated = await FoodRestaurantWithdrawal.findByIdAndUpdate(
        id,
        { $set: update },
        { new: true }
    ).populate('restaurantId', 'restaurantName').lean();

    if (!updated) throw new ValidationError('Withdrawal request not found');

    if (isApproval) {
        try {
            const targetRestaurantId = updated.restaurantId?._id || updated.restaurantId;
            await FoodTransaction.updateMany(
                {
                    restaurantId: targetRestaurantId,
                    status: { $in: ['captured', 'authorized'] },
                    'settlement.isRestaurantSettled': { $ne: true }
                },
                {
                    $set: {
                        'settlement.isRestaurantSettled': true,
                        'settlement.restaurantSettledAt': new Date(),
                        'settlement.restaurantWithdrawalId': updated._id
                    }
                }
            );

            // With auto payout the "credited" message is sent by the payout webhook once the bank confirms.
            const awaitingPayoutConfirmation = payoutDoc && payoutDoc.status !== 'processed';
            if (targetRestaurantId && !awaitingPayoutConfirmation) {
                const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
                await notifyOwnersSafely(
                    [{ ownerType: 'RESTAURANT', ownerId: targetRestaurantId }],
                    {
                        title: 'Withdrawal Request Approved! 🎉',
                        body: 'Your withdrawal request have approved successfully and money has been credited to your selected bank account',
                        data: {
                            type: 'WITHDRAWAL_APPROVED',
                            withdrawalId: String(updated._id),
                            amount: String(updated.amount)
                        }
                    }
                );
            }
        } catch (err) {
            logger.warn(`Failed to update transaction settlement or notify on withdrawal approval: ${err?.message || err}`);
        }
    }

    return updated;
}

export async function getDeliveryWithdrawals(query = {}) {
    const limit = parseInt(query.limit, 10) || 100;
    const page = parseInt(query.page, 10) || 1;
    const skip = (page - 1) * limit;

    const filter = {};
    if (query.status && query.status !== 'All') {
        filter.status = query.status.toLowerCase();
    }

    if (query.search) {
        // Search by amount or placeholder for name (name requires join usually)
        if (!isNaN(query.search)) {
            filter.amount = Number(query.search);
        }
    }

    const [withdrawals, total] = await Promise.all([
        FoodDeliveryWithdrawal.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('deliveryPartnerId', 'name phone profilePartnerId upiId upiQrCode payoutVerification')
            .lean(),
        FoodDeliveryWithdrawal.countDocuments(filter)
    ]);

    const requests = withdrawals.map((w) => ({
        ...w,
        id: w._id,
        deliveryName: w.deliveryPartnerId?.name || 'N/A',
        deliveryPhone: w.deliveryPartnerId?.phone || 'N/A',
        deliveryIdString: w.deliveryPartnerId?.profilePartnerId || 'N/A',
        accountVerification: {
            status: w.deliveryPartnerId?.payoutVerification?.status || 'unverified',
            registeredName: w.deliveryPartnerId?.payoutVerification?.registeredName || '',
            failureReason: w.deliveryPartnerId?.payoutVerification?.failureReason || ''
        },
        status: w.status.charAt(0).toUpperCase() + w.status.slice(1)
    }));

    return { requests, total, page, limit };
}

export async function updateDeliveryWithdrawalStatus(id, { status, adminNote, rejectionReason, transactionId }) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) throw new ValidationError('Invalid withdrawal ID');

    const update = {
        status: String(status).toLowerCase(),
        adminNote,
        rejectionReason,
        transactionId,
        processedAt: new Date()
    };

    const existingWithdrawal = await FoodDeliveryWithdrawal.findById(id).lean();
    if (!existingWithdrawal) throw new ValidationError('Withdrawal request not found');

    const isApproval = APPROVED_STATUSES.includes(String(status).toLowerCase());
    if (isApproval && APPROVED_STATUSES.includes(existingWithdrawal.status)) {
        // Already approved (payout in progress / done): never pay or deduct twice.
        return FoodDeliveryWithdrawal.findById(id).populate('deliveryPartnerId', 'name phone profilePartnerId').lean();
    }

    // Auto payout: verified account only. Throws (withdrawal stays pending) if it cannot be paid.
    let payoutDoc = null;
    if (isApproval) {
        payoutDoc = await createPayoutForWithdrawal('delivery', existingWithdrawal);
        if (payoutDoc) {
            update.status = 'approved';
            update.payout = payoutDoc;
            update.transactionId = payoutDoc.utr || payoutDoc.razorpayPayoutId;
        }
    }

    const updated = await FoodDeliveryWithdrawal.findByIdAndUpdate(
        id,
        { $set: update },
        { new: true }
    ).populate('deliveryPartnerId', 'name phone profilePartnerId').lean();

    if (!updated) throw new ValidationError('Withdrawal request not found');

    // If approved, deduct from wallet balance
    if (isApproval) {
        const amount = Number(updated.amount || 0);
        if (amount > 0) {
            await FoodDeliveryWallet.findOneAndUpdate(
                { deliveryPartnerId: updated.deliveryPartnerId?._id || updated.deliveryPartnerId },
                {
                    $inc: {
                        balance: -amount,
                        totalSettled: amount
                    }
                }
            );
        }

        try {
            const partnerId = updated.deliveryPartnerId?._id || updated.deliveryPartnerId;
            // With auto payout the "credited" message is sent by the payout webhook once the bank confirms.
            const awaitingPayoutConfirmation = payoutDoc && payoutDoc.status !== 'processed';
            if (partnerId && !awaitingPayoutConfirmation) {
                const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
                await notifyOwnersSafely(
                    [{ ownerType: 'DELIVERY_PARTNER', ownerId: partnerId }],
                    {
                        title: 'Withdrawal Request Approved! 🎉',
                        body: 'Your withdrawal request have approved successfully and money has been credited to your selected bank account',
                        data: {
                            type: 'WITHDRAWAL_APPROVED',
                            withdrawalId: String(updated._id),
                            amount: String(updated.amount)
                        }
                    }
                );
            }
        } catch (err) {
            logger.warn(`Failed to notify delivery partner on withdrawal approval: ${err?.message || err}`);
        }
    }

    return updated;
}

/**
 * Fetch delivery partner wallets with financial summary
 */
export async function getDeliveryWallets(query = {}) {
    const limit = parseInt(query.limit, 10) || 20;
    const page = parseInt(query.page, 10) || 1;
    const skip = (page - 1) * limit;

    const filter = { status: 'approved' };
    if (query.search) {
        filter.$or = [
            { name: new RegExp(query.search, 'i') },
            { phone: new RegExp(query.search, 'i') },
            { email: new RegExp(query.search, 'i') }
        ];
    }

    const [partners, total] = await Promise.all([
        FoodDeliveryPartner.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        FoodDeliveryPartner.countDocuments(filter)
    ]);

    const cashLimitSettings = await getDeliveryCashLimitSettings();
    const { getCodCashLimit } = await import('../../delivery/services/deliveryCashLimit.service.js');
    const globalLimit = await getCodCashLimit();

    const partnerObjectIds = partners
        .map((p) => p._id)
        .filter((id) => mongoose.Types.ObjectId.isValid(id));

    // Live aggregated calculations across orders, deposits, bonuses, and withdrawals
    const [earningsAgg, cashCollectedAgg, cashDepositsAgg, bonusAgg, withdrawalAgg] = await Promise.all([
        // 1. Total Rider Earnings from Delivered Orders
        FoodOrder.aggregate([
            { $match: { 'dispatch.deliveryPartnerId': { $in: partnerObjectIds }, orderStatus: 'delivered' } },
            { $group: { _id: '$dispatch.deliveryPartnerId', totalEarned: { $sum: { $ifNull: ['$riderEarning', '$pricing.deliveryFee', 0] } } } }
        ]),
        // 2. Gross COD Cash Collected (customer bill total)
        FoodOrder.aggregate([
            {
                $match: {
                    'dispatch.deliveryPartnerId': { $in: partnerObjectIds },
                    orderStatus: 'delivered',
                    'payment.method': 'cash'
                }
            },
            { $group: { _id: '$dispatch.deliveryPartnerId', cashCollected: { $sum: { $ifNull: ['$pricing.total', '$totalAmount', 0] } } } }
        ]),
        // 3. Completed Cash Deposits to Admin
        FoodDeliveryCashDeposit.aggregate([
            {
                $match: {
                    deliveryPartnerId: { $in: partnerObjectIds },
                    status: 'Completed'
                }
            },
            { $group: { _id: '$deliveryPartnerId', depositedCash: { $sum: { $ifNull: ['$amount', 0] } } } }
        ]),
        // 4. Admin Bonuses
        DeliveryBonusTransaction.aggregate([
            { $match: { deliveryPartnerId: { $in: partnerObjectIds } } },
            { $group: { _id: '$deliveryPartnerId', total: { $sum: { $ifNull: ['$amount', 0] } } } }
        ]),
        // 5. Withdrawals
        FoodDeliveryWithdrawal.aggregate([
            { $match: { deliveryPartnerId: { $in: partnerObjectIds } } },
            {
                $group: {
                    _id: '$deliveryPartnerId',
                    totalWithdrawn: { $sum: { $cond: [{ $eq: ['$status', 'approved'] }, '$amount', 0] } },
                    pendingWithdrawals: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, '$amount', 0] } }
                }
            }
        ])
    ]);

    const earningsMap = new Map((earningsAgg || []).map((item) => [String(item._id), Number(item.totalEarned || 0)]));
    const cashCollectedMap = new Map((cashCollectedAgg || []).map((item) => [String(item._id), Number(item.cashCollected || 0)]));
    const cashDepositedMap = new Map((cashDepositsAgg || []).map((item) => [String(item._id), Number(item.depositedCash || 0)]));
    const bonusMap = new Map((bonusAgg || []).map((item) => [String(item._id), Number(item.total || 0)]));
    const withdrawalMap = new Map((withdrawalAgg || []).map((item) => [String(item._id), {
        totalWithdrawn: Number(item.totalWithdrawn || 0),
        pendingWithdrawals: Number(item.pendingWithdrawals || 0)
    }]));

    const wallets = partners.map((p) => {
        const pIdStr = String(p._id);
        const totalEarned = earningsMap.get(pIdStr) || 0;
        const grossCashCollected = cashCollectedMap.get(pIdStr) || 0;
        const totalDepositedCash = cashDepositedMap.get(pIdStr) || 0;
        const cashInHand = Math.max(0, grossCashCollected - totalDepositedCash);
        const totalBonus = bonusMap.get(pIdStr) || 0;
        const wData = withdrawalMap.get(pIdStr) || { totalWithdrawn: 0, pendingWithdrawals: 0 };
        const totalWithdrawn = wData.totalWithdrawn || 0;
        const pendingWithdrawals = wData.pendingWithdrawals || 0;

        const remainingCashLimit = globalLimit - cashInHand;
        const availableCashLimit = Math.max(0, globalLimit - cashInHand);
        const pocketBalance = Math.max(0, (totalEarned + totalBonus) - (totalWithdrawn + pendingWithdrawals));

        return {
            walletId: String(p._id),
            deliveryId: p._id,
            name: p.name || 'Delivery Partner',
            deliveryIdString: p.phone || `DP-${String(p._id).slice(-8).toUpperCase()}`,
            pocketBalance,
            cashInHand,
            cashCollected: cashInHand,
            grossCashCollected,
            totalDepositedCash,
            remainingCashLimit,
            availableCashLimit,
            totalCashLimit: globalLimit,
            totalEarning: totalEarned,
            bonus: totalBonus,
            totalWithdrawn,
            pendingWithdrawals
        };
    });

    return {
        wallets,
        pagination: {
            total,
            page,
            limit,
            pages: Math.ceil(total / limit) || 1
        }
    };
}

/**
 * Fetch cash limit settlement (deposit) transactions
 */
export async function getCashLimitSettlements(query = {}) {
    const limit = parseInt(query.limit, 10) || 20;
    const page = parseInt(query.page, 10) || 1;
    const skip = (page - 1) * limit;

    const filter = {};
    if (query.search) {
        // Search by razorpay ID or find partner IDs to search by partner
        if (query.search.startsWith('pay_')) {
            filter.razorpayPaymentId = query.search;
        }
    }

    const [deposits, total] = await Promise.all([
        FoodDeliveryCashDeposit.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('deliveryPartnerId', 'name phone')
            .lean(),
        FoodDeliveryCashDeposit.countDocuments(filter)
    ]);

    const transactions = deposits.map((d) => ({
        id: d._id,
        createdAt: d.createdAt,
        deliveryId: d.deliveryPartnerId?._id,
        deliveryName: d.deliveryPartnerId?.name || 'N/A',
        deliveryIdString: d.deliveryPartnerId?.phone || 'N/A',
        amount: Number(d.amount || 0),
        status: d.status,
        razorpayPaymentId: d.razorpayPaymentId || '-',
        paymentMethod: d.paymentMethod,
        utr: d.utr || '',
        proofUrl: d.proofUrl || '',
        partnerNote: d.partnerNote || '',
        adminNote: d.adminNote || ''
    }));

    return {
        transactions,
        pagination: {
            total,
            page,
            limit,
            pages: Math.ceil(total / limit) || 1
        }
    };
}

export async function getSidebarBadges() {
    try {
        const [
            pendingRestaurants,
            pendingDeliveryPartners,
            pendingFoods,
            pendingAddons,
            pendingOrders,
            pendingOfflinePayments,
            pendingRestaurantWithdrawals,
            pendingDeliveryWithdrawals,
            openUserSupportTickets,
            openDeliverySupportTickets,
            pendingEarningAddons,
            pendingSafetyReports,
            pendingEmergencyHelp,
            pendingRestaurantComplaints,
            pendingEmergencyOffline,
            pendingHandovers,
            pendingRestaurantChangeRequests,
        ] = await Promise.all([
            FoodRestaurant.countDocuments({ status: 'pending' }),
            FoodDeliveryPartner.countDocuments({ status: 'pending' }),
            FoodItem.countDocuments({ approvalStatus: 'pending' }),
            FoodAddon.countDocuments({ approvalStatus: 'pending' }),
            FoodOrder.countDocuments({ orderStatus: 'pending' }),
            FoodOrder.countDocuments({ paymentMethod: 'offline_payment', orderStatus: 'pending' }),
            FoodRestaurantWithdrawal.countDocuments({ status: 'pending' }),
            FoodDeliveryWithdrawal.countDocuments({ status: 'pending' }),
            FoodSupportTicket.countDocuments({ status: 'open', userId: { $exists: true }, restaurantId: { $exists: false } }),
            DeliverySupportTicket.countDocuments({ status: 'open' }),
            FoodEarningAddonHistory.countDocuments({ status: 'pending' }),
            FoodSafetyEmergencyReport.countDocuments({ status: 'pending' }),
            FoodDeliveryEmergencyHelp.countDocuments({ status: 'pending' }),
            FoodSupportTicket.countDocuments({ status: 'open', restaurantId: { $exists: true } }),
            FoodDeliveryPartner.countDocuments({ 'emergencyOfflineRequest.status': 'pending' }),
            FoodOrder.countDocuments({ 'dispatch.handoverRequest.status': 'pending' }),
            FoodRestaurantChangeRequest.countDocuments({ status: 'pending' }),
        ]);

        return {
            restaurants: pendingRestaurants,
            restaurantChangeRequests: pendingRestaurantChangeRequests,
            deliveryPartners: pendingDeliveryPartners,
            emergencyOffline: pendingEmergencyOffline,
            handovers: pendingHandovers,
            foods: pendingFoods + pendingAddons,
            foodApprovals: pendingFoods,
            orders: pendingOrders,
            offlinePayments: pendingOfflinePayments,
            restaurantWithdrawals: pendingRestaurantWithdrawals,
            deliveryWithdrawals: pendingDeliveryWithdrawals,
            userSupportTickets: openUserSupportTickets,
            deliverySupportTickets: openDeliverySupportTickets,
            earningAddons: pendingEarningAddons,
            safetyReports: pendingSafetyReports,
            emergencyHelp: pendingEmergencyHelp,
            restaurantComplaints: pendingRestaurantComplaints
        };
    } catch (error) {
        console.error('Error fetching sidebar badges:', error);
        return {};
    }
}

export async function getDeliveryZoneSurgeConfigs() {
    const [zones, configs] = await Promise.all([
        FoodZone.find({}).select('_id name zoneName isActive').sort({ createdAt: -1 }).lean(),
        FoodDeliverySurgeZone.find({}).lean()
    ]);
    const configMap = new Map(configs.map((c) => [String(c.zoneId), c]));
    const surgeConfigs = zones.map((zone) => {
        const cfg = configMap.get(String(zone._id));
        const surgeAmount = Math.round((Number(cfg?.surgeAmount || 0) * 100)) / 100;
        return {
            zoneId: zone._id,
            zoneName: zone.zoneName || zone.name || '',
            zoneActive: zone.isActive !== false,
            isEnabled: cfg?.isEnabled === true,
            surgeAmount,
            surgeTitle: cfg?.surgeTitle || 'Surge Charge',
            autoSurges: withAutoSurgeDefaults(cfg?.autoSurges),
            weather: cfg?.weather?.checkedAt ? cfg.weather : null,
            // What a customer ordering in this zone right now is charged.
            activeSurge: resolveZoneSurge(cfg)
        };
    });
    return { surgeConfigs, weatherConfigured: isSurgeWeatherConfigured() };
}

export async function upsertDeliveryZoneSurgeConfig(body, adminId = null) {
    const zoneExists = await FoodZone.exists({ _id: body.zoneId });
    if (!zoneExists) throw new ValidationError('Zone not found');
    const payload = {
        surgeAmount: Math.round((Number(body.surgeAmount || 0) * 100)) / 100
    };
    if (body.surgeTitle !== undefined) {
        payload.surgeTitle = String(body.surgeTitle).trim() || 'Surge Charge';
    }
    if (typeof body.isEnabled === 'boolean') payload.isEnabled = body.isEnabled;
    if (body.autoSurges) payload.autoSurges = body.autoSurges;
    if (adminId && mongoose.Types.ObjectId.isValid(adminId)) payload.updatedBy = new mongoose.Types.ObjectId(adminId);
    const updated = await FoodDeliverySurgeZone.findOneAndUpdate(
        { zoneId: body.zoneId },
        { $set: payload, $setOnInsert: { zoneId: body.zoneId } },
        { new: true, upsert: true }
    ).populate('zoneId', 'name zoneName isActive').lean();
    // Check the weather right away so a surge switched on during rain applies now, not at the next 10-minute check.
    if (body.autoSurges && needsWeather(updated)) {
        try {
            await refreshSurgeWeather({ zoneId: body.zoneId });
        } catch (error) {
            logger.warn(`Surge weather refresh failed: ${error.message}`);
        }
    }
    return updated;
}

export async function toggleDeliveryZoneSurgeStatus(zoneId, isEnabled, adminId = null) {
    if (!zoneId || !mongoose.Types.ObjectId.isValid(zoneId)) return null;
    const update = { isEnabled: Boolean(isEnabled) };
    if (adminId && mongoose.Types.ObjectId.isValid(adminId)) update.updatedBy = new mongoose.Types.ObjectId(adminId);
    const updated = await FoodDeliverySurgeZone.findOneAndUpdate(
        { zoneId },
        { $set: update, $setOnInsert: { zoneId, surgeAmount: 0 } },
        { new: true, upsert: true }
    ).populate('zoneId', 'name zoneName isActive').lean();
    return updated;
}
export async function bulkApproveFoodItems(restaurantId) {
    const filter = { approvalStatus: 'pending', isDeleted: { $ne: true } };

    if (restaurantId && mongoose.Types.ObjectId.isValid(restaurantId)) {
        filter.restaurantId = new mongoose.Types.ObjectId(restaurantId);
    }

    const now = new Date();

    // 1. Bulk Approve Food Items
    const foodResult = await FoodItem.updateMany(
        filter,
        {
            $set: {
                approvalStatus: 'approved',
                approvedAt: now,
                rejectionReason: ''
            }
        }
    );

    // 1b. Bulk approve pending prep-time (> 30 min) requests on already approved items
    const prepFilter = { prepTimeApprovalStatus: 'pending', approvalStatus: { $ne: 'pending' } };
    if (filter.restaurantId) prepFilter.restaurantId = filter.restaurantId;
    await FoodItem.updateMany(prepFilter, [
        {
            $set: {
                preparationTime: '$pendingPreparationTime',
                pendingPreparationTime: '',
                prepTimeApprovalStatus: 'none',
                prepTimeRejectionReason: ''
            }
        }
    ]);

    // 2. Bulk Approve Addons
    // For addons, we need to move 'draft' to 'published'
    // UpdateMany with pipeline (if MongoDB 4.2+) or manual loop
    // To be efficient for bulk admin use, we'll use a loop if the count is small, 
    // or a direct update if we just want to set the status (though published should ideally match)
    const addonResult = await FoodAddon.updateMany(
        filter,
        [
            {
                $set: {
                    published: '$draft',
                    approvalStatus: 'approved',
                    approvedAt: now,
                    rejectionReason: ''
                }
            }
        ]
    );

    try {
        const { invalidateCache } = await import('../../../../middleware/cache.js');
        await invalidateCache('restaurant_addons:*');
    } catch (cacheErr) {
        console.error('Failed to invalidate addons cache after bulk approval:', cacheErr);
    }

    // 3. Invalidate Cache if restaurantId is provided
    if (restaurantId && mongoose.Types.ObjectId.isValid(restaurantId)) {
        try {
            const { invalidateCache } = await import('../../../../middleware/cache.js');
            await invalidateCache(`restaurant_menu:${restaurantId}`);
        } catch (cacheErr) {
            console.error('Failed to invalidate cache after bulk approval:', cacheErr);
        }
    }

    return {
        foodItems: foodResult,
        addons: addonResult,
        modifiedCount: (foodResult.modifiedCount || 0) + (addonResult.modifiedCount || 0)
    };
}

