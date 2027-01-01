import { useEffect, useRef, useState } from 'react';
import { dismissOrderAlertNotifications } from '@food/utils/orderAlertCleanup';
import io from 'socket.io-client';
import { API_BASE_URL, resolveSocketOrigin } from '@food/api/config';
import { restaurantAPI } from '@food/api';
import alertSound from '@food/assets/audio/alert.mp3';
import { toast } from 'sonner';
import { clearModuleAuth } from '@food/utils/auth';
import { dispatchNotificationInboxRefresh } from '@food/hooks/useNotificationInbox';
import { getPushServiceWorkerRegistration } from '@food/utils/firebaseMessaging';
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}

const resolveAudioSource = (source, cacheKey = 'restaurant-alert') => {
  if (!source) return source;
  if (!import.meta.env.DEV) return source;
  const separator = source.includes('?') ? '&' : '?';
  return `${source}${separator}devcache=${cacheKey}`;
}

const supportsBrowserNotifications = () =>
  typeof window !== 'undefined' && typeof Notification !== 'undefined';

const buildRestaurantOrderNotification = (orderData = {}) => {
  const orderId = orderData.orderId || orderData.orderMongoId || 'New';
  const itemCount = Array.isArray(orderData.items) ? orderData.items.length : 0;
  const total = Number(orderData.total || orderData.pricing?.total || 0);

  return {
    title: `New order #${orderId}`,
    body: itemCount > 0
      ? `${itemCount} item${itemCount === 1 ? '' : 's'} - ₹${Math.round(total)}`
      : 'A new order is waiting for review',
    tag: `restaurant-order-${orderId}`,
    data: {
      orderId,
      targetUrl: `/food/restaurant`,
    },
  };
}

