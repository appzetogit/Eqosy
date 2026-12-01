import { useEffect, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { useGroceryMode } from "@food/hooks/useGroceryMode"
import useAppBackNavigation from "@food/hooks/useAppBackNavigation"
import {
  ArrowLeft,
  ShoppingBag,
  Phone,
  Copy,
  Download,
  User,
  CreditCard,
  Calendar,
  MapPin,
  RotateCcw,
  FileText,
  MessageCircle,
} from "lucide-react"
import { orderAPI, restaurantAPI } from "@food/api"
import { useCart } from "@food/context/CartContext"
import { toast } from "sonner"
import { jsPDF } from "jspdf"
import autoTable from "jspdf-autotable"
import { getCompanyNameAsync } from "@food/utils/businessSettings"
import { calculateDistance, getOrderDisplayDistance } from "@food/utils/common"
import { getCustomerBillFees } from "@food/utils/groceryPricingDisplay"
import { determineIsVeg } from "@food/utils/menuItems"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}

export default function UserOrderDetails() {
  const navigate = useNavigate()
  const goBack = useAppBackNavigation()
  const { replaceCart } = useCart()
  const { orderId } = useParams()
  const groceryParam = useGroceryMode()
  const [order, setOrder] = useState(null)
  const [restaurant, setRestaurant] = useState(null)
  const [loading, setLoading] = useState(true)
  const ordersPath = groceryParam ? "/food/user/orders?vertical=grocery" : "/user/orders"
  const [showPlatformFeeModal, setShowPlatformFeeModal] = useState(false)
  const [showDeliveryFeeModal, setShowDeliveryFeeModal] = useState(false)
  const [companyName, setCompanyName] = useState("Eqosy")

  useEffect(() => {
    getCompanyNameAsync().then((name) => {
      if (name) setCompanyName(name)
    })
  }, [])

  useEffect(() => {
    const fetchOrderDetails = async () => {
      try {
        setLoading(true)
        // Fetch using the ID from params (which will now be the MongoDB _id)
        const response = await orderAPI.getOrderDetails(orderId)

        let orderData = null
        if (response?.data?.success && response.data.data?.order) {
          orderData = response.data.data.order
        } else if (response?.data?.order && typeof response.data.order === 'object') {
          orderData = response.data.order
        } else {
          toast.error("Order not found")
          navigate(ordersPath)
          return
        }

        setOrder(orderData)

        // If restaurantId is just a string (not populated), fetch restaurant details separately
        const restaurantId = orderData.restaurantId
        if (restaurantId && typeof restaurantId === 'string' && !orderData.restaurant) {
          try {
            const restaurantResponse = await restaurantAPI.getRestaurantById(restaurantId)
            if (restaurantResponse?.data?.success && restaurantResponse.data.data?.restaurant) {
              setRestaurant(restaurantResponse.data.data.restaurant)
            } else if (restaurantResponse?.data?.restaurant) {
              setRestaurant(restaurantResponse.data.restaurant)
            }
          } catch (restaurantError) {
            debugWarn("Failed to fetch restaurant details:", restaurantError)
            // Don't show error toast, just log it - order details can still be shown
          }
        }
      } catch (error) {
        debugError("Error fetching order details:", error)
        toast.error(
          error?.response?.data?.message || "Failed to load order details"
        )
        navigate(ordersPath)
      } finally {
        setLoading(false)
      }
    }

    fetchOrderDetails()
  }, [orderId, navigate])

  const handleCopyOrderId = async () => {
    if (!order) return
    const id = order.orderId || order._id || orderId
    try {
      await navigator.clipboard.writeText(String(id))
      toast.success("Order ID copied")
    } catch {
      toast.error("Failed to copy Order ID")
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <p className="text-gray-600 text-sm">Loading order details...</p>
      </div>
    )
  }

  if (!order) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center space-y-3">
          <p className="text-gray-700 text-sm font-medium">Order not found</p>
          <button
            onClick={() => navigate(ordersPath)}
            className="px-4 py-2 rounded-lg bg-[color:var(--app-primary,#EB590E)] text-white text-sm font-semibold"
          >
            Back to Orders
          </button>
        </div>
      </div>
    )
  }

  const orderIdDisplay = order.orderId || order._id || orderId
  // Use fetched restaurant data if available, otherwise use order.restaurantId or order.restaurant
  const restaurantObj = restaurant || order?.restaurantId || order?.restaurant || {}
  // Grocery orders come from stores flagged isRestaurant === false
  const isGrocery = groceryParam || restaurantObj.isRestaurant === false
  const storeLabel = isGrocery ? "Store" : "Restaurant"
  const accent = isGrocery ? "#16A34A" : "var(--app-primary,#EB590E)"
  const restaurantName =
    order.restaurantName || restaurantObj.name || restaurantObj.restaurantName || storeLabel

  // Build restaurant address (try restaurant fields first, then fall back)
  const restaurantLocation = (() => {
    const loc = restaurantObj.location || {}

    // Priority 1: direct address on restaurant object
    if (restaurantObj.address) return restaurantObj.address

    // Priority 2: formattedAddress from location
    if (loc.formattedAddress) return loc.formattedAddress

    // Priority 3: generic address / street-style fields
    if (loc.address) return loc.address

    if (loc.street || loc.city) {
      const parts = [
        loc.street,
        loc.area,
        loc.city,
        loc.state,
        loc.zipCode || loc.pincode || loc.postalCode,
      ].filter(Boolean)
      if (parts.length) return parts.join(", ")
    }

    // Priority 4: addressLine1 / addressLine2 style
    if (loc.addressLine1) {
      const parts = [
        loc.addressLine1,
        loc.addressLine2,
        loc.city,
        loc.state,
      ].filter(Boolean)
      if (parts.length) return parts.join(", ")
    }

    // Priority 5: order-level restaurantAddress if present
    if (order.restaurantAddress) return order.restaurantAddress

    // Don't fallback to user delivery address - show empty or "Address not available"
    return "Address not available"
  })()

  const items = Array.isArray(order.items) ? order.items : []
  const pricing = order.pricing || {}
  const customerFees = getCustomerBillFees(
    pricing,
    isGrocery || restaurantObj?.isRestaurant === false || order?.restaurantId?.isRestaurant === false,
  )
  const sendsCutlery = order.sendCutlery !== false

  const userName = order.userName || ""
  const userPhone = order.userPhone || ""
  const paymentMethod = order.payment?.method || "Online"
  const paymentDate = order.createdAt
    ? new Date(order.createdAt).toLocaleString("en-IN", {
      month: "long",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
    : ""

  const addressText =
    order.address?.formattedAddress ||
    [order.address?.street, order.address?.city, order.address?.state, order.address?.zipCode]
      .filter(Boolean)
      .join(", ")

  const savings = Math.max(
    0,
    Math.round(
      Number(order.pricing?.savings ?? order.pricing?.discount ?? order.discount ?? 0)
    )
  )

  // Restaurant phone (multiple fallbacks) - use fetched restaurant data first
  const restaurantPhone =
    restaurantObj.primaryContactNumber ||
    restaurantObj.phone ||
    restaurantObj.contactNumber ||
    order.restaurantPhone ||
    ""

  const handleCallRestaurant = () => {
    if (!restaurantPhone) {
      toast.error(`${storeLabel} phone number not available`)
      return
    }
    window.location.href = `tel:${restaurantPhone}`
  }

  const handleDownloadSummary = async () => {
    try {
      const companyName = await getCompanyNameAsync()
      // Create new PDF document
      const doc = new jsPDF()

      // Title
      doc.setFontSize(16)
      doc.setFont('helvetica', 'bold')
      doc.text(`${companyName} Order: Summary and Receipt`, 105, 20, { align: 'center' })

      // Order details section
      let yPos = 35
      doc.setFontSize(10)
      doc.setFont('helvetica', 'normal')

      // Order ID
      doc.setFont('helvetica', 'bold')
      doc.text('Order ID:', 20, yPos)
      doc.setFont('helvetica', 'normal')
      doc.text(orderIdDisplay, 60, yPos)
      yPos += 7

      // Order Time
      doc.setFont('helvetica', 'bold')
      doc.text('Order Time:', 20, yPos)
      doc.setFont('helvetica', 'normal')
      const orderTimeLines = doc.splitTextToSize(paymentDate || 'N/A', 130)
      doc.text(orderTimeLines, 60, yPos)
      yPos += orderTimeLines.length * 7

      // Customer Name
      doc.setFont('helvetica', 'bold')
      doc.text('Customer Name:', 20, yPos)
      doc.setFont('helvetica', 'normal')
      doc.text(userName || 'Customer', 60, yPos)
      yPos += 7

      // Delivery Address
      doc.setFont('helvetica', 'bold')
      doc.text('Delivery Address:', 20, yPos)
      doc.setFont('helvetica', 'normal')
      const addressLines = doc.splitTextToSize(addressText || 'N/A', 130)
      doc.text(addressLines, 60, yPos)
      yPos += addressLines.length * 7

      // Restaurant Name
      doc.setFont('helvetica', 'bold')
      doc.text(`${storeLabel} Name:`, 20, yPos)
      doc.setFont('helvetica', 'normal')
      doc.text(restaurantName, 60, yPos)
      yPos += 7

      // Restaurant Address
      doc.setFont('helvetica', 'bold')
      doc.text(`${storeLabel} Address:`, 20, yPos)
      doc.setFont('helvetica', 'normal')
      const restaurantAddressLines = doc.splitTextToSize(restaurantLocation || 'N/A', 130)
      doc.text(restaurantAddressLines, 60, yPos)
      yPos += restaurantAddressLines.length * 7 + 5

      // Items table
      const tableData = items.map(item => [
        item.variantName ? `${item.name || 'Item'} (${item.variantName})` : (item.name || 'Item'),
        String(item.quantity || item.qty || 1),
        `?${Number(item.price || 0).toFixed(2)}`,
        `?${Number((item.price || 0) * (item.quantity || item.qty || 1)).toFixed(2)}`
      ])

      autoTable(doc, {
        startY: yPos,
        head: [['Item', 'Quantity', 'Unit Price', 'Total Price']],
        body: tableData,
        theme: 'striped',
        headStyles: { fillColor: [0, 0, 0], textColor: 255, fontStyle: 'bold', fontSize: 10 },
        styles: { fontSize: 9 },
        columnStyles: {
          0: { cellWidth: 80 },
          1: { cellWidth: 30, halign: 'center' },
          2: { cellWidth: 35, halign: 'right' },
          3: { cellWidth: 35, halign: 'right', fontStyle: 'bold' }
        }
      })

      // Get final Y position after table (autoTable adds lastAutoTable property)
      const finalY = (doc.lastAutoTable && doc.lastAutoTable.finalY) ? doc.lastAutoTable.finalY : yPos + (tableData.length * 8) + 20

      // Total
      doc.setFontSize(12)
      let amountLineY = finalY + 10
      const surgeAmount = Number(pricing.surgeAmount || 0)
      if (surgeAmount > 0) {
        doc.setFont('helvetica', 'normal')
        doc.text('Surge Amount:', 145, amountLineY, { align: 'right' })
        doc.text(`?${surgeAmount.toFixed(2)}`, 195, amountLineY, { align: 'right' })
        amountLineY += 8
      }
      for (const charge of (Array.isArray(pricing.additionalCharges) ? pricing.additionalCharges : [])) {
        doc.setFont('helvetica', 'normal')
        doc.text(`${charge.name}:`, 145, amountLineY, { align: 'right' })
        doc.text(charge.isFree ? (charge.freeLabel || 'FREE') : `?${Number(charge.chargedAmount || 0).toFixed(2)}`, 195, amountLineY, { align: 'right' })
        amountLineY += 8
      }
      doc.setFont('helvetica', 'bold')
      doc.text('Total:', 145, amountLineY, { align: 'right' })
      doc.text(`?${Number(pricing.total || 0).toFixed(2)}`, 195, amountLineY, { align: 'right' })

      // Save PDF instantly
      const fileName = `Order_Summary_${orderIdDisplay}_${Date.now()}.pdf`
      doc.save(fileName)

      toast.success("Summary downloaded successfully!")
    } catch (error) {
      debugError("Error generating PDF:", error)
      toast.error("Failed to download summary")
    }
  }

  const handleReorder = (currentOrder) => {
    const restaurantTarget =
      restaurantObj.slug ||
      restaurantObj._id ||
      restaurantObj.restaurantId ||
      (typeof currentOrder?.restaurantId === "string" ? currentOrder.restaurantId : currentOrder?.restaurantId?._id)

    if (!restaurantTarget || !items.length) {
      toast.error("Order items or restaurant information not available")
      return
    }

    const reorderItems = items
      .map((item, index) => {
        const itemId = item.id || item.itemId || item._id
        if (!itemId) return null

        return {
          id: itemId,
          name: item.name || item.foodName || "Item",
          price: Number(item.price) || 0,
          image: item.image || "",
          restaurant: restaurantName,
          restaurantId: restaurantObj._id || restaurantObj.restaurantId || currentOrder?.restaurantId,
          description: item.description || "",
          isVeg: determineIsVeg(item),
          isGrocery,
          quantity: Math.max(1, Number(item.quantity || item.qty) || 1),
          reorderIndex: index,
        }
      })
      .filter(Boolean)

    if (!reorderItems.length) {
      toast.error("No reorderable items found in this order")
      return
    }

    replaceCart(reorderItems)
    toast.success("Items added to cart")
    navigate(`/food/user/restaurants/${restaurantTarget}${isGrocery ? "?vertical=grocery" : ""}`)
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0a0a0a] pb-24 font-sans relative">
      {/* Header */}
      <div className="bg-white dark:bg-zinc-900 p-4 flex items-center sticky top-0 z-20 shadow-sm border-b border-gray-100 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={goBack}
            className="p-1 rounded-full hover:bg-gray-100 dark:hover:bg-zinc-800"
          >
            <ArrowLeft className="w-6 h-6 text-gray-700 dark:text-gray-200 cursor-pointer" />
          </button>
          <h1 className="text-lg font-semibold text-gray-800 dark:text-white">Order Details</h1>
        </div>
      </div>

      {/* Scrollable Content */}
      <div className="p-4 space-y-4">
        {/* Status Card */}
        <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl flex items-center gap-3 shadow-sm border border-gray-100 dark:border-zinc-800">
          <div className="bg-gray-100 dark:bg-zinc-800 p-2 rounded-lg">
            <ShoppingBag className="w-6 h-6 text-gray-600 dark:text-gray-400" />
          </div>
          <div>
            <h2 className="font-semibold text-gray-800 dark:text-white">
              {order.status === "delivered"
                ? "Order was delivered"
                : "Order status: " + (order.status || "Processing")}
            </h2>
          </div>
        </div>

        {/* Restaurant / Store Info Card */}
        <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl shadow-sm border border-gray-100 dark:border-zinc-800">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <img
                src={
                  // Prefer the food image from the first ordered item
                  (Array.isArray(items) && items[0]?.image) ||
                  restaurantObj.profileImage?.url ||
                  restaurantObj.profileImage ||
                  order.restaurantImage ||
                  "https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=100&q=80"
                }
                alt={restaurantName}
                className="w-10 h-10 rounded-lg object-cover"
              />
              <div>
                <h3 className="font-semibold text-gray-800 dark:text-white">{restaurantName}</h3>
                <p className="text-xs text-gray-500 dark:text-gray-400">{restaurantLocation}</p>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide font-medium">
                Order ID: #{orderIdDisplay}
              </span>
              <button type="button" onClick={handleCopyOrderId}>
                <Copy className="w-3 h-3 text-gray-400 dark:text-gray-500 cursor-pointer" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => navigate(`/food/user/orders/${orderIdDisplay}/chat${isGrocery ? "?vertical=grocery" : ""}`)}
              style={{ color: accent }}
              className="text-xs font-semibold flex items-center gap-1 bg-orange-50 dark:bg-orange-950/30 px-2 py-1 rounded-md border border-orange-200 dark:border-orange-900/40 hover:bg-orange-100 transition-colors"
            >
              <MessageCircle size={13} />
              Chat History
            </button>
          </div>

          {!isGrocery && order.status !== "delivered" && (
            <div className="flex items-center gap-2 mb-4">
              <span
                className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold ${sendsCutlery
                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-400 dark:border-emerald-800"
                    : "bg-orange-50 text-orange-700 border border-orange-200 dark:bg-orange-900/20 dark:text-orange-400 dark:border-orange-800"
                  }`}
              >
                {sendsCutlery ? "Send cutlery" : "Don't send cutlery"}
              </span>
            </div>
          )}

          <div className="border-t border-dashed border-gray-200 dark:border-zinc-800 my-3" />

          {items.map((item, idx) => {
            const isVeg = determineIsVeg(item);
            return (
              <div key={idx} className="flex justify-between items-start mt-2">
                <div className="flex items-center gap-2">
                  {!isGrocery && <div
                    className={`w-3 h-3 border ${isVeg ? "border-green-600" : "border-red-600"
                      } flex items-center justify-center p-[1px]`}
                  >
                    <div
                      className={`w-full h-full rounded-full ${isVeg ? "bg-green-600" : "bg-red-600"
                        }`}
                    />
                  </div>}
                  <span className="text-sm text-gray-700 dark:text-gray-300 font-medium">
                    {item.quantity || item.qty || 1} x {item.name}{item.variantName ? ` (${item.variantName})` : ""}
                  </span>
                </div>
                <span className="text-sm text-gray-800 dark:text-gray-200 font-medium">
                  ₹{(item.price || 0).toFixed(2)}
                </span>
              </div>
            )
          })}
        </div>

        {/* Bill Summary Card */}
        <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm overflow-hidden border border-gray-100 dark:border-zinc-800">
          <div className="p-4 flex justify-between items-center border-b border-gray-100 dark:border-zinc-800">
            <div className="flex items-center gap-2">
              <FileText className="w-5 h-5 text-gray-600 dark:text-gray-400" />
              <h3 className="font-semibold text-gray-800 dark:text-white">Bill Summary</h3>
            </div>
            <button
              type="button"
              onClick={handleDownloadSummary}
              className="w-7 h-7 rounded-full bg-orange-50 dark:bg-orange-950/30 flex items-center justify-center text-[color:var(--app-primary,#EB590E)] hover:bg-orange-100 dark:hover:bg-orange-900/40"
            >
              <Download className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-500 dark:text-gray-400">Item total</span>
              <div>
                {pricing.originalItemTotal && (
                  <span className="text-gray-400 dark:text-gray-600 line-through mr-1">
                    ₹{Number(pricing.originalItemTotal).toFixed(2)}
                  </span>
                )}
                <span className="text-gray-800 dark:text-gray-200">
                  ₹{Number(pricing.subtotal || pricing.total || 0).toFixed(2)}
                </span>
              </div>
            </div>
            {!customerFees.isGrocery && customerFees.tax > 0 && (
              <div className="flex justify-between items-start py-0.5">
                <div className="flex flex-col">
                  <span className="text-gray-500 dark:text-gray-400">GST (govt. taxes)</span>
                  <span className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 font-medium">goes to government</span>
                </div>
                <span className="text-gray-800 dark:text-gray-200">
                  ₹{customerFees.tax.toFixed(2)}
                </span>
              </div>
            )}
            <div className="flex justify-between items-start py-1">
              <div className="flex flex-col">
                <button
                  type="button"
                  onClick={() => setShowDeliveryFeeModal(true)}
                  className="text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white transition-colors underline decoration-dotted underline-offset-4 decoration-gray-400 dark:decoration-gray-500 font-medium text-left w-fit text-sm"
                >
                  Delivery partner fee (up to {getOrderDisplayDistance(order)} km)
                </button>
                <span className="text-xs text-gray-500 dark:text-gray-400 mt-1.5 font-medium">Goes to them for their time and effort</span>
              </div>
              <span className={customerFees.deliveryFee === 0 ? "text-[color:var(--app-primary,#EB590E)] font-medium uppercase mt-0.5 text-sm" : "text-gray-800 dark:text-gray-200 font-medium mt-0.5 text-sm"}>
                {customerFees.deliveryFee === 0 ? "FREE" : `₹${customerFees.deliveryFee.toFixed(2)}`}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <button
                type="button"
                onClick={() => setShowPlatformFeeModal(true)}
                className="text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 transition-colors underline decoration-dotted underline-offset-4 decoration-gray-400 dark:decoration-gray-500"
              >
                Platform fee
              </button>
              <span className="text-gray-800 dark:text-gray-200 font-medium">
                ₹{Number(pricing.platformFee || 0).toFixed(2)}
              </span>
            </div>
            {Number(pricing.deliveryPartnerTip || order?.deliveryPartnerTip || order?.tip || 0) > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-500 dark:text-gray-400">Delivery partner tip</span>
                <span className="text-gray-800 dark:text-gray-200">
                  ₹{Number(pricing.deliveryPartnerTip || order?.deliveryPartnerTip || order?.tip || 0).toFixed(2)}
                </span>
              </div>
            )}
            {Number(pricing.surgeAmount || order?.surgeAmount || 0) > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-500 dark:text-gray-400">{pricing.surgeTitle || order?.surgeTitle || "Surge Charge"}</span>
                <span className="text-gray-800 dark:text-gray-200 font-medium">
                  ₹{Number(pricing.surgeAmount || order?.surgeAmount || 0).toFixed(2)}
                </span>
              </div>
            )}
            {(Array.isArray(pricing.additionalCharges) ? pricing.additionalCharges : []).map((charge) => (
              <div key={charge.chargeId || charge.name} className="flex justify-between">
                <span className="text-gray-500 dark:text-gray-400">{charge.name}</span>
                <span className="text-gray-800 dark:text-gray-200 font-medium">
                  {charge.isFree ? (charge.freeLabel || "FREE") : `₹${Number(charge.chargedAmount || 0).toFixed(2)}`}
                </span>
              </div>
            ))}
            <div className="flex justify-between">
              <span className="text-gray-500 dark:text-gray-400">Subscription / other fees</span>
              <span className="text-gray-800 dark:text-gray-200">
                ₹{Number(pricing.subscriptionFee || 0).toFixed(2)}
              </span>
            </div>

            <div className="border-t border-gray-100 dark:border-zinc-800 my-2 pt-2 flex justify-between items-center">
              <span className="font-bold text-gray-800 dark:text-white">Paid</span>
              <span className="font-bold text-gray-800 dark:text-white">
                ₹{Number(pricing.total || 0).toFixed(2)}
              </span>
            </div>
          </div>

          {/* Savings Banner */}
          {savings > 0 && (
            <div className="relative bg-orange-50 dark:bg-orange-950/20 p-3 pb-4 mt-2">
              <div className="absolute -top-1.5 left-0 w-full overflow-hidden leading-none">
                <svg
                  className="relative block w-[calc(100%+1.3px)] h-[8px]"
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 1200 120"
                  preserveAspectRatio="none"
                >
                  <path
                    d="M0,0V46.29c47,0,47,69.5,94,69.5s47-69.5,94-69.5,47,69.5,94,69.5,47-69.5,94-69.5,47,69.5,94,69.5,47-69.5,94-69.5,47,69.5,94,69.5,47-69.5,94-69.5,47,69.5,94,69.5V0Z"
                    fill="currentColor"
                    className="text-white dark:text-zinc-900"
                  />
                </svg>
              </div>

              <div className="flex items-center justify-center gap-2 pt-1 text-[color:var(--app-primary,#EB590E)] font-bold text-sm">
                <span>🎉</span>
                <span>
                  You saved ₹{Math.round(savings)} on this order!
                </span>
              </div>
            </div>
          )}
        </div>

        {/* User & Delivery Details */}
        <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl shadow-sm space-y-5 border border-gray-100 dark:border-zinc-800">
          {/* User */}
          <div className="flex gap-3">
            <div className="w-10 h-10 rounded-full bg-gray-200 dark:bg-zinc-800 flex items-center justify-center">
              <User className="w-5 h-5 text-gray-500 dark:text-gray-400" />
            </div>
            <div>
              <h4 className="font-semibold text-gray-800 dark:text-white text-sm">
                {userName || "Customer"}
              </h4>
              <p className="text-gray-500 dark:text-gray-400 text-xs">{userPhone}</p>
            </div>
          </div>

          {/* Payment */}
          <div className="flex gap-3">
            <div className="mt-0.5">
              <CreditCard className="w-5 h-5 text-gray-500 dark:text-gray-400" />
            </div>
            <div>
              <h4 className="font-semibold text-gray-800 dark:text-white text-sm">
                Payment method
              </h4>
              <p className="text-gray-500 dark:text-gray-400 text-xs mt-0.5">
                Paid via: {paymentMethod.toUpperCase()}
              </p>
            </div>
          </div>

          {/* Date */}
          <div className="flex gap-3">
            <div className="mt-0.5">
              <Calendar className="w-5 h-5 text-gray-500 dark:text-gray-400" />
            </div>
            <div>
              <h4 className="font-semibold text-gray-800 dark:text-white text-sm">
                Payment date
              </h4>
              <p className="text-gray-500 dark:text-gray-400 text-xs mt-0.5">{paymentDate}</p>
            </div>
          </div>

          {/* Address */}
          <div className="flex gap-3">
            <div className="mt-0.5">
              <MapPin className="w-5 h-5 text-gray-500 dark:text-gray-400" />
            </div>
            <div>
              <h4 className="font-semibold text-gray-800 dark:text-white text-sm">
                Delivery address
              </h4>
              <p className="text-gray-500 dark:text-gray-400 text-xs mt-0.5 leading-relaxed">
                {addressText || "Address not available"}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Fixed Bottom Buttons */}
      <div className="fixed bottom-0 w-full bg-white dark:bg-zinc-900 border-t border-gray-200 dark:border-zinc-800 p-4 flex gap-3 z-20">
        <button
          type="button"
          onClick={() => handleReorder(order)}
          className="flex-1 bg-[color:var(--app-primary,#EB590E)] text-white py-3 rounded-lg font-semibold flex items-center justify-center gap-2 hover:bg-[color:var(--app-secondary,#D94F0C)] transition-colors"
        >
          <RotateCcw className="w-4 h-4" />
          Reorder
        </button>
        <button
          type="button"
          onClick={handleDownloadSummary}
          className="flex-1 bg-white dark:bg-zinc-800 border border-[color:var(--app-primary,#EB590E)] text-[color:var(--app-primary,#EB590E)] py-3 rounded-lg font-semibold flex items-center justify-center gap-2 hover:bg-orange-50 dark:hover:bg-orange-900/20 transition-colors"
        >
          <Download className="w-4 h-4" />
          Invoice
        </button>
      </div>

      {/* Restaurant Complaint Button - Below Order Details */}
      {order && (
        <div className="p-4 pb-24">
          <button
            type="button"
            onClick={() => {
              // Use MongoDB _id (ObjectId) for the API call - backend complaint controller expects ObjectId
              // Priority: order._id (MongoDB ObjectId) > orderId from route params
              const orderMongoId = order._id || orderId

              if (!orderMongoId) {
                debugError("Order ID not available:", {
                  order: order ? { _id: order._id, orderId: order.orderId } : null,
                  routeOrderId: orderId
                })
                toast.error("Order ID not available. Please refresh the page.")
                return
              }

              // Convert to string if it's an ObjectId object
              const orderIdString = typeof orderMongoId === 'object' && orderMongoId.toString
                ? orderMongoId.toString()
                : String(orderMongoId)

              debugLog("Navigating to complaint page with orderId:", orderIdString)
              navigate(`/user/complaints/submit/${encodeURIComponent(orderIdString)}`)
            }}
            className="w-full bg-orange-50 dark:bg-orange-950/20 border border-orange-200 dark:border-orange-900/30 text-orange-700 dark:text-orange-400 py-3 rounded-lg font-semibold flex items-center justify-center gap-2 hover:bg-orange-100 dark:hover:bg-orange-900/40 transition-colors"
          >
            <FileText className="w-4 h-4" />
            {storeLabel} Complaint
          </button>
        </div>
      )}

      {/* Platform Fee Modal */}
      {showPlatformFeeModal && (
        <div
          className="fixed inset-0 bg-black/50 z-[10020] flex items-center justify-center p-4"
          onClick={() => setShowPlatformFeeModal(false)}
        >
          <div
            className="bg-white dark:bg-[#18181b] rounded-3xl max-w-sm w-[90vw] p-6 text-center shadow-2xl border border-gray-100 dark:border-zinc-800 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="relative flex items-center justify-center pb-4 border-b border-gray-100 dark:border-zinc-800">
              <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                Platform Fee
              </h3>
              <button
                type="button"
                onClick={() => setShowPlatformFeeModal(false)}
                className="absolute right-0 top-0 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-base text-gray-600 dark:text-gray-300 leading-relaxed font-medium py-2">
              This small fee helps us pay the bills so that we can keep {companyName || "Eqosy"} running
            </p>
            <div>
              <button
                type="button"
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowPlatformFeeModal(false); }}
                className="w-full py-3.5 bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white font-bold text-base rounded-2xl transition-all shadow-md active:scale-98 uppercase tracking-wider border-none"
              >
                OKAY
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Delivery Fee Modal */}
      {showDeliveryFeeModal && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          onClick={() => setShowDeliveryFeeModal(false)}
        >
          <div
            className="bg-white dark:bg-[#18181b] rounded-3xl max-w-sm w-[90vw] p-6 text-left shadow-2xl border border-gray-100 dark:border-zinc-800 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-start border-b border-gray-100 dark:border-zinc-800 pb-4">
              <div>
                <p className="text-base font-bold text-gray-900 dark:text-white underline decoration-dotted underline-offset-4 decoration-gray-400">
                  Delivery partner fee (up to {getOrderDisplayDistance(order)} km)
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400 font-medium mt-1">
                  Goes to them for their time and effort
                </p>
              </div>
              <span className="text-base font-black text-gray-900 dark:text-white shrink-0 ml-3">
                {customerFees.deliveryFee === 0 ? "FREE" : `₹${customerFees.deliveryFee.toFixed(2)}`}
              </span>
            </div>

            <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
              100% of the delivery charge goes directly to your delivery partner to compensate for food pickup and delivery effort.
            </p>

            <button
              type="button"
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDeliveryFeeModal(false); }}
              className="w-full py-3.5 bg-[color:var(--app-primary,#EB590E)] hover:bg-[color:var(--app-secondary,#D94F0C)] text-white font-bold text-base rounded-2xl transition-all shadow-md active:scale-98 uppercase tracking-wider border-none"
            >
              OKAY
            </button>
          </div>
        </div>
      )}
    </div>
  )
}



