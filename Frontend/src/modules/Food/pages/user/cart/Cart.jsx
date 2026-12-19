import { useState, useEffect, useRef, useMemo, Fragment } from "react"
import { createPortal } from "react-dom"
import { Link, useNavigate } from "react-router-dom"
import { Plus, Minus, ArrowLeft, ChevronRight, Clock, MapPin, Phone, FileText, Utensils, Tag, Percent, Share2, ChevronUp, ChevronDown, X, Check, Settings, CreditCard, Wallet, Building2, Sparkles, Banknote, Zap, CheckCircle2, MessageCircle, Send, Mail, Copy, Pencil, ShieldAlert, AlertCircle } from "lucide-react"
import { motion, AnimatePresence } from "framer-motion"
import confetti from "canvas-confetti"

import AnimatedPage from "@food/components/user/AnimatedPage"
import { Button } from "@food/components/ui/button"
import { useCart } from "@food/context/CartContext"
import { useGroceryMode } from "@food/hooks/useGroceryMode"
import { useProfile } from "@food/context/ProfileContext"
import { useOrders } from "@food/context/OrdersContext"
import { useLocation as useUserLocation } from "@food/hooks/useLocation"
import { useZone } from "@food/hooks/useZone"
import { useLocationSelector } from "@food/components/user/UserLayout"
import api, { orderAPI, restaurantAPI, userAPI, API_ENDPOINTS } from "@food/api"
import { API_BASE_URL } from "@food/api/config"
import { initRazorpayPayment } from "@food/utils/razorpay"
import { toast } from "sonner"
import { getCompanyNameAsync } from "@food/utils/businessSettings"
import { useCompanyName } from "@food/hooks/useCompanyName"
import { determineIsVeg } from "@food/utils/menuItems"
import { getRestaurantAvailabilityStatus } from "@food/utils/restaurantAvailability"
import useAppBackNavigation from "@food/hooks/useAppBackNavigation"
import { CartPageSkeleton } from "@food/components/ui/loading-skeletons"
import { calculateDistance, getOrderDisplayDistance, formatOrderDistance } from "@food/utils/common"
import { getCustomerBillFees } from "@food/utils/groceryPricingDisplay"
import { calculateDistanceInKm, extractCoords } from "@food/utils/geoDistance"
import { isModuleAuthenticated, clearModuleAuth, clearAuthData } from "@food/utils/auth"
import zoopSound from "@food/assets/audio/zomato_sms.mp3"
const debugLog = (...args) => { }
const debugWarn = (...args) => { }
const debugError = (...args) => { }



// Removed hardcoded suggested items - now fetching approved addons from backend
// Coupons will be fetched from backend based on items in cart

/**
 * Format full address string from address object
 * @param {Object} address - Address object with street, additionalDetails, city, state, zipCode, or formattedAddress
 * @returns {String} Formatted address string
 */
const formatFullAddress = (address) => {
  if (!address) return ""

  const looksLikeLatLng = (s) => {
    if (!s) return false
    const v = String(s).trim()
    // Matches "12.34, 56.78" (lat,lng) with optional decimals/spaces
    return /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(v)
  }

  // Priority 1: Use formattedAddress if available (for live location addresses)
  if (address.formattedAddress && address.formattedAddress !== "Select location") {
    // If formattedAddress is still raw coordinates, don't show it as-is.
    // Fall back to composing from city/state/area instead.
    if (!looksLikeLatLng(address.formattedAddress)) {
      return address.formattedAddress
    }
  }

  // Priority 2: Build address from parts
  const addressParts = []
  if (address.street) addressParts.push(address.street)
  if (address.additionalDetails) addressParts.push(address.additionalDetails)
  if (address.city) addressParts.push(address.city)
  if (address.state) addressParts.push(address.state)
  if (address.zipCode) addressParts.push(address.zipCode)

  if (addressParts.length > 0) {
    return addressParts.join(', ')
  }

  // Priority 3: Use address field if available
  if (address.address && address.address !== "Select location") {
    return address.address
  }

  return ""
}

const RUPEE_SYMBOL = "\u20B9"
const CART_RECIPIENT_DETAILS_STORAGE_KEY = "food-cart-recipient-details-v1"

// Id of the customer currently logged in (empty string if unknown).
const getCurrentCustomerId = () => {
  try {
    const u = JSON.parse(window.localStorage.getItem("user_user") || "null")
    return String(u?._id || u?.id || u?.userId || "")
  } catch {
    return ""
  }
}
const CART_ORDER_NOTE_STORAGE_KEY = "food-cart-order-note-v1"
const CART_TIP_PREFERENCE_KEY = "food-cart-tip-preference-v1"
const TIP_PRESET_AMOUNTS = [15, 20, 30]

