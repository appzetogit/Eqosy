import crypto from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { FoodUser } from '../users/user.model.js';
import { FoodRestaurant } from '../../modules/food/restaurant/models/restaurant.model.js';
import { FoodDeliveryPartner } from '../../modules/food/delivery/models/deliveryPartner.model.js';
import { FoodAdmin } from '../admin/admin.model.js';
import { Driver as TaxiDriver } from '../../modules/taxi/driver/models/Driver.js';
import { BusDriver as TaxiBusDriver } from '../../modules/taxi/driver/models/BusDriver.js';
import { Owner as TaxiOwner } from '../../modules/taxi/admin/models/Owner.js';
import { ServiceStore as TaxiServiceStore } from '../../modules/taxi/admin/models/ServiceStore.js';
import { ServiceCenterStaff as TaxiServiceCenterStaff } from '../../modules/taxi/admin/models/ServiceCenterStaff.js';
import { config } from '../../config/env.js';
import { resolveRoomOwnerId } from '../../config/socket.js';
import { logger } from '../../utils/logger.js';
import { AuthError } from '../auth/errors.js';

const FIREBASE_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SEND_URL = (projectId) =>
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
const OWNER_MODELS = {
    USER: FoodUser,
    RESTAURANT: FoodRestaurant,
    DELIVERY_PARTNER: FoodDeliveryPartner,
    ADMIN: FoodAdmin,
    DRIVER: TaxiDriver,
    BUS_DRIVER: TaxiBusDriver,
    OWNER: TaxiOwner,
    SERVICE_CENTER: TaxiServiceStore,
    SERVICE_CENTER_STAFF: TaxiServiceCenterStaff
};
const OWNER_ROLE_ALIASES = {
    USER: 'USER',
    RESTAURANT: 'RESTAURANT',
    DELIVERY_PARTNER: 'DELIVERY_PARTNER',
    ADMIN: 'ADMIN',
    TAXI_USER: 'USER',
    DRIVER: 'DRIVER',
    BUS_DRIVER: 'BUS_DRIVER',
    OWNER: 'OWNER',
    SERVICE_CENTER: 'SERVICE_CENTER',
    SERVICE_CENTER_STAFF: 'SERVICE_CENTER_STAFF'
};
const OWNER_TOKEN_FIELD_CONFIG = {
    USER: { web: 'fcmTokens', mobile: 'fcmTokenMobile' },
    RESTAURANT: { web: 'fcmTokens', mobile: 'fcmTokenMobile' },
    DELIVERY_PARTNER: { web: 'fcmTokens', mobile: 'fcmTokenMobile' },
    ADMIN: { web: 'fcmTokens', mobile: 'fcmTokenMobile' },
    DRIVER: { web: 'fcmTokenWeb', mobile: 'fcmTokenMobile' },
    BUS_DRIVER: { web: 'fcmTokenWeb', mobile: 'fcmTokenMobile' },
    OWNER: { web: 'fcmTokenWeb', mobile: 'fcmTokenMobile' },
    SERVICE_CENTER: { web: 'fcmTokenWeb', mobile: 'fcmTokenMobile' },
    SERVICE_CENTER_STAFF: { web: 'fcmTokenWeb', mobile: 'fcmTokenMobile' }
};
const OWNER_APP_PREFIXES = {
    USER: '👤',
    RESTAURANT: '🏪',
    DELIVERY_PARTNER: '🛵',
    ADMIN: '🛡️'
};

let cachedAccessToken = null;
let cachedAccessTokenExpiryMs = 0;
let cachedServiceAccount = null;

const sanitizeString = (value) => String(value ?? '').trim();
const previewToken = (token) => {
    const normalized = sanitizeString(token);
    if (!normalized) return '<empty>';
    if (normalized.length <= 16) return normalized;
    return `${normalized.slice(0, 8)}...${normalized.slice(-8)}`;
};

const toBase64Url = (input) =>
    Buffer.from(JSON.stringify(input))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');

const normalizePrivateKey = (key) => String(key || '').replace(/\\n/g, '\n').trim();

