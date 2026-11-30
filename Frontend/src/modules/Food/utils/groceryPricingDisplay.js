/**
 * Derives customer-facing Delivery Charge and Tax from an order/cart pricing snapshot.
 * For Grocery orders, delivery GST is merged into the displayed delivery fee so users see
 * only the final tax-inclusive delivery price while Admin & backend retain the full breakdown.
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

  const deliveryFee =
    p.userDeliveryFee != null && Number.isFinite(Number(p.userDeliveryFee))
      ? Number(p.userDeliveryFee)
      : isGrocery
        ? Math.round((baseDeliveryFee + deliveryGst) * 100) / 100
        : baseDeliveryFee;

  const tax =
    p.userTax != null && Number.isFinite(Number(p.userTax))
      ? Number(p.userTax)
      : isGrocery
        ? Math.max(0, Math.round((fullTax - deliveryGst) * 100) / 100)
        : fullTax;

  return {
    isGrocery,
    deliveryFee,
    baseDeliveryFee,
    tax,
    deliveryGst: isGrocery ? 0 : deliveryGst,
    rawDeliveryGst: deliveryGst,
  };
}
