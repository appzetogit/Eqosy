import { FoodRestaurant } from '../models/restaurant.model.js';
import { getRestaurantCodMaxOrderAmount } from '../../utils/codLimit.js';
import {
    getRestaurantChangeSummary,
    submitCodChangeRequest,
    submitLocationChangeRequest
} from './restaurantChangeRequest.service.js';
import { haversineKm } from '../../orders/services/order.helpers.js';
import { getGoogleRoadDistance } from '../../orders/utils/googleMaps.js';

// Overwrite the estimated distance on listed restaurants with the actual Google road distance
// (same source billing uses). Falls back silently to the existing estimate.
const applyGoogleRoadDistance = async (docs, lat, lng) => {
    if (lat === null || lng === null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return;
    await Promise.all((docs || []).map(async (r) => {
        const c = r.location?.coordinates;
        const rLng = Array.isArray(c) && c.length >= 2 ? Number(c[0]) : Number(r.location?.longitude ?? r.longitude);
        const rLat = Array.isArray(c) && c.length >= 2 ? Number(c[1]) : Number(r.location?.latitude ?? r.latitude);
        if (!Number.isFinite(rLat) || !Number.isFinite(rLng)) return;
        try {
            const road = await getGoogleRoadDistance({ lat: rLat, lng: rLng }, { lat: Number(lat), lng: Number(lng) });
            if (road?.distanceKm > 0) {
                r.distanceInKm = road.distanceKm;
                r.distance = road.distanceKm >= 1 ? `${road.distanceKm.toFixed(1)} km` : `${Math.round(road.distanceMeters)} m`;
            }
        } catch {
            // keep estimate
        }
    }));
};
import { uploadImageBuffer } from '../../../../services/cloudinary.service.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import mongoose from 'mongoose';
import { FoodZone } from '../../admin/models/zone.model.js';
import { FoodOffer } from '../../admin/models/offer.model.js';
import { FoodOrder } from '../../orders/models/order.model.js';
import { FoodItem } from '../../admin/models/food.model.js';
import { emitToAdmins } from '../../../taxi/services/dispatchService.js';
import { getCurrentCommissionDisplay } from '../../admin/services/commissionLeague.service.js';
import { getDemoBypass } from '../../admin/services/demoMode.service.js';
import { verifyPayoutAccount } from '../../../../core/payments/payoutAccount.service.js';

/**
 * Safety check for restaurant bank/UPI details: the bank-registered account-holder name must match one of the
 * restaurant's identity names (owner / PAN / GST legal / business name). Result is stored on the restaurant.
 */
export const verifyRestaurantPayoutAccount = async (restaurantId) => {
    const r = await FoodRestaurant.findById(restaurantId)
        .select('ownerName nameOnPan gstLegalName restaurantName ownerPhone ownerEmail accountNumber ifscCode upiId')
        .lean();
    if (!r) return null;
    return verifyPayoutAccount({
        Model: FoodRestaurant,
        docId: r._id,
        ownerType: 'restaurant',
        identityNames: [r.ownerName, r.nameOnPan, r.gstLegalName, r.restaurantName],
        phone: r.ownerPhone,
        email: r.ownerEmail,
        input: { accountNumber: r.accountNumber, ifsc: r.ifscCode, upiId: r.upiId },
    });
};

const summarizePayoutVerification = (v) => ({
    status: v?.status || 'unverified',
    registeredName: v?.registeredName || '',
    maskedAccount: v?.maskedAccount || '',
    failureReason: v?.failureReason || '',
    verifiedAt: v?.verifiedAt || null,
});


const normalizeName = (value) =>
    String(value || '')
        .trim()
        .toLowerCase()
        .replace(/-/g, ' ')
        .replace(/\s+/g, ' ');

const normalizePhone = (value) => {
    const digits = String(value || '').replace(/\D/g, '').slice(-15);
    return {
        digits: digits || '',
        last10: digits ? digits.slice(-10) : ''
    };
};

const normalizeRatingValue = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(5, Number(numeric.toFixed(1))));
};

const normalizeTotalRatingsValue = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.floor(numeric));
};

const toUrl = (v) => (v && (typeof v === 'string' ? v : v.url)) ? (typeof v === 'string' ? v : v.url) : '';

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

    // HH:mm / H:mm
    const hhmm = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (hhmm) return toHHMM(hhmm[1], hhmm[2]);

    // hh:mm AM/PM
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

const parseEstimatedDeliveryMinutes = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const matches = raw.match(/\d+/g);
    if (!matches || !matches.length) return null;
    const numbers = matches.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0);
    if (!numbers.length) return null;
    return Math.round(numbers[numbers.length - 1]);
};

const toRestaurantProfile = (doc) => {
    if (!doc) return null;
    const loc = doc.location && typeof doc.location === 'object' ? doc.location : null;
    const location =
        (loc?.formattedAddress ||
            loc?.address ||
            loc?.addressLine1 ||
            loc?.addressLine2 ||
            loc?.area ||
            loc?.city ||
            loc?.state ||
            loc?.pincode ||
            loc?.landmark ||
            doc.addressLine1 ||
            doc.addressLine2 ||
            doc.area ||
            doc.city ||
            doc.state ||
            doc.pincode ||
            doc.landmark)
            ? {
                type: loc?.type || 'Point',
                coordinates: Array.isArray(loc?.coordinates) ? loc.coordinates : undefined,
                latitude: typeof loc?.latitude === 'number' ? loc.latitude : (Array.isArray(loc?.coordinates) ? loc.coordinates[1] : undefined),
                longitude: typeof loc?.longitude === 'number' ? loc.longitude : (Array.isArray(loc?.coordinates) ? loc.coordinates[0] : undefined),
                formattedAddress: loc?.formattedAddress || loc?.address || '',
                address: loc?.address || loc?.formattedAddress || '',
                addressLine1: loc?.addressLine1 || doc.addressLine1 || '',
                addressLine2: loc?.addressLine2 || doc.addressLine2 || '',
                area: loc?.area || doc.area || '',
                city: loc?.city || doc.city || '',
                state: loc?.state || doc.state || '',
                pincode: loc?.pincode || doc.pincode || '',
                landmark: loc?.landmark || doc.landmark || ''
            }
            : null;

    const menuImages = Array.isArray(doc.menuImages)
        ? doc.menuImages.map((m) => toUrl(m)).filter(Boolean).map((url) => ({ url, publicId: null }))
        : [];
    const coverImages = Array.isArray(doc.coverImages)
        ? doc.coverImages.map((m) => toUrl(m)).filter(Boolean).map((url) => ({ url, publicId: null }))
        : [];

    return {
        id: doc._id,
        _id: doc._id,
        restaurantId: doc.restaurantId || undefined,
        name: doc.restaurantName || '',
        restaurantName: doc.restaurantName || '',
        pureVegRestaurant: Boolean(doc.pureVegRestaurant),
        pricingAttributes: Array.isArray(doc.pricingAttributes) ? doc.pricingAttributes : [],
        zoneId: doc.zoneId ? String(doc.zoneId) : '',
        cuisines: Array.isArray(doc.cuisines) ? doc.cuisines : [],
        location,
        ownerName: doc.ownerName || '',
        ownerEmail: doc.ownerEmail || '',
        ownerPhone: doc.ownerPhone || '',
        primaryContactNumber: doc.primaryContactNumber || '',
        panNumber: doc.panNumber || '',
        nameOnPan: doc.nameOnPan || '',
        panImage: doc.panImage ? { url: doc.panImage } : null,
        gstRegistered: Boolean(doc.gstRegistered),
        gstNumber: doc.gstNumber || '',
        gstLegalName: doc.gstLegalName || '',
        gstAddress: doc.gstAddress || '',
        gstImage: doc.gstImage ? { url: doc.gstImage } : null,
        fssaiNumber: doc.fssaiNumber || '',
        fssaiExpiry: doc.fssaiExpiry || null,
        fssaiImage: doc.fssaiImage ? { url: doc.fssaiImage } : null,
        accountNumber: doc.accountNumber || '',
        ifscCode: doc.ifscCode || '',
        accountHolderName: doc.accountHolderName || '',
        accountType: doc.accountType || '',
        upiId: doc.upiId || '',
        upiQrImage: doc.upiQrImage ? { url: doc.upiQrImage } : null,
        payoutVerification: summarizePayoutVerification(doc.payoutVerification),
        profileImage: doc.profileImage ? { url: doc.profileImage } : null,
        menuImages,
        coverImages,
        openingTime: normalizeRestaurantTime(doc.openingTime) || null,
        closingTime: normalizeRestaurantTime(doc.closingTime) || null,
        openDays: Array.isArray(doc.openDays) ? doc.openDays : [],
        estimatedDeliveryTime: doc.estimatedDeliveryTime || '',
        estimatedDeliveryTimeMinutes:
            Number.isFinite(Number(doc.estimatedDeliveryTimeMinutes))
                ? Number(doc.estimatedDeliveryTimeMinutes)
                : null,
        diningSettings: {
            isEnabled: doc.diningSettings?.isEnabled !== false,
            maxGuests: Math.max(1, parseInt(doc.diningSettings?.maxGuests, 10) || 6),
            diningType: String(doc.diningSettings?.diningType || 'family-dining').trim() || 'family-dining'
        },
        isAcceptingOrders: doc.isAcceptingOrders !== false,
        codEnabled: doc.codEnabled === true,
        codMaxOrderAmount: getRestaurantCodMaxOrderAmount(doc),
        status: doc.status || null,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        rating: normalizeRatingValue(doc.rating),
        totalRatings: normalizeTotalRatingsValue(doc.totalRatings)
    };
};

