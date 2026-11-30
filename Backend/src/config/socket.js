import { Server } from 'socket.io';
import { config } from './env.js';
import { logger } from '../utils/logger.js';
import { verifyAccessToken } from '../core/auth/token.util.js';
import { getFirebaseDB } from './firebase.js';

let io = null;

function logDeliverySocket(message, extra = {}) {
    const suffix = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
    logger.info(`[DeliverySocket] ${message}${suffix}`);
}

function getTokenFromHandshake(socket) {
    const authToken = socket?.handshake?.auth?.token;
    if (typeof authToken === 'string' && authToken.trim()) return authToken.trim();
    const header = socket?.handshake?.headers?.authorization || socket?.handshake?.headers?.Authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) return header.substring(7).trim();
    const queryToken = socket?.handshake?.query?.token;
    if (typeof queryToken === 'string' && queryToken.trim()) return queryToken.trim();
    return null;
}

function maskToken(token) {
    if (!token || typeof token !== 'string') return null;
    const trimmed = token.trim();
    if (!trimmed) return null;
    return `${trimmed.slice(0, 12)}...${trimmed.slice(-6)}`;
}

/**
 * Normalize Mongo ObjectId / populated refs into a stable room id string.
 * Populated documents stringify to "{ ... }" and would target the wrong room.
 */
export function resolveRoomOwnerId(value) {
    if (value == null || value === '') return null;

    if (typeof value === 'object' && typeof value.toHexString === 'function') {
        return value.toHexString();
    }

    if (typeof value === 'object' && value._id != null && value._id !== value) {
        return resolveRoomOwnerId(value._id);
    }

    const normalized = String(value).trim();
    if (!normalized || normalized === '[object Object]' || normalized.startsWith('{')) {
        return null;
    }

    return normalized;
}

const roomNames = {
    restaurant: (id) => `restaurant:${resolveRoomOwnerId(id) || ''}`,
    user: (id) => `user:${resolveRoomOwnerId(id) || ''}`,
    delivery: (id) => `delivery:${resolveRoomOwnerId(id) || ''}`,
    tracking: (orderId) => `tracking:${resolveRoomOwnerId(orderId) || ''}`,
    orderChat: (orderId) => `order-chat:${resolveRoomOwnerId(orderId) || ''}`,
};

/**
 * Initializes Socket.IO with the provided HTTP server.
 * When REDIS_ENABLED=true and REDIS_URL is set, attaches Redis adapter for horizontal scaling.
 * @param {import('http').Server} server
 * @returns {Promise<Server>}
 */
