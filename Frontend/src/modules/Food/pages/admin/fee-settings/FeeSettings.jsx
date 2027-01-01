import { useMemo, useState, useEffect } from "react"
import { Save, Loader2, DollarSign, Plus, Pencil, Trash2 } from "lucide-react"
import { Button } from "@food/components/ui/button"
import { adminAPI } from "@food/api"
import { toast } from "sonner"
import ZoneAutoSurge from "./ZoneAutoSurge"

const toNum = (v, fallback = 0) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

const round2 = (n) => Math.round(n * 100) / 100

/**
 * Mirrors Backend order-pricing.service.js (calculateOrderPricing) so the admin sees
 * exactly how a customer's delivery fee is derived from the configured slabs.
 */
const previewDeliveryFee = (distanceKm, rules) => {
  const d = toNum(distanceKm, NaN)
  if (!Number.isFinite(d) || d < 0) return null
  const active = rules.filter((r) => r.status !== false).sort((a, b) => toNum(a.minDistance) - toNum(b.minDistance))
  if (!active.length) return { error: "No active slab configured" }

  const maxes = active.map((r) => r.maxDistance).filter((m) => m != null && Number.isFinite(Number(m))).map(Number)
  if (maxes.length && d > Math.max(...maxes)) {
    return { error: `Beyond max delivery distance (${Math.max(...maxes)} km) - delivery not available` }
  }

  const matched =
    active.find((r) => d >= toNum(r.minDistance) && (r.maxDistance == null || d < toNum(r.maxDistance))) ||
    [...active].reverse().find((r) => d >= toNum(r.minDistance)) ||
    active[0]

  const baseSlab = active.find((r) => toNum(r.minDistance) <= 0) || null
  if (toNum(matched.minDistance) <= 0) {
    const fee = round2(toNum(matched.basePayout))
    return {
      fee,
      steps: [`${d} km falls in base slab (0 - ${matched.maxDistance == null ? "unlimited" : `${toNum(matched.maxDistance)} km`})`, `Fee = base price Rs.${fee}`],
    }
  }

  const baseFlat = baseSlab ? round2(toNum(baseSlab.basePayout)) : 0
  const baseMax = baseSlab && baseSlab.maxDistance != null ? toNum(baseSlab.maxDistance) : null
  const perKm = toNum(matched.commissionPerKm)
  const extraKm = baseMax == null ? d : Math.max(0, d - baseMax)
  const extra = round2(perKm * extraKm)
  const fee = round2(baseFlat + extra)
  return {
    fee,
    steps: [
      `${d} km falls in slab ${toNum(matched.minDistance)} - ${matched.maxDistance == null ? "unlimited" : `${toNum(matched.maxDistance)} km`}`,
      `Base price (covers first ${baseMax ?? 0} km) = Rs.${baseFlat}`,
      `Extra distance = ${d} - ${baseMax ?? 0} = ${round2(extraKm)} km`,
      `Extra charge = ${round2(extraKm)} km x Rs.${perKm}/km = Rs.${extra}`,
      `Fee = Rs.${baseFlat} + Rs.${extra} = Rs.${fee}`,
    ],
  }
}

const GROCERY_DELIVERY_GST_RATE = 5
const GROCERY_SERVICE_GST_RATE = 18

const previewGroceryPricing = (baseFee, settings) => {
  const deliveryFee = round2(toNum(baseFee, 0))
  const deliveryGst = Math.round(deliveryFee * (GROCERY_DELIVERY_GST_RATE / 100))
  const groceryUserDeliveryFee = round2(deliveryFee + deliveryGst)
  const foodGstRate = Math.max(0, toNum(settings?.gstRate, 0))
  const foodDeliveryGst = Math.round(deliveryFee * (foodGstRate / 100))
  const platformFee = settings?.groceryFreePlatformFee ? 0 : Math.max(0, Math.round(toNum(settings?.platformFee, 0)))
  const platformGst = Math.round(platformFee * (GROCERY_SERVICE_GST_RATE / 100))
  return {
    deliveryFee,
    deliveryGst,
    groceryUserDeliveryFee,
    foodGstRate,
    foodDeliveryGst,
    platformFee,
    platformGst,
  }
}