const toFiniteNumber = (value) => {
    const n = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(n) ? n : null;
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeCuisine = (value) => String(value || '').trim().slice(0, 80);

// Home cards rotate through ALL of a restaurant's items; this is only a safety cap on payload size.
const MAX_RECOMMENDED_IMAGES_PER_RESTAURANT = 30;

export const attachRecommendedImagesToRestaurants = async (restaurants = []) => {
    if (!Array.isArray(restaurants) || restaurants.length === 0) return [];

    const restaurantIds = restaurants
        .map((restaurant) => restaurant?._id)
        .filter((id) => mongoose.Types.ObjectId.isValid(String(id)))
        .map((id) => new mongoose.Types.ObjectId(String(id)));

    if (restaurantIds.length === 0) {
        return restaurants.map((restaurant) => ({
            ...restaurant,
            recommendedImages: []
        }));
    }

    // Query all approved active food items with valid images (prioritizing isRecommended: true first)
    const foodItems = await FoodItem.find({
        restaurantId: { $in: restaurantIds },
        approvalStatus: 'approved',
        isActive: { $ne: false },
        isAvailable: { $ne: false },
        image: { $exists: true, $ne: '' }
    })
        .select('restaurantId image name price originalPrice foodType discountAmount discountType isRecommended createdAt')
        .sort({ isRecommended: -1, createdAt: -1 })
        .lean();

    const recommendedByRestaurantId = new Map();

    for (const item of foodItems) {
        const restaurantId = String(item?.restaurantId || '');
        const image = typeof item?.image === 'string' ? item.image.trim() : '';
        if (!restaurantId || !image) continue;

        const current = recommendedByRestaurantId.get(restaurantId) || [];
        if (current.length >= MAX_RECOMMENDED_IMAGES_PER_RESTAURANT) continue;

        current.push({
            id: String(item?._id || `${restaurantId}-${current.length}`),
            image,
            name: item?.name || '',
            price: Number(item?.price || 0),
            originalPrice: item?.originalPrice ? Number(item.originalPrice) : null,
            foodType: item?.foodType || 'Non-Veg',
            discountAmount: Number(item?.discountAmount || 0),
            discountType: item?.discountType || 'Percent'
        });
        recommendedByRestaurantId.set(restaurantId, current);
    }

    return restaurants.map((restaurant) => ({
        ...restaurant,
        recommendedImages: recommendedByRestaurantId.get(String(restaurant?._id || '')) || []
    }));
};

const parseSortBy = (value) => {
    const v = String(value || '').trim();
    const allowed = new Set(['nearest', 'rating', 'newest', 'deliveryTime', 'price-low', 'price-high', 'rating-high', 'rating-low']);
    return allowed.has(v) ? v : null;
};

const zoneToPolygon = (zoneDoc) => {
    const coords = Array.isArray(zoneDoc?.coordinates) ? zoneDoc.coordinates : [];
    if (coords.length < 3) return null;
    const ring = coords
        .map((c) => [Number(c.longitude), Number(c.latitude)])
        .filter((pair) => pair.every((n) => Number.isFinite(n)));
    if (ring.length < 3) return null;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push(first);
    return { type: 'Polygon', coordinates: [ring] };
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

const notifyAdminsAboutRestaurantProfileReview = async (restaurantId, restaurantName) => {
    try {
        const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
        void notifyAdminsSafely({
            title: 'Restaurant Profile Updated',
            body: `Restaurant "${restaurantName || 'Unknown Restaurant'}" updated its profile and is pending approval again.`,
            data: {
                type: 'restaurant_profile_updated',
                subType: 'restaurant',
                id: String(restaurantId)
            }
        });
    } catch (e) {
        console.error('Failed to notify admins of restaurant profile resubmission:', e);
    }
};

export const uploadRestaurantAttachment = async (file, folderType = 'profile') => {
    if (!file || !file.buffer) {
        throw new Error('File is required for upload');
    }

    let folder = 'food/restaurants';
    if (folderType === 'profile') folder += '/profile';
    else if (folderType === 'pan') folder += '/pan';
    else if (folderType === 'gst') folder += '/gst';
    else if (folderType === 'fssai') folder += '/fssai';
    else if (folderType === 'menu') folder += '/menu';
    else folder += '/others';

    const url = await uploadImageBuffer(file.buffer, folder);
    return { url };
};

export const registerRestaurant = async (payload, files) => {
    const {
        restaurantName,
        ownerName,
        ownerEmail,
        ownerPhone,
        primaryContactNumber,
        pureVegRestaurant,
        pricingAttributes,
        addressLine1,
        addressLine2,
        area,
        city,
        state,
        pincode,
        landmark,
        formattedAddress,
        latitude,
        longitude,
        zoneId,
        cuisines,
        openingTime,
        closingTime,
        openDays,
        estimatedDeliveryTime,
        panNumber,
        nameOnPan,
        gstRegistered,
        gstNumber,
        gstLegalName,
        gstAddress,
        fssaiNumber,
        fssaiExpiry,
        accountNumber,
        ifscCode,
        accountHolderName,
        accountType,
        // Pre-uploaded image URLs from background uploads
        profileImage: preUploadedProfileImage,
        panImage: preUploadedPanImage,
        gstImage: preUploadedGstImage,
        fssaiImage: preUploadedFssaiImage,
        menuImages: preUploadedMenuImages
    } = payload;

    if (!ownerPhone) {
        throw new ValidationError('Owner phone is required to register a restaurant');
    }

    const { digits: ownerPhoneDigits, last10: ownerPhoneLast10 } = normalizePhone(ownerPhone);
    if (!ownerPhoneLast10) {
        throw new ValidationError('Owner phone is invalid');
    }

    const restaurantNameNormalized = normalizeName(restaurantName);
    if (!restaurantNameNormalized) {
        throw new ValidationError('Restaurant name is required to register a restaurant');
    }

    const images = {
        profileImage: preUploadedProfileImage || '',
        panImage: preUploadedPanImage || '',
        gstImage: preUploadedGstImage || '',
        fssaiImage: preUploadedFssaiImage || ''
    };

    const uploadTasks = [];
    const imageMap = {};

    if (files?.profileImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.profileImage[0].buffer, 'food/restaurants/profile')
            .then(url => { imageMap.profileImage = url; }));
    }
    if (files?.panImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.panImage[0].buffer, 'food/restaurants/pan')
            .then(url => { imageMap.panImage = url; }));
    }
    if (files?.gstImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.gstImage[0].buffer, 'food/restaurants/gst')
            .then(url => { imageMap.gstImage = url; }));
    }
    if (files?.fssaiImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.fssaiImage[0].buffer, 'food/restaurants/fssai')
            .then(url => { imageMap.fssaiImage = url; }));
    }

    let menuImages = [];
    // If we have pre-uploaded menu images, use them
    if (preUploadedMenuImages) {
        try {
            menuImages = Array.isArray(preUploadedMenuImages)
                ? preUploadedMenuImages
                : (typeof preUploadedMenuImages === 'string' ? JSON.parse(preUploadedMenuImages) : []);
        } catch (e) {
            console.error('Error parsing preUploadedMenuImages:', e);
        }
    }

    if (files?.menuImages?.length) {
        uploadTasks.push(Promise.all(
            files.menuImages.map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/menu'))
        ).then(urls => { menuImages = [...menuImages, ...urls]; }));
    }

    // Wait for all uploads to complete in parallel
    if (uploadTasks.length > 0) {
        console.log(`[ONBOARDING] Starting upload of ${uploadTasks.length} image tasks...`);
        console.time('ImageUploadTotal');
        await Promise.all(uploadTasks);
        console.timeEnd('ImageUploadTotal');
        console.log('[ONBOARDING] All image uploads completed.');
    }

    Object.assign(images, imageMap);

    const normalizedOpeningTime = normalizeRestaurantTime(openingTime);
    const normalizedClosingTime = normalizeRestaurantTime(closingTime);
    const openingMinutes = timeToMinutes(normalizedOpeningTime);
    const closingMinutes = timeToMinutes(normalizedClosingTime);
    if (openingMinutes !== null && closingMinutes !== null) {
        if (openingMinutes === closingMinutes) {
            throw new ValidationError('Opening time and closing time cannot be same');
        }
        if (closingMinutes < openingMinutes) {
            throw new ValidationError('Closing time cannot be less than opening time');
        }
    }
    const estimatedDeliveryTimeText = String(estimatedDeliveryTime || '').trim();
    const estimatedDeliveryTimeMinutes = parseEstimatedDeliveryMinutes(estimatedDeliveryTimeText);

    try {
        const latNum = toFiniteNumber(latitude);
        const lngNum = toFiniteNumber(longitude);

        let resolvedZoneId = zoneId && mongoose.Types.ObjectId.isValid(String(zoneId).trim())
            ? new mongoose.Types.ObjectId(String(zoneId).trim())
            : undefined;

        if (!resolvedZoneId && latNum !== null && lngNum !== null) {
            try {
                const activeZones = await FoodZone.find({ isActive: true })
                    .select('_id coordinates')
                    .lean();
                const matchedZone = activeZones.find((zone) =>
                    isPointInZonePolygon(latNum, lngNum, zone?.coordinates)
                );
                if (matchedZone?._id) {
                    resolvedZoneId = new mongoose.Types.ObjectId(String(matchedZone._id));
                }
            } catch {
                // ignore zone auto-detect error
            }
        }

        const restaurant = await FoodRestaurant.create({
            restaurantName,
            restaurantNameNormalized,
            ownerName,
            ownerEmail,
            // Store phone in a consistent digits-only format to match OTP login flow.
            ownerPhone: ownerPhoneDigits,
            ownerPhoneDigits,
            ownerPhoneLast10,
            primaryContactNumber,
            pureVegRestaurant: pureVegRestaurant === true,
            pricingAttributes: Array.isArray(pricingAttributes) ? pricingAttributes : [],
            zoneId: resolvedZoneId,
            // Store unified location object (geo + address).
            location: {
                type: 'Point',
                coordinates: latNum !== null && lngNum !== null ? [lngNum, latNum] : undefined,
                latitude: latNum ?? undefined,
                longitude: lngNum ?? undefined,
                formattedAddress: typeof formattedAddress === 'string' ? formattedAddress.trim() : '',
                address: typeof formattedAddress === 'string' ? formattedAddress.trim() : '',
                addressLine1: addressLine1 || '',
                addressLine2: addressLine2 || '',
                area: area || '',
                city: city || '',
                state: state || '',
                pincode: pincode || '',
                landmark: landmark || ''
            },
            cuisines: cuisines || [],
            openingTime: normalizedOpeningTime || undefined,
            closingTime: normalizedClosingTime || undefined,
            openDays: openDays || [],
            estimatedDeliveryTime: estimatedDeliveryTimeText || undefined,
            estimatedDeliveryTimeMinutes: estimatedDeliveryTimeMinutes ?? undefined,
            panNumber,
            nameOnPan,
            gstRegistered,
            gstNumber,
            gstLegalName,
            gstAddress,
            fssaiNumber,
            fssaiExpiry,
            accountNumber,
            ifscCode,
            accountHolderName,
            accountType,
            menuImages,
            ...images
        });

        try {
            emitToAdmins('new_registration_alert', {
                id: String(restaurant._id),
                type: 'restaurant',
                role: 'restaurant',
                title: 'New Food Restaurant Registered',
                name: restaurant.restaurantName || restaurant.ownerName || 'Food Restaurant',
                phone: restaurant.ownerPhone || restaurant.primaryContactNumber || '',
                createdAt: new Date().toISOString()
            });

            const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
            void notifyAdminsSafely({
                title: 'New Restaurant Registration 🏪',
                body: `A new restaurant "${restaurant.restaurantName}" has registered and is pending approval.`,
                data: {
                    type: 'new_registration',
                    subType: 'restaurant',
                    id: String(restaurant._id)
                }
            });
        } catch (e) {
            console.error('Failed to notify admins of new restaurant registration:', e);
        }

        // Registration collects bank details too: verify in the background (result is stored on the restaurant).
        if (accountNumber || ifscCode) {
            void verifyRestaurantPayoutAccount(restaurant._id);
        }

        return restaurant.toObject();
    } catch (err) {
        // Handle uniqueness conflicts deterministically (race-safe).
        if (err && (err.code === 11000 || err?.name === 'MongoServerError')) {
            throw new ValidationError('Restaurant with this name and owner phone already exists');
        }
        throw err;
    }
};

