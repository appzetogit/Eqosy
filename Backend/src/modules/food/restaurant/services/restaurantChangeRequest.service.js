import mongoose from 'mongoose';
import { FoodRestaurantChangeRequest } from '../models/restaurantChangeRequest.model.js';
import { FoodRestaurant } from '../models/restaurant.model.js';
import { FoodZone } from '../../admin/models/zone.model.js';
import { getRestaurantCodMaxOrderAmount } from '../../utils/codLimit.js';
import { ValidationError, ForbiddenError, NotFoundError } from '../../../../core/auth/errors.js';
import { isSuperAdminLike, normalizeObjectIdList } from '../../../../core/admin/adminHierarchy.service.js';
import { emitToAdmins } from '../../../taxi/services/dispatchService.js';

const toStr = (v) => (v != null ? String(v).trim() : '');

const toFiniteNumber = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(n) ? n : null;
};

const isPointInZonePolygon = (lat, lng, polygon = []) => {
    if (!Array.isArray(polygon) || polygon.length < 3) return false;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const xi = Number(polygon[i]?.longitude);
        const yi = Number(polygon[i]?.latitude);
        const xj = Number(polygon[j]?.longitude);
        const yj = Number(polygon[j]?.latitude);
        if (![xi, yi, xj, yj].every(Number.isFinite)) continue;
        const intersect =
            yi > lat !== yj > lat &&
            lng < ((xj - xi) * (lat - yi)) / (yj - yi + 0.0) + xi;
        if (intersect) inside = !inside;
    }
    return inside;
};

const extractLatLng = (loc = {}) => {
    const coords = Array.isArray(loc?.coordinates) ? loc.coordinates : [];
    const lat = toFiniteNumber(loc?.latitude ?? coords[1]);
    const lng = toFiniteNumber(loc?.longitude ?? coords[0]);
    return { lat, lng };
};

export const normalizeLocationPayload = (locInput = {}, fallback = {}) => {
    const loc = locInput && typeof locInput === 'object' ? locInput : {};
    const { lat, lng } = extractLatLng(loc);
    const addressLine1 = toStr(loc.addressLine1 ?? fallback.addressLine1);
    const addressLine2 = toStr(loc.addressLine2 ?? fallback.addressLine2);
    const area = toStr(loc.area ?? fallback.area);
    const city = toStr(loc.city ?? fallback.city);
    const state = toStr(loc.state ?? fallback.state);
    const pincode = toStr(loc.pincode ?? loc.zipCode ?? loc.postalCode ?? fallback.pincode);
    const landmark = toStr(loc.landmark ?? fallback.landmark);
    const formattedAddress = toStr(loc.formattedAddress || loc.address || addressLine1);

    return {
        type: 'Point',
        coordinates: lat !== null && lng !== null ? [lng, lat] : undefined,
        latitude: lat ?? undefined,
        longitude: lng ?? undefined,
        formattedAddress,
        address: toStr(loc.address || formattedAddress),
        addressLine1,
        addressLine2,
        area,
        city,
        state,
        pincode,
        landmark
    };
};

export const resolveZoneForLocation = async (lat, lng, explicitZoneId) => {
    if (explicitZoneId !== undefined) {
        const raw = toStr(explicitZoneId);
        if (!raw) return null;
        if (!mongoose.Types.ObjectId.isValid(raw)) {
            throw new ValidationError('Invalid zoneId');
        }
        return new mongoose.Types.ObjectId(raw);
    }
    if (lat === null || lng === null) return undefined;
    const activeZones = await FoodZone.find({ isActive: true }).select('_id coordinates').lean();
    const matched = activeZones.find((zone) => isPointInZonePolygon(lat, lng, zone?.coordinates));
    return matched?._id ? new mongoose.Types.ObjectId(String(matched._id)) : null;
};

