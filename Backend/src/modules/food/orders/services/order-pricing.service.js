import mongoose from 'mongoose';
import { FoodOrder } from '../models/order.model.js';
import { FoodUserPenalty } from '../models/userPenalty.model.js';
import { isCodBlocked } from '../../cancellation/services/cancellation.service.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodFeeSettings } from '../../admin/models/feeSettings.model.js';
import { FoodOffer } from '../../admin/models/offer.model.js';
import { FoodOfferUsage } from '../../admin/models/offerUsage.model.js';
import { FoodDeliverySurgeZone } from '../../admin/models/deliverySurgeZone.model.js';
import { FoodDeliveryCommissionRule } from '../../admin/models/deliveryCommissionRule.model.js';
import { FoodZone } from '../../admin/models/zone.model.js';
import { FoodItem } from '../../admin/models/food.model.js';
import { FoodAddon } from '../../restaurant/models/foodAddon.model.js';
import { isFoodItemAvailableNow } from '../../utils/foodAvailability.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { haversineKm } from './order.helpers.js';
import { getGoogleRoadDistance } from '../utils/googleMaps.js';
import { applyDemoLocationBypass } from '../../admin/services/demoMode.service.js';
import { isRazorpayConfigured } from '../helpers/razorpay.helper.js';
import { getRestaurantCodMaxOrderAmount, isWithinRestaurantCodLimit } from '../../utils/codLimit.js';
import { computeCodCharge } from '../utils/codCharge.js';

export function computePrepaidDiscount(feeSettings, subtotal, maxDiscount = Infinity) {
  const cfg = feeSettings?.prepaidDiscount || {};
  const discountType = cfg.discountType === 'flat' ? 'flat' : 'percentage';
  const value = Math.max(0, Number(cfg.value) || 0);
  const minOrderAmount = Math.max(0, Number(cfg.minOrderAmount) || 0);
  const sub = Math.max(0, Number(subtotal) || 0);
  const enabled = cfg.isEnabled === true && value > 0;

  if (!enabled || sub < minOrderAmount) {
    return {
      isEnabled: enabled,
      discountType,
      value,
      minOrderAmount,
      amount: 0,
    };
  }

  const raw = discountType === 'percentage' ? sub * (value / 100) : value;
  const cap = Number.isFinite(Number(maxDiscount)) ? Math.max(0, Number(maxDiscount)) : raw;
  const amount = Math.round(Math.min(raw, cap) * 100) / 100;

  return {
    isEnabled: true,
    discountType,
    value,
    minOrderAmount,
    amount: Math.max(0, amount),
  };
}
function extractCoords(addressLike) {
  if (!addressLike) return null;
  const coords = addressLike?.location?.coordinates || addressLike?.coordinates;
  if (Array.isArray(coords) && coords.length === 2) {
    const [lng, lat] = coords.map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return [lng, lat];
  }
  const lat = Number(addressLike?.latitude ?? addressLike?.lat ?? addressLike?.location?.latitude ?? addressLike?.location?.lat);
  const lng = Number(addressLike?.longitude ?? addressLike?.lng ?? addressLike?.location?.longitude ?? addressLike?.location?.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    return [lng, lat];
  }
  return null;
}