export const getCurrentRestaurantProfile = async (restaurantId) => {
    if (!restaurantId) return null;
    const doc = await FoodRestaurant.findById(restaurantId)
        .select(
            [
                'restaurantName',
                'cuisines',
                'location',
                'addressLine1',
                'addressLine2',
                'area',
                'city',
                'state',
                'pincode',
                'landmark',
                'ownerName',
                'ownerEmail',
                'ownerPhone',
                'primaryContactNumber',
                'accountNumber',
                'ifscCode',
                'accountHolderName',
                'accountType',
                'upiId',
                'upiQrImage',
                'payoutVerification',
                'pureVegRestaurant',
                'pricingAttributes',
                'profileImage',
                'coverImages',
                'menuImages',
                'openingTime',
                'closingTime',
                'openDays',
                'estimatedDeliveryTime',
                'estimatedDeliveryTimeMinutes',
                'diningSettings',
                'isAcceptingOrders',
                'codEnabled',
                'codMaxOrderAmount',
                'status',
                'createdAt',
                'updatedAt'
            ].join(' ')
        )
        .lean();
    if (!doc) return null;
    const profile = toRestaurantProfile(doc);

    try {
        const changeSummary = await getRestaurantChangeSummary(doc._id);
        profile.pendingLocationChange = changeSummary.pendingLocationChange;
        profile.pendingCodChange = changeSummary.pendingCodChange;
        profile.latestRejectedLocationChange = changeSummary.latestRejectedLocationChange;
        profile.latestRejectedCodChange = changeSummary.latestRejectedCodChange;
    } catch {
        profile.pendingLocationChange = null;
        profile.pendingCodChange = null;
        profile.latestRejectedLocationChange = null;
        profile.latestRejectedCodChange = null;
    }

    try {
        const { type, value, formattedRate } = await getCurrentCommissionDisplay(doc._id);

        profile.adminCommission = {
            type,
            value,
            formattedRate
        };
        profile.commissionRate = formattedRate;
        profile.commissionValue = value;
        profile.commissionType = type;
    } catch (err) {
        profile.adminCommission = { type: 'percentage', value: 10, formattedRate: '10%' };
        profile.commissionRate = '10%';
        profile.commissionValue = 10;
        profile.commissionType = 'percentage';
    }

    return profile;
};

export const updateRestaurantAcceptingOrders = async (restaurantId, isAcceptingOrders) => {
    if (!restaurantId) {
        throw new ValidationError('Invalid restaurant id');
    }
    const value = Boolean(isAcceptingOrders);
    const doc = await FoodRestaurant.findByIdAndUpdate(
        restaurantId,
        { $set: { isAcceptingOrders: value } },
        {
            new: true,
            runValidators: true,
            projection: [
                'restaurantName',
                'cuisines',
                'location',
                'addressLine1',
                'addressLine2',
                'area',
                'city',
                'state',
                'pincode',
                'landmark',
                'ownerName',
                'ownerEmail',
                'ownerPhone',
                'primaryContactNumber',
                'accountNumber',
                'ifscCode',
                'accountHolderName',
                'accountType',
                'upiId',
                'upiQrImage',
                'pureVegRestaurant',
                'profileImage',
                'coverImages',
                'menuImages',
                'openingTime',
                'closingTime',
                'openDays',
                'diningSettings',
                'isAcceptingOrders',
                'codEnabled',
                'codMaxOrderAmount',
                'status',
                'createdAt',
                'updatedAt'
            ].join(' ')
        }
    ).lean();
    return toRestaurantProfile(doc);
};

