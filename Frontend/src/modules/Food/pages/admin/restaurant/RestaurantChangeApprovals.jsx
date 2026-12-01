import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Banknote,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  MapPin,
  Search,
  XCircle,
} from "lucide-react"
import { Card } from "@food/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@food/components/ui/dialog"
import { adminAPI } from "@food/api"
import { toast } from "sonner"
import { getCurrentUser } from "@food/utils/auth"
import { canWriteFood } from "@food/constants/foodAdminAccess"
import { dispatchAdminNotificationsUpdated } from "@food/hooks/useAdminNotifications"

const formatCod = (amount) => {
  const n = Number(amount)
  if (!Number.isFinite(n)) return "N/A"
  return n === 0 ? "₹0 (Off)" : `₹${n.toLocaleString("en-IN")}`
}

const formatAddressText = (loc) => {
  if (!loc) return "No address set"
  if (loc.formattedAddress) return loc.formattedAddress
  if (loc.address) return loc.address
  const parts = [
    loc.addressLine1,
    loc.addressLine2,
    loc.area,
    loc.city,
    loc.state,
    loc.pincode,
  ]
    .map((p) => String(p || "").trim())
    .filter(Boolean)
  return parts.length ? parts.join(", ") : "Pinned coordinates only"
}

const getCoords = (loc) => {
  if (!loc) return null
  const lat = Number(loc.latitude ?? loc.coordinates?.[1])
  const lng = Number(loc.longitude ?? loc.coordinates?.[0])
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  return { lat, lng }
}