const triggerWebViewNativeNotification = async (orderData = {}) => {
  if (typeof window === 'undefined') return false;

  const bridgePayload = {
    title: orderData?.alertTitle || 'New restaurant order',
    body: orderData?.alertBody || `Order #${orderData?.orderId || orderData?.orderMongoId || orderData?.id || ''}`.trim(),
    orderId: orderData?.orderId || orderData?.order_id || '',
    orderMongoId: orderData?.orderMongoId || orderData?.order_mongo_id || '',
    targetUrl: `/food/restaurant`,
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
 * Hook for restaurant to receive real-time order notifications with sound
 * @returns {object} - { newOrder, playSound, isConnected }
 */
export const useRestaurantNotifications = () => {
  const socketRef = useRef(null);
  const [newOrder, setNewOrder] = useState(null);
  const [lastOrderUpdate, setLastOrderUpdate] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const audioRef = useRef(null);
  const activeOrderRef = useRef(null);
  const alertLoopTimerRef = useRef(null);
  const alertLoopMaxTimerRef = useRef(null);
  const alertLoopStartedAtRef = useRef(0);
  const userInteractedRef = useRef(false); // Track user interaction for autoplay policy
  const audioUnlockAttemptedRef = useRef(false);
  const [restaurantId, setRestaurantId] = useState(null);
  const lastConnectErrorLogRef = useRef(0);
  const lastAlertAtByOrderRef = useRef(new Map());
  const lastBrowserNotificationAtByOrderRef = useRef(new Map());
  const alertedOrderIdsRef = useRef(new Set()); // Permanent set of order IDs alerted in this session
  const isFirstPollRef = useRef(true);
  const CONNECT_ERROR_LOG_THROTTLE_MS = 10000;
  const ALERT_LOOP_INTERVAL_MS = 4500;
  const ALERT_LOOP_MAX_MS = 120000;
  const BROWSER_NOTIFICATION_DEDUPE_MS = 20000;
  const NOTIFICATION_PERMISSION_ASKED_KEY = 'restaurant_notification_permission_asked';

  const getOrderAlertKey = (orderData = {}) => {
    const base = String(
      orderData?.orderMongoId ||
      orderData?.order_mongo_id ||
      orderData?.orderId ||
      orderData?.order_id ||
      orderData?._id ||
      orderData?.id ||
      ''
    ).trim();
    // A customer-modified order (after unavailable items) needs the store's attention again: give each decision
    // version its own key so it rings/pops up once more instead of being treated as already alerted.
    if (base && orderData?.fulfilment?.state === 'resolved') return `${base}:fv${orderData.fulfilment.version || 1}`;
    return base;
  };

  const shouldProcessOrderAlert = (orderData = {}) => {
    const key = getOrderAlertKey(orderData);
    // IMPORTANT: If there is no order ID, this is NOT a new order alert (e.g. a status update
    // broadcast, admin notification, or delivery event). Never ring for unidentified payloads.
    if (!key) return false;
    if (alertedOrderIdsRef.current.has(key)) {
      return false; // Order has already been alerted; do NOT ring again for this order!
    }
    alertedOrderIdsRef.current.add(key);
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

  const showBackgroundOrderNotification = async (orderData) => {
    if (!shouldShowBrowserNotification(orderData)) {
      return;
    }

    if (!supportsBrowserNotifications() || Notification.permission !== 'granted') {
      return;
    }

    const notificationOptions = buildRestaurantOrderNotification(orderData);

    try {
      if ('serviceWorker' in navigator) {
        const registration = await getPushServiceWorkerRegistration();
        if (registration) {
          await registration.showNotification(notificationOptions.title, {
            body: notificationOptions.body,
            tag: notificationOptions.tag,
            renotify: true,
            requireInteraction: true,
            silent: false,
            vibrate: [500, 200, 500, 200, 500, 200, 500],
            icon: '/eqosy-store-logo.png',
            data: notificationOptions.data,
          });
          return;
        }
      }

      const notif = new Notification(notificationOptions.title, {
        body: notificationOptions.body,
        tag: notificationOptions.tag,
        requireInteraction: true,
        silent: false,
        icon: '/eqosy-store-logo.png',
        data: notificationOptions.data,
      });
      notif.onclick = (event) => {
        event.preventDefault();
        window.focus();
        const target = notificationOptions.data?.targetUrl || '/food/restaurant';
        window.location.href = target;
      };
    } catch (error) {
      debugWarn('Error showing background restaurant notification:', error);
    }
  };

  const stopAlertLoop = () => {
    if (alertLoopTimerRef.current) {
      clearInterval(alertLoopTimerRef.current);
      alertLoopTimerRef.current = null;
    }
    if (alertLoopMaxTimerRef.current) {
      clearTimeout(alertLoopMaxTimerRef.current);
      alertLoopMaxTimerRef.current = null;
    }
    alertLoopStartedAtRef.current = 0;
    if (audioRef.current) {
      try {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
      } catch (_) {}
    }
  };

  const startAlertLoop = (maxDurationMs = ALERT_LOOP_MAX_MS) => {
    stopAlertLoop();
    alertLoopStartedAtRef.current = Date.now();
    const maxMs = Number(maxDurationMs) || ALERT_LOOP_MAX_MS;

    alertLoopTimerRef.current = setInterval(() => {
      const elapsed = Date.now() - alertLoopStartedAtRef.current;
      if (elapsed >= maxMs || !activeOrderRef.current) {
        stopAlertLoop();
        return;
      }

      // Keep re-alerting while order is pending and tab is backgrounded / lockscreen.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        playNotificationSound(activeOrderRef.current);
        showBackgroundOrderNotification(activeOrderRef.current);
      }
    }, ALERT_LOOP_INTERVAL_MS);

    alertLoopMaxTimerRef.current = setTimeout(() => {
      stopAlertLoop();
    }, maxMs);
  };

  const handleIncomingOrderAlert = (orderData) => {
    // GUARD: Never ring for chat-related events
    const rawType = String(orderData?.type || orderData?.data?.type || orderData?.chatType || '').toLowerCase();
    if (
      rawType === 'chat_message' ||
      rawType.includes('chat') ||
      Boolean(orderData?.conversationId) ||
      orderData?.openChat === 'true'
    ) {
      debugLog('[RestaurantNotification] Blocked chat payload from order ring:', orderData);
      return;
    }

    // GUARD: Never ring for rider movement or non-new order status updates
    if (
      rawType.includes('rider_arrived') ||
      rawType.includes('partner_arrived') ||
      rawType.includes('reached_pickup') ||
      rawType.includes('picked_up') ||
      rawType.includes('out_for_delivery') ||
      rawType.includes('reached_drop') ||
      rawType.includes('at_drop') ||
      rawType.includes('delivered') ||
      rawType.includes('order_status_update') ||
      rawType.includes('status_update')
    ) {
      debugLog('[RestaurantNotification] Blocked rider/status payload from order ring:', orderData);
      return;
    }

    // Ensure order belongs strictly to the currently logged in restaurant
    const targetRestaurantId = String(
      orderData?.restaurantId?._id ||
      orderData?.restaurantId ||
      orderData?.restaurant_id ||
      orderData?.restaurant ||
      ''
    ).trim();

    const currentRestaurantId = String(restaurantId || '').trim();

    if (currentRestaurantId && targetRestaurantId && targetRestaurantId !== currentRestaurantId) {
      debugLog(`[RestaurantNotification] Ignored order alert for restaurant ${targetRestaurantId} (current logged in: ${currentRestaurantId})`);
      return;
    }

    const statusStr = String(orderData?.status || orderData?.orderStatus || '').toLowerCase();
    const isDining = rawType.includes('dining') || rawType.includes('table') || rawType.includes('reservation');

    // Never ring for a future scheduled order still on hold (> 20 min before scheduledAt).
    if (!isDining && orderData?.scheduledAt && orderData?.scheduledDispatched !== true) {
      const schedMs = new Date(orderData.scheduledAt).getTime();
      if (Number.isFinite(schedMs) && schedMs - Date.now() > 20 * 60000) {
        return;
      }
    }

    if (isDining) {
      if (statusStr.includes('cancel')) {
        stopAlertLoop();
        activeOrderRef.current = null;
        toast.error(`❌ Table Booking #${orderData?.bookingId || orderData?.orderId || ''} Cancelled by guest`);
        dismissOrderAlertNotifications(orderData);
        return;
      }
      if (!shouldProcessOrderAlert(orderData)) {
        return;
      }
      activeOrderRef.current = orderData || { id: Date.now() };
      playNotificationSound(orderData);
      startAlertLoop(3000);
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        showBackgroundOrderNotification(orderData);
      }
      return;
    }

    // Stop the ring for standard food orders as soon as accepted (confirmed) or progressed
    if (
      statusStr === 'confirmed' ||
      statusStr === 'preparing' ||
      statusStr === 'ready_for_pickup' ||
      statusStr === 'out_for_delivery' ||
      statusStr === 'delivered' ||
      statusStr === 'completed' ||
      statusStr.includes('cancel')
    ) {
      stopAlertLoop();
      activeOrderRef.current = null;
      return;
    }

    if (!shouldProcessOrderAlert(orderData)) {
      return;
    }

    activeOrderRef.current = orderData || { id: Date.now() };
    playNotificationSound(orderData);
    startAlertLoop();

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      showBackgroundOrderNotification(orderData);
    }
  };

  // Get restaurant ID from API
  useEffect(() => {
    const fetchRestaurantId = async () => {
      try {
        const response = await restaurantAPI.getCurrentRestaurant();
        if (response.data?.success && response.data.data?.restaurant) {
          const restaurant = response.data.data.restaurant;
          const id = restaurant._id?.toString() || restaurant.restaurantId;
          setRestaurantId(id);
          // Per-tab marker so foreground FCM pushes meant for another restaurant can be dropped.
          try { sessionStorage.setItem('restaurant_current_id', String(id || '')); } catch { /* ignore */ }
        }
      } catch (error) {
        debugError('Error fetching restaurant:', error);
      }
    };
    fetchRestaurantId();
  }, []);

  // Reliability fallback:
  // Fetch restaurant orders from REST periodically and trigger sound only for NEW unalerted orders.
  useEffect(() => {
    if (!restaurantId) return;

    const ALERT_POLL_MS = 8000;
    let isCancelled = false;

    const pollOrders = async () => {
      if (isCancelled) return;

      try {
        const response = await restaurantAPI.getOrders({ page: 1, limit: 30 });
        const rows =
          response?.data?.data?.orders ||
          response?.data?.data?.data?.orders ||
          [];

        // Only ring for NEW orders that the restaurant has NOT yet reviewed/accepted.
        // "created" = new order awaiting restaurant acceptance.
        // "confirmed" means restaurant already accepted → do NOT ring again.
        const newPendingOrders = (rows || [])
          .filter((o) => String(o?.status || o?.orderStatus || "").toLowerCase() === "created")
          // Waiting for the customer to decide about unavailable items: nothing for the store to accept yet.
          .filter((o) => !['awaiting_customer', 'awaiting_payment', 'applying'].includes(o?.fulfilment?.state))
          .sort((a, b) => {
            const at = a?.updatedAt || a?.createdAt || 0;
            const bt = b?.updatedAt || b?.createdAt || 0;
            return new Date(bt).getTime() - new Date(at).getTime();
          });

        // On first poll: seed the alerted set with ALL pending orders older than 60s
        // so we don't ring for old unactioned orders on page load.
        if (isFirstPollRef.current) {
          isFirstPollRef.current = false;
          const now = Date.now();
          newPendingOrders.forEach((o) => {
            const key = getOrderAlertKey(o);
            const createdAtMs = new Date(o.createdAt || o.updatedAt || 0).getTime();
            const releaseAtMs = o.scheduledAt
              ? Math.max(createdAtMs, new Date(o.scheduledAt).getTime() - 20 * 60000)
              : createdAtMs;
            if (key && now - releaseAtMs > 60000 && o?.fulfilment?.state !== 'resolved') {
              alertedOrderIdsRef.current.add(key);
            }
          });
        }

        if (newPendingOrders.length > 0) {
          // Trigger alerts ONLY for unalerted new pending orders
          const freshOrders = newPendingOrders.filter((o) => {
            const key = getOrderAlertKey(o);
            return key && !alertedOrderIdsRef.current.has(key);
          });
          if (freshOrders.length > 0) {
            setNewOrder(freshOrders[0]);
            freshOrders.slice(0, 5).forEach((o) => handleIncomingOrderAlert(o));
          }
        }
      } catch (error) {
        // Non-blocking: keep polling.
      }
    };

    // Initial poll immediately.
    pollOrders();
    const intervalId = setInterval(pollOrders, ALERT_POLL_MS);

    return () => {
      isCancelled = true;
      clearInterval(intervalId);
    };
  }, [restaurantId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    // 1. Auto request Notification permission if default
    if (supportsBrowserNotifications() && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }

    // 2. Dynamic permission change listener (notifications & geolocation)
    let notifPerm = null;
    let geoPerm = null;

    const setupPermissionListeners = async () => {
      try {
        if (navigator.permissions?.query) {
          try {
            notifPerm = await navigator.permissions.query({ name: 'notifications' });
            notifPerm.onchange = () => {
              if (notifPerm.state === 'granted') {
                toast.success('Notification permission granted!');
                try {
                  const AudioCtx = window.AudioContext || window.webkitAudioContext;
                  if (AudioCtx) {
                    if (!window.__restaurantAudioCtx || window.__restaurantAudioCtx.state === 'closed') {
                      window.__restaurantAudioCtx = new AudioCtx();
                    }
                    if (window.__restaurantAudioCtx.state === 'suspended') {
                      window.__restaurantAudioCtx.resume().catch(() => {});
                    }
                  }
                } catch {}
              }
            };
          } catch {}

          try {
            geoPerm = await navigator.permissions.query({ name: 'geolocation' });
            geoPerm.onchange = () => {
              if (geoPerm.state === 'granted') {
                toast.success('Location permission granted!');
              }
            };
          } catch {}
        }
      } catch {}
    };

    setupPermissionListeners();

    return () => {
      if (notifPerm) notifPerm.onchange = null;
      if (geoPerm) geoPerm.onchange = null;
    };
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState !== 'hidden') return;
      if (!activeOrderRef.current) return;

      playNotificationSound(activeOrderRef.current);
      showBackgroundOrderNotification(activeOrderRef.current);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const playFallbackChime = () => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!window.__restaurantAudioCtx || window.__restaurantAudioCtx.state === 'closed') {
        window.__restaurantAudioCtx = new AudioCtx();
      }
      const ctx = window.__restaurantAudioCtx;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;

      // Soft 3-tone melody chime (E5 -> G#5 -> B5)
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(659.25, now);
      gain1.gain.setValueAtTime(0.25, now);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.4);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.4);

      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(830.61, now + 0.12);
      gain2.gain.setValueAtTime(0.3, now + 0.12);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.65);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(now + 0.12);
      osc2.stop(now + 0.65);

      const osc3 = ctx.createOscillator();
      const gain3 = ctx.createGain();
      osc3.type = 'sine';
      osc3.frequency.setValueAtTime(987.77, now + 0.25);
      gain3.gain.setValueAtTime(0.35, now + 0.25);
      gain3.gain.exponentialRampToValueAtTime(0.001, now + 0.95);
      osc3.connect(gain3);
      gain3.connect(ctx.destination);
      osc3.start(now + 0.25);
      osc3.stop(now + 0.95);
    } catch {}
  };

  const playSoftNotificationSound = () => {
    try {
      playFallbackChime();
    } catch {}

    try {
      if (audioRef.current) {
        audioRef.current.muted = false;
        audioRef.current.volume = 0.85;
        audioRef.current.currentTime = 0;
        const p = audioRef.current.play();
        if (p !== undefined) {
          p.catch(() => {});
        }
        setTimeout(() => {
          try {
            if (audioRef.current) {
              audioRef.current.pause();
              audioRef.current.currentTime = 0;
            }
          } catch {}
        }, 3000);
      } else {
        const audio = new Audio(resolveAudioSource(alertSound));
        audio.volume = 0.85;
        audio.currentTime = 0;
        const p = audio.play();
        if (p !== undefined) {
          p.catch(() => {});
        }
        setTimeout(() => {
          try {
            audio.pause();
            audio.currentTime = 0;
          } catch {}
        }, 3000);
      }
    } catch {}
  };

  useEffect(() => {
    const handleDiningEvent = (event) => {
      const bookingData = event?.detail || event?.data?.booking || event?.data;
      if (bookingData) {
        const isCancelled = String(bookingData.status || '').toLowerCase().includes('cancel') || event?.type === 'restaurant_dining_cancelled';
        const bookingId = bookingData.bookingId || bookingData.id || bookingData._id || 'Dining';
        const orderPayload = {
          ...bookingData,
          orderId: bookingId,
          type: isCancelled ? 'dining_booking_cancelled' : 'dining_booking',
          status: isCancelled ? 'cancelled' : (bookingData.status || 'confirmed'),
          title: isCancelled
            ? `❌ Table Booking Cancelled #${bookingId}`
            : `🍽️ New Table Booking #${bookingId}`,
          guests: bookingData.guests || 1,
          timeSlot: bookingData.timeSlot || '',
          user: bookingData.user || null,
        };

        setNewOrder(orderPayload);
        playSoftNotificationSound();

        if (isCancelled) {
          toast.error(`❌ Table Booking #${bookingId} Cancelled by guest`, { duration: 5000 });
        } else {
          toast.success(`🍽️ New Table Booking #${bookingId}!`, {
            description: `${bookingData.user?.name || 'Guest'} reserved a table for ${bookingData.guests || 1} guest(s) on ${bookingData.timeSlot || ''}.`,
            duration: 6000
          });
        }

        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          showBackgroundOrderNotification(orderPayload);
        }
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('restaurant_dining_booked', handleDiningEvent);
      window.addEventListener('restaurant_dining_cancelled', handleDiningEvent);
      window.addEventListener('storage', handleDiningEvent);
    }

    let channel = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('eqosy_dining_notifications');
        channel.onmessage = (msg) => {
          if (msg.data?.type === 'new_dining_booking' || msg.data?.type === 'dining_booking_cancelled') {
            handleDiningEvent({ detail: msg.data.booking, type: msg.data.type });
          }
        };
      } catch {}
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('restaurant_dining_booked', handleDiningEvent);
        window.removeEventListener('restaurant_dining_cancelled', handleDiningEvent);
        window.removeEventListener('storage', handleDiningEvent);
      }
      if (channel) channel.close();
    };
  }, [restaurantId]);

  useEffect(() => {
    if (!restaurantId) {
      debugLog('? Waiting for restaurantId...');
      return;
    }

    const backendUrl = resolveSocketOrigin(API_BASE_URL);
    const socketOrigin = backendUrl;
    const socketUrl = socketOrigin;
    const frontendHostname = typeof window !== 'undefined' ? window.location.hostname : '';
    const isLocalhost =
      frontendHostname === 'localhost' ||
      frontendHostname === '127.0.0.1' ||
      frontendHostname === '';
    const isProductionBuild = Boolean(import.meta.env.MODE === 'production' || import.meta.env.PROD);
    const isProductionDeployment =
      !isLocalhost &&
      typeof window !== 'undefined' &&
      (window.location.protocol === 'https:' ||
        (frontendHostname.includes('.') &&
          !frontendHostname.startsWith('192.168.') &&
          !frontendHostname.startsWith('10.')));
    
    // Validate socket URL format
    try {
      const urlTest = new URL(socketUrl); // This will throw if URL is invalid
      // Additional validation: ensure non-local deployments do not target localhost sockets
      if (!isLocalhost && (isProductionBuild || isProductionDeployment) && (urlTest.hostname === 'localhost' || urlTest.hostname === '127.0.0.1')) {
        debugError('? CRITICAL: Socket URL contains localhost in production!');
        debugError('?? Socket URL:', socketUrl);
        debugError('?? This should have been caught earlier, but blocking anyway');
        setIsConnected(false);
        return;
      }
    } catch (urlError) {
      debugError('? CRITICAL: Invalid Socket.IO URL:', socketUrl);
      debugError('?? URL validation error:', urlError.message);
      debugError('?? Backend URL:', backendUrl);
      debugError('?? API_BASE_URL:', API_BASE_URL);
      setIsConnected(false);
      return; // Don't try to connect with invalid URL
    }
    
    debugLog('?? Attempting to connect to Socket.IO:', socketUrl);
    debugLog('?? Backend URL:', backendUrl);
    debugLog('?? API_BASE_URL:', API_BASE_URL);
    debugLog('?? Restaurant ID:', restaurantId);
    debugLog('?? Environment:', import.meta.env.MODE);
    debugLog('?? Is Production Build:', isProductionBuild);
    debugLog('?? Is Production Deployment:', isProductionDeployment);

    // Initialize socket connection (default namespace)
    // Use polling only to avoid repeated "WebSocket connection failed" when backend is down
    socketRef.current = io(socketUrl, {
      path: '/socket.io/',
      transports: ['polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      reconnectionAttempts: Infinity,
      timeout: 20000,
      forceNew: false,
      autoConnect: true,
      auth: (cb) => cb({
        token: localStorage.getItem('restaurant_accessToken') || localStorage.getItem('accessToken')
      })
    });

    socketRef.current.on('connect', () => {
      debugLog('? Restaurant Socket connected, restaurantId:', restaurantId);
      debugLog('? Socket ID:', socketRef.current.id);
      debugLog('? Socket URL:', socketUrl);
      setIsConnected(true);
      
      // Join restaurant room immediately after connection with retry
      if (restaurantId) {
        const joinRoom = () => {
          debugLog('?? Joining restaurant room with ID:', restaurantId);
          socketRef.current.emit('join-restaurant', restaurantId);
          
          // Retry join after 2 seconds if no confirmation received
          setTimeout(() => {
            if (socketRef.current?.connected) {
              debugLog('?? Retrying restaurant room join...');
              socketRef.current.emit('join-restaurant', restaurantId);
            }
          }, 2000);
        };
        
        joinRoom();
      } else {
        debugWarn('?? Cannot join restaurant room: restaurantId is missing');
      }
    });

    // Listen for room join confirmation
    socketRef.current.on('restaurant-room-joined', (data) => {
      debugLog('? Restaurant room joined successfully:', data);
      debugLog('? Room:', data?.room);
      debugLog('? Restaurant ID in room:', data?.restaurantId);
    });

    // Listen for connection errors (throttle logs to avoid console spam on reconnect loops)
    socketRef.current.on('connect_error', (error) => {
      const now = Date.now();
      const shouldLog = now - lastConnectErrorLogRef.current >= CONNECT_ERROR_LOG_THROTTLE_MS;
      if (shouldLog) {
        lastConnectErrorLogRef.current = now;
        const isTransportError = error.type === 'TransportError' || error.message?.includes('xhr poll error');
        debugWarn(
          'Restaurant Socket:',
          isTransportError
            ? `Cannot reach backend at ${backendUrl}. Ensure the backend is running (e.g. npm run dev in backend).`
            : error.message
        );
        if (!isTransportError) {
          debugWarn('Details:', { type: error.type, socketUrl, backendUrl });
        }
      }
      if (error.message?.includes('CORS') || error.message?.includes('Not allowed')) {
        debugWarn('?? Add frontend URL to CORS_ORIGIN in backend .env');
      }
      setIsConnected(false);
    });

    // Listen for disconnection
    socketRef.current.on('disconnect', (reason) => {
      debugLog('? Restaurant Socket disconnected:', reason);
      setIsConnected(false);
      
      if (reason === 'io server disconnect') {
        // Server disconnected the socket, reconnect manually
        socketRef.current.connect();
      }
    });

    // Listen for reconnection attempts
    socketRef.current.on('reconnect_attempt', (attemptNumber) => {
      debugLog(`?? Reconnection attempt ${attemptNumber}...`);
    });

    // Listen for successful reconnection
    socketRef.current.on('reconnect', (attemptNumber) => {
      debugLog(`? Reconnected after ${attemptNumber} attempts`);
      setIsConnected(true);
      
      // Rejoin restaurant room after reconnection
      if (restaurantId) {
        socketRef.current.emit('join-restaurant', restaurantId);
      }
    });

    // Listen for new order notifications
    socketRef.current.on('new_order', (orderData) => {
      debugLog('🍕 New order received:', orderData);

      // Guard: If restaurantId not yet loaded, skip to avoid false alerts
      // (the restaurantId check inside handleIncomingOrderAlert would be bypassed)
      if (!restaurantId) {
        debugLog('[RestaurantNotification] Skipped new_order — restaurantId not loaded yet');
        return;
      }

      setNewOrder(orderData);
      handleIncomingOrderAlert(orderData);
    });

    // Listen for new dining / table booking notifications
    const handleDiningAlert = (data) => {
      debugLog('🍽️ New dining/table reservation received:', data);
      if (!restaurantId) return;
      setNewOrder(data);
      handleIncomingOrderAlert(data);
    };

    socketRef.current.on('new_dining_order', handleDiningAlert);
    socketRef.current.on('new_reservation', handleDiningAlert);
    socketRef.current.on('dining_booking', handleDiningAlert);
    socketRef.current.on('table_booking', handleDiningAlert);

    // NOTE: This event is only sent to delivery rooms by the backend (auto-dispatch).
    // The restaurant socket should NEVER ring on this event — it's for delivery partners only.
    socketRef.current.on('play_notification_sound', (data) => {
      debugLog('🔊 Sound notification received (unexpected on restaurant socket):', data);
      // CRITICAL GUARD: Never ring the restaurant alert on this event.
      // This event is emitted ONLY to delivery:xxx rooms, never to restaurant:xxx rooms.
      // If somehow received, it means a cross-room leak — always block it.
      debugLog('🚫 Blocked play_notification_sound on restaurant socket (delivery-only event)');
      // Do NOT call handleIncomingOrderAlert here under any circumstances.
    });

    // Listen for order cancellation events
    socketRef.current.on('order_cancelled', (data) => {
      debugLog('❌ Order cancelled event received:', data);
      stopAlertLoop();
      dismissOrderAlertNotifications(data);
      setNewOrder(null);
      activeOrderRef.current = null;
      const displayId = data?.orderId || data?.displayId || data?.order_id || data?.orderMongoId || '';
      const cancelledByAdmin = String(data?.cancelledBy || '').toLowerCase() === 'admin';
      toast.error(
        cancelledByAdmin
          ? `Admin cancelled order #${displayId}${data?.cancellationReason ? ` — ${data.cancellationReason}` : ''}`
          : `User cancelled order #${displayId}`,
      );
      setLastOrderUpdate(data);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('restaurant_order_updated', { detail: data }));
      }
    });


    // Cancellation, penalty, warning and "due soon" alerts are shown without a ring: only a new order rings.
    const handlePenaltyAlert = (data) => {
      const text = data?.message || data?.title || 'You have a new alert';
      toast(data?.title ? `${data.title}: ${text}` : text, { duration: 10000 });
      window.dispatchEvent(new CustomEvent('performance_alert', { detail: data }));
    };
    socketRef.current.on('cancellation_update', handlePenaltyAlert);
    socketRef.current.on('performance_update', handlePenaltyAlert);

    // Listen for order status updates
    socketRef.current.on('order_status_update', (data) => {
      debugLog('Order status update:', data);
      setLastOrderUpdate(data);
      // Check both orderStatus (main) and deliveryState.status (delivery sub-status)
      const statusStr = String(
        data?.orderStatus || data?.status || data?.deliveryState?.status || ''
      ).toLowerCase();
      // Stop the ring for any status beyond 'created'.
      // This covers restaurant-side updates AND delivery partner progression events
      // (reached_pickup, picked_up, reached_drop, delivered) which also emit to restaurant room.
      const shouldStop =
        statusStr === 'confirmed' ||
        statusStr === 'preparing' ||
        statusStr === 'ready_for_pickup' ||
        statusStr === 'ready' ||
        statusStr === 'reached_pickup' ||
        statusStr === 'picked_up' ||
        statusStr === 'out_for_delivery' ||
        statusStr === 'reached_drop' ||
        statusStr === 'at_drop' ||
        statusStr === 'delivered' ||
        statusStr === 'completed' ||
        statusStr.includes('cancel');

      if (shouldStop) {
        stopAlertLoop();
        dismissOrderAlertNotifications(data);
        setNewOrder(null);
        activeOrderRef.current = null;
        if (statusStr.includes('cancel')) {
          const displayId = data?.orderId || data?.displayId || data?.order_id || data?.orderMongoId || '';
          const byAdmin = statusStr.includes('admin') || String(data?.cancelledBy || '').toLowerCase() === 'admin';
          toast.error(byAdmin ? `Admin cancelled order #${displayId}` : `User cancelled order #${displayId}`);
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('restaurant_order_updated', { detail: data }));
      }
    });

    // Customer unreachable: the delivery partner is bringing the food back, OTP is shown on the order card.
    socketRef.current.on('order_return_incoming', (data) => {
      debugLog('Order returning to restaurant:', data);
      toast.info(data?.message || `Order #${data?.orderId || ''} is coming back. Open it to see the return OTP.`, { duration: 10000 });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('restaurant_order_updated', { detail: data }));
      }
    });

    // Banned by the admin while the app is open: log out on the spot, without waiting for the next request.
    socketRef.current.on('account_status_changed', (data) => {
      if (data?.status !== 'banned') return;
      stopAlertLoop();
      socketRef.current?.disconnect();
      clearModuleAuth('restaurant');
      toast.error(data.message, { id: 'account-blocked', duration: 10000 });
      window.dispatchEvent(new CustomEvent('app:auth-stale', { detail: { role: 'restaurant' } }));
    });

    socketRef.current.on('admin_notification', (payload) => {
      debugLog('?? Admin broadcast received:', payload);
      dispatchNotificationInboxRefresh();
    });

    // Load notification sound
    audioRef.current = new Audio(resolveAudioSource(alertSound));
    audioRef.current.preload = 'auto';
    audioRef.current.volume = 1;

    return () => {
      stopAlertLoop();
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, [restaurantId]);

  // Track user interaction for autoplay policy
  useEffect(() => {
    const handleUserInteraction = async () => {
      userInteractedRef.current = true;

      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          if (!window.__restaurantAudioCtx || window.__restaurantAudioCtx.state === 'closed') {
            window.__restaurantAudioCtx = new AudioCtx();
          }
          if (window.__restaurantAudioCtx.state === 'suspended') {
            await window.__restaurantAudioCtx.resume();
          }
        }
      } catch (_) {}

      if (!audioRef.current) {
        audioRef.current = new Audio(resolveAudioSource(alertSound));
        audioRef.current.preload = 'auto';
        audioRef.current.volume = 1;
      }

      if (!audioUnlockAttemptedRef.current && audioRef.current) {
        audioUnlockAttemptedRef.current = true;
        try {
          audioRef.current.muted = true;
          await audioRef.current.play();
          audioRef.current.pause();
          audioRef.current.currentTime = 0;
        } catch (error) {
          audioUnlockAttemptedRef.current = false;
          if (!error.message?.includes('user didn\'t interact') && !error.name?.includes('NotAllowedError')) {
            debugWarn('Error unlocking notification sound:', error);
          }
        } finally {
          // Ensure audio never remains muted after unlock attempts.
          if (audioRef.current) {
            audioRef.current.muted = false;
          }
        }
      }

      if (audioUnlockAttemptedRef.current) {
        document.removeEventListener('click', handleUserInteraction);
        document.removeEventListener('touchstart', handleUserInteraction);
        document.removeEventListener('keydown', handleUserInteraction);
        window.removeEventListener('pointerdown', handleUserInteraction);
      }
    };
    
    // Listen for user interaction until audio unlock actually succeeds
    document.addEventListener('click', handleUserInteraction, { passive: true });
    document.addEventListener('touchstart', handleUserInteraction, { passive: true });
    document.addEventListener('keydown', handleUserInteraction, { passive: true });
    window.addEventListener('pointerdown', handleUserInteraction, { passive: true });
    
    return () => {
      document.removeEventListener('click', handleUserInteraction);
      document.removeEventListener('touchstart', handleUserInteraction);
      document.removeEventListener('keydown', handleUserInteraction);
      window.removeEventListener('pointerdown', handleUserInteraction);
    };
  }, []);

  const playNotificationSound = async (orderData = {}) => {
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

      // Always play soft web audio chime ring tone
      try {
        playFallbackChime();
      } catch (_) {}

      if (audioRef.current) {
        audioRef.current.muted = false;
        audioRef.current.volume = 1;
        audioRef.current.currentTime = 0;
        audioRef.current.play().catch(error => {
          if (error?.name === 'NotAllowedError' || error?.message?.includes('user didn\'t interact')) {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('push-sound-blocked'));
            }
            return;
          }
          debugWarn('Error playing notification sound:', error);
          // Fallback: try one-shot audio instance (more reliable in background tabs on some browsers)
          try {
            const fallbackAudio = new Audio(resolveAudioSource(alertSound, `restaurant-alert-${Date.now()}`));
            fallbackAudio.volume = 1;
            fallbackAudio.play().catch(() => {});
          } catch (fallbackError) {
            debugWarn('Fallback audio playback failed:', fallbackError);
          }
        });
      }
    } catch (error) {
      // Don't log autoplay policy errors
      if (!error.message?.includes('user didn\'t interact') && !error.name?.includes('NotAllowedError')) {
        debugWarn('Error playing sound:', error);
      }
    }
  };

  // Called after accept / reject / items unavailable / closing the popup: also removes the ringing tray notification.
  const clearNewOrder = () => {
    stopAlertLoop();
    dismissOrderAlertNotifications(activeOrderRef.current || newOrder || undefined);
    if (audioRef.current) {
      try {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
      } catch (_) {}
    }
    activeOrderRef.current = null;
    setNewOrder(null);
  };

  return {
    newOrder,
    clearNewOrder,
    isConnected,
    playNotificationSound,
    lastOrderUpdate
  };
};