export const updateCurrentRestaurantDiningSettings = async (restaurantId, body = {}) => {
    if (!restaurantId) {
        throw new ValidationError('Invalid restaurant id');
    }

    const currentRestaurant = await FoodRestaurant.findById(restaurantId)
        .select('diningSettings status')
        .lean();

    if (!currentRestaurant) {
        throw new ValidationError('Restaurant not found');
    }

    const currentDiningSettings =
        currentRestaurant.diningSettings && typeof currentRestaurant.diningSettings === 'object'
            ? currentRestaurant.diningSettings
            : {};

    const parseBoolean = (value, fallback = false) => {
        if (value === undefined || value === null) return Boolean(fallback);
        if (typeof value === 'boolean') return value;
        const normalized = String(value).trim().toLowerCase();
        if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
        if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
        return Boolean(fallback);
    };

    const maxGuests = Math.max(
        1,
        parseInt(body.maxGuests ?? currentDiningSettings.maxGuests ?? 6, 10) || 6
    );
    const diningType =
        String(body.diningType ?? currentDiningSettings.diningType ?? 'family-dining').trim() ||
        'family-dining';

    const offer = String(body.offer !== undefined ? body.offer : (currentDiningSettings.offer || ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

    const doc = await FoodRestaurant.findByIdAndUpdate(
        restaurantId,
        {
            $set: {
                diningSettings: {
                    isEnabled: parseBoolean(body.isEnabled, currentDiningSettings.isEnabled),
                    maxGuests,
                    diningType,
                    offer
                }
            }
        },
        {
            new: true,
            runValidators: true,
            projection: [
                'restaurantName',
                'cuisines',
                'location',
                'addressLine1',
                'addressLine2',
                'area',
                'city',
                'state',
                'pincode',
                'landmark',
                'ownerName',
                'ownerEmail',
                'ownerPhone',
                'primaryContactNumber',
                'accountNumber',
                'ifscCode',
                'accountHolderName',
                'accountType',
                'upiId',
                'upiQrImage',
                'pureVegRestaurant',
                'profileImage',
                'coverImages',
                'menuImages',
                'openingTime',
                'closingTime',
                'openDays',
                'estimatedDeliveryTime',
                'estimatedDeliveryTimeMinutes',
                'diningSettings',
                'isAcceptingOrders',
                'codEnabled',
                'codMaxOrderAmount',
                'status',
                'createdAt',
                'updatedAt'
            ].join(' ')
        }
    ).lean();

    return toRestaurantProfile(doc);
};

export const updateRestaurantProfile = async (restaurantId, body = {}) => {
    if (!restaurantId) {
        throw new ValidationError('Invalid restaurant id');
    }

    const currentRestaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName restaurantNameNormalized ownerPhone ownerPhoneDigits ownerPhoneLast10 primaryContactNumber status location addressLine1 addressLine2 area city state pincode landmark zoneId codMaxOrderAmount')
        .lean();

    if (!currentRestaurant) {
        throw new ValidationError('Restaurant not found');
    }

    const update = {};
    let locationApprovalPending = false;
    const hasLocationFieldsInBody =
        body.location !== undefined ||
        body.zoneId !== undefined ||
        body.addressLine1 !== undefined ||
        body.addressLine2 !== undefined ||
        body.area !== undefined ||
        body.city !== undefined ||
        body.state !== undefined ||
        body.pincode !== undefined ||
        body.landmark !== undefined;

    // Owner/contact fields (used by restaurant Contact Details screens)
    if (body.ownerName !== undefined) {
        const ownerName = String(body.ownerName || '').trim();
        if (!ownerName) {
            throw new ValidationError('Owner name cannot be empty');
        }
        if (ownerName.length > 120) {
            throw new ValidationError('Owner name is too long');
        }
        update.ownerName = ownerName;
    }

    if (body.ownerEmail !== undefined) {
        const ownerEmail = String(body.ownerEmail || '').trim().toLowerCase();
        if (ownerEmail) {
            const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (!EMAIL_REGEX.test(ownerEmail)) {
                throw new ValidationError('Owner email is invalid');
            }
            if (ownerEmail.length > 254) {
                throw new ValidationError('Owner email is too long');
            }
            update.ownerEmail = ownerEmail;
        } else {
            update.ownerEmail = '';
        }
    }

    // Note: UI keeps phone read-only, but we accept it safely and normalize if sent.
    if (body.ownerPhone !== undefined) {
        const { digits, last10 } = normalizePhone(body.ownerPhone);
        if (!digits || digits.length < 8) {
            throw new ValidationError('Owner phone is invalid');
        }

        const currentOwnerPhoneDigits =
            currentRestaurant.ownerPhoneDigits ||
            normalizePhone(currentRestaurant.ownerPhone).digits ||
            '';

        if (digits !== currentOwnerPhoneDigits) {
            update.ownerPhone = digits;
            update.ownerPhoneDigits = digits;
            update.ownerPhoneLast10 = last10 || undefined;
        }
    }

    if (body.primaryContactNumber !== undefined) {
        const { digits } = normalizePhone(body.primaryContactNumber);
        const normalizedPrimaryContact =
            digits || String(body.primaryContactNumber || '').trim();
        const currentPrimaryContact =
            currentRestaurant.primaryContactNumber != null
                ? String(currentRestaurant.primaryContactNumber).trim()
                : '';

        if (normalizedPrimaryContact !== currentPrimaryContact) {
            update.primaryContactNumber = normalizedPrimaryContact;
        }
    }

    if (body.pureVegRestaurant !== undefined) {
        if (typeof body.pureVegRestaurant === 'boolean') {
            update.pureVegRestaurant = body.pureVegRestaurant;
        } else if (typeof body.pureVegRestaurant === 'string') {
            const normalized = body.pureVegRestaurant.trim().toLowerCase();
            if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
                update.pureVegRestaurant = true;
            } else if (normalized === 'false' || normalized === '0' || normalized === 'no') {
                update.pureVegRestaurant = false;
            } else {
                throw new ValidationError('pureVegRestaurant must be a boolean');
            }
        } else {
            throw new ValidationError('pureVegRestaurant must be a boolean');
        }
    }

    if (body.pricingAttributes !== undefined) {
        if (Array.isArray(body.pricingAttributes)) {
            update.pricingAttributes = body.pricingAttributes.filter(a => ['same_price', 'no_packaging'].includes(a));
        } else if (typeof body.pricingAttributes === 'string') {
            update.pricingAttributes = body.pricingAttributes
                .split(',')
                .map(s => s.trim())
                .filter(a => ['same_price', 'no_packaging'].includes(a));
        } else {
            throw new ValidationError('pricingAttributes must be an array or comma-separated string');
        }
    }

    if (body.zoneId !== undefined && currentRestaurant.status !== 'approved') {
        const zoneId = String(body.zoneId || '').trim();
        update.zoneId = zoneId && mongoose.Types.ObjectId.isValid(zoneId)
            ? new mongoose.Types.ObjectId(zoneId)
            : undefined;
    }

    // Bank + UPI fields (Explore -> Update Bank Details page)
    if (body.accountHolderName !== undefined) {
        update.accountHolderName = String(body.accountHolderName || '').trim();
    }
    if (body.accountNumber !== undefined) {
        update.accountNumber = String(body.accountNumber || '').replace(/\s|-/g, '').trim();
    }
    if (body.ifscCode !== undefined) {
        update.ifscCode = String(body.ifscCode || '').trim().toUpperCase();
    }
    if (body.accountType !== undefined) {
        update.accountType = String(body.accountType || '').trim();
    }
    if (body.upiId !== undefined) {
        update.upiId = String(body.upiId || '').trim();
    }
    if (body.upiQrImage !== undefined || body.upiQrCode !== undefined) {
        const qrImage = body.upiQrImage !== undefined ? body.upiQrImage : body.upiQrCode;
        update.upiQrImage = String(qrImage || '').trim();
    }

    if (body.name !== undefined || body.restaurantName !== undefined) {
        const raw = body.name !== undefined ? body.name : body.restaurantName;
        const name = String(raw || '').trim();
        if (!name) {
            throw new ValidationError('Restaurant name cannot be empty');
        }
        const normalizedName = normalizeName(name) || undefined;
        const currentName = String(currentRestaurant.restaurantName || '').trim();
        const currentNormalizedName =
            currentRestaurant.restaurantNameNormalized || normalizeName(currentName) || undefined;

        if (name !== currentName || normalizedName !== currentNormalizedName) {
            update.restaurantName = name;
            update.restaurantNameNormalized = normalizedName;
        }
    }

    if (body.cuisines !== undefined) {
        if (!Array.isArray(body.cuisines)) {
            throw new ValidationError('Cuisines must be an array of strings');
        }
        const cuisines = body.cuisines
            .map((c) => String(c || '').trim())
            .filter(Boolean)
            .slice(0, 50);
        update.cuisines = cuisines;
    }

    if (body.location !== undefined) {
        const loc = body.location && typeof body.location === 'object' ? body.location : null;
        if (!loc) {
            throw new ValidationError('Location must be an object');
        }
    }

    if (hasLocationFieldsInBody && currentRestaurant.status === 'approved') {
        const locationRequestResult = await submitLocationChangeRequest(currentRestaurant, body);
        if (locationRequestResult.changed) {
            locationApprovalPending = true;
        }
    } else if (body.location !== undefined) {
        const loc = body.location;
        const toStr = (v) => (v != null ? String(v).trim() : '');
        const formattedAddress = toStr(loc.formattedAddress || loc.address);
        update.addressLine1 = toStr(loc.addressLine1);
        update.addressLine2 = toStr(loc.addressLine2);
        update.area = toStr(loc.area);
        update.city = toStr(loc.city);
        update.state = toStr(loc.state);
        update.pincode = toStr(loc.pincode);
        update.landmark = toStr(loc.landmark);

        // Optional geo coords for server-side distance filtering.
        const lat = toFiniteNumber(loc.latitude);
        const lng = toFiniteNumber(loc.longitude);
        update.location = {
            type: 'Point',
            coordinates: lat !== null && lng !== null ? [lng, lat] : undefined,
            latitude: lat ?? undefined,
            longitude: lng ?? undefined,
            formattedAddress,
            address: formattedAddress,
            addressLine1: toStr(loc.addressLine1),
            addressLine2: toStr(loc.addressLine2),
            area: toStr(loc.area),
            city: toStr(loc.city),
            state: toStr(loc.state),
            pincode: toStr(loc.pincode),
            landmark: toStr(loc.landmark)
        };

        // Auto-detect and sync zone from coordinates when caller doesn't pass zoneId explicitly.
        // This keeps restaurant.zoneId aligned with Zone Setup pin location.
        if (body.zoneId === undefined && lat !== null && lng !== null) {
            const activeZones = await FoodZone.find({ isActive: true })
                .select('_id coordinates')
                .lean();
            const matchedZone = activeZones.find((zone) =>
                isPointInZonePolygon(lat, lng, zone?.coordinates)
            );
            update.zoneId = matchedZone?._id
                ? new mongoose.Types.ObjectId(String(matchedZone._id))
                : null;
        }
    }

    if (body.openingTime !== undefined) {
        update.openingTime = normalizeRestaurantTime(body.openingTime) || '';
    }
    if (body.closingTime !== undefined) {
        update.closingTime = normalizeRestaurantTime(body.closingTime) || '';
    }
    if (body.openDays !== undefined) {
        if (!Array.isArray(body.openDays)) {
            throw new ValidationError('openDays must be an array');
        }
        update.openDays = body.openDays
            .map((day) => String(day || '').trim())
            .filter(Boolean)
            .slice(0, 7);
    }
    if (body.estimatedDeliveryTime !== undefined) {
        const estimatedDeliveryTimeText = String(body.estimatedDeliveryTime || '').trim();
        update.estimatedDeliveryTime = estimatedDeliveryTimeText;
        update.estimatedDeliveryTimeMinutes = parseEstimatedDeliveryMinutes(estimatedDeliveryTimeText) ?? undefined;
    }

    const openingMinutes = body.openingTime !== undefined ? timeToMinutes(update.openingTime) : null;
    const closingMinutes = body.closingTime !== undefined ? timeToMinutes(update.closingTime) : null;
    if (openingMinutes !== null && closingMinutes !== null) {
        if (openingMinutes === closingMinutes) {
            throw new ValidationError('Opening time and closing time cannot be same');
        }
        if (closingMinutes < openingMinutes) {
            throw new ValidationError('Closing time cannot be less than opening time');
        }
    }

    if (body.menuImages !== undefined) {
        if (!Array.isArray(body.menuImages)) {
            throw new ValidationError('menuImages must be an array');
        }
        const urls = body.menuImages
            .map((m) => toUrl(m))
            .filter(Boolean)
            .slice(0, 20);
        update.menuImages = urls;
    }

    if (body.coverImages !== undefined) {
        if (!Array.isArray(body.coverImages)) {
            throw new ValidationError('coverImages must be an array');
        }
        const urls = body.coverImages
            .map((m) => toUrl(m))
            .filter(Boolean)
            .slice(0, 20);
        update.coverImages = urls;
    }

    if (body.profileImage !== undefined) {
        update.profileImage = toUrl(body.profileImage) || '';
    }

    if (body.panNumber !== undefined) {
        update.panNumber = String(body.panNumber || '').trim().toUpperCase();
    }
    if (body.nameOnPan !== undefined) {
        update.nameOnPan = String(body.nameOnPan || '').trim();
    }
    if (body.panImage !== undefined) {
        update.panImage = toUrl(body.panImage) || '';
    }
    if (body.gstRegistered !== undefined) {
        if (typeof body.gstRegistered === 'boolean') {
            update.gstRegistered = body.gstRegistered;
        } else if (typeof body.gstRegistered === 'string') {
            const normalized = body.gstRegistered.trim().toLowerCase();
            if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
                update.gstRegistered = true;
            } else if (normalized === 'false' || normalized === '0' || normalized === 'no') {
                update.gstRegistered = false;
            } else {
                throw new ValidationError('gstRegistered must be a boolean');
            }
        } else {
            throw new ValidationError('gstRegistered must be a boolean');
        }
    }
    if (body.gstNumber !== undefined) {
        update.gstNumber = String(body.gstNumber || '').trim().toUpperCase();
    }
    if (body.gstLegalName !== undefined) {
        update.gstLegalName = String(body.gstLegalName || '').trim();
    }
    if (body.gstAddress !== undefined) {
        update.gstAddress = String(body.gstAddress || '').trim();
    }
    if (body.gstImage !== undefined) {
        update.gstImage = toUrl(body.gstImage) || '';
    }
    if (body.fssaiNumber !== undefined) {
        update.fssaiNumber = String(body.fssaiNumber || '').trim();
    }
    if (body.fssaiExpiry !== undefined) {
        const rawExpiry = String(body.fssaiExpiry || '').trim();
        if (!rawExpiry) {
            update.fssaiExpiry = null;
        } else {
            const parsedExpiry = new Date(rawExpiry);
            if (Number.isNaN(parsedExpiry.getTime())) {
                throw new ValidationError('FSSAI expiry date is invalid');
            }
            update.fssaiExpiry = parsedExpiry;
        }
    }
    if (body.fssaiImage !== undefined) {
        update.fssaiImage = toUrl(body.fssaiImage) || '';
    }

    if (!Object.keys(update).length) {
        const profile = await getCurrentRestaurantProfile(restaurantId);
        if (profile && locationApprovalPending) {
            profile.pendingApproval = true;
        }
        return profile;
    }

    // Only move profile to pending review when sensitive business/KYC fields are changed.
    // Operational updates like location/zone/timings should stay visible to users immediately.
    const reviewRequiredFields = new Set([
        'restaurantName',
        'restaurantNameNormalized',
        'ownerName',
        'ownerEmail',
        'ownerPhone',
        'ownerPhoneDigits',
        'ownerPhoneLast10',
        'primaryContactNumber',
        'panNumber',
        'nameOnPan',
        'panImage',
        'gstRegistered',
        'gstNumber',
        'gstLegalName',
        'gstAddress',
        'gstImage',
        'fssaiNumber',
        'fssaiExpiry',
        'fssaiImage',
        'accountHolderName',
        'accountNumber',
        'ifscCode',
        'accountType',
        'upiId',
        'upiQrImage',
        'profileImage',
        'coverImages',
        'menuImages',
        'pricingAttributes'
    ]);

    const requiresReview = Object.keys(update).some((field) => reviewRequiredFields.has(field));
    if (requiresReview) {
        update.status = 'pending';
    } else {
        // Backfill for restaurants that were incorrectly moved to pending by earlier
        // location/zone/timing edits. Restore approved when only operational fields change.
        const approvalRestoreSafeFields = new Set([
            'location',
            'zoneId',
            'addressLine1',
            'addressLine2',
            'area',
            'city',
            'state',
            'pincode',
            'landmark',
            'openingTime',
            'closingTime',
            'openDays',
            'estimatedDeliveryTime',
            'estimatedDeliveryTimeMinutes',
            'isAcceptingOrders',
            'diningSettings',
            'pureVegRestaurant',
            'cuisines'
        ]);

        const onlyOperationalUpdate = Object.keys(update).every((field) =>
            approvalRestoreSafeFields.has(field)
        );

        if (currentRestaurant.status === 'pending' && onlyOperationalUpdate) {
            update.status = 'approved';
        }
    }

    const updateOps = requiresReview
        ? {
            $set: update,
            $unset: {
                approvedAt: 1,
                rejectedAt: 1,
                rejectionReason: 1
            }
        }
        : {
            $set: update
        };

    try {
        const doc = await FoodRestaurant.findByIdAndUpdate(
            restaurantId,
            updateOps,
            {
                new: true,
                runValidators: true,
                projection: [
                    'restaurantName',
                    'cuisines',
                    'location',
                    'addressLine1',
                    'addressLine2',
                    'area',
                    'city',
                    'state',
                    'pincode',
                    'landmark',
                    'ownerName',
                    'ownerEmail',
                    'ownerPhone',
                    'primaryContactNumber',
                    'pureVegRestaurant',
                    'profileImage',
                    'coverImages',
                    'menuImages',
                    'openingTime',
                    'closingTime',
                    'openDays',
                    'status',
                    'createdAt',
                    'updatedAt',
                    'panNumber',
                    'nameOnPan',
                    'panImage',
                    'gstRegistered',
                    'gstNumber',
                    'gstLegalName',
                    'gstAddress',
                    'gstImage',
                    'fssaiNumber',
                    'fssaiExpiry',
                    'fssaiImage',
                    'accountNumber',
                    'ifscCode',
                    'accountHolderName',
                    'accountType',
                    'upiId',
                    'upiQrImage',
                    'payoutVerification',
                    'estimatedDeliveryTime',
                    'estimatedDeliveryTimeMinutes',
                    'zoneId'
                ].join(' ')
            }
        ).lean();

        if (requiresReview && currentRestaurant.status !== 'pending') {
            const restaurantNameForNotification =
                update.restaurantName || currentRestaurant.restaurantName || doc?.restaurantName;
            void notifyAdminsAboutRestaurantProfileReview(restaurantId, restaurantNameForNotification);
        }

        // New/changed bank or UPI details -> prove the account belongs to this restaurant before it can be paid.
        if (['accountNumber', 'ifscCode', 'upiId'].some((k) => update[k] !== undefined)) {
            await verifyRestaurantPayoutAccount(restaurantId);
            const fresh = await FoodRestaurant.findById(restaurantId).select('payoutVerification').lean();
            doc.payoutVerification = fresh?.payoutVerification;
        }

        const profile = await getCurrentRestaurantProfile(restaurantId);
        if (profile && locationApprovalPending) {
            profile.pendingApproval = true;
        }
        return profile;
    } catch (err) {
        if (err && err.code === 11000) {
            throw new ValidationError('A restaurant with this name and phone already exists');
        }
        throw err;
    }
};