function CartInner() {
  const companyName = useCompanyName()
  const navigate = useNavigate()
  const goBack = useAppBackNavigation()
  const orderSuccessAudioRef = useRef(null)
  const hasRestoredRecipientRef = useRef(false)
  const hasRestoredNoteRef = useRef(false)

  // Defensive check: Ensure CartProvider is available
  let cartContext;
  try {
    cartContext = useCart();
  } catch (error) {
    debugError('? CartProvider not found. Make sure Cart component is rendered within UserLayout.');
    // Return early with error message
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f5f5f5] dark:bg-[#0a0a0a]">
        <div className="text-center p-8">
          <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-4">Cart Error</h2>
          <p className="text-gray-600 dark:text-gray-400">
            Cart functionality is not available. Please refresh the page.
          </p>
          <button
            onClick={() => navigate('/')}
            className="mt-4 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700"
          >
            Go to Home
          </button>
        </div>
      </div>
    );
  }

  const { cart, updateQuantity, addToCart, getCartCount, clearCart, cleanCartForRestaurant } = cartContext;
  const { getDefaultAddress, getDefaultPaymentMethod, setDefaultAddress, addresses, paymentMethods, userProfile, vegMode } = useProfile()
  const { createOrder, addOrder } = useOrders()
  const { openLocationSelector } = useLocationSelector()
  const { location: currentLocation, loading: currentLocationLoading } = useUserLocation() // Get live location address

  const [showCoupons, setShowCoupons] = useState(false)
  const [showGstModal, setShowGstModal] = useState(false)
  const [showDeliveryFeeModal, setShowDeliveryFeeModal] = useState(false)
  const [showSavingsPopup, setShowSavingsPopup] = useState(null)
  const [showDistanceWarning, setShowDistanceWarning] = useState(false)
  const [distanceWarningResolved, setDistanceWarningResolved] = useState(false)
  const [appliedCoupon, setAppliedCoupon] = useState(null)
  const [couponCode, setCouponCode] = useState("")
  const [manualCouponCode, setManualCouponCode] = useState("")
  // Always start on online payment; COD is an explicit per-order choice.
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState("razorpay")
  const [showPaymentSheet, setShowPaymentSheet] = useState(false)
  const [walletBalance, setWalletBalance] = useState(0)
  const [isLoadingWallet, setIsLoadingWallet] = useState(false)
  const [note, setNote] = useState(() => {
    try {
      if (typeof window === "undefined") return ""
      const raw = window.localStorage.getItem(CART_ORDER_NOTE_STORAGE_KEY)
      if (!raw) return ""
      const stored = JSON.parse(raw)
      return String(stored?.note || "")
    } catch {
      return ""
    }
  })
  const [showNoteInput, setShowNoteInput] = useState(() => {
    try {
      if (typeof window === "undefined") return false
      const raw = window.localStorage.getItem(CART_ORDER_NOTE_STORAGE_KEY)
      if (!raw) return false
      const stored = JSON.parse(raw)
      const storedNote = String(stored?.note || "")
      return Boolean(stored?.showNoteInput) || storedNote.trim().length > 0
    } catch {
      return false
    }
  })
  const [showShareModal, setShowShareModal] = useState(false)
  const [sharePayload, setSharePayload] = useState(null)
  const [isEditingRecipient, setIsEditingRecipient] = useState(false)
  const [recipientDetails, setRecipientDetails] = useState({
    name: "",
    phone: "",
  })
  // "Order for someone else": the receiver's own name/phone + a tracking link we hand back after ordering.
  const [orderForSomeoneElse, setOrderForSomeoneElse] = useState(false)
  const [otherRecipient, setOtherRecipient] = useState({ name: "", phone: "" })
  const [placedShareId, setPlacedShareId] = useState("")
  // Online order that was created but not paid yet, so "Retry payment" reuses it instead of creating a duplicate.
  const pendingOnlineOrderRef = useRef(null)

  const [sendCutlery, setSendCutlery] = useState(true)
  const [isPlacingOrder, setIsPlacingOrder] = useState(false)
  const [showBillDetails, setShowBillDetails] = useState(true)
  const [selectedDeliveryTip, setSelectedDeliveryTip] = useState(0)
  const [saveTipPreference, setSaveTipPreference] = useState(false)
  const [showCustomTipInput, setShowCustomTipInput] = useState(false)
  const [customTipInput, setCustomTipInput] = useState("")
  const [showPlacingOrder, setShowPlacingOrder] = useState(false)
  const [isScheduled, setIsScheduled] = useState(false)
  const [scheduledDate, setScheduledDate] = useState("")
  const [scheduledTime, setScheduledTime] = useState("")
  const [showTimeSlotModal, setShowTimeSlotModal] = useState(false)
  const [pickerMode, setPickerMode] = useState('custom')
  const [customHour, setCustomHour] = useState('03')
  const [customMinute, setCustomMinute] = useState('00')
  const [customPeriod, setCustomPeriod] = useState('PM')
  const hourContainerRef = useRef(null)
  const minuteContainerRef = useRef(null)
  const activeHourRef = useRef(null)
  const activeMinuteRef = useRef(null)
  const activePeriodRef = useRef(null)

  useEffect(() => {
    if (showTimeSlotModal) {
      if (scheduledTime) {
        // Sync tumbler wheel with active scheduledTime
        const [hStr, mStr] = scheduledTime.split(':');
        let h = parseInt(hStr, 10);
        if (!isNaN(h)) {
          const p = h >= 12 ? 'PM' : 'AM';
          const display12 = h % 12 || 12;
          setCustomHour(String(display12).padStart(2, '0'));
          setCustomMinute(String(mStr || '00').padStart(2, '0'));
          setCustomPeriod(p);
        }
      } else {
        // Auto-set default time to +30 minutes from now if no time is set
        const target = new Date(Date.now() + 30 * 60000);
        let h = target.getHours();
        const m = target.getMinutes();
        const p = h >= 12 ? 'PM' : 'AM';
        h = h % 12;
        if (h === 0) h = 12;
        setCustomHour(String(h).padStart(2, '0'));
        setCustomMinute(String(m).padStart(2, '0'));
        setCustomPeriod(p);
      }
    }
  }, [showTimeSlotModal, scheduledTime]);

  useEffect(() => {
    if (showTimeSlotModal && pickerMode === 'custom') {
      const hIdx = Math.max(0, Math.min(11, (parseInt(customHour, 10) || 1) - 1));
      const mIdx = Math.max(0, Math.min(59, parseInt(customMinute, 10) || 0));

      const timer = setTimeout(() => {
        if (hourContainerRef.current) {
          hourContainerRef.current.scrollTo({ top: hIdx * 40, behavior: 'smooth' });
        }
        if (minuteContainerRef.current) {
          minuteContainerRef.current.scrollTo({ top: mIdx * 40, behavior: 'smooth' });
        }
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [showTimeSlotModal, pickerMode]);
  const [orderProgress, setOrderProgress] = useState(0)
  const [showOrderSuccess, setShowOrderSuccess] = useState(false)
  const [placedOrderId, setPlacedOrderId] = useState(null)
  const [selectedAddressId, setSelectedAddressId] = useState(null)
  const [deliveryAddressMode, setDeliveryAddressMode] = useState(() => {
    try {
      if (typeof window === "undefined") return "saved"
      return localStorage.getItem("deliveryAddressMode") || "saved"
    } catch {
      return "saved"
    }
  })

  useEffect(() => {
    const audio = new Audio(zoopSound)
    audio.preload = "auto"
    audio.volume = 0.8
    orderSuccessAudioRef.current = audio

    return () => {
      if (orderSuccessAudioRef.current) {
        orderSuccessAudioRef.current.pause()
        orderSuccessAudioRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!showOrderSuccess || !orderSuccessAudioRef.current) return

    orderSuccessAudioRef.current.currentTime = 0
    orderSuccessAudioRef.current.play().catch((error) => {
      debugWarn("Order success sound blocked by browser:", error?.message || error)
    })
  }, [showOrderSuccess])

  // Restaurant and pricing state
  const [restaurantData, setRestaurantData] = useState(null)
  const [loadingRestaurant, setLoadingRestaurant] = useState(false)
  const [restaurantFetchComplete, setRestaurantFetchComplete] = useState(false)

  // Check if restaurant is offline
  const restaurantAvailability = useMemo(() => {
    if (!restaurantData) return null
    return getRestaurantAvailabilityStatus(restaurantData)
  }, [restaurantData])

  const isRestaurantOffline = useMemo(() => {
    if (!restaurantData) return false
    return !restaurantAvailability?.isOpen
  }, [restaurantData, restaurantAvailability])

  const [openSuggestions, setOpenSuggestions] = useState([])
  const [loadingSuggestions, setLoadingSuggestions] = useState(false)

  const [pricing, setPricing] = useState(null)
  const [loadingPricing, setLoadingPricing] = useState(false)
  const [pricingError, setPricingError] = useState(null)
  const [showPlatformFeeModal, setShowPlatformFeeModal] = useState(false)

  // Addons state
  const [addons, setAddons] = useState([])
  const visibleAddons = vegMode ? addons.filter((addon) => addon.foodType !== 'Non-Veg') : addons
  const [loadingAddons, setLoadingAddons] = useState(false)

  // Coupons state - fetched from backend
  const [availableCoupons, setAvailableCoupons] = useState([])
  const [loadingCoupons, setLoadingCoupons] = useState(false)
  const [userOrderCount, setUserOrderCount] = useState(0)

  const parseLocalScheduledDateTime = (dateStr, timeStr) => {
    if (!dateStr) return null
    const [y, mon, d] = String(dateStr).split('-').map(Number)
    if (!y || !mon || !d) return null
    if (!timeStr) return new Date(y, mon - 1, d, 12, 0, 0, 0)
    const [hh, mm] = String(timeStr).split(':').map(Number)
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null
    const dt = new Date(y, mon - 1, d, hh, mm, 0, 0)
    return Number.isNaN(dt.getTime()) ? null : dt
  }

  const availableTimeSlots = useMemo(() => {
    if (!isScheduled || !scheduledDate || !restaurantData) return []

    try {
      const targetDate = parseLocalScheduledDateTime(scheduledDate) || new Date(scheduledDate)
      const status = getRestaurantAvailabilityStatus(restaurantData, targetDate)

      const parseTimeTo24Hour = (timeStr, defaultHour) => {
        if (!timeStr || typeof timeStr !== 'string') return defaultHour;
        const str = timeStr.trim().toUpperCase();
        const isPM = str.includes('PM');
        const isAM = str.includes('AM');
        const clean = str.replace(/[^\d:]/g, '');
        const parts = clean.split(':');
        let hour = parseInt(parts[0], 10);
        if (isNaN(hour)) return defaultHour;
        if (isPM && hour < 12) hour += 12;
        if (isAM && hour === 12) hour = 0;
        return hour;
      };

      let openingHour = parseTimeTo24Hour(status.openingTime, 8);
      let closingHour = parseTimeTo24Hour(status.closingTime, 23);

      if (closingHour <= openingHour) {
        closingHour += 24 // Handle overnight or late night slots
      }

      const slots = []
      const now = new Date()
      const nowStr = new Date(now.getTime() - (now.getTimezoneOffset() * 60000)).toISOString().split('T')[0]
      const targetStr = scheduledDate
      const isToday = targetStr === nowStr
      const currentHour = now.getHours()
      const currentMin = now.getMinutes()
      const currentTotalMin = currentHour * 60 + currentMin

      for (let h = openingHour; h <= closingHour; h++) {
        const actualHour = h % 24

        for (const m of [0, 30]) {
          const totalSlotMin = h * 60 + m

          // Skip past time slots if today (add 30 min buffer from current time)
          if (isToday && totalSlotMin <= currentTotalMin + 30) continue

          const period = actualHour >= 12 ? 'PM' : 'AM'
          const display12 = actualHour % 12 || 12
          const minuteStr = m === 0 ? '00' : '30'
          const timeString = `${String(actualHour).padStart(2, '0')}:${minuteStr}`
          const displayString = `${display12}:${minuteStr} ${period}`

          slots.push({ value: timeString, label: displayString })
        }
      }

      return slots
    } catch {
      return []
    }
  }, [isScheduled, scheduledDate, restaurantData])

  const getDeliveryTimeValidation = (dateStr, hourStr, minStr, periodStr, restaurantObj) => {
    const now = new Date();
    const todayStr = new Date(now.getTime() - (now.getTimezoneOffset() * 60000)).toISOString().split('T')[0];
    const targetDateStr = dateStr || todayStr;

    let h = parseInt(hourStr, 10);
    if (isNaN(h)) h = 12;
    if (periodStr === 'PM' && h < 12) h += 12;
    if (periodStr === 'AM' && h === 12) h = 0;
    const m = parseInt(minStr, 10) || 0;

    // 1. Absolute Past Timestamp Check: Is selected date & time <= current time + 15 minutes?
    const [y, mon, d] = targetDateStr.split('-').map(Number);
    const selectedDateTime = (y && mon && d) ? new Date(y, mon - 1, d, h, m, 0, 0) : new Date();
    selectedDateTime.setHours(h, m, 0, 0);

    const minAllowedTime = new Date(now.getTime() + 15 * 60000);
    if (selectedDateTime <= minAllowedTime) {
      const isToday = targetDateStr === todayStr;
      return {
        isValid: false,
        isClosed: true,
        reason: 'past',
        message: isToday
          ? 'Selected time is in the past! Choose a time at least 15 mins in future.'
          : 'Selected date and time is in the past! Pick a future time slot.'
      };
    }

    // 2. Restaurant Opening Window Check
    const openingTimeStr = restaurantObj?.openingTime || restaurantObj?.deliveryTimings?.openingTime || '09:00';
    const closingTimeStr = restaurantObj?.closingTime || restaurantObj?.deliveryTimings?.closingTime || '23:00';

    if (restaurantObj) {
      try {
        const status = getRestaurantAvailabilityStatus(restaurantObj, selectedDateTime, { ignoreOperationalStatus: true });

        const formatLabel = (tStr) => {
          if (!tStr) return '';
          const parts = tStr.trim().split(':');
          if (parts.length < 2) return tStr;
          let hr = parseInt(parts[0], 10);
          if (isNaN(hr)) return tStr;
          const p = hr >= 12 ? 'PM' : 'AM';
          const h12 = hr % 12 || 12;
          const min = parts[1].replace(/[^\d]/g, '').slice(0, 2) || '00';
          return `${h12}:${min} ${p}`;
        };

        const openTimeLabel = formatLabel(status.openingTime || openingTimeStr) || '09:00 AM';
        const closeTimeLabel = formatLabel(status.closingTime || closingTimeStr) || '11:00 PM';
        const hoursText = `${openTimeLabel} - ${closeTimeLabel}`;

        if (status.hasWindow && !status.isWithinTimings) {
          return {
            isValid: false,
            isClosed: true,
            reason: 'closed',
            openingTime: openTimeLabel,
            closingTime: closeTimeLabel,
            hoursText,
            message: `Restaurant is CLOSED at this time (Open: ${hoursText})`
          };
        }
      } catch {
        // Fallback
      }
    }

    // Explicit check against 09:00 AM - 11:00 PM standard operating bounds
    const selectedMinFromMidnight = h * 60 + m;
    const parseMin = (tStr, defaultMin) => {
      if (!tStr) return defaultMin;
      const parts = tStr.split(':');
      let hr = parseInt(parts[0], 10);
      let mn = parseInt(parts[1], 10) || 0;
      if (tStr.toUpperCase().includes('PM') && hr < 12) hr += 12;
      if (tStr.toUpperCase().includes('AM') && hr === 12) hr = 0;
      return isNaN(hr) ? defaultMin : hr * 60 + mn;
    };
    const openMin = parseMin(openingTimeStr, 9 * 60);
    const closeMin = parseMin(closingTimeStr, 23 * 60);

    if (openMin < closeMin) {
      if (selectedMinFromMidnight < openMin || selectedMinFromMidnight > closeMin) {
        const openH = Math.floor(openMin / 60);
        const openM = String(openMin % 60).padStart(2, '0');
        const openP = openH >= 12 ? 'PM' : 'AM';
        const openDisplay = `${openH % 12 || 12}:${openM} ${openP}`;

        const closeH = Math.floor(closeMin / 60);
        const closeM = String(closeMin % 60).padStart(2, '0');
        const closeP = closeH >= 12 ? 'PM' : 'AM';
        const closeDisplay = `${closeH % 12 || 12}:${closeM} ${closeP}`;

        const hoursText = `${openDisplay} - ${closeDisplay}`;
        return {
          isValid: false,
          isClosed: true,
          reason: 'closed',
          hoursText,
          message: `Restaurant is CLOSED at this time (Open: ${hoursText})`
        };
      }
    }

    return { isValid: true, isClosed: false, message: '' };
  };

  // Availability check for current custom time selection in modal
  const customTimeAvailability = useMemo(() => {
    return getDeliveryTimeValidation(scheduledDate, customHour, customMinute, customPeriod, restaurantData);
  }, [restaurantData, scheduledDate, customHour, customMinute, customPeriod]);

  // Availability check for currently active scheduled delivery time (outside modal)
  const scheduledTimeAvailability = useMemo(() => {
    if (!isScheduled || !scheduledTime) return { isValid: true, isClosed: false, message: '' };
    const [hStr, mStr] = scheduledTime.split(':');
    let h = parseInt(hStr, 10) || 0;
    const period = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return getDeliveryTimeValidation(scheduledDate, String(h12), mStr || '00', period, restaurantData);
  }, [isScheduled, scheduledTime, scheduledDate, restaurantData])

  // Set default scheduledTime if empty when scheduling is toggled ON
  useEffect(() => {
    if (isScheduled) {
      if (!scheduledTime && availableTimeSlots.length > 0) {
        setScheduledTime(availableTimeSlots[0].value)
      }
    } else {
      setScheduledDate("")
      setScheduledTime("")
    }
  }, [isScheduled, availableTimeSlots, scheduledTime])

  const cartCount = getCartCount()
  const getAddressId = (address) => address?.id || address?._id || null
  const normalizeAddressLabel = (label) => {
    if (!label) return ""
    const value = String(label).trim().toLowerCase()
    if (value === "work" || value === "office") return "office"
    if (value === "home") return "home"
    if (value === "other") return "other"
    return value
  }
  const getDisplayAddressLabel = (label) => {
    const normalized = normalizeAddressLabel(label)
    if (normalized === "office") return "Work"
    if (normalized === "home") return "Home"
    if (normalized === "other") return "Other"
    return label || "Saved address"
  }
  const sanitizeRecipientPhone = (value) => String(value || "").replace(/[^\d+]/g, "").slice(0, 14)
  const savedAddress = getDefaultAddress()
  const selectedAddress = addresses.find((addr) => getAddressId(addr) && getAddressId(addr) === selectedAddressId)

  const currentLocationAddress = useMemo(() => {
    // `LocationSelectorOverlay` updates backend + localStorage, but Cart's live hook might lag.
    // So we fall back to `localStorage.userLocation` when `currentLocation` doesn't have a usable payload yet.
    let locFromStorage = null
    try {
      const storedRaw = localStorage.getItem("userLocation")
      locFromStorage = storedRaw ? JSON.parse(storedRaw) : null
    } catch {
      locFromStorage = null
    }

    // Use the same stored location the Home list uses for restaurant distances. Preferring live GPS here made the
    // bill price a different point (e.g. 3 km) than the 6.5 km shown on the restaurant card.
    const storedHasCoords = Number.isFinite(Number(locFromStorage?.latitude)) && Number.isFinite(Number(locFromStorage?.longitude))
    const loc = storedHasCoords
      ? locFromStorage
      : (currentLocation?.latitude && currentLocation?.longitude ? currentLocation : locFromStorage)
    if (!loc?.latitude || !loc?.longitude) return null

    const formattedAddress = loc?.formattedAddress || loc?.address || ""
    if (!formattedAddress || formattedAddress === "Select location") return null

    return {
      // Backend deliveryAddressSchema expects label in ['Home','Office','Other'].
      label: "Home",
      formattedAddress,
      address: formattedAddress,
      street: loc?.street || loc?.address || loc?.area || "Current Location",
      additionalDetails: loc?.area || "",
      city: loc?.city || loc?.area || "Current City",
      state: loc?.state || loc?.city || "Current State",
      zipCode: loc?.postalCode || loc?.zipCode || "",
      phone: userProfile?.phone || "",
      location: {
        type: "Point",
        coordinates: [loc.longitude, loc.latitude], // [lng, lat]
      },
    }
  }, [
    currentLocation?.latitude,
    currentLocation?.longitude,
    currentLocation?.formattedAddress,
    currentLocation?.address,
    currentLocation?.street,
    currentLocation?.area,
    currentLocation?.city,
    currentLocation?.state,
    currentLocation?.postalCode,
    currentLocation?.zipCode,
    userProfile?.phone,
    // Re-evaluate derived address when mode changes (overlay closes -> Cart rerenders).
    deliveryAddressMode,
  ])

  const defaultAddress = useMemo(() => {
    const savedChoice = selectedAddress || savedAddress || null
    let preferCurrent = deliveryAddressMode === "current"

    // The location the user picked (stored userLocation) is the source of truth. If it points somewhere other
    // than the saved address Cart would otherwise use (> ~150 m apart), the user changed location after that
    // address was chosen, so deliver to the changed location instead of silently billing a stale saved address.
    if (!preferCurrent && currentLocationAddress && savedChoice) {
      const savedCoords = extractCoords(savedChoice)
      const pickedCoords = extractCoords(currentLocationAddress)
      if (
        savedCoords &&
        pickedCoords &&
        calculateDistanceInKm(
          savedCoords.latitude,
          savedCoords.longitude,
          pickedCoords.latitude,
          pickedCoords.longitude
        ) > 0.15
      ) {
        preferCurrent = true
      }
    }

    return preferCurrent
      ? currentLocationAddress || savedChoice
      : savedChoice || currentLocationAddress || null
  }, [deliveryAddressMode, currentLocationAddress, selectedAddress, savedAddress])

  const hasSavedAddress = Boolean(defaultAddress && formatFullAddress(defaultAddress))

  const selectedAddressDistanceKm = useMemo(() => {
    if (deliveryAddressMode === "current") return 0;

    const liveCoords = extractCoords(currentLocation) || (() => {
      try {
        const raw = localStorage.getItem("userLocation");
        return raw ? extractCoords(JSON.parse(raw)) : null;
      } catch {
        return null;
      }
    })();

    const addressCoords = extractCoords(defaultAddress);

    if (!liveCoords || !addressCoords) return 0;

    return calculateDistanceInKm(
      liveCoords.latitude,
      liveCoords.longitude,
      addressCoords.latitude,
      addressCoords.longitude
    );
  }, [currentLocation, defaultAddress, deliveryAddressMode]);
  const otherPhoneDigits = String(otherRecipient.phone || "").replace(/\D/g, "").slice(-10)
  const isOtherRecipientValid = String(otherRecipient.name || "").trim().length >= 2 && /^[6-9]\d{9}$/.test(otherPhoneDigits)
  const recipientName = orderForSomeoneElse
    ? String(otherRecipient.name || "").trim()
    : String(recipientDetails.name || "").trim() || userProfile?.name || "Your Name"
  const recipientPhone = orderForSomeoneElse
    ? otherPhoneDigits
    : sanitizeRecipientPhone(recipientDetails.phone || "") || userProfile?.phone || ""
  const selectedAddressCoordinates = defaultAddress?.location?.coordinates
  const zoneLocation = selectedAddressCoordinates?.length === 2
    ? {
      latitude: selectedAddressCoordinates[1],
      longitude: selectedAddressCoordinates[0]
    }
    : currentLocation
  const { zoneId, zone: cartZone } = useZone(zoneLocation, {
    persistToStorage: false,
    usePersistedFallback: false,
  }) // Resolve zone for cart pricing only; do not overwrite global browse zone

  // Admin paused new orders for this zone (e.g. heavy rain). Message is rendered as page text/toast,
  // so the site's Google Translate shows it in the customer's selected language.
  // Blocked = manual pause OR outside the zone's daily open/close schedule (computed by the server).
  const isOrderingPaused = Boolean(cartZone?.orderingBlocked ?? cartZone?.orderingPaused)
  const orderingPausedMessage =
    cartZone?.orderingBlockedMessage ||
    cartZone?.orderingPausedMessage ||
    "We are not taking orders in your area right now. Please try again later."

  const zoneOfRestaurant = (r) => String(r?.zoneId?._id || r?.zoneId?.id || r?.zoneId || "")
  // Cart restaurant belongs to another zone than the delivery location (e.g. Indore restaurant, Dewas address).
  const isRestaurantOutOfZone = useMemo(() => {
    // Backend pricing also rejects it (covers restaurants without an explicit zoneId).
    if (/does not deliver/i.test(String(pricingError || ""))) return true
    const restZoneId = zoneOfRestaurant(restaurantData)
    return Boolean(zoneId && restZoneId && String(zoneId) !== restZoneId)
  }, [zoneId, restaurantData, pricingError])

  useEffect(() => {
    if (!isRestaurantOffline && !isRestaurantOutOfZone) {
      setOpenSuggestions([])
      return
    }

    let isMounted = true
    const fetchOpenSuggestions = async () => {
      setLoadingSuggestions(true)
      try {
        // Suggest open restaurants from the user's delivery zone, not the cart restaurant's zone.
        const targetZoneId = String(zoneId || zoneOfRestaurant(restaurantData) || "")
        const response = await restaurantAPI.getRestaurants({
          limit: 30,
          ...(targetZoneId ? { zoneId: targetZoneId } : {}),
        })
        const list = response?.data?.data?.restaurants || response?.data?.data || []
        const currentId = String(restaurantData?._id || restaurantData?.restaurantId || "")

        const openRestos = list.filter((r) => {
          const rId = String(r._id || r.restaurantId || "")
          if (rId && currentId && rId === currentId) return false
          const rZoneId = zoneOfRestaurant(r)
          if (targetZoneId && rZoneId && rZoneId !== targetZoneId) return false
          const status = getRestaurantAvailabilityStatus(r)
          return status.isOpen
        })

        if (isMounted) {
          setOpenSuggestions(openRestos.slice(0, 6))
        }
      } catch (err) {
        debugWarn("Failed to fetch open restaurant suggestions:", err)
      } finally {
        if (isMounted) setLoadingSuggestions(false)
      }
    }

    fetchOpenSuggestions()

    return () => {
      isMounted = false
    }
  }, [isRestaurantOffline, isRestaurantOutOfZone, restaurantData, zoneId])

  const defaultPayment = getDefaultPaymentMethod()

  useEffect(() => {
    // Sync delivery mode from overlay/localStorage changes.
    // No dependency array: overlay open/close re-renders Cart via provider state update,
    // even when GPS coords don't move enough to update `currentLocation`.
    try {
      const mode = localStorage.getItem("deliveryAddressMode") || "saved"
      setDeliveryAddressMode((prev) => (prev === mode ? prev : mode))
    } catch {
      // ignore
    }
  })

  useEffect(() => {
    if (typeof window === "undefined") return

    try {
      const raw = window.localStorage.getItem(CART_RECIPIENT_DETAILS_STORAGE_KEY)
      if (!raw) {
        hasRestoredRecipientRef.current = true
        return
      }

      const stored = JSON.parse(raw)
      // Recipient details belong to the account that saved them. If a different customer is logged in
      // now (or the owner is unknown), discard them so the old person's name/phone is never used.
      if (!stored?.ownerId || stored.ownerId !== getCurrentCustomerId()) {
        window.localStorage.removeItem(CART_RECIPIENT_DETAILS_STORAGE_KEY)
        hasRestoredRecipientRef.current = true
        return
      }
      setRecipientDetails({
        name: stored?.name || "",
        phone: sanitizeRecipientPhone(stored?.phone || ""),
      })
      setIsEditingRecipient(Boolean(stored?.isEditingRecipient))
    } catch {
      setRecipientDetails({ name: "", phone: "" })
      setIsEditingRecipient(false)
    } finally {
      hasRestoredRecipientRef.current = true
    }
  }, [])

  useEffect(() => {
    setRecipientDetails((prev) => ({
      name: prev.name || userProfile?.name || "",
      phone: prev.phone || userProfile?.phone || "",
    }))
  }, [userProfile?.name, userProfile?.phone])

  useEffect(() => {
    if (typeof window === "undefined") return
    if (!hasRestoredRecipientRef.current) return

    try {
      window.localStorage.setItem(
        CART_RECIPIENT_DETAILS_STORAGE_KEY,
        JSON.stringify({
          name: recipientDetails.name || "",
          phone: sanitizeRecipientPhone(recipientDetails.phone || ""),
          isEditingRecipient,
          ownerId: getCurrentCustomerId(),
        })
      )
    } catch {
      // Ignore storage errors and keep cart flow working.
    }
  }, [recipientDetails, isEditingRecipient])

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("food-cart-other-recipient-v1")
      const stored = raw ? JSON.parse(raw) : null
      if (stored?.ownerId && stored.ownerId === getCurrentCustomerId()) {
        setOtherRecipient({ name: stored.name || "", phone: String(stored.phone || "").replace(/\D/g, "").slice(-10) })
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    if (!otherRecipient.name && !otherRecipient.phone) return
    try {
      window.localStorage.setItem("food-cart-other-recipient-v1", JSON.stringify({ ...otherRecipient, ownerId: getCurrentCustomerId() }))
    } catch {
      // ignore
    }
  }, [otherRecipient])

  useEffect(() => {
    hasRestoredNoteRef.current = true
  }, [])

  useEffect(() => {
    if (typeof window === "undefined") return
    if (!hasRestoredNoteRef.current) return

    try {
      window.localStorage.setItem(
        CART_ORDER_NOTE_STORAGE_KEY,
        JSON.stringify({
          note,
          showNoteInput,
        })
      )
    } catch {
      // Ignore storage errors and keep note flow working.
    }
  }, [note, showNoteInput])

  useEffect(() => {
    try {
      if (typeof window === "undefined") return
      const raw = window.localStorage.getItem(CART_TIP_PREFERENCE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (parsed?.savePreference && Number.isFinite(Number(parsed?.amount))) {
        setSelectedDeliveryTip(Math.max(0, Number(parsed.amount)))
        setSaveTipPreference(true)
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    if (typeof window === "undefined") return
    try {
      if (saveTipPreference && selectedDeliveryTip > 0) {
        window.localStorage.setItem(
          CART_TIP_PREFERENCE_KEY,
          JSON.stringify({
            savePreference: true,
            amount: selectedDeliveryTip,
          }),
        )
      } else if (!saveTipPreference) {
        window.localStorage.removeItem(CART_TIP_PREFERENCE_KEY)
      }
    } catch {
      // ignore
    }
  }, [saveTipPreference, selectedDeliveryTip])

  useEffect(() => {
    if (deliveryAddressMode === "current") {
      setSelectedAddressId(null)
    }
  }, [deliveryAddressMode])

  useEffect(() => {
    const defaultId = getAddressId(savedAddress)
    if (deliveryAddressMode !== "current" && !selectedAddressId && defaultId) {
      setSelectedAddressId(defaultId)
    }
  }, [savedAddress, selectedAddressId, deliveryAddressMode])

  // Get restaurant ID from cart or restaurant data
  // Priority: restaurantData > cart[0].restaurantId
  // DO NOT use cart[0].restaurant as slug fallback - it creates wrong slugs
  const restaurantId = cart.length > 0
    ? (restaurantData?._id || restaurantData?.restaurantId || cart[0]?.restaurantId || null)
    : null

  // Stable restaurant ID for addons fetch (memoized to prevent dependency array issues)
  // Prefer restaurantData IDs (more reliable) over slug from cart
  const restaurantIdForAddons = useMemo(() => {
    // Only use restaurantData if it's loaded, otherwise wait
    if (restaurantData) {
      return restaurantData._id || restaurantData.restaurantId || null
    }
    // If restaurantData is not loaded yet, return null to wait
    return null
  }, [restaurantData])



  // Lock body scroll and scroll to top when any full-screen modal opens
  useEffect(() => {
    if (showPlacingOrder || showOrderSuccess) {
      // Lock body scroll
      document.body.style.overflow = 'hidden'
      document.body.style.position = 'fixed'
      document.body.style.width = '100%'
      document.body.style.top = `-${window.scrollY}px`

      // Scroll window to top
      window.scrollTo({ top: 0, behavior: 'instant' })
    } else {
      // Restore body scroll
      const scrollY = document.body.style.top
      document.body.style.overflow = ''
      document.body.style.position = ''
      document.body.style.width = ''
      document.body.style.top = ''
      if (scrollY) {
        window.scrollTo(0, parseInt(scrollY || '0') * -1)
      }
    }

    return () => {
      // Cleanup on unmount
      document.body.style.overflow = ''
      document.body.style.position = ''
      document.body.style.width = ''
      document.body.style.top = ''
    }
  }, [showPlacingOrder, showOrderSuccess])

  // Safety net: if the restaurant request hangs or fails, show the cart anyway instead of an endless skeleton/blank page.
  useEffect(() => {
    if (restaurantFetchComplete || cart.length === 0) return undefined
    const timer = setTimeout(() => setRestaurantFetchComplete(true), 6000)
    return () => clearTimeout(timer)
  }, [restaurantFetchComplete, cart.length])

  // Fetch restaurant data when cart has items
  useEffect(() => {
    const fetchRestaurantData = async () => {
      if (cart.length === 0) {
        setRestaurantData(null)
        setRestaurantFetchComplete(true)
        setLoadingRestaurant(false)
        return
      }

      // If we already have restaurantData, don't fetch again
      if (restaurantData) {
        setRestaurantFetchComplete(true)
        setLoadingRestaurant(false)
        return
      }

      setRestaurantFetchComplete(false)
      setLoadingRestaurant(true)

      // Strategy 1: Try using restaurantId from cart if available
      if (cart[0]?.restaurantId) {
        try {
          const cartRestaurantId = cart[0]?.restaurantId;
          const cartRestaurantName = cart[0]?.restaurant;

          debugLog("?? Fetching restaurant data by restaurantId from cart:", cartRestaurantId)
          const response = await restaurantAPI.getRestaurantById(cartRestaurantId)
          const data = response?.data?.data?.restaurant || response?.data?.restaurant

          if (data) {
            // CRITICAL: Validate that fetched restaurant matches cart items
            const fetchedRestaurantId = data.restaurantId || data._id?.toString();
            const fetchedRestaurantName = data.name;

            // Check if restaurantId matches
            const restaurantIdMatches =
              fetchedRestaurantId === cartRestaurantId ||
              data._id?.toString() === cartRestaurantId ||
              data.restaurantId === cartRestaurantId;

            // Check if restaurant name matches (if available in cart)
            const restaurantNameMatches =
              !cartRestaurantName ||
              fetchedRestaurantName?.toLowerCase().trim() === cartRestaurantName.toLowerCase().trim();

            if (!restaurantIdMatches) {
              debugError('? CRITICAL: Fetched restaurant ID does not match cart restaurantId!', {
                cartRestaurantId: cartRestaurantId,
                fetchedRestaurantId: fetchedRestaurantId,
                fetched_id: data._id?.toString(),
                fetched_restaurantId: data.restaurantId,
                cartRestaurantName: cartRestaurantName,
                fetchedRestaurantName: fetchedRestaurantName
              });
              // Don't set restaurantData if IDs don't match - this prevents wrong restaurant assignment
              setLoadingRestaurant(false);
              setRestaurantFetchComplete(true);
              return;
            }

            if (!restaurantNameMatches) {
              debugWarn('?? WARNING: Restaurant name mismatch:', {
                cartRestaurantName: cartRestaurantName,
                fetchedRestaurantName: fetchedRestaurantName
              });
              // Still proceed but log warning
            }

            debugLog("? Restaurant data loaded from cart restaurantId:", {
              _id: data._id,
              restaurantId: data.restaurantId,
              name: data.name,
              cartRestaurantId: cartRestaurantId,
              cartRestaurantName: cartRestaurantName
            })
            setRestaurantData(data)
            setLoadingRestaurant(false)
            setRestaurantFetchComplete(true)
            return
          }
        } catch (error) {
          debugWarn("?? Failed to fetch by cart restaurantId, trying fallback...", error)
        }
      }

      // Strategy 2: If no restaurantId in cart, search by restaurant name
      if (cart[0]?.restaurant && !restaurantData) {
        try {
          debugLog("?? Searching restaurant by name:", cart[0]?.restaurant)
          const searchResponse = await restaurantAPI.getRestaurants({ limit: 100 })
          const restaurants = searchResponse?.data?.data?.restaurants || searchResponse?.data?.data || []
          debugLog("?? Fetched", restaurants.length, "restaurants for name search")

          // Try exact match first
          let matchingRestaurant = restaurants.find(r =>
            r.name?.toLowerCase().trim() === cart[0]?.restaurant?.toLowerCase().trim()
          )

          // If no exact match, try partial match
          if (!matchingRestaurant) {
            debugLog("?? No exact match, trying partial match...")
            matchingRestaurant = restaurants.find(r =>
              r.name?.toLowerCase().includes(cart[0]?.restaurant?.toLowerCase().trim()) ||
              cart[0]?.restaurant?.toLowerCase().trim().includes(r.name?.toLowerCase())
            )
          }

          if (matchingRestaurant) {
            // CRITICAL: Validate that the found restaurant matches cart items
            const cartRestaurantName = cart[0]?.restaurant?.toLowerCase().trim();
            const foundRestaurantName = matchingRestaurant.name?.toLowerCase().trim();

            if (cartRestaurantName && foundRestaurantName && cartRestaurantName !== foundRestaurantName) {
              debugError("? CRITICAL: Restaurant name mismatch!", {
                cartRestaurantName: cart[0]?.restaurant,
                foundRestaurantName: matchingRestaurant.name,
                cartRestaurantId: cart[0]?.restaurantId,
                foundRestaurantId: matchingRestaurant.restaurantId || matchingRestaurant._id
              });
              // Don't set restaurantData if names don't match - this prevents wrong restaurant assignment
              setLoadingRestaurant(false);
              setRestaurantFetchComplete(true);
              return;
            }

            debugLog("? Found restaurant by name:", {
              name: matchingRestaurant.name,
              _id: matchingRestaurant._id,
              restaurantId: matchingRestaurant.restaurantId,
              slug: matchingRestaurant.slug,
              cartRestaurantName: cart[0]?.restaurant
            })
            setRestaurantData(matchingRestaurant)
            setLoadingRestaurant(false)
            setRestaurantFetchComplete(true)
            return
          } else {
            debugWarn("?? Restaurant not found even by name search. Searched in", restaurants.length, "restaurants")
            if (restaurants.length > 0) {
              debugLog("?? Available restaurant names:", restaurants.map(r => r.name).slice(0, 10))
            }
          }
        } catch (searchError) {
          debugWarn("?? Error searching restaurants by name:", searchError)
        }
      }

      // If all strategies fail, set to null
      setRestaurantData(null)
      setLoadingRestaurant(false)
      setRestaurantFetchComplete(true)
    }

    fetchRestaurantData()
  }, [cart.length, cart[0]?.restaurantId, cart[0]?.restaurant])

  // Fetch approved addons for the restaurant
  useEffect(() => {
    const fetchAddonsWithId = async (idToUse) => {

      debugLog("?? Addons fetch - Using ID:", {
        restaurantData: restaurantData ? {
          _id: restaurantData._id,
          restaurantId: restaurantData.restaurantId,
          name: restaurantData.name
        } : 'Not loaded',
        cartRestaurantId: restaurantId,
        idToUse: idToUse
      })

      // Convert to string for validation
      const idString = String(idToUse)
      debugLog("?? Restaurant ID string:", idString, "Type:", typeof idString, "Length:", idString.length)

      // Validate ID format (should be ObjectId or restaurantId format)
      const isValidIdFormat = /^[a-zA-Z0-9\-_]+$/.test(idString) && idString.length >= 3

      if (!isValidIdFormat) {
        debugWarn("?? Restaurant ID format invalid:", idString)
        setAddons([])
        return
      }

      try {
        setLoadingAddons(true)
        debugLog("?? Fetching addons for restaurant ID:", idString)
        const response = await restaurantAPI.getAddonsByRestaurantId(idString)
        debugLog("? Addons API response received:", response?.data)
        debugLog("?? Response structure:", {
          success: response?.data?.success,
          data: response?.data?.data,
          addons: response?.data?.data?.addons,
          directAddons: response?.data?.addons
        })

        const data = response?.data?.data?.addons || response?.data?.addons || []
        debugLog("?? Fetched addons count:", data.length)
        debugLog("?? Fetched addons data:", JSON.stringify(data, null, 2))

        if (data.length === 0) {
          debugWarn("?? No addons returned from API. Response:", response?.data)
        } else {
          debugLog("? Successfully fetched", data.length, "addons:", data.map(a => a.name))
        }

        setAddons(data)
      } catch (error) {
        // Log error for debugging
        debugError("? Addons fetch error:", {
          code: error.code,
          status: error.response?.status,
          message: error.message,
          url: error.config?.url,
          data: error.response?.data
        })
        // Silently handle network errors and 404 errors
        // Network errors (ERR_NETWORK) happen when backend is not running - this is OK for development
        // 404 errors mean restaurant might not have addons or restaurant not found - also OK
        if (error.code !== 'ERR_NETWORK' && error.response?.status !== 404) {
          debugError("Error fetching addons:", error)
        }
        // Continue with cart even if addons fetch fails
        setAddons([])
      } finally {
        setLoadingAddons(false)
      }
    }

    const fetchAddons = async () => {
      if (cart.length === 0) {
        setAddons([])
        return
      }

      // Wait for restaurantData to be loaded (including fallback search)
      if (loadingRestaurant) {
        debugLog("? Waiting for restaurantData to load (including fallback search)...")
        return
      }

      // Must have restaurantData to fetch addons
      if (!restaurantData) {
        debugWarn("?? No restaurantData available for addons fetch")
        setAddons([])
        return
      }

      // Use restaurantData ID (most reliable)
      const idToUse = restaurantData._id || restaurantData.restaurantId
      if (!idToUse) {
        debugWarn("?? No valid restaurant ID in restaurantData")
        setAddons([])
        return
      }

      debugLog("? Using restaurantData ID for addons:", idToUse)
      fetchAddonsWithId(idToUse)
    }

    fetchAddons()
  }, [restaurantData, cart.length, loadingRestaurant])

  // Fetch coupons for items in cart
  useEffect(() => {
    const fetchCouponsForCartItems = async () => {
      if (cart.length === 0 || !restaurantId) {
        setAvailableCoupons([])
        return
      }

      debugLog(`[CART-COUPONS] Fetching coupons for ${cart.length} items in cart`)
      setLoadingCoupons(true)

      const allCoupons = []
      const uniqueCouponCodes = new Set()

      const isGroceryCart = Boolean(cartContext.isGrocery || restaurantData?.isRestaurant === false)

      // Fetch coupons for each item in cart
      for (const cartItem of cart) {
        const couponItemId = cartItem.itemId || cartItem.id
        if (!couponItemId) {
          debugLog(`[CART-COUPONS] Skipping item without id:`, cartItem)
          continue
        }

        try {
          debugLog(`[CART-COUPONS] Fetching coupons for itemId: ${couponItemId}, name: ${cartItem.name}`)
          const response = await restaurantAPI.getCouponsByItemIdPublic(restaurantId, couponItemId, {
            isGrocery: isGroceryCart,
          })

          if (response?.data?.success && response?.data?.data?.coupons) {
            const coupons = response.data.data.coupons
            debugLog(`[CART-COUPONS] Found ${coupons.length} coupons for item ${couponItemId}`)

            // Add coupons, avoiding duplicates
            coupons.forEach(coupon => {
              if (!uniqueCouponCodes.has(coupon.couponCode)) {
                uniqueCouponCodes.add(coupon.couponCode)
                // Convert backend coupon format to frontend format
                allCoupons.push({
                  code: coupon.couponCode,
                  discount: coupon.originalPrice - coupon.discountedPrice,
                  discountPercentage: coupon.discountPercentage,
                  discountDisplay: coupon.discountType === "percentage"
                    ? `${coupon.discountPercentage}% OFF`
                    : `${RUPEE_SYMBOL}${Math.max(0, (coupon.originalPrice || 0) - (coupon.discountedPrice || 0))} OFF`,
                  minOrder: coupon.minOrderValue || 0,
                  description: coupon.discountType === "percentage"
                    ? `${coupon.discountPercentage}% OFF with '${coupon.couponCode}'`
                    : `Save ${RUPEE_SYMBOL}${Math.max(0, (coupon.originalPrice || 0) - (coupon.discountedPrice || 0))} with '${coupon.couponCode}'`,
                  originalPrice: coupon.originalPrice,
                  discountedPrice: coupon.discountedPrice,
                  customerGroup: coupon.customerGroup || "all",
                  isGlobalCoupon: Boolean(coupon.isGlobalCoupon),
                  itemId: couponItemId,
                  itemName: cartItem.name,
                })
              }
            })
          }
        } catch (error) {
          debugError(`[CART-COUPONS] Error fetching coupons for item ${cartItem.id}:`, error)
        }
      }

      debugLog(`[CART-COUPONS] Total unique coupons found: ${allCoupons.length}`, allCoupons)
      setAvailableCoupons(allCoupons)
      setLoadingCoupons(false)
    }

    fetchCouponsForCartItems()
  }, [cart, restaurantId, cartContext.isGrocery, restaurantData?.isRestaurant])

  const getActiveScheduledAtIso = () => (
    isScheduled && scheduledDate && scheduledTime && scheduledTimeAvailability.isValid
      ? parseLocalScheduledDateTime(scheduledDate, scheduledTime)?.toISOString()
      : undefined
  )

  // Calculate pricing from backend whenever cart, address, or coupon changes
  useEffect(() => {
    const calculatePricing = async () => {
      if (cart.length === 0 || !hasSavedAddress) {
        setPricing(null)
        return
      }

      try {
        setLoadingPricing(true)
        const items = cart.map(item => ({
          itemId: item.itemId || item.id,
          name: item.name,
          price: item.price, // Price should already be in INR
          variantId: item.variantId || undefined,
          variantName: item.variantName || undefined,
          variantPrice: item.variantPrice || item.price,
          quantity: item.quantity || 1,
          image: item.image,
          description: item.description,
          isVeg: item.isVeg !== false,
          isAddon: Boolean(item.isAddon)
        }))

        const resolvedRestaurantId = restaurantData?._id || restaurantData?.restaurantId || restaurantId || undefined
        const resolvedCouponCode = appliedCoupon?.code || couponCode || undefined
        const scheduledAtIso = getActiveScheduledAtIso()

        const response = await orderAPI.calculateOrder({
          items,
          restaurantId: resolvedRestaurantId,
          deliveryAddress: defaultAddress,
          zoneId: zoneId || undefined,
          couponCode: resolvedCouponCode,
          ...(scheduledAtIso ? { scheduledAt: scheduledAtIso } : {})
        })

        if (response?.data?.success && response?.data?.data?.pricing) {
          setPricing(response.data.data.pricing)
          setPricingError(null)

          // Update applied coupon if backend returns one
          if (response.data.data.pricing.appliedCoupon && !appliedCoupon) {
            const coupon = availableCoupons.find(c => c.code === response.data.data.pricing.appliedCoupon.code)
            if (coupon) {
              setAppliedCoupon(coupon)
            }
          }
        }
      } catch (error) {
        if (error?.response?.status === 401) {
          clearModuleAuth('user')
          clearAuthData()
        }
        // Pricing must come from backend fee settings; do not calculate fee defaults in the browser.
        if (error.code !== 'ERR_NETWORK' && error.response?.status !== 404) {
          debugError("Error calculating pricing:", error)
        }
        const errMsg = error?.response?.data?.message || error?.message || "Delivery unavailable for selected address or location is outside service area."
        setPricingError(errMsg)
        setPricing(null)
      } finally {
        setLoadingPricing(false)
      }
    }

    calculatePricing()
  }, [cart, defaultAddress, appliedCoupon, couponCode, restaurantId, restaurantData, zoneId, isScheduled, scheduledDate, scheduledTime, scheduledTimeAvailability.isValid])

  // Fetch wallet balance
  useEffect(() => {
    const fetchWalletBalance = async () => {
      try {
        setIsLoadingWallet(true)
        const response = await userAPI.getWallet()
        if (response?.data?.success && response?.data?.data?.wallet) {
          setWalletBalance(response.data.data.wallet.balance || 0)
        }
      } catch (error) {
        debugError("Error fetching wallet balance:", error)
        setWalletBalance(0)
      } finally {
        setIsLoadingWallet(false)
      }
    }
    fetchWalletBalance()
  }, [])

  // Fetch user order count (used for first-time coupon eligibility)
  useEffect(() => {
    const fetchOrderCount = async () => {
      try {
        const response = await userAPI.getOrders({ page: 1, limit: 1 })
        if (response?.data?.success) {
          const totalOrders = response?.data?.data?.pagination?.total || 0
          setUserOrderCount(totalOrders)
        }
      } catch (error) {
        debugError("Error fetching user order count:", error)
        setUserOrderCount(0)
      }
    }

    fetchOrderCount()
  }, [])

  const [cancellationPolicyText, setCancellationPolicyText] = useState("")

  // Fetch admin configured cancellation policy
  useEffect(() => {
    const fetchCancellationPolicy = async () => {
      try {
        const response = await api.get(API_ENDPOINTS.ADMIN.CANCELLATION_PUBLIC)
        const contentData = response?.data?.data?.content || response?.data?.content
        if (contentData) {
          const raw = contentData
          const cleaned = typeof document !== 'undefined'
            ? (new DOMParser().parseFromString(raw, 'text/html').body.textContent || '')
            : raw.replace(/<[^>]*>?/gm, '')
          if (cleaned.trim()) {
            setCancellationPolicyText(cleaned.trim())
          }
        }
      } catch (error) {
        // keep default fallback text if error
      }
    }
    fetchCancellationPolicy()
  }, [])

  const isUserAuthenticated = isModuleAuthenticated('user')

  const handleLoginRedirect = () => {
    clearModuleAuth('user')
    clearAuthData()
    navigate('/food/user/auth/login', { state: { from: location.pathname } })
  }

  useEffect(() => {
    const handleAuthFailed = (e) => {
      if (e?.detail?.module === 'user') {
        clearModuleAuth('user')
        clearAuthData()
      }
    }
    window.addEventListener('authRefreshFailed', handleAuthFailed)
    return () => window.removeEventListener('authRefreshFailed', handleAuthFailed)
  }, [])

  // Use backend pricing only for fee-related bill values.
  const isPricingAvailable = Boolean(pricing)
  const isGroceryOrder = Boolean(cartContext.isGrocery || restaurantData?.isRestaurant === false || pricing?.isGrocery)
  const customerFees = getCustomerBillFees(pricing, isGroceryOrder)
  const subtotal = pricing?.subtotal ?? cart.reduce((sum, item) => sum + (item.price || 0) * (item.quantity || 1), 0)
  const deliveryFee = customerFees.deliveryFee
  const platformFee = Number(pricing?.platformFee ?? 0)
  const surgeAmount = Number(pricing?.surgeAmount || 0)
  const surgeTitle = pricing?.surgeTitle || "Surge Charge"
  const gstCharges = customerFees.tax
  const discount = Number(pricing?.discount ?? (appliedCoupon ? Math.min(appliedCoupon.discount, subtotal * 0.5) : 0))
  const additionalCharges = Array.isArray(pricing?.additionalCharges) ? pricing.additionalCharges : []
  const additionalChargesTotal = Number(pricing?.additionalChargesTotal || 0)
  const totalBeforeDiscount = subtotal + deliveryFee + platformFee + gstCharges + surgeAmount + additionalChargesTotal
  const deliveryPartnerTip = Math.max(0, Number(selectedDeliveryTip) || 0)
  const baseTotal = Number(pricing?.total ?? (subtotal + deliveryFee + platformFee + gstCharges + surgeAmount + additionalChargesTotal - discount))

  // Helper for GST breakdown
  const getGstBreakdown = () => {
    if (pricing?.gstBreakdown) {
      return {
        item: pricing.gstBreakdown.item || 0,
        platform: pricing.gstBreakdown.platform || 0,
        delivery: customerFees.deliveryGst,
        serviceExtra: Number(pricing.gstBreakdown.surge || 0) + Number(pricing.gstBreakdown.additionalCharges || 0),
      };
    }

    return {
      item: 0,
      platform: 0,
      delivery: 0,
      serviceExtra: 0,
    };
  };
  const gstBreakdown = getGstBreakdown();
  const total = Math.round(baseTotal + deliveryPartnerTip)
  // COD charge (+18% GST) is paid only on Cash on Delivery; the server adds it when the order is placed.
  // `total` stays the food bill (COD limits are checked on it), `payableTotal` is what this customer pays.
  const codChargeAmount = Number(pricing?.codCharge || 0)
  const codChargeGst = Number(pricing?.codChargeGst || 0)
  const codChargeGstRate = Number(pricing?.codChargeGstRate || 18)
  const codChargeTotal = Number(pricing?.codChargeTotal || 0)
  const prepaidDiscountEnabled = Boolean(pricing?.prepaidDiscountEnabled)
  const prepaidDiscountType = pricing?.prepaidDiscountType === "flat" ? "flat" : "percentage"
  const prepaidDiscountValue = Number(pricing?.prepaidDiscountValue || 0)
  const prepaidDiscountMinOrder = Number(pricing?.prepaidDiscountMinOrderAmount || 0)
  const prepaidDiscountAmount = Math.max(0, Number(pricing?.prepaidDiscount || 0))
  const isCashSelected = selectedPaymentMethod === "cash"
  const isPrepaidSelected = selectedPaymentMethod === "razorpay" || selectedPaymentMethod === "wallet"
  const appliedPrepaidDiscount = isPrepaidSelected && prepaidDiscountAmount > 0 ? Math.min(prepaidDiscountAmount, total) : 0
  const walletPayableTotal = Math.max(0, Math.round((total - Math.min(prepaidDiscountAmount, total)) * 100) / 100)
  const payableTotal = isCashSelected && codChargeTotal > 0
    ? Math.round((total + codChargeTotal) * 100) / 100
    : appliedPrepaidDiscount > 0
      ? Math.max(0, Math.round((total - appliedPrepaidDiscount) * 100) / 100)
      : total
  const payableTotalLabel = Number.isInteger(payableTotal) ? String(payableTotal) : payableTotal.toFixed(2)
  const formatRupees = (n) => (Number.isInteger(Number(n)) ? String(Number(n)) : Number(n).toFixed(2))

  // Savings: Only genuine coupon discounts, prepaid discount, or item MRP differences (never roundoff differences)
  const itemSavings = cart.reduce((sum, item) => {
    const orig = Number(item.originalPrice || item.mrp || 0)
    const cur = Number(item.price || 0)
    return sum + (orig > cur ? (orig - cur) * (item.quantity || 1) : 0)
  }, 0)
  const baseSavings = pricing?.savings != null ? Number(pricing.savings) : (discount + itemSavings)
  const savings = Math.max(
    0,
    Math.round(baseSavings + appliedPrepaidDiscount)
  )

  const getCartActualDistanceKm = () => {
    return getOrderDisplayDistance({
      pricing,
      restaurantId: restaurantData,
      restaurantLocation: restaurantData?.location,
      deliveryAddress: selectedAddress || defaultAddress
    });
  };

  const getCartFormattedDistance = () => {
    return formatOrderDistance({
      pricing,
      restaurantId: restaurantData,
      restaurantLocation: restaurantData?.location,
      deliveryAddress: selectedAddress || defaultAddress
    });
  };
  const selectedPaymentLabel =
    selectedPaymentMethod === "wallet"
      ? "Wallet"
      : selectedPaymentMethod === "razorpay"
        ? "Online Payment"
        : "Cash on Delivery"

  useEffect(() => {
    if (
      selectedPaymentMethod === "cash" &&
      ((pricing?.codLimit != null && total >= pricing.codLimit) || pricing?.codBlocked || pricing?.codRestaurantEnabled === false)
    ) {
      setSelectedPaymentMethod("razorpay");
    }
  }, [selectedPaymentMethod, total, pricing]);

  // Restaurant name from data or cart
  const restaurantName = restaurantData?.name || cart[0]?.restaurant || "Restaurant"

  const handleShare = async () => {
    const restaurantNameStr = restaurantName || companyName || "this restaurant"
    const shareUrl = window.location.href
    const shareText = `Check out what I'm ordering from ${restaurantNameStr}! ${shareUrl}`

    const payload = {
      title: `My Cart at ${restaurantNameStr}`,
      text: shareText,
      url: shareUrl,
    }

    if (isMobileDevice()) {
      openShareModal(payload)
      return
    }

    const shared = await tryNativeShare(payload)
    if (shared) {
      toast.success("Link shared successfully")
      return
    }

    openShareModal(payload)
  }

  const openShareModal = (payload) => {
    setSharePayload(payload)
    setShowShareModal(true)
  }

  const tryNativeShare = async (payload) => {
    if (typeof navigator === "undefined" || !navigator.share) return false
    try {
      await navigator.share(payload)
      return true
    } catch (error) {
      if (error?.name === "AbortError") return true
      return false
    }
  }

  const isMobileDevice = () => {
    if (typeof window === "undefined" || typeof navigator === "undefined") return false
    const mobileUA = /Android|iPhone|iPad|iPod|Windows Phone|Opera Mini|IEMobile/i.test(navigator.userAgent)
    const smallViewport = window.matchMedia?.("(max-width: 768px)")?.matches
    return Boolean(mobileUA || smallViewport)
  }

  const openShareTarget = (target) => {
    if (!sharePayload?.url) return

    const text = sharePayload.text || ""
    const url = sharePayload.url
    const encodedText = encodeURIComponent(text)
    const encodedUrl = encodeURIComponent(url)

    let shareLink = ""

    if (target === "whatsapp") {
      shareLink = `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`
    } else if (target === "telegram") {
      shareLink = `https://t.me/share/url?url=${encodedUrl}&text=${encodedText}`
    } else if (target === "email") {
      shareLink = `mailto:?subject=${encodeURIComponent(sharePayload.title || "Check this out")}&body=${encodeURIComponent(`${text}\n\n${url}`)}`
    }

    if (shareLink) {
      window.open(shareLink, "_blank", "noopener,noreferrer")
      setShowShareModal(false)
    }
  }

  const copyShareLink = async () => {
    if (!sharePayload?.url) return
    await copyToClipboard(sharePayload.url)
    setShowShareModal(false)
  }

  const copyToClipboard = async (text) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success("Link copied to clipboard!")
    } catch (error) {
      // Fallback for older browsers
      const textArea = document.createElement("textarea")
      textArea.value = text
      textArea.style.position = "fixed"
      textArea.style.opacity = "0"
      document.body.appendChild(textArea)
      textArea.select()
      try {
        document.execCommand("copy")
        toast.success("Link copied to clipboard!")
      } catch (err) {
        toast.error("Failed to copy link")
      }
      document.body.removeChild(textArea)
    }
  }

  const handleSystemShareFromModal = async () => {
    if (!sharePayload) return
    const shared = await tryNativeShare(sharePayload)
    if (shared) {
      setShowShareModal(false)
      toast.success("Shared successfully")
    }
  }

  const handleBack = () => {
    // Priority: slug > restaurantId (both work for the restaurant details route)
    const idOrSlug = restaurantData?.slug || restaurantId
    if (idOrSlug) {
      navigate(`/food/user/restaurants/${idOrSlug}${cartContext.isGrocery ? "?vertical=grocery" : ""}`)
    } else {
      goBack()
    }
  }

  // Handler to select address by label (Home, Office, Other)
  const handleSelectAddressByLabel = async (label) => {
    try {
      // Find address with matching label
      const targetLabel = normalizeAddressLabel(label)
      const address = addresses.find(addr => normalizeAddressLabel(addr.label) === targetLabel)

      if (!address) {
        toast.error(`No ${label} address found. Please add an address first.`)
        return
      }

      await handleSelectSavedAddress(address)
    } catch (error) {
      debugError(`Error selecting ${label} address:`, error)
      toast.error(`Failed to select ${label} address. Please try again.`)
    }
  }

  const handleSelectSavedAddress = async (address) => {
    try {
      const addressId = getAddressId(address)
      if (addressId) {
        setSelectedAddressId(addressId)
        setDefaultAddress(addressId)
      }

      // Get coordinates from address location
      const coordinates = address.location?.coordinates || []
      const longitude = coordinates[0]
      const latitude = coordinates[1]

      if (!latitude || !longitude) {
        toast.error(`Invalid coordinates for ${address.label || "saved"} address`)
        return
      }

      // Update location in backend
      await userAPI.updateLocation({
        latitude,
        longitude,
        address: `${address.street}, ${address.city}`,
        city: address.city,
        state: address.state,
        area: address.additionalDetails || "",
        formattedAddress: address.additionalDetails
          ? `${address.additionalDetails}, ${address.street}, ${address.city}, ${address.state}${address.zipCode ? ` ${address.zipCode}` : ''}`
          : `${address.street}, ${address.city}, ${address.state}${address.zipCode ? ` ${address.zipCode}` : ''}`
      })

      // Update the location in localStorage
      const formattedAddressStr = address.additionalDetails
        ? `${address.additionalDetails}, ${address.street}, ${address.city}, ${address.state}${address.zipCode ? ` ${address.zipCode}` : ""}`
        : `${address.street}, ${address.city}, ${address.state}${address.zipCode ? ` ${address.zipCode}` : ""}`

      const locationData = {
        label: address.label || "Home",
        city: address.city,
        state: address.state,
        street: address.street || "",
        address: `${address.street}, ${address.city}`,
        area: address.additionalDetails || "",
        zipCode: address.zipCode,
        latitude: Number(latitude),
        longitude: Number(longitude),
        formattedAddress: formattedAddressStr,
        isManual: true,
      }
      localStorage.setItem("userLocation", JSON.stringify(locationData))
      // User selected a saved address from Cart; prefer saved mode.
      try {
        localStorage.setItem("deliveryAddressMode", "saved")
        setDeliveryAddressMode("saved")
        localStorage.setItem("eqosy:lastLocation", JSON.stringify({
          address: formattedAddressStr,
          lat: Number(latitude),
          lon: Number(longitude),
          updatedAt: Date.now()
        }))
        window.dispatchEvent(new Event("deliveryAddressModeChanged"))
        window.dispatchEvent(new Event("storage"))
        window.dispatchEvent(new Event("eqosy:location-updated"))
        window.dispatchEvent(new CustomEvent("userLocationUpdated", { detail: locationData }))
        window.dispatchEvent(new CustomEvent("locationChanged", { detail: locationData }))
      } catch { }

      toast.success(`${address.label || "Saved"} address selected!`)
    } catch (error) {
      debugError("Error selecting saved address:", error)
      toast.error("Failed to select address. Please try again.")
    }
  }

  const triggerCouponCelebration = (discountAmount, code) => {
    const colors = ['#ff9900', '#ff0000', '#00ff00', '#0000ff', '#ff00ff', '#facc15', '#00e5ff'];

    // Minimal confetti burst from bottom center
    confetti({
      particleCount: 100,
      spread: 90,
      origin: { y: 1.1, x: 0.5 },
      startVelocity: 65,
      gravity: 1.2,
      colors: colors,
      shapes: ['circle', 'square', 'star'],
      zIndex: 9999
    });

    // Show centered savings popup
    setShowSavingsPopup({ amount: discountAmount, code: code || 'Coupon' });
    setTimeout(() => setShowSavingsPopup(null), 3200);
  }

  const handleApplyCoupon = async (coupon) => {
    if (coupon?.customerGroup === "new" && userOrderCount > 0) {
      toast.error("This coupon is only for first-time users")
      return
    }

    if (subtotal < (Number(coupon.minOrder) || 0)) {
      toast.error(`Min order ${RUPEE_SYMBOL}${Number(coupon.minOrder || 0)}`)
      return
    }

    // Validate with backend first; only set applied if backend accepts
    if (cart.length > 0 && hasSavedAddress) {
      try {
        const items = cart.map(item => ({
          itemId: item.itemId || item.id,
          name: item.name,
          price: item.price,
          variantId: item.variantId || undefined,
          variantName: item.variantName || undefined,
          variantPrice: item.variantPrice || item.price,
          quantity: item.quantity || 1,
          image: item.image,
          description: item.description,
          isVeg: item.isVeg !== false
        }))

        const scheduledAtIso = getActiveScheduledAtIso()

        const response = await orderAPI.calculateOrder({
          items,
          restaurantId: restaurantData?._id || restaurantData?.restaurantId || restaurantId || null,
          deliveryAddress: defaultAddress,
          zoneId: zoneId || undefined,
          couponCode: coupon.code,
          ...(scheduledAtIso ? { scheduledAt: scheduledAtIso } : {})
        })

        const pricingData = response?.data?.data?.pricing
        if (!pricingData || !pricingData.appliedCoupon) {
          toast.error("Coupon not applicable")
          return
        }

        setPricing(pricingData)
        setAppliedCoupon(coupon)
        setCouponCode(coupon.code)
        setManualCouponCode(coupon.code)
        setShowCoupons(false)
        const discountAmount = pricingData.appliedCoupon?.discount || coupon.discount || 0;
        triggerCouponCelebration(discountAmount, coupon.code);
      } catch (error) {
        debugError("Error recalculating pricing:", error)
        toast.error("Failed to apply coupon")
      }
    }
  }

  const handleApplyCouponCode = async () => {
    const inputCode = manualCouponCode.trim().toUpperCase()
    if (!inputCode) {
      toast.error("Enter coupon code")
      return
    }

    if (cart.length === 0 || !hasSavedAddress) {
      toast.error("Add items and delivery address first")
      return
    }

    const matchedCoupon = availableCoupons.find(
      (coupon) => String(coupon.code || "").toUpperCase() === inputCode,
    )

    // If we know this is first-time only and user already ordered, block early.
    if (matchedCoupon?.customerGroup === "new" && userOrderCount > 0) {
      toast.error("This coupon is only for first-time users")
      return
    }

    try {
      const items = cart.map(item => ({
        itemId: item.itemId || item.id,
        name: item.name,
        price: item.price,
        variantId: item.variantId || undefined,
        variantName: item.variantName || undefined,
        variantPrice: item.variantPrice || item.price,
        quantity: item.quantity || 1,
        image: item.image,
        description: item.description,
        isVeg: item.isVeg !== false
      }))

      const scheduledAtIso = getActiveScheduledAtIso()

      const response = await orderAPI.calculateOrder({
        items,
        restaurantId: restaurantData?._id || restaurantData?.restaurantId || restaurantId || null,
        deliveryAddress: defaultAddress,
        zoneId: zoneId || undefined,
        couponCode: inputCode,
        ...(scheduledAtIso ? { scheduledAt: scheduledAtIso } : {})
      })

      const pricingData = response?.data?.data?.pricing
      if (!pricingData) {
        toast.error("Unable to validate coupon")
        return
      }

      if (!pricingData.appliedCoupon) {
        toast.error("Invalid or unavailable coupon code")
        setCouponCode("")
        return
      }

      setPricing(pricingData)
      setCouponCode(inputCode)
      setAppliedCoupon(
        matchedCoupon || {
          code: inputCode,
          discount: pricingData.appliedCoupon.discount || 0,
          minOrder: 0,
          customerGroup: "all",
        },
      )
      setShowCoupons(false)
      const discountAmount = pricingData.appliedCoupon?.discount || 0;
      triggerCouponCelebration(discountAmount, inputCode);
    } catch (error) {
      debugError("Error applying coupon code:", error)
      toast.error("Failed to apply coupon")
    }
  }


  const handleRemoveCoupon = async () => {
    setAppliedCoupon(null)
    setCouponCode("")
    setManualCouponCode("")

    // Recalculate pricing without coupon
    if (cart.length > 0 && hasSavedAddress) {
      try {
        const items = cart.map(item => ({
          itemId: item.itemId || item.id,
          name: item.name,
          price: item.price,
          variantId: item.variantId || undefined,
          variantName: item.variantName || undefined,
          variantPrice: item.variantPrice || item.price,
          quantity: item.quantity || 1,
          image: item.image,
          description: item.description,
          isVeg: item.isVeg !== false
        }))

        const scheduledAtIso = getActiveScheduledAtIso()

        const response = await orderAPI.calculateOrder({
          items,
          restaurantId: restaurantData?._id || restaurantData?.restaurantId || restaurantId || null,
          deliveryAddress: defaultAddress,
          zoneId: zoneId || undefined,
          couponCode: null,
          ...(scheduledAtIso ? { scheduledAt: scheduledAtIso } : {})
        })

        if (response?.data?.success && response?.data?.data?.pricing) {
          setPricing(response.data.data.pricing)
        }
      } catch (error) {
        debugError("Error recalculating pricing:", error)
      }
    }
  }


  // One place that finishes any successful order (COD, wallet or paid online).
  const finishPlacedOrder = (order) => {
    pendingOnlineOrderRef.current = null
    setPlacedOrderId(String(order?._id || order?.orderId || order?.id || ""))
    setPlacedShareId(String(order?.shareTrackingId || ""))
    setShowOrderSuccess(true)
    window.dispatchEvent(new CustomEvent('order-placed', { detail: { order } }))
    clearCart()
    setNote("")
    setShowNoteInput(false)
    try {
      window.localStorage.removeItem(CART_ORDER_NOTE_STORAGE_KEY)
    } catch {
      // ignore
    }
    setIsPlacingOrder(false)
  }

  // Opens Razorpay for an order that already exists. Used for the first attempt and for "Retry payment".
  const openOnlinePayment = async (order, razorpay) => {
    const payer = userProfile || {}
    const payerPhone = String(payer.phone || "").replace(/\D/g, "").slice(-10)
    const companyName = await getCompanyNameAsync()
    const orderRef = order._id || order.orderId
    const orderMongoOrRef = order?._id || order?.id || order?.orderMongoId
    const stopSpinner = () => setIsPlacingOrder(false)
    let paymentHandled = false

    const reportOnlinePaymentFailure = (reason, code = "") => {
      if (!orderMongoOrRef && !razorpay?.orderId) return
      void orderAPI.failPayment({
        orderId: orderMongoOrRef ? String(orderMongoOrRef) : undefined,
        razorpayOrderId: razorpay?.orderId || undefined,
        reason,
        code,
      }).catch(() => {})
    }

    await initRazorpayPayment({
      key: razorpay.key,
      amount: razorpay.amount, // already in paise from backend
      currency: razorpay.currency || 'INR',
      order_id: razorpay.orderId,
      name: companyName,
      description: `Order ${orderRef} - ${RUPEE_SYMBOL}${(razorpay.amount / 100).toFixed(2)}`,
      // The person paying is the logged-in user, even when the food is for someone else.
      prefill: { name: payer.name || "", email: payer.email || "", contact: payerPhone },
      notes: { orderId: orderRef, userId: payer.id || "", restaurantId: restaurantId || "unknown" },
      handler: async (response) => {
        paymentHandled = true
        try {
          const verifyOrderId = order?._id || order?.id || order?.orderMongoId
          if (!verifyOrderId) throw new Error("Unable to verify payment: missing order id")
          const verifyResponse = await orderAPI.verifyPayment({
            orderId: verifyOrderId,
            razorpayOrderId: response.razorpay_order_id,
            razorpayPaymentId: response.razorpay_payment_id,
            razorpaySignature: response.razorpay_signature
          })
          if (!verifyResponse?.data?.success) throw new Error(verifyResponse?.data?.message || "Payment verification failed")
          finishPlacedOrder(order)
        } catch (error) {
          debugError("Payment verification error:", error)
          // Money may have been taken: keep the order so Retry/Orders can recover it, and say so clearly.
          toast.error(
            error?.response?.data?.message || error?.message ||
            "We could not confirm your payment yet. If money was deducted, it will be confirmed shortly. Check My Orders."
          , { duration: 8000 })
          stopSpinner()
        }
      },
      onError: (error) => {
        debugError("Razorpay payment error:", error)
        if (paymentHandled) return
        const isCancelled = error?.code === 'PAYMENT_CANCELLED' || error?.message === 'PAYMENT_CANCELLED'
        reportOnlinePaymentFailure(
          isCancelled ? "Payment cancelled by user" : (error?.description || error?.reason || error?.message || "Payment failed"),
          error?.code || "",
        )
        if (!isCancelled) {
          toast.error(error?.description || error?.message || "Payment failed. Please try again.")
        }
        stopSpinner()
      },
      onClose: () => {
        if (paymentHandled) return
        reportOnlinePaymentFailure("Payment cancelled by user", "PAYMENT_CANCELLED")
        pendingOnlineOrderRef.current = null
        toast.error("Payment cancelled. Please try again to place your order.")
        stopSpinner()
      }
    })
  }

  const handlePlaceOrder = async () => {
    if (isOrderingPaused) {
      toast.error(orderingPausedMessage, { duration: 9000 })
      return
    }
    const isOutsideHoursOnly = restaurantAvailability?.reason === 'outside-hours'
    const canScheduleOutsideCurrentHours =
      isScheduled &&
      isOutsideHoursOnly &&
      restaurantData?.isActive !== false &&
      restaurantData?.isAcceptingOrders !== false &&
      scheduledTimeAvailability.isValid
    if (isRestaurantOffline && !canScheduleOutsideCurrentHours) {
      toast.error("Restaurant is offline. Cannot place order.")
      return
    }
    if (isRestaurantOutOfZone) {
      toast.error("This restaurant does not deliver to your selected location.")
      return
    }

    if (!hasSavedAddress) {
      toast.error("Please choose a delivery location to continue")
      openLocationSelector()
      return
    }

    let scheduledAtIso = undefined
    if (isScheduled) {
      if (!scheduledDate || !scheduledTime) {
        toast.error("Please select both date and time to schedule your order")
        return
      }
      const scheduleDateObj = parseLocalScheduledDateTime(scheduledDate, scheduledTime)
      if (!scheduleDateObj || Number.isNaN(scheduleDateObj.getTime()) || scheduleDateObj.getTime() < Date.now()) {
        toast.error("Scheduled time has already passed. Please select a future time.")
        setShowTimeSlotModal(true)
        return
      }
      if (!scheduledTimeAvailability.isValid) {
        toast.error(scheduledTimeAvailability.message || "Invalid delivery time selected.");
        setShowTimeSlotModal(true);
        return;
      }
      scheduledAtIso = scheduleDateObj.toISOString()
    }

    if (cart.length === 0) {
      alert("Your cart is empty")
      return
    }

    if (orderForSomeoneElse && !isOtherRecipientValid) {
      toast.error("Enter the receiver's name and a valid 10-digit phone number")
      return
    }

    if (pricingError) {
      toast.error(pricingError)
      return
    }

    if (!pricing) {
      toast.error(loadingPricing ? "Calculating fees. Please wait." : "Unable to calculate fees. Selected location may be outside delivery area.")
      return
    }

    const distanceKm = pricing?.deliveryFeeBreakdown?.distanceKm || 0;
    if (distanceKm > 7 && !distanceWarningResolved) {
      setShowDistanceWarning(true);
      return;
    }

    setIsPlacingOrder(true)

    // Use API_BASE_URL from config (supports both dev and production)

    try {
      debugLog("?? Starting order placement process...")
      debugLog("?? Cart items:", cart.map(item => ({ id: item.id, name: item.name, quantity: item.quantity, price: item.price })))
      debugLog("?? Applied coupon:", appliedCoupon?.code || "None")
      debugLog("?? Delivery address:", defaultAddress?.label || defaultAddress?.city)

      // Ensure couponCode is included in pricing
      const orderPricing = {
        ...pricing,
        deliveryPartnerTip,
        total: (Number(pricing?.total) || 0) + deliveryPartnerTip,
      };

      // Add couponCode if not present but coupon is applied
      if (!orderPricing.couponCode && appliedCoupon?.code) {
        orderPricing.couponCode = appliedCoupon.code;
      }

      // Include all cart items (main items + addons)
      // Note: Addons are added as separate cart items when user clicks the + button
      const orderItems = cart.map(item => ({
        itemId: item.itemId || item.id,
        name: item.name,
        price: item.price,
        variantId: item.variantId || undefined,
        variantName: item.variantName || undefined,
        variantPrice: item.variantPrice || item.price,
        quantity: item.quantity || 1,
        image: item.image || "",
        description: item.description || "",
        isVeg: item.isVeg !== false,
        preparationTime: item.preparationTime,
        isAddon: Boolean(item.isAddon)
      }))

      debugLog("?? Order items to send:", orderItems)
      debugLog("?? Order pricing:", orderPricing)

      // Check API base URL before making request (for debugging)
      const fullUrl = `${API_BASE_URL}${API_ENDPOINTS.ORDER.CREATE}`;
      debugLog("?? Making request to:", fullUrl)
      debugLog("?? Authentication token present:", !!localStorage.getItem('accessToken') || !!localStorage.getItem('user_accessToken'))

      // CRITICAL: Validate restaurant ID before placing order
      // Ensure we're using the correct restaurant from restaurantData (most reliable)
      const finalRestaurantId = restaurantData?._id || restaurantData?.restaurantId || null;
      const finalRestaurantName = restaurantData?.name || null;

      if (!finalRestaurantId) {
        debugError('? CRITICAL: Cannot place order - Restaurant ID is missing!');
        debugError('?? Debug info:', {
          restaurantData: restaurantData ? {
            _id: restaurantData._id,
            restaurantId: restaurantData.restaurantId,
            name: restaurantData.name
          } : 'Not loaded',
          cartRestaurantId: restaurantId,
          cartRestaurantName: cart[0]?.restaurant,
          cartItems: cart.map(item => ({
            id: item.id,
            name: item.name,
            restaurant: item.restaurant,
            restaurantId: item.restaurantId
          }))
        });
        alert('Error: Restaurant information is missing. Please refresh the page and try again.');
        setIsPlacingOrder(false);
        return;
      }

      // CRITICAL: Validate that ALL cart items belong to the SAME restaurant
      const cartRestaurantIds = cart
        .map(item => item.restaurantId)
        .filter(Boolean)
        .map(id => String(id).trim()); // Normalize to string and trim

      const cartRestaurantNames = cart
        .map(item => item.restaurant)
        .filter(Boolean)
        .map(name => name.trim().toLowerCase()); // Normalize names

      // Get unique values (after normalization)
      const uniqueRestaurantIds = [...new Set(cartRestaurantIds)];
      const uniqueRestaurantNames = [...new Set(cartRestaurantNames)];

      // Check if cart has items from multiple restaurants
      // Note: If restaurant names match, allow even if IDs differ (same restaurant, different ID format)
      if (uniqueRestaurantNames.length > 1) {
        // Different restaurant names = definitely different restaurants
        debugError('? CRITICAL ERROR: Cart contains items from multiple restaurants!', {
          restaurantIds: uniqueRestaurantIds,
          restaurantNames: uniqueRestaurantNames,
          cartItems: cart.map(item => ({
            id: item.id,
            name: item.name,
            restaurant: item.restaurant,
            restaurantId: item.restaurantId
          }))
        });

        // Automatically clean cart to keep items from the restaurant matching restaurantData
        if (finalRestaurantId && finalRestaurantName) {
          debugLog('?? Auto-cleaning cart to keep items from:', finalRestaurantName);
          cleanCartForRestaurant(finalRestaurantId, finalRestaurantName);
          toast.error('Cart contained items from different restaurants. Items from other restaurants have been removed.');
        } else {
          // If restaurantData is not available, keep items from first restaurant in cart
          const firstRestaurantId = cart[0]?.restaurantId;
          const firstRestaurantName = cart[0]?.restaurant;
          if (firstRestaurantId && firstRestaurantName) {
            debugLog('?? Auto-cleaning cart to keep items from first restaurant:', firstRestaurantName);
            cleanCartForRestaurant(firstRestaurantId, firstRestaurantName);
            toast.error('Cart contained items from different restaurants. Items from other restaurants have been removed.');
          } else {
            toast.error('Cart contains items from different restaurants. Please clear cart and try again.');
          }
        }

        setIsPlacingOrder(false);
        return;
      }

      // If restaurant names match but IDs differ, that's OK (same restaurant, different ID format)
      // But log a warning in development
      if (uniqueRestaurantIds.length > 1 && uniqueRestaurantNames.length === 1) {
        if (process.env.NODE_ENV === 'development') {
          debugWarn('?? Cart items have different restaurant IDs but same name. This is OK if IDs are in different formats.', {
            restaurantIds: uniqueRestaurantIds,
            restaurantName: uniqueRestaurantNames[0]
          });
        }
      }

      // Validate that cart items' restaurantId matches the restaurantData
      if (cartRestaurantIds.length > 0) {
        const cartRestaurantId = cartRestaurantIds[0];

        // Check if cart restaurantId matches restaurantData
        const restaurantIdMatches =
          cartRestaurantId === finalRestaurantId ||
          cartRestaurantId === restaurantData?._id?.toString() ||
          cartRestaurantId === restaurantData?.restaurantId;

        if (!restaurantIdMatches) {
          debugError('? CRITICAL ERROR: Cart restaurantId does not match restaurantData!', {
            cartRestaurantId: cartRestaurantId,
            finalRestaurantId: finalRestaurantId,
            restaurantDataId: restaurantData?._id?.toString(),
            restaurantDataRestaurantId: restaurantData?.restaurantId,
            restaurantDataName: restaurantData?.name,
            cartRestaurantName: cartRestaurantNames[0]
          });
          alert(`Error: Cart items belong to "${cartRestaurantNames[0] || 'Unknown Restaurant'}" but restaurant data doesn't match. Please refresh the page and try again.`);
          setIsPlacingOrder(false);
          return;
        }
      }

      // Validate restaurant name matches
      if (cartRestaurantNames.length > 0 && finalRestaurantName) {
        const cartRestaurantName = cartRestaurantNames[0];
        if (cartRestaurantName.toLowerCase().trim() !== finalRestaurantName.toLowerCase().trim()) {
          debugError('? CRITICAL ERROR: Restaurant name mismatch!', {
            cartRestaurantName: cartRestaurantName,
            finalName: finalRestaurantName
          });
          alert(`Error: Cart items belong to "${cartRestaurantName}" but restaurant data shows "${finalRestaurantName}". Please refresh the page and try again.`);
          setIsPlacingOrder(false);
          return;
        }
      }

      // Log order details for debugging
      debugLog('? Order validation passed - Placing order with restaurant:', {
        restaurantId: finalRestaurantId,
        restaurantName: finalRestaurantName,
        restaurantDataId: restaurantData?._id,
        restaurantDataRestaurantId: restaurantData?.restaurantId,
        cartRestaurantId: cartRestaurantIds[0],
        cartRestaurantName: cartRestaurantNames[0],
        cartItemCount: cart.length
      });

      // FINAL VALIDATION: Double-check restaurantId before sending to backend
      const cartRestaurantId = cart[0]?.restaurantId;
      if (cartRestaurantId && cartRestaurantId !== finalRestaurantId &&
        cartRestaurantId !== restaurantData?._id?.toString() &&
        cartRestaurantId !== restaurantData?.restaurantId) {
        debugError('? CRITICAL: Final validation failed - restaurantId mismatch!', {
          cartRestaurantId: cartRestaurantId,
          finalRestaurantId: finalRestaurantId,
          restaurantDataId: restaurantData?._id?.toString(),
          restaurantDataRestaurantId: restaurantData?.restaurantId,
          cartRestaurantName: cart[0]?.restaurant,
          finalRestaurantName: finalRestaurantName
        });
        alert('Error: Restaurant information mismatch detected. Please refresh the page and try again.');
        setIsPlacingOrder(false);
        return;
      }

      const orderPayload = {
        items: orderItems,
        address: {
          ...defaultAddress,
          phone: recipientPhone || defaultAddress?.phone || "",
          name: recipientName,
          fullName: recipientName,
        },
        customerName: recipientName,
        customerPhone: recipientPhone || defaultAddress?.phone || "",
        ...(orderForSomeoneElse ? { orderForSomeoneElse: true, recipientName, recipientPhone } : {}),
        restaurantId: finalRestaurantId,
        restaurantName: finalRestaurantName || undefined,
        pricing: orderPricing,
        note: note || "",
        sendCutlery: sendCutlery !== false,
        paymentMethod: selectedPaymentMethod,
        // `useZone()` can return `null`. Zod expects string/undefined, not null.
        zoneId: zoneId || undefined,
        scheduledAt: scheduledAtIso,
      };
      // Log final order details (including paymentMethod for COD debugging)
      debugLog('?? FINAL: Sending order to backend with:', {
        restaurantId: finalRestaurantId,
        restaurantName: finalRestaurantName,
        itemCount: orderItems.length,
        totalAmount: orderPricing.total,
        paymentMethod: orderPayload.paymentMethod
      });

      // Check wallet balance if wallet payment selected
      if (selectedPaymentMethod === "wallet" && walletBalance < payableTotal) {
        toast.error(`Insufficient wallet balance. Required: ${RUPEE_SYMBOL}${payableTotalLabel}, Available: ${RUPEE_SYMBOL}${walletBalance.toFixed(0)}`)
        setIsPlacingOrder(false)
        return
      }

      // Online payment retry: the order already exists, so reopen payment instead of creating a duplicate.
      const cartSignature = `${finalRestaurantId}|${cart.map((i) => `${i.id}:${i.quantity}`).join(",")}|${recipientPhone}`
      const pending = pendingOnlineOrderRef.current
      if (
        selectedPaymentMethod === "razorpay" && pending &&
        pending.signature === cartSignature &&
        pending.amountPaise === Math.round((Number(orderPricing.total) || 0) * 100)
      ) {
        await openOnlinePayment(pending.order, pending.razorpay)
        return
      }
      pendingOnlineOrderRef.current = null

      // Create order in backend
      const orderResponse = await orderAPI.createOrder(orderPayload)
      const rawOrderData = orderResponse?.data?.data
      const order = rawOrderData?.order || rawOrderData || {}
      const razorpay = rawOrderData?.razorpay

      if (addOrder && order) addOrder(order)
      try {
        if (order) localStorage.setItem("lastPlacedOrder", JSON.stringify(order))
      } catch { }

      if (selectedPaymentMethod === "cash") {
        toast.success("Order placed with Cash on Delivery")
        finishPlacedOrder(order)
        return
      }

      if (selectedPaymentMethod === "wallet") {
        toast.success("Order placed with Wallet payment")
        finishPlacedOrder(order)
        try {
          const walletResponse = await userAPI.getWallet()
          if (walletResponse?.data?.success && walletResponse?.data?.data?.wallet) {
            setWalletBalance(walletResponse.data.data.wallet.balance || 0)
          }
        } catch (error) {
          debugError("Error refreshing wallet balance:", error)
        }
        return
      }

      if (!razorpay || !razorpay.orderId || !razorpay.key) {
        throw new Error(razorpay ? "Online payment is not available right now. Please pay with wallet or cash, or contact support." : "Failed to start payment. Please try again.")
      }

      pendingOnlineOrderRef.current = { order, razorpay, signature: cartSignature, amountPaise: Math.round((Number(orderPricing.total) || 0) * 100) }
      await openOnlinePayment(order, razorpay)
    } catch (error) {
      debugError("? Order creation error:", error)

      let errorMessage = "Failed to create order. Please try again."

      // Handle network errors
      if (error.code === 'ERR_NETWORK' || error.message === 'Network Error') {
        const backendUrl = API_BASE_URL.replace('/api', '');
        errorMessage = `Network Error: Cannot connect to backend server.\n\n` +
          `Expected backend URL: ${backendUrl}\n\n` +
          `Please check:\n` +
          `1. Backend server is running\n` +
          `2. Backend is accessible at ${backendUrl}\n` +
          `3. Check browser console (F12) for more details\n\n` +
          `If backend is not running, start it with:\n` +
          `cd eqosy/backend && npm start`

        debugError("?? Network Error Details:", {
          code: error.code,
          message: error.message,
          config: {
            url: error.config?.url,
            baseURL: error.config?.baseURL,
            fullUrl: error.config?.baseURL + error.config?.url,
            method: error.config?.method
          },
          backendUrl: backendUrl,
          apiBaseUrl: API_BASE_URL
        })

        // Backend disconnected - no health check (new backend in progress)
      }
      // Handle timeout errors
      else if (error.code === 'ECONNABORTED' || error.message?.includes('timeout')) {
        errorMessage = "Request timed out. The server is taking too long to respond. Please try again."
      }
      // Handle other axios errors
      else if (error.response) {
        // Server responded with error status
        errorMessage = error.response.data?.message || `Server error: ${error.response.status}`
      }
      // Handle other errors
      else if (error.message) {
        errorMessage = error.message
      }

      alert(errorMessage)
      setIsPlacingOrder(false)
    }
  }

  const handleGoToOrders = () => {
    setShowOrderSuccess(false)
    setOrderForSomeoneElse(false)
    const groceryQuery = cartContext.isGrocery ? "&vertical=grocery" : ""
    if (placedOrderId) {
      navigate(`/food/user/orders/${placedOrderId}?confirmed=true${groceryQuery}`)
    } else {
      navigate(`/food/user/orders${groceryQuery ? "?vertical=grocery" : ""}`)
    }
  }

  // While restaurant status is loading, show neutral skeleton (avoids colorful cart flash before offline state)
  if (cart.length > 0 && !restaurantFetchComplete && !showOrderSuccess && !showPlacingOrder) {
    return (
      <AnimatedPage className="min-h-screen bg-slate-50 dark:bg-[#0a0a0a]">
        <CartPageSkeleton onBack={handleBack} />
      </AnimatedPage>
    )
  }

  // Empty cart state - but don't show if order success or placing order modal is active
  if (cart.length === 0 && !showOrderSuccess && !showPlacingOrder) {
    return (
      <AnimatedPage className="min-h-screen bg-gray-50 dark:bg-[#0a0a0a]">
        <div className="bg-white dark:bg-[#1a1a1a] border-b dark:border-gray-800 sticky top-0 z-10">
          <div className="flex items-center gap-3 px-4 py-3">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
              onClick={handleBack}
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
            <span className="font-semibold text-gray-800 dark:text-white">Cart</span>
          </div>
        </div>
        <div className="flex flex-col items-center justify-center py-20 px-4">
          <div className="w-24 h-24 bg-gray-100 rounded-full flex items-center justify-center mb-4">
            <Utensils className="h-10 w-10 text-gray-400" />
          </div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-white mb-1">Your cart is empty</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mb-4 text-center">Add items from a restaurant to start a new order</p>
          <Link to="/user">
            <Button className="bg-primary-orange hover:opacity-90 text-white">Browse Restaurants</Button>
          </Link>
        </div>
      </AnimatedPage>
    )
  }

  return (
    <div className="relative min-h-screen bg-slate-50 dark:bg-[#0a0a0a]">
      {/* Header - Sticky at top */}
      <div className="bg-white dark:bg-[#1a1a1a] border-b dark:border-gray-800 sticky top-0 z-20 flex-shrink-0">
        <div className="max-w-7xl mx-auto">
          <div className="flex items-center justify-between px-3 md:px-6 py-2 md:py-3">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 md:h-8 md:w-8 flex-shrink-0 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
                onClick={handleBack}
              >
                <ArrowLeft className="h-4 w-4 md:h-5 md:w-5" />
              </Button>
              <div className="min-w-0">
                <p className="text-xs md:text-sm text-gray-500 dark:text-gray-400">{restaurantName}</p>
                <p className="text-sm md:text-base font-medium text-gray-800 dark:text-white truncate">
                  {restaurantData?.estimatedDeliveryTime || "10-15 mins"} to <span className="font-semibold">Location</span>
                  <span className="text-gray-400 dark:text-gray-500 ml-1 text-xs md:text-sm">{defaultAddress ? (formatFullAddress(defaultAddress) || defaultAddress?.formattedAddress || defaultAddress?.address || defaultAddress?.city || "Select address") : "Select address"}</span>
                </p>
              </div>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 md:h-8 md:w-8 flex-shrink-0"
              onClick={handleShare}
            >
              <Share2 className="h-4 w-4 md:h-5 md:w-5" />
            </Button>
          </div>
        </div>
      </div>

      {/* Scrollable Content Area */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden pb-44 md:pb-52">
        {/* Restaurant Closed Warning Banner */}
        {isRestaurantOffline && (
          <div className="bg-gradient-to-r from-red-600 via-rose-600 to-amber-600 text-white px-4 md:px-6 py-3.5 shadow-md flex-shrink-0">
            <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="p-2 bg-white/20 backdrop-blur-xs rounded-xl flex-shrink-0 mt-0.5">
                  <Clock className="h-5 w-5 text-white animate-pulse" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-sm md:text-base font-bold tracking-tight">Restaurant is Currently Closed</h3>
                    <span className="bg-white/20 text-white text-[10px] uppercase font-extrabold px-2 py-0.5 rounded-full">
                      Not Accepting Orders
                    </span>
                  </div>
                  <p className="text-xs text-white/90 mt-0.5">
                    <span className="font-semibold">{restaurantName}</span> is closed right now.
                    {restaurantAvailability?.openingTime && (
                      <span className="ml-1 opacity-90 font-medium">
                        (Hours: {restaurantAvailability.openingTime} - {restaurantAvailability.closingTime || "Close"})
                      </span>
                    )}
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  const suggestionsEl = document.getElementById("open-restaurant-suggestions");
                  if (suggestionsEl) {
                    suggestionsEl.scrollIntoView({ behavior: "smooth" });
                  }
                }}
                className="text-xs font-bold bg-white text-red-600 hover:bg-red-50 px-3.5 py-1.5 rounded-xl transition-colors shadow-xs flex-shrink-0 self-stretch md:self-auto text-center cursor-pointer"
              >
                View Open Outlets 👇
              </button>
            </div>
          </div>
        )}

        {/* Restaurant Outside Delivery Zone Banner (shown only when it is open; closed banner takes priority) */}
        {!isRestaurantOffline && isRestaurantOutOfZone && (
          <div className="bg-gradient-to-r from-red-600 via-rose-600 to-amber-600 text-white px-4 md:px-6 py-3.5 shadow-md flex-shrink-0">
            <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="p-2 bg-white/20 backdrop-blur-xs rounded-xl flex-shrink-0 mt-0.5">
                  <MapPin className="h-5 w-5 text-white" />
                </div>
                <div>
                  <h3 className="text-sm md:text-base font-bold tracking-tight">Doesn't Deliver to Your Location</h3>
                  <p className="text-xs text-white/90 mt-0.5">
                    <span className="font-semibold">{restaurantName}</span> is outside your current delivery zone. Change your address or order from a restaurant near you.
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  const suggestionsEl = document.getElementById("open-restaurant-suggestions");
                  if (suggestionsEl) {
                    suggestionsEl.scrollIntoView({ behavior: "smooth" });
                  }
                }}
                className="text-xs font-bold bg-white text-red-600 hover:bg-red-50 px-3.5 py-1.5 rounded-xl transition-colors shadow-xs flex-shrink-0 self-stretch md:self-auto text-center cursor-pointer"
              >
                View Nearby Restaurants 👇
              </button>
            </div>
          </div>
        )}

        {/* Selected Address Far Distance Warning Banner */}
        {selectedAddressDistanceKm > 0.5 && (
          <div className="bg-amber-100/90 dark:bg-amber-950/50 border-b border-amber-200/80 dark:border-amber-900/50 px-4 md:px-6 py-2.5 flex-shrink-0 transition-all">
            <div className="max-w-7xl mx-auto flex items-center gap-2 text-xs md:text-sm font-semibold text-amber-900 dark:text-amber-200">
              <AlertCircle className="h-4 w-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
              <span>
                Selected address is <span className="underline font-bold">{selectedAddressDistanceKm} km</span> away from your location
              </span>
            </div>
          </div>
        )}

        {/* Savings Banner */}
        {savings > 0 && (
          <div className="bg-blue-100 dark:bg-blue-900/20 px-4 md:px-6 py-2 md:py-3 flex-shrink-0">
            <div className="max-w-7xl mx-auto">
              <p className="text-sm md:text-base font-medium text-blue-800 dark:text-blue-200">
                Saved {RUPEE_SYMBOL}{Math.round(savings)} on this order
              </p>
            </div>
          </div>
        )}

        <div className="max-w-7xl mx-auto px-4 md:px-6 py-4 md:py-6">
          <div className="max-w-3xl mx-auto">
            {/* Main Cart Content */}
            <div className="space-y-2 md:space-y-4">
              {/* Cart Items */}
              <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-4 md:py-5 rounded-2xl md:rounded-3xl shadow-sm border border-slate-100 dark:border-gray-800">
                <div className="space-y-3 md:space-y-4">
                  {cart.map((item) => {
                    const isVeg = determineIsVeg(item);
                    return (
                      <div key={item.id} className="flex items-start gap-3 md:gap-4">
                        {/* Veg/Non-veg indicator */}
                        <div className={`w-4 h-4 md:w-5 md:h-5 border-2 ${isVeg ? 'border-green-600' : 'border-red-600'} flex items-center justify-center mt-1 flex-shrink-0`}>
                          <div className={`w-2 h-2 md:w-2.5 md:h-2.5 rounded-full ${isVeg ? 'bg-green-600' : 'bg-red-600'}`} />
                        </div>

                        <div className="flex-1 min-w-0">
                          <p className="text-sm md:text-base font-medium text-gray-800 dark:text-gray-200 leading-tight">{item.name}</p>
                          {item.variantName ? (
                            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">{item.variantName}</p>
                          ) : null}
                        </div>

                        <div className="flex items-center gap-3 md:gap-4">
                          {/* Quantity controls */}
                          <div className="flex items-center border border-[color:var(--app-primary,#EB590E)] dark:border-[color:var(--app-primary,#EB590E)]/50 rounded">
                            <button
                              className="px-2 md:px-3 py-1 text-[color:var(--app-primary,#EB590E)] dark:text-[color:var(--app-primary,#EB590E)] hover:bg-orange-50 dark:hover:bg-[color:var(--app-primary,#EB590E)]/10"
                              onClick={() => updateQuantity(item.id, item.quantity - 1)}
                            >
                              <Minus className="h-3 w-3 md:h-4 md:w-4" />
                            </button>
                            <span className="px-2 md:px-3 text-sm md:text-base font-semibold text-[color:var(--app-primary,#EB590E)] dark:text-[color:var(--app-primary,#EB590E)] min-w-[20px] md:min-w-[24px] text-center">
                              {item.quantity}
                            </span>
                            <button
                              className="px-2 md:px-3 py-1 text-[color:var(--app-primary,#EB590E)] dark:text-[color:var(--app-primary,#EB590E)] hover:bg-orange-50 dark:hover:bg-[color:var(--app-primary,#EB590E)]/10"
                              onClick={() => updateQuantity(item.id, item.quantity + 1)}
                            >
                              <Plus className="h-3 w-3 md:h-4 md:w-4" />
                            </button>
                          </div>

                          <p className="text-sm md:text-base font-medium text-gray-800 dark:text-gray-200 min-w-[50px] md:min-w-[70px] text-right">
                            {RUPEE_SYMBOL}{((item.price || 0) * (item.quantity || 1)).toFixed(0)}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {isRestaurantOffline && (
                  <div className="mt-4 p-3 bg-red-50 dark:bg-red-950/20 text-red-600 dark:text-red-400 rounded-xl flex items-center gap-2 border border-red-100 dark:border-red-900/50">
                    <div className="w-2 h-2 rounded-full bg-red-600 dark:bg-red-400 animate-pulse" />
                    <span className="text-xs md:text-sm font-semibold">Restaurant is offline</span>
                  </div>
                )}

                {/* Add more items */}
                <button
                  onClick={handleBack}
                  className="flex items-center gap-2 mt-4 md:mt-6 text-[color:var(--app-primary,#EB590E)] dark:text-[color:var(--app-primary,#EB590E)]"
                >
                  <Plus className="h-4 w-4 md:h-5 md:w-5" />
                  <span className="text-sm md:text-base font-medium">Add more items</span>
                </button>
              </div>


              {/* Note & Cutlery */}
              <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-4 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800 flex flex-col sm:flex-row gap-3">
                <button
                  onClick={() => setShowNoteInput(!showNoteInput)}
                  className="flex-1 flex items-center gap-2 px-3 md:px-4 py-2 md:py-3 border border-gray-200 dark:border-gray-700 rounded-lg md:rounded-xl text-sm md:text-base text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  <FileText className="h-4 w-4 md:h-5 md:w-5" />
                  <span className="truncate">{note || "Add a note for the delivery partner"}</span>
                </button>
                <button
                  onClick={() => setSendCutlery(!sendCutlery)}
                  className={`flex items-center gap-2 px-3 md:px-4 py-2 md:py-3 border rounded-lg md:rounded-xl text-sm md:text-base ${sendCutlery ? 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300' : 'border-[color:var(--app-primary,#EB590E)] dark:border-[color:var(--app-primary,#EB590E)]/50 text-[color:var(--app-primary,#EB590E)] dark:text-[color:var(--app-primary,#EB590E)] bg-[#FFF2EB] dark:bg-[color:var(--app-primary,#EB590E)]/10'}`}
                >
                  <Utensils className="h-4 w-4 md:h-5 md:w-5" />
                  <span className="whitespace-nowrap">
                    {sendCutlery ? "Send cutlery" : "Don't send cutlery"}
                  </span>
                </button>
              </div>

              {/* Note Input */}
              {showNoteInput && (
                <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-3 md:py-4 rounded-lg md:rounded-xl border border-slate-100 dark:border-gray-800">
                  <p className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-2">
                    Delivery instructions
                  </p>
                  <textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Eg. Call when outside, ring bell once, leave at gate"
                    className="w-full border border-gray-200 dark:border-gray-700 rounded-lg md:rounded-xl p-3 md:p-4 text-sm md:text-base resize-none h-20 md:h-24 focus:outline-none focus:border-[color:var(--app-primary,#EB590E)] dark:focus:border-[color:var(--app-primary,#EB590E)] bg-white dark:bg-[#0a0a0a] text-gray-900 dark:text-gray-100"
                    maxLength={240}
                  />
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <p className="text-[11px] text-gray-500 dark:text-gray-400">
                      Ye note order ke saath save hoga aur assigned delivery partner ko dikh sakta hai.
                    </p>
                    <span className="text-[11px] text-gray-400 dark:text-gray-500 whitespace-nowrap">
                      {note.length}/240
                    </span>
                  </div>
                </div>
              )}

              {/* Complete your meal section - Approved Addons */}
              {visibleAddons.length > 0 && (
                <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-5 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800">
                  <div className="flex items-center gap-2 md:gap-3 mb-3 md:mb-4">
                    <div className="w-6 h-6 md:w-8 md:h-8 bg-gray-100 dark:bg-gray-800 rounded flex items-center justify-center">
                      <Sparkles className="h-4 w-4 md:h-5 md:w-5 text-[color:var(--app-primary,#EB590E)]" />
                    </div>
                    <span className="text-sm md:text-base font-semibold text-gray-800 dark:text-gray-200">Complete your meal with</span>
                  </div>
                  {loadingAddons ? (
                    <div className="flex gap-3 md:gap-4 overflow-x-auto pb-2 -mx-4 md:-mx-6 px-4 md:px-6 scrollbar-hide">
                      {[1, 2, 3].map((i) => (
                        <div key={i} className="flex-shrink-0 w-28 md:w-36 animate-pulse">
                          <div className="w-full h-28 md:h-36 bg-gray-200 dark:bg-gray-700 rounded-lg md:rounded-xl" />
                          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded mt-2" />
                          <div className="h-3 bg-gray-200 dark:bg-gray-700 rounded mt-1 w-2/3" />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex gap-3 md:gap-4 overflow-x-auto pb-2 -mx-4 md:-mx-6 px-4 md:px-6 scrollbar-hide">
                      {visibleAddons.map((addon) => (
                        <div key={addon.id} className="flex-shrink-0 w-28 md:w-36">
                          <div className="relative bg-gray-100 dark:bg-gray-800 rounded-lg md:rounded-xl overflow-hidden">
                            <img
                              src={addon.image || (addon.images && addon.images[0]) || "https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=200&h=200&fit=crop"}
                              alt={addon.name}
                              className="w-full h-28 md:h-36 object-cover rounded-lg md:rounded-xl"
                              onError={(e) => {
                                e.target.onerror = null
                                e.target.src = "https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=200&h=200&fit=crop"
                              }}
                            />
                            <div className="absolute top-1 md:top-2 left-1 md:left-2">
                              <div className={`w-3.5 h-3.5 md:w-4 md:h-4 bg-white border flex items-center justify-center rounded ${addon.foodType === 'Non-Veg' ? 'border-red-500' : 'border-green-600'}`}>
                                <div className={`w-1.5 h-1.5 md:w-2 md:h-2 rounded-full ${addon.foodType === 'Non-Veg' ? 'bg-red-500' : 'bg-green-600'}`} />
                              </div>
                            </div>
                            <button
                              onClick={() => {
                                // Use restaurant info from existing cart items to ensure format consistency
                                const cartRestaurantId = cart[0]?.restaurantId || restaurantId;
                                const cartRestaurantName = cart[0]?.restaurant || restaurantName;

                                if (!cartRestaurantId || !cartRestaurantName) {
                                  debugError('? Cannot add addon: Missing restaurant information', {
                                    cartRestaurantId,
                                    cartRestaurantName,
                                    restaurantId,
                                    restaurantName,
                                    cartItem: cart[0]
                                  });
                                  toast.error('Restaurant information is missing. Please refresh the page.');
                                  return;
                                }

                                addToCart({
                                  id: addon.id,
                                  name: addon.name,
                                  price: addon.price,
                                  image: addon.image || (addon.images && addon.images[0]) || "",
                                  description: addon.description || "",
                                  isVeg: addon.foodType !== 'Non-Veg',
                                  foodType: addon.foodType === 'Non-Veg' ? 'Non-Veg' : 'Veg',
                                  restaurant: cartRestaurantName,
                                  restaurantId: cartRestaurantId,
                                  isAddon: true
                                });
                              }}
                              className="absolute bottom-1 md:bottom-2 right-1 md:right-2 w-6 h-6 md:w-7 md:h-7 bg-white border border-[color:var(--app-primary,#EB590E)] rounded flex items-center justify-center shadow-sm hover:bg-orange-50 dark:hover:bg-orange-900/20 transition-colors"
                            >
                              <Plus className="h-3.5 w-3.5 md:h-4 md:w-4 text-[color:var(--app-primary,#EB590E)]" />
                            </button>
                          </div>
                          <p className="text-xs md:text-sm font-medium text-gray-800 dark:text-gray-200 mt-1.5 md:mt-2 line-clamp-2 leading-tight">{addon.name}</p>
                          {addon.description && (
                            <p className="text-xs md:text-sm text-gray-500 dark:text-gray-400 mt-0.5 line-clamp-1">{addon.description}</p>
                          )}
                          <p className="text-xs md:text-sm text-gray-800 dark:text-gray-200 font-semibold mt-0.5">{RUPEE_SYMBOL}{addon.price}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Coupon Section */}
              <div className="bg-white dark:bg-[#1a1a1a] rounded-2xl overflow-hidden border border-slate-100 dark:border-gray-800 shadow-sm flex flex-col">
                {isPricingAvailable && deliveryFee === 0 && (
                  <div className="px-4 py-3 md:px-6 md:py-4 border-b border-dashed border-gray-200 dark:border-gray-800 flex items-center gap-3 bg-[#f4fcf7] dark:bg-green-900/10">
                    <CheckCircle2 className="h-5 w-5 text-green-600 fill-green-600/20" />
                    <span className="text-sm font-semibold text-gray-800 dark:text-gray-200">Delivery fee waived</span>
                  </div>
                )}

                {/* Applied Coupon View */}
                {appliedCoupon ? (
                  <div className="px-4 py-3 md:px-6 md:py-4 flex items-center justify-between">
                    <div className="flex items-start gap-3">
                      <Percent className="h-5 w-5 text-[color:var(--app-primary,#EB590E)] mt-0.5" />
                      <div>
                        <p className="text-sm font-semibold text-gray-800 dark:text-gray-200">'{appliedCoupon.code}' applied</p>
                        <p className="text-xs text-[color:var(--app-primary,#EB590E)] font-medium mt-0.5">You saved {RUPEE_SYMBOL}{Math.round(discount)}</p>
                      </div>
                    </div>
                    <button onClick={handleRemoveCoupon} className="text-[color:var(--app-primary,#EB590E)] text-xs font-semibold px-2 hover:underline">REMOVE</button>
                  </div>
                ) : (
                  /* Available / Input View */
                  <div className="px-4 py-3 md:px-6 md:py-4 flex flex-col gap-3">
                    <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-800 pb-2">
                      <div className="flex items-center gap-2">
                        <Tag className="h-4 w-4 text-[color:var(--app-primary,#EB590E)]" />
                        <span className="text-sm font-bold text-gray-900 dark:text-white uppercase tracking-wide">Coupons & Offers</span>
                      </div>
                      {availableCoupons.length > 0 && (
                        <span className="bg-gradient-to-r from-[color:var(--app-primary,#EB590E)] to-amber-500 text-white text-[10px] font-black uppercase px-2 py-0.5 rounded-full tracking-wider shadow-sm">
                          {availableCoupons.length} OFFER{availableCoupons.length > 1 ? 'S' : ''} AVAILABLE
                        </span>
                      )}
                    </div>

                    {loadingCoupons ? (
                      <p className="text-sm text-gray-500">Loading offers...</p>
                    ) : availableCoupons.length > 0 ? (
                      <div className="flex flex-col gap-3">
                        {availableCoupons.map((coupon, idx) => {
                          const isLocked = subtotal < coupon.minOrder || (coupon.customerGroup === "new" && userOrderCount > 0);
                          if (idx > 0 && !showCoupons) return null;

                          return (
                            <div key={coupon.code || idx} className="flex items-start justify-between p-3 rounded-xl bg-orange-50/50 dark:bg-orange-950/20 border border-orange-200/60 dark:border-orange-900/40">
                              <div className="flex items-start gap-2.5 flex-1 min-w-0">
                                <div className="mt-0.5 bg-[color:var(--app-primary,#EB590E)] text-white p-1 rounded-md shrink-0">
                                  <Percent className="h-3.5 w-3.5" />
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap mb-0.5">
                                    <span className="bg-[color:var(--app-primary,#EB590E)]/15 text-[color:var(--app-primary,#EB590E)] font-black text-[10px] uppercase px-1.5 py-0.5 rounded tracking-wider">
                                      OFFER
                                    </span>
                                    <span className="text-xs font-mono font-bold text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 px-1.5 py-0.5 rounded">
                                      {coupon.code}
                                    </span>
                                  </div>
                                  <p className="text-sm font-semibold text-gray-800 dark:text-gray-200 leading-tight">
                                    {coupon.discountDisplay || `Save ${RUPEE_SYMBOL}${coupon.discount}`}
                                  </p>
                                  {coupon.customerGroup === "new" ? (
                                    <p className="text-[11px] text-[color:var(--app-primary,#EB590E)] mt-0.5">First-time users only</p>
                                  ) : isLocked ? (
                                    <p className="text-xs text-blue-600 font-medium mt-0.5">Add items worth {RUPEE_SYMBOL}{(coupon.minOrder - subtotal).toFixed(0)} more to unlock</p>
                                  ) : (
                                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 line-clamp-1">{coupon.description}</p>
                                  )}
                                </div>
                              </div>
                              <button
                                className="border border-[color:var(--app-primary,#EB590E)] text-[color:var(--app-primary,#EB590E)] dark:hover:bg-[color:var(--app-primary,#EB590E)]/10 rounded px-3 py-1.5 text-xs font-semibold uppercase tracking-wider disabled:opacity-40 disabled:cursor-not-allowed ml-2 shrink-0 bg-white dark:bg-[#1a1a1a] shadow-sm hover:bg-orange-50"
                                onClick={() => handleApplyCoupon(coupon)}
                                disabled={isLocked}
                              >
                                APPLY
                              </button>
                            </div>
                          );
                        })}

                        {availableCoupons.length > 1 && (
                          <button
                            onClick={() => setShowCoupons(!showCoupons)}
                            className="text-xs text-[color:var(--app-primary,#EB590E)] font-bold hover:underline flex items-center justify-center gap-1 pt-1"
                          >
                            {showCoupons ? "Hide additional offers" : `View all ${availableCoupons.length} offers`}
                            <ChevronRight className={`h-3.5 w-3.5 transition-transform ${showCoupons ? "rotate-90" : ""}`} />
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-3 py-2">
                        <Percent className="h-5 w-5 text-gray-400" />
                        <p className="text-sm text-gray-500">No offers available for this order</p>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Delivery Time */}
              <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-5 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800">
                <div className="flex items-start gap-3 md:gap-4">
                  <div className="mt-0.5">
                    <Zap className="h-5 w-5 text-green-600 fill-green-600/20" />
                  </div>
                  <div className="flex-1">
                    <p className="text-base text-gray-800 dark:text-gray-200">
                      Delivery in <span className="text-green-600 font-bold">{restaurantData?.estimatedDeliveryTime || "15-20 mins"}</span>
                    </p>
                    <p className="text-sm text-gray-600 dark:text-gray-400 mt-1 flex items-center gap-1">
                      Want this later?
                      <button
                        onClick={() => {
                          if (!isScheduled) {
                            const today = new Date();
                            const todayStr = new Date(today.getTime() - (today.getTimezoneOffset() * 60000)).toISOString().split('T')[0];
                            setScheduledDate(todayStr);
                          } else {
                            setScheduledDate("");
                            setScheduledTime("");
                          }
                          setIsScheduled(!isScheduled);
                        }}
                        className="border-b border-dashed border-gray-500 font-medium outline-none text-[color:var(--app-primary,#EB590E)]"
                      >
                        Schedule it
                      </button>
                    </p>
                  </div>
                </div>

                {isScheduled && (
                  <div className="mt-5 space-y-4 pt-4 border-t border-gray-100 dark:border-gray-800">
                    <div className="flex flex-col sm:flex-row gap-3">
                      <div className="flex-1">
                        <label className="block text-xs font-bold text-gray-500 dark:text-gray-400 mb-1.5 uppercase tracking-wider">Select Date</label>
                        <input
                          type="date"
                          min={new Date().toLocaleDateString('en-CA')}
                          max={new Date(Date.now() + 86400000).toLocaleDateString('en-CA')}
                          value={scheduledDate}
                          onChange={(e) => setScheduledDate(e.target.value)}
                          className="w-full text-sm font-semibold p-3 border border-gray-200 dark:border-gray-700 rounded-xl bg-slate-50 dark:bg-[#0a0a0a] text-gray-900 dark:text-gray-100 focus:outline-none focus:border-[color:var(--app-primary,#EB590E)]"
                        />
                      </div>
                      <div className="flex-1">
                        <label className="block text-xs font-bold text-gray-500 dark:text-gray-400 mb-1.5 uppercase tracking-wider">Scheduled Delivery Time</label>
                        <button
                          type="button"
                          onClick={() => setShowTimeSlotModal(true)}
                          className={`w-full flex items-center justify-between text-sm font-bold p-3 rounded-xl transition-all shadow-sm ${!scheduledTimeAvailability.isValid
                              ? 'border-2 border-red-500 bg-red-50 dark:bg-red-950/30 text-red-600 dark:text-red-400'
                              : 'border border-[color:var(--app-primary,#EB590E)] bg-orange-50/50 dark:bg-orange-950/20 text-[color:var(--app-primary,#EB590E)] hover:bg-orange-100/60'
                            }`}
                        >
                          <div className="flex items-center gap-2">
                            <Clock className={`w-4 h-4 ${!scheduledTimeAvailability.isValid ? 'text-red-600 dark:text-red-400' : 'text-[color:var(--app-primary,#EB590E)]'}`} />
                            <span>
                              {(() => {
                                if (!scheduledTime) return "Choose delivery time";
                                const [hStr, mStr] = scheduledTime.split(':');
                                let h = parseInt(hStr, 10);
                                if (isNaN(h)) return scheduledTime;
                                const period = h >= 12 ? 'PM' : 'AM';
                                const display12 = h % 12 || 12;
                                return `${display12}:${mStr || '00'} ${period}`;
                              })()}
                            </span>
                          </div>
                          <ChevronDown className={`h-4 w-4 ${!scheduledTimeAvailability.isValid ? 'text-red-600 dark:text-red-400' : 'text-[color:var(--app-primary,#EB590E)]'}`} />
                        </button>
                        {!scheduledTimeAvailability.isValid && (
                          <div className="mt-2 p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs font-bold text-red-700 dark:text-red-300 flex items-center gap-1.5 shadow-xs">
                            <AlertCircle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
                            <span>{scheduledTimeAvailability.message || 'Invalid delivery time selected.'} Tap to change.</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Delivery Address */}
              <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-5 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800">
                <div className="flex items-start justify-between w-full text-left">
                  <div className="flex items-start gap-4 flex-1">
                    <div className="bg-orange-50 dark:bg-orange-900/20 p-2 rounded-xl mt-0.5">
                      <MapPin className="h-5 w-5 text-[color:var(--app-primary,#EB590E)]" />
                    </div>
                    <div className="flex-1">
                      <div className="flex flex-col">
                        <p className="text-sm md:text-base text-gray-800 dark:text-gray-200">
                          Delivery at{" "}
                          <span className="font-semibold">
                            {deliveryAddressMode === "current" ? "Current location" : "Location"}
                          </span>
                        </p>
                        {deliveryAddressMode === "current" ? (
                          <div className="mt-1">
                            {currentLocationLoading || !currentLocationAddress ? (
                              <p className="text-xs md:text-sm text-gray-500 dark:text-gray-400 animate-pulse">
                                Finding your current address...
                              </p>
                            ) : (
                              <p className="text-xs md:text-sm text-gray-500 dark:text-gray-400 line-clamp-2">
                                {formatFullAddress(currentLocationAddress) ||
                                  currentLocationAddress?.formattedAddress ||
                                  currentLocationAddress?.address ||
                                  "Add delivery address"}
                              </p>
                            )}
                            <div className="mt-1 flex items-center gap-2">
                              <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] md:text-[11px] font-semibold bg-[#FFF2EB] text-[color:var(--app-primary,#EB590E)] dark:bg-[color:var(--app-primary,#EB590E)]/10 dark:text-[color:var(--app-primary,#EB590E)] border border-[color:var(--app-primary,#EB590E)]/30">
                                GPS enabled
                              </span>
                            </div>
                          </div>
                        ) : (
                          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 line-clamp-2 pr-4">
                            {defaultAddress ? (formatFullAddress(defaultAddress) || defaultAddress?.formattedAddress || defaultAddress?.address || "Add delivery address") : "Add delivery address"}
                          </p>
                        )}
                      </div>
                      {!hasSavedAddress && (
                        <p className="text-sm text-[color:var(--app-primary,#EB590E)] mt-2 font-medium">
                          Select a delivery location to continue
                        </p>
                      )}
                      {/* Address Selection Buttons */}
                      <div className="flex flex-wrap gap-2 mt-3">
                        {["Home", "Work", "Other"].map((label) => {
                          const normalizedLabel = normalizeAddressLabel(label)
                          const addressExists = addresses.some(addr => normalizeAddressLabel(addr.label) === normalizedLabel)
                          return (
                            <button
                              key={label}
                              onClick={(e) => {
                                e.preventDefault()
                                e.stopPropagation()
                                if (label === "Other") {
                                  openLocationSelector()
                                } else {
                                  handleSelectAddressByLabel(label)
                                }
                              }}
                              disabled={label !== "Other" && !addressExists}
                              className={`text-xs px-4 py-1.5 rounded-full font-semibold transition-all ${label === "Other" || addressExists
                                  ? 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-gray-800 dark:text-gray-300 cursor-pointer'
                                  : 'bg-gray-50 text-gray-400 border border-gray-100 cursor-not-allowed dark:bg-gray-900'
                                }`}
                            >
                              {label}
                            </button>
                          )
                        })}
                      </div>
                      {addresses.length > 0 && (
                        <div className="mt-4 space-y-3">
                          {addresses.map((address) => {
                            const addressId = getAddressId(address)
                            const isSelected = addressId && addressId === selectedAddressId
                            return (
                              <button
                                key={addressId || `${address.label}-${address.street}-${address.city}`}
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  handleSelectSavedAddress(address)
                                }}
                                className={`w-full text-left rounded-xl border-2 p-3 transition-colors ${isSelected
                                  ? "border-[color:var(--app-primary,#EB590E)] bg-orange-50/50 dark:bg-[color:var(--app-primary,#EB590E)]/5"
                                  : "border-slate-100 dark:border-gray-800 hover:border-slate-200"
                                  }`}
                              >
                                <div className="flex items-start justify-between gap-3">
                                  <div className="min-w-0">
                                    <p className="text-sm font-bold text-gray-900 dark:text-gray-100">
                                      {getDisplayAddressLabel(address.label)}
                                    </p>
                                    <p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2 mt-1">
                                      {formatFullAddress(address) || address.address || "Address details"}
                                    </p>
                                  </div>
                                  {isSelected && (
                                    <span className="text-[10px] bg-[color:var(--app-primary,#EB590E)] text-white px-2 py-0.5 rounded uppercase font-bold tracking-wider whitespace-nowrap">
                                      Selected
                                    </span>
                                  )}
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={openLocationSelector}
                    className="p-2 text-[color:var(--app-primary,#EB590E)] bg-orange-50 rounded-full hover:bg-orange-100 transition-colors dark:bg-orange-900/20 dark:hover:bg-orange-900/40"
                    aria-label="Open location selector"
                  >
                    <ChevronRight className="h-5 w-5" />
                  </button>
                </div>
              </div>

              {/* Contact / Order for someone else */}
              <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-4 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800">
                <div className="flex items-center gap-2 mb-3">
                  <Phone className="h-4 w-4 md:h-5 md:w-5 text-gray-500 dark:text-gray-400" />
                  <p className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Who is this order for?</p>
                </div>
                <div className="grid grid-cols-2 gap-1 rounded-xl bg-gray-100 dark:bg-[#111111] p-1">
                  {[
                    { id: false, label: "Myself" },
                    { id: true, label: "Someone else" },
                  ].map((opt) => (
                    <button
                      key={String(opt.id)}
                      type="button"
                      onClick={() => {
                        setOrderForSomeoneElse(opt.id)
                        pendingOnlineOrderRef.current = null
                      }}
                      className={`rounded-lg py-2 text-sm font-semibold transition-all ${orderForSomeoneElse === opt.id
                        ? "bg-white dark:bg-[#2a2a2a] text-[color:var(--app-primary,#EB590E)] shadow-sm"
                        : "text-gray-500 dark:text-gray-400"
                        }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {!orderForSomeoneElse ? (
                  <div className="mt-3 flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm md:text-base text-gray-800 dark:text-gray-200 font-medium">
                        {recipientName}, <span className="font-semibold">{recipientPhone || "+91-XXXXXXXXXX"}</span>
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Order recipient details</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIsEditingRecipient((prev) => !prev)}
                      className="text-[color:var(--app-primary,#EB590E)] text-xs md:text-sm font-semibold whitespace-nowrap"
                    >
                      {isEditingRecipient ? "Done" : "Change"}
                    </button>
                  </div>
                ) : (
                  <div className="mt-3 space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Receiver's name</label>
                      <input
                        type="text"
                        value={otherRecipient.name}
                        maxLength={80}
                        onChange={(e) => setOtherRecipient((prev) => ({ ...prev, name: e.target.value }))}
                        placeholder="Name of the person receiving the order"
                        className="w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111111] px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:border-[color:var(--app-primary,#EB590E)]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Receiver's phone number</label>
                      <div className="flex items-center gap-2">
                        <span className="rounded-xl border border-gray-200 dark:border-gray-700 px-3 py-2.5 text-sm text-gray-600 dark:text-gray-300">+91</span>
                        <input
                          type="tel"
                          inputMode="numeric"
                          value={otherRecipient.phone}
                          onChange={(e) => setOtherRecipient((prev) => ({ ...prev, phone: e.target.value.replace(/\D/g, "").slice(-10) }))}
                          placeholder="10-digit mobile number"
                          className="w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111111] px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:border-[color:var(--app-primary,#EB590E)]"
                        />
                      </div>
                      {otherRecipient.phone && !/^[6-9]\d{9}$/.test(otherPhoneDigits) && (
                        <p className="mt-1 text-[11px] text-red-500">Enter a valid 10-digit mobile number</p>
                      )}
                    </div>
                    <p className="text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
                      The delivery partner will call and hand the food to this person. After you order, you get a link to share with them so they can track the order live.
                    </p>
                  </div>
                )}

                {!orderForSomeoneElse && isEditingRecipient && (
                  <div className="mt-4 pt-4 border-t border-dashed border-gray-200 dark:border-gray-800 space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Name</label>
                      <input
                        type="text"
                        value={recipientDetails.name}
                        onChange={(e) => setRecipientDetails((prev) => ({ ...prev, name: e.target.value }))}
                        placeholder="Enter your name"
                        className="w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111111] px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:border-[color:var(--app-primary,#EB590E)]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Phone Number</label>
                      <input
                        type="tel"
                        value={recipientDetails.phone}
                        onChange={(e) => setRecipientDetails((prev) => ({ ...prev, phone: sanitizeRecipientPhone(e.target.value) }))}
                        placeholder="Enter your phone"
                        className="w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111111] px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:border-[color:var(--app-primary,#EB590E)]"
                      />
                    </div>
                  </div>
                )}
              </div>
              {/* Gratitude Corner - Delivery partner tip */}
              <div className="space-y-2">
                <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-gray-400 dark:text-gray-500 px-1">
                  Gratitude Corner
                </p>
                <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-5 py-4 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-base font-bold text-gray-900 dark:text-white">Tip your delivery partner</h3>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 leading-relaxed">
                        Your kindness means a lot! 100% of your tip will go directly to them.
                      </p>
                    </div>
                    <div className="text-3xl shrink-0" aria-hidden="true">🛵</div>
                  </div>

                  <div className="mt-4 flex flex-wrap gap-2">
                    {TIP_PRESET_AMOUNTS.map((amount) => {
                      const isSelected = deliveryPartnerTip === amount && !showCustomTipInput
                      return (
                        <button
                          key={amount}
                          type="button"
                          onClick={() => {
                            setSelectedDeliveryTip(amount)
                            setShowCustomTipInput(false)
                            setCustomTipInput("")
                          }}
                          className={`min-w-[64px] rounded-xl border px-4 py-2.5 text-sm font-bold transition-all ${isSelected
                            ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300"
                            : "border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#222222] text-gray-800 dark:text-gray-100"
                            }`}
                        >
                          {RUPEE_SYMBOL}{amount}
                        </button>
                      )
                    })}
                    <button
                      type="button"
                      onClick={() => {
                        const isCustomActive = deliveryPartnerTip > 0 && !TIP_PRESET_AMOUNTS.includes(deliveryPartnerTip);
                        if (showCustomTipInput) {
                          setShowCustomTipInput(false);
                        } else {
                          setShowCustomTipInput(true);
                          setCustomTipInput(isCustomActive ? String(deliveryPartnerTip) : "");
                        }
                      }}
                      className={`rounded-xl border px-4 py-2.5 text-sm font-bold transition-all inline-flex items-center gap-1.5 ${showCustomTipInput || (deliveryPartnerTip > 0 && !TIP_PRESET_AMOUNTS.includes(deliveryPartnerTip))
                          ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300"
                          : "border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#222222] text-gray-800 dark:text-gray-100"
                        }`}
                    >
                      {deliveryPartnerTip > 0 && !TIP_PRESET_AMOUNTS.includes(deliveryPartnerTip)
                        ? `${RUPEE_SYMBOL}${deliveryPartnerTip}`
                        : "Other"}
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {showCustomTipInput && (
                    <div className="mt-3 flex items-center gap-2 w-full min-w-0">
                      <input
                        type="number"
                        min="0"
                        step="1"
                        value={customTipInput}
                        onChange={(e) => setCustomTipInput(e.target.value)}
                        placeholder="Enter tip amount"
                        className="flex-1 min-w-0 rounded-xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-[#111111] px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const next = Math.max(0, Number(customTipInput) || 0)
                          setSelectedDeliveryTip(next)
                          setShowCustomTipInput(false)
                        }}
                        className="shrink-0 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-95 px-5 py-2.5 text-sm font-bold text-white shadow-sm transition-all cursor-pointer whitespace-nowrap"
                      >
                        Apply
                      </button>
                    </div>
                  )}

                  <div className="mt-4 flex items-center justify-between gap-3">
                    <label className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={saveTipPreference}
                        onChange={(e) => setSaveTipPreference(e.target.checked)}
                        className="rounded border-emerald-300 text-emerald-600 focus:ring-emerald-500"
                      />
                      Save my preference for next order
                    </label>
                    {deliveryPartnerTip > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDeliveryTip(0)
                          setShowCustomTipInput(false)
                          setCustomTipInput("")
                        }}
                        className="text-xs font-bold text-emerald-600 dark:text-emerald-400"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
              </div>
              {/* Bill Details */}
              <div className="bg-white dark:bg-[#1a1a1a] px-4 md:px-6 py-5 rounded-2xl shadow-sm border border-slate-100 dark:border-gray-800">
                <button
                  onClick={() => setShowBillDetails(!showBillDetails)}
                  className="flex items-center justify-between w-full"
                >
                  <div className="flex items-center gap-3 md:gap-4">
                    <FileText className="h-5 w-5 text-gray-500 dark:text-gray-400" />
                    <div className="text-left">
                      <div className="flex items-center gap-2 flex-wrap mb-0.5">
                        <span className="text-base text-gray-800 dark:text-gray-200 font-semibold tracking-wide">Total Bill</span>
                        {savings > 0 ? (
                          <>
                            <span className="text-base text-gray-400 dark:text-gray-500 line-through font-medium">{RUPEE_SYMBOL}{Math.round(total + savings)}</span>
                            <span className="text-base font-bold text-gray-900 dark:text-white">{RUPEE_SYMBOL}{payableTotalLabel}</span>
                            <span className="text-[11px] bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 px-2 py-0.5 rounded text-center ml-1 font-semibold border border-blue-200 dark:border-blue-800">
                              You saved {RUPEE_SYMBOL}{Math.round(savings)}
                            </span>
                          </>
                        ) : (
                          <span className="text-base font-bold text-gray-900 dark:text-white">{RUPEE_SYMBOL}{payableTotalLabel}</span>
                        )}
                      </div>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Incl. taxes and charges</p>
                    </div>
                  </div>
                  <ChevronRight className={`h-5 w-5 text-gray-400 transition-transform ${showBillDetails ? 'rotate-90' : ''}`} />
                </button>

                {showBillDetails && (
                  <div className="mt-4 pt-4 border-t border-dashed border-gray-200 dark:border-gray-800 space-y-3">
                    <div className="flex justify-between text-sm">
                      <span className="text-gray-600 dark:text-gray-400">Item Total</span>
                      <span className="text-gray-800 dark:text-gray-200 font-medium">{RUPEE_SYMBOL}{subtotal.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between items-start text-sm py-1">
                      <div className="flex flex-col">
                        <button
                          onClick={() => setShowDeliveryFeeModal(true)}
                          className="text-gray-800 dark:text-gray-200 font-medium hover:text-gray-900 dark:hover:text-white transition-colors underline decoration-dotted underline-offset-4 decoration-gray-400 dark:decoration-gray-500 text-left w-fit"
                        >
                          Delivery partner fee ({getCartFormattedDistance()})
                        </button>
                        <span className="text-xs text-gray-500 dark:text-gray-400 mt-1.5 font-medium">Goes to them for their time and effort</span>
                      </div>
                      <span className={isPricingAvailable && deliveryFee === 0 ? "text-[color:var(--app-primary,#EB590E)] font-medium mt-0.5" : "text-gray-800 dark:text-gray-200 font-medium mt-0.5"}>
                        {isPricingAvailable ? (deliveryFee === 0 ? "FREE" : `${RUPEE_SYMBOL}${deliveryFee.toFixed(2)}`) : "-"}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm items-center">
                      <button
                        onClick={() => setShowPlatformFeeModal(true)}
                        className="text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 transition-colors underline decoration-dotted underline-offset-4 decoration-gray-400 dark:decoration-gray-500"
                      >
                        Platform Fee
                      </button>
                      <span className={isPricingAvailable && platformFee === 0 ? "text-[color:var(--app-primary,#EB590E)] font-medium" : "text-gray-800 dark:text-gray-200 font-medium"}>
                        {isPricingAvailable ? (platformFee === 0 ? "FREE" : `${RUPEE_SYMBOL}${platformFee.toFixed(2)}`) : "-"}
                      </span>
                    </div>
                    {deliveryPartnerTip > 0 && (
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-600 dark:text-gray-400">Delivery partner tip</span>
                        <span className="text-gray-800 dark:text-gray-200 font-medium">{RUPEE_SYMBOL}{deliveryPartnerTip.toFixed(2)}</span>
                      </div>
                    )}
                    {surgeAmount > 0 && (
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-600 dark:text-gray-400">{surgeTitle}</span>
                        <span className="text-gray-800 dark:text-gray-200 font-medium">{RUPEE_SYMBOL}{surgeAmount.toFixed(2)}</span>
                      </div>
                    )}
                    {additionalCharges.map((charge) => (
                      <div key={charge.chargeId || charge.name} className="text-sm">
                        <div className="flex justify-between">
                          <span className="text-gray-600 dark:text-gray-400">{charge.name}</span>
                          <span className={charge.isFree ? "text-[color:var(--app-primary,#EB590E)] font-medium" : "text-gray-800 dark:text-gray-200 font-medium"}>
                            {charge.isFree ? charge.freeLabel : `${RUPEE_SYMBOL}${Number(charge.chargedAmount).toFixed(2)}`}
                          </span>
                        </div>
                        {charge.message && (
                          <p className={`text-xs mt-1 font-medium ${charge.isFree ? "text-green-600 dark:text-green-400" : "text-gray-500 dark:text-gray-400"}`}>
                            {charge.message}
                          </p>
                        )}
                      </div>
                    ))}
                    {!customerFees.isGrocery && (
                      <div className="flex justify-between items-start text-sm py-1">
                        <div className="flex flex-col">
                          <button
                            onClick={() => setShowGstModal(true)}
                            className="text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 transition-colors underline decoration-dotted underline-offset-4 decoration-gray-400 dark:decoration-gray-500 text-left w-fit"
                          >
                            GST and Restaurant Charges
                          </button>
                          <span className="text-xs text-gray-500 dark:text-gray-400 mt-1 font-medium">goes to government</span>
                        </div>
                        <span className="text-gray-800 dark:text-gray-200 font-medium mt-0.5">{isPricingAvailable ? `${RUPEE_SYMBOL}${gstCharges.toFixed(2)}` : "-"}</span>
                      </div>
                    )}
                    {isPricingAvailable && Number(pricing?.roundOff || 0) !== 0 && (
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-600 dark:text-gray-400">Round off</span>
                        <span className="text-gray-800 dark:text-gray-200 font-medium">
                          {Number(pricing.roundOff) > 0 ? "+" : "-"}{RUPEE_SYMBOL}{Math.abs(Number(pricing.roundOff)).toFixed(2)}
                        </span>
                      </div>
                    )}
                    {discount > 0 && (
                      <div className="flex justify-between text-sm text-[color:var(--app-primary,#EB590E)] font-medium">
                        <span>Coupon Discount</span>
                        <span>-{RUPEE_SYMBOL}{Math.round(discount)}</span>
                      </div>
                    )}
                    {appliedPrepaidDiscount > 0 && (
                      <div className="flex justify-between text-sm text-green-600 dark:text-green-400 font-medium">
                        <span>
                          Prepaid Discount
                          {prepaidDiscountType === "percentage" && prepaidDiscountValue > 0 ? ` (${prepaidDiscountValue}%)` : ""}
                        </span>
                        <span>-{RUPEE_SYMBOL}{formatRupees(appliedPrepaidDiscount)}</span>
                      </div>
                    )}
                    {isPricingAvailable && isCashSelected && codChargeTotal > 0 && (
                      customerFees.isGrocery ? (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-600 dark:text-gray-400">COD Charge</span>
                          <span className="text-gray-800 dark:text-gray-200 font-medium">{RUPEE_SYMBOL}{codChargeTotal.toFixed(2)}</span>
                        </div>
                      ) : (
                        <>
                          <div className="flex justify-between text-sm">
                            <span className="text-gray-600 dark:text-gray-400">COD Charge</span>
                            <span className="text-gray-800 dark:text-gray-200 font-medium">{RUPEE_SYMBOL}{codChargeAmount.toFixed(2)}</span>
                          </div>
                          <div className="flex justify-between text-sm">
                            <span className="text-gray-600 dark:text-gray-400">GST on COD charge ({codChargeGstRate}%)</span>
                            <span className="text-gray-800 dark:text-gray-200 font-medium">{RUPEE_SYMBOL}{codChargeGst.toFixed(2)}</span>
                          </div>
                        </>
                      )
                    )}
                    <div className="flex justify-between text-base font-bold pt-3 mt-1 border-t border-gray-100 dark:border-gray-800 text-gray-900 dark:text-white">
                      <span>To Pay</span>
                      <span>{RUPEE_SYMBOL}{payableTotalLabel}</span>
                    </div>
                    {isPricingAvailable && codChargeTotal > 0 && (
                      <p className={`text-xs font-semibold mt-1 ${isCashSelected ? "text-gray-500 dark:text-gray-400" : "text-green-600 dark:text-green-400"}`}>
                        {isCashSelected
                          ? `Pay online and save ${RUPEE_SYMBOL}${formatRupees(codChargeTotal)} COD charge.`
                          : `You save ${RUPEE_SYMBOL}${formatRupees(codChargeTotal)} COD charge by paying online.`}
                      </p>
                    )}
                    {isPricingAvailable && prepaidDiscountAmount > 0 && (
                      <p className={`text-xs font-semibold mt-1 ${isPrepaidSelected ? "text-green-600 dark:text-green-400" : "text-gray-500 dark:text-gray-400"}`}>
                        {isPrepaidSelected
                          ? `You save ${RUPEE_SYMBOL}${formatRupees(appliedPrepaidDiscount)} with prepaid discount.`
                          : `Pay online or via wallet to get ${RUPEE_SYMBOL}${formatRupees(prepaidDiscountAmount)} prepaid discount.`}
                      </p>
                    )}
                    {isPricingAvailable && prepaidDiscountEnabled && prepaidDiscountAmount === 0 && prepaidDiscountValue > 0 && prepaidDiscountMinOrder > Number(pricing?.subtotal || 0) && (
                      <p className="text-xs font-semibold mt-1 text-gray-500 dark:text-gray-400">
                        {`Add ${RUPEE_SYMBOL}${Math.ceil(prepaidDiscountMinOrder - Number(pricing?.subtotal || 0))} more to unlock ${prepaidDiscountType === "percentage" ? `${prepaidDiscountValue}%` : `${RUPEE_SYMBOL}${formatRupees(prepaidDiscountValue)}`} prepaid discount.`}
                      </p>
                    )}
                    {pricingError && (
                      <div className="mt-3 p-3.5 bg-red-50 dark:bg-red-950/40 rounded-2xl border border-red-200 dark:border-red-800 flex items-start gap-3 shadow-xs">
                        <AlertCircle className="h-5 w-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                        <div>
                          <p className="text-xs font-bold text-red-800 dark:text-red-300">Delivery Unavailable</p>
                          <p className="text-xs text-red-600 dark:text-red-400 mt-0.5 leading-snug">{pricingError}</p>
                        </div>
                      </div>
                    )}
                    {!isUserAuthenticated && (
                      <div className="mt-3 p-3 bg-amber-50 dark:bg-amber-950/40 rounded-2xl border border-amber-200 dark:border-amber-800 flex items-center justify-between gap-3 shadow-xs">
                        <div className="flex items-center gap-2">
                          <AlertCircle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="text-xs font-semibold text-amber-800 dark:text-amber-300 leading-tight">
                            Login required to calculate fees, taxes & place order
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={handleLoginRedirect}
                          className="text-xs font-bold bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white px-3 py-1.5 rounded-xl shadow-xs transition-transform active:scale-95 whitespace-nowrap shrink-0"
                        >
                          Login
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Cancellation Policy */}
              <div className="bg-linear-to-r from-amber-50/80 to-orange-50/80 dark:from-amber-950/20 dark:to-orange-950/20 p-5 rounded-3xl border border-amber-200/70 dark:border-amber-900/40 shadow-xs mt-4 relative overflow-hidden group">
                <div className="flex items-start gap-3.5">
                  <div className="w-9 h-9 rounded-2xl bg-amber-500/10 dark:bg-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 shrink-0">
                    <ShieldAlert className="w-5 h-5 stroke-[2.2]" />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <p className="text-[11px] font-black uppercase tracking-widest text-amber-700 dark:text-amber-400">
                        Cancellation Policy
                      </p>
                      <span className="text-[9px] font-black bg-amber-200/60 dark:bg-amber-900/60 text-amber-900 dark:text-amber-300 px-2 py-0.5 rounded-full uppercase tracking-wider">
                        Notice
                      </span>
                    </div>
                    <p className="text-xs font-semibold text-gray-700 dark:text-gray-300 leading-relaxed">
                      {cancellationPolicyText || "A cancellation charge will apply as per configured rules once order is confirmed."}
                    </p>
                  </div>
                </div>
              </div>

              {/* Open Restaurants Suggestions when offline or outside the delivery zone */}
              {(isRestaurantOffline || isRestaurantOutOfZone) && (
                <div id="open-restaurant-suggestions" className="mt-6 mb-6 p-4 md:p-6 bg-gradient-to-br from-orange-50/90 to-amber-50/50 dark:from-orange-950/20 dark:to-amber-950/10 border border-orange-200/80 dark:border-orange-900/40 rounded-3xl shadow-sm">
                  <div className="flex items-center justify-between mb-4">
                    <div>
                      <h3 className="text-base md:text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
                        <Sparkles className="w-5 h-5 text-orange-500" />
                        Currently Open Restaurants Nearby
                      </h3>
                      <p className="text-xs text-gray-600 dark:text-gray-400 mt-0.5">
                        Order from these open outlets right now for quick delivery
                      </p>
                    </div>
                    <Link
                      to="/food/user"
                      className="text-xs font-bold text-orange-600 dark:text-orange-400 hover:underline flex items-center gap-1"
                    >
                      View All <ChevronRight className="w-3.5 h-3.5" />
                    </Link>
                  </div>

                  {loadingSuggestions ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {[1, 2, 3, 4].map((i) => (
                        <div key={i} className="h-24 bg-gray-200/70 dark:bg-gray-800/60 rounded-2xl animate-pulse" />
                      ))}
                    </div>
                  ) : openSuggestions.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {openSuggestions.map((resto) => {
                        const rId = resto._id || resto.restaurantId
                        const img = resto.profileImage || resto.coverImages?.[0] || "https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=400"
                        const slug = resto.slug || rId

                        return (
                          <div
                            key={rId}
                            onClick={() => navigate(`/food/user/restaurants/${slug}`)}
                            className="bg-white dark:bg-[#1f1f1f] p-3.5 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-xs hover:shadow-md transition-all cursor-pointer flex items-center gap-3.5 group"
                          >
                            <img
                              src={img}
                              alt={resto.restaurantName || resto.name}
                              className="w-16 h-16 rounded-xl object-cover flex-shrink-0 group-hover:scale-105 transition-transform"
                              onError={(e) => { e.target.src = 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=400' }}
                            />
                            <div className="flex-1 min-w-0">
                              <h4 className="font-bold text-sm text-gray-900 dark:text-white truncate group-hover:text-orange-600 transition-colors">
                                {resto.restaurantName || resto.name}
                              </h4>
                              <p className="text-xs text-gray-500 dark:text-gray-400 truncate mt-0.5">
                                {Array.isArray(resto.cuisines) ? resto.cuisines.join(", ") : resto.cuisines || "Multi-cuisine"}
                              </p>
                              <div className="flex items-center gap-2 mt-1.5 text-[11px]">
                                <span className="bg-green-600 text-white font-bold px-1.5 py-0.5 rounded flex items-center gap-0.5 text-[10px]">
                                  ★ {resto.rating ? Number(resto.rating).toFixed(1) : "4.2"}
                                </span>
                                <span className="text-gray-500 dark:text-gray-400">
                                  {resto.estimatedDeliveryTime || "25-30 mins"}
                                </span>
                              </div>
                            </div>
                            <ChevronRight className="w-4 h-4 text-gray-400 group-hover:text-orange-500 flex-shrink-0" />
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="text-center py-6 bg-white dark:bg-[#1a1a1a] rounded-2xl border border-gray-100 dark:border-gray-800">
                      <p className="text-xs text-gray-500 dark:text-gray-400">No other open restaurants found right now in your area.</p>
                      <Link to="/food/user" className="mt-2 inline-block text-xs font-bold text-orange-600 hover:underline">
                        Go to Home
                      </Link>
                    </div>
                  )}
                </div>
              )}

            </div>
          </div>
        </div>
      </div>

      {/* Bottom Sticky - Place Order */}
      <div
        className="bg-white dark:bg-[#1a1a1a] border-t dark:border-gray-800 shadow-lg z-30 flex-shrink-0 fixed bottom-0 left-0 right-0"
        style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
      >
        <div className="max-w-7xl mx-auto px-4 md:px-6 py-3 md:py-4">
          <div className="w-full max-w-lg mx-auto space-y-3">
            {/* Pay Using - Slim Pro UI */}
            <div
              className="flex items-center justify-between p-2 bg-gray-50 dark:bg-[#222222] rounded-xl border border-gray-100 dark:border-gray-800 cursor-pointer hover:bg-gray-100 dark:hover:bg-[#282828] active:scale-[0.98] transition-all duration-200 shadow-sm"
              onClick={() => setShowPaymentSheet(true)}
            >
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-orange-100/80 dark:bg-orange-900/40 flex items-center justify-center flex-shrink-0">
                  {selectedPaymentMethod === "wallet" ? (
                    <Wallet className="h-5 w-5 text-[color:var(--app-primary,#EB590E)]" />
                  ) : selectedPaymentMethod === "razorpay" ? (
                    <Zap className="h-5 w-5 text-[color:var(--app-primary,#EB590E)]" />
                  ) : (
                    <Banknote className="h-5 w-5 text-[color:var(--app-primary,#EB590E)]" />
                  )}
                </div>
                <div className="leading-tight">
                  <p className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400 font-bold opacity-80">
                    PAYING WITH
                  </p>
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-bold text-gray-800 dark:text-gray-100">
                      {selectedPaymentLabel}
                    </p>
                    {selectedPaymentMethod === "wallet" && (
                      <p className="text-[10px] text-green-600 dark:text-green-400 font-bold bg-green-50 dark:bg-green-900/20 px-1 rounded">
                        {RUPEE_SYMBOL}{walletBalance.toFixed(0)}
                      </p>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-0.5 text-[color:var(--app-primary,#EB590E)] font-bold text-[11px] uppercase tracking-widest bg-orange-50 dark:bg-orange-900/20 px-2.5 py-1 rounded-lg">
                CHANGE <ChevronRight className="h-3.5 w-3.5" />
              </div>
            </div>

            {pricing?.codRestaurantEnabled === false && (
              <p className="text-xs font-semibold text-red-500 px-1">
                {Number(pricing?.codRestaurantMaxAmount) > 0
                  ? `This restaurant accepts COD only for orders up to ${RUPEE_SYMBOL}${pricing.codRestaurantMaxAmount}.`
                  : "This restaurant doesn't accept COD orders."}
              </p>
            )}

            {/* Place Order Button */}
            <button
              onClick={
                !isUserAuthenticated
                  ? handleLoginRedirect
                  : isOrderingPaused
                  ? () => toast.error(orderingPausedMessage, { duration: 9000 })
                  : isRestaurantOffline
                  ? () => toast.error("Restaurant is currently closed. Please order from an open outlet.")
                  : isRestaurantOutOfZone
                  ? () => toast.error("This restaurant does not deliver to your selected location.")
                  : pricingError
                  ? () => toast.error(pricingError)
                  : handlePlaceOrder
              }
              disabled={isUserAuthenticated && !isOrderingPaused && (isPlacingOrder || loadingPricing || !!pricingError || (hasSavedAddress && !isPricingAvailable) || (selectedPaymentMethod === "wallet" && walletBalance < total) || isRestaurantOffline || isRestaurantOutOfZone)}
              className={`w-full ${
                isOrderingPaused || isRestaurantOffline || isRestaurantOutOfZone || pricingError
                  ? "bg-gray-400 dark:bg-gray-700 cursor-not-allowed shadow-none"
                  : "bg-gradient-to-r from-[color:var(--app-primary,#EB590E)] to-[#E23744] hover:from-[color:var(--app-secondary,#D94F0C)] hover:to-[#CF2834] shadow-lg shadow-[color:var(--app-primary,#EB590E)]/30"
              } text-white px-6 h-12 md:h-14 rounded-2xl font-bold disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-between transition-transform active:scale-[0.98]`}
            >
              {(selectedPaymentMethod === "razorpay" || selectedPaymentMethod === "wallet" || selectedPaymentMethod === "cash") && (
                <div className="text-left flex flex-col justify-center border-r-[1.5px] border-white/20 pr-4">
                  <span className="text-xs md:text-sm font-semibold text-white/90">{RUPEE_SYMBOL}{payableTotalLabel}</span>
                  <span className="text-[9px] md:text-[10px] uppercase font-bold tracking-wider text-white/80 mt-[-2px]">Total</span>
                </div>
              )}
              <div className="flex items-center gap-1 mx-auto text-sm md:text-lg tracking-wide">
                {!isUserAuthenticated
                  ? "Login to Place Order"
                  : isOrderingPaused
                  ? "Orders Paused In Your Area"
                  : isRestaurantOffline
                  ? "Restaurant Closed"
                  : isRestaurantOutOfZone
                  ? "Doesn't Deliver Here"
                  : pricingError
                  ? (/outside|service zone/i.test(String(pricingError)) ? "Location Outside Delivery Zone" : "Cart needs an update")
                  : isPlacingOrder
                  ? "Processing..."
                  : loadingPricing
                  ? "Calculating Fees..."
                  : !hasSavedAddress
                  ? "Select Address"
                  : selectedPaymentMethod === "razorpay"
                  ? (pendingOnlineOrderRef.current ? "Retry Payment" : `Pay ${RUPEE_SYMBOL}${Math.round(total)}`)
                  : "Place Order"}
                <div className="flex align-center h-full">
                  <ChevronRight className="h-4 w-4 md:h-5 md:w-5" />
                </div>
              </div>
            </button>
          </div>
        </div>
      </div>

      {/* Placing Order Modal */}
      {showPlacingOrder && (
        <div className="fixed inset-0 z-[60] h-screen w-screen overflow-hidden">
          {/* Backdrop */}
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />

          {/* Modal Sheet */}
          <div
            className="absolute bottom-0 left-0 right-0 bg-white rounded-t-3xl shadow-2xl overflow-hidden"
            style={{ animation: 'slideUpModal 0.4s cubic-bezier(0.16, 1, 0.3, 1)' }}
          >
            <div className="px-6 py-8">
              {/* Title */}
              <h2 className="text-2xl font-bold text-gray-900 mb-6">Placing your order</h2>

              {/* Payment Info */}
              <div className="flex items-center gap-4 mb-5">
                <div className="w-14 h-14 rounded-xl border border-gray-200 flex items-center justify-center bg-white shadow-sm">
                  <CreditCard className="w-6 h-6 text-gray-600" />
                </div>
                <div>
                  <p className="text-lg font-semibold text-gray-900">
                    {selectedPaymentMethod === "razorpay"
                      ? `Pay ${RUPEE_SYMBOL}${Math.round(total)} online (Razorpay)`
                      : selectedPaymentMethod === "wallet"
                        ? `Pay ${RUPEE_SYMBOL}${Math.round(total)} from Wallet`
                        : `Pay on delivery (COD)`}
                  </p>
                </div>
              </div>

              {/* Delivery Address */}
              <div className="flex items-center gap-4 mb-8">
                <div className="w-14 h-14 rounded-xl border border-gray-200 flex items-center justify-center bg-gray-50">
                  <svg className="w-7 h-7 text-gray-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                    <path d="M9 22V12h6v10" />
                  </svg>
                </div>
                <div>
                  <p className="text-lg font-semibold text-gray-900">Delivering to Location</p>
                  <p className="text-sm text-gray-600 mt-1">
                    {defaultAddress ? (formatFullAddress(defaultAddress) || defaultAddress?.formattedAddress || defaultAddress?.address || "Address") : "Add address"}
                  </p>
                  <p className="text-sm text-gray-500">
                    {defaultAddress ? (formatFullAddress(defaultAddress) || "Address") : "Address"}
                  </p>
                </div>
              </div>

              {/* Progress Bar */}
              <div className="relative mb-6">
                <div className="h-2.5 bg-gray-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-[color:var(--app-primary,#EB590E)] to-[color:var(--app-secondary,#D94F0C)] rounded-full transition-all duration-100 ease-linear"
                    style={{
                      width: `${orderProgress}%`,
                      boxShadow: '0 0 10px rgba(235, 89, 14, 0.5)'
                    }}
                  />
                </div>
                {/* Animated shimmer effect */}
                <div
                  className="absolute inset-0 h-2.5 rounded-full overflow-hidden pointer-events-none"
                  style={{
                    background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.4), transparent)',
                    animation: 'shimmer 1.5s infinite',
                    width: `${orderProgress}%`
                  }}
                />
              </div>

              {/* Cancel Button */}
              <button
                onClick={() => {
                  setShowPlacingOrder(false)
                  setIsPlacingOrder(false)
                }}
                className="w-full text-right"
              >
                <span className="text-[color:var(--app-primary,#EB590E)] font-semibold text-base hover:text-[color:var(--app-secondary,#D94F0C)] transition-colors">
                  CANCEL
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Order Success Celebration Page */}
      {showOrderSuccess && (
        <div
          className="fixed inset-0 z-[70] bg-white dark:bg-[#0a0a0a] flex flex-col items-center justify-center h-screen w-screen overflow-hidden"
          style={{ animation: 'fadeIn 0.3s ease-out' }}
        >
          {/* Confetti Background */}
          <div className="absolute inset-0 overflow-hidden pointer-events-none">
            {/* Animated confetti pieces */}
            {[...Array(50)].map((_, i) => (
              <div
                key={i}
                className="absolute w-3 h-3 rounded-sm"
                style={{
                  left: `${Math.random() * 100}%`,
                  top: `-10%`,
                  backgroundColor: ['var(--app-primary,#EB590E)', '#3b82f6', '#f59e0b', '#ef4444', 'var(--app-secondary,#D94F0C)', '#ec4899'][Math.floor(Math.random() * 6)],
                  animation: `confettiFall ${2 + Math.random() * 2}s linear ${Math.random() * 2}s infinite`,
                  transform: `rotate(${Math.random() * 360}deg)`,
                }}
              />
            ))}
          </div>

          {/* Success Content */}
          <div className="relative z-10 flex flex-col items-center px-6">
            {/* Success Tick Circle */}
            <div
              className="relative mb-8"
              style={{ animation: 'scaleIn 0.5s cubic-bezier(0.34, 1.56, 0.64, 1) 0.2s both' }}
            >
              {/* Outer ring animation */}
              <div
                className="absolute inset-0 w-32 h-32 rounded-full border-4 border-green-500 dark:border-green-400"
                style={{
                  animation: 'ringPulse 1.5s ease-out infinite',
                  opacity: 0.3
                }}
              />
              {/* Main circle */}
              <div className="w-32 h-32 bg-gradient-to-br from-green-500 to-green-600 dark:from-green-500 dark:to-emerald-500 rounded-full flex items-center justify-center shadow-2xl shadow-green-200/60 dark:shadow-green-900/40">
                <svg
                  className="w-16 h-16 text-white"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ animation: 'checkDraw 0.5s ease-out 0.5s both' }}
                >
                  <path d="M5 12l5 5L19 7" className="check-path" />
                </svg>
              </div>
              {/* Sparkles */}
              {[...Array(6)].map((_, i) => (
                <div
                  key={i}
                  className="absolute w-2 h-2 bg-yellow-400 dark:bg-yellow-300 rounded-full"
                  style={{
                    top: '50%',
                    left: '50%',
                    animation: `sparkle 0.6s ease-out ${0.3 + i * 0.1}s both`,
                    transform: `rotate(${i * 60}deg) translateY(-80px)`,
                  }}
                />
              ))}
            </div>

            {/* Location Info */}
            <div
              className="text-center"
              style={{ animation: 'slideUp 0.5s ease-out 0.6s both' }}
            >
              <div className="flex items-center justify-center gap-2 mb-2">
                <div className="w-5 h-5 text-red-500 dark:text-red-400">
                  <svg viewBox="0 0 24 24" fill="currentColor">
                    <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z" />
                  </svg>
                </div>
                <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
                  {defaultAddress
                    ? (
                      defaultAddress?.street ||
                      defaultAddress?.additionalDetails ||
                      String(defaultAddress?.formattedAddress || "").split(",")[0]?.trim() ||
                      String(defaultAddress?.address || "").split(",")[0]?.trim() ||
                      defaultAddress?.city
                    )
                    : "Your Location"}
                </h2>
              </div>
              <p className="text-gray-500 dark:text-gray-400 text-base">
                {defaultAddress
                  ? (
                    formatFullAddress(defaultAddress) ||
                    defaultAddress?.formattedAddress ||
                    defaultAddress?.address ||
                    [defaultAddress?.city, defaultAddress?.state].filter(Boolean).join(", ") ||
                    "Delivery Address"
                  )
                  : "Delivery Address"}
              </p>
            </div>

            {/* Order Placed Message */}
            <div
              className="mt-12 text-center"
              style={{ animation: 'slideUp 0.5s ease-out 0.8s both' }}
            >
              <h3 className="text-3xl font-bold text-[color:var(--app-primary,#EB590E)] dark:text-orange-400 mb-2">Order Placed!</h3>
              <p className="text-gray-600 dark:text-gray-300">Your delicious food is on its way</p>
            </div>

            {orderForSomeoneElse && placedShareId && (() => {
              const trackUrl = `${window.location.origin}/food/user/track-shared/${placedShareId}`
              const msg = `Hi ${recipientName}, I ordered food for you from ${restaurantName}. Track your order live here: ${trackUrl}`
              return (
                <div className="mt-8 w-full max-w-sm rounded-2xl border border-orange-100 dark:border-gray-800 bg-orange-50/60 dark:bg-[#1a1a1a] p-4 text-center" style={{ animation: 'slideUp 0.5s ease-out 0.9s both' }}>
                  <p className="text-sm font-semibold text-gray-900 dark:text-white">Share tracking link with {recipientName}</p>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">They can open it without logging in and see exactly where the order is.</p>
                  <div className="mt-3 flex gap-2">
                    <a
                      href={`https://wa.me/91${recipientPhone}?text=${encodeURIComponent(msg)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="flex-1 rounded-xl bg-green-600 py-2.5 text-sm font-bold text-white"
                    >
                      WhatsApp
                    </a>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          if (navigator.share) await navigator.share({ title: "Track my order", text: msg, url: trackUrl })
                          else { await navigator.clipboard.writeText(trackUrl); toast.success("Link copied") }
                        } catch { /* user closed the share sheet */ }
                      }}
                      className="flex-1 rounded-xl border border-gray-300 dark:border-gray-700 py-2.5 text-sm font-bold text-gray-800 dark:text-gray-100"
                    >
                      Share
                    </button>
                    <button
                      type="button"
                      onClick={async () => { try { await navigator.clipboard.writeText(trackUrl); toast.success("Link copied") } catch { toast.error("Could not copy the link") } }}
                      className="rounded-xl border border-gray-300 dark:border-gray-700 px-4 py-2.5 text-sm font-bold text-gray-800 dark:text-gray-100"
                      aria-label="Copy tracking link"
                    >
                      Copy
                    </button>
                  </div>
                </div>
              )
            })()}

            {/* Action Button */}
            <button
              onClick={handleGoToOrders}
              className="mt-10 bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white font-semibold py-4 px-12 rounded-xl shadow-lg shadow-orange-200/70 dark:shadow-orange-950/40 transition-all hover:shadow-xl hover:scale-105"
              style={{ animation: 'slideUp 0.5s ease-out 1s both' }}
            >
              Track Your Order
            </button>
          </div>
        </div>
      )}

      {/* Payment Selection Bottom Sheet */}
      <AnimatePresence>
        {showPaymentSheet && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowPaymentSheet(false)}
              className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[100]"
            />
            <motion.div
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 30, stiffness: 350 }}
              className="fixed bottom-0 left-0 right-0 bg-white dark:bg-[#1a1a1a] rounded-t-[2rem] z-[101] shadow-2xl overflow-hidden max-h-[82vh] md:max-h-[60vh] flex flex-col"
              style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
            >
              <div className="p-5 md:p-6 flex flex-col h-full min-h-0">
                {/* Compact Drag handle */}
                <div className="w-10 h-1 bg-gray-200 dark:bg-gray-800 rounded-full mx-auto mb-5" />

                <div className="flex items-center justify-between mb-5">
                  <div>
                    <h2 className="text-xl font-extrabold text-gray-900 dark:text-white leading-none">Payment Method</h2>
                    <p className="text-[11px] font-bold text-gray-400 uppercase tracking-tighter mt-1">Select how you want to pay</p>
                  </div>
                  <button
                    onClick={() => setShowPaymentSheet(false)}
                    className="w-8 h-8 flex items-center justify-center bg-gray-100 dark:bg-gray-800 rounded-full hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
                  >
                    <X className="w-4 h-4 text-gray-500" />
                  </button>
                </div>

                <div className="space-y-3 overflow-y-auto pr-1 custom-scrollbar pb-4 flex-1 min-h-0">
                  {[
                    {
                      id: 'razorpay',
                      name: 'Pay Online',
                      description: prepaidDiscountAmount > 0
                        ? `UPI, Cards, Netbanking - Save ${RUPEE_SYMBOL}${formatRupees(prepaidDiscountAmount)}`
                        : 'UPI, Cards, Netbanking - pay in one tap',
                      icon: <Zap className="w-5 h-5" />,
                      color: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/40 dark:text-emerald-400',
                      selectedColor: 'bg-emerald-500 text-white',
                      badge: prepaidDiscountAmount > 0 ? `SAVE ${RUPEE_SYMBOL}${formatRupees(prepaidDiscountAmount)}` : 'SECURE'
                    },
                    {
                      id: 'wallet',
                      name: 'Quick Wallet',
                      description: prepaidDiscountAmount > 0
                        ? `Pay from your wallet - Save ${RUPEE_SYMBOL}${formatRupees(prepaidDiscountAmount)}`
                        : 'Pay from your wallet',
                      icon: <Wallet className="w-5 h-5" />,
                      color: 'bg-blue-50 text-blue-600 dark:bg-blue-900/40 dark:text-blue-400',
                      selectedColor: 'bg-blue-500 text-white',
                      ...(prepaidDiscountAmount > 0 ? { badge: `SAVE ${RUPEE_SYMBOL}${formatRupees(prepaidDiscountAmount)}` } : {}),
                      subInfo: `Bal: ${RUPEE_SYMBOL}${walletBalance.toFixed(0)}`,
                      disabled: walletBalance < walletPayableTotal,
                      disabledText: 'Low Balance'
                    },
                    {
                      id: 'cash',
                      name: 'Cash on Delivery',
                      description: pricing?.codRestaurantEnabled === false ? (Number(pricing?.codRestaurantMaxAmount) > 0 ? `This restaurant accepts COD only for orders up to ${RUPEE_SYMBOL}${pricing.codRestaurantMaxAmount}` : "This restaurant doesn't accept COD orders.") : (pricing?.codLimit != null && total >= pricing.codLimit) ? `COD is available only for orders below ${RUPEE_SYMBOL}${pricing.codLimit}` : pricing?.codBlocked ? `Unavailable until your ${RUPEE_SYMBOL}${pricing.codBlockedAmount} cancellation charge is paid` : codChargeTotal > 0 ? `Pay when order arrives · +${RUPEE_SYMBOL}${formatRupees(codChargeTotal)} COD charge${customerFees.isGrocery ? "" : " (incl. GST)"}` : 'Pay when order arrives',
                      disabled: pricing?.codRestaurantEnabled === false || (pricing?.codLimit != null && total >= pricing.codLimit) || Boolean(pricing?.codBlocked),
                      disabledText: pricing?.codRestaurantEnabled === false ? (Number(pricing?.codRestaurantMaxAmount) > 0 ? 'Order too high' : 'Not available') : (pricing?.codLimit != null && total >= pricing.codLimit) ? 'Order too high' : 'Pay charges first',
                      icon: <Banknote className="w-5 h-5" />,
                      color: 'bg-orange-50 text-orange-600 dark:bg-orange-900/40 dark:text-orange-400',
                      selectedColor: 'bg-orange-500 text-white'
                    }
                  ].map((option) => (
                    <button
                      key={option.id}
                      onClick={() => {
                        if (!option.disabled) {
                          setSelectedPaymentMethod(option.id)
                          setShowPaymentSheet(false)
                        }
                      }}
                      className={`w-full flex items-center justify-between p-4 rounded-2xl border-2 transition-all duration-300 group ${selectedPaymentMethod === option.id
                        ? 'border-[color:var(--app-primary,#EB590E)] bg-[color:var(--app-primary,#EB590E)] shadow-lg shadow-orange-500/30'
                        : 'border-gray-100 dark:border-gray-800/80 bg-white dark:bg-[#222222] hover:border-orange-200 dark:hover:border-orange-900/30 shadow-sm'
                        } ${option.disabled ? 'opacity-40 grayscale-[0.8] cursor-not-allowed' : 'cursor-pointer active:scale-[0.98]'}`}
                    >
                      <div className="flex items-center gap-4">
                        <div className={`w-11 h-11 rounded-xl flex items-center justify-center transition-all duration-300 ${selectedPaymentMethod === option.id
                          ? 'bg-white/20 text-white'
                          : option.color
                          }`}>
                          {option.icon}
                        </div>
                        <div className="text-left">
                          <div className="flex items-center gap-2">
                            <span className={`text-sm font-black tracking-tight leading-none transition-colors ${selectedPaymentMethod === option.id ? 'text-white' : 'text-gray-900 dark:text-gray-100'
                              }`}>
                              {option.name}
                            </span>
                            {option.badge && (
                              <span className={`text-[8px] font-black px-1.5 py-0.5 rounded-full shadow-sm tracking-wider ${selectedPaymentMethod === option.id
                                ? 'bg-white/20 text-white'
                                : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400'
                                }`}>
                                {option.badge}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 mt-1">
                            <p className={`text-[11px] font-bold transition-colors ${selectedPaymentMethod === option.id ? 'text-white/80' : 'text-gray-400'
                              }`}>
                              {option.description}
                            </p>
                            {option.subInfo && !option.disabled && (
                              <>
                                <span className={`w-1 h-1 rounded-full ${selectedPaymentMethod === option.id ? 'bg-white/40' : 'bg-orange-300 dark:bg-orange-700'
                                  }`} />
                                <p className={`text-[10px] font-black uppercase tracking-tighter transition-colors ${selectedPaymentMethod === option.id ? 'text-white' : 'text-green-600 dark:text-green-500'
                                  }`}>
                                  {option.subInfo}
                                </p>
                              </>
                            )}
                          </div>
                          {option.disabled && (
                            <p className="text-[9px] font-black text-red-500 mt-1 uppercase tracking-wide">
                              {option.disabledText}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center transition-all duration-300 ${selectedPaymentMethod === option.id
                        ? 'bg-white border-white'
                        : 'border-gray-200 dark:border-gray-700'
                        }`}>
                        {selectedPaymentMethod === option.id && <Check className="w-3.5 h-3.5 text-[color:var(--app-primary,#EB590E)]" strokeWidth={4} />}
                      </div>
                    </button>
                  ))}
                </div>

                <div
                  className="mt-auto pt-4 border-t border-gray-100 dark:border-gray-800 flex items-center gap-4 bg-white dark:bg-[#1a1a1a]"
                  style={{ paddingBottom: "max(0.25rem, env(safe-area-inset-bottom, 0px))" }}
                >
                  <div className="flex-shrink-0">
                    <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest leading-none mb-1">Total Pay</p>
                    <p className="text-xl font-black text-[color:var(--app-primary,#EB590E)] tabular-nums">{RUPEE_SYMBOL}{payableTotalLabel}</p>
                  </div>
                  <Button
                    onClick={() => setShowPaymentSheet(false)}
                    className="flex-1 bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white h-11 rounded-xl text-sm font-bold shadow-lg shadow-orange-500/20 transition-all active:scale-[0.98]"
                  >
                    Done
                  </Button>
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Animation Styles */}
      <style>{`
        @keyframes fadeInBackdrop {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes slideUpBannerSmooth {
          from { transform: translateY(100%) scale(0.95); opacity: 0; }
          to { transform: translateY(0) scale(1); opacity: 1; }
        }
        @keyframes slideUpBanner {
          from { transform: translateY(100%); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }
        @keyframes shimmerBanner {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(100%); }
        }
        @keyframes scaleInBounce {
          0% { transform: scale(0); opacity: 0; }
          50% { transform: scale(1.1); }
          100% { transform: scale(1); opacity: 1; }
        }
        @keyframes pulseRing {
          0% { transform: scale(1); opacity: 0.3; }
          50% { transform: scale(1.4); opacity: 0; }
          100% { transform: scale(1); opacity: 0; }
        }
        @keyframes checkMarkDraw {
          0% { stroke-dasharray: 100; stroke-dashoffset: 100; opacity: 0; }
          50% { opacity: 1; }
          100% { stroke-dasharray: 100; stroke-dashoffset: 0; opacity: 1; }
        }
        @keyframes slideUpFull {
          from { transform: translateY(100%); }
          to { transform: translateY(0); }
        }
        @keyframes slideUpModal {
          from { transform: translateY(100%); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }
        @keyframes shimmer {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(100%); }
        }
        @keyframes fadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes scaleIn {
          from { transform: scale(0); opacity: 0; }
          to { transform: scale(1); opacity: 1; }
        }
        @keyframes checkDraw {
          0% { stroke-dasharray: 100; stroke-dashoffset: 100; }
          100% { stroke-dasharray: 100; stroke-dashoffset: 0; }
        }
        @keyframes ringPulse {
          0% { transform: scale(1); opacity: 0.3; }
          50% { transform: scale(1.3); opacity: 0; }
          100% { transform: scale(1); opacity: 0; }
        }
        @keyframes sparkle {
          0% { transform: rotate(var(--rotation, 0deg)) translateY(0) scale(0); opacity: 1; }
          100% { transform: rotate(var(--rotation, 0deg)) translateY(-80px) scale(1); opacity: 0; }
        }
        @keyframes slideUp {
          from { transform: translateY(30px); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }
        @keyframes confettiFall {
          0% { transform: translateY(-10vh) rotate(0deg); opacity: 1; }
          100% { transform: translateY(110vh) rotate(720deg); opacity: 0; }
        }
        .animate-slideUpFull {
          animation: slideUpFull 0.3s ease-out;
        }
        .check-path {
          stroke-dasharray: 100;
          stroke-dashoffset: 0;
        }
      `}</style>

      {/* Coupon Savings Popup */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showSavingsPopup && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/20 z-[10030]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowSavingsPopup(null)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10031] w-[75vw] max-w-[280px]"
                  initial={{ opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  transition={{ type: "spring", bounce: 0.35, duration: 0.5 }}
                >
                  <div className="bg-white dark:bg-[#1e1e1e] rounded-2xl shadow-[0_20px_60px_rgba(0,0,0,0.15)] p-6 text-center">
                    <div className="w-12 h-12 bg-green-50 dark:bg-green-900/20 rounded-full flex items-center justify-center mx-auto mb-3">
                      <Tag className="h-5 w-5 text-green-600 dark:text-green-400" />
                    </div>
                    <p className="text-xs font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-1">Coupon Applied</p>
                    <p className="text-sm font-bold text-gray-700 dark:text-gray-300 mb-2">'{showSavingsPopup.code}'</p>
                    <div className="border-t border-gray-100 dark:border-gray-800 pt-3">
                      <p className="text-2xl font-black text-green-600 dark:text-green-400">
                        {RUPEE_SYMBOL}{showSavingsPopup.amount} OFF
                      </p>
                      <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Savings applied to your order</p>
                    </div>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Distance Warning Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showDistanceWarning && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-xl shadow-2xl overflow-hidden"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                >
                  <div className="px-5 py-6 text-center space-y-4">
                    <div className="w-16 h-16 bg-orange-100 dark:bg-orange-900/30 rounded-full flex items-center justify-center mx-auto mb-2">
                      <MapPin className="h-8 w-8 text-orange-500" />
                    </div>
                    <h3 className="text-lg font-bold text-gray-900 dark:text-white">Far Away Restaurant</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">
                      This restaurant is <strong>{pricing?.deliveryFeeBreakdown?.distanceKm} km</strong> away from your location. Delivery might take longer than usual.
                    </p>
                  </div>

                  <div className="flex border-t border-gray-100 dark:border-gray-800">
                    <button
                      onClick={() => setShowDistanceWarning(false)}
                      className="flex-1 py-3.5 text-center text-sm font-semibold text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors border-r border-gray-100 dark:border-gray-800"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={() => {
                        setShowDistanceWarning(false);
                        setDistanceWarningResolved(true);
                        setTimeout(() => handlePlaceOrder(), 0);
                      }}
                      className="flex-1 py-3.5 text-center text-sm font-bold text-[color:var(--app-primary,#EB590E)] hover:bg-orange-50 dark:hover:bg-orange-900/20 transition-colors"
                    >
                      Continue Anyway
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* GST Breakdown Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showGstModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowGstModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-xl shadow-2xl overflow-hidden"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-5 py-5 space-y-4">
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed border-b border-gray-100 dark:border-gray-800 pb-4">
                      {companyName || "Eqosy"} has no role to play in taxes levied by the govt.
                    </p>

                    <div className="space-y-3">
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-700 dark:text-gray-300">GST on item total</span>
                        <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{gstBreakdown.item.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-700 dark:text-gray-300 pr-4">GST on platform fee</span>
                        <span className="text-gray-900 dark:text-gray-100 font-medium whitespace-nowrap">{RUPEE_SYMBOL}{gstBreakdown.platform.toFixed(2)}</span>
                      </div>
                      {!customerFees.isGrocery && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-700 dark:text-gray-300">GST on delivery fee</span>
                          <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{(gstBreakdown.delivery || 0).toFixed(2)}</span>
                        </div>
                      )}
                      {gstBreakdown.serviceExtra > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-700 dark:text-gray-300">GST on surge &amp; extra charges</span>
                          <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{gstBreakdown.serviceExtra.toFixed(2)}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex justify-between text-sm font-bold text-gray-900 dark:text-white border-t border-gray-100 dark:border-gray-800 pt-3">
                      <span>Total</span>
                      <span>{RUPEE_SYMBOL}{gstCharges.toFixed(2)}</span>
                    </div>
                  </div>
                  <div className="border-t border-gray-100 dark:border-gray-800">
                    <button
                      onClick={() => setShowGstModal(false)}
                      className="w-full py-3.5 text-center text-sm font-bold text-[#009b4d] dark:text-[#00c562] hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Delivery Fee Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showDeliveryFeeModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowDeliveryFeeModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-2xl overflow-hidden border border-gray-100 dark:border-gray-800"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="p-6 space-y-4">
                    <div className="flex justify-between items-start border-b border-gray-100 dark:border-gray-800 pb-4">
                      <div>
                        <p className="text-base font-bold text-gray-900 dark:text-white underline decoration-dotted underline-offset-4 decoration-gray-400">
                          Delivery partner fee ({getCartFormattedDistance()})
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400 font-medium mt-1">
                          Goes to them for their time and effort
                        </p>
                      </div>
                      <span className="text-base font-black text-gray-900 dark:text-white shrink-0 ml-3">
                        {deliveryFee === 0 ? "FREE" : `${RUPEE_SYMBOL}${deliveryFee.toFixed(2)}`}
                      </span>
                    </div>

                    <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
                      {pricing?.deliveryFeeBreakdown?.baseSlabMaxKm ? `Base fee covers deliveries up to ${pricing.deliveryFeeBreakdown.baseSlabMaxKm} km. ` : ""}100% of the delivery charge goes directly to your delivery partner to compensate for food pickup and delivery effort.
                    </p>
                  </div>

                  <div className="border-t border-gray-100 dark:border-gray-800 p-3">
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDeliveryFeeModal(false); }}
                      className="w-full py-3 text-center text-sm font-bold text-[#009b4d] dark:text-[#00c562] bg-emerald-50 dark:bg-emerald-950/30 rounded-xl hover:bg-emerald-100 transition-colors"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Coupon Savings Popup */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showSavingsPopup && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/20 z-[10030]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowSavingsPopup(null)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10031] w-[75vw] max-w-[280px]"
                  initial={{ opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  transition={{ type: "spring", bounce: 0.35, duration: 0.5 }}
                >
                  <div className="bg-white dark:bg-[#1e1e1e] rounded-2xl shadow-[0_20px_60px_rgba(0,0,0,0.15)] p-6 text-center">
                    <div className="w-12 h-12 bg-green-50 dark:bg-green-900/20 rounded-full flex items-center justify-center mx-auto mb-3">
                      <Tag className="h-5 w-5 text-green-600 dark:text-green-400" />
                    </div>
                    <p className="text-xs font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-1">Coupon Applied</p>
                    <p className="text-sm font-bold text-gray-700 dark:text-gray-300 mb-2">'{showSavingsPopup.code}'</p>
                    <div className="border-t border-gray-100 dark:border-gray-800 pt-3">
                      <p className="text-2xl font-black text-green-600 dark:text-green-400">
                        {RUPEE_SYMBOL}{showSavingsPopup.amount} OFF
                      </p>
                      <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Savings applied to your order</p>
                    </div>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Distance Warning Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showDistanceWarning && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-xl shadow-2xl overflow-hidden"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                >
                  <div className="px-5 py-6 text-center space-y-4">
                    <div className="w-16 h-16 bg-orange-100 dark:bg-orange-900/30 rounded-full flex items-center justify-center mx-auto mb-2">
                      <MapPin className="h-8 w-8 text-orange-500" />
                    </div>
                    <h3 className="text-lg font-bold text-gray-900 dark:text-white">Far Away Restaurant</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">
                      This restaurant is <strong>{pricing?.deliveryFeeBreakdown?.distanceKm} km</strong> away from your location. Delivery might take longer than usual.
                    </p>
                  </div>

                  <div className="flex border-t border-gray-100 dark:border-gray-800">
                    <button
                      onClick={() => setShowDistanceWarning(false)}
                      className="flex-1 py-3.5 text-center text-sm font-semibold text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors border-r border-gray-100 dark:border-gray-800"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={() => {
                        setShowDistanceWarning(false);
                        setDistanceWarningResolved(true);
                        setTimeout(() => handlePlaceOrder(), 0);
                      }}
                      className="flex-1 py-3.5 text-center text-sm font-bold text-[color:var(--app-primary,#EB590E)] hover:bg-orange-50 dark:hover:bg-orange-900/20 transition-colors"
                    >
                      Continue Anyway
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* GST Breakdown Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showGstModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowGstModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-xl shadow-2xl overflow-hidden"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-5 py-5 space-y-4">
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed border-b border-gray-100 dark:border-gray-800 pb-4">
                      {companyName || "Eqosy"} has no role to play in taxes levied by the govt.
                    </p>

                    <div className="space-y-3">
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-700 dark:text-gray-300">GST on item total</span>
                        <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{gstBreakdown.item.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-700 dark:text-gray-300 pr-4">GST on platform fee</span>
                        <span className="text-gray-900 dark:text-gray-100 font-medium whitespace-nowrap">{RUPEE_SYMBOL}{gstBreakdown.platform.toFixed(2)}</span>
                      </div>
                      {!customerFees.isGrocery && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-700 dark:text-gray-300">GST on delivery fee</span>
                          <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{(gstBreakdown.delivery || 0).toFixed(2)}</span>
                        </div>
                      )}
                      {gstBreakdown.serviceExtra > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-700 dark:text-gray-300">GST on surge &amp; extra charges</span>
                          <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{gstBreakdown.serviceExtra.toFixed(2)}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex justify-between text-sm font-bold text-gray-900 dark:text-white border-t border-gray-100 dark:border-gray-800 pt-3">
                      <span>Total</span>
                      <span>{RUPEE_SYMBOL}{gstCharges.toFixed(2)}</span>
                    </div>
                  </div>

                  <div className="border-t border-gray-100 dark:border-gray-800">
                    <button
                      onClick={() => setShowGstModal(false)}
                      className="w-full py-3.5 text-center text-sm font-bold text-[#009b4d] dark:text-[#00c562] hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Delivery Fee Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showDeliveryFeeModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowDeliveryFeeModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-2xl overflow-hidden border border-gray-100 dark:border-gray-800"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="p-6 space-y-4">
                    <div className="flex justify-between items-start border-b border-gray-100 dark:border-gray-800 pb-4">
                      <div>
                        <p className="text-base font-bold text-gray-900 dark:text-white underline decoration-dotted underline-offset-4 decoration-gray-400">
                          Delivery partner fee ({getCartFormattedDistance()})
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400 font-medium mt-1">
                          Goes to them for their time and effort
                        </p>
                      </div>
                      <span className="text-base font-black text-gray-900 dark:text-white shrink-0 ml-3">
                        {deliveryFee === 0 ? "FREE" : `${RUPEE_SYMBOL}${deliveryFee.toFixed(2)}`}
                      </span>
                    </div>

                    <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
                      {pricing?.deliveryFeeBreakdown?.baseSlabMaxKm ? `Base fee covers deliveries up to ${pricing.deliveryFeeBreakdown.baseSlabMaxKm} km. ` : ""}100% of the delivery charge goes directly to your delivery partner to compensate for food pickup and delivery effort.
                    </p>
                  </div>

                  <div className="border-t border-gray-100 dark:border-gray-800 p-3">
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDeliveryFeeModal(false); }}
                      className="w-full py-3 text-center text-sm font-bold text-[#009b4d] dark:text-[#00c562] bg-emerald-50 dark:bg-emerald-950/30 rounded-xl hover:bg-emerald-100 transition-colors"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Platform Fee Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showPlatformFeeModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowPlatformFeeModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#18181b] rounded-3xl shadow-2xl overflow-hidden p-6"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="relative flex items-center justify-center pb-4 border-b border-gray-100 dark:border-zinc-800">
                    <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                      Platform Fee
                    </h3>
                    <button
                      onClick={() => setShowPlatformFeeModal(false)}
                      className="absolute right-0 top-0 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors p-1"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="py-6 text-center">
                    <p className="text-base text-gray-600 dark:text-gray-300 leading-relaxed font-medium">
                      This small fee helps us pay the bills so that we can keep {companyName || "Eqosy"} running
                    </p>
                  </div>

                  <div>
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowPlatformFeeModal(false); }}
                      className="w-full py-3.5 bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white font-bold text-base rounded-2xl transition-all shadow-md active:scale-98 uppercase tracking-wider"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Share Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showShareModal && sharePayload && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowShareModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[92vw] max-w-md bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-2xl"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.16 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-5 pt-5 pb-3 border-b border-gray-200 dark:border-gray-800 flex items-center justify-between gap-3">
                    <h3 className="text-lg font-semibold text-gray-900 dark:text-white truncate">Share</h3>
                    <button
                      className="p-1 rounded-md hover:bg-gray-100 dark:hover:bg-gray-800"
                      onClick={() => setShowShareModal(false)}
                      aria-label="Close share modal"
                    >
                      <X className="h-4 w-4 text-gray-600 dark:text-gray-300" />
                    </button>
                  </div>

                  <div className="px-5 py-4 space-y-2">
                    {typeof navigator !== "undefined" && navigator.share && (
                      <button
                        className="w-full flex items-center gap-3 px-3 py-3 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 text-left"
                        onClick={handleSystemShareFromModal}
                      >
                        <Share2 className="h-5 w-5 text-gray-700 dark:text-gray-300" />
                        <span className="text-sm font-medium text-gray-900 dark:text-white">Share via system apps</span>
                      </button>
                    )}
                    <button
                      className="w-full flex items-center gap-3 px-3 py-3 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 text-left"
                      onClick={() => openShareTarget("whatsapp")}
                    >
                      <MessageCircle className="h-5 w-5 text-gray-700 dark:text-gray-300" />
                      <span className="text-sm font-medium text-gray-900 dark:text-white">WhatsApp</span>
                    </button>
                    <button
                      className="w-full flex items-center gap-3 px-3 py-3 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 text-left"
                      onClick={() => openShareTarget("telegram")}
                    >
                      <Send className="h-5 w-5 text-gray-700 dark:text-gray-300" />
                      <span className="text-sm font-medium text-gray-900 dark:text-white">Telegram</span>
                    </button>
                    <button
                      className="w-full flex items-center gap-3 px-3 py-3 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 text-left"
                      onClick={() => openShareTarget("email")}
                    >
                      <Mail className="h-5 w-5 text-gray-700 dark:text-gray-300" />
                      <span className="text-sm font-medium text-gray-900 dark:text-white">Email</span>
                    </button>
                    <button
                      className="w-full flex items-center gap-3 px-3 py-3 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 text-left"
                      onClick={copyShareLink}
                    >
                      <Copy className="h-5 w-5 text-gray-700 dark:text-gray-300" />
                      <span className="text-sm font-medium text-gray-900 dark:text-white">Copy link</span>
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* GST Breakdown Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showGstModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowGstModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-xl shadow-2xl overflow-hidden"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-5 py-5 space-y-4">
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed border-b border-gray-100 dark:border-gray-800 pb-4">
                      {companyName || "Eqosy"} has no role to play in taxes levied by the govt.
                    </p>

                    <div className="space-y-3">
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-700 dark:text-gray-300">GST on item total</span>
                        <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{gstBreakdown.item.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-700 dark:text-gray-300 pr-4">GST on platform fee</span>
                        <span className="text-gray-900 dark:text-gray-100 font-medium whitespace-nowrap">{RUPEE_SYMBOL}{gstBreakdown.platform.toFixed(2)}</span>
                      </div>
                      {!customerFees.isGrocery && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-700 dark:text-gray-300">GST on delivery fee</span>
                          <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{(gstBreakdown.delivery || 0).toFixed(2)}</span>
                        </div>
                      )}
                      {gstBreakdown.serviceExtra > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-700 dark:text-gray-300">GST on surge &amp; extra charges</span>
                          <span className="text-gray-900 dark:text-gray-100 font-medium">{RUPEE_SYMBOL}{gstBreakdown.serviceExtra.toFixed(2)}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex justify-between text-sm font-bold text-gray-900 dark:text-white border-t border-gray-100 dark:border-gray-800 pt-3">
                      <span>Total</span>
                      <span>{RUPEE_SYMBOL}{gstCharges.toFixed(2)}</span>
                    </div>
                  </div>

                  <div className="border-t border-gray-100 dark:border-gray-800">
                    <button
                      onClick={() => setShowGstModal(false)}
                      className="w-full py-3.5 text-center text-sm font-bold text-[#009b4d] dark:text-[#00c562] hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Delivery Fee Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showDeliveryFeeModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowDeliveryFeeModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-2xl overflow-hidden border border-gray-100 dark:border-gray-800"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="p-6 space-y-4">
                    <div className="flex justify-between items-start border-b border-gray-100 dark:border-gray-800 pb-4">
                      <div>
                        <p className="text-base font-bold text-gray-900 dark:text-white underline decoration-dotted underline-offset-4 decoration-gray-400">
                          Delivery partner fee ({getCartFormattedDistance()})
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400 font-medium mt-1">
                          Goes to them for their time and effort
                        </p>
                      </div>
                      <span className="text-base font-black text-gray-900 dark:text-white shrink-0 ml-3">
                        {deliveryFee === 0 ? "FREE" : `${RUPEE_SYMBOL}${deliveryFee.toFixed(2)}`}
                      </span>
                    </div>

                    <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
                      {pricing?.deliveryFeeBreakdown?.baseSlabMaxKm ? `Base fee covers deliveries up to ${pricing.deliveryFeeBreakdown.baseSlabMaxKm} km. ` : ""}100% of the delivery charge goes directly to your delivery partner to compensate for food pickup and delivery effort.
                    </p>
                  </div>

                  <div className="border-t border-gray-100 dark:border-gray-800 p-3">
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDeliveryFeeModal(false); }}
                      className="w-full py-3 text-center text-sm font-bold text-[#009b4d] dark:text-[#00c562] bg-emerald-50 dark:bg-emerald-950/30 rounded-xl hover:bg-emerald-100 transition-colors"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Platform Fee Modal */}
      {typeof window !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {showPlatformFeeModal && (
              <>
                <motion.div
                  className="fixed inset-0 bg-black/50 z-[10020]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setShowPlatformFeeModal(false)}
                />
                <motion.div
                  className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[10021] w-[90vw] max-w-sm bg-white dark:bg-[#18181b] rounded-3xl shadow-2xl overflow-hidden p-6"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="relative flex items-center justify-center pb-4 border-b border-gray-100 dark:border-zinc-800">
                    <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                      Platform Fee
                    </h3>
                    <button
                      onClick={() => setShowPlatformFeeModal(false)}
                      className="absolute right-0 top-0 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors p-1"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="py-6 text-center">
                    <p className="text-base text-gray-600 dark:text-gray-300 leading-relaxed font-medium">
                      This small fee helps us pay the bills so that we can keep {companyName || "Eqosy"} running
                    </p>
                  </div>

                  <div>
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowPlatformFeeModal(false); }}
                      className="w-full py-3.5 bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white font-bold text-base rounded-2xl transition-all shadow-md active:scale-98 uppercase tracking-wider"
                    >
                      OKAY
                    </button>
                  </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Ultra-Modern iOS Tumbler & Slot Time Selector Modal */}
      {showTimeSlotModal && (
        <div
          className="fixed inset-0 bg-black/60 z-[10050] flex items-center justify-center p-4 backdrop-blur-md"
          onClick={() => setShowTimeSlotModal(false)}
        >
          <div
            className="bg-white dark:bg-[#18181b] rounded-3xl max-w-sm w-full shadow-2xl border border-gray-100 dark:border-zinc-800/80 overflow-hidden text-left animate-slideUpFull"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-5 pt-4 pb-3 border-b border-gray-100 dark:border-zinc-800/60">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-full bg-orange-50 dark:bg-orange-950/40 flex items-center justify-center text-[color:var(--app-primary,#EB590E)]">
                  <Clock className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">Schedule Delivery</h3>
                  <p className="text-[11px] font-medium text-gray-400 dark:text-gray-500">Pick your preferred time</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowTimeSlotModal(false)}
                className="w-7 h-7 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-zinc-800 flex items-center justify-center transition-all"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Live Time Display Banner */}
            <div className={`mx-4 mt-3 p-3.5 rounded-2xl text-white shadow-md flex items-center justify-between transition-all ${pickerMode === 'custom' && !customTimeAvailability.isValid
                ? 'bg-gradient-to-r from-red-600 via-rose-600 to-red-600'
                : 'bg-gradient-to-r from-[color:var(--app-primary,#EB590E)] via-[#f76419] to-[color:var(--app-primary,#EB590E)]'
              }`}>
              <div>
                <span className="text-[10px] font-extrabold text-white/80 uppercase tracking-wider block">DELIVERY TIME</span>
                <span className="text-2xl font-black text-white tracking-tight drop-shadow-xs">
                  {pickerMode === 'custom'
                    ? `${customHour.padStart(2, '0')}:${customMinute.padStart(2, '0')} ${customPeriod}`
                    : (availableTimeSlots.find(s => s.value === scheduledTime)?.label || scheduledTime || "Select slot")}
                </span>
              </div>
              <span className="text-xs font-bold text-white bg-white/20 backdrop-blur-md px-3 py-1 rounded-full border border-white/30 shadow-xs">
                {(() => {
                  const now = new Date();
                  const todayStr = new Date(now.getTime() - (now.getTimezoneOffset() * 60000)).toISOString().split('T')[0];
                  const targetStr = scheduledDate || todayStr;
                  if (targetStr === todayStr) return "Today";
                  const tom = new Date(now.getTime() + 86400000);
                  const tomStr = new Date(tom.getTime() - (tom.getTimezoneOffset() * 60000)).toISOString().split('T')[0];
                  if (targetStr === tomStr) return "Tomorrow";
                  const parts = targetStr.split('-');
                  if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
                  return targetStr;
                })()}
              </span>
            </div>

            {/* Validation Warning Banner */}
            {pickerMode === 'custom' && !customTimeAvailability.isValid && (
              <div className="mx-4 mt-2.5 p-3 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-start gap-2.5 text-red-700 dark:text-red-300 shadow-sm animate-pulse">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                <div className="text-xs font-semibold leading-snug">
                  <span className="font-extrabold block text-red-800 dark:text-red-200 text-xs">
                    Invalid Delivery Time ({customHour}:{customMinute} {customPeriod})
                  </span>
                  <span className="text-[11px] font-medium text-red-600 dark:text-red-300">
                    {customTimeAvailability.message}
                  </span>
                </div>
              </div>
            )}

            {/* Quick Presets Carousel */}
            <div className="px-4 mt-3">
              <span className="text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-wider block mb-1.5">QUICK PRESETS</span>
              <div className="flex gap-1.5 overflow-x-auto scrollbar-none pb-1">
                {[
                  { label: '⚡ In 30m', mins: 30 },
                  { label: '⏱️ In 45m', mins: 45 },
                  { label: '🍕 In 1 hour', mins: 60 },
                  { label: '🌙 In 2 hours', mins: 120 },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      const target = new Date(Date.now() + preset.mins * 60000);
                      let h = target.getHours();
                      const m = target.getMinutes();
                      const p = h >= 12 ? 'PM' : 'AM';
                      h = h % 12;
                      if (h === 0) h = 12;
                      setCustomHour(String(h).padStart(2, '0'));
                      setCustomMinute(String(m).padStart(2, '0'));
                      setCustomPeriod(p);
                      setPickerMode('custom');
                    }}
                    className="whitespace-nowrap px-3.5 py-1.5 rounded-full text-xs font-bold bg-orange-50 dark:bg-orange-950/30 text-[color:var(--app-primary,#EB590E)] dark:text-orange-400 hover:bg-[color:var(--app-primary,#EB590E)] hover:text-white dark:hover:text-white border border-orange-200/80 dark:border-orange-900/50 transition-all active:scale-95 shrink-0 shadow-2xs"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Mode Switcher Tabs */}
            <div className="p-1 bg-gray-100 dark:bg-zinc-900 mx-4 mt-3 rounded-xl flex gap-1 border border-gray-200/50 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setPickerMode('custom')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all ${pickerMode === 'custom'
                    ? 'bg-white dark:bg-zinc-800 text-[color:var(--app-primary,#EB590E)] shadow-sm'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
                  }`}
              >
                Exact Tumbler
              </button>
              <button
                type="button"
                onClick={() => setPickerMode('slots')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all ${pickerMode === 'slots'
                    ? 'bg-white dark:bg-zinc-800 text-[color:var(--app-primary,#EB590E)] shadow-sm'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
                  }`}
              >
                30-Min Slots
              </button>
            </div>

            {/* Content Body */}
            <div className="p-4">
              {pickerMode === 'custom' ? (
                <div>
                  {/* Column Labels */}
                  <div className="grid grid-cols-3 text-center mb-2 px-2">
                    <span className="text-xs font-extrabold text-gray-700 dark:text-gray-300 uppercase tracking-widest">HOUR</span>
                    <span className="text-xs font-extrabold text-gray-700 dark:text-gray-300 uppercase tracking-widest">MINUTE</span>
                    <span className="text-xs font-extrabold text-gray-700 dark:text-gray-300 uppercase tracking-widest">PERIOD</span>
                  </div>

                  {/* 3-Column Tumbler Wheels Box */}
                  <div className="relative h-36 bg-gray-100/90 dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-700/80 overflow-hidden shadow-inner">
                    {/* Active Selection Window Band */}
                    <div className="absolute top-1/2 -translate-y-1/2 left-2 right-2 h-10 pointer-events-none rounded-xl border-2 border-[color:var(--app-primary,#EB590E)] bg-white dark:bg-zinc-800 shadow-sm z-0" />

                    {/* Wheels */}
                    <div className="flex items-center justify-center h-36 relative z-10">
                      {/* Hour Tumbler Column */}
                      <div className="flex-1 text-center">
                        <div
                          ref={hourContainerRef}
                          onScroll={(e) => {
                            const scrollTop = e.target.scrollTop;
                            const idx = Math.round(scrollTop / 40);
                            const hourVal = String(Math.max(1, Math.min(12, idx + 1))).padStart(2, '0');
                            if (hourVal !== customHour) {
                              setCustomHour(hourVal);
                            }
                          }}
                          className="h-36 overflow-y-auto snap-y snap-mandatory scrollbar-none py-[52px]"
                        >
                          {Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0')).map((h) => {
                            const isSelected = customHour === h;
                            return (
                              <div
                                key={h}
                                onClick={() => {
                                  setCustomHour(h);
                                  const hIdx = (parseInt(h, 10) || 1) - 1;
                                  hourContainerRef.current?.scrollTo({ top: hIdx * 40, behavior: 'smooth' });
                                }}
                                className={`h-10 flex items-center justify-center snap-center cursor-pointer transition-all duration-150 select-none ${isSelected
                                    ? 'text-2xl font-black text-[color:var(--app-primary,#EB590E)] scale-110 drop-shadow-xs'
                                    : 'text-base font-bold text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                                  }`}
                              >
                                {h}
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <span className="text-2xl font-black text-[color:var(--app-primary,#EB590E)] select-none px-1">:</span>

                      {/* Minute Tumbler Column */}
                      <div className="flex-1 text-center">
                        <div
                          ref={minuteContainerRef}
                          onScroll={(e) => {
                            const scrollTop = e.target.scrollTop;
                            const idx = Math.round(scrollTop / 40);
                            const minuteVal = String(Math.max(0, Math.min(59, idx))).padStart(2, '0');
                            if (minuteVal !== customMinute) {
                              setCustomMinute(minuteVal);
                            }
                          }}
                          className="h-36 overflow-y-auto snap-y snap-mandatory scrollbar-none py-[52px]"
                        >
                          {Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0')).map((m) => {
                            const isSelected = customMinute === m;
                            return (
                              <div
                                key={m}
                                onClick={() => {
                                  setCustomMinute(m);
                                  const mIdx = parseInt(m, 10) || 0;
                                  minuteContainerRef.current?.scrollTo({ top: mIdx * 40, behavior: 'smooth' });
                                }}
                                className={`h-10 flex items-center justify-center snap-center cursor-pointer transition-all duration-150 select-none ${isSelected
                                    ? 'text-2xl font-black text-[color:var(--app-primary,#EB590E)] scale-110 drop-shadow-xs'
                                    : 'text-base font-bold text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                                  }`}
                              >
                                {m}
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* AM/PM Toggle Pill Column */}
                      <div className="flex-1 flex justify-center items-center">
                        <div className="flex bg-gray-200 dark:bg-zinc-800 p-1 rounded-xl border border-gray-300 dark:border-zinc-700 gap-1">
                          <button
                            type="button"
                            onClick={() => setCustomPeriod('AM')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-black transition-all ${customPeriod === 'AM'
                                ? 'bg-[color:var(--app-primary,#EB590E)] text-white shadow-md scale-105'
                                : 'text-gray-700 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white'
                              }`}
                          >
                            AM
                          </button>
                          <button
                            type="button"
                            onClick={() => setCustomPeriod('PM')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-black transition-all ${customPeriod === 'PM'
                                ? 'bg-[color:var(--app-primary,#EB590E)] text-white shadow-md scale-105'
                                : 'text-gray-700 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white'
                              }`}
                          >
                            PM
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="max-h-[220px] overflow-y-auto space-y-1.5 pr-1 scrollbar-none">
                  {availableTimeSlots.length === 0 ? (
                    <div className="py-8 text-center text-xs font-semibold text-gray-400">
                      No slots available for this date.
                    </div>
                  ) : (
                    availableTimeSlots.map((slot) => {
                      const isSelected = scheduledTime === slot.value;
                      return (
                        <button
                          key={slot.value}
                          type="button"
                          onClick={() => {
                            setScheduledTime(slot.value);
                            setShowTimeSlotModal(false);
                          }}
                          className={`w-full flex items-center justify-between py-2.5 px-3.5 text-left rounded-2xl text-xs transition-all border ${isSelected
                              ? 'border-[color:var(--app-primary,#EB590E)] bg-orange-50 dark:bg-orange-950/40 text-gray-900 dark:text-white font-bold shadow-xs'
                              : 'border-gray-100 dark:border-zinc-800/80 hover:bg-gray-50 dark:hover:bg-zinc-800/50 text-gray-700 dark:text-gray-300'
                            }`}
                        >
                          <span className="font-semibold">{slot.label}</span>
                          <div
                            className={`w-4 h-4 rounded-full border-2 flex items-center justify-center transition-colors ${isSelected ? 'border-[color:var(--app-primary,#EB590E)] bg-[color:var(--app-primary,#EB590E)]' : 'border-gray-300 dark:border-gray-600'
                              }`}
                          >
                            {isSelected && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-gray-100 dark:border-zinc-800/60 bg-gray-50/50 dark:bg-zinc-900/50">
              <button
                type="button"
                onClick={() => {
                  if (pickerMode === 'custom') {
                    if (!customTimeAvailability.isValid) {
                      toast.error(customTimeAvailability.message);
                      return;
                    }
                    let h = parseInt(customHour, 10);
                    if (customPeriod === 'PM' && h < 12) h += 12;
                    if (customPeriod === 'AM' && h === 12) h = 0;
                    const formattedTime = `${String(h).padStart(2, '0')}:${customMinute.padStart(2, '0')}`;

                    setScheduledTime(formattedTime);
                  }
                  setShowTimeSlotModal(false);
                }}
                className={`w-full py-3 font-extrabold rounded-2xl text-xs tracking-wider uppercase shadow-md transition-all ${pickerMode === 'custom' && !customTimeAvailability.isValid
                    ? 'bg-gradient-to-r from-red-600 to-rose-600 text-white hover:from-red-700 hover:to-rose-700'
                    : 'bg-gradient-to-r from-[color:var(--app-primary,#EB590E)] to-[#ff7324] hover:from-[color:var(--app-secondary,#D94F0C)] hover:to-[color:var(--app-primary,#EB590E)] text-white active:scale-[0.98]'
                  }`}
              >
                {pickerMode === 'custom' && !customTimeAvailability.isValid ? 'Invalid Delivery Time' : 'Set Delivery Time'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** Grocery and food carts are separate: show the cart only for the vertical it belongs to. */
export default function Cart() {
  const { cart = [], isGrocery: contextIsGrocery } = useCart()
  // The cart context already tracks the active vertical (sticky across cart/checkout pages),
  // so prefer it over the URL flag, which cart links often omit.
  const urlIsGrocery = useGroceryMode()
  const isGrocery = contextIsGrocery ?? urlIsGrocery
  const items = Array.isArray(cart) ? cart : []
  const cartIsGrocery = items.some((item) => item?.isGrocery)
  if (items.length > 0 && cartIsGrocery !== isGrocery) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center px-6 pb-24 text-center">
        <h2 className="mb-2 text-lg font-bold text-gray-900 dark:text-white">
          {isGrocery ? "Your grocery cart is empty" : "Your food cart is empty"}
        </h2>
        <p className="mb-5 max-w-xs text-sm text-gray-500">
          {isGrocery
            ? "Add items from a grocery store to see them here."
            : "Add dishes from a restaurant to see them here."}
        </p>
        <Link
          to={isGrocery ? "/food/user?vertical=grocery" : "/food/user"}
          className={`rounded-full px-6 py-2.5 text-sm font-semibold text-white ${isGrocery ? "bg-[#16A34A]" : "bg-[#F97316]"}`}
        >
          {isGrocery ? "Browse Quick Mart" : "Browse restaurants"}
        </Link>
      </div>
    )
  }
  return <CartInner />
}
