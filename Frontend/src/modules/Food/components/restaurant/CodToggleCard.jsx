import { useEffect, useState } from "react"
import { Banknote, Clock, Loader2, XCircle } from "lucide-react"
import { toast } from "sonner"
import { restaurantAPI } from "@food/api"

const DEFAULT_COD_MAX_ORDER_AMOUNT = 500

const readMax = (restaurant) => {
  const n = Number(restaurant?.codMaxOrderAmount)
  return restaurant?.codMaxOrderAmount == null || !Number.isFinite(n) || n < 0
    ? DEFAULT_COD_MAX_ORDER_AMOUNT
    : n
}

const formatCodAmount = (amount) => (Number(amount) === 0 ? "₹0 (Off)" : `₹${Number(amount)}`)

/**
 * Restaurant-level "Maximum COD order amount".
 * Changes (increase or decrease) go to admin for approval; live codMaxOrderAmount stays active until approved.
 * Text is plain so the app's page translator renders it in the selected language.
 */
export default function CodToggleCard({ className = "" }) {
  const [savedMax, setSavedMax] = useState(DEFAULT_COD_MAX_ORDER_AMOUNT)
  const [value, setValue] = useState(String(DEFAULT_COD_MAX_ORDER_AMOUNT))
  const [pendingRequest, setPendingRequest] = useState(null)
  const [rejectedRequest, setRejectedRequest] = useState(null)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)

  const syncFromRestaurant = (restaurant) => {
    const max = readMax(restaurant)
    setSavedMax(max)
    const pending = restaurant?.pendingCodChange || null
    setPendingRequest(pending)
    setRejectedRequest(restaurant?.latestRejectedCodChange || null)
    const pendingVal = pending?.requestedData?.codMaxOrderAmount
    setValue(String(pendingVal != null ? pendingVal : max))
  }

  useEffect(() => {
    let cancelled = false
    restaurantAPI
      .getCurrentRestaurant()
      .then((response) => {
        const restaurant =
          response?.data?.data?.restaurant || response?.data?.restaurant || null
        if (cancelled) return
        syncFromRestaurant(restaurant)
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const parsed = value.trim() === "" ? NaN : Number(value)
  const isValid = Number.isInteger(parsed) && parsed >= 0 && parsed <= 100000
  const pendingAmount = pendingRequest?.requestedData?.codMaxOrderAmount
  const isSameAsLive = isValid && parsed === savedMax
  const isSameAsPending = isValid && pendingAmount != null && parsed === Number(pendingAmount)
  const isDirty = isValid && !isSameAsLive && !isSameAsPending

  const save = async () => {
    if (saving || !isValid || !isDirty) return
    setSaving(true)
    try {
      const response = await restaurantAPI.updateCodMaxOrderAmount(parsed)
      const data = response?.data?.data || response?.data || {}
      const updatedRestaurant = data.restaurant || null
      const pendingApproval = Boolean(data.pendingApproval)

      if (updatedRestaurant) {
        syncFromRestaurant(updatedRestaurant)
      }

      if (pendingApproval) {
        toast.success(
          `COD change request (${formatCodAmount(savedMax)} → ${formatCodAmount(parsed)}) sent to admin for approval. Current limit stays ${formatCodAmount(savedMax)} until approved.`,
        )
      } else {
        toast.info("COD limit is already set to this amount.")
      }
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not submit COD limit change. Please try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={`bg-white border border-gray-200 rounded-xl px-4 py-3 ${className}`}>
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-100 flex items-center justify-center shrink-0">
          <Banknote className="w-5 h-5 text-amber-600" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-gray-900">Maximum COD order amount</p>
          <p className="text-xs text-gray-500">
            {savedMax === 0
              ? "Active limit: No Cash on Delivery orders"
              : `Active limit: COD orders up to ₹${savedMax}. Above this, customers pay online.`}
          </p>
        </div>
      </div>

      {pendingRequest && (
        <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <Clock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">Pending admin approval:</span>{" "}
            Requested {formatCodAmount(pendingAmount)} (Live: {formatCodAmount(savedMax)})
          </div>
        </div>
      )}

      {!pendingRequest && rejectedRequest && (
        <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
          <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">
              Last COD request ({formatCodAmount(rejectedRequest?.requestedData?.codMaxOrderAmount)}) rejected:
            </span>{" "}
            {rejectedRequest.rejectionReason || "Rejected by admin"}
          </div>
        </div>
      )}

      <form
        className="mt-3 flex items-stretch gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <div
          className={`flex-1 flex items-center rounded-lg border-2 bg-gray-50 px-3 focus-within:bg-white ${
            value !== "" && !isValid ? "border-red-400" : "border-gray-200 focus-within:border-gray-900"
          }`}
        >
          <span className="text-sm font-bold text-gray-500 mr-1">₹</span>
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            aria-label="Maximum COD order amount in rupees"
            value={value}
            disabled={!loaded || saving}
            onChange={(e) => setValue(e.target.value.replace(/\D/g, "").slice(0, 6))}
            className="w-full bg-transparent py-2 text-base font-bold text-gray-900 outline-none"
            placeholder="500"
          />
        </div>
        <button
          type="submit"
          disabled={!loaded || saving || !isDirty}
          className="px-4 rounded-lg bg-gray-900 text-white text-sm font-bold disabled:bg-gray-200 disabled:text-gray-500 flex items-center justify-center min-w-[72px]"
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : "Request"}
        </button>
      </form>
      <p className="mt-1.5 text-[11px] text-gray-400">
        {value !== "" && !isValid
          ? "Enter an amount from ₹0 to ₹1,00,000"
          : "Increase/decrease requires admin approval before taking effect. Set ₹0 to turn off COD."}
      </p>
    </div>
  )
}