export const uploadRestaurantProfileImage = async (restaurantId, file) => {
    if (!restaurantId) throw new ValidationError('Invalid restaurant id');
    if (!file?.buffer) throw new ValidationError('Image file is required');

    const currentRestaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName status')
        .lean();
    if (!currentRestaurant) throw new ValidationError('Restaurant not found');

    const url = await uploadImageBuffer(file.buffer, 'food/restaurants/profile');
    const doc = await FoodRestaurant.findByIdAndUpdate(
        restaurantId,
        {
            $set: {
                profileImage: url,
                status: 'pending'
            },
            $unset: {
                approvedAt: 1,
                rejectedAt: 1,
                rejectionReason: 1
            }
        },
        { new: true, projection: 'profileImage coverImages restaurantName cuisines location menuImages addressLine1 addressLine2 area city state pincode landmark ownerName ownerEmail ownerPhone primaryContactNumber pureVegRestaurant openingTime closingTime openDays status createdAt updatedAt' }
    ).lean();

    if (!doc) throw new ValidationError('Restaurant not found');

    if (currentRestaurant.status !== 'pending') {
        void notifyAdminsAboutRestaurantProfileReview(restaurantId, currentRestaurant.restaurantName || doc.restaurantName);
    }

    return { profileImage: { url } };
};

export const uploadRestaurantMenuImage = async (file) => {
    if (!file?.buffer) throw new ValidationError('Image file is required');
    const url = await uploadImageBuffer(file.buffer, 'food/restaurants/menu');
    return { menuImage: { url, publicId: null } };
};

export const uploadRestaurantCoverImages = async (restaurantId, files = []) => {
    if (!restaurantId) throw new ValidationError('Invalid restaurant id');
    if (!Array.isArray(files) || files.length === 0) {
        throw new ValidationError('At least one image file is required');
    }

    const validFiles = files.filter((file) => file?.buffer);
    if (validFiles.length === 0) {
        throw new ValidationError('At least one valid image file is required');
    }

    const currentRestaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName status profileImage coverImages')
        .lean();
    if (!currentRestaurant) throw new ValidationError('Restaurant not found');

    const uploadedUrls = await Promise.all(
        validFiles.slice(0, 20).map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/cover'))
    );
    const existingCoverImages = Array.isArray(currentRestaurant.coverImages)
        ? currentRestaurant.coverImages.map((image) => toUrl(image)).filter(Boolean)
        : [];
    const nextCoverImages = [...existingCoverImages];

    uploadedUrls.forEach((url) => {
        if (!nextCoverImages.includes(url)) nextCoverImages.push(url);
    });

    const update = {
        coverImages: nextCoverImages.slice(0, 20),
        status: 'pending'
    };

    if (!toUrl(currentRestaurant.profileImage) && uploadedUrls[0]) {
        update.profileImage = uploadedUrls[0];
    }

    await FoodRestaurant.findByIdAndUpdate(
        restaurantId,
        {
            $set: update,
            $unset: {
                approvedAt: 1,
                rejectedAt: 1,
                rejectionReason: 1
            }
        },
        { new: true }
    ).lean();

    if (currentRestaurant.status !== 'pending') {
        void notifyAdminsAboutRestaurantProfileReview(restaurantId, currentRestaurant.restaurantName || '');
    }

    return {
        coverImages: uploadedUrls.map((url) => ({ url, publicId: null })),
        profileImage: update.profileImage ? { url: update.profileImage } : undefined
    };
};

export const uploadRestaurantMenuImages = async (restaurantId, files = []) => {
    if (!restaurantId) throw new ValidationError('Invalid restaurant id');
    if (!Array.isArray(files) || files.length === 0) {
        throw new ValidationError('At least one image file is required');
    }

    const validFiles = files.filter((file) => file?.buffer);
    if (validFiles.length === 0) {
        throw new ValidationError('At least one valid image file is required');
    }

    const currentRestaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName status menuImages')
        .lean();
    if (!currentRestaurant) throw new ValidationError('Restaurant not found');

    const uploadedUrls = await Promise.all(
        validFiles.slice(0, 20).map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/menu'))
    );
    const existingMenuImages = Array.isArray(currentRestaurant.menuImages)
        ? currentRestaurant.menuImages.map((image) => toUrl(image)).filter(Boolean)
        : [];
    const nextMenuImages = [...existingMenuImages];

    uploadedUrls.forEach((url) => {
        if (!nextMenuImages.includes(url)) nextMenuImages.push(url);
    });

    await FoodRestaurant.findByIdAndUpdate(
        restaurantId,
        {
            $set: {
                menuImages: nextMenuImages.slice(0, 20),
                status: 'pending'
            },
            $unset: {
                approvedAt: 1,
                rejectedAt: 1,
                rejectionReason: 1
            }
        },
        { new: true }
    ).lean();

    if (currentRestaurant.status !== 'pending') {
        void notifyAdminsAboutRestaurantProfileReview(restaurantId, currentRestaurant.restaurantName || '');
    }

    return {
        menuImages: uploadedUrls.map((url) => ({ url, publicId: null }))
    };
};

export async function attachActiveOffersToRestaurants(restaurants = []) {
    if (!Array.isArray(restaurants) || restaurants.length === 0) return restaurants;

    try {
        const now = new Date();
        const activeOffers = await FoodOffer.find({
            status: 'active',
            $and: [
                { $or: [{ startDate: { $exists: false } }, { startDate: null }, { startDate: { $lte: now } }] },
                { $or: [{ endDate: { $exists: false } }, { endDate: null }, { endDate: { $gt: now } }] }
            ]
        }).lean();

        if (!activeOffers || activeOffers.length === 0) return restaurants;

        const offerByRestaurantId = new Map();
        const adminOfferByRestaurantId = new Map();
        let globalOfferText = '';
        let globalRestaurantOfferText = '';

        activeOffers.forEach((offer) => {
            const discountText =
                offer.discountType === 'percentage'
                    ? `${offer.discountValue}% OFF${offer.maxDiscount ? ` UPTO ₹${offer.maxDiscount}` : ''}`
                    : `FLAT ₹${offer.discountValue} OFF`;
            const formattedOffer = `${discountText} | USE ${offer.couponCode}`;
            const isAdminOffer = String(offer.createdByRole || 'ADMIN').toUpperCase() !== 'RESTAURANT';

            if (offer.restaurantScope === 'selected' && offer.restaurantId) {
                const rid = String(offer.restaurantId);
                if (isAdminOffer) {
                    if (!adminOfferByRestaurantId.has(rid)) adminOfferByRestaurantId.set(rid, formattedOffer);
                } else if (!offerByRestaurantId.has(rid)) {
                    offerByRestaurantId.set(rid, formattedOffer);
                }
            } else if (offer.restaurantScope === 'all') {
                if (!isAdminOffer && !globalRestaurantOfferText) {
                    globalRestaurantOfferText = formattedOffer;
                } else if (!globalOfferText) {
                    globalOfferText = formattedOffer;
                }
            }
        });

        return restaurants.map((r) => {
            const rid = String(r._id || r.id || r.restaurantId || '');
            const isGroceryStore = r?.isRestaurant === false;
            const activeOffer = isGroceryStore
                ? (offerByRestaurantId.get(rid) || globalRestaurantOfferText || r.offer || '')
                : (offerByRestaurantId.get(rid) || adminOfferByRestaurantId.get(rid) || globalOfferText || r.offer || '');
            return {
                ...r,
                offer: activeOffer || r.offer || ''
            };
        });
    } catch (err) {
        console.error('Error attaching active offers to restaurants:', err?.message || err);
        return restaurants;
    }
}