const formatDateTime = (value) => {
  if (!value) return "N/A"
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return "N/A"
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

const statusBadgeClass = (status) => {
  if (status === "approved") return "bg-emerald-100 text-emerald-700"
  if (status === "rejected") return "bg-red-100 text-red-700"
  return "bg-amber-100 text-amber-800"
}

export default function RestaurantChangeApprovals() {
  const adminProfile = useMemo(() => getCurrentUser("admin") || {}, [])
  const canWrite = useMemo(() => canWriteFood(adminProfile, "restaurants"), [adminProfile])

  const [statusTab, setStatusTab] = useState("pending")
  const [typeFilter, setTypeFilter] = useState("all")
  const [searchQuery, setSearchQuery] = useState("")
  const [requests, setRequests] = useState([])
  const [pendingCount, setPendingCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [processingId, setProcessingId] = useState(null)

  const [rejectTarget, setRejectTarget] = useState(null)
  const [rejectReason, setRejectReason] = useState("")
  const isMountedRef = useRef(true)

  const fetchRequests = useCallback(async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true)
      const params = { limit: 200 }
      if (statusTab !== "all") params.status = statusTab
      if (typeFilter !== "all") params.requestType = typeFilter
      const res = await adminAPI.getRestaurantChangeRequests(params)
      const data = res?.data?.data || {}
      if (!isMountedRef.current) return
      setRequests(Array.isArray(data.requests) ? data.requests : [])
      setPendingCount(Number(data.pendingCount || 0))
    } catch (error) {
      if (!isMountedRef.current) return
      if (!silent) {
        toast.error(error?.response?.data?.message || "Failed to load change approval requests")
      }
      setRequests([])
    } finally {
      if (!silent && isMountedRef.current) setLoading(false)
    }
  }, [statusTab, typeFilter])

  useEffect(() => {
    isMountedRef.current = true
    fetchRequests()
    return () => {
      isMountedRef.current = false
    }
  }, [fetchRequests])

  useEffect(() => {
    const onSocketChange = () => fetchRequests({ silent: true })
    window.addEventListener("adminNotificationsUpdated", onSocketChange)
    return () => window.removeEventListener("adminNotificationsUpdated", onSocketChange)
  }, [fetchRequests])

  const filteredRequests = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return requests
    return requests.filter((req) => {
      const name = String(req.restaurantName || "").toLowerCase()
      const owner = String(req.ownerName || "").toLowerCase()
      const phone = String(req.ownerPhone || "").toLowerCase()
      const zone = String(req.zoneName || "").toLowerCase()
      return name.includes(q) || owner.includes(q) || phone.includes(q) || zone.includes(q)
    })
  }, [requests, searchQuery])

  const handleApprove = async (req) => {
    const id = req._id || req.id
    if (!id || processingId) return
    const label =
      req.requestType === "cod"
        ? `COD limit change (${formatCod(req.currentData?.codMaxOrderAmount)} → ${formatCod(req.requestedData?.codMaxOrderAmount)})`
        : "outlet location change"
    if (!window.confirm(`Approve ${label} for "${req.restaurantName}"?`)) return

    try {
      setProcessingId(id)
      await adminAPI.approveRestaurantChangeRequest(id)
      toast.success(`Approved ${label} for ${req.restaurantName}`)
      await fetchRequests({ silent: true })
      dispatchAdminNotificationsUpdated()
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to approve request")
    } finally {
      setProcessingId(null)
    }
  }

  const handleRejectSubmit = async () => {
    if (!rejectTarget) return
    const reason = rejectReason.trim()
    if (!reason) {
      toast.error("Please enter a rejection reason")
      return
    }
    const id = rejectTarget._id || rejectTarget.id
    try {
      setProcessingId(id)
      await adminAPI.rejectRestaurantChangeRequest(id, reason)
      toast.success("Change request rejected")
      setRejectTarget(null)
      setRejectReason("")
      await fetchRequests({ silent: true })
      dispatchAdminNotificationsUpdated()
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to reject request")
    } finally {
      setProcessingId(null)
    }
  }

  return (
    <div className="p-6 space-y-4">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900 flex items-center gap-2">
            <Clock className="w-5 h-5 text-amber-600" />
            Restaurant Change Approvals
          </h1>
          <p className="text-xs text-gray-500 mt-0.5">
            Review and approve restaurant outlet location updates and COD limit changes before they go live.
          </p>
        </div>
      </div>

      <Card className="border border-gray-200 shadow-sm">
        <div className="p-4 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {[
                { key: "pending", label: "Pending", count: pendingCount },
                { key: "approved", label: "Approved" },
                { key: "rejected", label: "Rejected" },
                { key: "all", label: "All" },
              ].map((tab) => (
                <button
                  key={tab.key}
                  onClick={() => setStatusTab(tab.key)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 ${
                    statusTab === tab.key
                      ? "bg-[#006fbd] text-white"
                      : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                  }`}
                >
                  <span>{tab.label}</span>
                  {typeof tab.count === "number" && tab.count > 0 && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                        statusTab === tab.key
                          ? "bg-white text-[#006fbd]"
                          : "bg-amber-500 text-white"
                      }`}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 focus:outline-none focus:border-[#006fbd]"
              >
                <option value="all">All Request Types</option>
                <option value="location">Location Changes</option>
                <option value="cod">COD Amount Changes</option>
              </select>

              <div className="relative w-64">
                <Search className="w-4 h-4 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search restaurant, owner, phone"
                  className="w-full rounded-md border border-gray-300 bg-white py-1.5 pl-8 pr-3 text-xs focus:outline-none focus:border-[#006fbd]"
                />
              </div>
            </div>
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-14">
              <Loader2 className="w-7 h-7 animate-spin text-[#006fbd]" />
            </div>
          ) : filteredRequests.length === 0 ? (
            <div className="text-center py-14 text-sm text-gray-500">
              No {statusTab === "all" ? "" : statusTab} restaurant change requests found.
            </div>
          ) : (
            <div className="space-y-3">
              {filteredRequests.map((req) => {
                const id = req._id || req.id
                const isCod = req.requestType === "cod"
                const isPending = req.status === "pending"
                const isBusy = processingId === id

                const curCod = Number(req.currentData?.codMaxOrderAmount ?? 500)
                const nextCod = Number(req.requestedData?.codMaxOrderAmount ?? 0)
                const isIncrease = nextCod > curCod

                const curLoc = req.currentData?.location
                const nextLoc = req.requestedData?.location
                const curCoords = getCoords(curLoc)
                const nextCoords = getCoords(nextLoc)

                return (
                  <div
                    key={id}
                    className="rounded-xl border border-gray-200 bg-white p-4 hover:border-gray-300 transition-colors"
                  >
                    <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold text-gray-900">
                            {req.restaurantName}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                              isCod
                                ? "bg-purple-100 text-purple-800"
                                : "bg-blue-100 text-blue-800"
                            }`}
                          >
                            {isCod ? (
                              <>
                                <Banknote className="w-3 h-3" /> COD Limit Change
                              </>
                            ) : (
                              <>
                                <MapPin className="w-3 h-3" /> Location Change
                              </>
                            )}
                          </span>
                          <span
                            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${statusBadgeClass(req.status)}`}
                          >
                            {req.status}
                          </span>
                        </div>
                        <p className="text-xs text-gray-500">
                          Owner: {req.ownerName || "N/A"} • Phone: {req.ownerPhone || "N/A"} • Requested: {formatDateTime(req.requestedAt || req.createdAt)}
                        </p>
                      </div>

                      {isPending && canWrite && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleApprove(req)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            )}
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setRejectTarget(req)
                              setRejectReason("")
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            Reject
                          </button>
                        </div>
                      )}
                    </div>

                    {isCod ? (
                      <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3 rounded-lg bg-gray-50 p-3 border border-gray-100">
                        <div>
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                            Current Live COD Limit
                          </p>
                          <p className="text-base font-bold text-gray-900 mt-0.5">
                            {formatCod(curCod)}
                          </p>
                        </div>
                        <div>
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
                            Requested COD Limit
                            <span
                              className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                                isIncrease
                                  ? "bg-emerald-100 text-emerald-700"
                                  : "bg-amber-100 text-amber-800"
                              }`}
                            >
                              {isIncrease ? (
                                <>
                                  <ArrowUpRight className="w-3 h-3" /> Increase
                                </>
                              ) : (
                                <>
                                  <ArrowDownRight className="w-3 h-3" /> Decrease
                                </>
                              )}
                            </span>
                          </p>
                          <p className="text-base font-bold text-[#006fbd] mt-0.5 flex items-center gap-2">
                            <span>{formatCod(curCod)}</span>
                            <ArrowRight className="w-4 h-4 text-gray-400" />
                            <span>{formatCod(nextCod)}</span>
                          </p>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3 rounded-lg bg-gray-50 p-3 border border-gray-100">
                        <div className="space-y-1">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                            Current Live Location
                          </p>
                          <p className="text-xs font-medium text-gray-900">
                            {formatAddressText(curLoc)}
                          </p>
                          {req.currentData?.zoneName && (
                            <p className="text-[11px] text-gray-500">
                              Zone: {req.currentData.zoneName}
                            </p>
                          )}
                          {curCoords && (
                            <a
                              href={`https://www.google.com/maps/search/?api=1&query=${curCoords.lat},${curCoords.lng}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:underline"
                            >
                              {curCoords.lat.toFixed(5)}, {curCoords.lng.toFixed(5)}
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>

                        <div className="space-y-1">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#006fbd]">
                            Requested New Location
                          </p>
                          <p className="text-xs font-semibold text-gray-900">
                            {formatAddressText(nextLoc)}
                          </p>
                          {req.requestedData?.zoneName ? (
                            <p className="text-[11px] text-gray-600">
                              Detected Zone: {req.requestedData.zoneName}
                            </p>
                          ) : (
                            <p className="text-[11px] text-amber-700">
                              Detected Zone: Outside active zones / Unassigned
                            </p>
                          )}
                          {nextCoords && (
                            <a
                              href={`https://www.google.com/maps/search/?api=1&query=${nextCoords.lat},${nextCoords.lng}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:underline"
                            >
                              {nextCoords.lat.toFixed(5)}, {nextCoords.lng.toFixed(5)}
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      </div>
                    )}

                    {req.status === "rejected" && req.rejectionReason && (
                      <p className="mt-2 text-xs text-red-700">
                        <span className="font-semibold">Rejection reason:</span> {req.rejectionReason}
                      </p>
                    )}
                    {req.reviewedAt && req.status !== "pending" && (
                      <p className="mt-1 text-[11px] text-gray-400">
                        Reviewed: {formatDateTime(req.reviewedAt)}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Card>

      <Dialog open={Boolean(rejectTarget)} onOpenChange={(open) => !open && setRejectTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reject Change Request</DialogTitle>
            <DialogDescription>
              Provide a reason for rejecting{" "}
              <span className="font-semibold text-gray-900">{rejectTarget?.restaurantName}</span>'s{" "}
              {rejectTarget?.requestType === "cod" ? "COD limit" : "location"} change request.
            </DialogDescription>
          </DialogHeader>
          <div className="py-2">
            <textarea
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Enter rejection reason (visible to restaurant)..."
              className="w-full rounded-lg border border-gray-300 p-2.5 text-sm focus:outline-none focus:border-[#006fbd]"
            />
          </div>
          <DialogFooter>
            <button
              type="button"
              onClick={() => setRejectTarget(null)}
              className="rounded-lg border border-gray-300 px-4 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!rejectReason.trim() || Boolean(processingId)}
              onClick={handleRejectSubmit}
              className="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            >
              {processingId ? "Rejecting..." : "Confirm Reject"}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