const getServiceAccountFromEnv = () => {
    if (cachedServiceAccount) return cachedServiceAccount;

    const pathValue = sanitizeString(config.firebaseServiceAccountPath || process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
    if (pathValue) {
        const filePath = resolve(process.cwd(), pathValue);
        if (existsSync(filePath)) {
            cachedServiceAccount = JSON.parse(readFileSync(filePath, 'utf8'));
            return cachedServiceAccount;
        }
    }

    const rawJson = sanitizeString(config.firebaseServiceAccount || process.env.FIREBASE_SERVICE_ACCOUNT);
    if (rawJson) {
        cachedServiceAccount = JSON.parse(rawJson);
        return cachedServiceAccount;
    }

    throw new Error('Firebase service account is not configured. Set FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT.');
};

const getFirebaseProjectId = () => {
    const account = getServiceAccountFromEnv();
    const projectId =
        sanitizeString(config.firebaseProjectId) ||
        sanitizeString(account.project_id) ||
        sanitizeString(process.env.FIREBASE_PROJECT_ID);
    if (!projectId) {
        throw new Error('Firebase project ID is not configured.');
    }
    return projectId;
};

const getFirebaseAccessToken = async () => {
    const now = Date.now();
    if (cachedAccessToken && cachedAccessTokenExpiryMs - now > 60_000) {
        return cachedAccessToken;
    }

    const account = getServiceAccountFromEnv();
    const privateKey = normalizePrivateKey(account.private_key);
    if (!account.client_email || !privateKey) {
        throw new Error('Firebase service account is missing client_email or private_key.');
    }

    const iat = Math.floor(now / 1000);
    const exp = iat + 3600;
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
        iss: account.client_email,
        scope: FIREBASE_MESSAGING_SCOPE,
        aud: OAUTH_TOKEN_URL,
        iat,
        exp
    };

    const jwtUnsigned = `${toBase64Url(header)}.${toBase64Url(payload)}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(jwtUnsigned);
    signer.end();
    const signature = signer.sign(privateKey, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    const assertion = `${jwtUnsigned}.${signature}`;

    const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion
    });

    const response = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
    });

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`Firebase OAuth token exchange failed (${response.status}): ${text}`);
    }

    const json = await response.json();
    cachedAccessToken = json.access_token;
    cachedAccessTokenExpiryMs = now + ((Number(json.expires_in) || 3600) * 1000);
    return cachedAccessToken;
};

const normalizeDataMap = (data = {}) => {
    const result = {};
    for (const [key, value] of Object.entries(data || {})) {
        if (value === undefined || value === null) continue;
        result[String(key)] = String(value);
    }
    return result;
};

const DELIVERY_OFFER_PUSH_TYPES = new Set([
    'new_order',
    'new_order_available',
    'order_assigned',
    'order_assign',
    'delivery_assigned',
]);

const SHIFT_END_PUSH_TYPE = 'shift_ended';

const isRingEvent = (payload = {}) => {
    const data = payload.data || {};
    const type = String(data.type || payload.type || payload.category || '').toLowerCase();
    const chatType = String(data.chatType || payload.chatType || '').toLowerCase();
    const title = String(payload.title || payload.notification?.title || '').toLowerCase();
    const sound = String(payload.sound || data.sound || '').toLowerCase();

    // 1. Chat messages are NOT ring events
    if (
        type === 'chat_message' ||
        type.includes('chat') ||
        chatType.includes('chat') ||
        title.includes('message') ||
        data.conversationId ||
        data.openChat === 'true'
    ) {
        return false;
    }

    // A "stop ring" replacement is always silent.
    if (type === RING_STOP_TYPE) {
        return false;
    }

    // Restaurant and delivery partner apps ring ONLY for a new order / booking / assignment.
    // Penalty, cancellation, warning and status alerts reach them as normal silent notifications.
    const ownerType = String(payload.__ownerType || '').toUpperCase();
    const isPartnerApp = Boolean(payload.__partnerApp);

    // Gig shift ended: rings ONCE on each delivery-partner device (sent once per booking, Stop ends it).
    if (ownerType === 'DELIVERY_PARTNER' && type === SHIFT_END_PUSH_TYPE) {
        return true;
    }

    // Explicit ring request from the sender (admin alerts, taxi ride requests).
    if (!isPartnerApp && String(data.ring || payload.ring || '').toLowerCase() === 'true') {
        return true;
    }

    // 2. Status updates, rider arrival, pickup, drop, delivery, handover, return, penalty events are SILENT notifications (NO RING)
    if (
        type.includes('rider_arrived') ||
        type.includes('partner_arrived') ||
        type.includes('reached_pickup') ||
        type.includes('picked_up') ||
        type.includes('out_for_delivery') ||
        type.includes('reached_drop') ||
        type.includes('at_drop') ||
        type.includes('delivered') ||
        type.includes('order_completed') ||
        type.includes('mark_completed') ||
        type.includes('order_status_update') ||
        type.includes('status_update') ||
        type.includes('order_ready') ||
        type.includes('ready_for_pickup') ||
        type.includes('cancel') ||
        type.includes('gig_reminder') ||
        type.includes('auto_offline') ||
        type.includes('handover') ||
        type.includes('return') ||
        type.includes('penalty') ||
        type.includes('performance') ||
        type.includes('due_soon') ||
        type.includes('delay') ||
        type.includes('offline') ||
        type.includes('delivery_accepted') ||
        type.includes('admin_broadcast') ||
        title.includes('arrived') ||
        title.includes('picked up') ||
        title.includes('completed') ||
        title.includes('delivered') ||
        title.includes('marked complete') ||
        title.includes('updated') ||
        title.includes('ready')
    ) {
        return false;
    }

    // Delivery partners ring STRICTLY for an incoming delivery order / assignment offer — never for any other notification.
    if (ownerType === 'DELIVERY_PARTNER') {
        return (
            DELIVERY_OFFER_PUSH_TYPES.has(type) ||
            String(data.codVerification || '').toLowerCase() === 'true'
        );
    }

    // 3. New Order (Food or Dining reservation/booking) -> RING Loudly
    if (
        type.includes('new_order') ||
        type.includes('order_created') ||
        type.includes('place_order') ||
        type.includes('new_dining') ||
        type.includes('dining_booking') ||
        type.includes('new_reservation') ||
        type.includes('table_booking') ||
        type.includes('dining_order') ||
        title.includes('new order') ||
        title.includes('order received') ||
        title.includes('new reservation') ||
        title.includes('table booking') ||
        title.includes('new dining')
    ) {
        return true;
    }

    // 4. Non-partner dispatch / legacy offer fallback
    if (
        type.includes('order_assigned') ||
        type.includes('order_assign') ||
        type.includes('delivery_assigned') ||
        (!isPartnerApp && (type.includes('gig_reminder') || title.includes('assigned')))
    ) {
        return true;
    }

    if (!isPartnerApp && sound && sound !== 'none' && sound !== 'false' && sound !== 'silent' && sound !== 'default') {
        return true;
    }

    return false;
};

const RING_STOP_TYPE = 'ring_stop';

/**
 * Partner-app notifications about one order share a tag, so a later notification for the same order REPLACES the
 * earlier one in the tray. Replacing a ringing new-order notification with a silent one stops its ringtone at once.
 */
const getOrderNotificationTag = (payload = {}) => {
    if (!payload.__partnerApp) return '';
    const data = payload.data || {};
    const id = sanitizeString(data.orderMongoId || data.orderId || data.bookingId);
    return id ? `order-${id}` : '';
};

const buildMessagePayload = (payload = {}, token) => {
    const notification = {
        title: sanitizeString(payload.title || payload.notification?.title || 'New notification'),
        body: sanitizeString(payload.body || payload.notification?.body || '')
    };
    const data = normalizeDataMap(payload.data || {});
    const image =
        sanitizeString(payload.icon || payload.notification?.image || payload.notification?.icon || data.image || data.imageUrl);

    // If payload.dataOnly is true, we omit the 'notification' block.
    // This prevents FCM from auto-displaying while allowing app code to show a 'Local Notification'.
    const message = { token };

    if (!payload.dataOnly) {
        message.notification = notification;
        if (image) {
            message.notification.image = image;
        }
    }

    const targetLink = data.link || payload.link || data.targetUrl || data.url;
    const ring = isRingEvent(payload);
    const dataType = String(data.type || payload.type || data.chatType || payload.chatType || '').toLowerCase();
    const isChat = dataType.includes('chat') || data.openChat === 'true' || Boolean(data.conversationId);

    // Tell web/service-worker clients whether this push may make a sound.
    // Status updates (rider arrived, picked up, delivered...) must stay silent.
    data.ring = ring ? 'true' : 'false';
    message.data = data;

    // Android channel that plays the long order ringtone. The app must create this channel with its
    // ringtone (Android 8+ ignores `sound` and uses the channel's sound); a missing channel falls back
    // to the app's default channel, so the notification still shows.
    const ringChannelId = process.env.FCM_RING_CHANNEL_ID || 'default';
    const ringSound = process.env.FCM_RING_SOUND || 'default';

    const orderTag = getOrderNotificationTag(payload);
    if (orderTag) data.notificationTag = orderTag;

    message.android = {
        priority: 'high',
        notification: {
            ...(orderTag ? { tag: orderTag } : {}),
            channel_id: isChat ? 'chat_messages' : (ring ? ringChannelId : 'silent_channel'),
            ...(ring ? { sound: payload.sound || ringSound } : (isChat ? { sound: 'default' } : {})),
            default_vibrate_timings: ring || isChat,
            default_light_settings: true,
            // No click_action here: on Android it is an intent action, not a URL. A path like
            // "/food/delivery/feed" matches no activity, so tapping the notification opened nothing.
            // Without it Android opens the app; the target page travels in data.link / data.targetUrl.
        }
    };

    message.webpush = {
        headers: {
            Urgency: 'high'
        },
        notification: {
            title: notification.title,
            body: notification.body,
            icon: image || payload.icon || '/favicon.ico',
            silent: !(ring || isChat),
            ...(ring ? { requireInteraction: true } : {}),
            ...(orderTag ? { tag: orderTag, renotify: ring } : {})
        },
        ...(targetLink ? { fcm_options: { link: targetLink } } : {})
    };

    // iOS (APNs): without this block iOS plays no sound at all.
    message.apns = {
        headers: { 'apns-priority': '10', ...(orderTag ? { 'apns-collapse-id': orderTag } : {}) },
        payload: {
            aps: {
                ...(ring ? { sound: 'ride-request-alert.caf' } : (isChat ? { sound: 'default' } : {})),
                badge: 1,
            },
        },
    };

    return message;
};

const parseFirebaseError = async (response) => {
    try {
        return await response.json();
    } catch {
        try {
            const text = await response.text();
            return { error: { message: text } };
        } catch {
            return { error: { message: 'Unknown Firebase error' } };
        }
    }
};

const shouldRemoveTokenFromError = (errorJson, response) => {
    const status = response?.status;
    const message = String(errorJson?.error?.message || '').toUpperCase();
    return status === 404 || message.includes('UNREGISTERED') || message.includes('INVALID_ARGUMENT');
};

const normalizeOwnerType = (ownerType) => {
    const normalized = String(ownerType || '').trim().toUpperCase();
    return OWNER_ROLE_ALIASES[normalized] || null;
};

const getOwnerModel = (ownerType) => OWNER_MODELS[normalizeOwnerType(ownerType)] || null;

const getTokenFieldForOwnerPlatform = (ownerType, platform) => {
    const normalizedOwnerType = normalizeOwnerType(ownerType);
    const config = OWNER_TOKEN_FIELD_CONFIG[normalizedOwnerType];
    if (!config) return null;
    return platform === 'mobile' ? config.mobile : config.web;
};

const normalizeTokenList = (tokens = []) => {
    const normalized = [...new Set((Array.isArray(tokens) ? tokens : [tokens]).map(sanitizeString).filter(Boolean))];
    return normalized.slice(-10);
};

const readTokenFieldAsList = (doc, fieldName) => {
    if (!doc || !fieldName) return [];
    return normalizeTokenList(doc[fieldName] || []);
};

const writeTokenFieldFromList = (doc, fieldName, tokens) => {
    const normalizedTokens = normalizeTokenList(tokens);
    if (!fieldName) return;
    if (Array.isArray(doc[fieldName])) {
        doc[fieldName] = normalizedTokens;
        return;
    }
    // Scalar token fields (e.g. TaxiDriver.fcmTokenMobile) should keep the latest token.
    doc[fieldName] = normalizedTokens[normalizedTokens.length - 1] || '';
};

const readTokensFromDoc = (doc, platform) => {
    if (!doc) return [];
    if (platform) {
        const field = getTokenFieldForOwnerPlatform(doc.__ownerType, platform);
        const tokens = readTokenFieldAsList(doc, field);
        if (platform === 'mobile' && tokens.length > 0) {
            return [tokens[tokens.length - 1]];
        }
        return tokens;
    }
    const webField = getTokenFieldForOwnerPlatform(doc.__ownerType, 'web');
    const mobileField = getTokenFieldForOwnerPlatform(doc.__ownerType, 'mobile');

    const webTokens = readTokenFieldAsList(doc, webField);
    const mobileTokens = readTokenFieldAsList(doc, mobileField);

    const activeMobileToken = mobileTokens.length > 0 ? [mobileTokens[mobileTokens.length - 1]] : [];
    const activeWebTokens = webTokens.slice(-2);

    return normalizeTokenList([...activeWebTokens, ...activeMobileToken]);
};

export const listOwnerTokens = async ({ ownerType, ownerId, platform }) => {
    if (!ownerType || !ownerId) return [];
    const normalizedOwnerId = resolveRoomOwnerId(ownerId);
    if (!normalizedOwnerId) return [];
    const model = getOwnerModel(ownerType);
    if (!model) return [];
    const doc = await model.findById(normalizedOwnerId).select('fcmTokens fcmTokenMobile fcmTokenWeb').lean();
    if (doc) doc.__ownerType = ownerType;
    return readTokensFromDoc(doc, platform);
};

// A device token belongs to exactly one account. When someone logs in on a device, remove that
// token from every other account so account A never receives account B's notifications.
export const detachTokenFromOtherOwners = async ({ token, keepOwnerType, keepOwnerId }) => {
    const normalizedToken = sanitizeString(token);
    if (!normalizedToken) return;
    const keepType = keepOwnerType ? normalizeOwnerType(keepOwnerType) : null;
    const keepId = keepOwnerId ? String(resolveRoomOwnerId(keepOwnerId) || keepOwnerId) : null;

    await Promise.all(
        Object.entries(OWNER_MODELS).map(async ([ownerType, model]) => {
            if (!model?.schema) return;
            const except = keepType === ownerType && keepId ? { _id: { $ne: keepId } } : {};
            for (const field of ['fcmTokens', 'fcmTokenMobile', 'fcmTokenWeb']) {
                const schemaPath = model.schema.path(field);
                if (!schemaPath) continue;
                try {
                    if (schemaPath.instance === 'Array') {
                        await model.updateMany({ ...except, [field]: normalizedToken }, { $pull: { [field]: normalizedToken } });
                    } else {
                        await model.updateMany({ ...except, [field]: normalizedToken }, { $set: { [field]: '' } });
                    }
                } catch (error) {
                    logger.warn(`[FCM Service] detach failed ownerType=${ownerType} field=${field}: ${error?.message || error}`);
                }
            }
        })
    );
};

export const upsertFirebaseDeviceToken = async ({ ownerType, ownerId, token, platform = 'web' }) => {
    const normalizedToken = sanitizeString(token);

    if (!ownerType || !ownerId || !normalizedToken) {
        throw new Error('ownerType, ownerId, and token are required.');
    }

    const normalizedOwnerId = resolveRoomOwnerId(ownerId);
    if (!normalizedOwnerId) {
        throw new Error('ownerType, ownerId, and token are required.');
    }

    const normalizedPlatform = platform === 'mobile' ? 'mobile' : 'web';
    const model = getOwnerModel(ownerType);
    if (!model) {
        throw new Error(`Unsupported owner type: ${ownerType}`);
    }

    const doc = await model.findById(normalizedOwnerId).select('fcmTokens fcmTokenMobile fcmTokenWeb').lean();
    if (!doc) {
        throw new AuthError('Session is stale or invalid for this account. Please login again.');
    }

    const field = getTokenFieldForOwnerPlatform(ownerType, normalizedPlatform);
    if (!field) {
        throw new Error(`Unsupported owner type: ${ownerType}`);
    }
    const existingTokens = readTokenFieldAsList(doc, field);
    logger.info(
        `[FCM Service] upsert start ownerType=${normalizeOwnerType(ownerType)} ownerId=${ownerId} platform=${normalizedPlatform} field=${field} existingCount=${existingTokens.length} tokenPreview=${previewToken(normalizedToken)}`
    );

    const filteredTokens = existingTokens.filter((t) => t !== normalizedToken);
    const tokens = normalizeTokenList([...filteredTokens, normalizedToken]);
    const trimmedTokens = normalizedPlatform === 'mobile' ? tokens.slice(-1) : tokens.slice(-3);
    const updateValue = Array.isArray(doc[field]) ? trimmedTokens : (trimmedTokens[trimmedTokens.length - 1] || '');

    await model.updateOne({ _id: normalizedOwnerId }, { $set: { [field]: updateValue } });
    await detachTokenFromOtherOwners({ token: normalizedToken, keepOwnerType: ownerType, keepOwnerId: normalizedOwnerId });
    logger.info(
        `[FCM Service] upsert success ownerType=${normalizeOwnerType(ownerType)} ownerId=${ownerId} platform=${normalizedPlatform} field=${field} newCount=${trimmedTokens.length} tokenPresent=${trimmedTokens.includes(normalizedToken)}`
    );
    return { success: true };
};

export const removeFirebaseDeviceToken = async ({ ownerType, ownerId, token, platform }) => {
    const normalizedToken = sanitizeString(token);
    if (!ownerType || !ownerId || !normalizedToken) {
        throw new Error('ownerType, ownerId, and token are required.');
    }
    const model = getOwnerModel(ownerType);
    if (!model) {
        throw new Error(`Unsupported owner type: ${ownerType}`);
    }
    const doc = await model.findById(ownerId).select('fcmTokens fcmTokenMobile fcmTokenWeb').lean();
    if (!doc) {
        return { success: false };
    }

    const updates = {};
    if (platform) {
        const field = getTokenFieldForOwnerPlatform(ownerType, platform);
        if (field) {
            const existing = readTokenFieldAsList(doc, field);
            const remaining = existing.filter((t) => t !== normalizedToken);
            updates[field] = Array.isArray(doc[field]) ? remaining : (remaining[remaining.length - 1] || '');
        }
    } else {
        const webField = getTokenFieldForOwnerPlatform(ownerType, 'web');
        const mobileField = getTokenFieldForOwnerPlatform(ownerType, 'mobile');
        if (webField) {
            const existingWeb = readTokenFieldAsList(doc, webField).filter((t) => t !== normalizedToken);
            updates[webField] = Array.isArray(doc[webField]) ? existingWeb : (existingWeb[existingWeb.length - 1] || '');
        }
        if (mobileField) {
            const existingMobile = readTokenFieldAsList(doc, mobileField).filter((t) => t !== normalizedToken);
            updates[mobileField] = Array.isArray(doc[mobileField]) ? existingMobile : (existingMobile[existingMobile.length - 1] || '');
        }
    }

    if (Object.keys(updates).length > 0) {
        await model.updateOne({ _id: ownerId }, { $set: updates });
    }
    return { success: true };
};

export const sendPushNotification = async (tokens, payload = {}) => {
    const projectId = getFirebaseProjectId();
    const accessToken = await getFirebaseAccessToken();
    const uniqueTokens = normalizeTokenList(tokens);

    if (uniqueTokens.length === 0) {
        return { successCount: 0, failureCount: 0, results: [] };
    }

    const results = await Promise.all(
        uniqueTokens.map(async (token) => {
            const message = buildMessagePayload(payload, token);
            try {
                const response = await fetch(FCM_SEND_URL(projectId), {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ message })
                });

                if (!response.ok) {
                    const errorJson = await parseFirebaseError(response);
                    const errorMessage = errorJson?.error?.message || `FCM send failed (${response.status})`;
                    if (String(errorMessage).toLowerCase().includes('senderid mismatch')) {
                        logger.error(
                            `[FCM] SenderId mismatch: device tokens were registered with a different Firebase project than FIREBASE_SERVICE_ACCOUNT. Align Backend FIREBASE_SERVICE_ACCOUNT with Frontend VITE_FIREBASE_PROJECT_ID (${getFirebaseProjectId()}).`,
                        );
                    }
                    return {
                        token,
                        ok: false,
                        remove: shouldRemoveTokenFromError(errorJson, response),
                        error: errorMessage
                    };
                }

                return {
                    token,
                    ok: true,
                    response: await response.json()
                };
            } catch (error) {
                return {
                    token,
                    ok: false,
                    remove: false,
                    error: error?.message || String(error)
                };
            }
        })
    );

    const successCount = results.filter((result) => result.ok).length;
    const failureCount = results.length - successCount;
    return { successCount, failureCount, results };
};

export const sendNotificationToOwner = async ({ ownerType, ownerId, payload, platform } = {}) => {
    const normalizedOwnerType = normalizeOwnerType(ownerType);

    // Safety Guard: For DELIVERY_PARTNER incoming order offer/assignment pushes, do NOT notify if rider is offline.
    // Status alerts for an already-accepted order (order_cancelled, handover_approved, return_*, etc.) still go through.
    if (normalizedOwnerType === 'DELIVERY_PARTNER') {
        const dataType = String(payload?.data?.type || '').toLowerCase();
        const isDispatchOffer =
            DELIVERY_OFFER_PUSH_TYPES.has(dataType) ||
            String(payload?.data?.codVerification || '').toLowerCase() === 'true';

        if (isDispatchOffer) {
            const partnerId = resolveRoomOwnerId(ownerId);
            if (partnerId) {
                const partner = await FoodDeliveryPartner.findById(partnerId).select('availabilityStatus').lean();
                if (!partner || partner.availabilityStatus !== 'online') {
                    logger.info(`[FCM Push Guard] Skipped order offer notification (${dataType}) for offline delivery partner ${ownerId}`);
                    return { successCount: 0, failureCount: 0, results: [] };
                }
            }
        }
    }

    // 💡 Clone the payload to avoid side-effects (e.g. adding multiple prefixes to the same object during broadcasting)
    const enrichedPayload = { ...payload };
    enrichedPayload.__ownerType = normalizedOwnerType;
    enrichedPayload.__partnerApp = normalizedOwnerType === 'RESTAURANT' || normalizedOwnerType === 'DELIVERY_PARTNER';

    // 🏷️ Add Highlighter Prefix to the Title
    // Zomato/Swiggy style: keep notification title as is without emoji prefixes or custom highlighter
    // If title is missing, fallback to notification.title or a generic placeholder
    if (!enrichedPayload.title && enrichedPayload.notification?.title) {
        enrichedPayload.title = enrichedPayload.notification.title;
    }
    // No additional prefixes are added

    const tokens = await listOwnerTokens({ ownerType, ownerId, platform });
    if (!tokens.length) {
        logger.warn(`FCM push skipped: no tokens for ${ownerType}:${resolveRoomOwnerId(ownerId)}`);
        return { successCount: 0, failureCount: 0, results: [] };
    }
    try {
        console.log(`[FCM] Sending to ${ownerType}:${ownerId}. Title: "${enrichedPayload.title || 'Data Only'}"`);
        const response = await sendPushNotification(tokens, enrichedPayload);
        const invalidTokens = (response.results || [])

            .filter((item) => !item.ok && item.remove)
            .map((item) => item.token)
            .filter(Boolean);
        if (invalidTokens.length > 0) {
            const model = getOwnerModel(ownerType);
            const doc = model ? await model.findById(ownerId).select('fcmTokens fcmTokenMobile fcmTokenWeb').lean() : null;
            if (doc) {
                const fieldNames = platform
                    ? [getTokenFieldForOwnerPlatform(ownerType, platform)]
                    : [getTokenFieldForOwnerPlatform(ownerType, 'web'), getTokenFieldForOwnerPlatform(ownerType, 'mobile')];
                const updates = {};
                for (const field of fieldNames) {
                    if (!field) continue;
                    const remaining = readTokenFieldAsList(doc, field).filter((t) => !invalidTokens.includes(t));
                    updates[field] = Array.isArray(doc[field]) ? remaining : (remaining[remaining.length - 1] || '');
                }
                if (Object.keys(updates).length > 0) {
                    await model.updateOne({ _id: ownerId }, { $set: updates });
                }
            }
        }
        logger.info(
            `FCM push sent to ${ownerType}:${ownerId} (${platform || 'all'}). Success=${response.successCount}, Failure=${response.failureCount}`
        );
        return response;
    } catch (error) {
        logger.warn(`FCM push failed for ${ownerType}:${ownerId}: ${error.message}`);
        return { successCount: 0, failureCount: tokens.length, error: error.message };
    }
};

export const sendNotificationToOwners = async (targets = [], payload = {}) => {
    // 🔍 Tip #6: Deduplicate targets by ownerType:ownerId before sending
    // This prevents duplicate notifications if the same person is listed twice (e.g. as USER and partner)
    const uniqueTargets = Array.isArray(targets)
        ? [...new Map(targets.filter(t => t?.ownerType && t?.ownerId).map(t => [`${t.ownerType}:${t.ownerId}`, t])).values()]
        : [];

    const results = [];
    for (const target of uniqueTargets) {
        results.push(
            await sendNotificationToOwner({
                ownerType: target.ownerType,
                ownerId: target.ownerId,
                platform: target.platform,
                payload
            })
        );
    }
    return results;
};

export const notifyAdminsSafely = async (payload = {}) => {
    try {
        const admins = await FoodAdmin.find({ isActive: true }).select('_id').lean();
        if (!admins.length) return [];

        const targets = admins.map(a => ({
            ownerType: 'ADMIN',
            ownerId: String(a._id)
        }));

        return await sendNotificationToOwners(targets, payload);
    } catch (e) {
        logger.error(`Error notifying admins: ${e.message}`);
        return [];
    }
};

export const sendTestNotification = async ({ ownerType, ownerId, platform }) => {
    return sendNotificationToOwner({
        ownerType,
        ownerId,
        platform,
        payload: {
            title: 'Test Notification',
            body: 'This is a test notification from Firebase push',
            data: {
                type: 'test',
                link: '/'
            }
        }
    });
};
export const notifyOwnerSafely = async (target = {}, payload = {}) => {
    try {
        return await sendNotificationToOwner({ ...target, payload });
    } catch (error) {
        logger.warn(`FCM individual push failed: ${error.message}`);
        return null;
    }
};

/**
 * Stops a ringing new-order notification on the restaurant / delivery partner's phone after they act on it
 * (accept, reject, offer expired, order cancelled). Sends a SILENT notification with the same order tag,
 * which replaces the ringing one in the tray; Android stops the ringtone when it is replaced.
 */
export const stopOrderRingSafely = async ({ ownerType, ownerId, orderId, title, body } = {}) => {
    const id = sanitizeString(orderId);
    if (!ownerType || !ownerId || !id) return null;
    try {
        return await sendNotificationToOwner({
            ownerType,
            ownerId,
            payload: {
                title: title || 'Order updated',
                body: body || 'This order has been handled.',
                data: { type: RING_STOP_TYPE, orderId: id, orderMongoId: id },
            },
        });
    } catch (error) {
        logger.warn(`FCM stop-ring push failed: ${error.message}`);
        return null;
    }
};

export const notifyOwnersSafely = async (targets = [], payload = {}) => {
    try {
        return await sendNotificationToOwners(targets, payload);
    } catch (error) {
        logger.warn(`FCM broadcast push failed: ${error.message}`);
        return [];
    }
};