function isPointInPolygon(lat, lng, polygon = []) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = Number(polygon[i]?.longitude);
    const yi = Number(polygon[i]?.latitude);
    const xj = Number(polygon[j]?.longitude);
    const yj = Number(polygon[j]?.latitude);
    const intersects =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / ((yj - yi) || Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

async function detectZoneIdFromAddress(addressLike) {
  const coords = extractCoords(addressLike);
  if (!coords) return null;
  const [lng, lat] = coords;
  const zones = await FoodZone.find({ isActive: true }).select('_id coordinates').lean();
  const matchedZone = (zones || []).find((zone) => isPointInPolygon(lat, lng, zone?.coordinates || []));
  return matchedZone?._id ? String(matchedZone._id) : null;
}

export async function resolveOrderZoneId(dto = {}, restaurant = null) {
  const detectedZoneId = await detectZoneIdFromAddress(dto?.address || dto?.deliveryAddress);
  if (detectedZoneId && mongoose.Types.ObjectId.isValid(detectedZoneId)) {
    return detectedZoneId;
  }
  if (dto?.zoneId && mongoose.Types.ObjectId.isValid(dto.zoneId)) {
    return String(dto.zoneId);
  }
  if (restaurant?.zoneId && mongoose.Types.ObjectId.isValid(restaurant.zoneId)) {
    return String(restaurant.zoneId);
  }
  return null;
}

async function resolveDistanceRule(distanceKm) {
  if (!Number.isFinite(Number(distanceKm)) || Number(distanceKm) < 0) return null;
  const rules = await FoodDeliveryCommissionRule.find({ status: { $ne: false } }).lean();
  if (!rules.length) return null;
  const d = Number(distanceKm);
  const sorted = [...rules].sort((a, b) => Number(a.minDistance || 0) - Number(b.minDistance || 0));
  const matched = sorted.find((r) => {
    const min = Number(r.minDistance || 0);
    const max = r.maxDistance == null ? null : Number(r.maxDistance);
    return d >= min && (max == null || d < max);
  });
  if (matched) return matched;

  const lowerRule = [...sorted]
    .reverse()
    .find((r) => d >= Number(r.minDistance || 0));

  return lowerRule || sorted[0] || null;
}

/** Active base slab (minDistance <= 0). Flat user fee source matches base-slab pricing. */
async function resolveBaseDistanceSlab() {
  const rules = await FoodDeliveryCommissionRule.find({ status: { $ne: false } }).lean();
  if (!rules.length) return null;
  return (
    [...rules]
      .filter((r) => Number(r.minDistance || 0) <= 0)
      .sort((a, b) => Number(a.minDistance || 0) - Number(b.minDistance || 0))[0] || null
  );
}

/**
 * Re-prices cart lines from the FoodItem collection.
 * - the item must exist and belong to this restaurant,
 * - a variant (if sent) must exist on the item; its price is used, otherwise the item price,
 * - quantity must be a positive integer.
 * Client-sent price/variantPrice are overwritten, so the totals can never be tampered with.
 */
export async function resolveServerPricedItems(rawItems, restaurantId) {
  const lines = Array.isArray(rawItems) ? rawItems : [];
  if (!lines.length) throw new ValidationError('Cart is empty');

  const ids = [...new Set(lines.map((l) => String(l?.itemId || '')))];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new ValidationError('Invalid item in cart');
  }

  const [docs, addonDocs] = await Promise.all([
    FoodItem.find({ _id: { $in: ids } })
      .select('name price variants restaurantId isAvailable isActive')
      .lean(),
    FoodAddon.find({ _id: { $in: ids }, isDeleted: { $ne: true } })
      .select('restaurantId draft published approvalStatus isAvailable')
      .lean(),
  ]);

  const byId = new Map(docs.map((d) => [String(d._id), { ...d, isAddon: false }]));
  for (const a of (addonDocs || [])) {
    const payload = a.published || (a.approvalStatus === 'approved' ? a.draft : null);
    if (payload) {
      byId.set(String(a._id), {
        _id: a._id,
        name: payload.name || a.draft?.name || 'Addon',
        price: Number(payload.price ?? a.draft?.price ?? 0),
        restaurantId: a.restaurantId,
        isAvailable: a.isAvailable !== false,
        isActive: true,
        variants: [],
        isAddon: true,
      });
    }
  }

  return lines.map((line) => {
    const doc = byId.get(String(line.itemId));
    if (!doc) throw new ValidationError(`"${line?.name || 'An item'}" is no longer available`);
    if (restaurantId && String(doc.restaurantId) !== String(restaurantId)) {
      throw new ValidationError(`"${doc.name}" does not belong to this restaurant`);
    }
    if (doc.isAvailable === false || doc.isActive === false) {
      throw new ValidationError(`"${doc.name}" is currently unavailable`);
    }

    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      throw new ValidationError(`Invalid quantity for "${doc.name}"`);
    }

    let unitPrice = Number(doc.price);
    let variantName = '';
    const variantId = line.variantId ? String(line.variantId) : '';
    let resolvedVariantId = variantId;
    if (variantId && !doc.isAddon) {
      // Variant ids change when the restaurant re-saves an item; fall back to the variant name so
      // carts created before the edit keep working.
      const lineVariantName = String(line.variantName || line.variant?.name || '').trim().toLowerCase();
      const variant =
        (doc.variants || []).find((v) => String(v._id) === variantId) ||
        (lineVariantName
          ? (doc.variants || []).find((v) => String(v.name || '').trim().toLowerCase() === lineVariantName)
          : null);
      if (!variant) throw new ValidationError(`Selected option of "${doc.name}" is no longer available`);
      resolvedVariantId = String(variant._id);
      unitPrice = Number(variant.price);
      variantName = variant.name || '';
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new ValidationError(`"${doc.name}" has no valid price`);
    }
    unitPrice = Math.round(unitPrice * 100) / 100;

    return {
      ...line,
      name: doc.name,
      variantId: doc.isAddon ? '' : (resolvedVariantId || line.variantId),
      price: unitPrice,
      variantPrice: (!doc.isAddon && variantId) ? unitPrice : (line.variantPrice || 0),
      variantName: (!doc.isAddon && variantId) ? variantName : (line.variantName || ''),
      quantity,
      isAddon: Boolean(doc.isAddon),
    };
  });
}