export default function FeeSettings() {
  const [feeSettings, setFeeSettings] = useState({
    deliveryFeeComputationMode: "distance_order_value",
    distanceSlabAdminDeliveryCommission: [],
    deliveryPartnerIncentiveRule: {
      isEnabled: false,
      minOrderAmount: "0",
      incentivePercent: "0",
    },
    platformFee: "",
    groceryFreePlatformFee: false,
    surgeTitle: "Surge Charge",
    gstRate: "",
    codLimit: "",
    codChargeEnabled: false,
    codChargeAmount: "",
    prepaidDiscountEnabled: false,
    prepaidDiscountType: "percentage",
    prepaidDiscountValue: "",
    prepaidDiscountMinOrderAmount: "",
  })
  const [additionalCharges, setAdditionalCharges] = useState([])
  const emptyChargeForm = { _id: "", name: "", amount: "", applicableUnder: "", belowMessage: "", freeMessage: "", freeLabel: "" }
  const [chargeForm, setChargeForm] = useState(emptyChargeForm)
  const [savingCharges, setSavingCharges] = useState(false)
  const [distanceRules, setDistanceRules] = useState([])
  const [loadingFeeSettings, setLoadingFeeSettings] = useState(false)
  const [savingFeeSettings, setSavingFeeSettings] = useState(false)

  const [slabModalOpen, setSlabModalOpen] = useState(false)
  const [editingRule, setEditingRule] = useState(null)
  const [savingRule, setSavingRule] = useState(false)
  const [form, setForm] = useState({
    name: "",
    minDistance: "0",
    maxDistance: "",
    maxDistanceUnlimited: false,
    basePayout: "",
    commissionPerKm: "",
    status: true,
  })

  const [newRange, setNewRange] = useState({
    minDistance: "0",
    maxDistance: "",
    maxDistanceUnlimited: false,
    basePayout: "0",
    commissionPerKm: "0",
    adminCommissionPercent: "0",
  })

  const [previewDistance, setPreviewDistance] = useState("0.5")

  const [zoneSurges, setZoneSurges] = useState([])
  const [weatherConfigured, setWeatherConfigured] = useState(true)
  const [savingZoneId, setSavingZoneId] = useState("")
  const [zoneSearchQuery, setZoneSearchQuery] = useState("")
  const [zonePage, setZonePage] = useState(1)
  const zonePageSize = 5

  const getDistanceRuleAdminCommissionConfig = (ruleId) =>
    feeSettings.distanceSlabAdminDeliveryCommission.find((r) => String(r.distanceRuleId) === String(ruleId)) || null

  const setDistanceRuleAdminCommissionConfig = (ruleId, updater) => {
    const prev = feeSettings.distanceSlabAdminDeliveryCommission
    const idx = prev.findIndex((r) => String(r.distanceRuleId) === String(ruleId))
    const next = [...prev]
    if (idx === -1) {
      next.push(updater({ distanceRuleId: String(ruleId), isEnabled: false, adminDeliveryCommissionPercent: 0 }))
    } else {
      next[idx] = updater(next[idx])
    }
    setFeeSettings((s) => ({ ...s, distanceSlabAdminDeliveryCommission: next }))
  }

  const sortedDistanceRules = useMemo(() => {
    return [...distanceRules].sort((a, b) => toNum(a.minDistance) - toNum(b.minDistance))
  }, [distanceRules])

  const filteredZoneSurges = useMemo(() => {
    const q = String(zoneSearchQuery || "").trim().toLowerCase()
    if (!q) return zoneSurges
    return zoneSurges.filter((z) => String(z.zoneName || "").toLowerCase().includes(q))
  }, [zoneSurges, zoneSearchQuery])

  const zoneTotalPages = Math.max(1, Math.ceil(filteredZoneSurges.length / zonePageSize))
  const paginatedZoneSurges = useMemo(() => {
    const safePage = Math.min(zonePage, zoneTotalPages)
    const start = (safePage - 1) * zonePageSize
    return filteredZoneSurges.slice(start, start + zonePageSize)
  }, [filteredZoneSurges, zonePage, zoneTotalPages])

  const fetchFeeSettings = async () => {
    try {
      setLoadingFeeSettings(true)
      const response = await adminAPI.getFeeSettings()
      const saved = response?.data?.data?.feeSettings
      setAdditionalCharges(Array.isArray(saved?.additionalCharges) ? saved.additionalCharges : [])
      if (saved) {
        setFeeSettings({
          deliveryFeeComputationMode: "distance_order_value",
          distanceSlabAdminDeliveryCommission: saved.distanceSlabAdminDeliveryCommission || [],
          deliveryPartnerIncentiveRule: {
            isEnabled: saved.deliveryPartnerIncentiveRule?.isEnabled === true,
            minOrderAmount: String(saved.deliveryPartnerIncentiveRule?.minOrderAmount ?? 0),
            incentivePercent: String(saved.deliveryPartnerIncentiveRule?.incentivePercent ?? 0),
          },
          platformFee: saved.platformFee ?? "",
          groceryFreePlatformFee: saved.groceryFreePlatformFee === true,
          surgeTitle: saved.surgeTitle || "Surge Charge",
          gstRate: saved.gstRate ?? "",
          codLimit: saved.codLimit ?? "",
          codChargeEnabled: saved.codCharge?.isEnabled === true,
          codChargeAmount: saved.codCharge?.amount != null ? String(saved.codCharge.amount) : "",
          prepaidDiscountEnabled: saved.prepaidDiscount?.isEnabled === true,
          prepaidDiscountType: saved.prepaidDiscount?.discountType === "flat" ? "flat" : "percentage",
          prepaidDiscountValue: saved.prepaidDiscount?.value != null ? String(saved.prepaidDiscount.value) : "",
          prepaidDiscountMinOrderAmount:
            saved.prepaidDiscount?.minOrderAmount != null ? String(saved.prepaidDiscount.minOrderAmount) : "",
        })
      } else {
        setFeeSettings({
          deliveryFeeComputationMode: "distance_order_value",
          distanceSlabAdminDeliveryCommission: [],
          deliveryPartnerIncentiveRule: {
            isEnabled: false,
            minOrderAmount: "0",
            incentivePercent: "0",
          },
          platformFee: "",
          groceryFreePlatformFee: false,
          gstRate: "",
          codLimit: "",
          codChargeEnabled: false,
          codChargeAmount: "",
          prepaidDiscountEnabled: false,
          prepaidDiscountType: "percentage",
          prepaidDiscountValue: "",
          prepaidDiscountMinOrderAmount: "",
        })
      }
    } catch {
      toast.error("Failed to load fee settings")
    } finally {
      setLoadingFeeSettings(false)
    }
  }

  const fetchDistanceRules = async () => {
    try {
      const response = await adminAPI.getCommissionRules()
      const rows = response?.data?.data?.commissions || []
      setDistanceRules(Array.isArray(rows) ? rows : [])
    } catch {
      setDistanceRules([])
      toast.error("Failed to load distance slabs")
    }
  }

  const fetchZoneSurges = async () => {
    try {
      const response = await adminAPI.getZoneSurgeConfigs()
      const rows = response?.data?.data?.surgeConfigs
      setZoneSurges(Array.isArray(rows) ? rows : [])
      setWeatherConfigured(response?.data?.data?.weatherConfigured !== false)
    } catch {
      setZoneSurges([])
    }
  }

  useEffect(() => {
    fetchFeeSettings()
    fetchDistanceRules()
    fetchZoneSurges()
  }, [])

  const validateSlabPayload = ({ minDistance, maxDistance, basePayout, commissionPerKm }) => {
    if (!Number.isFinite(minDistance) || minDistance < 0) return "Minimum distance must be 0 or greater"
    if (maxDistance !== null && (!Number.isFinite(maxDistance) || maxDistance < minDistance)) return "Maximum distance must be greater than or equal to minimum distance"
    if (!Number.isFinite(basePayout) || basePayout < 0) return "Base payout must be 0 or greater"
    if (!Number.isFinite(commissionPerKm) || commissionPerKm < 0) return "Per km charge must be 0 or greater"
    if (minDistance > 0 && commissionPerKm <= 0) return "Non-base slab must have per km charge > 0"
    return null
  }

  const openEditSlab = (rule) => {
    setEditingRule(rule)
    const isUnlimited = rule.maxDistance == null
    setForm({
      name: rule.name || "",
      minDistance: String(rule.minDistance ?? 0),
      maxDistance: isUnlimited ? "" : String(rule.maxDistance ?? ""),
      maxDistanceUnlimited: isUnlimited,
      basePayout: String(rule.basePayout ?? 0),
      commissionPerKm: String(rule.commissionPerKm ?? 0),
      status: Boolean(rule.status),
    })
    setSlabModalOpen(true)
  }

  const handleSaveSlab = async () => {
    const minDistance = toNum(form.minDistance, NaN)
    const maxDistance = form.maxDistanceUnlimited || form.maxDistance === "" ? null : toNum(form.maxDistance, NaN)
    const basePayout = toNum(form.basePayout, NaN)
    const commissionPerKm = toNum(form.commissionPerKm, NaN)
    const validationError = validateSlabPayload({ minDistance, maxDistance, basePayout, commissionPerKm })
    if (validationError) {
      toast.error(validationError)
      return
    }
    try {
      setSavingRule(true)
      const payload = {
        name: String(form.name || "").trim() || (maxDistance == null ? `${minDistance}+ km` : `${minDistance}-${maxDistance} km`),
        minDistance,
        maxDistance,
        userDeliveryFee: commissionPerKm,
        basePayout,
        commissionPerKm,
        status: Boolean(form.status),
      }
      await adminAPI.updateCommissionRule(editingRule._id, payload)
      toast.success("Distance slab updated")
      setSlabModalOpen(false)
      await fetchDistanceRules()
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to update distance slab")
    } finally {
      setSavingRule(false)
    }
  }

  const handleAddRange = async () => {
    const minDistance = toNum(newRange.minDistance, NaN)
    const maxDistance = newRange.maxDistanceUnlimited || newRange.maxDistance === "" ? null : toNum(newRange.maxDistance, NaN)
    const basePayout = toNum(newRange.basePayout, NaN)
    const commissionPerKm = toNum(newRange.commissionPerKm, NaN)
    const adminCommissionPercent = toNum(newRange.adminCommissionPercent, 0)
    const validationError = validateSlabPayload({ minDistance, maxDistance, basePayout, commissionPerKm })
    if (validationError) {
      toast.error(validationError)
      return
    }
    if (adminCommissionPercent < 0 || adminCommissionPercent > 100) {
      toast.error("Admin commission must be between 0 and 100")
      return
    }
    try {
      setSavingRule(true)
      const payload = {
        name: maxDistance == null ? `${minDistance}+ km` : `${minDistance}-${maxDistance} km`,
        minDistance,
        maxDistance,
        userDeliveryFee: commissionPerKm,
        basePayout,
        commissionPerKm,
        status: true,
      }
      const response = await adminAPI.createCommissionRule(payload)
      const created = response?.data?.data?.commission || response?.data?.commission
      const newRuleId = created?._id
      if (newRuleId) {
        setDistanceRuleAdminCommissionConfig(newRuleId, () => ({
          distanceRuleId: String(newRuleId),
          isEnabled: adminCommissionPercent > 0,
          adminDeliveryCommissionPercent: adminCommissionPercent,
        }))
      }
      setNewRange({
        minDistance: "0",
        maxDistance: "",
        maxDistanceUnlimited: false,
        basePayout: "0",
        commissionPerKm: "0",
        adminCommissionPercent: "0",
      })
      await fetchDistanceRules()
      toast.success("Distance slab added")
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to add distance slab")
    } finally {
      setSavingRule(false)
    }
  }

  const handleDeleteSlab = async (rule) => {
    if (!rule?._id) return
    const ok = window.confirm(`Delete slab "${rule.name}"?`)
    if (!ok) return
    try {
      await adminAPI.deleteCommissionRule(rule._id)
      setFeeSettings((prev) => ({
        ...prev,
        distanceSlabAdminDeliveryCommission: (prev.distanceSlabAdminDeliveryCommission || []).filter(
          (r) => String(r.distanceRuleId) !== String(rule._id)
        ),
      }))
      await fetchDistanceRules()
      toast.success("Distance slab deleted")
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to delete slab")
    }
  }

  const handleSaveFeeSettings = async () => {
    try {
      const invalidCommission = (feeSettings.distanceSlabAdminDeliveryCommission || []).find((row) =>
        (!Number.isFinite(Number(row?.adminDeliveryCommissionPercent)) ||
          Number(row?.adminDeliveryCommissionPercent) < 0 ||
          Number(row?.adminDeliveryCommissionPercent) > 100)
      )
      if (invalidCommission) {
        toast.error("Admin delivery commission must be between 0 and 100")
        return
      }
      const incentiveThreshold = Number(feeSettings.deliveryPartnerIncentiveRule?.minOrderAmount || 0)
      const incentivePercent = Number(feeSettings.deliveryPartnerIncentiveRule?.incentivePercent || 0)
      if (!Number.isFinite(incentiveThreshold) || incentiveThreshold < 0) {
        toast.error("Incentive threshold must be 0 or greater")
        return
      }
      if (!Number.isFinite(incentivePercent) || incentivePercent < 0 || incentivePercent > 100) {
        toast.error("Incentive percentage must be between 0 and 100")
        return
      }
      const platformFee = Number(feeSettings.platformFee)
      if (feeSettings.platformFee === "" || !Number.isFinite(platformFee) || platformFee < 0) {
        toast.error("Platform fee must be 0 or greater")
        return
      }
      const gstRate = Number(feeSettings.gstRate)
      if (feeSettings.gstRate === "" || !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100) {
        toast.error("GST rate must be between 0 and 100")
        return
      }
      const codLimit =
        feeSettings.codLimit === "" || feeSettings.codLimit == null
          ? null
          : Number(feeSettings.codLimit)
      if (codLimit !== null && (!Number.isFinite(codLimit) || codLimit < 0)) {
        toast.error("COD order limit must be 0 or greater")
        return
      }
      const codChargeAmount = feeSettings.codChargeAmount === "" ? 0 : Number(feeSettings.codChargeAmount)
      if (!Number.isFinite(codChargeAmount) || codChargeAmount < 0 || codChargeAmount > 1000) {
        toast.error("COD charge must be between 0 and 1000")
        return
      }
      if (feeSettings.codChargeEnabled && codChargeAmount <= 0) {
        toast.error("Enter a COD charge greater than 0, or switch the COD charge off")
        return
      }
      const prepaidDiscountType = feeSettings.prepaidDiscountType === "flat" ? "flat" : "percentage"
      const prepaidDiscountValue =
        feeSettings.prepaidDiscountValue === "" ? 0 : Number(feeSettings.prepaidDiscountValue)
      const prepaidDiscountMinOrder =
        feeSettings.prepaidDiscountMinOrderAmount === "" ? 0 : Number(feeSettings.prepaidDiscountMinOrderAmount)
      if (!Number.isFinite(prepaidDiscountValue) || prepaidDiscountValue < 0 || prepaidDiscountValue > 10000) {
        toast.error("Prepaid discount value must be between 0 and 10000")
        return
      }
      if (prepaidDiscountType === "percentage" && prepaidDiscountValue > 100) {
        toast.error("Prepaid discount percentage cannot exceed 100%")
        return
      }
      if (feeSettings.prepaidDiscountEnabled && prepaidDiscountValue <= 0) {
        toast.error("Enter a prepaid discount greater than 0, or switch Prepaid Discount off")
        return
      }
      if (!Number.isFinite(prepaidDiscountMinOrder) || prepaidDiscountMinOrder < 0) {
        toast.error("Min order amount for prepaid discount must be 0 or greater")
        return
      }

      setSavingFeeSettings(true)
      const response = await adminAPI.createOrUpdateFeeSettings({
        deliveryFeeComputationMode: "distance_order_value",
        distanceSlabAdminDeliveryCommission: (feeSettings.distanceSlabAdminDeliveryCommission || []).map((r) => ({
          distanceRuleId: r.distanceRuleId,
          adminDeliveryCommissionPercent: Number(r.adminDeliveryCommissionPercent || 0),
          isEnabled: Number(r.adminDeliveryCommissionPercent || 0) > 0,
        })),
        deliveryPartnerIncentiveRule: {
          isEnabled: feeSettings.deliveryPartnerIncentiveRule?.isEnabled === true,
          minOrderAmount: Number(feeSettings.deliveryPartnerIncentiveRule?.minOrderAmount || 0),
          incentivePercent: Number(feeSettings.deliveryPartnerIncentiveRule?.incentivePercent || 0),
        },
        platformFee,
        groceryFreePlatformFee: feeSettings.groceryFreePlatformFee === true,
        surgeTitle: String(feeSettings.surgeTitle || "").trim() || "Surge Charge",
        gstRate,
        codLimit,
        codCharge: { isEnabled: feeSettings.codChargeEnabled === true, amount: codChargeAmount },
        prepaidDiscount: {
          isEnabled: feeSettings.prepaidDiscountEnabled === true,
          discountType: prepaidDiscountType,
          value: prepaidDiscountValue,
          minOrderAmount: prepaidDiscountMinOrder,
        },
        isActive: true,
      })
      if (response?.data?.success) {
        toast.success("Fee settings saved successfully")
        await fetchFeeSettings()
      } else {
        toast.error(response?.data?.message || "Failed to save fee settings")
      }
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to save fee settings")
    } finally {
      setSavingFeeSettings(false)
    }
  }

  // Additional charges save immediately (independent of the "Save Settings" button).
  const persistAdditionalCharges = async (next, successMessage) => {
    try {
      setSavingCharges(true)
      const response = await adminAPI.createOrUpdateFeeSettings({
        additionalCharges: next.map((c) => ({
          ...(c._id ? { _id: c._id } : {}),
          name: String(c.name || "").trim(),
          amount: Number(c.amount),
          applicableUnder: Number(c.applicableUnder),
          isEnabled: c.isEnabled !== false,
          belowMessage: String(c.belowMessage || "").trim(),
          freeMessage: String(c.freeMessage || "").trim(),
          freeLabel: String(c.freeLabel || "").trim(),
        })),
      })
      if (!response?.data?.success) {
        toast.error(response?.data?.message || "Failed to save additional charges")
        return false
      }
      const saved = response?.data?.data?.feeSettings
      setAdditionalCharges(Array.isArray(saved?.additionalCharges) ? saved.additionalCharges : next)
      toast.success(successMessage)
      return true
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to save additional charges")
      return false
    } finally {
      setSavingCharges(false)
    }
  }

  const resetChargeForm = () => setChargeForm(emptyChargeForm)

  const handleSaveCharge = async () => {
    const name = String(chargeForm.name || "").trim()
    const amount = Number(chargeForm.amount)
    const applicableUnder = Number(chargeForm.applicableUnder)
    if (!name) return toast.error("Charge name is required")
    if (chargeForm.amount === "" || !Number.isFinite(amount) || amount < 0) return toast.error("Charge amount must be 0 or greater")
    if (chargeForm.applicableUnder === "" || !Number.isFinite(applicableUnder) || applicableUnder < 0) return toast.error("Applicable under must be 0 or greater")

    const texts = {
      belowMessage: String(chargeForm.belowMessage || "").trim(),
      freeMessage: String(chargeForm.freeMessage || "").trim(),
      freeLabel: String(chargeForm.freeLabel || "").trim(),
    }
    const isEditing = Boolean(chargeForm._id)
    const next = isEditing
      ? additionalCharges.map((c) => (String(c._id) === String(chargeForm._id) ? { ...c, name, amount, applicableUnder, ...texts } : c))
      : [...additionalCharges, { name, amount, applicableUnder, isEnabled: true, ...texts }]
    const ok = await persistAdditionalCharges(next, isEditing ? "Charge updated" : "Charge added")
    if (ok) resetChargeForm()
  }

  const handleToggleCharge = (charge) =>
    persistAdditionalCharges(
      additionalCharges.map((c) => (String(c._id) === String(charge._id) ? { ...c, isEnabled: c.isEnabled === false } : c)),
      charge.isEnabled === false ? "Charge enabled" : "Charge disabled",
    )

  const handleDeleteCharge = async (charge) => {
    if (!window.confirm(`Delete charge "${charge.name}"?`)) return
    const ok = await persistAdditionalCharges(
      additionalCharges.filter((c) => String(c._id) !== String(charge._id)),
      "Charge deleted",
    )
    if (ok && String(chargeForm._id) === String(charge._id)) resetChargeForm()
  }

  const updateZoneSurge = async (zoneId, next) => {
    try {
      setSavingZoneId(String(zoneId))
      await adminAPI.upsertZoneSurgeConfig({
        zoneId,
        surgeAmount: Number(next.surgeAmount || 0),
        surgeTitle: String(next.surgeTitle || "").trim() || "Surge Charge",
        isEnabled: Boolean(next.isEnabled),
        autoSurges: next.autoSurges,
      })
      await fetchZoneSurges()
      toast.success("Zone surge updated")
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to update zone surge")
    } finally {
      setSavingZoneId("")
    }
  }

  const incentiveRule = feeSettings.deliveryPartnerIncentiveRule || {
    isEnabled: false,
    minOrderAmount: "0",
    incentivePercent: "0",
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex items-center gap-3 mb-2">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-green-400 to-green-600 flex items-center justify-center">
            <DollarSign className="w-6 h-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Delivery & Platform Fee</h1>
        </div>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="p-6">
          <div className="flex items-center justify-between mb-6">
            <div>
              <h2 className="text-xl font-bold text-slate-900">Fee Configuration</h2>
              <p className="text-sm text-slate-500 mt-1">Set the fees and charges that will be applied to all orders</p>
            </div>
            <Button onClick={handleSaveFeeSettings} disabled={savingFeeSettings || loadingFeeSettings} className="bg-green-600 hover:bg-green-700 text-white flex items-center gap-2">
              {savingFeeSettings ? <><Loader2 className="w-4 h-4 animate-spin" />Saving...</> : <><Save className="w-4 h-4" />Save Settings</>}
            </Button>
          </div>

          {loadingFeeSettings ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-green-600" />
            </div>
          ) : (
            <>
              <h3 className="text-lg font-semibold text-slate-900 mb-1">Delivery Fee by Distance Range</h3>
              <p className="text-sm text-slate-500 mb-4">Set different delivery fees based on distance ranges (in km)</p>

              <div className="overflow-x-auto border border-slate-200 rounded-lg">
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Min Distance (km)</th>
                      <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Max Distance (km)</th>
                      <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">User Delivery Fee (₹)</th>
                      <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Admin Commission (%)</th>
                      <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">DB Base Pay (₹)</th>
                      <th className="px-4 py-3 text-center text-sm font-semibold text-slate-700">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedDistanceRules.map((rule) => {
                      const min = toNum(rule.minDistance, 0)
                      const max = rule.maxDistance == null ? null : toNum(rule.maxDistance, 0)
                      const isBase = min <= 0
                      const adminCfg = getDistanceRuleAdminCommissionConfig(rule._id) || { adminDeliveryCommissionPercent: 0 }
                      const userDeliveryFeeDisplay = `Rs.${toNum(rule.commissionPerKm, 0)}/km`
                      return (
                        <tr key={rule._id} className="border-t border-slate-200">
                          <td className="px-4 py-3 text-slate-900">{min} km</td>
                          <td className="px-4 py-3 text-slate-900">{max == null ? "Unlimited" : `${max} km`}</td>
                          <td className="px-4 py-3 text-emerald-600 font-semibold">{userDeliveryFeeDisplay}</td>
                          <td className="px-4 py-3">
                            <input
                              type="number"
                              min="0"
                              max="100"
                              step="0.01"
                              value={adminCfg.adminDeliveryCommissionPercent ?? 0}
                              onChange={(e) =>
                                setDistanceRuleAdminCommissionConfig(rule._id, (cfg) => ({
                                  ...cfg,
                                  adminDeliveryCommissionPercent: e.target.value,
                                  isEnabled: Number(e.target.value || 0) > 0,
                                }))
                              }
                              className="w-28 px-2 py-1 border border-slate-300 rounded-md text-sm"
                            />
                          </td>
                          <td className="px-4 py-3 text-slate-900">₹{toNum(rule.basePayout, 0)}</td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-center gap-2">
                              <button onClick={() => openEditSlab(rule)} className="p-1.5 rounded text-blue-600 hover:bg-blue-50" title="Edit">
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button onClick={() => handleDeleteSlab(rule)} className="p-1.5 rounded text-red-600 hover:bg-red-50" title="Delete">
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                    {sortedDistanceRules.length === 0 && (
                      <tr>
                        <td className="px-4 py-5 text-sm text-slate-500" colSpan={6}>No distance slabs found.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="mt-5 rounded-lg border border-slate-200 bg-slate-50 p-4">
                <h4 className="text-2sm font-semibold text-slate-800 flex items-center gap-2 mb-3">
                  <Plus className="w-4 h-4 text-emerald-600" />
                  Add New Range
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-6 gap-3">
                  <div>
                    <label className="block text-sm text-slate-700 mb-1">Min Distance (km)</label>
                    <input type="number" min="0" step="0.01" value={newRange.minDistance} onChange={(e) => setNewRange((p) => ({ ...p, minDistance: e.target.value }))} className="w-full px-3 py-2 border border-slate-300 rounded-lg" />
                  </div>
                  <div>
                    <label className="block text-sm text-slate-700 mb-1">Max Distance (km)</label>
                    <input type="number" min="0" step="0.01" disabled={newRange.maxDistanceUnlimited} value={newRange.maxDistance} onChange={(e) => setNewRange((p) => ({ ...p, maxDistance: e.target.value }))} className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100" />
                    <label className="inline-flex items-center gap-2 text-xs text-slate-600 mt-1">
                      <input type="checkbox" checked={newRange.maxDistanceUnlimited} onChange={(e) => setNewRange((p) => ({ ...p, maxDistanceUnlimited: e.target.checked, maxDistance: e.target.checked ? "" : p.maxDistance }))} />
                      Unlimited
                    </label>
                  </div>
                  <div>
                    <label className="block text-sm text-slate-700 mb-1">User Delivery Fee (Rs.)</label>
                    <input
                      type="text"
                      readOnly
                      value={`Rs.${toNum(newRange.commissionPerKm, 0)}/km`}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-sm text-slate-700 mb-1">Admin Commission (%)</label>
                    <input type="number" min="0" max="100" step="0.01" value={newRange.adminCommissionPercent} onChange={(e) => setNewRange((p) => ({ ...p, adminCommissionPercent: e.target.value }))} className="w-full px-3 py-2 border border-slate-300 rounded-lg" />
                  </div>
                  <div>
                    <label className="block text-sm text-slate-700 mb-1">DB Base Pay (₹)</label>
                    <input type="number" min="0" step="0.01" value={newRange.basePayout} onChange={(e) => setNewRange((p) => ({ ...p, basePayout: e.target.value }))} className="w-full px-3 py-2 border border-slate-300 rounded-lg" />
                  </div>
                  <div>
                    <label className="block text-sm text-slate-700 mb-1">Per Km Charge (₹)</label>
                    <input type="number" min="0" step="0.01" value={newRange.commissionPerKm} onChange={(e) => setNewRange((p) => ({ ...p, commissionPerKm: e.target.value }))} className="w-full px-3 py-2 border border-slate-300 rounded-lg" />
                  </div>
                </div>
                <div className="mt-3 flex justify-end">
                  <Button onClick={handleAddRange} disabled={savingRule} className="bg-green-600 hover:bg-green-700 text-white">
                    {savingRule ? "Adding..." : "Add Range"}
                  </Button>
                </div>
              </div>

              <div className="mt-5 rounded-lg border border-emerald-200 bg-emerald-50 p-4">
                <h4 className="text-sm font-semibold text-emerald-900 mb-1">Example Calculation (live preview)</h4>
                <p className="text-xs text-emerald-800 mb-3">
                  Same logic the customer app uses. Base slab = flat base price. Beyond the base slab = base price + (extra km x per km charge of the matching slab).
                </p>
                <div className="flex items-center gap-2 mb-3">
                  <label className="text-sm text-slate-700">Try distance (km):</label>
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    value={previewDistance}
                    onChange={(e) => setPreviewDistance(e.target.value)}
                    className="w-28 px-2 py-1 border border-slate-300 rounded-md text-sm bg-white"
                  />
                </div>
                {(() => {
                  const result = previewDeliveryFee(previewDistance, sortedDistanceRules)
                  if (!result) return <p className="text-sm text-slate-500">Enter a valid distance.</p>
                  if (result.error) return <p className="text-sm text-red-600">{result.error}</p>
                  const g = previewGroceryPricing(result.fee, feeSettings)
                  return (
                    <div className="space-y-3">
                      <div className="text-sm text-slate-800 space-y-0.5">
                        {result.steps.map((s) => <div key={s}>{s}</div>)}
                        <div className="font-semibold text-emerald-700 pt-1">
                          Base delivery fee (Rider payout / Food section): Rs.{result.fee}
                        </div>
                        <div className="text-xs text-slate-600">
                          Food Restaurant GST ({g.foodGstRate}%): Rs.{g.foodDeliveryGst} (shown separately in Food GST row)
                        </div>
                      </div>

                      <div className="rounded-lg border border-blue-200 bg-white p-3 text-xs text-slate-700 space-y-1">
                        <div className="font-semibold text-blue-900">
                          Grocery Section Price Calculator (Background Tax Included in Delivery Charge)
                        </div>
                        <div>1. Base delivery charge (from slab / goes to rider): Rs.{g.deliveryFee}</div>
                        <div>2. Background delivery tax ({GROCERY_DELIVERY_GST_RATE}% GST, hidden from Grocery user): + Rs.{g.deliveryGst}</div>
                        <div className="font-semibold text-blue-800">
                          3. Final delivery charge shown to Grocery customer: Rs.{g.groceryUserDeliveryFee} (Tax included, no delivery tax row shown)
                        </div>
                        <div className="text-slate-500 pt-0.5">
                          Items GST: 0% · Platform Fee:{" "}
                          {feeSettings.groceryFreePlatformFee
                            ? "FREE (Rs.0 + Rs.0 GST)"
                            : `Rs.${g.platformFee} + ${GROCERY_SERVICE_GST_RATE}% GST (Rs.${g.platformGst})`}
                        </div>
                      </div>
                    </div>
                  )
                })()}
                {sortedDistanceRules.length > 0 && (
                  <div className="mt-3 overflow-x-auto">
                    <table className="text-xs bg-white border border-emerald-200 rounded">
                      <thead>
                        <tr className="bg-emerald-100 text-emerald-900">
                          <th className="px-3 py-1.5 text-left">Distance</th>
                          <th className="px-3 py-1.5 text-left">Base / Food fee</th>
                          <th className="px-3 py-1.5 text-left">Grocery BG tax (5%)</th>
                          <th className="px-3 py-1.5 text-left">Grocery user fee (incl. tax)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[0.5, 1, 2, 3, 5, 8, 10].map((km) => {
                          const r = previewDeliveryFee(km, sortedDistanceRules)
                          const g = r && !r.error ? previewGroceryPricing(r.fee, feeSettings) : null
                          return (
                            <tr key={km} className="border-t border-emerald-100">
                              <td className="px-3 py-1.5">{km} km</td>
                              <td className="px-3 py-1.5">{r?.error ? <span className="text-red-600">Not available</span> : `Rs.${r?.fee}`}</td>
                              <td className="px-3 py-1.5">{r?.error ? "-" : `Rs.${g?.deliveryGst ?? 0}`}</td>
                              <td className="px-3 py-1.5 font-semibold text-blue-700">{r?.error ? "-" : `Rs.${g?.groceryUserDeliveryFee ?? 0}`}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="mt-8 border-t border-slate-200 pt-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
                  <div>
                    <h3 className="text-lg font-semibold text-slate-900">Zone-wise Surge Amount & Title</h3>
                    <p className="text-xs text-slate-500 mt-0.5">Configure surge pricing amount and customer billing title for each zone</p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      The first row is the manual surge: it stays on until you turn it off. Rain, hot and night surges switch on and off by themselves.
                      If more than one is active, the customer pays only the highest one.
                    </p>
                  </div>
                  <div className="relative w-full sm:max-w-xs">
                    <input
                      type="text"
                      placeholder="Search zone..."
                      value={zoneSearchQuery}
                      onChange={(e) => setZoneSearchQuery(e.target.value)}
                      className="pl-3 pr-4 py-2 w-full text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400"
                    />
                  </div>
                </div>

                {!weatherConfigured && (
                  <p className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    Rain and hot surges are not working yet: the weather key (OPENWEATHER_API_KEY) is missing on the server. Night surge works without it.
                  </p>
                )}

                {/* Table Header Row */}
                <div className="hidden sm:grid grid-cols-12 gap-3 px-3 py-2 bg-slate-100 rounded-lg text-xs font-semibold text-slate-600 mb-2 border border-slate-200">
                  <div className="col-span-3">Zone Name</div>
                  <div className="col-span-3">Surge Title (Label)</div>
                  <div className="col-span-2">Surge Amount (₹)</div>
                  <div className="col-span-2">Status</div>
                  <div className="col-span-2 text-right">Action</div>
                </div>

                <div className="space-y-3">
                  {paginatedZoneSurges.map((z) => (
                    <div key={z.zoneId} className="grid grid-cols-12 gap-3 items-center p-3 border border-slate-200 rounded-lg bg-white hover:border-slate-300 transition-all">
                      <div className="col-span-12 sm:col-span-3 text-sm font-medium text-slate-800">{z.zoneName || "Unnamed Zone"}</div>
                      <div className="col-span-6 sm:col-span-3">
                        <label className="block sm:hidden text-[10px] font-semibold text-slate-500 mb-1">Surge Title</label>
                        <input
                          type="text"
                          placeholder="e.g. Rain Surge"
                          value={z.surgeTitle ?? "Surge Charge"}
                          onChange={(e) => {
                            const value = e.target.value
                            setZoneSurges((prev) => prev.map((r) => r.zoneId === z.zoneId ? { ...r, surgeTitle: value } : r))
                          }}
                          className="w-full px-3 py-2 border border-slate-300 rounded-md text-xs focus:ring-2 focus:ring-blue-500 outline-none"
                        />
                      </div>
                      <div className="col-span-6 sm:col-span-2">
                        <label className="block sm:hidden text-[10px] font-semibold text-slate-500 mb-1">Surge Amount (₹)</label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={z.surgeAmount ?? 0}
                          onChange={(e) => {
                            const value = e.target.value
                            setZoneSurges((prev) => prev.map((r) => r.zoneId === z.zoneId ? { ...r, surgeAmount: value } : r))
                          }}
                          className="w-full px-3 py-2 border border-slate-300 rounded-md text-xs font-semibold text-emerald-600 focus:ring-2 focus:ring-emerald-500 outline-none"
                        />
                      </div>
                      <div className="col-span-3 sm:col-span-2">
                        <button
                          onClick={() => updateZoneSurge(z.zoneId, { ...z, isEnabled: !z.isEnabled })}
                          className={`px-3 py-1.5 rounded-md text-xs font-semibold ${z.isEnabled ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200" : "bg-slate-100 text-slate-600 hover:bg-slate-200"} transition-colors`}
                        >
                          {z.isEnabled ? "Enabled" : "Disabled"}
                        </button>
                      </div>
                      <div className="col-span-3 sm:col-span-2 text-right">
                        <button
                          onClick={() => updateZoneSurge(z.zoneId, z)}
                          disabled={savingZoneId === String(z.zoneId)}
                          className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-60 transition-colors shadow-sm"
                        >
                          {savingZoneId === String(z.zoneId) ? "Saving..." : "Save"}
                        </button>
                      </div>
                      <ZoneAutoSurge
                        zone={z}
                        saving={savingZoneId === String(z.zoneId)}
                        weatherConfigured={weatherConfigured}
                        onChange={(autoSurges) =>
                          setZoneSurges((prev) => prev.map((r) => r.zoneId === z.zoneId ? { ...r, autoSurges } : r))
                        }
                        onSave={(autoSurges) => updateZoneSurge(z.zoneId, { ...z, autoSurges })}
                      />
                    </div>
                  ))}
                </div>
                <div className="mt-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <p className="text-xs text-slate-500">
                    Showing {(filteredZoneSurges.length === 0) ? 0 : ((zonePage - 1) * zonePageSize + 1)}-
                    {Math.min(zonePage * zonePageSize, filteredZoneSurges.length)} of {filteredZoneSurges.length}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setZonePage((prev) => Math.max(1, prev - 1))}
                      disabled={zonePage <= 1}
                      className="px-3 py-1.5 rounded-md border border-slate-300 text-sm text-slate-700 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      Previous
                    </button>
                    <span className="text-sm text-slate-700">
                      Page {zonePage} / {zoneTotalPages}
                    </span>
                    <button
                      onClick={() => setZonePage((prev) => Math.min(zoneTotalPages, prev + 1))}
                      disabled={zonePage >= zoneTotalPages}
                      className="px-3 py-1.5 rounded-md border border-slate-300 text-sm text-slate-700 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      Next
                    </button>
                  </div>
                </div>
              </div>

              <div className="mt-6 rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50 to-white p-5 shadow-sm">
                <div className="flex items-start justify-between gap-4 flex-wrap">
                  <div>
                    <h3 className="text-lg font-semibold text-slate-900">Delivery Partner Incentive</h3>
                    <p className="text-sm text-slate-600 mt-1">
                      If subtotal reaches the threshold, the rider gets an extra payout based on the order subtotal.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 rounded-full border border-emerald-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-sm">
                    <input
                      type="checkbox"
                      checked={Boolean(incentiveRule.isEnabled)}
                      onChange={(e) =>
                        setFeeSettings((prev) => ({
                          ...prev,
                          deliveryPartnerIncentiveRule: {
                            ...(prev.deliveryPartnerIncentiveRule || incentiveRule),
                            isEnabled: e.target.checked,
                          },
                        }))
                      }
                    />
                    Enable Incentive
                  </label>
                </div>

                <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">Order Amount Threshold (₹)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={incentiveRule.minOrderAmount}
                      onChange={(e) =>
                        setFeeSettings((prev) => ({
                          ...prev,
                          deliveryPartnerIncentiveRule: {
                            ...(prev.deliveryPartnerIncentiveRule || incentiveRule),
                            minOrderAmount: e.target.value,
                          },
                        }))
                      }
                      className="w-full px-4 py-2.5 border border-slate-300 rounded-xl focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none transition-all bg-white"
                      placeholder="500"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">Incentive Percentage (%)</label>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="0.01"
                      value={incentiveRule.incentivePercent}
                      onChange={(e) =>
                        setFeeSettings((prev) => ({
                          ...prev,
                          deliveryPartnerIncentiveRule: {
                            ...(prev.deliveryPartnerIncentiveRule || incentiveRule),
                            incentivePercent: e.target.value,
                          },
                        }))
                      }
                      className="w-full px-4 py-2.5 border border-slate-300 rounded-xl focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none transition-all bg-white"
                      placeholder="10"
                    />
                  </div>
                </div>

              </div>

              <div className="mt-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <h3 className="text-lg font-semibold text-slate-900">Additional Charges</h3>
                <p className="text-sm text-slate-500 mt-1">
                  Create extra charges that apply when the item total is below a set amount (e.g. Small Cart Charge). The charge is waived once the item total reaches "Applicable Under".
                </p>

                <div className="mt-4 overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full">
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Charge Name</th>
                        <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Charge Amount (₹)</th>
                        <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Applicable Under (₹)</th>
                        <th className="px-4 py-3 text-left text-sm font-semibold text-slate-700">Status</th>
                        <th className="px-4 py-3 text-center text-sm font-semibold text-slate-700">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {additionalCharges.map((charge) => {
                        const enabled = charge.isEnabled !== false
                        return (
                          <tr key={charge._id} className="border-t border-slate-200">
                            <td className="px-4 py-3 text-slate-900">{charge.name}</td>
                            <td className="px-4 py-3 text-slate-900">₹{toNum(charge.amount)}</td>
                            <td className="px-4 py-3 text-slate-900">₹{toNum(charge.applicableUnder)}</td>
                            <td className="px-4 py-3">
                              <button
                                type="button"
                                disabled={savingCharges}
                                onClick={() => handleToggleCharge(charge)}
                                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors disabled:opacity-60 ${enabled ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
                              >
                                {enabled ? "Enabled" : "Disabled"}
                              </button>
                            </td>
                            <td className="px-4 py-3">
                              <div className="flex items-center justify-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => setChargeForm({
                                    _id: charge._id,
                                    name: charge.name,
                                    amount: String(charge.amount ?? ""),
                                    applicableUnder: String(charge.applicableUnder ?? ""),
                                    belowMessage: charge.belowMessage || "",
                                    freeMessage: charge.freeMessage || "",
                                    freeLabel: charge.freeLabel || "",
                                  })}
                                  className="p-1.5 rounded text-blue-600 hover:bg-blue-50"
                                  title="Edit"
                                >
                                  <Pencil className="w-4 h-4" />
                                </button>
                                <button type="button" disabled={savingCharges} onClick={() => handleDeleteCharge(charge)} className="p-1.5 rounded text-red-600 hover:bg-red-50 disabled:opacity-60" title="Delete">
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                      {additionalCharges.length === 0 && (
                        <tr>
                          <td className="px-4 py-5 text-sm text-slate-500" colSpan={5}>No additional charges configured.</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
                  <h4 className="text-sm font-semibold text-slate-800 flex items-center gap-2 mb-3">
                    <Plus className="w-4 h-4 text-emerald-600" />
                    {chargeForm._id ? "Edit Charge" : "Add Charge"}
                  </h4>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-sm text-slate-700 mb-1">Charge Name</label>
                      <input
                        type="text"
                        maxLength={60}
                        value={chargeForm.name}
                        onChange={(e) => setChargeForm((f) => ({ ...f, name: e.target.value }))}
                        placeholder="e.g. Small Cart Charge"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-sm text-slate-700 mb-1">Charge Amount (₹)</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={chargeForm.amount}
                        onChange={(e) => setChargeForm((f) => ({ ...f, amount: e.target.value }))}
                        placeholder="e.g. 5"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-sm text-slate-700 mb-1">Applicable Under (₹)</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={chargeForm.applicableUnder}
                        onChange={(e) => setChargeForm((f) => ({ ...f, applicableUnder: e.target.value }))}
                        placeholder="e.g. 100"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                      <p className="text-xs text-slate-500 mt-1">Item total at or above this amount avoids the charge.</p>
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="md:col-span-1">
                      <label className="block text-sm text-slate-700 mb-1">Free Label</label>
                      <input
                        type="text"
                        maxLength={20}
                        value={chargeForm.freeLabel}
                        onChange={(e) => setChargeForm((f) => ({ ...f, freeLabel: e.target.value }))}
                        placeholder="FREE"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                      <p className="text-xs text-slate-500 mt-1">Shown in the bill instead of the amount when the charge is waived.</p>
                    </div>
                    <div className="md:col-span-1">
                      <label className="block text-sm text-slate-700 mb-1">Message when charge applies</label>
                      <input
                        type="text"
                        maxLength={200}
                        value={chargeForm.belowMessage}
                        onChange={(e) => setChargeForm((f) => ({ ...f, belowMessage: e.target.value }))}
                        placeholder="Add items worth ₹{remaining} more to avoid the {name}."
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div className="md:col-span-1">
                      <label className="block text-sm text-slate-700 mb-1">Message when charge is waived</label>
                      <input
                        type="text"
                        maxLength={200}
                        value={chargeForm.freeMessage}
                        onChange={(e) => setChargeForm((f) => ({ ...f, freeMessage: e.target.value }))}
                        placeholder="No {name} above ₹{threshold}."
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                  </div>
                  <p className="text-xs text-slate-500 mt-2">
                    Messages can use <code>{"{name}"}</code>, <code>{"{amount}"}</code>, <code>{"{threshold}"}</code> and <code>{"{remaining}"}</code> (filled in automatically per customer cart). Leave a field empty to use the default wording shown in grey.
                  </p>
                  <div className="mt-3 flex justify-end gap-2">
                    {chargeForm._id && (
                      <Button type="button" variant="outline" onClick={resetChargeForm}>Cancel</Button>
                    )}
                    <Button type="button" onClick={handleSaveCharge} disabled={savingCharges} className="bg-green-600 hover:bg-green-700 text-white">
                      {savingCharges ? "Saving..." : chargeForm._id ? "Update Charge" : "Add Charge"}
                    </Button>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6 border-t border-slate-200 pt-6 mt-6">
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-slate-700">Platform Fee (₹)</label>
                  <input
                    type="number"
                    value={feeSettings.platformFee}
                    onChange={(e) => setFeeSettings((s) => ({ ...s, platformFee: e.target.value }))}
                    min="0"
                    step="1"
                    className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all"
                    placeholder="0"
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-slate-700">Surge Amount Title (Billing Label)</label>
                  <input
                    type="text"
                    value={feeSettings.surgeTitle || ""}
                    onChange={(e) => setFeeSettings((s) => ({ ...s, surgeTitle: e.target.value }))}
                    className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all"
                    placeholder="e.g. Rain Surge / Peak Hours Charge"
                  />
                  <p className="text-xs text-slate-500">Custom title shown to customers in bill breakdown</p>
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-slate-700">GST Rate (%)</label>
                  <input
                    type="number"
                    value={feeSettings.gstRate}
                    onChange={(e) => setFeeSettings((s) => ({ ...s, gstRate: e.target.value }))}
                    min="0"
                    max="100"
                    step="0.1"
                    className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all"
                    placeholder="0"
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-slate-700">COD order limit (₹)</label>
                  <input
                    type="number"
                    value={feeSettings.codLimit}
                    onChange={(e) => setFeeSettings((s) => ({ ...s, codLimit: e.target.value }))}
                    min="0"
                    step="1"
                    className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all"
                    placeholder="Leave empty for no limit"
                  />
                </div>
              </div>

              {/* Grocery Free Platform Fee toggle */}
              <div className="border-t border-slate-200 pt-6 mt-6">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-base font-bold text-slate-900">Free Platform Fee (Grocery Section)</h3>
                    <p className="text-xs text-slate-500 mt-1 max-w-xl">
                      When enabled, orders from Grocery stores waive the ₹{Number(feeSettings.platformFee) || 0} platform fee (and its GST). Restaurant orders are unaffected.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700 shrink-0 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={feeSettings.groceryFreePlatformFee === true}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, groceryFreePlatformFee: e.target.checked }))}
                    />
                    Enabled
                  </label>
                </div>
              </div>

              {/* COD charge: Cash on Delivery orders only; goes to the delivery partner who verifies the order. */}
              <div className="border-t border-slate-200 pt-6 mt-6 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-base font-bold text-slate-900">COD Charge</h3>
                    <p className="text-xs text-slate-500 mt-1 max-w-xl">
                      Added to Cash on Delivery orders only; online and wallet orders never pay it. The charge goes to the
                      delivery partner once they confirm the order with the customer by phone. 18% GST is added on top.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700 shrink-0">
                    <input
                      type="checkbox"
                      checked={feeSettings.codChargeEnabled === true}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, codChargeEnabled: e.target.checked }))}
                    />
                    Enabled
                  </label>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">COD Charge (₹)</label>
                    <input
                      type="number"
                      value={feeSettings.codChargeAmount}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, codChargeAmount: e.target.value }))}
                      min="0"
                      max="1000"
                      step="1"
                      disabled={!feeSettings.codChargeEnabled}
                      className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all disabled:bg-slate-100"
                      placeholder="e.g. 20"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">Customer pays on a COD order</label>
                    {(() => {
                      const amt = Number(feeSettings.codChargeAmount) || 0
                      const gst = Math.round(amt * 0.18 * 100) / 100
                      return (
                        <div className="px-4 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm text-slate-700">
                          {feeSettings.codChargeEnabled && amt > 0
                            ? `₹${amt} + ₹${gst} GST (18%) = ₹${Math.round((amt + gst) * 100) / 100} · Delivery partner earns ₹${amt}`
                            : "No COD charge"}
                        </div>
                      )
                    })()}
                  </div>
                </div>
              </div>

              {/* Prepaid Discount: applied on item subtotal for Online & Wallet orders when enabled. */}
              <div className="border-t border-slate-200 pt-6 mt-6 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-base font-bold text-slate-900">Prepaid Discount</h3>
                    <p className="text-xs text-slate-500 mt-1 max-w-xl">
                      Discount applied on item subtotal for prepaid orders (Online Payment &amp; Quick Wallet). Cash on
                      Delivery orders do not receive this discount.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700 shrink-0">
                    <input
                      type="checkbox"
                      checked={feeSettings.prepaidDiscountEnabled === true}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, prepaidDiscountEnabled: e.target.checked }))}
                    />
                    Enabled
                  </label>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">Discount Type</label>
                    <select
                      value={feeSettings.prepaidDiscountType}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, prepaidDiscountType: e.target.value }))}
                      disabled={!feeSettings.prepaidDiscountEnabled}
                      className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all disabled:bg-slate-100 bg-white"
                    >
                      <option value="percentage">Percentage (%)</option>
                      <option value="flat">Flat (₹)</option>
                    </select>
                  </div>
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">
                      {feeSettings.prepaidDiscountType === "flat" ? "Discount Amount (₹)" : "Discount Percentage (%)"}
                    </label>
                    <input
                      type="number"
                      value={feeSettings.prepaidDiscountValue}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, prepaidDiscountValue: e.target.value }))}
                      min="0"
                      max={feeSettings.prepaidDiscountType === "flat" ? "10000" : "100"}
                      step="0.01"
                      disabled={!feeSettings.prepaidDiscountEnabled}
                      className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all disabled:bg-slate-100"
                      placeholder={feeSettings.prepaidDiscountType === "flat" ? "e.g. 25" : "e.g. 5"}
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-slate-700">Min Order Subtotal (₹, optional)</label>
                    <input
                      type="number"
                      value={feeSettings.prepaidDiscountMinOrderAmount}
                      onChange={(e) => setFeeSettings((s) => ({ ...s, prepaidDiscountMinOrderAmount: e.target.value }))}
                      min="0"
                      step="1"
                      disabled={!feeSettings.prepaidDiscountEnabled}
                      className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 outline-none transition-all disabled:bg-slate-100"
                      placeholder="0 (no minimum)"
                    />
                  </div>
                </div>
                <div className="px-4 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm text-slate-700">
                  {(() => {
                    const val = Number(feeSettings.prepaidDiscountValue) || 0
                    const minAmt = Number(feeSettings.prepaidDiscountMinOrderAmount) || 0
                    if (!feeSettings.prepaidDiscountEnabled || val <= 0) return "No prepaid discount"
                    const sampleSub = Math.max(500, minAmt || 500)
                    const sampleOff =
                      feeSettings.prepaidDiscountType === "flat"
                        ? val
                        : Math.round(sampleSub * (val / 100) * 100) / 100
                    const ruleLabel =
                      feeSettings.prepaidDiscountType === "flat"
                        ? `₹${val} flat off`
                        : `${val}% off on item subtotal`
                    const minLabel = minAmt > 0 ? `Min subtotal ₹${minAmt}` : "No minimum order"
                    return `${ruleLabel} (${minLabel}) · e.g. ₹${sampleOff} off on a ₹${sampleSub} subtotal`
                  })()}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {slabModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl bg-white shadow-xl border border-slate-200 p-5">
            <h3 className="text-lg font-bold text-slate-900 mb-4">Edit Distance Slab</h3>
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-1">Rule Name</label>
                <input className="w-full px-3 py-2 border border-slate-300 rounded-lg" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
              </div>
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-1">Minimum Distance (km)</label>
                <input type="number" min="0" step="0.01" className="w-full px-3 py-2 border border-slate-300 rounded-lg" value={form.minDistance} onChange={(e) => setForm((f) => ({ ...f, minDistance: e.target.value }))} />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-semibold text-slate-700">Maximum Distance (km)</label>
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                    <input type="checkbox" checked={form.maxDistanceUnlimited} onChange={(e) => setForm((f) => ({ ...f, maxDistanceUnlimited: e.target.checked, maxDistance: e.target.checked ? "" : f.maxDistance }))} />
                    Unlimited
                  </label>
                </div>
                <input type="number" min="0" step="0.01" disabled={form.maxDistanceUnlimited} className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100" value={form.maxDistance} onChange={(e) => setForm((f) => ({ ...f, maxDistance: e.target.value, maxDistanceUnlimited: false }))} />
              </div>
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-1">DB Base Pay (Rs.)</label>
                <input type="number" min="0" step="0.01" className="w-full px-3 py-2 border border-slate-300 rounded-lg" value={form.basePayout} onChange={(e) => setForm((f) => ({ ...f, basePayout: e.target.value }))} />
              </div>
              <div>
                <label className="block text-sm font-semibold text-slate-700 mb-1">Per Km Charge (₹)</label>
                <input type="number" min="0" step="0.01" className="w-full px-3 py-2 border border-slate-300 rounded-lg" value={form.commissionPerKm} onChange={(e) => setForm((f) => ({ ...f, commissionPerKm: e.target.value }))} />
              </div>
              <label className="inline-flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={Boolean(form.status)} onChange={(e) => setForm((f) => ({ ...f, status: e.target.checked }))} />
                Active
              </label>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <Button variant="outline" onClick={() => setSlabModalOpen(false)}>Cancel</Button>
              <Button onClick={handleSaveSlab} disabled={savingRule} className="bg-blue-600 hover:bg-blue-700 text-white">
                {savingRule ? <Loader2 className="w-4 h-4 animate-spin" /> : "Update Slab"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
