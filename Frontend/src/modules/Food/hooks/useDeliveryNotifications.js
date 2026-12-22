import { useEffect, useRef, useState, useCallback } from 'react';
import io from 'socket.io-client';
import { API_BASE_URL, resolveSocketOrigin } from '@food/api/config';
import { deliveryAPI } from '@food/api';
import alertSound from '@food/assets/audio/alert.mp3';
import originalSound from '@food/assets/audio/original.mp3';
import { dispatchNotificationInboxRefresh } from '@food/hooks/useNotificationInbox';
import { toast } from 'sonner';
import { showChatNotification } from '@/shared/utils/chatNotificationSound';
import { dismissOrderAlertNotifications } from '@food/utils/orderAlertCleanup';
import { presentShiftEndAlert } from '@food/utils/shiftEndAlert';

const shouldLogDeliverySocket = () => {
  if (typeof window === 'undefined') return import.meta.env.DEV;
  try {
    return (
      import.meta.env.DEV ||
      window.localStorage.getItem('delivery_socket_debug') === '1' ||
      window.location.search.includes('delivery_socket_debug=1')
    );
  } catch {
    return import.meta.env.DEV;
  }
};

const debugLog = (...args) => {
  if (shouldLogDeliverySocket()) {
    console.log('[DeliverySocket]', ...args);
  }
};
const debugWarn = (...args) => {
  if (shouldLogDeliverySocket()) {
    console.warn('[DeliverySocket]', ...args);
  }
};
const debugError = (...args) => {
  console.error('[DeliverySocket]', ...args);
};

if (typeof window !== 'undefined') {
  debugLog('alertSound URL:', alertSound);
  debugLog('originalSound URL:', originalSound);
}

const resolveAudioSource = (source) => {
  if (!source) return '';
  // Handle ES6 module imports where the URL might be in a 'default' property
  const url = typeof source === 'object' ? (source.default || source) : source;
  return url;
};

const safeReadJson = (key) => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

// ─── Gig Reminder Dismiss Logic ───────────────────────────────────────────────
// Key format: gig_reminder_dismissed_{gigId}_{partnerId}
// Value: ISO timestamp when dismissed
// Once dismissed → ring never fires again for same gig+partner (until key expires)

const GIG_REMINDER_DISMISS_PREFIX = 'gig_reminder_dismissed_';

/**
 * Returns the localStorage key for a gig reminder dismiss record.
 */
const getGigReminderDismissKey = (gigId, partnerId) => {
  if (!gigId) return null;
  return `${GIG_REMINDER_DISMISS_PREFIX}${String(gigId)}_${String(partnerId || 'anon')}`;
};

/**
 * Check if this gig reminder has been dismissed by this partner.
 * Also purges expired (>24h old) dismiss records to prevent localStorage bloat.
 */