export const listApprovedRestaurants = async (query = {}) => {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const filter = { status: 'approved' };

    // Grocery stores (isRestaurant: false) must never leak into restaurant lists:
    // restaurants are the default; grocery pages pass isRestaurant=false, "all" returns both.
    if (query.isRestaurant === 'false') {
        filter.isRestaurant = false;
    } else if (query.isRestaurant !== 'all') {
        filter.isRestaurant = { $ne: false };
    }

    if (query.pricingAttributes) {
        let attrs = [];
        if (Array.isArray(query.pricingAttributes)) {
            attrs = query.pricingAttributes;
        } else if (typeof query.pricingAttributes === 'string') {
            attrs = query.pricingAttributes.split(',').map(s => s.trim()).filter(Boolean);
        }
        if (attrs.length > 0) {
            filter.pricingAttributes = { $all: attrs };
        }
    }

    if (query.city && String(query.city).trim()) {
        const city = String(query.city).trim().slice(0, 80);
        const rx = { $regex: escapeRegex(city), $options: 'i' };
        filter.$and = [...(filter.$and || []), { $or: [{ 'location.city': rx }, { city: rx }] }];
    }
    if (query.area && String(query.area).trim()) {
        const area = String(query.area).trim().slice(0, 80);
        const rx = { $regex: escapeRegex(area), $options: 'i' };
        filter.$and = [...(filter.$and || []), { $or: [{ 'location.area': rx }, { area: rx }] }];
    }
    if (query.cuisine && String(query.cuisine).trim()) {
        const cuisine = normalizeCuisine(query.cuisine);
        // cuisines is an array of strings.
        filter.cuisines = { $in: [new RegExp(escapeRegex(cuisine), 'i')] };
    }
    if (query.hasOffers === 'true') {
        filter.offer = { $exists: true, $nin: [null, ''] };
    }
    const minRating = toFiniteNumber(query.minRating);
    if (minRating !== null) {
        filter.rating = { $gte: Math.max(0, Math.min(5, minRating)) };
    }
    const maxDeliveryTime = toFiniteNumber(query.maxDeliveryTime);
    if (maxDeliveryTime !== null) {
        filter.estimatedDeliveryTimeMinutes = { $lte: Math.max(0, Math.round(maxDeliveryTime)) };
    }
    const maxPrice = toFiniteNumber(query.maxPrice);
    if (maxPrice !== null) {
        filter.featuredPrice = { $lte: Math.max(0, maxPrice) };
    }
    if (query.topRated === 'true') {
        filter.rating = { ...(filter.rating || {}), $gte: 4.5 };
    }
    if (query.trusted === 'true') {
        filter.totalRatings = { ...(filter.totalRatings || {}), $gte: 100 };
    }
    if (query.search && String(query.search).trim()) {
        const raw = String(query.search).trim().slice(0, 80);
        const term = escapeRegex(raw);
        if (term.length >= 2) {
            filter.$or = [
                { restaurantName: { $regex: term, $options: 'i' } },
                { area: { $regex: term, $options: 'i' } },
                { city: { $regex: term, $options: 'i' } },
                { 'location.area': { $regex: term, $options: 'i' } },
                { 'location.city': { $regex: term, $options: 'i' } },
                { cuisines: { $in: [new RegExp(term, 'i')] } }
            ];
        }
    }

    // Zone filter for user listing:
    // When zoneId is provided, match restaurants assigned to that target zone or matching the zone's service location city.
    // Prevents restaurants assigned to Indore from bleeding into Dewas or other zones.
    const zoneIdRaw = String(query.zoneId || '').trim();
    if (zoneIdRaw && mongoose.Types.ObjectId.isValid(zoneIdRaw)) {
        const targetZoneId = new mongoose.Types.ObjectId(zoneIdRaw);
        const zoneMatchConditions = [
            { zoneId: targetZoneId }
        ];

        try {
            const targetZone = await FoodZone.findById(targetZoneId).select('name zoneName serviceLocation').lean();
            const locationName = targetZone?.serviceLocation || targetZone?.name || targetZone?.zoneName;
            if (locationName && typeof locationName === 'string' && locationName.trim()) {
                const locClean = locationName.trim();
                const locRx = { $regex: escapeRegex(locClean), $options: 'i' };
                zoneMatchConditions.push(
                    { city: locRx },
                    { 'location.city': locRx },
                    { area: locRx },
                    { 'location.area': locRx },
                    {
                        $and: [
                            { $or: [{ zoneId: { $exists: false } }, { zoneId: null }] },
                            { $or: [{ city: locRx }, { 'location.city': locRx }] }
                        ]
                    }
                );
            } else {
                zoneMatchConditions.push(
                    { zoneId: { $exists: false } },
                    { zoneId: null }
                );
            }
        } catch {
            zoneMatchConditions.push(
                { zoneId: { $exists: false } },
                { zoneId: null }
            );
        }

        if (filter.$or) {
            filter.$and = [...(filter.$and || []), { $or: filter.$or }, { $or: zoneMatchConditions }];
            delete filter.$or;
        } else {
            filter.$or = zoneMatchConditions;
        }
    }

    let lat = toFiniteNumber(query.lat);
    let lng = toFiniteNumber(query.lng);
    // Dev Mode location bypass: measure distances from the demo zone, not the reviewer's real location.
    const demoBypass = await getDemoBypass();
    if (demoBypass.enabled) {
        lat = demoBypass.center.lat;
        lng = demoBypass.center.lng;
    }
    // Accept both radiusKm (preferred) and maxDistance (legacy frontend param).
    const radiusKm = toFiniteNumber(query.radiusKm) ?? toFiniteNumber(query.maxDistance);
    const sortBy = parseSortBy(query.sortBy);

    const projection = {
        restaurantName: 1,
        area: 1,
        city: 1,
        cuisines: 1,
        profileImage: 1,
        coverImages: 1,
        menuImages: 1,
        estimatedDeliveryTime: 1,
        estimatedDeliveryTimeMinutes: 1,
        offer: 1,
        featuredDish: 1,
        featuredPrice: 1,
        rating: 1,
        totalRatings: 1,
        isAcceptingOrders: 1,
        status: 1,
        pureVegRestaurant: 1,
        isRestaurant: 1,
        pricingAttributes: 1,
        createdAt: 1,
        location: 1,
        openingTime: 1,
        closingTime: 1,
        openDays: 1,
        zoneFeaturedRank: 1,
        isSponsored: 1
    };

    // Use $geoNear only when geo is explicitly needed (radius filter or nearest sorting).
    // This avoids accidentally hiding restaurants that do not have coordinates yet.
    const wantsGeo = (radiusKm !== null) || sortBy === 'nearest';
    if (lat !== null && lng !== null && wantsGeo) {
        const geoNear = {
            $geoNear: {
                near: { type: 'Point', coordinates: [lng, lat] },
                distanceField: 'distanceMeters',
                spherical: true,
                query: filter
            }
        };
        if (radiusKm !== null) {
            geoNear.$geoNear.maxDistance = Math.max(0.1, radiusKm) * 1000;
        }

        const sortStage = (() => {
            if (sortBy === 'rating' || sortBy === 'rating-high') return { $sort: { isSponsored: -1, rating: -1, totalRatings: -1, distanceMeters: 1 } };
            if (sortBy === 'rating-low') return { $sort: { isSponsored: -1, rating: 1, totalRatings: 1, distanceMeters: 1 } };
            if (sortBy === 'price-low') return { $sort: { isSponsored: -1, featuredPrice: 1, distanceMeters: 1 } };
            if (sortBy === 'price-high') return { $sort: { isSponsored: -1, featuredPrice: -1, distanceMeters: 1 } };
            if (sortBy === 'newest') return { $sort: { isSponsored: -1, createdAt: -1 } };
            if (sortBy === 'deliveryTime') return { $sort: { isSponsored: -1, estimatedDeliveryTimeMinutes: 1, distanceMeters: 1 } };
            // Default: Sponsored first, then ranked strictly on the basis of review/rating in the zone
            return { $sort: { isSponsored: -1, rating: -1, totalRatings: -1, distanceMeters: 1 } };
        })();

        const basePipeline = [
            geoNear,
            {
                $addFields: {
                    distanceInKm: { $round: [{ $divide: ['$distanceMeters', 1000] }, 2] }
                }
            },
            sortStage
        ];

        const [pageDocs, totalDocs] = await Promise.all([
            FoodRestaurant.aggregate([
                ...basePipeline,
                { $project: projection },
                { $skip: skip },
                { $limit: limit }
            ]),
            FoodRestaurant.aggregate([...basePipeline, { $count: 'count' }])
        ]);

        const total = totalDocs?.[0]?.count || 0;
        const restaurantsWithRecommendedImages = await attachRecommendedImagesToRestaurants(pageDocs);
        const mappedPageDocs = (restaurantsWithRecommendedImages || []).map((r) => {
            const rawKm = r.distanceInKm != null ? Number(r.distanceInKm) : null;
            const distKm = rawKm != null ? Math.round(rawKm * 1.08 * 10) / 10 : null;
            const distStr = distKm != null ? (distKm >= 1 ? `${distKm.toFixed(1)} km` : `${Math.round(distKm * 1000)} m`) : undefined;
            return {
                ...r,
                restaurantId: r._id,
                id: r._id,
                name: r.restaurantName || '',
                distanceInKm: distKm,
                distance: distStr,
                rating: normalizeRatingValue(r.rating),
                totalRatings: normalizeTotalRatingsValue(r.totalRatings),
                profileImage: r.profileImage ? { url: r.profileImage } : null,
                coverImages: Array.isArray(r.coverImages) ? r.coverImages : [],
                openingTime: r.openingTime || null,
                closingTime: r.closingTime || null,
                pureVegRestaurant: Boolean(r.pureVegRestaurant),
                isRestaurant: r.isRestaurant !== false,
                isSponsored: Boolean(r.isSponsored),
                pricingAttributes: Array.isArray(r.pricingAttributes) ? r.pricingAttributes : [],
                openDays: Array.isArray(r.openDays) ? r.openDays : [],
                menuImages: Array.isArray(r.menuImages) ? r.menuImages : [],
                recommendedImages: Array.isArray(r.recommendedImages) ? r.recommendedImages : []
            };
        });
        await applyGoogleRoadDistance(mappedPageDocs, lat, lng);
        const restaurants = await attachActiveOffersToRestaurants(mappedPageDocs);
        return { restaurants, total, page, limit };
    }

    // Non-geo path: normal query + sort.
    const sort = (() => {
        if (sortBy === 'rating' || sortBy === 'rating-high') return { isSponsored: -1, rating: -1, totalRatings: -1, createdAt: -1 };
        if (sortBy === 'rating-low') return { isSponsored: -1, rating: 1, totalRatings: 1, createdAt: -1 };
        if (sortBy === 'price-low') return { isSponsored: -1, featuredPrice: 1, createdAt: -1 };
        if (sortBy === 'price-high') return { isSponsored: -1, featuredPrice: -1, createdAt: -1 };
        if (sortBy === 'deliveryTime') return { isSponsored: -1, estimatedDeliveryTimeMinutes: 1, createdAt: -1 };
        // Default: Sponsored first, then ranked strictly on the basis of review/rating in the zone
        return { isSponsored: -1, rating: -1, totalRatings: -1, createdAt: -1 };
    })();

    const [restaurantsRaw, total] = await Promise.all([
        FoodRestaurant.find(filter)
            .select(Object.keys(projection).join(' '))
            .sort(sort)
            .skip(skip)
            .limit(limit)
            .lean(),
        FoodRestaurant.countDocuments(filter)
    ]);

    const restaurantsWithRecommendedImages = await attachRecommendedImagesToRestaurants(restaurantsRaw || []);
    const mappedRawDocs = restaurantsWithRecommendedImages.map((r) => {
        let distKm = null;
        let distStr = undefined;
        if (lat !== null && lng !== null) {
            const rCoords = r.location?.coordinates;
            const rLng = Array.isArray(rCoords) && rCoords.length >= 2 ? rCoords[0] : (r.location?.longitude ?? r.longitude);
            const rLat = Array.isArray(rCoords) && rCoords.length >= 2 ? rCoords[1] : (r.location?.latitude ?? r.latitude);
            if (Number.isFinite(Number(rLat)) && Number.isFinite(Number(rLng))) {
                const straightKm = haversineKm(lat, lng, Number(rLat), Number(rLng));
                distKm = Math.round(straightKm * 1.08 * 10) / 10;
                distStr = distKm >= 1 ? `${distKm.toFixed(1)} km` : `${Math.round(distKm * 1000)} m`;
            }
        }
        return {
            ...r,
            // Frontend user app expects `name` and often checks `profileImage.url`
            restaurantId: r._id,
            id: r._id,
            name: r.restaurantName || '',
            distanceInKm: distKm,
            distance: distStr,
            rating: normalizeRatingValue(r.rating),
            totalRatings: normalizeTotalRatingsValue(r.totalRatings),
            profileImage: r.profileImage ? { url: r.profileImage } : null,
            coverImages: Array.isArray(r.coverImages) ? r.coverImages : [],
            openingTime: r.openingTime || null,
            closingTime: r.closingTime || null,
            pureVegRestaurant: Boolean(r.pureVegRestaurant),
            isRestaurant: r.isRestaurant !== false,
            isSponsored: Boolean(r.isSponsored),
            pricingAttributes: Array.isArray(r.pricingAttributes) ? r.pricingAttributes : [],
            openDays: Array.isArray(r.openDays) ? r.openDays : [],
            // Keep menuImages as an array for fallbacks; allow both string and {url} on client.
            menuImages: Array.isArray(r.menuImages) ? r.menuImages : [],
            recommendedImages: Array.isArray(r.recommendedImages) ? r.recommendedImages : []
        };
    });

    await applyGoogleRoadDistance(mappedRawDocs, lat, lng);
    const restaurants = await attachActiveOffersToRestaurants(mappedRawDocs);
    return { restaurants, total, page, limit };
};

