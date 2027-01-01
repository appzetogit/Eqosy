import { toast } from "sonner";
import { getCustomerBillFees } from "./groceryPricingDisplay";

const WIDTH_STORAGE_KEY = "restaurant_bill_paper_width";

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const money = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0).toFixed(2);

const formatAddress = (addr) => {
  if (!addr) return "";
  if (typeof addr === "string") return addr.trim();
  if (typeof addr === "object") {
    return (
      [
        addr.street || addr.streetAddress || addr.houseNo || addr.flatNo || addr.addressLine1 || addr.address,
        addr.additionalDetails,
        addr.area || addr.landmark,
        addr.city,
        addr.state,
        addr.pincode || addr.zipCode,
        addr.formattedAddress,
      ]
        .filter((part, idx, arr) => part && arr.indexOf(part) === idx)
        .join(", ") || ""
    );
  }
  return "";
};

export const getSavedThermalPaperWidth = () => {
  try {
    return localStorage.getItem(WIDTH_STORAGE_KEY) === "58" ? "58" : "80";
  } catch {
    return "80";
  }
};

function normalizeReceiptData(order, { audience = "restaurant", companyName = "Eqosy" } = {}) {
  const p = order?.pricing || {};
  const storeName =
    order?.restaurantName ||
    order?.restaurant?.restaurantName ||
    order?.restaurant?.name ||
    (typeof order?.restaurant === "string" ? order.restaurant : "") ||
    order?.restaurantId?.restaurantName ||
    order?.restaurantId?.name ||
    (() => {
      try {
        return localStorage.getItem("restaurant_name") || localStorage.getItem("restaurantName") || "";
      } catch {
        return "";
      }
    })() ||
    companyName ||
    "Eqosy";

  const storeAddress =
    formatAddress(
      order?.restaurantAddress ||
        order?.restaurant?.location?.formattedAddress ||
        order?.restaurant?.address ||
        order?.restaurantId?.location?.formattedAddress ||
        order?.restaurantId?.address ||
        (() => {
          try {
            return localStorage.getItem("restaurant_address") || localStorage.getItem("restaurantAddress") || "";
          } catch {
            return "";
          }
        })(),
    ) || "";

  const storePhone =
    order?.restaurantPhone ||
    order?.restaurant?.phone ||
    order?.restaurant?.contactNumber ||
    order?.restaurantId?.phone ||
    "";

  const customerName = order?.customerName || order?.userId?.name || order?.user?.name || "Customer";
  const customerPhone = order?.customerPhone || order?.userId?.phone || order?.user?.phone || order?.phone || "";
  const customerAddress = formatAddress(order?.customerAddress || order?.deliveryAddress || order?.address);
  const orderId = order?.orderId || order?.id || order?._id || order?.subscriptionId || "N/A";
  const orderDate = order?.createdAt
    ? new Date(order.createdAt).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      })
    : order?.date && order?.time
      ? `${order.date}, ${order.time}`
      : new Date().toLocaleString("en-IN");

  const items = (Array.isArray(order?.items) ? order.items : []).map((item) => {
    const qty = Number(item?.quantity || item?.qty || 1) || 1;
    const price = Number(item?.price) || 0;
    const lineTotal = qty * price;
    const v = item?.variantName || item?.variant || item?.variation || item?.selectedVariant?.name || item?.optionName;
    const nameWithVariant = v && String(v).trim() ? `${item?.name || item?.title || "Item"} (${String(v).trim()})` : (item?.name || item?.title || "Item");
    const addons =
      Array.isArray(item?.addons) && item.addons.length > 0
        ? item.addons.map((a) => a?.name || a?.title || a).filter(Boolean).join(", ")
        : "";
    return {
      qty,
      price,
      lineTotal,
      nameWithVariant,
      addons,
      notes: item?.notes || "",
    };
  });

  const computedItemsTotal = items.reduce((s, it) => s + it.lineTotal, 0);
  const totalQty = items.reduce((s, it) => s + it.qty, 0);
  const subtotal = computedItemsTotal > 0 ? computedItemsTotal : Number(p.subtotal ?? order?.totalItemAmount ?? order?.subtotal ?? 0);

  const packaging = Number(p.packagingFee ?? p.restaurantPackagingCharges ?? order?.packagingFee ?? 0) || 0;
  const platformFee = Number(p.platformFee ?? order?.platformFee ?? 0) || 0;
  const surgeAmount = Number(p.surgeAmount ?? order?.surgeAmount ?? 0) || 0;
  const surgeTitle = p.surgeTitle || order?.surgeTitle || "Surge Charge";
  const additionalCharges = Array.isArray(p.additionalCharges) ? p.additionalCharges : [];
  const additionalChargesTotal = Number(p.additionalChargesTotal ?? 0) || 0;
  const tip = Number(p.deliveryPartnerTip ?? order?.deliveryPartnerTip ?? order?.tip ?? 0) || 0;
  const discount = Number(p.discount ?? order?.couponDiscount ?? order?.itemDiscount ?? order?.discountAmount ?? 0) || 0;

  const isGrocery = Boolean(p.isGrocery || p.gstBreakdown?.rates || order?.restaurantId?.isRestaurant === false);
  const rawDelivery = Number(p.deliveryFee ?? order?.deliveryCharge ?? order?.deliveryFee ?? 0) || 0;
  const rawTax = Number(p.tax ?? order?.vatTax ?? order?.taxAmount ?? order?.tax ?? 0) || 0;

  const customerFees = audience === "customer" ? getCustomerBillFees({ ...p, deliveryFee: rawDelivery, tax: rawTax }, isGrocery) : null;
  const deliveryFee = customerFees ? customerFees.deliveryFee : rawDelivery;
  const tax = customerFees ? customerFees.tax : rawTax;

  const fallbackTotal = Math.max(0, subtotal + packaging + deliveryFee + platformFee + surgeAmount + additionalChargesTotal + tip + tax - discount);
  const grandTotal = Number(order?.totalAmount ?? order?.total ?? p.total ?? fallbackTotal) || fallbackTotal;

  const paymentMethodRaw = String(order?.paymentMethod || order?.payment?.method || order?.paymentType || "").toLowerCase();
  const paymentLabel = paymentMethodRaw
    ? paymentMethodRaw.includes("cod") || paymentMethodRaw.includes("cash")
      ? "CASH ON DELIVERY"
      : paymentMethodRaw.includes("wallet")
        ? "WALLET"
        : "PAID ONLINE"
    : "";

  return {
    companyName,
    audience,
    storeName,
    storeAddress,
    // Customers call the store from the app's call button; the number itself is not printed on their copy.
    storePhone: audience === "customer" ? "" : storePhone,
    customerName,
    // Restaurants never see the customer's number.
    customerPhone: audience === "restaurant" ? "" : customerPhone,
    customerAddress,
    orderId,
    orderDate,
    orderStatus: order?.orderStatus || order?.status || "",
    otpCode: order?.orderOtp || order?.handoverOtp || "",
    deliveryPartnerName: order?.deliveryPartnerName || order?.dispatch?.deliveryPartnerId?.name || "",
    deliveryPartnerPhone:
      audience === "admin" ? order?.deliveryPartnerPhone || order?.dispatch?.deliveryPartnerId?.phone || "" : "",
    paymentLabel,
    items,
    totalQty,
    subtotal,
    packaging,
    deliveryFee,
    platformFee,
    surgeAmount,
    surgeTitle,
    additionalCharges,
    tip,
    tax,
    discount,
    couponCode: p.couponCode || order?.couponCode || "",
    grandTotal,
    sendCutlery: order?.sendCutlery,
    note: order?.note || "",
  };
}