const isGigReminderDismissed = (gigId, partnerId) => {
  try {
    const key = getGigReminderDismissKey(gigId, partnerId);
    if (!key) return false;
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const dismissedAt = new Date(raw).getTime();
    if (isNaN(dismissedAt)) {
      localStorage.removeItem(key);
      return false;
    }
    // Auto-expire: dismiss record valid for 24 hours (covers the gig day)
    const TWENTY_FOUR_H = 24 * 60 * 60 * 1000;
    if (Date.now() - dismissedAt > TWENTY_FOUR_H) {
      localStorage.removeItem(key);
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * Mark a gig reminder as dismissed. Ring will never fire again for this gig+partner.
 */
const markGigReminderDismissed = (gigId, partnerId) => {
  try {
    const key = getGigReminderDismissKey(gigId, partnerId);
    if (!key) return;
    localStorage.setItem(key, new Date().toISOString());
    // Also purge any old dismiss keys (keep localStorage clean)
    try {
      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(GIG_REMINDER_DISMISS_PREFIX) && k !== key) {
          const val = localStorage.getItem(k);
          if (val) {
            const ts = new Date(val).getTime();
            if (!isNaN(ts) && Date.now() - ts > 24 * 60 * 60 * 1000) {
              keysToRemove.push(k);
            }
          }
        }
      }
      keysToRemove.forEach(k => localStorage.removeItem(k));
    } catch { /* ignore cleanup errors */ }
  } catch {
    // ignore
  }
};
// ──────────────────────────────────────────────────────────────────────────────

const decodeJwtPayload = (token) => {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = decodeURIComponent(
      atob(base64)
        .split('')
        .map((ch) => `%${(`00${ch.charCodeAt(0).toString(16)}`).slice(-2)}`)
        .join('')
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
};

export const resolveDeliveryPartnerIdFromClient = () => {
  try {
    const storedUser =
      safeReadJson('delivery_user') ||
      safeReadJson('deliveryUser') ||
      safeReadJson('user');

    const nestedCandidate =
      storedUser?.id ||
      storedUser?._id ||
      storedUser?.userId ||
      storedUser?.deliveryId ||
      storedUser?.deliveryPartnerId ||
      storedUser?.user?.id ||
      storedUser?.user?._id ||
      storedUser?.deliveryPartner?.id ||
      storedUser?.deliveryPartner?._id;

    if (nestedCandidate) return String(nestedCandidate);

    const token =
      localStorage.getItem('delivery_accessToken') ||
      localStorage.getItem('accessToken');
    const payload = decodeJwtPayload(token);
    const tokenCandidate =
      payload?.userId ||
      payload?.id ||
      payload?._id ||
      payload?.sub;

    return tokenCandidate ? String(tokenCandidate) : null;
  } catch {
    return null;
  }
};

const supportsBrowserNotifications = () =>
  typeof window !== 'undefined' && typeof Notification !== 'undefined';

const buildDeliveryOrderNotification = (orderData = {}) => {
  const orderId = orderData.orderId || orderData.orderMongoId || orderData.id || 'New';
  const itemCount = Array.isArray(orderData.items) ? orderData.items.length : 0;
  const total = Number(orderData.total || orderData.pricing?.total || orderData.orderTotal || 0);

  return {
    title: `New order #${orderId}`,
    body: itemCount > 0
      ? `${itemCount} item${itemCount === 1 ? '' : 's'} - ₹${total.toFixed(2)}`
      : 'A new order is available to accept',
    tag: `delivery-order-${orderId}`,
    data: {
      orderId,
      targetUrl: '/food/delivery/feed',
      link: '/food/delivery/feed',
      role: 'delivery',
    },
  };
}

const triggerWebViewNativeNotification = async (orderData = {}) => {
  if (typeof window === 'undefined') return false;

  const bridgePayload = {
    title: orderData?.alertTitle || 'New delivery order',
    body: orderData?.alertBody || `Order #${orderData?.orderId || orderData?.orderMongoId || orderData?.id || ''}`.trim(),
    orderId: orderData?.orderId || orderData?.order_id || '',
    orderMongoId: orderData?.orderMongoId || orderData?.order_mongo_id || '',
    targetUrl: '/delivery',
  };

  try {
    if (
      window.flutter_inappwebview &&
      typeof window.flutter_inappwebview.callHandler === 'function'
    ) {
      const handlerNames = [
        'playNotificationSound',
        'triggerNotificationFeedback',
        'onPushNotification',
      ];

      for (const handlerName of handlerNames) {
        try {
          await window.flutter_inappwebview.callHandler(handlerName, bridgePayload);
          return true;
        } catch {
          // Try next handler name.
        }
      }
    }
  } catch {
    // Ignore bridge failures and fall back to browser/web audio.
  }

  return false;
}


/**
 * Join socket tracking rooms for a given order so this delivery partner
 * receives real-time location/status updates for that order.
 *
 * @param {Socket|null} socket - Active socket.io client instance
 * @param {string|object} orderOrId - Order object (with _id / orderId) or a plain ID string
 * @param {Set<string>} joinedRooms - Ref.current Set that tracks rooms already joined
 * @param {string[]} extraIds - Additional room IDs to join (e.g. restaurantId, userId)
 * @returns {string[]} Array of room names that were joined in this call
 */
const joinOrderTrackingRooms = (socket, orderOrId, joinedRooms, extraIds = []) => {
  if (!socket || !socket.connected) return [];

  const resolveId = (v) => String(v || '').trim();

  const orderId = resolveId(
    typeof orderOrId === 'object'
      ? (orderOrId?.orderId || orderOrId?._id || orderOrId?.id)
      : orderOrId,
  );

  const candidates = [
    orderId && `order-tracking-${orderId}`,
    orderId && `order-${orderId}`,
    ...extraIds.map((id) => resolveId(id) && `order-tracking-${resolveId(id)}`),
  ].filter(Boolean);

  const joined = [];
  for (const room of candidates) {
    if (!joinedRooms.has(room)) {
      socket.emit('join-order-tracking', { room, orderId });
      joinedRooms.add(room);
      joined.push(room);
    }
  }
  return joined;
};

/**
 * Leave all socket tracking rooms that have been joined and clear the Set.
 *
 * @param {Socket|null} socket - Active socket.io client instance
 * @param {Set<string>} joinedRooms - Ref.current Set that tracks rooms already joined
 */
const leaveAllOrderTrackingRooms = (socket, joinedRooms) => {
  if (!joinedRooms || joinedRooms.size === 0) return;
  if (socket && socket.connected) {
    for (const room of joinedRooms) {
      socket.emit('leave-order-tracking', { room });
    }
  }
  joinedRooms.clear();
};

export const useDeliveryNotifications = (options = {}) => {
  // CRITICAL: All hooks must be called unconditionally and in the same order every render
  // Order: useRef -> useState -> useEffect -> useCallback

  // Step 1: All refs first (unconditional)
  const isOnlineOption = options?.isOnline;
  const isOnlineRef = useRef(isOnlineOption !== undefined ? Boolean(isOnlineOption) : true);
  isOnlineRef.current = isOnlineOption !== undefined ? Boolean(isOnlineOption) : true;

  const socketRef = useRef(null);
  const audioRef = useRef(null);
  const audioUnlockAttemptedRef = useRef(false);
  const activeOrderRef = useRef(null);
  const alertLoopTimerRef = useRef(null);
  const alertLoopStartedAtRef = useRef(0);
  const userInteractedRef = useRef(false);
  const lastAlertAtByOrderRef = useRef(new Map());
  const lastBrowserNotificationAtByOrderRef = useRef(new Map());

  // Step 2: All state hooks (unconditional)
  const [newOrder, setNewOrder] = useState(null);
  const newOrderRef = useRef(null);
  newOrderRef.current = newOrder;
  const [orderReady, setOrderReady] = useState(null);
  const [orderStatusUpdate, setOrderStatusUpdate] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const [deliveryPartnerId, setDeliveryPartnerId] = useState(null);
  const joinedDeliveryRoomRef = useRef(null);
  const joinedTrackingRoomsRef = useRef(new Set());
  // Offers that arrived while another offer was still on screen / pending. Shown (and rung) one after another.
  const pendingOrderQueueRef = useRef([]);
  const ALERT_LOOP_INTERVAL_MS = 4500;
  const ALERT_LOOP_MAX_MS = 120000;
  const ALERT_DEDUPE_MS = 15000;
  const BROWSER_NOTIFICATION_DEDUPE_MS = 20000;
  const NOTIFICATION_PERMISSION_ASKED_KEY = 'delivery_notification_permission_asked';

  // Step 3: All callbacks before effects (unconditional)
  const getOrderAlertKey = (orderData = {}) => (
    String(
      orderData?.orderMongoId ||
      orderData?.order_mongo_id ||
      orderData?.orderId ||
      orderData?.order_id ||
      orderData?._id ||
      orderData?.id ||
      ''
    ).trim()
  );

  const shouldProcessOrderAlert = (orderData = {}) => {
    const key = getOrderAlertKey(orderData);
    if (!key) return true;
    if (orderData?.forceAlert || orderData?.forceRebroadcast || orderData?.isHandover || orderData?.dispatchStatus === 'unassigned') {
      lastAlertAtByOrderRef.current.set(key, Date.now());
      return true;
    }
    const now = Date.now();
    const last = lastAlertAtByOrderRef.current.get(key) || 0;
    if (now - last < ALERT_DEDUPE_MS) return false;
    lastAlertAtByOrderRef.current.set(key, now);
    return true;
  };

  const shouldShowBrowserNotification = (orderData = {}) => {
    const key = getOrderAlertKey(orderData);
    if (!key) return true;
    const now = Date.now();
    const last = lastBrowserNotificationAtByOrderRef.current.get(key) || 0;
    if (now - last < BROWSER_NOTIFICATION_DEDUPE_MS) return false;
    lastBrowserNotificationAtByOrderRef.current.set(key, now);
    return true;
  };

  const stopAlertLoop = useCallback(() => {
    if (alertLoopTimerRef.current) {
      clearInterval(alertLoopTimerRef.current);
      alertLoopTimerRef.current = null;
    }
    alertLoopStartedAtRef.current = 0;
    if (audioRef.current) {
      try {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
      } catch (_) {}
    }
  }, []);

  const startAlertLoop = useCallback((playSoundFn) => {
    stopAlertLoop();
    alertLoopStartedAtRef.current = Date.now();

    alertLoopTimerRef.current = setInterval(() => {
      const elapsed = Date.now() - alertLoopStartedAtRef.current;
      if (elapsed >= ALERT_LOOP_MAX_MS || !activeOrderRef.current) {
        stopAlertLoop();
        return;
      }

      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        playSoundFn(activeOrderRef.current);
      }
    }, ALERT_LOOP_INTERVAL_MS);
  }, [stopAlertLoop]);

  const playNotificationSound = useCallback(async (orderData = {}) => {
    try {
      const usedNativeBridge = await triggerWebViewNativeNotification(orderData);

      if (userInteractedRef.current && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate([200, 100, 200, 100, 300]);
        } catch {
          // Ignore vibration intervention if user activation hasn't occurred yet
        }
      }

      if (usedNativeBridge) {
        return;
      }

      // Get current selected sound preference from localStorage
      const selectedSound = localStorage.getItem('delivery_alert_sound') || 'zomato_tone';
      const soundFile = selectedSound === 'original'
        ? resolveAudioSource(originalSound, 'delivery-original')
        : resolveAudioSource(alertSound, 'delivery-alert');

      // Update audio source if preference changed or initialize if not exists
      if (audioRef.current) {
        const currentSrc = audioRef.current.src;
        const newSrc = soundFile;
        // Check if source needs to be updated
        if (!currentSrc.includes(newSrc.split('/').pop())) {
          audioRef.current.pause();
          audioRef.current.src = newSrc;
          audioRef.current.load();
          debugLog('?? Audio source updated to:', selectedSound === 'original' ? 'Original' : 'Eqosy Tone');
        }
      } else {
        // Initialize audio if not exists
        audioRef.current = new Audio();
        audioRef.current.src = soundFile;
        audioRef.current.preload = 'metadata';
        audioRef.current.volume = 0.9;
        audioRef.current.load();
        debugLog('?? Audio initialized with:', selectedSound === 'original' ? 'Original' : 'Eqosy Tone', 'Source:', soundFile);
      }

      if (audioRef.current) {
        audioRef.current.muted = false;
        audioRef.current.volume = 0.9;
        audioRef.current.currentTime = 0;
        audioRef.current.play().catch(error => {
          // On strict autoplay environments, we still keep vibration/native bridge path active.
          if (!error.message?.includes('user didn\'t interact') && !error.name?.includes('NotAllowedError')) {
            debugWarn('Error playing notification sound:', error);
          }
        });
      }
    } catch (error) {
      // Don't log autoplay policy errors
      if (!error.message?.includes('user didn\'t interact') && !error.name?.includes('NotAllowedError')) {
        debugWarn('Error playing sound:', error);
      }
    }
  }, []);

  const showBackgroundOrderNotification = useCallback(async (orderData = {}) => {
    if (!shouldShowBrowserNotification(orderData)) {
      return;
    }

    if (!supportsBrowserNotifications() || Notification.permission !== 'granted') {
      return;
    }

    const notificationOptions = buildDeliveryOrderNotification(orderData);

    try {
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          await registration.showNotification(notificationOptions.title, {
            body: notificationOptions.body,
            tag: notificationOptions.tag,
            renotify: true,
            requireInteraction: true,
            silent: false,
            vibrate: [200, 100, 200, 100, 300],
            icon: '/eqosy-delivery-logo.png',
            data: notificationOptions.data,
          });
          return;
        }
      }

      new Notification(notificationOptions.title, {
        body: notificationOptions.body,
        tag: notificationOptions.tag,
        requireInteraction: true,
        silent: false,
        icon: '/eqosy-delivery-logo.png',
        data: notificationOptions.data,
      });
    } catch (error) {
      debugWarn('Error showing background delivery notification:', error);
    }
  }, []);

  // Show an incoming offer. If another offer is already pending, queue it instead of overwriting it.
  const presentIncomingOrder = useCallback((orderData) => {
    const key = getOrderAlertKey(orderData);
    const current = newOrderRef.current;
    if (!current || current.isClaimedByOther || (key && key === getOrderAlertKey(current))) {
      newOrderRef.current = orderData;
      setNewOrder(orderData);
      return;
    }
    const queue = pendingOrderQueueRef.current;
    const idx = key ? queue.findIndex((o) => getOrderAlertKey(o) === key) : -1;
    if (idx >= 0) queue[idx] = orderData;
    else queue.push(orderData);
  }, []);

  // Move on to the next queued offer (if any) and ring for it.
  const showNextQueuedOrder = useCallback(() => {
    const next = pendingOrderQueueRef.current.shift() || null;
    newOrderRef.current = next;
    setNewOrder(next);
    if (next) {
      activeOrderRef.current = next;
      playNotificationSound(next);
      startAlertLoop(playNotificationSound);
    }
    return next;
  }, [playNotificationSound, startAlertLoop]);

  // An order is gone (cancelled / taken / reassigned): drop it from the queue, and advance if it was the one on screen.
  const dropOrderAndAdvance = useCallback((data = {}) => {
    dismissOrderAlertNotifications(data);
    const key = getOrderAlertKey(data);
    if (key) {
      const before = pendingOrderQueueRef.current.length;
      pendingOrderQueueRef.current = pendingOrderQueueRef.current.filter((o) => getOrderAlertKey(o) !== key);
      const cur = newOrderRef.current;
      if (cur && getOrderAlertKey(cur) !== key && pendingOrderQueueRef.current.length !== before) return;
    }
    stopAlertLoop();
    activeOrderRef.current = null;
    showNextQueuedOrder();
  }, [stopAlertLoop, showNextQueuedOrder]);

  // Helper: only real incoming delivery order offers/assignments may trigger the ring alarm.
  const isIncomingOrderOfferAlert = useCallback((orderData = {}) => {
    const dataType = String(orderData?.type || orderData?.data?.type || '').toLowerCase();
    const chatType = String(orderData?.chatType || orderData?.data?.chatType || '').toLowerCase();
    if (
      dataType.includes('chat') ||
      chatType.includes('chat') ||
      orderData?.openChat === 'true' ||
      orderData?.conversationId ||
      dataType.includes('gig_reminder') ||
      dataType.includes('auto_offline') ||
      dataType.includes('shift_ended') ||
      dataType.includes('order_ready') ||
      dataType.includes('ready_for_pickup') ||
      dataType.includes('handover') ||
      dataType.includes('return') ||
      dataType.includes('penalty') ||
      dataType.includes('performance') ||
      dataType.includes('due_soon') ||
      dataType.includes('delay') ||
      dataType.includes('cancel') ||
      dataType.includes('ring_stop') ||
      dataType.includes('admin_broadcast') ||
      dataType.includes('wallet')
    ) {
      return false;
    }
    if (String(orderData?.ring || orderData?.data?.ring || '').toLowerCase() === 'false') {
      return false;
    }
    const orderStatus = String(orderData?.orderStatus || orderData?.status || '').toLowerCase();
    if (
      orderStatus.includes('cancel') ||
      ['delivered', 'completed', 'returned_to_restaurant', 'picked_up', 'reached_drop'].includes(orderStatus)
    ) {
      return false;
    }
    // Offers for food that is already ready (late dispatch / reassignment) must still ring;
    // only a "ready" update for an order this rider already accepted stays silent.
    const dispatchStatus = String(orderData?.dispatch?.status || '').toLowerCase();
    if (dispatchStatus === 'accepted' && ['ready', 'ready_for_pickup'].includes(orderStatus)) {
      return false;
    }
    return Boolean(getOrderAlertKey(orderData) || orderData?.codVerification || orderData?.order || orderData?.restaurantName);
  }, []);

  const handleIncomingOrderAlert = useCallback((orderData = {}) => {
    if (!isOnlineRef.current) {
      debugLog('Delivery partner is offline; suppressing incoming order alert sound and notification');
      return;
    }

    const dataType = String(orderData?.type || orderData?.data?.type || '').toLowerCase();
    const chatType = String(orderData?.chatType || orderData?.data?.chatType || '').toLowerCase();
    if (dataType.includes('chat') || chatType.includes('chat') || orderData?.openChat === 'true' || orderData?.conversationId) {
      return;
    }

    const currentPartnerId = String(deliveryPartnerId || '').trim();
    const assignedPartnerId = String(
      orderData?.dispatch?.deliveryPartnerId?._id ||
      orderData?.dispatch?.deliveryPartnerId ||
      orderData?.deliveryPartnerId ||
      ''
    ).trim();

    // If order is assigned/accepted by a different delivery partner, ignore!
    if (currentPartnerId && assignedPartnerId && assignedPartnerId !== currentPartnerId) {
      debugLog(`[DeliveryNotification] Ignored order alert assigned to partner ${assignedPartnerId} (current partner: ${currentPartnerId})`);
      return;
    }

    const dispatchStatus = String(orderData?.dispatch?.status || '').toLowerCase();
    if (dispatchStatus === 'accepted' && assignedPartnerId !== currentPartnerId) {
      return;
    }

    // SPECIAL CASE: Gig Reminders are shown silently — NEVER ring or enter alarm loop.
    if (dataType.includes('gig_reminder')) {
      const gigId = orderData?.data?.bookingId || orderData?.data?.gigId || orderData?.gigId || '';
      if (gigId && isGigReminderDismissed(gigId, currentPartnerId)) {
        return;
      }

      const notifMessage = orderData?.message || orderData?.title || orderData?.body || 'Your shift starts soon. Please log in and go online!';

      toast.info(notifMessage, {
        duration: 15000,
        action: {
          label: 'Dismiss',
          onClick: () => {
            if (gigId) {
              markGigReminderDismissed(gigId, currentPartnerId);
            }
            toast.dismiss();
          },
        },
      });

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('gigReminderReceived', {
            detail: {
              gigId,
              partnerId: currentPartnerId,
              title: orderData?.title || '⏰ Shift Reminder',
              message: notifMessage,
              onDismiss: () => {
                if (gigId) markGigReminderDismissed(gigId, currentPartnerId);
              },
            },
          })
        );
      }
      return;
    }

    if (!isIncomingOrderOfferAlert(orderData)) {
      debugLog('Suppressed ring for non-order notification:', dataType || orderData);
      return;
    }

    if (!shouldProcessOrderAlert(orderData)) {
      return;
    }

    activeOrderRef.current = orderData;
    playNotificationSound(orderData);
    startAlertLoop(playNotificationSound);

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      showBackgroundOrderNotification(orderData);
    }
  }, [deliveryPartnerId, isIncomingOrderOfferAlert, playNotificationSound, showBackgroundOrderNotification, startAlertLoop]);

  const recoverDeliveryState = useCallback(async () => {
    if (!deliveryPartnerId) return;

    try {
      const [availableResult, currentTripResult] = await Promise.allSettled([
        deliveryAPI.getOrders({ limit: 20, page: 1 }),
        deliveryAPI.getCurrentDelivery(),
      ]);

      // API responds with { data: { activeOrder: <order|null> } }; an empty wrapper is NOT a current trip.
      const currentTripRaw =
        currentTripResult.status === 'fulfilled'
          ? currentTripResult.value?.data?.data?.activeOrder ??
          currentTripResult.value?.data?.data ??
          null
          : null;
      const currentTrip = currentTripRaw && (currentTripRaw._id || currentTripRaw.orderId) ? currentTripRaw : null;

      if (currentTrip) {
        debugLog('Recovered current delivery trip after reconnect/focus:', currentTrip);
        if (newOrderRef.current && getOrderAlertKey(newOrderRef.current) === getOrderAlertKey(currentTrip)) {
          stopAlertLoop();
          activeOrderRef.current = null;
          newOrderRef.current = null;
          setNewOrder(null);
        }
        setOrderStatusUpdate({
          ...currentTrip,
          recoverySource: 'delivery_reconnect',
        });
        return;
      }

      // If partner is offline, never fetch or set incoming available orders
      if (!isOnlineRef.current) {
        debugLog('Delivery partner is offline; skipping available order recovery');
        return;
      }

      const availablePayload =
        availableResult.status === 'fulfilled'
          ? availableResult.value?.data?.data ??
          availableResult.value?.data ??
          {}
          : {};
      const availableOrders = Array.isArray(availablePayload?.data)
        ? availablePayload.data
        : Array.isArray(availablePayload?.docs)
        ? availablePayload.docs
        : Array.isArray(availablePayload?.items)
          ? availablePayload.items
          : Array.isArray(availablePayload)
            ? availablePayload
            : [];

      const isOpenOrder = (order) => {
        const orderStatus = String(order?.orderStatus || '').toLowerCase();
        if (orderStatus === 'pending_cod_verification') {
          const cv = order?.codVerification || {};
          const expiresAt = cv.offerExpiresAt ? new Date(cv.offerExpiresAt).getTime() : NaN;
          return (
            cv.state === 'awaiting_rider' &&
            (!Number.isFinite(expiresAt) || expiresAt > Date.now())
          );
        }
        const dispatchStatus = order?.dispatch?.status;
        return (
          ['unassigned', 'assigned'].includes(dispatchStatus) &&
          ['created', 'confirmed', 'preparing', 'ready_for_pickup', 'ready'].includes(order?.orderStatus)
        );
      };
      // Prefer the order the dispatcher actually offered to this partner (the one the push rang for).
      const isOfferedToMe = (order) =>
        (order?.dispatch?.offeredTo || []).some(
          (o) => String(o?.partnerId) === String(deliveryPartnerId) && o?.action === 'offered'
        );
      const recoverableOrder =
        availableOrders.find((order) => isOpenOrder(order) && isOfferedToMe(order)) ||
        availableOrders.find(isOpenOrder);

      // Gate on the card actually on screen, not activeOrderRef: that ref is set by every alert
      // (sound/push) and only cleared on accept/reject, so a stale earlier offer used to block recovery.
      if (recoverableOrder && !newOrderRef.current) {
        debugLog('Recovered available delivery order after reconnect/focus:', recoverableOrder);
        setNewOrder(recoverableOrder);
        handleIncomingOrderAlert(recoverableOrder);
      }
    } catch (error) {
      debugWarn('Delivery recovery sync failed:', error?.message || error);
    }
  }, [deliveryPartnerId, handleIncomingOrderAlert, stopAlertLoop]);

  const joinDeliveryRoomIfPossible = useCallback(() => {
    if (!socketRef.current?.connected || !deliveryPartnerId) {
      return false;
    }

    if (joinedDeliveryRoomRef.current === deliveryPartnerId) {
      return true;
    }

    debugLog('Joining delivery room', {
      deliveryPartnerId,
      socketId: socketRef.current?.id,
    });
    socketRef.current.emit('join-delivery', deliveryPartnerId);
    joinedDeliveryRoomRef.current = deliveryPartnerId;
    return true;
  }, [deliveryPartnerId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    window.__deliverySocketDebug = {
      enabled: shouldLogDeliverySocket(),
      apiBaseUrl: API_BASE_URL,
      get deliveryPartnerId() {
        return deliveryPartnerId;
      },
      get isConnected() {
        return isConnected;
      },
      get socketId() {
        return socketRef.current?.id || null;
      },
      get socketConnected() {
        return Boolean(socketRef.current?.connected);
      },
      forceReconnect() {
        if (socketRef.current) {
          socketRef.current.connect();
        }
      },
      dump() {
        return {
          enabled: shouldLogDeliverySocket(),
          apiBaseUrl: API_BASE_URL,
          deliveryPartnerId,
          isConnected,
          socketId: socketRef.current?.id || null,
          socketConnected: Boolean(socketRef.current?.connected),
          socketAuthTokenPresent: Boolean(
            localStorage.getItem('delivery_accessToken') || localStorage.getItem('accessToken')
          ),
        };
      },
    };

    return () => {
      if (window.__deliverySocketDebug) {
        delete window.__deliverySocketDebug;
      }
    };
  }, [deliveryPartnerId, isConnected]);

  // Step 4: All effects (unconditional hook calls, conditional logic inside)
  useEffect(() => {
    if (isOnlineOption === false) {
      stopAlertLoop();
      activeOrderRef.current = null;
      pendingOrderQueueRef.current = [];
      setNewOrder(null);
    }
  }, [isOnlineOption, stopAlertLoop]);

  useEffect(() => {
    if (!supportsBrowserNotifications()) return;

    if (Notification.permission !== 'default') return;
    if (localStorage.getItem(NOTIFICATION_PERMISSION_ASKED_KEY) === 'true') return;

    const requestPermissionOnce = async () => {
      localStorage.setItem(NOTIFICATION_PERMISSION_ASKED_KEY, 'true');
      try {
        await Notification.requestPermission();
      } catch (error) {
        debugWarn('Failed to request delivery notification permission:', error);
      }
    };

    const askOnInteraction = () => {
      requestPermissionOnce();
      window.removeEventListener('pointerdown', askOnInteraction);
      window.removeEventListener('keydown', askOnInteraction);
    };

    window.addEventListener('pointerdown', askOnInteraction, { once: true, passive: true });
    window.addEventListener('keydown', askOnInteraction, { once: true });

    return () => {
      window.removeEventListener('pointerdown', askOnInteraction);
      window.removeEventListener('keydown', askOnInteraction);
    };
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState !== 'hidden') return;
      if (!isOnlineRef.current || !activeOrderRef.current || !newOrderRef.current) return;
      if (!isIncomingOrderOfferAlert(activeOrderRef.current)) return;

      playNotificationSound(activeOrderRef.current);
      showBackgroundOrderNotification(activeOrderRef.current);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isIncomingOrderOfferAlert, playNotificationSound, showBackgroundOrderNotification]);

  // Track user interaction for autoplay policy
  useEffect(() => {
    const handleUserInteraction = async () => {
      userInteractedRef.current = true;

      const selectedSound = localStorage.getItem('delivery_alert_sound') || 'zomato_tone';
      const soundFile = selectedSound === 'original'
        ? resolveAudioSource(originalSound, 'delivery-original')
        : resolveAudioSource(alertSound, 'delivery-alert');

      if (!audioRef.current) {
        audioRef.current = new Audio(soundFile);
        audioRef.current.preload = 'metadata';
        audioRef.current.volume = 0.7;
      }

      if (!audioUnlockAttemptedRef.current && audioRef.current) {
        audioUnlockAttemptedRef.current = true;
        try {
          audioRef.current.muted = true;
          // Ensure src is set even if it was just initialized
          if (!audioRef.current.src || audioRef.current.src === window.location.href) {
            const selectedSound = localStorage.getItem('delivery_alert_sound') || 'zomato_tone';
            const soundFile = selectedSound === 'original'
              ? resolveAudioSource(originalSound)
              : resolveAudioSource(alertSound);
            audioRef.current.src = soundFile;
          }
          audioRef.current.load();
          await audioRef.current.play();
          audioRef.current.pause();
          audioRef.current.currentTime = 0;
          debugLog('?? Audio unlocked successfully');
        } catch (error) {
          audioUnlockAttemptedRef.current = false;
          if (!error.message?.includes('user didn\'t interact') && !error.name?.includes('NotAllowedError')) {
            debugWarn('Error unlocking notification audio:', error, 'Audio src:', audioRef.current?.src);
          }
        } finally {
          // Ensure audio never remains muted after unlock attempts.
          if (audioRef.current) {
            audioRef.current.muted = false;
          }
        }
      }

      // Remove listeners after first interaction
      document.removeEventListener('click', handleUserInteraction);
      document.removeEventListener('touchstart', handleUserInteraction);
      document.removeEventListener('keydown', handleUserInteraction);
      window.removeEventListener('pointerdown', handleUserInteraction);
    };

    // Listen for user interaction
    document.addEventListener('click', handleUserInteraction, { once: true });
    document.addEventListener('touchstart', handleUserInteraction, { once: true });
    document.addEventListener('keydown', handleUserInteraction, { once: true });
    window.addEventListener('pointerdown', handleUserInteraction, { once: true, passive: true });

    return () => {
      document.removeEventListener('click', handleUserInteraction);
      document.removeEventListener('touchstart', handleUserInteraction);
      document.removeEventListener('keydown', handleUserInteraction);
      window.removeEventListener('pointerdown', handleUserInteraction);
    };
  }, []);

  // Initialize audio on mount - use selected preference from localStorage
  useEffect(() => {
    // Get selected alert sound preference from localStorage
    const selectedSound = localStorage.getItem('delivery_alert_sound') || 'zomato_tone';
    const soundFile = selectedSound === 'original'
      ? resolveAudioSource(originalSound, 'delivery-original')
      : resolveAudioSource(alertSound, 'delivery-alert');

    if (!audioRef.current) {
      audioRef.current = new Audio(soundFile);
      audioRef.current.preload = 'metadata';
      audioRef.current.volume = 0.7;
      debugLog('?? Audio initialized with:', selectedSound === 'original' ? 'Original' : 'Eqosy Tone');
    } else {
      // Update audio source if preference changed
      const currentSrc = audioRef.current.src;
      const newSrc = soundFile;
      if (!currentSrc.includes(newSrc.split('/').pop())) {
        audioRef.current.pause();
        audioRef.current.src = newSrc;
        audioRef.current.load();
        debugLog('?? Audio updated to:', selectedSound === 'original' ? 'Original' : 'Eqosy Tone');
      }
    }

    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []); // Note: This runs once on mount. To update dynamically, we'd need to listen to storage events

  // Fetch delivery partner ID
  useEffect(() => {
    const fallbackId = resolveDeliveryPartnerIdFromClient();
    if (fallbackId) {
      setDeliveryPartnerId(fallbackId);
      debugLog('? Delivery Partner ID restored from local client auth:', fallbackId);
    }

    const fetchDeliveryPartnerId = async () => {
      try {
        const response = await deliveryAPI.getMe();
        if (response.data?.success && response.data.data) {
          const deliveryPartner = response.data.data.user || response.data.data.deliveryPartner;
          if (deliveryPartner) {
            const id = deliveryPartner.id?.toString() ||
              deliveryPartner._id?.toString() ||
              deliveryPartner.deliveryId;
            if (id) {
              setDeliveryPartnerId(id);
              debugLog('? Delivery Partner ID fetched:', id);
            } else {
              debugWarn('?? Could not extract delivery partner ID from response');
            }
          } else {
            debugWarn('?? No delivery partner data in API response');
          }
        } else {
          debugWarn('?? Could not fetch delivery partner ID from API');
        }
      } catch (error) {
        debugError('Error fetching delivery partner:', error);
      }
    };
    fetchDeliveryPartnerId();
  }, []);

  // Socket connection effect
  useEffect(() => {
    const backendUrl = resolveSocketOrigin(API_BASE_URL);
    const socketUrl = backendUrl;

    debugLog('?? Attempting to connect to Delivery Socket.IO:', socketUrl);
    debugLog('?? Backend URL:', backendUrl);
    debugLog('?? API_BASE_URL:', API_BASE_URL);
    debugLog('?? Delivery Partner ID:', deliveryPartnerId);
    debugLog('?? Environment: (ui-only mode)');

    // Block localhost only in production builds. In dev, localhost is expected.
    if (import.meta.env.PROD && backendUrl.includes('localhost')) {
      debugError('? CRITICAL: Trying to connect Socket.IO to localhost in production!');
      debugError('?? Current socketUrl:', socketUrl);
      debugError('?? Current API_BASE_URL:', API_BASE_URL);
      setIsConnected(false);
      return;
    }

    // Validate backend URL format
    if (!backendUrl || !backendUrl.startsWith('http')) {
      debugError('? CRITICAL: Invalid backend URL format:', backendUrl);
      debugError('?? API_BASE_URL:', API_BASE_URL);
      debugError('?? Expected format: https://your-domain.com or ');
      return; // Don't try to connect with invalid URL
    }

    // Validate socket URL format
    try {
      new URL(socketUrl); // This will throw if URL is invalid
    } catch (urlError) {
      debugError('? CRITICAL: Invalid Socket.IO URL:', socketUrl);
      debugError('?? URL validation error:', urlError.message);
      debugError('?? Backend URL:', backendUrl);
      debugError('?? API_BASE_URL:', API_BASE_URL);
      return; // Don't try to connect with invalid URL
    }

    const token = localStorage.getItem('delivery_accessToken') || localStorage.getItem('accessToken');
    debugLog('Preparing socket auth payload', {
      tokenPresent: Boolean(token),
      deliveryPartnerId,
      socketUrl,
    });

    socketRef.current = io(socketUrl, {
      path: '/socket.io/',
      transports: ['polling', 'websocket'], // Allow both
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      reconnectionAttempts: Infinity,
      timeout: 20000,
      auth: {
        token: token || ""
      },
      query: token ? { token } : undefined,
    });

    debugLog('Socket.IO client created', {
      socketUrl,
      path: '/socket.io/',
      transports: ['polling', 'websocket'],
      tokenPresent: Boolean(token),
      deliveryPartnerId,
    });

    socketRef.current.on('connect', () => {
      debugLog('Socket connected', {
        socketId: socketRef.current?.id,
        deliveryPartnerId,
        transport: socketRef.current?.io?.engine?.transport?.name || 'unknown',
      });
      setIsConnected(true);

      joinedDeliveryRoomRef.current = null;
      if (!joinDeliveryRoomIfPossible()) {
        debugLog('Socket connected before deliveryPartnerId was ready; waiting to join room.');
      }
      debugLog('Requesting resync after connect', {
        deliveryPartnerId,
        socketId: socketRef.current?.id,
      });
      socketRef.current.emit('resync');
      void recoverDeliveryState();
    });

    socketRef.current.on('delivery-room-joined', (data) => {
      debugLog('Delivery room joined successfully', data);
    });

    socketRef.current.on('resync_complete', (data) => {
      debugLog('Resync completed', data);
    });

    socketRef.current.on('connect_error', (error) => {
      debugError('Socket connection error', {
        message: error?.message,
        type: error?.type,
        description: error?.description,
        context: error?.context,
        data: error?.data,
        socketUrl,
        apiBaseUrl: API_BASE_URL,
        deliveryPartnerId,
        tokenPresent: Boolean(token),
        transport: socketRef.current?.io?.engine?.transport?.name || 'unknown',
      });
      setIsConnected(false);
    });

    socketRef.current.on('disconnect', (reason) => {
      debugWarn('Socket disconnected', {
        reason,
        socketId: socketRef.current?.id,
        deliveryPartnerId,
      });
      setIsConnected(false);
      joinedDeliveryRoomRef.current = null;

      if (reason === 'io server disconnect') {
        socketRef.current.connect();
      }
    });

    socketRef.current.on('reconnect_attempt', (attemptNumber) => {
      debugWarn('Reconnection attempt', {
        attemptNumber,
        socketUrl,
        deliveryPartnerId,
      });
    });

    socketRef.current.on('reconnect', (attemptNumber) => {
      debugLog('Socket reconnected', {
        attemptNumber,
        socketId: socketRef.current?.id,
        deliveryPartnerId,
        transport: socketRef.current?.io?.engine?.transport?.name || 'unknown',
      });
      setIsConnected(true);

      joinedDeliveryRoomRef.current = null;
      joinDeliveryRoomIfPossible();
      socketRef.current.emit('resync');
      void recoverDeliveryState();
    });

    socketRef.current.on('new_order', (orderData) => {
      if (!isOnlineRef.current) {
        debugLog('Ignoring new_order because delivery partner is offline');
        return;
      }
      debugLog('New order received via socket', {
        orderId: orderData?.orderId || orderData?.orderMongoId || orderData?._id,
        dispatchStatus: orderData?.dispatch?.status,
      });
      presentIncomingOrder(orderData);
      handleIncomingOrderAlert(orderData);
    });

    // Listen for priority-based order notifications (new_order_available)
    socketRef.current.on('new_order_available', (orderData) => {
      if (!isOnlineRef.current) {
        debugLog('Ignoring new_order_available because delivery partner is offline');
        return;
      }
      debugLog('New order available received via socket', {
        orderId: orderData?.orderId || orderData?.orderMongoId || orderData?._id,
        phase: orderData?.phase || 'unknown',
        dispatchStatus: orderData?.dispatch?.status,
      });
      // Treat it the same as new_order for now - delivery boy can accept it
      presentIncomingOrder(orderData);
      handleIncomingOrderAlert(orderData);
    });

    socketRef.current.on('order_assigned', (orderData) => {
      if (!isOnlineRef.current) {
        debugLog('Ignoring order_assigned because delivery partner is offline');
        return;
      }
      debugLog('Order assigned to partner received via socket', {
        orderId: orderData?.orderId || orderData?.orderMongoId || orderData?._id,
        dispatchStatus: orderData?.dispatch?.status,
      });
      presentIncomingOrder(orderData);
      handleIncomingOrderAlert(orderData);
    });

    socketRef.current.on('play_notification_sound', (data) => {
      if (!isOnlineRef.current) {
        debugLog('Ignoring play_notification_sound because delivery partner is offline');
        return;
      }
      const normalizedData = {
        orderId: data?.orderId || data?.order_id,
        orderMongoId: data?.orderMongoId || data?.order_mongo_id,
        ...data
      };
      if (!isIncomingOrderOfferAlert(normalizedData)) {
        debugLog('Ignoring play_notification_sound for non-order event:', normalizedData?.type || normalizedData?.data?.type);
        return;
      }
      debugLog('play_notification_sound received', {
        orderId: normalizedData?.orderId || normalizedData?.orderMongoId,
      });
      presentIncomingOrder(normalizedData);
      handleIncomingOrderAlert(normalizedData);
    });

    socketRef.current.on('order_ready', (orderData) => {
      debugLog('order_ready received via socket', {
        orderId: orderData?.orderId || orderData?.orderMongoId || orderData?._id,
      });
      setOrderReady(orderData);
    });

    socketRef.current.on('order_status_update', (statusData) => {
      debugLog('?? Delivery order status update received via socket:', statusData);
      setOrderStatusUpdate(statusData || null);
    });

    socketRef.current.on('order_cancelled', (statusData) => {
      debugLog('?? Delivery order cancelled event received via socket:', statusData);
      setOrderStatusUpdate({
        ...(statusData || {}),
        status: 'cancelled'
      });
    });

    socketRef.current.on('delivery:status_changed', (statusData) => {
      debugLog('⚡ delivery:status_changed received via socket:', statusData);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('deliveryStatusChanged', { detail: statusData }));
      }
    });

    socketRef.current.on('availability_status_changed', (data) => {
      debugLog('⚡ availability_status_changed received via socket:', data);
      if (data?.availabilityStatus === 'offline') {
        const reason = data?.reason || '';
        const message = data?.message || 'You have been set to offline.';
        if (data?.shiftEndAlert) {
          // Gig shift ended: one ring with a Stop button, never repeated for the same shift.
          presentShiftEndAlert(data.shiftEndAlert);
        } else {
          toast.info(message);
        }
        // Update local gig store
        import('@food/store/gigStore')
          .then(({ useGigStore }) => useGigStore?.getState?.().goOffline?.())
          .catch(() => {});
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('deliveryStatusChanged', { detail: { availabilityStatus: 'offline', reason, ...data } }));
        }
      }
    });

    socketRef.current.on('emergency_offline_approved', (data) => {
      debugLog('🛑 emergency_offline_approved received via socket:', data);
      toast.info(data?.message || 'Your emergency offline request has been approved by Admin. You are now offline.');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('deliveryStatusChanged', { detail: { availabilityStatus: 'offline', ...data } }));
      }
    });

    socketRef.current.on('order_deleted', (statusData) => {
      debugLog('?? Delivery order deleted event received via socket:', statusData);
      setOrderStatusUpdate({
        ...(statusData || {}),
        status: 'deleted'
      });
    });

    const handleOrderClaimedByOther = (data = {}) => {
      debugLog('?? Order claimed by another partner:', data);
      const claimedId = getOrderAlertKey(data);
      const currentPartnerId = String(deliveryPartnerId || '').trim();
      const claimedByPartnerId = String(data?.claimedBy || '').trim();

      if (claimedByPartnerId && currentPartnerId && claimedByPartnerId === currentPartnerId) {
        return;
      }

      window.dispatchEvent(new CustomEvent('order_claimed_by_other', { detail: data }));

      // A queued (not yet shown) offer taken by someone else just disappears from the queue.
      if (claimedId) {
        pendingOrderQueueRef.current = pendingOrderQueueRef.current.filter(
          (o) => getOrderAlertKey(o) !== claimedId
        );
      }

      if (activeOrderRef.current && getOrderAlertKey(activeOrderRef.current) === claimedId) {
        stopAlertLoop();
        const updated = {
          ...activeOrderRef.current,
          isClaimedByOther: true,
          isAcceptedByOther: true,
          status: 'accepted_by_other',
        };
        activeOrderRef.current = updated;
        setNewOrder(updated);
        toast.info(`Order #${data.orderId || claimedId.slice(-6)} accepted by other driver`);
      }
    };

    socketRef.current.on('order_claimed', handleOrderClaimedByOther);
    socketRef.current.on('order_accepted_by_other', handleOrderClaimedByOther);

    socketRef.current.on('order_reassigned_elsewhere', (data) => {
      debugLog('?? Order reassigned to another partner:', data);
      if (data.orderId === activeOrderRef.current?._id || data.orderId === activeOrderRef.current?.orderId) {
        debugLog('?? Removing reassigned order from local state');
        dropOrderAndAdvance(data);
      } else {
        const rid = String(data?.orderId || '');
        pendingOrderQueueRef.current = pendingOrderQueueRef.current.filter(
          (o) => !rid || getOrderAlertKey(o) !== rid
        );
      }
    });

    socketRef.current.on('order_handover_approved', (data) => {
      debugLog('✅ Order handover approved by Admin:', data);
      stopAlertLoop();
      activeOrderRef.current = null;
      setNewOrder(null);
      try {
        localStorage.setItem('app:isOnline', 'false');
      } catch (_) {}
      toast.success('Handover Approved by Admin. Your status is set to Offline.');
      window.dispatchEvent(new CustomEvent('delivery_handover_approved', { detail: data }));
    });

    socketRef.current.on('order_handover_rejected', (data) => {
      debugLog('❌ Order handover rejected by Admin:', data);
      toast.error(data?.message || 'Handover request was rejected by Admin. Please complete your delivery.');
      window.dispatchEvent(new CustomEvent('delivery_handover_rejected', { detail: data }));
    });

    // Customer unreachable -> return to restaurant: admin decisions
    socketRef.current.on('order_return_approved', (data) => {
      toast.success(data?.message || 'Admin approved. Take the food back to the restaurant.');
      window.dispatchEvent(new CustomEvent('delivery_order_return_update', { detail: data }));
    });

    socketRef.current.on('order_return_rejected', (data) => {
      toast.error(data?.message || 'Admin rejected the return request. Please keep trying to reach the customer.');
      window.dispatchEvent(new CustomEvent('delivery_order_return_update', { detail: data }));
    });


    // Cancellation, penalty, warning and "due soon" alerts are shown without a ring: only a new order rings.
    const handlePenaltyAlert = (data) => {
      const text = data?.message || data?.title || 'You have a new alert';
      toast(data?.title ? `${data.title}: ${text}` : text, { duration: 10000 });
      window.dispatchEvent(new CustomEvent('performance_alert', { detail: data }));
    };
    socketRef.current.on('cancellation_update', handlePenaltyAlert);
    socketRef.current.on('performance_update', handlePenaltyAlert);

    const formatCancelToast = (data = {}) => {
      const displayId = data?.orderId || data?.displayId || data?.order_id || data?.orderMongoId || '';
      const by = String(data?.cancelledBy || '').toLowerCase();
      if (by === 'system') return data?.message || `COD order #${displayId} was cancelled`;
      if (by === 'admin') return `Admin cancelled order #${displayId}`;
      if (by === 'restaurant') return `Restaurant cancelled order #${displayId}`;
      return `User cancelled order #${displayId}`;
    };

    socketRef.current.on('order_cancelled', (data) => {
      debugLog('❌ Order cancelled event received in delivery partner app:', data);
      dropOrderAndAdvance(data);
      const displayId = data?.orderId || data?.displayId || data?.order_id || data?.orderMongoId || '';
      toast.error(formatCancelToast(data), { id: `cancel-${displayId}` });
      window.dispatchEvent(new CustomEvent('delivery_order_cancelled', { detail: data }));
    });

    socketRef.current.on('order_status_update', (data) => {
      const statusStr = String(data?.orderStatus || data?.status || '').toLowerCase();
      if (statusStr.includes('cancel')) {
        dropOrderAndAdvance(data);
        const displayId = data?.orderId || data?.displayId || data?.order_id || data?.orderMongoId || '';
        toast.error(formatCancelToast(data), { id: `cancel-${displayId}` });
      }
      window.dispatchEvent(new CustomEvent('delivery_order_status_updated', { detail: data }));
    });

    socketRef.current.on('order-chat-notification', (payload) => {
      debugLog('💬 Delivery Partner Chat Notification received via socket:', payload);
      const senderName = payload?.senderName || 'Customer';
      const msgText = payload?.text || payload?.message?.text || 'Sent you a message';
      const notifId = payload?.message?._id || `${payload?.orderId}-${Date.now()}`;
      const orderId = payload?.orderId || payload?.message?.orderId;
      const targetUrl = orderId ? `/food/delivery/orders/${orderId}/chat` : '/food/delivery';

      showChatNotification(senderName, msgText, notifId, { targetUrl, orderId });

      window.dispatchEvent(
        new CustomEvent('orderChatNotification', {
          detail: payload
        })
      );
    });

    socketRef.current.on('admin_notification', (payload) => {
      debugLog('Admin broadcast received via socket', payload);
      dispatchNotificationInboxRefresh();

      // ── Gig Reminder special handling ──────────────────────────────────────
      // If this is a gig_reminder notification, check if the partner already
      // dismissed it. If dismissed → silently drop the ring. If not dismissed
      // → play single sound (no loop) and show Dismiss button in toast.
      const notifType = String(payload?.type || payload?.data?.type || '').toLowerCase();
      if (notifType.includes('gig_reminder')) {
        const gigId = payload?.data?.bookingId || payload?.data?.gigId || payload?.gigId || '';
        const currentPartnerId = String(deliveryPartnerId || '').trim();

        if (gigId && isGigReminderDismissed(gigId, currentPartnerId)) {
          // Already dismissed by this partner — drop silently, no ring
          debugLog('[GigReminder] Already dismissed by partner — skipping ring', { gigId, currentPartnerId });
          return;
        }

        // Shift reminders are shown without sound: only a new order rings.

        const notifMessage = payload?.message || payload?.data?.body || payload?.body || 'Aapki gig shift shuru hone wali hai!';

        toast.info(notifMessage, {
          duration: 15000,
          action: {
            label: 'Dismiss',
            onClick: () => {
              if (gigId) {
                markGigReminderDismissed(gigId, currentPartnerId);
              }
              toast.dismiss();
            },
          },
        });

        // Dispatch event so UI can show Dismiss button if mounted
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('gigReminderReceived', {
            detail: {
              gigId,
              partnerId: currentPartnerId,
              title: payload?.title || payload?.data?.title || '🔔 Shift Reminder',
              message: notifMessage,
              onDismiss: () => {
                if (gigId) markGigReminderDismissed(gigId, currentPartnerId);
                debugLog('[GigReminder] Partner dismissed reminder — future rings blocked', { gigId, currentPartnerId });
              }
            }
          }));
        }
        return;
      }
      // ───────────────────────────────────────────────────────────────────────
    });

    // Explicit socket listeners for 30-min and 15-min gig reminders
    const handleGigReminderSocket = (data = {}) => {
      debugLog('⏰ Gig reminder received via socket:', data);
      const gigId = data?.gigId || data?.bookingId || '';
      const currentPartnerId = String(deliveryPartnerId || '').trim();

      if (gigId && isGigReminderDismissed(gigId, currentPartnerId)) {
        debugLog('[GigReminder] Already dismissed — skipping sound');
        return;
      }

      // Shift reminders are shown without sound: only a new order rings.
      const notifMessage = data?.message || data?.title || 'Your shift starts soon. Please go online!';

      toast.info(notifMessage, {
        duration: 15000,
        action: {
          label: 'Dismiss',
          onClick: () => {
            if (gigId) {
              markGigReminderDismissed(gigId, currentPartnerId);
            }
            toast.dismiss();
          },
        },
      });

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('gigReminderReceived', {
            detail: {
              gigId,
              partnerId: currentPartnerId,
              title: data?.title || '⏰ Shift Reminder',
              message: notifMessage,
              onDismiss: () => {
                if (gigId) markGigReminderDismissed(gigId, currentPartnerId);
              },
            },
          })
        );
      }
    };

    socketRef.current.on('gig:reminder_30min', handleGigReminderSocket);
    socketRef.current.on('gig:reminder_15min', handleGigReminderSocket);

    // Auth change/refresh listeners
    const handleAuthChange = () => {
      const newToken = localStorage.getItem('delivery_accessToken') || localStorage.getItem('accessToken');
      if (socketRef.current && newToken) {
        debugLog('?? Auth changed, updating socket token');
        socketRef.current.auth.token = newToken;
        // Only reconnect if not already connecting/connected or if token changed significantly
        if (!socketRef.current.connected) {
          socketRef.current.connect();
        }
      }
    };

    const handleAuthRefreshed = (e) => {
      if (e.detail?.module === 'delivery' && socketRef.current && e.detail.token) {
        debugLog('?? Auth refreshed for delivery, updating socket token');
        socketRef.current.auth.token = e.detail.token;
        if (!socketRef.current.connected) {
          socketRef.current.connect();
        }
      }
    };

    const handleWindowFocus = () => {
      if (!isOnlineRef.current) return;
      void recoverDeliveryState();
    };

    const handleVisibilityChange = () => {
      if (!isOnlineRef.current) return;
      if (document.visibilityState === 'visible') {
        void recoverDeliveryState();
      }
    };

    // Push rang but the socket may have missed new_order (app was backgrounded) — fetch the offer.
    const handlePushReceived = (event) => {
      if (!isOnlineRef.current) return;
      const data = event?.detail?.data || event?.detail || {};
      const type = String(data?.type || '').toLowerCase();
      const isCodOffer = String(data?.codVerification || '').toLowerCase() === 'true';
      if (isCodOffer || type.includes('new_order') || type.includes('order_assign') || type.includes('delivery_assigned') || type.includes('order_ready')) {
        void recoverDeliveryState();
      }
    };

    window.addEventListener('deliveryAuthChanged', handleAuthChange);
    window.addEventListener('delivery-push-received', handlePushReceived);
    window.addEventListener('authRefreshed', handleAuthRefreshed);
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      debugLog('? Cleaning up socket connection...');
      stopAlertLoop();
      joinedDeliveryRoomRef.current = null;
      window.removeEventListener('deliveryAuthChanged', handleAuthChange);
      window.removeEventListener('delivery-push-received', handlePushReceived);
      window.removeEventListener('authRefreshed', handleAuthRefreshed);
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (socketRef.current) {
        socketRef.current.removeAllListeners();
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [deliveryPartnerId, handleIncomingOrderAlert, isIncomingOrderOfferAlert, presentIncomingOrder, dropOrderAndAdvance, joinDeliveryRoomIfPossible, playNotificationSound, recoverDeliveryState, showBackgroundOrderNotification, startAlertLoop, stopAlertLoop]);

  useEffect(() => {
    if (!deliveryPartnerId) {
      debugLog('? Waiting for deliveryPartnerId...');
      return;
    }

    joinDeliveryRoomIfPossible();

    if (socketRef.current?.connected) {
      debugLog('Requesting resync after deliveryPartnerId resolved', {
        deliveryPartnerId,
        socketId: socketRef.current?.id,
      });
      socketRef.current.emit('resync');
      void recoverDeliveryState();
    }
  }, [deliveryPartnerId, joinDeliveryRoomIfPossible, recoverDeliveryState]);

  // Helper functions
  // Called when the rider accepts / passes / dismisses the offer on screen: bring up (and ring for) the next queued one.
  const clearNewOrder = () => {
    stopAlertLoop();
    // The rider accepted / passed this offer: remove its ringing tray notification too.
    dismissOrderAlertNotifications(newOrderRef.current || activeOrderRef.current || undefined);
    activeOrderRef.current = null;
    if (isOnlineRef.current) {
      showNextQueuedOrder();
    } else {
      pendingOrderQueueRef.current = [];
      setNewOrder(null);
    }
  };

  const clearOrderReady = () => {
    setOrderReady(null);
  };

  const clearOrderStatusUpdate = () => {
    setOrderStatusUpdate(null);
  };

  const emitLocation = useCallback((data) => {
    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('update-location', data);
      return true;
    }
    return false;
  }, []);

  const joinTrackingForOrder = useCallback((orderOrId, extraIds = []) => {
    return joinOrderTrackingRooms(
      socketRef.current,
      orderOrId,
      joinedTrackingRoomsRef.current,
      extraIds,
    );
  }, []);

  const leaveAllTrackingRooms = useCallback(() => {
    leaveAllOrderTrackingRooms(socketRef.current, joinedTrackingRoomsRef.current);
  }, []);

  return {
    deliveryPartnerId,
    newOrder,
    clearNewOrder,
    orderReady,
    clearOrderReady,
    orderStatusUpdate,
    clearOrderStatusUpdate,
    isConnected,
    playNotificationSound,
    emitLocation,
    joinTrackingForOrder,
    leaveAllTrackingRooms,
  };
};


