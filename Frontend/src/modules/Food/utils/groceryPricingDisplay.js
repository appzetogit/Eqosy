/**
 * Derives customer-facing Delivery Charge and Tax from an order/cart pricing snapshot.
 * For Grocery orders, all background GST (delivery + platform + surge + extra charges) is
 * folded into the displayed delivery charge and customer-facing tax is 0, while Admin,
 * rider payouts, and backend accounting retain the exact underlying breakdown.
 */
export function getCustomerBillFees(pricing, fallbackIsGrocery = false) {
  const p = pricing || {};
  const baseDeliveryFee = Number(p.deliveryFee ?? 0);
  const deliveryGst = Number(p.gstBreakdown?.delivery ?? 0);
  const fullTax = Number(p.tax ?? p.gst ?? 0);
  const isGrocery =
    typeof p.isGrocery === "boolean"
      ? p.isGrocery
      : Boolean(p.gstBreakdown?.rates || fallbackIsGrocery);

  const hasUpdatedUserSplit =
    p.userDeliveryFee != null &&
    Number.isFinite(Number(p.userDeliveryFee)) &&
    Number(p.userTax ?? 0) === 0;

  const deliveryFee = isGrocery
    ? hasUpdatedUserSplit
      ? Number(p.userDeliveryFee)
      : Math.round((baseDeliveryFee + fullTax) * 100) / 100
    : baseDeliveryFee;

  const tax = isGrocery ? 0 : fullTax;

  return {
    isGrocery,
    deliveryFee,
    baseDeliveryFee,
    tax,
    deliveryGst: isGrocery ? 0 : deliveryGst,
    rawDeliveryGst: deliveryGst,
    rawTotalGst: fullTax,
  };
}