/**
 * Evaluates the admin-configured additional charges (e.g. "Small Cart Charge") against the item total.
 * `itemTotal` must be the cart value before delivery/platform fees, taxes and other charges.
 * A charge applies while itemTotal < applicableUnder and becomes FREE once it reaches it.
 * Disabled charges are skipped entirely.
 */
const DEFAULT_BELOW_MESSAGE = 'Add items worth ₹{remaining} more to avoid the {name}.';
const DEFAULT_FREE_MESSAGE = 'No {name} above ₹{threshold}.';
const DEFAULT_FREE_LABEL = 'FREE';

const fillChargeTemplate = (template, values) =>
  String(template).replace(/\{(name|amount|threshold|remaining)\}/g, (_, key) => String(values[key]));

export function evaluateAdditionalCharges(configuredCharges, itemTotal) {
  const total = Number.isFinite(Number(itemTotal)) ? Number(itemTotal) : 0;
  const charges = (Array.isArray(configuredCharges) ? configuredCharges : [])
    .filter((c) => c && c.isEnabled !== false && Number(c.amount) > 0)
    .map((c) => {
      const amount = Math.round(Number(c.amount) * 100) / 100;
      const applicableUnder = Math.round(Number(c.applicableUnder || 0) * 100) / 100;
      const isFree = total >= applicableUnder;
      const name = String(c.name || 'Additional Charge').trim();
      const amountToAvoid = isFree ? 0 : Math.round((applicableUnder - total) * 100) / 100;
      const message = fillChargeTemplate(
        (isFree ? c.freeMessage : c.belowMessage) || (isFree ? DEFAULT_FREE_MESSAGE : DEFAULT_BELOW_MESSAGE),
        { name, amount, threshold: applicableUnder, remaining: amountToAvoid },
      );
      return {
        chargeId: c._id ? String(c._id) : '',
        name,
        amount,
        applicableUnder,
        isFree,
        chargedAmount: isFree ? 0 : amount,
        amountToAvoid,
        freeLabel: String(c.freeLabel || '').trim() || DEFAULT_FREE_LABEL,
        message,
      };
    });
  const chargesTotal = Math.round(charges.reduce((sum, c) => sum + c.chargedAmount, 0) * 100) / 100;
  return { charges, chargesTotal };
}