export function buildPlainThermalText(order, options = {}) {
  const d = normalizeReceiptData(order, options);
  const cols = options.paperWidth === "58" ? 32 : 42;
  const sep = "-".repeat(cols);
  const dsep = "=".repeat(cols);
  const row = (l, r) => {
    const left = String(l || "");
    const right = String(r || "");
    const gap = Math.max(1, cols - left.length - right.length);
    return `${left}${" ".repeat(gap)}${right}`;
  };
  const lines = [
    String(d.storeName).toUpperCase().slice(0, cols),
    ...(d.storeAddress ? [d.storeAddress] : []),
    ...(d.storePhone ? [`Ph: ${d.storePhone}`] : []),
    sep,
    row("Order", `#${d.orderId}`),
    row("Date", d.orderDate),
    ...(d.paymentLabel ? [row("Payment", d.paymentLabel)] : []),
    ...(d.otpCode ? [row("OTP", String(d.otpCode))] : []),
    sep,
    `Customer: ${d.customerName}`,
    ...(d.customerPhone ? [`Ph: ${d.customerPhone}`] : []),
    ...(d.customerAddress ? [d.customerAddress] : []),
    sep,
    row("ITEM", "AMOUNT"),
    sep,
    ...d.items.flatMap((it) => [
      it.nameWithVariant,
      ...(it.addons ? [`  + ${it.addons}`] : []),
      ...(it.notes ? [`  * ${it.notes}`] : []),
      row(`  ${it.qty} x ${money(it.price)}`, money(it.lineTotal)),
    ]),
    sep,
    row(`Items (${d.totalQty})`, money(d.subtotal)),
    ...(d.packaging > 0 ? [row("Packaging", money(d.packaging))] : []),
    ...(d.deliveryFee > 0 ? [row("Delivery", money(d.deliveryFee))] : []),
    ...(d.platformFee > 0 ? [row("Platform Fee", money(d.platformFee))] : []),
    ...(d.surgeAmount > 0 ? [row(d.surgeTitle, money(d.surgeAmount))] : []),
    ...d.additionalCharges
      .filter((c) => Number(c?.chargedAmount || 0) > 0)
      .map((c) => row(c.name || "Extra Charge", money(c.chargedAmount))),
    ...(d.tip > 0 ? [row("Tip", money(d.tip))] : []),
    ...(d.tax > 0 ? [row("Tax (GST)", money(d.tax))] : []),
    ...(d.discount > 0 ? [row(d.couponCode ? `Discount (${d.couponCode})` : "Discount", `-${money(d.discount)}`)] : []),
    dsep,
    row("TOTAL", `Rs ${money(d.grandTotal)}`),
    dsep,
    ...(d.note ? [`Note: ${d.note}`] : []),
    "Thank you for your order!",
  ];
  return lines.join("\n");
}

