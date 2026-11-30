import React, { useEffect, useState, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { User, MapPin, FastForward, Clock, Phone, ChefHat, ChevronDown } from 'lucide-react';
import { ActionSlider } from '@/modules/DeliveryV2/components/ui/ActionSlider';
import { PaymentBadge } from '@/modules/DeliveryV2/components/PaymentBadge';
import { useDeliveryStore } from '@/modules/DeliveryV2/store/useDeliveryStore';
import { getHaversineDistance, calculateETA } from '@/modules/DeliveryV2/utils/geo';
import PenaltyWarning from '@food/components/performance/PenaltyWarning';
import { deliveryPerformanceAPI } from '@food/api/performanceAPI';

/**
 * NewOrderModal - Ported to Original 1:1 Theme with Slider Accept.
 * Matches the Eqosy Partner style Green Header + White Card.
 */
const PASS_REASONS = [
  { label: 'Outside my service area', reasonCode: 'outside_service_area' },
  { label: 'Unsafe conditions', reasonCode: 'unsafe_conditions' },
  { label: 'Technical problem', reasonCode: 'technical_issue' },
  { label: 'Not available right now', reasonCode: '' },
];

export const NewOrderModal = ({ order, onAccept, onReject, onPass, onMinimize }) => {
  const { riderLocation } = useDeliveryStore();
  // COD verification offers carry their own server deadline (2 min); normal offers keep the 30s popup.
  const isCodVerification = Boolean(
    order?.codVerification === true ||
      order?.codVerification === 'true' ||
      order?.isCodVerification === true ||
      order?.codVerification?.state === 'awaiting_rider' ||
      order?.orderStatus === 'pending_cod_verification',
  );
  const computeInitialTimeLeft = (o, isCod) => {
    const expiresAt = o?.offerExpiresAt ? new Date(o.offerExpiresAt).getTime() : NaN;
    if (Number.isFinite(expiresAt)) return Math.max(1, Math.round((expiresAt - Date.now()) / 1000));
    return isCod ? Number(o?.offerWindowSec) || 120 : 30;
  };
  const [timeLeft, setTimeLeft] = useState(() => computeInitialTimeLeft(order, isCodVerification));
  const [showPass, setShowPass] = useState(false);
  const [passReason, setPassReason] = useState(null);
  const isClosedOnly = Boolean(order?.isClaimedByOther || order?.isAcceptedByOther || order?.status === 'accepted_by_other');

  const orderKey = order?.orderId || order?._id || order?.orderMongoId || '';
  useEffect(() => {
    setTimeLeft(computeInitialTimeLeft(order, isCodVerification));
    setShowPass(false);
    setPassReason(null);
  }, [orderKey, order?.offerExpiresAt, isCodVerification]);

  useEffect(() => {
    if (timeLeft <= 0) {
      onReject(order); // timeout: local dismiss only, never counted as a rejection
      return;
    }
    if (showPass) return undefined; // pause the countdown while the rider is choosing a reason
    const timer = setInterval(() => setTimeLeft((t) => t - 1), 1000);
    return () => clearInterval(timer);
  }, [timeLeft, onReject, showPass, order]);

  const { distanceKm, etaMins } = useMemo(() => {
    if (!order) return { distanceKm: '--', etaMins: 15 };

    // 1. Restaurant coordinates
    const rest = order.restaurantLocation || order.restaurantId?.location || {};
    const coords = Array.isArray(rest.coordinates) ? rest.coordinates : [];
    const resLat = parseFloat(order.restaurant_lat || order.restaurantLat || rest.latitude || rest.lat || (coords.length >= 2 ? coords[1] : NaN));
    const resLng = parseFloat(order.restaurant_lng || order.restaurantLng || rest.longitude || rest.lng || (coords.length >= 2 ? coords[0] : NaN));

    // 2. Rider coordinates
    const riderLat = parseFloat(riderLocation?.lat || riderLocation?.latitude);
    const riderLng = parseFloat(riderLocation?.lng || riderLocation?.longitude);

    let pickupKm = null;
    if (!isNaN(riderLat) && !isNaN(riderLng) && !isNaN(resLat) && !isNaN(resLng)) {
      const distM = getHaversineDistance(riderLat, riderLng, resLat, resLng);
      const computedKm = (distM / 1000) * 1.3; // Road factor so estimate aligns with driving distance
      if (computedKm < 50) {
        pickupKm = computedKm;
      }
    }

    // 3. Fallback pickup distance from order props
    if (pickupKm == null) {
      const socketDist = parseFloat(order.pickupDistanceKm || order.distanceKm);
      if (!isNaN(socketDist) && socketDist < 30) {
        pickupKm = socketDist;
      }
    }

    // Distance still unknown: show "--" instead of a made-up number.
    if (pickupKm == null) {
      return { distanceKm: '--', etaMins: Math.min(60, Math.max(5, Number(order.estimatedTime || order.eta || 15) || 15)) };
    }

    // 4. Calculate ETA dynamically
    let calculatedEta = order.estimatedTime || order.duration || order.eta;
    if (!calculatedEta || calculatedEta > 120) {
      calculatedEta = Math.ceil((pickupKm * 1000) / 416) + (order.prepTime || 5);
      if (calculatedEta > 60) {
        calculatedEta = 18; // Realistic default delivery ETA in minutes
      }
    }

    return {
      distanceKm: Number(pickupKm).toFixed(1),
      etaMins: Math.min(60, Math.max(5, Math.ceil(calculatedEta)))
    };
  }, [order, riderLocation]);

  if (!order) return null;

  const earnings = useMemo(() => {
    if (order?.riderEarning != null && Number(order.riderEarning) > 0) {
      return Number(order.riderEarning);
    }
    if (order?.earnings != null && Number(order.earnings) > 0) {
      return Number(order.earnings);
    }
    const baseFee = Number(
      order?.pricing?.riderDeliveryEarningAfterAdminCommission ??
      order?.pricing?.deliveryFee ??
      order?.deliveryFee ??
      order?.deliveryCharge ??
      order?.amounts?.riderShare ??
      order?.riderShare ??
      0
    );
    const surge = Number(order?.pricing?.surgeAmount ?? order?.surgeAmount ?? 0);
    const tip = Number(order?.pricing?.deliveryPartnerTip ?? order?.deliveryPartnerTip ?? 0);
    return baseFee + surge + tip;
  }, [order]);
  // The COD charge is earned once the customer confirms; show it on top of the trip earning.
  const codCharge = isCodVerification ? Number(order?.codCharge ?? order?.pricing?.codCharge ?? 0) || 0 : 0;

  const restaurantName = order.restaurantName || order.restaurant_name || (order.restaurantId?.restaurantName || order.restaurantId?.name) || 'Restaurant';
  const restaurantAddress = order.restaurantAddress || order.restaurant_address || (order.restaurantId?.location?.formattedAddress || order.restaurantId?.location?.address || [order.restaurantId?.addressLine1, order.restaurantId?.area, order.restaurantId?.city].filter(Boolean).join(', ')) || 'Address not available';
  const restaurantPhone =
    order.restaurantPhone ||
    order.restaurant_phone ||
    order.restaurantId?.phone ||
    order.restaurantId?.ownerPhone ||
    '';
  const orderDeliveryAddress = order?.deliveryAddress || {};

  const geoCoords =
    Array.isArray(orderDeliveryAddress?.location?.coordinates) &&
      orderDeliveryAddress.location.coordinates.length >= 2
      ? {
        lng: orderDeliveryAddress.location.coordinates[0],
        lat: orderDeliveryAddress.location.coordinates[1],
      }
      : null;

  const customerLocation = order.customerLocation || order.deliveryLocation || geoCoords || null;

  const restToCustomerDistKm = useMemo(() => {
    const rest = order.restaurantLocation || order.restaurantId?.location || {};
    const coords = Array.isArray(rest.coordinates) ? rest.coordinates : [];
    const resLat = parseFloat(order.restaurant_lat || order.restaurantLat || rest.latitude || rest.lat || (coords.length >= 2 ? coords[1] : NaN));
    const resLng = parseFloat(order.restaurant_lng || order.restaurantLng || rest.longitude || rest.lng || (coords.length >= 2 ? coords[0] : NaN));

    const cusLat = parseFloat(customerLocation?.lat || customerLocation?.latitude || (Array.isArray(customerLocation?.coordinates) ? customerLocation.coordinates[1] : NaN));
    const cusLng = parseFloat(customerLocation?.lng || customerLocation?.longitude || (Array.isArray(customerLocation?.coordinates) ? customerLocation.coordinates[0] : NaN));

    // 1. Prioritize Google road distance computed and stored on order pricing
    const storedRoadDist = Number(
      order.distanceKm ??
      order.pricing?.distanceKm ??
      order.pricing?.deliveryFeeBreakdown?.distanceKm ??
      order.deliveryDistanceKm
    );
    if (Number.isFinite(storedRoadDist) && storedRoadDist > 0 && storedRoadDist < 100) {
      return storedRoadDist.toFixed(1);
    }

    // 2. Fallback to coordinates with road factor (~1.3x) if stored road distance is absent
    if (!isNaN(resLat) && !isNaN(resLng) && !isNaN(cusLat) && !isNaN(cusLng)) {
      const distM = getHaversineDistance(resLat, resLng, cusLat, cusLng);
      const km = (distM / 1000) * 1.3;
      if (km < 100) {
        return km.toFixed(1);
      }
    }
    return '--';
  }, [order, customerLocation]);

  const customerName =
    order.userId?.name ||
    order.userName ||
    order.customerName ||
    order.deliveryAddress?.name ||
    (order.deliveryAddress?.label ? `Customer (${order.deliveryAddress.label})` : 'Customer Delivery Address');

  const addressPartsFromSchema = [
    orderDeliveryAddress.street,
    orderDeliveryAddress.additionalDetails,
    orderDeliveryAddress.city,
    orderDeliveryAddress.state,
    orderDeliveryAddress.zipCode,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  const customerAddress =
    order.customerAddress ||
    order.customer_address ||
    (addressPartsFromSchema.length ? addressPartsFromSchema.join(', ') : '') ||
    (customerLocation?.lat != null && customerLocation?.lng != null
      ? `Lat ${Number(customerLocation.lat).toFixed(5)}, Lng ${Number(customerLocation.lng).toFixed(5)}`
      : 'Location not available');

  const mapsLink =
    customerLocation?.lat != null && customerLocation?.lng != null
      ? `https://www.google.com/maps/dir/?api=1&destination=${customerLocation.lat},${customerLocation.lng}`
      : customerAddress && customerAddress !== 'Location not available'
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(customerAddress)}`
        : null;

  const displayOrderId =
    order.order_id ||
    order.orderId ||
    order.orderMongoId ||
    (order._id ? String(order._id).slice(-6) : null);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="absolute inset-0 z-[150] bg-black/60 backdrop-blur-sm flex items-end justify-center"
    >
      <motion.div
        initial={{ y: '100%' }}
        animate={{ y: 0 }}
        exit={{ y: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="w-full max-w-lg bg-white rounded-t-[3.5rem] shadow-[0_-25px_80px_rgba(0,0,0,0.5)] flex flex-col max-h-[85vh] relative overflow-hidden"
      >
        {/* Handle / Minimize */}
        <div className="w-full flex justify-center py-3 bg-white relative z-20">
          <button
            onClick={onMinimize}
            className="w-12 h-1.5 bg-gray-200 rounded-full hover:bg-gray-300 transition-colors active:scale-95"
            aria-label="Minimize"
          />
        </div>

        <div className="flex-1 overflow-y-auto no-scrollbar">
          {/* Header Ribbon (Compact Premium) */}
          <div className="bg-linear-to-br from-emerald-500 via-green-500 to-emerald-600 px-6 py-5 flex justify-between items-center text-white">
            <div>
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <p className="text-white/80 text-[10px] font-black uppercase tracking-[0.2em]">New Order Request</p>
                {displayOrderId && (
                  <span className="bg-white/20 text-white text-[10px] font-black px-2 py-0.5 rounded-full tracking-wider">
                    #{displayOrderId}
                  </span>
                )}
              </div>
              <div className="flex items-baseline gap-1">
                <span className="text-xl font-bold opacity-80">₹</span>
                <h2 className="text-4xl font-black tracking-tighter">{Math.round(Number(earnings || 0) + codCharge)}</h2>
              </div>
            </div>
            <div className="bg-white/10 backdrop-blur-md border border-white/20 rounded-2xl px-4 py-2 text-white flex flex-col items-center min-w-[80px]">
              <span className="text-[9px] font-black uppercase tracking-widest opacity-60">Expires</span>
              <span className="font-black text-2xl tabular-nums leading-none">{timeLeft}s</span>
            </div>
          </div>

          <div className="px-6 py-4 space-y-5">
            {/* Direct Summary Metrics (Horizontal Compact Row) */}
            <div className="flex gap-2">
              <div className="flex-1 p-3 bg-gray-50 rounded-2xl border border-gray-100 flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-white shadow-sm flex items-center justify-center text-emerald-500">
                  <Clock className="w-5 h-5" />
                </div>
                <div className="flex flex-col">
                  <span className="text-[9px] text-gray-400 font-black uppercase tracking-widest leading-none mb-1">EST. Time</span>
                  <span className="text-sm font-black text-gray-900 tracking-tight leading-none">{etaMins} MINS</span>
                </div>
              </div>
              <div className="flex-1 p-3 bg-gray-50 rounded-2xl border border-gray-100 flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-white shadow-sm flex items-center justify-center text-blue-500">
                  <MapPin className="w-5 h-5" />
                </div>
                <div className="flex flex-col">
                  <span className="text-[9px] text-gray-400 font-black uppercase tracking-widest leading-none mb-1">Distance</span>
                  <span className="text-sm font-black text-gray-900 tracking-tight leading-none">{distanceKm} KM</span>
                </div>
              </div>
            </div>

            {isCodVerification && (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3">
                <p className="text-[11px] font-black uppercase tracking-wider text-amber-800">COD order: verify with customer</p>
                <p className="mt-0.5 text-xs font-semibold text-amber-700">
                  After accepting, call the customer to verify the order. Confirm if they agree, or cancel if they deny or don&apos;t pick up. It goes to the restaurant only after verification.
                  {codCharge > 0 ? ` Includes ₹${codCharge} COD charge.` : ''}
                </p>
              </div>
            )}

            {/* Payment: already paid online/wallet vs collect cash */}
            <PaymentBadge order={order} />

            {/* Delivery Locations (Tighter Timeline) */}
            <div className="bg-gray-50/50 rounded-3xl p-5 border border-gray-100/50">
              <div className="flex gap-4 relative">
                <div className="flex flex-col items-center py-1">
                  <div className="w-3 h-3 rounded-full bg-emerald-500 shadow-lg shadow-emerald-500/20" />
                  <div className="flex-1 w-0.5 border-l-2 border-dashed border-gray-200 my-1" />
                  <div className="w-3 h-3 rounded-full bg-blue-500 shadow-lg shadow-blue-500/20" />
                </div>

                <div className="flex-1 space-y-4">
                  <div>
                    <div className="flex items-center justify-between gap-3">
                      <h4 className="text-[10px] font-black uppercase tracking-[0.15em] text-emerald-600 mb-0.5">
                        Restaurant Pickup {distanceKm ? `(${distanceKm} km)` : ''}
                      </h4>
                      {restaurantPhone && (
                        <button
                          onClick={() => (window.location.href = `tel:${restaurantPhone}`)}
                          className="shrink-0 w-8 h-8 rounded-full bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-600 hover:bg-emerald-100 transition-colors active:scale-90"
                          aria-label="Call restaurant"
                        >
                          <Phone className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                    <h3 className="text-gray-950 font-black text-lg leading-tight mb-0.5 line-clamp-1">{restaurantName}</h3>
                    <p className="text-gray-500 text-[11px] font-bold line-clamp-1">{restaurantAddress}</p>
                  </div>

                  <div className="pt-1">
                    <div className="flex items-center justify-between">
                      <h4 className="text-[10px] font-black uppercase tracking-[0.15em] text-blue-600 mb-0.5">
                        Customer Drop {restToCustomerDistKm ? `(${restToCustomerDistKm} km)` : ''}
                      </h4>
                      {mapsLink && (
                        <a href={mapsLink} target="_blank" rel="noreferrer" className="text-[9px] font-black uppercase tracking-widest text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full hover:bg-blue-100 transition-colors">
                          Open Map
                        </a>
                      )}
                    </div>
                    <h3 className="text-gray-950 font-black text-lg leading-tight mb-0.5">{customerName}</h3>
                    <p className="text-gray-500 text-[11px] font-bold line-clamp-1">{customerAddress}</p>
                  </div>
                </div>
              </div>
            </div>

            {/* Order Items Preview with Variations */}
            {Array.isArray(order?.items) && order.items.length > 0 && (
              <div className="bg-gray-50/70 rounded-2xl p-3.5 border border-gray-100 mt-3">
                <p className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">
                  Items ({order.items.length})
                </p>
                <div className="space-y-1.5">
                  {order.items.map((it, idx) => {
                    const v = it.variantName || it.variant || it.variation || it.selectedVariant?.name || it.optionName || it.size || '';
                    return (
                      <div key={idx} className="flex justify-between items-center text-xs font-bold text-gray-900">
                        <span className="truncate pr-2">
                          {it.quantity || 1}x {it.name || 'Item'}
                          {v && <span className="text-orange-600 font-semibold ml-1.5">({v})</span>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Action Area (Fixed / Non-Scrolling Footer) */}
        <div className="px-6 pb-8 pt-2 space-y-4 bg-white">
          {order.isClaimedByOther || order.isAcceptedByOther || order.status === 'accepted_by_other' ? (
            <div className="w-full py-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-800 text-center font-extrabold text-sm shadow-sm flex items-center justify-center gap-2">
              <Clock className="w-5 h-5 text-amber-600" />
              Accepted by other driver
            </div>
          ) : (
            <ActionSlider
              label="Slide to Accept"
              onConfirm={() => onAccept(order)}
              color="bg-emerald-600"
              successLabel="Order Accepted ✓"
            />
          )}

          <button
            onClick={() => (isClosedOnly || !onPass ? onReject() : setShowPass(true))}
            className="w-full text-gray-400 font-black text-[11px] uppercase tracking-[0.2em] hover:text-red-500 transition-colors active:scale-95 py-2"
          >
            {order.isClaimedByOther || order.isAcceptedByOther || order.status === 'accepted_by_other' ? 'Close' : 'Pass this task'}
          </button>
        </div>
        {showPass && (
          <div className="fixed inset-0 z-[400] flex items-end bg-black/50">
            <div className="w-full rounded-t-3xl bg-white p-5">
              <h4 className="text-sm font-black uppercase tracking-widest text-gray-900">Why are you passing?</h4>
              <p className="mt-1 text-xs text-gray-500">Valid reasons are not penalised. Passing without one counts toward your monthly limit.</p>
              <div className="mt-3 space-y-2">
                {PASS_REASONS.map((r) => (
                  <button
                    key={r.label}
                    onClick={() => setPassReason(r)}
                    className={`w-full rounded-xl border p-3 text-left text-sm font-bold active:bg-gray-50 ${passReason?.label === r.label ? 'border-black bg-gray-50' : 'border-gray-200'}`}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
              <PenaltyWarning api={deliveryPerformanceAPI} role="delivery" violationType="ASSIGNMENT_REJECTION" reasonCode={passReason?.reasonCode || ''} reason={passReason?.label || 'none'} className="mt-3" />
              <button
                disabled={!passReason}
                onClick={() => onPass(order, { reasonCode: passReason.reasonCode, reason: passReason.label })}
                className="mt-3 w-full rounded-xl bg-black py-3 text-xs font-black uppercase tracking-widest text-white disabled:opacity-40"
              >
                Confirm pass
              </button>
              <button onClick={() => setShowPass(false)} className="mt-3 w-full py-2 text-xs font-black uppercase tracking-widest text-gray-400">Go back</button>
            </div>
          </div>
        )}
      </motion.div>
    </motion.div>

  );
};