export async function calculateOrderPricing(userId, dto) {
  const restaurant = await FoodRestaurant.findById(dto.restaurantId)
    .select("status restaurantName isRestaurant zoneId location isAcceptingOrders codEnabled codMaxOrderAmount isActive openingTime closingTime outletTimings deliveryTimings openDays")
    .lean();
  if (!restaurant) throw new ValidationError("Restaurant not found");

  // Dev Mode: move an out-of-zone delivery address next to the restaurant (no-op unless the bypass is on).
  await applyDemoLocationBypass(dto, restaurant);

  try {
    const { FoodRestaurantOutletTimings } = await import('../../restaurant/models/outletTimings.model.js');
    const timingsDoc = await FoodRestaurantOutletTimings.findOne({ restaurantId: dto.restaurantId }).lean();
    if (timingsDoc?.timings) {
      restaurant.outletTimings = timingsDoc.timings;
    }
  } catch {
    // ignore
  }

  const { getRestaurantAvailabilityStatusServer } = await import('../../utils/foodAvailability.js');
  const availabilityDate = dto.scheduledAt ? new Date(dto.scheduledAt) : new Date();
  const availability = getRestaurantAvailabilityStatusServer(restaurant, availabilityDate);
  if (!availability.isOpen) {
    throw new ValidationError(availability.message || "Restaurant is currently closed and not accepting orders");
  }

  // Prices always come from the database; whatever price the client sent is ignored.
  const items = await resolveServerPricedItems(dto.items, dto.restaurantId);
  const subtotal = Math.round(
    items.reduce((sum, it) => sum + it.price * it.quantity, 0) * 100,
  ) / 100;

  const feeDoc = await FoodFeeSettings.findOne({ isActive: true })
    .sort({ createdAt: -1 })
    .lean();
  if (!feeDoc) {
    throw new ValidationError('Fee settings are not configured. Please configure Delivery & Platform Fee first.');
  }
  const feeSettings = feeDoc;

  const isGrocery = restaurant.isRestaurant === false;
  const isGroceryFreePlatformFee = isGrocery && feeSettings.groceryFreePlatformFee === true;

  const packagingFee = 0;
  const configuredPlatformFee = Number(feeSettings.platformFee);
  if (!Number.isFinite(configuredPlatformFee) || configuredPlatformFee < 0) {
    throw new ValidationError('Platform fee is not configured. Please save it in Delivery & Platform Fee settings.');
  }
  const platformFee = isGroceryFreePlatformFee
    ? 0
    : Math.round(configuredPlatformFee * 100) / 100;
  const incentiveRule = feeSettings.deliveryPartnerIncentiveRule || {
    isEnabled: false,
    minOrderAmount: 0,
    incentivePercent: 0,
  };

  const mode = String(feeSettings.deliveryFeeComputationMode || '');
  let deliveryFee = 0;
  let deliveryFeeBreakdown = null;
  let adminDeliveryCommissionPercent = 0;
  let adminDeliveryCommissionAmount = 0;
  let riderDeliveryEarningAfterAdminCommission = 0;
  let adminDeliveryCommissionEnabled = false;
  let deliveryPartnerIncentiveEnabled = Boolean(incentiveRule.isEnabled);
  let deliveryPartnerIncentivePercent = Math.round((Number(incentiveRule.incentivePercent || 0) * 100)) / 100;
  let deliveryPartnerIncentiveAmount = 0;
  let deliveryPartnerIncentiveEligible = false;
  if (mode !== 'distance_order_value') {
    throw new ValidationError('Distance-based delivery fee settings are not configured.');
  }

  let distanceKm = 0;
  if (mode === 'distance_order_value') {
    const restCoords = extractCoords(restaurant);
    const customerCoords = extractCoords(dto?.address || dto?.deliveryAddress);
    if (!restCoords && !customerCoords) {
      throw new ValidationError('Restaurant and customer locations are required for distance-based delivery fee calculation');
    }
    if (!restCoords) {
      throw new ValidationError('Restaurant location is required for distance-based delivery fee calculation');
    }
    if (!customerCoords) {
      throw new ValidationError('Customer location is required for distance-based delivery fee calculation');
    }
    const [rLng, rLat] = restCoords;
    const [cLng, cLat] = customerCoords;
    const straightDistKm = haversineKm(rLat, rLng, cLat, cLng);
    // Estimated road distance fallback in case Google is unreachable. Same 1.08 factor as the Home restaurant card
    // (Frontend utils/common.js calculateDistance), so the card and the bill agree when Google is unavailable.
    distanceKm = Math.round(straightDistKm * 1.08 * 10) / 10;

    // Prefer accurate Google Maps road driving distance (e.g. 5.9 km instead of straight-line 5.2 km)
    try {
      const roadData = await getGoogleRoadDistance(
        { lat: rLat, lng: rLng },
        { lat: cLat, lng: cLng }
      );
      if (roadData?.distanceKm && Number.isFinite(roadData.distanceKm) && roadData.distanceKm > 0) {
        distanceKm = roadData.distanceKm;
      }
    } catch {
      // Fallback safely to estimated road distance (haversineKm * 1.08)
    }

    // 1. Zone Validation: Ensure customer location is inside an active service zone
    const activeZones = await FoodZone.find({ isActive: true }).select('_id name coordinates').lean();
    if (activeZones && activeZones.length > 0) {
      const customerZoneId = await detectZoneIdFromAddress(dto?.address || dto?.deliveryAddress);
      if (!customerZoneId) {
        throw new ValidationError('Your selected delivery location is outside our service zone. Delivery is not available to this location.');
      }
      // Restaurant only delivers inside its own zone (e.g. an Indore restaurant cannot deliver to Dewas).
      const explicitRestZoneId = restaurant?.zoneId ? String(restaurant.zoneId) : '';
      const restaurantZoneId = activeZones.some((z) => String(z._id) === explicitRestZoneId)
        ? explicitRestZoneId
        : await detectZoneIdFromAddress(restaurant);
      if (restaurantZoneId && String(restaurantZoneId) !== String(customerZoneId)) {
        throw new ValidationError('This restaurant does not deliver to your selected location. Please choose a restaurant near you.');
      }
    }

    // 2. Maximum Delivery Distance Validation
    const rules = await FoodDeliveryCommissionRule.find({ status: { $ne: false } }).lean();
    if (rules && rules.length > 0) {
      // An "Unlimited" slab (maxDistance = null) means there is no upper service limit.
      const hasUnlimitedSlab = rules.some(r => r.maxDistance == null);
      const maxDistances = rules.map(r => r.maxDistance).filter(m => m != null && Number.isFinite(Number(m)));
      if (!hasUnlimitedSlab && maxDistances.length > 0) {
        const maxConfiguredKm = Math.max(...maxDistances.map(Number));
        if (distanceKm > maxConfiguredKm) {
          throw new ValidationError(`Delivery location is outside our maximum service distance (${distanceKm.toFixed(1)} km). Maximum delivery radius is ${maxConfiguredKm} km.`);
        }
      }
    }

    const distanceRule = await resolveDistanceRule(distanceKm);
    if (!distanceRule) {
      throw new ValidationError('No active distance slab found for this delivery distance');
    }
    const commissionRows = Array.isArray(feeSettings.distanceSlabAdminDeliveryCommission)
      ? feeSettings.distanceSlabAdminDeliveryCommission
      : [];
    const adminCommissionRow = commissionRows.find((r) => String(r.distanceRuleId) === String(distanceRule._id));
    const minDistance = Number(distanceRule.minDistance || 0);
    const isBaseSlab = minDistance <= 0;
    const userDeliveryFee = Math.round((Number(distanceRule.commissionPerKm || 0) * 100)) / 100;
    const perKmRate = Number(distanceRule.commissionPerKm || 0);
    const fixedPayout = Math.round((Number(distanceRule.basePayout || 0) * 100)) / 100;
    let baseSlabFlatFee = 0;
    let baseSlabMaxKm = null;
    let excessDistanceKm = 0;

    if (isBaseSlab) {
      // Base slab (user): DB base pay only (flat fee for base distance)
      deliveryFee = fixedPayout;
      baseSlabFlatFee = fixedPayout;
      baseSlabMaxKm = distanceRule.maxDistance == null ? null : Number(distanceRule.maxDistance);
      excessDistanceKm = 0;
    } else {
      // Non-base (Option A): base slab user per-km rate as flat + matched per-km × excess beyond base max
      const baseSlab = await resolveBaseDistanceSlab();
      baseSlabFlatFee = baseSlab
        ? Math.round((Number(baseSlab.basePayout || 0) * 100)) / 100
        : 0;
      baseSlabMaxKm =
        baseSlab && baseSlab.maxDistance != null && Number.isFinite(Number(baseSlab.maxDistance))
          ? Number(baseSlab.maxDistance)
          : null;
      // If base max is missing, fall back to full trip distance for the per-km leg
      excessDistanceKm =
        baseSlabMaxKm == null
          ? Math.max(0, Number(distanceKm || 0))
          : Math.max(0, Number(distanceKm || 0) - baseSlabMaxKm);
      const distanceLeg = Math.round(Math.max(0, perKmRate * excessDistanceKm) * 100) / 100;
      deliveryFee = Math.round(Math.max(0, baseSlabFlatFee + distanceLeg) * 100) / 100;
    }

    // 100% of delivery fee goes directly to delivery partner earning (admin takes 0% of delivery fee)
    adminDeliveryCommissionEnabled = false;
    adminDeliveryCommissionPercent = 0;
    adminDeliveryCommissionAmount = 0;
    riderDeliveryEarningAfterAdminCommission = deliveryFee;
    deliveryFeeBreakdown = {
      source: 'distance_slab',
      distanceKm: Math.round(Number(distanceKm || 0) * 100) / 100,
      distanceRuleId: String(distanceRule._id),
      distanceRange: {
        minDistance,
        maxDistance: distanceRule.maxDistance == null ? null : Number(distanceRule.maxDistance)
      },
      orderValue: subtotal,
      appliedDeliveryFee: Number(deliveryFee || 0),
      feeComputation: isBaseSlab
        ? 'base_payout_plus_commission_per_km_x_distance'
        : 'base_slab_flat_plus_commission_per_km_x_excess_distance',
      userDeliveryFee,
      baseSlabFlatFee: isBaseSlab ? fixedPayout : baseSlabFlatFee,
      baseSlabMaxKm: isBaseSlab
        ? (distanceRule.maxDistance == null ? null : Number(distanceRule.maxDistance))
        : baseSlabMaxKm,
      excessDistanceKm: isBaseSlab
        ? Math.round(Number(distanceKm || 0) * 100) / 100
        : Math.round(excessDistanceKm * 100) / 100,
      basePayout: fixedPayout,
      commissionPerKm: perKmRate,
      adminDeliveryCommissionPercent,
      adminDeliveryCommissionAmount,
      riderDeliveryEarningAfterAdminCommission,
      feeSource: isBaseSlab ? 'distance_base_slab' : 'distance_non_base_slab'
    };
  }

  const incentiveThreshold = Math.round((Number(incentiveRule.minOrderAmount || 0) * 100)) / 100;
  deliveryPartnerIncentiveEligible =
    deliveryPartnerIncentiveEnabled &&
    Number.isFinite(subtotal) &&
    subtotal >= incentiveThreshold &&
    deliveryPartnerIncentivePercent > 0;
  deliveryPartnerIncentiveAmount = deliveryPartnerIncentiveEligible
    ? Math.round((subtotal * (deliveryPartnerIncentivePercent / 100)) * 100) / 100
    : 0;

  const configuredGstRate = (feeSettings?.gstRate != null && Number.isFinite(Number(feeSettings.gstRate)))
    ? Math.max(0, Number(feeSettings.gstRate))
    : 0;

  // Admin-defined additional charges (threshold uses the item total only, before fees/taxes/these charges).
  const { charges: configuredAdditionalCharges, chargesTotal: configuredAdditionalChargesTotal } =
    evaluateAdditionalCharges(feeSettings.additionalCharges, subtotal);

  // Penalty from an earlier order the customer could not be reached for (put by admin). Charged once, no GST.
  const penaltyRows = userId && mongoose.isValidObjectId(String(userId))
    ? await FoodUserPenalty.find({
        userId,
        // Cancellation-policy charges stay billable until the money is actually received (an unpaid earlier
        // checkout must not hide them); older "customer unreachable" penalties keep the original behaviour.
        $or: [{ status: 'pending' }, { source: 'cancellation_policy', status: 'applied', paidAt: null }],
      }).select('amount source').sort({ createdAt: 1 }).lean()
    : [];
  const sumRows = (rows) => Math.round(rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0) * 100) / 100;
  const cancelRows = penaltyRows.filter((row) => row.source === 'cancellation_policy');
  const otherRows = penaltyRows.filter((row) => row.source !== 'cancellation_policy');
  const cancellationPenaltyAmount = sumRows(cancelRows);
  const otherPenaltyAmount = sumRows(otherRows);
  const penaltyAmount = Math.round((cancellationPenaltyAmount + otherPenaltyAmount) * 100) / 100;
  const penaltyIds = penaltyRows.map((row) => row._id);
  const codStatus = await isCodBlocked(userId).catch(() => ({ blocked: false, amount: 0 }));
  const additionalCharges = penaltyAmount > 0
    ? [
        ...configuredAdditionalCharges,
        ...(otherPenaltyAmount > 0 ? [{
          chargeId: 'previous-order-penalty',
          name: 'Previous order penalty',
          amount: otherPenaltyAmount,
          applicableUnder: 0,
          isFree: false,
          chargedAmount: otherPenaltyAmount,
          amountToAvoid: 0,
          freeLabel: '',
          message: 'Penalty for an earlier order that could not be delivered because we could not reach you.',
        }] : []),
        ...(cancellationPenaltyAmount > 0 ? [{
          chargeId: 'cancellation-penalty',
          name: 'Outstanding cancellation charges',
          amount: cancellationPenaltyAmount,
          applicableUnder: 0,
          isFree: false,
          chargedAmount: cancellationPenaltyAmount,
          amountToAvoid: 0,
          freeLabel: '',
          message: 'Charges from an earlier order you cancelled after the restaurant had started preparing it.',
        }] : []),
      ]
    : configuredAdditionalCharges;
  const additionalChargesTotal = Math.round((configuredAdditionalChargesTotal + penaltyAmount) * 100) / 100;

  let discount = 0;
  let appliedCoupon = null;
  const codeRaw = dto.couponCode
    ? String(dto.couponCode).trim().toUpperCase()
    : "";

  if (codeRaw) {
    const now = new Date();
    const offer = await FoodOffer.findOne({ couponCode: codeRaw }).lean();
    if (offer) {
      const statusOk = offer.status === "active";
      const startOk = !offer.startDate || now >= new Date(offer.startDate);
      const endOk = !offer.endDate || now < new Date(offer.endDate);
      const isAdminOffer = String(offer.createdByRole || "ADMIN").toUpperCase() !== "RESTAURANT";
      // Any offer created by admin cannot be applied to Grocery section orders (isRestaurant === false).
      const groceryOk = !(isGrocery && isAdminOffer);
      const scopeOk =
        offer.restaurantScope !== "selected" ||
        String(offer.restaurantId || "") === String(dto.restaurantId || "");
      const minOk = subtotal >= (Number(offer.minOrderValue) || 0);
      let usageOk = true;
      if (
        Number(offer.usageLimit) > 0 &&
        Number(offer.usedCount || 0) >= Number(offer.usageLimit)
      ) {
        usageOk = false;
      }

      let perUserOk = true;
      if (userId && Number(offer.perUserLimit) > 0) {
        const usage = await FoodOfferUsage.findOne({
          offerId: offer._id,
          userId,
        }).lean();
        if (usage && Number(usage.count) >= Number(offer.perUserLimit)) {
          perUserOk = false;
        }
      }

      let firstOrderOk = true;
      if (userId && offer.customerScope === "first-time") {
        const c = await FoodOrder.countDocuments({
          userId: new mongoose.Types.ObjectId(userId),
        });
        firstOrderOk = c === 0;
      }
      if (userId && offer.isFirstOrderOnly === true) {
        const c2 = await FoodOrder.countDocuments({
          userId: new mongoose.Types.ObjectId(userId),
        });
        if (c2 > 0) firstOrderOk = false;
      }

      const allowed =
        statusOk &&
        startOk &&
        endOk &&
        groceryOk &&
        scopeOk &&
        minOk &&
        usageOk &&
        perUserOk &&
        firstOrderOk;

      if (allowed) {
        if (offer.discountType === "percentage") {
          const raw = subtotal * (Number(offer.discountValue) / 100);
          const capped = Number(offer.maxDiscount)
            ? Math.min(raw, Number(offer.maxDiscount))
            : raw;
          discount = Math.max(0, Math.min(subtotal, Math.floor(capped)));
        } else {
          discount = Math.max(
            0,
            Math.min(subtotal, Math.floor(Number(offer.discountValue) || 0)),
          );
        }
        appliedCoupon = { code: codeRaw, discount };
      }
    }
  }

  const zoneIdForSurge = await resolveOrderZoneId(dto, restaurant);
  let surgeAmount = 0;
  let surgeTitle = (feeSettings.surgeTitle && String(feeSettings.surgeTitle).trim()) || "Surge Charge";
  if (zoneIdForSurge) {
    const surgeConfig = await FoodDeliverySurgeZone.findOne({ zoneId: zoneIdForSurge }).lean();
    if (surgeConfig?.isEnabled) {
      surgeAmount = Math.round((Number(surgeConfig.surgeAmount || 0) * 100)) / 100;
      if (surgeConfig.surgeTitle && String(surgeConfig.surgeTitle).trim()) {
        surgeTitle = String(surgeConfig.surgeTitle).trim();
      }
    }
  }

  // Grocery outlets (isRestaurant === false): items carry 0% GST. Only the service charges are taxed:
  // delivery fee 5%, platform fee + surge + additional charges (small cart etc.) 18%.
  const GROCERY_DELIVERY_GST_RATE = 5;
  const GROCERY_SERVICE_GST_RATE = 18;

  let itemGst; let platformGst; let deliveryGst; let additionalChargesGst; let surgeGst = 0;
  if (isGrocery) {
    itemGst = 0;
    deliveryGst = Math.round(deliveryFee * (GROCERY_DELIVERY_GST_RATE / 100));
    platformGst = Math.round(platformFee * (GROCERY_SERVICE_GST_RATE / 100));
    surgeGst = Math.round(surgeAmount * (GROCERY_SERVICE_GST_RATE / 100));
    additionalChargesGst = Math.round(configuredAdditionalChargesTotal * (GROCERY_SERVICE_GST_RATE / 100));
  } else {
    // GST uses the same admin-configured Food GST rate for every component, including these charges.
    // The item GST is charged on the value after the coupon discount, so the customer is not taxed on money they never pay.
    itemGst = Math.round(Math.max(0, subtotal - discount) * (configuredGstRate / 100));
    platformGst = Math.round(platformFee * (configuredGstRate / 100));
    deliveryGst = Math.round(deliveryFee * (configuredGstRate / 100));
    additionalChargesGst = Math.round(configuredAdditionalChargesTotal * (configuredGstRate / 100));
  }
  const tax = itemGst + platformGst + deliveryGst + additionalChargesGst + surgeGst;
  const gstBreakdown = {
    item: itemGst, platform: platformGst, delivery: deliveryGst, additionalCharges: additionalChargesGst, surge: surgeGst,
    ...(isGrocery ? { rates: { item: 0, delivery: GROCERY_DELIVERY_GST_RATE, platform: GROCERY_SERVICE_GST_RATE, surge: GROCERY_SERVICE_GST_RATE, additionalCharges: GROCERY_SERVICE_GST_RATE } } : {}),
  };
  // For Grocery orders, fold ALL GST (delivery + platform + surge + additional charges) into the
  // customer-facing `userDeliveryFee` and set `userTax = 0` so customers never see a GST row.
  // Background `deliveryFee`, `tax`, `gstBreakdown`, rider payout, and admin accounting remain exact.
  const userDeliveryFee = isGrocery
    ? Math.round((deliveryFee + tax) * 100) / 100
    : deliveryFee;
  const userTax = isGrocery ? 0 : tax;

  const rawTotal = Math.max(
    0,
    subtotal + packagingFee + deliveryFee + platformFee + tax + surgeAmount + additionalChargesTotal - discount,
  );
  // Bill is rounded to a whole rupee so cash collection and online payment are exact amounts.
  const total = Math.round(rawTotal);
  const roundOff = Math.round((total - rawTotal) * 100) / 100;
  const savings = Math.max(0, Math.round(discount));
  // COD handling charge: added on top of `total` only when the customer pays cash (never on online/wallet).
  const codChargeInfo = computeCodCharge(feeSettings);
  // Prepaid discount: applied to online (razorpay) & wallet orders on item subtotal (never on COD).
  const prepaidDiscountInfo = computePrepaidDiscount(feeSettings, subtotal, total);

  return {
    // Server-priced cart lines; createOrder stores these instead of the client's items.
    items,
    // Pending customer penalties included in this price; createOrder marks them as applied.
    penaltyIds,
    pricing: {
      subtotal,
      tax,
      gstRate: isGrocery ? 0 : configuredGstRate,
      gstBreakdown,
      isGrocery,
      userDeliveryFee,
      userTax,
      packagingFee,
      deliveryFee,
      distanceKm: Math.round(Number(distanceKm || 0) * 10) / 10,
      deliveryFeeBreakdown,
      adminDeliveryCommissionEnabled,
      adminDeliveryCommissionPercent,
      adminDeliveryCommissionAmount,
      riderDeliveryEarningAfterAdminCommission,
      deliveryPartnerIncentiveEnabled,
      deliveryPartnerIncentivePercent,
      deliveryPartnerIncentiveAmount,
      deliveryPartnerIncentiveEligible,
      platformFee,
      groceryFreePlatformFee: isGroceryFreePlatformFee,
      surgeAmount,
      surgeTitle,
      additionalCharges,
      additionalChargesTotal,
      penaltyAmount,
      cancellationPenaltyAmount,
      // COD follows the restaurant's own maximum COD order amount (0 = no COD, default 500).
      codRestaurantEnabled: isWithinRestaurantCodLimit(restaurant, total),
      codRestaurantMaxAmount: getRestaurantCodMaxOrderAmount(restaurant),
      codBlocked: Boolean(codStatus.blocked),
      codBlockedAmount: codStatus.amount || 0,
      discount,
      savings,
      roundOff,
      total,
      currency: "INR",
      couponCode: appliedCoupon?.code || codeRaw || null,
      appliedCoupon,
      codLimit: feeSettings?.codLimit ?? null,
      // `total` excludes the COD charge; cash checkout shows totalWithCod. Prepaid orders simply save codChargeTotal.
      codCharge: codChargeInfo.amount,
      codChargeGstRate: codChargeInfo.gstRate,
      codChargeGst: codChargeInfo.gst,
      codChargeTotal: codChargeInfo.total,
      totalWithCod: Math.round((total + codChargeInfo.total) * 100) / 100,
      prepaidDiscountEnabled: prepaidDiscountInfo.isEnabled,
      prepaidDiscountType: prepaidDiscountInfo.discountType,
      prepaidDiscountValue: prepaidDiscountInfo.value,
      prepaidDiscountMinOrderAmount: prepaidDiscountInfo.minOrderAmount,
      prepaidDiscount: prepaidDiscountInfo.amount,
      totalWithPrepaidDiscount: Math.max(0, Math.round((total - prepaidDiscountInfo.amount) * 100) / 100),
      // Checkout options the admin has left open (online also needs working Razorpay keys).
      paymentMethods: {
        // Cash on Delivery stays off while any cancellation charge is unpaid; it returns the moment it is paid.
        cash: feeSettings?.paymentMethods?.cash !== false && !codStatus.blocked && isWithinRestaurantCodLimit(restaurant, total),
        razorpay: feeSettings?.paymentMethods?.online !== false && isRazorpayConfigured(),
        wallet: feeSettings?.paymentMethods?.wallet !== false,
      },
    },
  };
}