export function buildThermalReceiptHtml(order, options = {}) {
  const d = normalizeReceiptData(order, options);
  const savedWidth = options.paperWidth === "58" || options.paperWidth === "80" ? options.paperWidth : getSavedThermalPaperWidth();
  const plainText80 = buildPlainThermalText(order, { ...options, paperWidth: "80" });
  const plainText58 = buildPlainThermalText(order, { ...options, paperWidth: "58" });

  const itemRows = d.items
    .map(
      (it) => `
      <div class="item">
        <div class="item-name">${esc(it.nameWithVariant)}</div>
        ${it.addons ? `<div class="item-sub">+ ${esc(it.addons)}</div>` : ""}
        ${it.notes ? `<div class="item-sub">* ${esc(it.notes)}</div>` : ""}
        <div class="row"><span>&nbsp;&nbsp;${it.qty} x ${money(it.price)}</span><span class="b">${money(it.lineTotal)}</span></div>
      </div>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Receipt #${esc(d.orderId)}</title>
  <style id="page-size">@page { size: ${savedWidth}mm auto; margin: 0; }</style>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { background: #e5e7eb; }
    body {
      font-family: "Courier New", Courier, "Lucida Console", monospace;
      font-variant-numeric: tabular-nums;
      color: #000;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .receipt { width: 72mm; margin: 12px auto; padding: 3mm 0 8mm; background: #fff; font-size: 12px; line-height: 1.35; font-weight: 600; }
    body.w58 .receipt { width: 48mm; font-size: 10.5px; }
    .inner { padding: 0 2mm; }
    .c { text-align: center; }
    .b { font-weight: 800; }
    .shop { font-size: 1.35em; font-weight: 900; text-transform: uppercase; letter-spacing: 0.4px; word-break: break-word; }
    .sub { font-size: 0.9em; word-break: break-word; }
    .hr { border: 0; border-top: 1px dashed #000; margin: 5px 0; }
    .hr2 { border: 0; border-top: 2px solid #000; margin: 5px 0; }
    .row { display: flex; justify-content: space-between; gap: 6px; }
    .row > span:last-child { text-align: right; white-space: nowrap; }
    .label { font-size: 0.85em; font-weight: 900; text-transform: uppercase; letter-spacing: 0.8px; }
    .item { padding: 3px 0; page-break-inside: avoid; }
    .item-name { font-weight: 800; word-break: break-word; }
    .item-sub { font-size: 0.88em; padding-left: 8px; word-break: break-word; }
    .total { font-size: 1.25em; font-weight: 900; }
    .tag { border: 1.5px solid #000; padding: 3px; margin-top: 5px; text-align: center; font-weight: 900; text-transform: uppercase; }
    .bar { position: sticky; top: 0; z-index: 5; display: flex; gap: 6px; align-items: center; justify-content: center; flex-wrap: wrap;
      padding: 8px; background: #1f2937; font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif; }
    .bar button { border: 0; border-radius: 6px; padding: 8px 12px; font-weight: 700; font-size: 12px; color: #fff; background: #475569; cursor: pointer; }
    .bar button.on { background: #16a34a; }
    .bar .print { background: #2563eb; }
    .bar .copy { background: #0f766e; }
    @media print {
      html, body { background: #fff; margin: 0 !important; padding: 0 !important; width: auto !important; }
      .bar { display: none !important; }
      .receipt { margin: 0 !important; padding: 1mm 0 4mm !important; }
    }
  </style>
</head>
<body class="${savedWidth === "58" ? "w58" : ""}">
  <div class="bar">
    <button type="button" data-w="80">80mm</button>
    <button type="button" data-w="58">58mm</button>
    <button type="button" class="print" onclick="window.print()">Print</button>
    <button type="button" class="copy" id="copy-raw-btn">Copy Thermal Text</button>
  </div>

  <div class="receipt"><div class="inner">
    <div class="c">
      <div class="shop">${esc(d.storeName)}</div>
      ${d.storeAddress ? `<div class="sub">${esc(d.storeAddress)}</div>` : ""}
      ${d.storePhone ? `<div class="sub">Ph: ${esc(d.storePhone)}</div>` : ""}
    </div>

    <hr class="hr"/>
    <div class="row"><span>Order</span><span class="b">#${esc(d.orderId)}</span></div>
    <div class="row"><span>Date</span><span>${esc(d.orderDate)}</span></div>
    ${d.paymentLabel ? `<div class="row"><span>Payment</span><span class="b">${esc(d.paymentLabel)}</span></div>` : ""}
    ${d.otpCode ? `<div class="row"><span>Handover OTP</span><span class="b">${esc(d.otpCode)}</span></div>` : ""}

    <hr class="hr"/>
    <div class="label">Customer</div>
    <div class="b">${esc(d.customerName)}</div>
    ${d.customerPhone ? `<div>Ph: ${esc(d.customerPhone)}</div>` : ""}
    ${d.customerAddress ? `<div class="sub">${esc(d.customerAddress)}</div>` : ""}
    ${d.deliveryPartnerName ? `<div class="sub" style="margin-top:3px;">Rider: ${esc(d.deliveryPartnerName)}${d.deliveryPartnerPhone ? ` (${esc(d.deliveryPartnerPhone)})` : ""}</div>` : ""}

    <hr class="hr"/>
    <div class="row label"><span>Item</span><span>Amount</span></div>
    <hr class="hr"/>
    ${itemRows}

    <hr class="hr"/>
    <div class="row"><span>Items (${d.totalQty})</span><span>${money(d.subtotal)}</span></div>
    ${d.packaging > 0 ? `<div class="row"><span>Packaging</span><span>${money(d.packaging)}</span></div>` : ""}
    ${d.deliveryFee > 0 ? `<div class="row"><span>Delivery Fee</span><span>${money(d.deliveryFee)}</span></div>` : ""}
    ${d.platformFee > 0 ? `<div class="row"><span>Platform Fee</span><span>${money(d.platformFee)}</span></div>` : ""}
    ${d.surgeAmount > 0 ? `<div class="row"><span>${esc(d.surgeTitle)}</span><span>${money(d.surgeAmount)}</span></div>` : ""}
    ${d.additionalCharges
      .filter((c) => Number(c?.chargedAmount || 0) > 0)
      .map((c) => `<div class="row"><span>${esc(c.name || "Extra Charge")}</span><span>${money(c.chargedAmount)}</span></div>`)
      .join("")}
    ${d.tip > 0 ? `<div class="row"><span>Rider Tip</span><span>${money(d.tip)}</span></div>` : ""}
    ${d.tax > 0 ? `<div class="row"><span>Tax (GST)</span><span>${money(d.tax)}</span></div>` : ""}
    ${d.discount > 0 ? `<div class="row"><span>${esc(d.couponCode ? `Discount (${d.couponCode})` : "Discount")}</span><span>-${money(d.discount)}</span></div>` : ""}
    <hr class="hr2"/>
    <div class="row total"><span>TOTAL</span><span>Rs ${money(d.grandTotal)}</span></div>
    <hr class="hr2"/>

    ${d.sendCutlery !== undefined ? `<div class="tag">${d.sendCutlery === false ? "No cutlery" : "Cutlery requested"}</div>` : ""}
    ${d.note ? `<div style="margin-top:5px;"><span class="b">Note:</span> ${esc(d.note)}</div>` : ""}

    <hr class="hr"/>
    <div class="c b">Thank you for your order!</div>
    <div class="c sub">Powered by ${esc(d.companyName || "Eqosy")}</div>
  </div></div>

  <script>
    (function () {
      var text80 = ${JSON.stringify(plainText80)};
      var text58 = ${JSON.stringify(plainText58)};
      var currentWidth = "${savedWidth}";
      var setWidth = function (w) {
        currentWidth = w === "58" ? "58" : "80";
        document.body.className = currentWidth === "58" ? "w58" : "";
        document.getElementById("page-size").textContent = "@page { size: " + currentWidth + "mm auto; margin: 0; }";
        var btns = document.querySelectorAll(".bar button[data-w]");
        for (var i = 0; i < btns.length; i++) btns[i].className = btns[i].getAttribute("data-w") === currentWidth ? "on" : "";
        try { localStorage.setItem("${WIDTH_STORAGE_KEY}", currentWidth); } catch (e) {}
      };
      var btns = document.querySelectorAll(".bar button[data-w]");
      for (var i = 0; i < btns.length; i++) btns[i].onclick = function () { setWidth(this.getAttribute("data-w")); };
      var copyBtn = document.getElementById("copy-raw-btn");
      if (copyBtn) {
        copyBtn.onclick = function () {
          var txt = currentWidth === "58" ? text58 : text80;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(txt).then(function () {
              copyBtn.textContent = "Copied!";
              setTimeout(function () { copyBtn.textContent = "Copy Thermal Text"; }, 1500);
            }).catch(function () {});
          }
        };
      }
      setWidth("${savedWidth}");
    })();
    window.onload = function() {
      setTimeout(function() {
        try { window.print(); } catch(e) {}
      }, 350);
    };
  </script>
</body>
</html>`;
}

export function printThermalReceipt(order, options = {}) {
  if (!order) {
    toast.error("No order data available to print");
    return;
  }

  const toastId = toast.loading("Preparing Thermal Receipt...");
  try {
    const htmlContent = buildThermalReceiptHtml(order, options);
    const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8" });
    const blobUrl = URL.createObjectURL(blob);

    const isMobileDevice =
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "") ||
      typeof window.flutter_inappwebview !== "undefined";

    if (isMobileDevice) {
      toast.dismiss(toastId);
      document.getElementById("restaurant-bill-mobile-overlay")?.remove();

      const overlay = document.createElement("div");
      overlay.id = "restaurant-bill-mobile-overlay";
      overlay.style.cssText = "position:fixed;inset:0;z-index:2147483000;background:#fff;display:flex;flex-direction:column;";

      const bar = document.createElement("div");
      bar.style.cssText = "display:flex;gap:8px;padding:10px;border-bottom:1px solid #e5e7eb;background:#111827;";
      const makeBtn = (label, bg) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.style.cssText = `flex:1;padding:10px;border:0;border-radius:10px;font-weight:700;font-size:13px;color:#fff;background:${bg};`;
        return b;
      };
      const printBtn = makeBtn("Print", "#16a34a");
      const shareBtn = makeBtn("Share / Save", "#2563eb");
      const closeBtn = makeBtn("Close", "#6b7280");
      bar.append(printBtn, shareBtn, closeBtn);

      const frame = document.createElement("iframe");
      frame.style.cssText = "flex:1;width:100%;border:0;background:#fff;";
      frame.srcdoc = htmlContent.replace("window.print();", "");

      closeBtn.onclick = () => {
        overlay.remove();
        URL.revokeObjectURL(blobUrl);
      };
      printBtn.onclick = () => {
        try {
          frame.contentWindow.focus();
          frame.contentWindow.print();
        } catch {
          toast.error("Printing is not supported here. Use Share / Save and print from your thermal printer app.");
        }
      };
      shareBtn.onclick = async () => {
        const orderKey = order?.orderId || order?._id || order?.id || "order";
        const fileName = `receipt-${orderKey}.html`;
        try {
          const file = new File([htmlContent], fileName, { type: "text/html" });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: "Thermal Receipt" });
            return;
          }
          if (navigator.share) {
            await navigator.share({ title: "Thermal Receipt", text: buildPlainThermalText(order, options) });
            return;
          }
        } catch (err) {
          if (err?.name === "AbortError") return;
        }
        const link = document.createElement("a");
        link.href = blobUrl;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
      };

      overlay.append(bar, frame);
      document.body.appendChild(overlay);
      return;
    }

    // If caller explicitly prefers popup preview (e.g. Admin order preview/width selection), open a compact receipt window.
    if (options.preferPopup) {
      toast.dismiss(toastId);
      const printWin = window.open("", "_blank", "width=420,height=720");
      if (printWin) {
        printWin.document.open();
        printWin.document.write(htmlContent);
        printWin.document.close();
        printWin.focus();
        toast.success("Thermal receipt preview opened");
        return;
      }
    }

    let iframe = document.getElementById("restaurant-bill-print-frame");
    if (!iframe) {
      iframe = document.createElement("iframe");
      iframe.id = "restaurant-bill-print-frame";
      iframe.style.position = "fixed";
      iframe.style.right = "-9999px";
      iframe.style.bottom = "-9999px";
      iframe.style.width = "0px";
      iframe.style.height = "0px";
      iframe.style.border = "none";
      document.body.appendChild(iframe);
    }

    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(htmlContent);
    doc.close();

    setTimeout(() => {
      toast.dismiss(toastId);
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
        toast.success("Receipt sent to thermal printer");
      } catch {
        const printWin = window.open(blobUrl, "_blank", "width=420,height=720");
        if (!printWin) {
          window.location.href = blobUrl;
        } else {
          toast.success("Receipt opened for printing");
        }
      }
    }, 350);
  } catch {
    toast.dismiss(toastId);
    toast.error("Failed to generate thermal receipt");
  }
}