const getZoneNameMap = async (zoneIds = []) => {
    const validIds = [...new Set(zoneIds.map((id) => toStr(id)).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
    if (!validIds.length) return new Map();
    const zones = await FoodZone.find({ _id: { $in: validIds } }).select('_id name zoneName').lean();
    return new Map(zones.map((z) => [String(z._id), z.zoneName || z.name || '']));
};

const coordsDiffer = (a, b) => {
    if (a === undefined && b === undefined) return false;
    if (a === null && b === null) return false;
    if (typeof a !== 'number' || typeof b !== 'number') return true;
    return Math.abs(a - b) > 1e-6;
};

export const hasLocationOrZoneChanged = (currentRestaurant, requestedLoc, requestedZoneId) => {
    const curLoc = normalizeLocationPayload(currentRestaurant?.location || {}, currentRestaurant || {});
    if (coordsDiffer(curLoc.latitude, requestedLoc.latitude)) return true;
    if (coordsDiffer(curLoc.longitude, requestedLoc.longitude)) return true;

    const textFields = [
        'formattedAddress',
        'addressLine1',
        'addressLine2',
        'area',
        'city',
        'state',
        'pincode',
        'landmark'
    ];
    for (const field of textFields) {
        if (toStr(curLoc[field]) !== toStr(requestedLoc[field])) return true;
    }

    if (requestedZoneId !== undefined) {
        const curZone = currentRestaurant?.zoneId ? String(currentRestaurant.zoneId) : '';
        const nextZone = requestedZoneId ? String(requestedZoneId) : '';
        if (curZone !== nextZone) return true;
    }
    return false;
};

const notifyAdminsOfChangeRequest = async (restaurant, requestDoc) => {
    const restaurantName = restaurant?.restaurantName || 'Restaurant';
    const isCod = requestDoc.requestType === 'cod';
    const curAmount = requestDoc.currentData?.codMaxOrderAmount;
    const reqAmount = requestDoc.requestedData?.codMaxOrderAmount;
    const title = isCod ? 'COD Limit Change Request 💵' : 'Restaurant Location Change Request 📍';
    const body = isCod
        ? `${restaurantName} requested to change Max COD limit from ₹${curAmount} to ₹${reqAmount}.`
        : `${restaurantName} requested to update its outlet location. Approval required.`;

    try {
        emitToAdmins('restaurant_change_request', {
            id: String(requestDoc._id),
            requestId: String(requestDoc._id),
            restaurantId: String(restaurant._id),
            restaurantName,
            requestType: requestDoc.requestType,
            zoneId: restaurant.zoneId ? String(restaurant.zoneId) : '',
            requestedZoneId: requestDoc.requestedData?.zoneId ? String(requestDoc.requestedData.zoneId) : '',
            currentData: requestDoc.currentData,
            requestedData: requestDoc.requestedData,
            requestedAt: requestDoc.requestedAt
        });
    } catch (e) {
        console.error('Failed to emit restaurant_change_request socket:', e);
    }

    try {
        const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
        void notifyAdminsSafely({
            title,
            body,
            data: {
                type: 'restaurant_change_request',
                requestType: requestDoc.requestType,
                requestId: String(requestDoc._id),
                restaurantId: String(restaurant._id)
            }
        });
    } catch (e) {
        console.error('Failed to notify admins of restaurant change request:', e);
    }
};

const notifyRestaurantOfReview = async (restaurantId, requestDoc, approved) => {
    const isCod = requestDoc.requestType === 'cod';
    const reqAmount = requestDoc.requestedData?.codMaxOrderAmount;
    const title = approved
        ? (isCod ? 'COD Limit Approved ✅' : 'Location Change Approved ✅')
        : (isCod ? 'COD Limit Request Rejected ❌' : 'Location Change Rejected ❌');
    const body = approved
        ? (isCod
            ? `Your Max COD order amount has been updated to ₹${reqAmount}.`
            : 'Your restaurant outlet location update has been approved and is now live.')
        : (isCod
            ? `Your Max COD limit change request to ₹${reqAmount} was rejected. Reason: ${requestDoc.rejectionReason}`
            : `Your outlet location change request was rejected. Reason: ${requestDoc.rejectionReason}`);

    try {
        const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
        await notifyOwnersSafely([{ ownerType: 'RESTAURANT', ownerId: restaurantId }], {
            title,
            body,
            data: {
                type: approved ? 'restaurant_change_approved' : 'restaurant_change_rejected',
                requestType: requestDoc.requestType,
                requestId: String(requestDoc._id),
                restaurantId: String(restaurantId),
                reason: requestDoc.rejectionReason || ''
            }
        });
    } catch (e) {
        console.error('Failed to notify restaurant of change request review:', e);
    }
};

const upsertPendingChangeRequest = async ({ restaurant, requestType, currentData, requestedData }) => {
    const doc = await FoodRestaurantChangeRequest.findOneAndUpdate(
        {
            restaurantId: restaurant._id,
            requestType,
            status: 'pending'
        },
        {
            $set: {
                zoneId: restaurant.zoneId || null,
                currentData,
                requestedData,
                requestedAt: new Date(),
                reviewedAt: null,
                reviewedBy: null,
                rejectionReason: ''
            }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    void notifyAdminsOfChangeRequest(restaurant, doc);
    return doc;
};

export const submitLocationChangeRequest = async (restaurant, body = {}) => {
    const currentLoc = normalizeLocationPayload(restaurant.location || {}, restaurant);
    const hasLocationObject = body.location && typeof body.location === 'object';
    const nextLocInput = hasLocationObject
        ? body.location
        : {
            ...currentLoc,
            ...(body.addressLine1 !== undefined ? { addressLine1: body.addressLine1 } : {}),
            ...(body.addressLine2 !== undefined ? { addressLine2: body.addressLine2 } : {}),
            ...(body.area !== undefined ? { area: body.area } : {}),
            ...(body.city !== undefined ? { city: body.city } : {}),
            ...(body.state !== undefined ? { state: body.state } : {}),
            ...(body.pincode !== undefined ? { pincode: body.pincode } : {}),
            ...(body.landmark !== undefined ? { landmark: body.landmark } : {})
        };

    const requestedLoc = normalizeLocationPayload(nextLocInput, {});
    const { lat, lng } = extractLatLng(requestedLoc);
    const resolvedZoneId = await resolveZoneForLocation(lat, lng, body.zoneId);
    const effectiveRequestedZoneId =
        resolvedZoneId !== undefined ? resolvedZoneId : (restaurant.zoneId || null);

    if (!hasLocationOrZoneChanged(restaurant, requestedLoc, effectiveRequestedZoneId)) {
        return { changed: false, request: null };
    }

    const zoneNames = await getZoneNameMap([restaurant.zoneId, effectiveRequestedZoneId]);
    const currentData = {
        location: currentLoc,
        zoneId: restaurant.zoneId ? String(restaurant.zoneId) : null,
        zoneName: restaurant.zoneId ? (zoneNames.get(String(restaurant.zoneId)) || '') : ''
    };
    const requestedData = {
        location: requestedLoc,
        zoneId: effectiveRequestedZoneId ? String(effectiveRequestedZoneId) : null,
        zoneName: effectiveRequestedZoneId ? (zoneNames.get(String(effectiveRequestedZoneId)) || '') : ''
    };

    const request = await upsertPendingChangeRequest({
        restaurant,
        requestType: 'location',
        currentData,
        requestedData
    });

    return { changed: true, request };
};

export const submitCodChangeRequest = async (restaurant, requestedAmount) => {
    const nextAmount = Math.round(Number(requestedAmount));
    const currentAmount = getRestaurantCodMaxOrderAmount(restaurant);

    if (nextAmount === currentAmount) {
        return { changed: false, request: null };
    }

    const direction = nextAmount > currentAmount ? 'increase' : 'decrease';
    const request = await upsertPendingChangeRequest({
        restaurant,
        requestType: 'cod',
        currentData: { codMaxOrderAmount: currentAmount },
        requestedData: { codMaxOrderAmount: nextAmount, direction }
    });

    return { changed: true, request };
};

/**
 * Returns active pending requests and any unacknowledged latest rejection for a restaurant.
 */
export const getRestaurantChangeSummary = async (restaurantId) => {
    if (!restaurantId || !mongoose.Types.ObjectId.isValid(String(restaurantId))) {
        return {
            pendingLocationChange: null,
            pendingCodChange: null,
            latestRejectedLocationChange: null,
            latestRejectedCodChange: null
        };
    }

    const recent = await FoodRestaurantChangeRequest.find({ restaurantId })
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean();

    const pickForType = (type) => {
        const ofType = recent.filter((r) => r.requestType === type);
        const pending = ofType.find((r) => r.status === 'pending') || null;
        const latest = ofType[0] || null;
        const rejected = !pending && latest && latest.status === 'rejected' ? latest : null;
        return { pending, rejected };
    };

    const loc = pickForType('location');
    const cod = pickForType('cod');

    return {
        pendingLocationChange: loc.pending,
        pendingCodChange: cod.pending,
        latestRejectedLocationChange: loc.rejected,
        latestRejectedCodChange: cod.rejected
    };
};

const applyZoneFilter = (filter, adminContext) => {
    if (!adminContext || isSuperAdminLike(adminContext)) return true;
    const rawZoneIds = adminContext.food_zone_ids || adminContext.zone_ids || [];
    const zoneObjectIds = normalizeObjectIdList(rawZoneIds).map((id) => new mongoose.Types.ObjectId(id));
    if (zoneObjectIds.length === 0) return false;
    filter.$or = [
        { zoneId: { $in: zoneObjectIds } },
        { 'requestedData.zoneId': { $in: zoneObjectIds.map(String) } }
    ];
    return true;
};

export const listRestaurantChangeRequests = async (query = {}, adminContext = null) => {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = {};
    const status = toStr(query.status).toLowerCase();
    if (status && ['pending', 'approved', 'rejected'].includes(status)) {
        filter.status = status;
    }
    const requestType = toStr(query.requestType).toLowerCase();
    if (requestType && ['location', 'cod'].includes(requestType)) {
        filter.requestType = requestType;
    }
    if (query.restaurantId && mongoose.Types.ObjectId.isValid(String(query.restaurantId))) {
        filter.restaurantId = new mongoose.Types.ObjectId(String(query.restaurantId));
    }

    if (!applyZoneFilter(filter, adminContext)) {
        return { requests: [], total: 0, page, limit, pendingCount: 0 };
    }

    const searchTerm = toStr(query.search).slice(0, 80);
    if (searchTerm) {
        const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matchedRestaurants = await FoodRestaurant.find({
            $or: [
                { restaurantName: { $regex: escaped, $options: 'i' } },
                { ownerName: { $regex: escaped, $options: 'i' } },
                { ownerPhone: { $regex: escaped, $options: 'i' } }
            ]
        })
            .select('_id')
            .lean();
        const ids = matchedRestaurants.map((r) => r._id);
        filter.restaurantId = { $in: ids };
    }

    const pendingCountFilter = { status: 'pending' };
    applyZoneFilter(pendingCountFilter, adminContext);

    const [rows, total, pendingCount] = await Promise.all([
        FoodRestaurantChangeRequest.find(filter)
            .sort({ requestedAt: -1, createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('restaurantId', 'restaurantName ownerName ownerPhone ownerEmail profileImage location zoneId codMaxOrderAmount status')
            .populate('zoneId', 'name zoneName')
            .lean(),
        FoodRestaurantChangeRequest.countDocuments(filter),
        FoodRestaurantChangeRequest.countDocuments(pendingCountFilter)
    ]);

    const requests = rows.map((row) => {
        const rest = row.restaurantId && typeof row.restaurantId === 'object' ? row.restaurantId : null;
        return {
            ...row,
            restaurant: rest
                ? {
                    _id: rest._id,
                    restaurantName: rest.restaurantName || 'Unknown Restaurant',
                    ownerName: rest.ownerName || '',
                    ownerPhone: rest.ownerPhone || '',
                    ownerEmail: rest.ownerEmail || '',
                    profileImage: rest.profileImage || '',
                    codMaxOrderAmount: getRestaurantCodMaxOrderAmount(rest),
                    location: rest.location || null
                }
                : null,
            restaurantId: rest ? rest._id : row.restaurantId,
            restaurantName: rest?.restaurantName || 'Unknown Restaurant',
            ownerName: rest?.ownerName || '',
            ownerPhone: rest?.ownerPhone || '',
            zoneName: row.zoneId?.zoneName || row.zoneId?.name || row.currentData?.zoneName || ''
        };
    });

    return { requests, total, page, limit, pendingCount };
};

const assertZoneAccessForChangeRequest = async (requestDoc, adminContext) => {
    if (!adminContext || isSuperAdminLike(adminContext)) return;
    const allowed = normalizeObjectIdList(adminContext.food_zone_ids || adminContext.zone_ids || []).map(String);
    const currentZone = requestDoc.zoneId ? String(requestDoc.zoneId) : '';
    const requestedZone = requestDoc.requestedData?.zoneId ? String(requestDoc.requestedData.zoneId) : '';
    if (!allowed.includes(currentZone) && !allowed.includes(requestedZone)) {
        throw new ForbiddenError('You do not have permission to review requests outside your assigned zones');
    }
};

const invalidateRestaurantCaches = async () => {
    try {
        const { invalidateCache } = await import('../../../../middleware/cache.js');
        await invalidateCache('restaurants:*');
        await invalidateCache('restaurant_detail:*');
    } catch (err) {
        console.error('Failed to invalidate restaurant caches:', err);
    }
};

export const approveRestaurantChangeRequest = async (requestId, adminContext = null, adminUserId = null) => {
    if (!requestId || !mongoose.Types.ObjectId.isValid(String(requestId))) {
        throw new ValidationError('Invalid change request id');
    }

    const requestDoc = await FoodRestaurantChangeRequest.findById(requestId);
    if (!requestDoc) {
        throw new NotFoundError('Change request not found');
    }
    if (requestDoc.status !== 'pending') {
        throw new ValidationError(`This request is already ${requestDoc.status}`);
    }

    await assertZoneAccessForChangeRequest(requestDoc, adminContext);

    const restaurant = await FoodRestaurant.findById(requestDoc.restaurantId);
    if (!restaurant) {
        throw new NotFoundError('Restaurant not found');
    }

    if (requestDoc.requestType === 'cod') {
        const amount = Number(requestDoc.requestedData?.codMaxOrderAmount);
        if (!Number.isFinite(amount) || amount < 0 || amount > 100000) {
            throw new ValidationError('Invalid COD amount in change request');
        }
        restaurant.codMaxOrderAmount = Math.round(amount);
        await restaurant.save();
    } else if (requestDoc.requestType === 'location') {
        const reqLoc = requestDoc.requestedData?.location || {};
        const normalized = normalizeLocationPayload(reqLoc, {});
        restaurant.location = normalized;
        restaurant.addressLine1 = normalized.addressLine1;
        restaurant.addressLine2 = normalized.addressLine2;
        restaurant.area = normalized.area;
        restaurant.city = normalized.city;
        restaurant.state = normalized.state;
        restaurant.pincode = normalized.pincode;
        restaurant.landmark = normalized.landmark;

        const reqZoneId = toStr(requestDoc.requestedData?.zoneId);
        if (reqZoneId && mongoose.Types.ObjectId.isValid(reqZoneId)) {
            restaurant.zoneId = new mongoose.Types.ObjectId(reqZoneId);
        } else if (requestDoc.requestedData?.zoneId === null) {
            restaurant.zoneId = undefined;
        }
        await restaurant.save();
    }

    requestDoc.status = 'approved';
    requestDoc.reviewedAt = new Date();
    requestDoc.reviewedBy = adminUserId && mongoose.Types.ObjectId.isValid(String(adminUserId))
        ? new mongoose.Types.ObjectId(String(adminUserId))
        : null;
    requestDoc.rejectionReason = '';
    await requestDoc.save();

    await invalidateRestaurantCaches();
    void notifyRestaurantOfReview(restaurant._id, requestDoc.toObject(), true);

    return {
        request: requestDoc.toObject(),
        restaurant: restaurant.toObject()
    };
};

export const rejectRestaurantChangeRequest = async (requestId, reason, adminContext = null, adminUserId = null) => {
    if (!requestId || !mongoose.Types.ObjectId.isValid(String(requestId))) {
        throw new ValidationError('Invalid change request id');
    }
    const trimmedReason = toStr(reason);
    if (!trimmedReason) {
        throw new ValidationError('Rejection reason is required');
    }
    if (trimmedReason.length > 500) {
        throw new ValidationError('Rejection reason is too long');
    }

    const requestDoc = await FoodRestaurantChangeRequest.findById(requestId);
    if (!requestDoc) {
        throw new NotFoundError('Change request not found');
    }
    if (requestDoc.status !== 'pending') {
        throw new ValidationError(`This request is already ${requestDoc.status}`);
    }

    await assertZoneAccessForChangeRequest(requestDoc, adminContext);

    requestDoc.status = 'rejected';
    requestDoc.reviewedAt = new Date();
    requestDoc.reviewedBy = adminUserId && mongoose.Types.ObjectId.isValid(String(adminUserId))
        ? new mongoose.Types.ObjectId(String(adminUserId))
        : null;
    requestDoc.rejectionReason = trimmedReason;
    await requestDoc.save();

    void notifyRestaurantOfReview(requestDoc.restaurantId, requestDoc.toObject(), false);

    return { request: requestDoc.toObject() };
};
