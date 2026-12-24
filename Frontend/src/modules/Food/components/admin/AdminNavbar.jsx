import { useState, useEffect, useRef, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import {
  Menu,
  Search,
  User,
  ChevronDown,
  UtensilsCrossed,
  LogOut,
  Settings,
  FileText,
  Package,
  Users,
  AlertCircle,
  ArrowRight,
  Building2,
  Utensils,
  Grid,
  PlusCircle,
  Bell,
  BellOff,
  MessageSquare,
  CheckCircle2,
  ShieldAlert,
  Bike,
  Ticket,
  Trash2,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@food/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@food/components/ui/dropdown-menu";
import { Input } from "@food/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@food/components/ui/popover";
import quickSpicyLogo from "@food/assets/eqosy-logo.png";
import { adminAPI } from "@food/api";
import { clearModuleAuth } from "@food/utils/auth";
import { getCachedSettings, loadBusinessSettings } from "@food/utils/businessSettings";
import useAdminNotifications from "@food/hooks/useAdminNotifications";
import HandoverApprovalModal from "./HandoverApprovalModal";
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}


export default function AdminNavbar({ onMenuClick }) {
  const navigate = useNavigate();
  const [searchOpen, setSearchOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [selectedHandoverItem, setSelectedHandoverItem] = useState(null);
  const [handoverModalOpen, setHandoverModalOpen] = useState(false);
  const [activeNotifTab, setActiveNotifTab] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState([]);
  const [recentSearches, setRecentSearches] = useState([]);
  const [isSearching, setIsSearching] = useState(false);
  const [adminData, setAdminData] = useState(null);
  const [businessSettings, setBusinessSettings] = useState(() => getCachedSettings() || null);
  const searchInputRef = useRef(null);
  const [selectedNotifIds, setSelectedNotifIds] = useState([]);
  const [deleteConfirmModal, setDeleteConfirmModal] = useState({ isOpen: false, type: null, targetId: null, targetCount: 0 });
  const { items: adminNotifications, dismissOne, dismissMultiple, clearAll, approveHandover, rejectHandover, approveEmergencyOffline } = useAdminNotifications();

  const handoverCount = useMemo(() => adminNotifications.filter(i => i.category === "handover_approval" || i.isEmergencyOffline).length, [adminNotifications]);
  const approvalCount = useMemo(() => adminNotifications.filter(i => ["restaurant_approval", "delivery_approval", "food_approval", "handover_approval", "undelivered_approval"].includes(i.category) || i.isEmergencyOffline).length, [adminNotifications]);
  const withdrawalCount = useMemo(() => adminNotifications.filter(i => ["withdrawals", "delivery_withdrawals"].includes(i.category)).length, [adminNotifications]);
  const supportCount = useMemo(() => adminNotifications.filter(i => ["support", "delivery_support"].includes(i.category)).length, [adminNotifications]);
  const complianceCount = useMemo(() => adminNotifications.filter(i => i.type === "compliance" || i.category === "fssai_expired").length, [adminNotifications]);

  const filteredNotifications = useMemo(() => {
    if (activeNotifTab === "handovers") return adminNotifications.filter(i => i.category === "handover_approval" || i.isEmergencyOffline);
    if (activeNotifTab === "approvals") return adminNotifications.filter(i => ["restaurant_approval", "delivery_approval", "food_approval", "handover_approval", "undelivered_approval"].includes(i.category) || i.isEmergencyOffline);
    if (activeNotifTab === "withdrawals") return adminNotifications.filter(i => ["withdrawals", "delivery_withdrawals"].includes(i.category));
    if (activeNotifTab === "support") return adminNotifications.filter(i => ["support", "delivery_support"].includes(i.category));
    if (activeNotifTab === "compliance") return adminNotifications.filter(i => i.type === "compliance" || i.category === "fssai_expired");
    return adminNotifications;
  }, [activeNotifTab, adminNotifications]);

  const allFilteredSelected = useMemo(() => {
    return filteredNotifications.length > 0 && filteredNotifications.every((i) => selectedNotifIds.includes(i.id));
  }, [filteredNotifications, selectedNotifIds]);

  const toggleSelectAllNotifs = () => {
    const filteredIds = filteredNotifications.map((i) => i.id);
    if (allFilteredSelected) {
      setSelectedNotifIds((prev) => prev.filter((id) => !filteredIds.includes(id)));
    } else {
      setSelectedNotifIds((prev) => [...new Set([...prev, ...filteredIds])]);
    }
  };

  const toggleSelectOneNotif = (id) => {
    setSelectedNotifIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );
  };

  // NOTE: We intentionally do NOT reset the tab when the popup opens,
  // so the admin stays on "Handovers" or whichever tab they last selected.

  // Load business settings
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const cached = getCachedSettings();
        if (cached) {
          setBusinessSettings(cached);
        } else {
          const settings = await loadBusinessSettings();
          if (settings) {
            setBusinessSettings(settings);
          }
        }
      } catch (error) {
        debugError('Error loading settings:', error);
      }
    };
    loadSettings();

    // Listen for business settings updates
    const handleSettingsUpdate = () => {
      const settings = getCachedSettings();
      if (settings) {
        setBusinessSettings(settings);
      }
    };
    window.addEventListener('businessSettingsUpdated', handleSettingsUpdate);
    return () => window.removeEventListener('businessSettingsUpdated', handleSettingsUpdate);
  }, []);

  // Load recent searches from localStorage
  useEffect(() => {
    const saved = localStorage.getItem('admin_recent_searches');
    if (saved) {
      try {
        setRecentSearches(JSON.parse(saved));
      } catch (e) {
        setRecentSearches([]);
      }
    }
  }, []);

  // Universal Search logic
  useEffect(() => {
    const delayDebounceFn = setTimeout(async () => {
      if (searchQuery.trim().length > 1) {
        setIsSearching(true);
        try {
          const response = await adminAPI.globalSearch(searchQuery);
          if (response?.data?.success) {
            setSearchResults(response.data.data || []);
          }
        } catch (error) {
          debugError('Error searching:', error);
          setSearchResults([]);
        } finally {
          setIsSearching(false);
        }
      } else {
        setSearchResults([]);
      }
    }, 300);

    return () => clearTimeout(delayDebounceFn);
  }, [searchQuery]);

  const groupedResults = useMemo(() => {
    const groups = {};
    searchResults.forEach((res) => {
      if (!groups[res.type]) groups[res.type] = [];
      groups[res.type].push(res);
    });
    return groups;
  }, [searchResults]);

  const handleResultClick = (result) => {
    // Save to recent searches
    const updatedRecent = [
      result.title,
      ...recentSearches.filter(s => s !== result.title)
    ].slice(0, 5);
    setRecentSearches(updatedRecent);
    localStorage.setItem('admin_recent_searches', JSON.stringify(updatedRecent));

    setSearchOpen(false);
    setSearchQuery("");
    navigate(result.path);
  };

  const handleRecentClick = (term) => {
    setSearchQuery(term);
  };

  const clearRecent = () => {
    setRecentSearches([]);
    localStorage.removeItem('admin_recent_searches');
  };

  // Load admin data from localStorage
  useEffect(() => {
    const loadAdminData = () => {
      try {
        const adminUserStr = localStorage.getItem('admin_user');
        if (adminUserStr) {
          const adminUser = JSON.parse(adminUserStr);
          setAdminData(adminUser);
        }
      } catch (error) {
        debugError('Error loading admin data:', error);
      }
    };

    loadAdminData();

    // Listen for auth changes
    const handleAuthChange = () => {
      loadAdminData();
    };
    window.addEventListener('adminAuthChanged', handleAuthChange);

    return () => {
      window.removeEventListener('adminAuthChanged', handleAuthChange);
    };
  }, []);

  // Keyboard shortcut for search (Ctrl+K)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
      if (e.key === "Escape" && searchOpen) {
        setSearchOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [searchOpen]);

  // Focus search input when modal opens
  useEffect(() => {
    if (searchOpen && searchInputRef.current) {
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 100);
    }
  }, [searchOpen]);

  // Handle logout
  const handleLogout = async () => {
    try {
      // Call backend logout API to clear refresh token cookie
      try {
        await adminAPI.logout();
      } catch (apiError) {
        // Continue with logout even if API call fails (network issues, etc.)
        debugWarn("Logout API call failed, continuing with local cleanup:", apiError);
      }

      // Clear admin authentication and preference data from localStorage
      clearModuleAuth('admin');
      localStorage.removeItem('admin_accessToken');
      localStorage.removeItem('admin_authenticated');
      localStorage.removeItem('admin_user');
      localStorage.removeItem('admin_sidebar_state');
      localStorage.removeItem('admin_recent_searches');

      // Clear sessionStorage if any
      sessionStorage.removeItem('adminAuthData');

      // Dispatch auth change event to notify other components
      window.dispatchEvent(new Event('adminAuthChanged'));

      // Navigate to admin login page
      navigate('/admin/login', { replace: true });
    } catch (error) {
      // Even if there's an error, we should still clear local data and logout
      debugError("Error during logout:", error);

      // Clear local data anyway
      clearModuleAuth('admin');
      localStorage.removeItem('admin_accessToken');
      localStorage.removeItem('admin_authenticated');
      localStorage.removeItem('admin_user');
      localStorage.removeItem('admin_sidebar_state');
      localStorage.removeItem('admin_recent_searches');
      sessionStorage.removeItem('adminAuthData');
      window.dispatchEvent(new Event('adminAuthChanged'));

      // Navigate to login
      navigate('/admin/login', { replace: true });
    }
  };

  const notificationCount = adminNotifications.length;
  const openNotificationsPage = () => {
    setNotificationsOpen(false);
    navigate("/admin/food/notifications");
  };

  return (
    <>
      <header className="sticky top-0 z-50 bg-white border-b border-neutral-200 shadow-sm">
        <div className="flex items-center justify-between gap-2 px-3 py-3 lg:px-6">
          {/* Left: Logo and Mobile Menu */}
          <div className="flex shrink-0 items-center gap-1 lg:gap-3">
            <button
              onClick={onMenuClick}
              className="lg:hidden p-2 rounded-md text-neutral-700 hover:bg-neutral-100 hover:text-black transition-colors"
              aria-label="Toggle menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            {/* Logo */}
            <div className="flex items-center gap-2">
              <div className="w-16 sm:w-24 h-12 rounded-lg bg-white flex items-center justify-center ring-neutral-200">
                <img
                  src={businessSettings?.logo?.url || quickSpicyLogo}
                  alt={businessSettings?.companyName || "Company"}
                  className="w-16 sm:w-24 h-10 object-contain"
                  loading="lazy"
                  onError={(e) => {
                    if (e.target.src !== quickSpicyLogo) {
                      e.target.src = quickSpicyLogo;
                    }
                  }}
                />
              </div>
            </div>
          </div>

          {/* Center: Search Bar */}
          <div className="flex-1 min-w-0 flex justify-center max-w-md lg:mx-8">
            <button
              onClick={() => setSearchOpen(true)}
              className="flex items-center gap-2 px-4 py-2 rounded-full bg-neutral-100 text-neutral-600 min-w-0 cursor-pointer hover:bg-neutral-200 transition-colors w-full border border-neutral-200"
            >
              <Search className="w-4 h-4 text-neutral-700" />
              <span className="text-sm flex-1 truncate text-left text-neutral-700">Search</span>
              <span className="hidden sm:inline text-xs px-2 py-0.5 rounded bg-white text-neutral-600 border border-neutral-200">
                Ctrl+K
              </span>
            </button>
          </div>

          {/* Right: User Profile */}
          <div className="flex shrink-0 items-center gap-2 lg:gap-3">
            <Popover open={notificationsOpen} onOpenChange={setNotificationsOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="relative h-11 w-11 rounded-full border border-neutral-200 bg-neutral-50 text-neutral-700 flex items-center justify-center hover:bg-neutral-100 transition-colors"
                  aria-label="Notifications"
                >
                  <Bell className="w-5 h-5" />
                  {notificationCount > 0 && (
                    <span className="absolute -top-1 -right-1 min-w-[20px] h-5 rounded-full bg-red-600 text-white text-[10px] font-black flex items-center justify-center px-1.5 shadow-md animate-pulse">
                      {notificationCount > 99 ? "99+" : notificationCount}
                    </span>
                  )}
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-[calc(100vw-1rem)] max-w-[420px] p-0 mt-2 border border-neutral-200 shadow-2xl rounded-3xl overflow-hidden" align="end">
                <div className="bg-white">
                  {/* Header */}
                  <div className="px-5 py-3.5 border-b border-neutral-100 flex items-center justify-between bg-slate-50/50">
                    <div>
                      <p className="text-sm font-black text-slate-900">Notifications & Pending Tasks</p>
                      <p className="text-[11px] font-medium text-slate-500">Approvals, handovers, withdrawals & support requests</p>
                    </div>
                    <div className="flex items-center gap-2">
                      {notificationCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteConfirmModal({
                              isOpen: true,
                              type: "all",
                              targetId: null,
                              targetCount: notificationCount,
                            });
                          }}
                          className="text-[10px] font-bold text-slate-500 hover:text-rose-600 bg-slate-100 hover:bg-rose-50 px-2 py-1 rounded-lg transition-colors"
                        >
                          CLEAR ({notificationCount})
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={openNotificationsPage}
                        className="text-xs font-bold text-emerald-600 hover:text-emerald-700"
                      >
                        View all
                      </button>
                    </div>
                  </div>

                  {/* Category Filter Tabs (Matching Taxi Admin) */}
                  <div className="flex items-center gap-1.5 px-3 py-2 border-b border-neutral-100 bg-white overflow-x-auto no-scrollbar">
                    {[
                      { id: "all", label: "All", count: adminNotifications.length },
                      { id: "handovers", label: "Handovers", count: handoverCount, alert: true },
                      { id: "approvals", label: "Approvals", count: approvalCount, highlight: true },
                      { id: "withdrawals", label: "Withdrawals", count: withdrawalCount },
                      { id: "support", label: "Support", count: supportCount },
                      { id: "compliance", label: "Compliance", count: complianceCount },
                    ].map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setActiveNotifTab(tab.id)}
                        className={`px-3 py-1.5 rounded-xl text-[11px] font-bold transition-all whitespace-nowrap flex items-center gap-1.5 ${
                          activeNotifTab === tab.id
                            ? tab.alert && tab.count > 0
                              ? "bg-rose-600 text-white shadow-sm"
                              : "bg-slate-900 text-white shadow-sm"
                            : "text-slate-600 hover:bg-slate-100"
                        }`}
                      >
                        <span>{tab.label}</span>
                        {tab.count > 0 && (
                          <span className={`px-1.5 py-0.2 rounded-full text-[9px] font-black ${
                            activeNotifTab === tab.id
                              ? "bg-white/20 text-white"
                              : tab.alert
                              ? "bg-rose-100 text-rose-700 font-bold"
                              : tab.highlight
                              ? "bg-emerald-100 text-emerald-700 font-bold"
                              : "bg-slate-200 text-slate-700"
                          }`}>
                            {tab.count}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>

                  {/* Select All & Bulk Action Bar */}
                  {filteredNotifications.length > 0 && (
                    <div className="flex items-center justify-between px-4 py-2 bg-slate-50/80 border-b border-neutral-100 text-xs text-slate-600">
                      <label className="flex items-center gap-2 cursor-pointer select-none font-bold text-[11px] text-slate-700">
                        <input
                          type="checkbox"
                          checked={allFilteredSelected}
                          onChange={toggleSelectAllNotifs}
                          className="w-3.5 h-3.5 rounded text-rose-600 focus:ring-rose-500 border-slate-300 cursor-pointer"
                        />
                        <span>Select All ({filteredNotifications.length})</span>
                      </label>
                      {selectedNotifIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteConfirmModal({
                              isOpen: true,
                              type: "bulk",
                              targetId: null,
                              targetCount: selectedNotifIds.length,
                            });
                          }}
                          className="text-[10px] font-bold text-white bg-rose-600 hover:bg-rose-700 px-2.5 py-1 rounded-lg transition-colors flex items-center gap-1 shadow-xs"
                        >
                          <Trash2 className="w-3 h-3" />
                          Delete selected ({selectedNotifIds.length})
                        </button>
                      )}
                    </div>
                  )}

                  {/* Notifications List */}
                  <div className="max-h-[380px] overflow-y-auto p-3 space-y-2">
                    {filteredNotifications.length === 0 ? (
                      <div className="px-6 py-10 text-center flex flex-col items-center gap-2">
                        <BellOff className="w-8 h-8 text-neutral-300" />
                        <p className="text-xs font-bold text-neutral-500">No notifications in {activeNotifTab}</p>
                      </div>
                    ) : (
                      filteredNotifications.slice(0, 10).map((item) => {
                        const isHandover = item?.category === "handover_approval";
                        const isSupport = item?.category === "support" || item?.category === "delivery_support";
                        const isCompliance = item?.type === "compliance";

                        let badgeText = "APPROVAL";
                        let badgeStyle = "bg-amber-50 text-amber-800 border border-amber-200/80 font-bold";

                        if (isHandover) {
                          badgeText = "HANDOVER";
                          badgeStyle = "bg-rose-50 text-rose-700 border border-rose-200 font-black shadow-xs";
                        } else if (item?.category === "restaurant_approval") {
                          badgeText = "RESTAURANT";
                          badgeStyle = "bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold";
                        } else if (item?.category === "delivery_approval") {
                          badgeText = "DRIVER";
                          badgeStyle = "bg-sky-50 text-sky-700 border border-sky-200 font-bold";
                        } else if (item?.category === "food_approval") {
                          badgeText = "FOOD";
                          badgeStyle = "bg-amber-50 text-amber-800 border border-amber-200 font-bold";
                        } else if (item?.category === "withdrawals" || item?.category === "delivery_withdrawals") {
                          badgeText = "WITHDRAWAL";
                          badgeStyle = "bg-green-50 text-green-700 border border-green-200 font-bold";
                        } else if (isSupport) {
                          badgeText = "SUPPORT";
                          badgeStyle = "bg-purple-50 text-purple-700 border border-purple-200 font-bold";
                        } else if (isCompliance) {
                          badgeText = "COMPLIANCE";
                          badgeStyle = "bg-red-50 text-red-700 border border-red-200 font-bold";
                        }

                        const handleItemClick = () => {
                          setNotificationsOpen(false);
                          if (item.isEmergencyOffline) {
                            navigate("/admin/food/delivery-partners");
                          } else if (isHandover) {
                            navigate(`/admin/food/delivery-partners/gigs?handoverId=${item.orderMongoId || item.orderId}`);
                          } else if (item?.category === "withdrawals") {
                            navigate("/admin/food/restaurant-withdraws");
                          } else if (item?.category === "delivery_withdrawals") {
                            navigate("/admin/food/delivery-withdrawal");
                          } else if (item?.path) {
                            navigate(item.path);
                          }
                        };

                        return (
                          <div
                            key={item?.id}
                            className={`relative w-full rounded-2xl border p-3.5 text-left transition-all group cursor-pointer flex items-start gap-2.5 ${
                              isHandover
                                ? "border-rose-200 bg-rose-50/40 hover:bg-rose-50/80"
                                : "border-slate-100 bg-white hover:border-emerald-200 hover:bg-slate-50/80"
                            }`}
                            onClick={handleItemClick}
                          >
                            <div className="pt-0.5" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={selectedNotifIds.includes(item?.id)}
                                onChange={() => toggleSelectOneNotif(item?.id)}
                                className="w-3.5 h-3.5 rounded text-rose-600 focus:ring-rose-500 border-slate-300 cursor-pointer"
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-start justify-between gap-2 pr-6">
                                <div className="min-w-0 flex-1">
                                  <p className="truncate text-xs font-black text-slate-900 leading-tight">
                                    {item?.title || "Notification"}
                                  </p>
                                  <p className="text-xs font-semibold text-slate-600 mt-1 line-clamp-2 leading-snug">
                                    {item?.message || "-"}
                                  </p>
                                  {item?.metaLabel && (
                                    <p className="text-[11px] font-semibold text-slate-400 mt-1 truncate">
                                      📞 {item.metaLabel}
                                    </p>
                                  )}
                                </div>
                                <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[9px] font-black uppercase tracking-wider ${badgeStyle}`}>
                                  {badgeText}
                                </span>
                              </div>

                              {isHandover && (
                                <div className="flex items-center gap-2 mt-3 pt-2 border-t border-rose-100">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setNotificationsOpen(false);
                                      if (item.isEmergencyOffline) {
                                        navigate("/admin/food/delivery-partners");
                                      } else {
                                        navigate(`/admin/food/delivery-partners/gigs?handoverId=${item.orderMongoId || item.orderId}`);
                                      }
                                    }}
                                    className="flex-1 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all text-center"
                                  >
                                    Review & Approve in List
                                  </button>
                                  <button
                                    type="button"
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      if (item.isEmergencyOffline) {
                                        await approveEmergencyOffline(item.deliveryPartnerId);
                                      } else {
                                        await approveHandover(item.orderMongoId || item.orderId);
                                      }
                                    }}
                                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all"
                                  >
                                    Approve
                                  </button>
                                  {!item.isEmergencyOffline && (
                                    <button
                                      type="button"
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        const reason = prompt("Enter reason for rejection:", "Rejected by admin") || "Rejected by admin";
                                        await rejectHandover(item.orderMongoId || item.orderId, reason);
                                      }}
                                      className="px-3 py-1.5 bg-rose-50 border border-rose-200 text-rose-600 hover:bg-rose-100 rounded-xl text-xs font-bold transition-all"
                                    >
                                      Reject
                                    </button>
                                  )}
                                </div>
                              )}

                              <div className="mt-2.5 flex items-center justify-between text-[10px] font-bold text-slate-400 pt-1.5 border-t border-slate-100/80">
                                <span className="text-emerald-600 font-bold hover:underline">
                                  Tap to inspect →
                                </span>
                                <span>{item?.timeLabel || "Now"}</span>
                              </div>
                            </div>

                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeleteConfirmModal({
                                  isOpen: true,
                                  type: "single",
                                  targetId: item?.id,
                                  targetCount: 1,
                                });
                              }}
                              className="absolute right-3 top-3 inline-flex rounded-lg p-1 text-slate-300 transition-all hover:bg-rose-50 hover:text-rose-600"
                              aria-label="Delete notification"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </PopoverContent>
            </Popover>

            {/* User Profile */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <div className="flex items-center gap-2 pl-3 border-l border-neutral-200 cursor-pointer hover:bg-neutral-100 rounded-md px-2 py-1 transition-colors">

                  <div className="hidden md:block">
                    <p className="text-sm font-medium text-neutral-900">
                      {adminData?.name || "Admin User"}
                    </p>
                    <p className="text-xs text-neutral-500">
                      {adminData?.email
                        ? (() => {
                          const [local, domain] = adminData.email.split("@");
                          return (
                            local[0] +
                            "*".repeat(Math.min(local.length - 1, 5)) +
                            "@" +
                            domain
                          );
                        })()
                        : "admin@example.com"}
                    </p>
                  </div>
                  <ChevronDown className="w-4 h-4 text-neutral-700 hidden md:block" />
                </div>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-64 bg-white border border-neutral-200 rounded-lg shadow-lg z-50 text-neutral-900 animate-in fade-in-0 zoom-in-95 duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
              >
                <div className="p-4 border-b border-neutral-200">
                  <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-full bg-neutral-100 flex items-center justify-center overflow-hidden border border-neutral-300">
                      {adminData?.profileImage ? (
                        <img
                          src={adminData.profileImage && adminData.profileImage.trim() ? adminData.profileImage : undefined}
                          alt={adminData.name || "Admin"}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <span className="text-lg font-semibold text-neutral-600">
                          {adminData?.name
                            ? adminData.name
                              .split(" ")
                              .map((n) => n[0])
                              .join("")
                              .toUpperCase()
                              .substring(0, 2)
                            : "AD"}
                        </span>
                      )}
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-neutral-900">
                        {adminData?.name || "Admin User"}
                      </p>
                      <p className="text-xs text-neutral-500">
                        {adminData?.email
                          ? (() => {
                            const [local, domain] = adminData.email.split("@");
                            return (
                              local[0] +
                              "*".repeat(Math.min(local.length - 1, 5)) +
                              "@" +
                              domain
                            );
                          })()
                          : "admin@example.com"}
                      </p>
                    </div>
                  </div>
                </div>
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    className="cursor-pointer hover:bg-neutral-100 focus:bg-neutral-100"
                    onClick={() => navigate("/admin/food/profile")}
                  >
                    <User className="mr-2 w-4 h-4" />
                    <span>Profile</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="cursor-pointer hover:bg-neutral-100 focus:bg-neutral-100"
                    onClick={() => navigate("/admin/food/settings")}
                  >
                    <Settings className="mr-2 w-4 h-4" />
                    <span>Settings</span>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="cursor-pointer text-red-600 hover:bg-red-50 focus:bg-red-50"
                  onClick={handleLogout}
                >
                  <LogOut className="mr-2 w-4 h-4" />
                  <span>Logout</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

      {/* Search Modal */}
      <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
        <DialogContent className="max-w-2xl p-0 bg-white opacity-0 data-[state=open]:opacity-100 data-[state=closed]:opacity-0 transition-opacity duration-200 ease-in-out data-[state=open]:scale-100 data-[state=closed]:scale-100 border border-neutral-200">
          <DialogHeader className="p-6 pb-4 border-b border-neutral-200">
            <DialogTitle className="text-xl font-semibold text-neutral-900">
              Universal Search
            </DialogTitle>
          </DialogHeader>
          <div className="p-6">
            <div className="relative mb-6">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-neutral-400" />
              <Input
                ref={searchInputRef}
                type="text"
                placeholder="Search orders, users, products, reports..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-10 pr-4 py-3 text-base border-neutral-300 bg-white text-neutral-900 placeholder:text-neutral-500 focus:border-black focus:ring-black"
              />
            </div>

            {searchQuery.trim() === "" ? (
              <div className="space-y-4">
                <div className="text-sm text-neutral-500 mb-4">Quick Actions</div>
                <div className="grid grid-cols-2 gap-3">
                  {[
                    { icon: Package, label: "Orders", path: "/admin/food/orders/all" },
                    { icon: Users, label: "Users", path: "/admin/food/customers" },
                    { icon: UtensilsCrossed, label: "Products", path: "/admin/food/foods" },
                    { icon: FileText, label: "Reports", path: "/admin/food/transaction-report" },
                  ].map((action, idx) => (
                    <button
                      key={idx}
                      onClick={() => {
                        setSearchOpen(false);
                        navigate(action.path);
                      }}
                      className="flex items-center gap-3 p-4 rounded-lg border border-neutral-200 bg-white hover:border-neutral-300 hover:bg-neutral-50 transition-all"
                    >
                      <div className="p-2 rounded-md bg-black text-white">
                        <action.icon className="w-5 h-5" />
                      </div>
                      <span className="text-sm font-medium text-neutral-900">{action.label}</span>
                    </button>
                  ))}
                </div>
                {recentSearches.length > 0 && (
                  <div className="mt-6 pt-4 border-t border-neutral-200">
                    <div className="flex items-center justify-between mb-2">
                      <p className="text-xs text-neutral-500">Recent Searches</p>
                      <button onClick={clearRecent} className="text-[10px] text-red-500 hover:underline">Clear All</button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {recentSearches.map((term, idx) => (
                        <button
                          key={idx}
                          onClick={() => handleRecentClick(term)}
                          className="px-3 py-1 text-xs bg-neutral-100 hover:bg-neutral-200 rounded-full text-neutral-700 transition-colors"
                        >
                          {term}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2 max-h-96 overflow-y-auto">
                {isSearching ? (
                  <div className="text-center py-12">
                    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black mx-auto mb-3"></div>
                    <p className="text-sm text-neutral-500">Searching...</p>
                  </div>
                ) : searchResults.length === 0 ? (
                  <div className="text-center py-12">
                    <AlertCircle className="w-12 h-12 text-neutral-300 mx-auto mb-3" />
                    <p className="text-sm text-neutral-500">No results found for "{searchQuery}"</p>
                  </div>
                ) : (
                  <>
                    <div className="text-sm text-neutral-600 mb-3 ml-1">
                      {searchResults.length} result{searchResults.length !== 1 ? "s" : ""} found
                    </div>
                    {Object.entries(groupedResults).map(([type, results]) => (
                      <div key={type} className="mb-4">
                        <div className="flex items-center gap-2 mb-2 px-1">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-400">
                            {type}s
                          </span>
                          <div className="h-px flex-1 bg-neutral-100"></div>
                        </div>
                        <div className="space-y-2">
                          {results.map((result, idx) => (
                            <button
                              key={`${type}-${idx}`}
                              onClick={() => handleResultClick(result)}
                              className="w-full flex items-center gap-3 p-3 rounded-xl border border-neutral-100 hover:border-neutral-200 hover:bg-neutral-50 transition-all text-left group"
                            >
                              <div className="w-10 h-10 rounded-lg bg-neutral-100 flex items-center justify-center text-neutral-500 group-hover:bg-white group-hover:text-black transition-colors">
                                {result.type === 'Order' && <Package className="w-5 h-5" />}
                                {result.type === 'User' && <User className="w-5 h-5" />}
                                {result.type === 'Restaurant' && <Building2 className="w-5 h-5" />}
                                {result.type === 'Product' && <Utensils className="w-5 h-5" />}
                                {result.type === 'Category' && <Grid className="w-5 h-5" />}
                                {result.type === 'Addon' && <PlusCircle className="w-5 h-5" />}
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-sm font-semibold text-neutral-900 truncate">
                                  {result.title}
                                </p>
                                <p className="text-xs text-neutral-500 truncate mt-0.5">
                                  {result.description}
                                </p>
                              </div>
                              <ArrowRight className="w-4 h-4 text-neutral-300 group-hover:text-black group-hover:translate-x-0.5 transition-all" />
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <HandoverApprovalModal
        isOpen={handoverModalOpen}
        onClose={() => setHandoverModalOpen(false)}
        notification={selectedHandoverItem}
        onApprove={approveHandover}
        onReject={rejectHandover}
      />

      {/* Delete Confirmation Modal */}
      <Dialog
        open={deleteConfirmModal.isOpen}
        onOpenChange={(open) => {
          if (!open) setDeleteConfirmModal({ isOpen: false, type: null, targetId: null, targetCount: 0 });
        }}
      >
        <DialogContent className="max-w-sm p-5 bg-white border border-slate-200 rounded-3xl shadow-2xl">
          <DialogHeader className="pb-2 border-b border-slate-100">
            <DialogTitle className="text-base font-black text-slate-900 flex items-center gap-2">
              <Trash2 className="w-4 h-4 text-rose-600" />
              Confirm Deletion
            </DialogTitle>
          </DialogHeader>
          <div className="py-3">
            <p className="text-xs font-bold text-slate-700 leading-relaxed">
              {deleteConfirmModal.type === "single" && "Are you sure you want to delete this notification?"}
              {deleteConfirmModal.type === "bulk" && `Are you sure you want to delete the ${deleteConfirmModal.targetCount} selected notification(s)?`}
              {deleteConfirmModal.type === "all" && "Are you sure you want to delete all notifications?"}
            </p>
            <p className="text-[11px] text-slate-400 mt-1">
              This action will remove the selected notification(s) from your list.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setDeleteConfirmModal({ isOpen: false, type: null, targetId: null, targetCount: 0 })}
              className="px-3.5 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl transition-all"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                if (deleteConfirmModal.type === "single" && deleteConfirmModal.targetId) {
                  dismissOne(deleteConfirmModal.targetId);
                  setSelectedNotifIds((prev) => prev.filter((id) => id !== deleteConfirmModal.targetId));
                } else if (deleteConfirmModal.type === "bulk") {
                  dismissMultiple(selectedNotifIds);
                  setSelectedNotifIds([]);
                } else if (deleteConfirmModal.type === "all") {
                  clearAll();
                  setSelectedNotifIds([]);
                }
                setDeleteConfirmModal({ isOpen: false, type: null, targetId: null, targetCount: 0 });
              }}
              className="px-3.5 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-sm transition-all"
            >
              Delete
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}