export const initSocket = async (server) => {
    const socketOrigins = String(config.socketCorsOrigin || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
    const socketCorsOrigin =
        socketOrigins.length === 0
            ? '*'
            : socketOrigins.length === 1
                ? socketOrigins[0]
                : socketOrigins;

    io = new Server(server, {
        cors: {
            origin: socketCorsOrigin,
            methods: ['GET', 'POST'],
            credentials: true,
        }
    });

    // Socket auth middleware (Bearer token).
    io.use((socket, next) => {
        try {
            const token = getTokenFromHandshake(socket);
            if (!token) {
                logger.warn(`Socket auth failed: token missing for socket ${socket.id}`);
                logger.warn(`[DeliverySocket] Handshake auth missing`, {
                    socketId: socket.id,
                    origin: socket?.handshake?.headers?.origin || null,
                    host: socket?.handshake?.headers?.host || null,
                    userAgent: socket?.handshake?.headers?.['user-agent'] || null,
                    hasAuthToken: Boolean(socket?.handshake?.auth?.token),
                    hasAuthorizationHeader: Boolean(
                        socket?.handshake?.headers?.authorization || socket?.handshake?.headers?.Authorization
                    ),
                    hasQueryToken: Boolean(socket?.handshake?.query?.token),
                });
                const errMissing = new Error('AUTH_MISSING');
                errMissing.data = { code: 401, message: 'Authentication token missing' };
                return next(errMissing);
            }
            logger.info(`[DeliverySocket] Handshake token received`, {
                socketId: socket.id,
                origin: socket?.handshake?.headers?.origin || null,
                host: socket?.handshake?.headers?.host || null,
                transport: socket?.handshake?.query?.transport || null,
                tokenPreview: maskToken(token),
            });
            const decoded = verifyAccessToken(token);
            const entityId = String(decoded.userId || decoded.id || decoded._id || decoded.sub || decoded.partnerId || '');
            const rawRole = decoded.role || decoded.userType || decoded.type || (decoded.partnerId || decoded.vehicleNumber || decoded.driverId ? 'DELIVERY_PARTNER' : 'USER');
            const role = String(rawRole).toUpperCase();
            socket.user = { userId: entityId, role };
            socket.auth = {
                sub: entityId,
                role: role.toLowerCase(),
            };
            logger.info(`Socket auth success: ${role}:${entityId} for socket ${socket.id}`);
            return next();
        } catch (err) {
            logger.error(`Socket auth failed for socket ${socket.id}: ${err.message}`);
            logger.error(`[DeliverySocket] Handshake auth invalid`, {
                socketId: socket.id,
                origin: socket?.handshake?.headers?.origin || null,
                host: socket?.handshake?.headers?.host || null,
                transport: socket?.handshake?.query?.transport || null,
                tokenPreview: maskToken(getTokenFromHandshake(socket)),
                errorMessage: err.message,
                errorName: err.name || null,
            });
            const errInvalid = new Error('AUTH_INVALID');
            errInvalid.data = { code: 401, message: err.message || 'Invalid or expired token' };
            return next(errInvalid);
        }
    });

    if (config.redisEnabled && config.redisUrl) {
        try {
            const { createAdapter } = await import('@socket.io/redis-adapter');
            const { createClient } = await import('redis');
            const pubClient = createClient({ url: config.redisUrl });
            const subClient = pubClient.duplicate();
            pubClient.on('error', (err) => logger.error(`Socket.IO Redis pub client: ${err.message}`));
            subClient.on('error', (err) => logger.error(`Socket.IO Redis sub client: ${err.message}`));
            await Promise.all([pubClient.connect(), subClient.connect()]);
            io.adapter(createAdapter(pubClient, subClient));
            logger.info('Socket.IO Redis adapter attached for horizontal scaling');
        } catch (err) {
            logger.warn(`Socket.IO Redis adapter skipped (using in-memory): ${err.message}`);
        }
    }

    io.on('connection', (socket) => {
        const userId = socket.user?.userId;
        const role = socket.user?.role;
        logger.info(`Socket client connected: ${socket.id} (${role || 'UNKNOWN'}:${userId || '-'})`);

        // Auto-join role rooms (lets us emit without a custom join).
        if (userId && role) {
            if (role === 'RESTAURANT') socket.join(roomNames.restaurant(userId));
            if (role === 'USER') socket.join(roomNames.user(userId));
            if (role === 'ADMIN') {
                socket.join('admin_room');
                socket.join('admin:broadcast');
            }
            if (role === 'DELIVERY_PARTNER') {
                socket.join(roomNames.delivery(userId));
                logDeliverySocket('Auto-joined delivery room on connect', {
                    socketId: socket.id,
                    deliveryPartnerId: String(userId),
                    room: roomNames.delivery(userId),
                });
            }
        }

        socket.on('join-admin-orders', () => {
            socket.join('admin_room');
            socket.join('admin:broadcast');
            logger.info(`Socket ${socket.id} joined admin_room & admin:broadcast via join-admin-orders`);
        });

        socket.on('join-admin', () => {
            socket.join('admin_room');
            socket.join('admin:broadcast');
            logger.info(`Socket ${socket.id} joined admin_room & admin:broadcast via join-admin`);
        });

        // Explicit join (used by existing restaurant client hook).
        socket.on('join-restaurant', (restaurantId) => {
            if (socket.user?.role !== 'RESTAURANT') return;
            const resIdStr = resolveRoomOwnerId(restaurantId);
            if (!resIdStr) return;
            socket.join(roomNames.restaurant(resIdStr));
            socket.emit('restaurant-room-joined', { room: roomNames.restaurant(resIdStr), restaurantId: resIdStr });
        });

        // Explicit join (used by existing delivery client hook).
        socket.on('join-delivery', (deliveryPartnerId) => {
            if (socket.user?.role !== 'DELIVERY_PARTNER') {
                logDeliverySocket('Rejected join-delivery for non-delivery role', {
                    socketId: socket.id,
                    role: socket.user?.role || 'UNKNOWN',
                    requestedDeliveryPartnerId: String(deliveryPartnerId || ''),
                });
                return;
            }
            // Security: only join your own delivery room.
            if (String(socket.user?.userId) !== String(deliveryPartnerId)) {
                logDeliverySocket('Rejected join-delivery due to user mismatch', {
                    socketId: socket.id,
                    authDeliveryPartnerId: String(socket.user?.userId || ''),
                    requestedDeliveryPartnerId: String(deliveryPartnerId || ''),
                });
                return;
            }
            const room = roomNames.delivery(deliveryPartnerId);
            socket.join(room);
            const roomSize = io?.sockets?.adapter?.rooms?.get(room)?.size || 0;
            logDeliverySocket('Delivery room joined', {
                socketId: socket.id,
                deliveryPartnerId: String(deliveryPartnerId),
                room,
                roomSize,
            });
            socket.emit('delivery-room-joined', { room, deliveryPartnerId: String(deliveryPartnerId) });
        });

        // ─── Live Tracking Events ───────────────────────────────────────

        // Users / restaurants subscribe to an order's real-time tracking room.
        socket.on('join-tracking', (orderId) => {
            if (!orderId) return;
            const role = socket.user?.role;
            if (role !== 'USER' && role !== 'RESTAURANT' && role !== 'DELIVERY_PARTNER') return;
            const room = roomNames.tracking(orderId);
            socket.join(room);
            logger.info(`Socket ${socket.id} (${role}:${userId}) joined tracking room ${room}`);
            socket.emit('tracking-room-joined', { room, orderId: String(orderId) });
        });

        // Delivery partner emits live GPS location for an active order.
        // Broadcasts to the tracking room so users see the bike move in real time.
        socket.on('update-location', async (data) => {
            if (socket.user?.role !== 'DELIVERY_PARTNER') return;
            if (!data || !data.orderId) return;

            const lat = Number(data.lat);
            const lng = Number(data.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
            if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return;

            try {
                const { syncRiderTrackingUpdate } = await import('../modules/food/orders/services/riderTrackingSync.service.js');
                const synced = await syncRiderTrackingUpdate({
                    io,
                    rooms: roomNames,
                    deliveryPartnerId: userId,
                    orderId: data.orderId,
                    userId: data.userId || null,
                    restaurantId: data.restaurantId || null,
                    lat,
                    lng,
                    heading: data.heading,
                    speed: data.speed,
                    accuracy: data.accuracy,
                    status: data.status || 'on_the_way',
                    socketSender: socket,
                });
                if (synced) {
                    logDeliverySocket('Location update received', {
                        socketId: socket.id,
                        deliveryPartnerId: String(userId),
                        orderId: String(data.orderId),
                        lat,
                        lng,
                        status: data.status || 'on_the_way',
                    });
                }
            } catch (err) {
                logger.error(`Socket location update error: ${err.message}`);
            }
        });

        // Leave tracking room on user navigation away.
        socket.on('leave-tracking', (orderId) => {
            if (!orderId) return;
            const room = roomNames.tracking(orderId);
            socket.leave(room);
        });

        // ─── Order Delivery Chat Events ────────────────────────────────
        socket.on('join-order-chat', (orderId) => {
            if (!orderId) return;
            const room = roomNames.orderChat(orderId);
            socket.join(room);
            logger.info(`Socket ${socket.id} (${socket.user?.role}:${socket.user?.userId}) joined order chat room ${room}`);
            socket.emit('order-chat-joined', { room, orderId: String(orderId) });
        });

        socket.on('leave-order-chat', (orderId) => {
            if (!orderId) return;
            const room = roomNames.orderChat(orderId);
            socket.leave(room);
        });

        socket.on('send-order-chat-message', async (data) => {
            if (!data || !data.orderId || !data.text) return;
            try {
                const { sendOrderChatMessage } = await import('../modules/food/orders/services/orderChat.service.js');
                const result = await sendOrderChatMessage({
                    orderId: data.orderId,
                    text: data.text,
                    messageType: data.messageType || 'text',
                    currentUserId: socket.user?.userId,
                    currentRole: socket.user?.role,
                });

                // Emit to order-chat room ONLY (not tracking room — that's for location/status, not chat)
                const room = roomNames.orderChat(data.orderId);
                io.to(room).emit('new-order-chat-message', {
                    orderId: String(data.orderId),
                    message: result.message,
                    conversation: result.conversation,
                });

                // Also notify peer's direct user/delivery room with unread count
                if (result.conversation) {
                  const targetUserRoom = roomNames.user(result.conversation.userId);
                  const targetDeliveryRoom = roomNames.delivery(result.conversation.deliveryPartnerId);

                  const notificationPayload = {
                    orderId: String(data.orderId),
                    message: result.message,
                    senderRole: result.message.senderRole,
                    senderName: result.message.senderRole === 'USER' ? 'Customer' : 'Delivery Partner',
                    text: result.message.text,
                    userUnreadCount: result.conversation.userUnreadCount || 0,
                    partnerUnreadCount: result.conversation.partnerUnreadCount || 0,
                  };

                  socket.to(targetUserRoom).emit('order-chat-notification', notificationPayload);
                  socket.to(targetDeliveryRoom).emit('order-chat-notification', notificationPayload);

                  io.to(targetUserRoom).emit('order-chat-unread-update', {
                    orderId: String(data.orderId),
                    unreadCount: result.conversation.userUnreadCount || 0,
                  });
                  io.to(targetDeliveryRoom).emit('order-chat-unread-update', {
                    orderId: String(data.orderId),
                    unreadCount: result.conversation.partnerUnreadCount || 0,
                  });
                }
            } catch (err) {
                socket.emit('order-chat-error', { message: err.message || 'Failed to send message' });
            }
        });

        socket.on('typing-order-chat', (data) => {
            if (!data || !data.orderId) return;
            const room = roomNames.orderChat(data.orderId);
            socket.to(room).emit('partner-typing-order-chat', {
                orderId: String(data.orderId),
                isTyping: Boolean(data.isTyping),
                senderId: String(socket.user?.userId || ''),
                senderRole: socket.user?.role,
            });
        });

        socket.on('mark-order-chat-read', async (data) => {
            if (!data || !data.orderId) return;
            try {
                const { markOrderMessagesAsRead } = await import('../modules/food/orders/services/orderChat.service.js');
                await markOrderMessagesAsRead({
                    orderId: data.orderId,
                    currentUserId: socket.user?.userId,
                    currentRole: socket.user?.role,
                });

                const room = roomNames.orderChat(data.orderId);
                io.to(room).emit('order-chat-messages-read', {
                    orderId: String(data.orderId),
                    readBy: String(socket.user?.userId || ''),
                });
            } catch (_err) {
                // Silently ignore read status errors
            }
        });

        socket.on('disconnect', () => {
            logger.info(`Socket client disconnected: ${socket.id}`);
            if (role === 'DELIVERY_PARTNER') {
                logDeliverySocket('Delivery socket disconnected', {
                    socketId: socket.id,
                    deliveryPartnerId: String(userId || ''),
                });
            }
        });

        // 🆕 Resync State on Reconnect
        socket.on('resync', async () => {
            try {
                if (role === 'DELIVERY_PARTNER') {
                    logDeliverySocket('Resync requested', {
                        socketId: socket.id,
                        deliveryPartnerId: String(userId || ''),
                    });
                }
                const { resyncState } = await import('../modules/food/orders/services/order.service.js');
                const state = await resyncState(userId, role);
                if (state.activeOrder) {
                    const eventName = role === 'USER' ? 'order_state' : 'active_order';
                    socket.emit(eventName, state.activeOrder);
                    if (role === 'DELIVERY_PARTNER') {
                        logDeliverySocket('Resync emitted active order', {
                            socketId: socket.id,
                            deliveryPartnerId: String(userId || ''),
                            orderId: String(
                                state.activeOrder?.orderId ||
                                state.activeOrder?.orderMongoId ||
                                ''
                            ),
                            eventName,
                        });
                    }

                    // Re-emit OTP if user is in drop phase
                    if (role === 'USER' && state.activeOrder.handoverOtp) {
                        socket.emit('delivery_drop_otp', {
                            orderId: state.activeOrder.orderId,
                            otp: state.activeOrder.handoverOtp,
                            message: 'Share this OTP with your delivery partner.'
                        });
                    }
                }
                socket.emit('resync_complete', { timestamp: Date.now() });
                if (role === 'DELIVERY_PARTNER') {
                    logDeliverySocket('Resync complete', {
                        socketId: socket.id,
                        deliveryPartnerId: String(userId || ''),
                        hasActiveOrder: Boolean(state.activeOrder),
                    });
                }
            } catch (err) {
                logger.error(`Resync failed for ${role}:${userId} — ${err.message}`);
            }
        });
    });

    try {
        const { registerTaxiSocketIntegration } = await import('../modules/taxi/socket/index.js');
        const { restoreScheduledDispatches } = await import('../modules/taxi/services/dispatchService.js');
        registerTaxiSocketIntegration(io);
        restoreScheduledDispatches().catch((err) => {
            logger.error(`Taxi scheduled dispatch restore failed: ${err.message}`);
        });
        logger.info('Taxi Socket.IO handlers registered');
    } catch (err) {
        logger.error(`Taxi Socket.IO integration failed: ${err.message}`);
    }

    logger.info('Socket.IO infrastructure initialized');
    return io;
};

/**
 * Returns the initialized Socket.IO instance.
 * @returns {Server | null}
 */
export const getIO = () => {
    if (!io && socketEmitter) {
        return socketEmitter;
    }
    if (!io) {
        logger.warn('Socket.IO not initialized');
    }
    return io;
};

let socketEmitter = null;

/**
 * API-process side of the standalone socket setup (SOCKET_STANDALONE=true).
 * Returns an emitter exposing io.to(room).emit(...) that publishes through Redis
 * to the Socket.IO server running in Backend/socket.js. Requires a connected Redis client.
 * @param {import('redis').RedisClientType} redisClient
 */
export const initSocketEmitter = async (redisClient) => {
    const { Emitter } = await import('@socket.io/redis-emitter');
    socketEmitter = new Emitter(redisClient);
    logger.info('Socket.IO Redis emitter initialized (standalone socket mode)');
    return socketEmitter;
};

export const rooms = roomNames;