export const getApprovedRestaurantByIdOrSlug = async (idOrSlug) => {
    const value = String(idOrSlug || '').trim();
    if (!value) return null;

    let foundDoc = null;
    const valueClean = value.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

    // 1. Try ObjectId match
    if (mongoose.Types.ObjectId.isValid(value)) {
        foundDoc = await FoodRestaurant.findOne({ _id: value, status: { $ne: 'rejected' } }).lean();
    }

    // 2. Try restaurantId match
    if (!foundDoc) {
        foundDoc = await FoodRestaurant.findOne({ restaurantId: value, status: { $ne: 'rejected' } }).lean();
    }

    // 3. Try exact restaurantNameNormalized match
    if (!foundDoc) {
        const restaurantNameNormalized = normalizeName(value);
        if (restaurantNameNormalized) {
            foundDoc = await FoodRestaurant.findOne({
                status: { $ne: 'rejected' },
                restaurantNameNormalized
            }).lean();
        }
    }

    // 4. Try flexible clean slug / name match
    if (!foundDoc && valueClean) {
        const allActive = await FoodRestaurant.find({ status: { $ne: 'rejected' } }).lean();
        foundDoc = allActive.find((r) => {
            const rName = String(r.restaurantName || r.name || '');
            const rId = String(r._id || '');
            const rRestId = String(r.restaurantId || '');
            const rSlug = String(r.slug || '');

            if (rId === value || rRestId === value || rSlug.toLowerCase() === value.toLowerCase()) return true;

            const rClean = rName.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
            return rClean === valueClean;
        });
    }

    if (!foundDoc) return null;

    const formattedDoc = {
        ...foundDoc,
        rating: normalizeRatingValue(foundDoc.rating),
        totalRatings: normalizeTotalRatingsValue(foundDoc.totalRatings)
    };

    const withOffers = await attachActiveOffersToRestaurants([formattedDoc]);
    return withOffers[0];
};

/**
 * Road distance (restaurant -> user) for the restaurant page. Uses the same Google road distance, direction and
 * 1.08 straight-line fallback as billing (order-pricing.service.js) so the page and the bill show the same km.
 */
export const getRestaurantRoadDistance = async (idOrSlug, lat, lng) => {
    const uLat = Number(lat);
    const uLng = Number(lng);
    if (!Number.isFinite(uLat) || !Number.isFinite(uLng)) return null;

    const restaurant = await getApprovedRestaurantByIdOrSlug(idOrSlug);
    if (!restaurant) return null;

    const c = restaurant.location?.coordinates;
    const rLng = Array.isArray(c) && c.length >= 2 ? Number(c[0]) : Number(restaurant.location?.longitude ?? restaurant.longitude);
    const rLat = Array.isArray(c) && c.length >= 2 ? Number(c[1]) : Number(restaurant.location?.latitude ?? restaurant.latitude);
    if (!Number.isFinite(rLat) || !Number.isFinite(rLng)) return null;

    let distanceKm = Math.round(haversineKm(rLat, rLng, uLat, uLng) * 1.08 * 10) / 10;
    try {
        const road = await getGoogleRoadDistance({ lat: rLat, lng: rLng }, { lat: uLat, lng: uLng });
        if (road?.distanceKm > 0) distanceKm = road.distanceKm;
    } catch {
        // keep estimate
    }
    return {
        distanceKm,
        distance: distanceKm >= 1 ? `${distanceKm.toFixed(1)} km` : `${Math.round(distanceKm * 1000)} m`,
    };
};

export const listPublicOffers = async () => {
    const now = new Date();
    const filter = {
        status: 'active',
        $and: [
            { $or: [{ startDate: { $exists: false } }, { startDate: null }, { startDate: { $lte: now } }] },
            { $or: [{ endDate: { $exists: false } }, { endDate: null }, { endDate: { $gt: now } }] }
        ]
    };

    const list = await FoodOffer.find(filter)
        .sort({ createdAt: -1 })
        .populate({ path: 'restaurantId', select: 'restaurantName restaurantNameNormalized profileImage estimatedDeliveryTime rating isRestaurant' })
        .lean();

    const allOffers = list.map((o) => {
        const restaurant = o.restaurantId && typeof o.restaurantId === 'object' ? o.restaurantId : null;
        const restaurantSlug = restaurant?.restaurantNameNormalized || undefined;
        const restaurantName =
            o.restaurantScope === 'selected'
                ? (restaurant?.restaurantName || 'Selected Restaurant')
                : 'All Restaurants';

        const title =
            o.discountType === 'percentage'
                ? `${Number(o.discountValue) || 0}% OFF`
                : `Flat ₹${Number(o.discountValue) || 0} OFF`;

        return {
            id: String(o._id),
            offerId: String(o._id),
            couponCode: o.couponCode,
            title,
            discountType: o.discountType,
            discountValue: o.discountValue,
            maxDiscount: o.maxDiscount ?? null,
            customerScope: o.customerScope,
            restaurantScope: o.restaurantScope,
            restaurantId: restaurant?._id ? String(restaurant._id) : (o.restaurantScope === 'selected' ? String(o.restaurantId) : null),
            restaurantName,
            restaurantSlug,
            restaurantImage: restaurant?.profileImage || null,
            deliveryTime: restaurant?.estimatedDeliveryTime || null,
            restaurantRating: typeof restaurant?.rating === 'number' ? restaurant.rating : 0,
            endDate: o.endDate || null,
            showInCart: o.showInCart !== false,
            minOrderValue: o.minOrderValue ?? 0,
            createdByRole: o.createdByRole || 'ADMIN',
            isRestaurant: restaurant ? restaurant.isRestaurant !== false : true
        };
    });

    return { allOffers, groupedByOffer: {} };
};

/**
 * List complaints for a restaurant.
 * Calls adminService.getRestaurantComplaints with fixed restaurantId.
 */
export const getRestaurantComplaints = async (restaurantId, query = {}) => {
    const { getRestaurantComplaints: getComplaintsInternal } = await import('../../admin/services/admin.service.js');
    return getComplaintsInternal({ ...query, restaurantId });
};


/**
 * Create a new offer for a restaurant.
 */
export async function createRestaurantOffer(restaurantId, body) {
    const formattedCode = String(body.couponCode || '').trim().toUpperCase();
    if (!formattedCode) {
        throw new ValidationError('Coupon code is required');
    }

    const existing = await FoodOffer.findOne({ couponCode: formattedCode });
    if (existing) {
        const now = Date.now();
        const isExpired = existing.status === 'inactive' || (existing.endDate && new Date(existing.endDate).getTime() <= now);

        if (isExpired) {
            existing.couponCode = formattedCode;
            existing.discountType = body.discountType;
            existing.discountValue = body.discountValue;
            existing.customerScope = body.customerScope || 'all';
            existing.restaurantScope = 'selected';
            existing.restaurantId = new mongoose.Types.ObjectId(restaurantId);
            existing.minOrderValue = body.minOrderValue ?? 0;
            existing.maxDiscount = body.maxDiscount ?? null;
            existing.usageLimit = body.usageLimit ?? null;
            existing.perUserLimit = body.perUserLimit ?? null;
            existing.startDate = body.startDate;
            existing.isFirstOrderOnly = body.isFirstOrderOnly ?? false;
            existing.endDate = body.endDate;
            existing.status = body.endDate && new Date(body.endDate).getTime() <= now ? 'inactive' : 'active';
            existing.showInCart = true;
            existing.createdByRole = 'RESTAURANT';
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
        customerScope: body.customerScope || 'all',
        restaurantScope: 'selected',
        restaurantId: new mongoose.Types.ObjectId(restaurantId),
        minOrderValue: body.minOrderValue ?? 0,
        maxDiscount: body.maxDiscount ?? null,
        usageLimit: body.usageLimit ?? null,
        perUserLimit: body.perUserLimit ?? null,
        startDate: body.startDate,
        isFirstOrderOnly: body.isFirstOrderOnly ?? false,
        endDate: body.endDate,
        status: body.endDate && new Date(body.endDate).getTime() <= Date.now() ? 'inactive' : 'active',
        showInCart: true,
        createdByRole: 'RESTAURANT'
    });

    return doc.toObject();
}

/**
 * List offers for a specific restaurant.
 */
export async function listRestaurantOffers(restaurantId) {
    const list = await FoodOffer.find({
        restaurantId: new mongoose.Types.ObjectId(restaurantId),
        restaurantScope: 'selected'
    }).sort({ createdAt: -1 }).lean();

    return list.map(o => ({
        ...o,
        id: String(o._id),
        offerId: String(o._id)
    }));
}

/**
 * Delete a restaurant offer.
 */
export async function deleteRestaurantOffer(restaurantId, offerId) {
    const res = await FoodOffer.deleteOne({
        _id: new mongoose.Types.ObjectId(offerId),
        restaurantId: new mongoose.Types.ObjectId(restaurantId),
        createdByRole: 'RESTAURANT'
    });
    if (res.deletedCount === 0) {
        throw new NotFoundError('Offer not found or not owned by you');
    }
    return true;
}

/**
 * Toggle status of a restaurant offer.
 */
export async function updateRestaurantOfferStatus(restaurantId, offerId, status) {
    const allowedStatus = ['active', 'paused', 'inactive'];
    if (!allowedStatus.includes(status)) {
        throw new ValidationError('Invalid status');
    }

    const doc = await FoodOffer.findOneAndUpdate(
        {
            _id: new mongoose.Types.ObjectId(offerId),
            restaurantId: new mongoose.Types.ObjectId(restaurantId),
            createdByRole: 'RESTAURANT'
        },
        { $set: { status } },
        { new: true }
    );

    if (!doc) {
        throw new NotFoundError('Offer not found or not owned by you');
    }

    return doc;
}

/**
 * Delete a restaurant and all associated data (menu, wallet, items, timings) permanently.
 */
export const deleteCurrentRestaurantAccount = async (restaurantId) => {
    // Dynamic imports to avoid issues
    const { FoodRestaurantMenu } = await import('../models/restaurantMenu.model.js');
    const { FoodRestaurantWallet } = await import('../models/restaurantWallet.model.js');
    const { FoodRestaurantOutletTimings } = await import('../models/outletTimings.model.js');
    const { FoodItem } = await import('../../admin/models/food.model.js');
    const { FoodAddon } = await import('../models/foodAddon.model.js');

    const restaurant = await FoodRestaurant.findById(restaurantId);
    if (!restaurant) throw new NotFoundError('Restaurant not found');

    // Remove all associated documents
    await FoodRestaurantMenu.findOneAndDelete({ restaurantId });
    await FoodRestaurantWallet.findOneAndDelete({ restaurantId });
    await FoodRestaurantOutletTimings.findOneAndDelete({ restaurantId });
    await FoodItem.deleteMany({ restaurantId });
    await FoodAddon.deleteMany({ restaurantId });

    // Remove Restaurant
    await FoodRestaurant.findByIdAndDelete(restaurantId);

    return { success: true };
};

export const getRestaurantReviewsForCurrent = async (restaurantId) => {
    if (!restaurantId || !mongoose.Types.ObjectId.isValid(restaurantId)) {
        throw new ValidationError('Restaurant not found');
    }

    const restaurant = await FoodRestaurant.findById(restaurantId).select('rating totalRatings restaurantName').lean();
    if (!restaurant) {
        throw new ValidationError('Restaurant not found');
    }

    const { FoodReview } = await import('../../orders/models/foodReview.model.js');
    const rId = new mongoose.Types.ObjectId(restaurantId);

    // Fetch from FoodReview collection
    const reviewDocs = await FoodReview.find({ restaurantId: rId })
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

    // Fallback to historical FoodOrder.ratings.restaurant if FoodReview table has no records for this restaurant
    if (reviews.length === 0) {
        const orderDocs = await FoodOrder.find({
            restaurantId: rId,
            'ratings.restaurant.rating': { $exists: true, $ne: null }
        })
            .populate('userId', 'name profileImage avatar')
            .select('orderId order_id ratings.restaurant createdAt')
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();

        reviews = orderDocs.map((o) => ({
            _id: o._id,
            rating: o.ratings?.restaurant?.rating || 0,
            comment: o.ratings?.restaurant?.comment || '',
            customerName: o.userId?.name || 'Customer',
            orderId: o.order_id || o.orderId || o._id,
            createdAt: o.ratings?.restaurant?.ratedAt || o.createdAt
        }));
    }

    const overallRating = Number(restaurant.rating || 0);
    const totalRatings = Number(restaurant.totalRatings || reviews.length || 0);

    return {
        rating: overallRating,
        totalRatings: totalRatings,
        reviews
    };
};

export const syncUnassignedRestaurantZones = async () => {
    try {
        const activeZones = await FoodZone.find({ isActive: true }).select('_id name zoneName serviceLocation coordinates').lean();
        if (!activeZones || activeZones.length === 0) return;

        const unassignedRestaurants = await FoodRestaurant.find({
            $or: [{ zoneId: null }, { zoneId: { $exists: false } }]
        }).select('_id restaurantName city location').lean();

        for (const rest of unassignedRestaurants) {
            const restCity = String(rest.city || rest.location?.city || rest.area || rest.location?.area || '').trim().toLowerCase();
            const lat = toFiniteNumber(rest.location?.latitude || rest.location?.coordinates?.[1]);
            const lng = toFiniteNumber(rest.location?.longitude || rest.location?.coordinates?.[0]);

            let matchedZone = null;

            if (lat !== null && lng !== null) {
                matchedZone = activeZones.find(z => isPointInZonePolygon(lat, lng, z.coordinates));
            }

            if (!matchedZone && restCity) {
                matchedZone = activeZones.find(z => {
                    const zName = String(z.serviceLocation || z.zoneName || z.name || '').trim().toLowerCase();
                    return zName && (restCity.includes(zName) || zName.includes(restCity));
                });
            }

            if (matchedZone?._id) {
                await FoodRestaurant.updateOne(
                    { _id: rest._id },
                    { $set: { zoneId: matchedZone._id } }
                );
                console.log(`[ZoneSync] Mapped restaurant "${rest.restaurantName}" to zone "${matchedZone.name || matchedZone.serviceLocation}" (${matchedZone._id})`);
            }
        }
    } catch (err) {
        console.error('[ZoneSync] Error syncing unassigned restaurant zones:', err?.message || err);
    }
};


/**
 * Edit an existing restaurant-owned offer. The code may change as long as no other offer uses it.
 */
export async function updateRestaurantOffer(restaurantId, offerId, body) {
    if (!offerId || !mongoose.Types.ObjectId.isValid(String(offerId))) {
        throw new ValidationError('Invalid offer id');
    }
    const doc = await FoodOffer.findOne({
        _id: new mongoose.Types.ObjectId(offerId),
        restaurantId: new mongoose.Types.ObjectId(restaurantId),
        createdByRole: 'RESTAURANT'
    });
    if (!doc) {
        throw new NotFoundError('Offer not found or not owned by you');
    }

    const formattedCode = String(body.couponCode || '').trim().toUpperCase();
    if (!formattedCode) {
        throw new ValidationError('Coupon code is required');
    }
    if (formattedCode !== doc.couponCode) {
        const clash = await FoodOffer.findOne({ couponCode: formattedCode, _id: { $ne: doc._id } }).select('_id').lean();
        if (clash) {
            throw new ValidationError('Another coupon with this code already exists. Please choose a different code.');
        }
        doc.couponCode = formattedCode;
    }

    doc.discountType = body.discountType;
    doc.discountValue = body.discountValue;
    doc.customerScope = body.customerScope || doc.customerScope || 'all';
    doc.minOrderValue = body.minOrderValue ?? 0;
    doc.maxDiscount = body.maxDiscount ?? null;
    doc.usageLimit = body.usageLimit ?? null;
    doc.perUserLimit = body.perUserLimit ?? null;
    doc.startDate = body.startDate;
    doc.endDate = body.endDate;
    if (body.isFirstOrderOnly !== undefined) doc.isFirstOrderOnly = body.isFirstOrderOnly;

    await doc.save();
    return doc.toObject();
}

export const updateRestaurantCodMaxOrderAmount = async (restaurantId, amount) => {
    if (!restaurantId) {
        throw new ValidationError('Invalid restaurant id');
    }
    const n = Number(amount);
    if (amount === null || amount === undefined || amount === '' || !Number.isFinite(n) || n < 0) {
        throw new ValidationError('Maximum COD order amount must be 0 or more');
    }
    if (n > 100000) {
        throw new ValidationError('Maximum COD order amount cannot be more than Rs 1,00,000');
    }

    const currentRestaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName status zoneId codMaxOrderAmount')
        .lean();
    if (!currentRestaurant) throw new ValidationError('Restaurant not found');

    // Only affects new orders once approved by admin; live codMaxOrderAmount stays unchanged until approval.
    const result = await submitCodChangeRequest(currentRestaurant, n);
    const restaurant = await getCurrentRestaurantProfile(restaurantId);
    return {
        restaurant,
        pendingApproval: result.changed,
        changeRequest: result.request
    };
};

export const updateRestaurantCodEnabled = async (restaurantId, codEnabled) => {
    if (!restaurantId) {
        throw new ValidationError('Invalid restaurant id');
    }
    if (typeof codEnabled !== 'boolean') {
        throw new ValidationError('codEnabled must be a boolean');
    }
    // Only affects new orders: existing orders keep their own payment.method.
    const doc = await FoodRestaurant.findByIdAndUpdate(
        restaurantId,
        { $set: { codEnabled } },
        { new: true, runValidators: true }
    ).lean();
    if (!doc) throw new ValidationError('Restaurant not found');
    return toRestaurantProfile(doc);
};
