import React, { useCallback, useEffect, useMemo, useRef, useState, startTransition, Suspense } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  FOOD_ADMIN_HOME,
  TAXI_ADMIN_HOME,
  GLOBAL_ADMIN_HOME,
  prefetchGlobalAdmin,
  prefetchFoodAdmin,
} from '@/shared/utils/activeModule.js';
import { POOLING_ENABLED, RENTAL_ENABLED } from '../../../shared/featureFlags';
import { socketService } from '../../../shared/api/socket';
import { useSettings } from '../../../shared/context/SettingsContext';
import { getSupportConversations, markSupportMessagesRead } from '../../shared/chat/chatApi';
import { adminService } from '../services/adminService';
import { adminSupportService } from '../../shared/services/supportTicketService';
import { hasAdminPermission, normalizeTaxiAdminProfile, isTaxiSuperAdminLike } from '../constants/adminAccess';
import {
  clearUnifiedAdminSession,
  getUnifiedAdminProfile,
  getUnifiedAdminToken,
  setUnifiedAdminSession,
  normalizeAdminProfile,
  syncAdminSessionBridge,
} from '../services/adminSession';
import toast from 'react-hot-toast';
import {
  Ban,
  BarChart3,
  Bell,
  Briefcase,
  Car,
  Bus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  Globe,
  Home,
  IndianRupee,
  Layers,
  Loader2,
  LogOut,
  MapPin,
  Menu,
  MessageCircle,
  Monitor,
  Package,
  PlusCircle,
  Search,
  Settings,
  Settings2,
  Share2,
  ShieldCheck,
  Smartphone,
  Star,
  Trash2,
  TrendingUp,
  Truck,
  UserCog,
  Users,
  UtensilsCrossed,
  Wallet,
  Zap,
} from 'lucide-react';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import quickSpicyLogo from "@food/assets/eqosy-logo.png";
import LanguageButton from '../../../../../shared/language/LanguageButton';

function cn(...inputs) {
  return twMerge(clsx(inputs));
}

const ADMIN_MODE = 'admin';
const OWNER_MODE = 'owner';
const MODE_STORAGE_KEY = 'adminPanelMode';
const SIDEBAR_EXPANSION_STORAGE_KEY = 'adminSidebarExpandedGroups';
const NOTIFICATION_DISMISS_STORAGE_KEY = 'adminNotificationDismissals';

const pathMatches = (pathname, targetPath) =>
  pathname === targetPath || pathname.startsWith(`${targetPath}/`);

const hasActiveChild = (pathname, items = []) =>
  items.some((item) => {
    if (item.path && pathMatches(pathname, item.path)) return true;
    if (item.subItems) return hasActiveChild(pathname, item.subItems);
    return false;
  });

const flattenItems = (sections = []) =>
  sections.flatMap((section) => section.items ?? []);

const flattenSearchEntries = (items = [], parentLabels = []) =>
  items.flatMap((item) => {
    const currentTrail = [...parentLabels, item.label].filter(Boolean);

    if (item.path) {
      return [
        {
          label: item.label,
          path: item.path,
          trail: parentLabels,
          keywords: currentTrail.join(' ').toLowerCase(),
        },
      ];
    }

    if (item.subItems) {
      return flattenSearchEntries(item.subItems, currentTrail);
    }

    return [];
  });

const readAdminProfile = () => {
  if (typeof window === 'undefined') {
    return { admin_type: 'superadmin', permissions: ['*'], name: 'Admin' };
  }

  try {
    const parsed = getUnifiedAdminProfile();
    return parsed ? normalizeTaxiAdminProfile(parsed) : { admin_type: 'superadmin', permissions: ['*'], name: 'Admin' };
  } catch {
    return { admin_type: 'superadmin', permissions: ['*'], name: 'Admin' };
  }
};

const filterSidebarItemsByAccess = (items = [], adminProfile = {}) =>
  items.flatMap((item) => {
    const selfAllowed = !item.permission || hasAdminPermission(adminProfile, item.permission);

    if (item.subItems) {
      const filteredSubItems = filterSidebarItemsByAccess(item.subItems, adminProfile);
      if (!selfAllowed && filteredSubItems.length === 0) {
        return [];
      }
      if (filteredSubItems.length === 0) {
        return [];
      }
      return [{ ...item, subItems: filteredSubItems }];
    }

    return selfAllowed ? [item] : [];
  });

const filterSidebarSectionsByAccess = (sections = [], adminProfile = {}) =>
  sections
    .map((section) => ({
      ...section,
      items: filterSidebarItemsByAccess(section.items || [], adminProfile),
    }))
    .filter((section) => section.items.length > 0);

const findFirstAvailablePath = (sections = []) => {
  for (const sec of sections) {
    for (const item of sec.items || []) {
      if (item.path) return item.path;
      if (Array.isArray(item.subItems)) {
        for (const sub of item.subItems) {
          if (sub.path) return sub.path;
          if (Array.isArray(sub.subItems)) {
            for (const nested of sub.subItems) {
              if (nested.path) return nested.path;
            }
          }
        }
      }
    }
  }
  return null;
};

const NOTIFICATION_PAGE_SIZE = 5;

const readDismissedNotifications = () => {
  if (typeof window === 'undefined') {
    return { ride_requests: [], bookings: [], chats: [] };
  }

  try {
    const saved = window.localStorage.getItem(NOTIFICATION_DISMISS_STORAGE_KEY);
    const parsed = saved ? JSON.parse(saved) : {};

    return {
      ride_requests: Array.isArray(parsed?.ride_requests) ? parsed.ride_requests : [],
      bookings: Array.isArray(parsed?.bookings) ? parsed.bookings : [],
      chats: Array.isArray(parsed?.chats) ? parsed.chats : [],
    };
  } catch {
    return { ride_requests: [], bookings: [], chats: [] };
  }
};

const getNotificationEntryId = (tab, item = {}) => {
  if (tab === 'ride_requests') {
    return String(item.id || item.requestId || '').trim();
  }

  if (tab === 'bookings') {
    return String(item._id || item.id || item.booking_reference || '').trim();
  }

  return String(item.id || '').trim();
};

const dedupeAdminChatNotifications = (items = []) => {
  const seen = new Set();

  return items.filter((item) => {
    const key = String(item.id || '').trim();

    if (!key || seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
};

const formatRelativeAdminTime = (value) => {
  const date = value ? new Date(value) : null;

  if (!date || Number.isNaN(date.getTime())) {
    return 'Just now';
  }

  const diffMs = Date.now() - date.getTime();
  const diffMinutes = Math.max(1, Math.floor(diffMs / 60000));

  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`;
  }

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) {
    return `${diffDays}d ago`;
  }

  return date.toLocaleDateString();
};

const looksLikeCoordinateLabel = (value = '') =>
  /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(String(value || '').trim());

const formatAdminNotificationLocation = (value, fallback) => {
  const text = String(value || '').trim();

  if (!text || looksLikeCoordinateLabel(text)) {
    return fallback;
  }

  return text;
};

const resolvePageTitle = (pathname, sections, appName) => {
  const findLabel = (items = []) => {
    for (const item of items) {
      if (item.path && pathMatches(pathname, item.path)) return item.label;
      if (item.subItems) {
        const nested = findLabel(item.subItems);
        if (nested) return nested;
      }
    }
    return null;
  };

  const label = findLabel(flattenItems(sections));
  if (label) return label;
  if (pathname.includes('/owners')) return 'Owner Management';
  if (pathname.includes('/fleet')) return 'Fleet Management';
  if (pathname.includes('/settings')) return 'Settings';
  if (pathname.includes('/reports')) return 'Reports';
  return `${appName || 'App'} Admin`;
};

const normalizeHexColor = (value, fallback = '') => {
  const trimmed = String(value || '').trim();
  if (!trimmed) return fallback;

  const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  const shortHexMatch = withHash.match(/^#([0-9a-fA-F]{3})$/);
  if (shortHexMatch) {
    const [r, g, b] = shortHexMatch[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }

  if (/^#([0-9a-fA-F]{6})$/.test(withHash)) {
    return withHash.toUpperCase();
  }

  return fallback;
};

const getSidebarItemCount = (item, unreadCountsByPath = {}) => {
  if (item?.path) {
    return Math.max(0, Number(unreadCountsByPath[item.path] || 0));
  }

  if (Array.isArray(item?.subItems)) {
    return item.subItems.reduce((sum, child) => sum + getSidebarItemCount(child, unreadCountsByPath), 0);
  }

  return 0;
};

const SidebarBadge = ({ count, isActive = false }) => {
  if (count <= 0) {
    return null;
  }

  return (
    <span
      className={`ml-auto inline-flex min-w-[1.5rem] items-center justify-center rounded-full px-2 py-0.5 text-[10px] font-black tracking-tight ${
        isActive ? 'bg-rose-600 text-white shadow-sm ring-1 ring-white/20' : 'bg-rose-500 text-white shadow-sm shadow-rose-500/30'
      }`}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
};

const SidebarItem = ({ icon, label, path, isCollapsed, sidebarTextColor, unreadCount = 0 }) => (
  <NavLink
    to={path}
    end
    className={({ isActive }) =>
      cn(
        "group flex items-center gap-3 px-4 py-2.5 rounded-xl transition-all duration-300 relative",
        isActive
          ? "bg-white/10 text-white shadow-[0_4px_20px_rgba(255,255,255,0.05)] border border-white/15"
          : "text-neutral-400 hover:text-neutral-200 hover:bg-white/5"
      )
    }
  >
    {React.createElement(icon, { size: 18, className: 'shrink-0' })}
    {!isCollapsed && <span className="min-w-0 flex-1 text-[14px] font-bold tracking-tight">{label}</span>}
    {!isCollapsed && (
      <SidebarBadge count={unreadCount} />
    )}
  </NavLink>
);

const SidebarGroup = ({
  icon,
  label,
  subItems,
  isCollapsed,
  pathname,
  forceOpen = false,
  groupKey,
  expandedGroups,
  setExpandedGroups,
  sidebarTextColor,
  unreadCountsByPath,
}) => {
  const isActive = hasActiveChild(pathname, subItems);
  const isOpen = expandedGroups.includes(groupKey);
  const isExpanded = forceOpen || isOpen;
  const unreadCount = subItems.reduce((sum, item) => sum + getSidebarItemCount(item, unreadCountsByPath), 0);
  const toggleGroup = () => {
    setExpandedGroups((current) =>
      current.includes(groupKey)
        ? current.filter((key) => key !== groupKey)
        : [...current, groupKey]
    );
  };

  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={toggleGroup}
        className={cn(
          "group w-full flex items-center justify-between px-4 py-2.5 rounded-xl transition-all duration-300",
          isActive || isExpanded
            ? "bg-white/10 text-white shadow-[0_4px_20px_rgba(255,255,255,0.05)] border border-white/15"
            : "text-neutral-400 hover:text-neutral-200 hover:bg-white/5"
        )}
      >
        <div className="flex min-w-0 items-center gap-3">
          {React.createElement(icon, {
            size: 18,
            className: 'shrink-0',
          })}
          {!isCollapsed && <span className="truncate text-[14px] font-bold tracking-tight">{label}</span>}
        </div>
        {!isCollapsed && (
          <div className="ml-3 flex items-center gap-2">
            <SidebarBadge count={unreadCount} isActive={isActive || isExpanded} />
            <ChevronRight size={14} className={cn("transition-transform duration-300", isExpanded && "rotate-90")} />
          </div>
        )}
      </button>

      {!isCollapsed && isExpanded && (
        <div className="pl-6 pr-2 space-y-1">
          {subItems.map((item) =>
            item.subItems ? (
              <NestedGroup
                key={item.label}
                label={item.label}
                subItems={item.subItems}
                pathname={pathname}
                forceOpen={forceOpen}
                groupKey={`${groupKey}:${item.label}`}
                expandedGroups={expandedGroups}
                setExpandedGroups={setExpandedGroups}
                sidebarTextColor={sidebarTextColor}
                unreadCountsByPath={unreadCountsByPath}
              />
            ) : (
              <NavLink
                key={item.path}
                to={item.path}
                end
                className={({ isActive: childActive }) =>
                  cn(
                    "flex items-center gap-3 px-3 py-2 rounded-xl text-[13px] font-medium transition-all duration-300",
                    childActive
                      ? "bg-white/5 text-white"
                      : "text-neutral-500 hover:text-neutral-200 hover:bg-white/5"
                  )
                }
              >
                <div className={cn("h-1 w-1 shrink-0 rounded-full", "bg-neutral-600")} />
                <span className="min-w-0 flex-1">{item.label}</span>
                <SidebarBadge count={getSidebarItemCount(item, unreadCountsByPath)} />
              </NavLink>
            )
          )}
        </div>
      )}
    </div>
  );
};

const NestedGroup = ({
  label,
  subItems,
  pathname,
  forceOpen = false,
  groupKey,
  expandedGroups,
  setExpandedGroups,
  sidebarTextColor,
  unreadCountsByPath,
}) => {
  const isActive = hasActiveChild(pathname, subItems);
  const isOpen = expandedGroups.includes(groupKey);
  const isExpanded = forceOpen || isOpen;
  const unreadCount = subItems.reduce((sum, item) => sum + getSidebarItemCount(item, unreadCountsByPath), 0);
  const toggleGroup = () => {
    setExpandedGroups((current) =>
      current.includes(groupKey)
        ? current.filter((key) => key !== groupKey)
        : [...current, groupKey]
    );
  };

  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={toggleGroup}
        className={cn(
          "group w-full flex items-center justify-between px-3 py-1.5 rounded-xl transition-all duration-300",
          isActive || isExpanded
            ? "bg-white/10 text-white shadow-[0_4px_20px_rgba(255,255,255,0.05)] border border-white/15"
            : "text-neutral-400 hover:text-neutral-200 hover:bg-white/5"
        )}
      >
        <span className="flex min-w-0 items-center gap-3 text-[12px] font-medium">
          <div className={cn("h-1 w-1 shrink-0 rounded-full", isActive || isExpanded ? "bg-white" : "bg-neutral-600")} />
          <span className="truncate">{label}</span>
        </span>
        <span className="ml-3 flex items-center gap-2">
          <SidebarBadge count={unreadCount} isActive={isActive || isExpanded} />
          <ChevronRight size={12} className={cn("transition-transform duration-300", isExpanded && "rotate-90")} />
        </span>
      </button>

      {isExpanded && (
        <div className="pl-4 space-y-1">
          {subItems.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              end
              className={({ isActive: childActive }) =>
                cn(
                  "flex items-center gap-3 px-3 py-1.5 rounded-xl text-[12px] font-medium transition-all duration-300",
                  childActive
                    ? "bg-white/5 text-white"
                    : "text-neutral-500 hover:text-neutral-200 hover:bg-white/5"
                )
              }
            >
              <div className="h-0.5 w-0.5 shrink-0 rounded-full bg-neutral-700" />
              <span className="min-w-0 flex-1">{item.label}</span>
              <SidebarBadge count={getSidebarItemCount(item, unreadCountsByPath)} />
            </NavLink>
          ))}
        </div>
      )}
    </div>
  );
};

const ModeSwitcher = ({ mode, setMode }) => {
  const [isOpen, setIsOpen] = useState(false);

  const options = [
    { id: ADMIN_MODE, label: 'Admin', subtitle: 'Core control panel' },
    { id: OWNER_MODE, label: 'Owner', subtitle: 'Owner management modules' },
  ];

  const active = options.find((option) => option.id === mode) || options[0];

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setIsOpen((current) => !current)}
        className="group flex items-center gap-3 rounded-2xl border border-neutral-200 bg-white px-4 py-2 shadow-sm transition-all hover:border-amber-400/30 hover:shadow-md active:scale-95"
      >
        <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-50 text-amber-600 group-hover:bg-amber-600 group-hover:text-white transition-all">
          <Briefcase size={16} />
        </div>
        <div className="text-left leading-tight">
          <p className="text-[10px] font-bold uppercase tracking-widest text-neutral-400">Panel Mode</p>
          <p className="text-[13px] font-extrabold text-neutral-900">{active.label}</p>
        </div>
        <ChevronDown size={14} className="text-neutral-300 transition-transform group-hover:text-amber-400" />
      </button>

      {isOpen && (
        <div className="absolute right-0 top-full z-50 mt-2 w-64 rounded-2xl border border-slate-100 bg-white p-2 shadow-2xl ring-1 ring-black/5 animate-in fade-in slide-in-from-top-2 duration-200">
          {options.map((option) => {
            const selected = option.id === mode;
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => {
                  setMode(option.id);
                  setIsOpen(false);
                }}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left transition-all ${
                  selected ? 'bg-amber-600 text-white shadow-lg shadow-amber-200' : 'hover:bg-neutral-50'
                }`}
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full transition-all ${
                    selected ? 'bg-white' : 'bg-neutral-300'
                  }`}
                />
                <span className="flex-1">
                  <span className={`block text-[13px] font-bold ${selected ? 'text-white' : 'text-neutral-900'}`}>
                    {option.label}
                  </span>
                  <span className={`block text-[11px] ${selected ? 'text-amber-100' : 'text-neutral-500'}`}>
                    {option.subtitle}
                  </span>
                </span>
                {selected && <div className="h-1.5 w-1.5 rounded-full bg-white animate-pulse" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

const AdminContentSkeleton = () => (
  <div className="w-full flex-1 min-h-[500px] space-y-6 animate-in fade-in duration-300">
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/60 relative">
      <div className="h-full w-2/5 rounded-full bg-gradient-to-r from-orange-400 via-indigo-500 to-emerald-400 animate-pulse" />
    </div>
    <div className="flex items-center justify-between rounded-3xl border border-slate-100 bg-white p-6 shadow-sm">
      <div className="space-y-2">
        <div className="h-6 w-48 rounded-lg bg-slate-200/80 animate-pulse" />
        <div className="h-4 w-72 rounded-lg bg-slate-100 animate-pulse" />
      </div>
      <div className="h-10 w-32 rounded-xl bg-slate-200/80 animate-pulse" />
    </div>
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
      {[1, 2, 3].map((item) => (
        <div key={item} className="rounded-2xl border border-slate-100 bg-white p-5 shadow-sm space-y-3">
          <div className="h-4 w-24 rounded bg-slate-100 animate-pulse" />
          <div className="h-8 w-16 rounded-lg bg-slate-200/80 animate-pulse" />
        </div>
      ))}
    </div>
    <div className="min-h-[320px] rounded-3xl border border-slate-100 bg-white p-8 shadow-sm flex flex-col items-center justify-center gap-4">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
        <Loader2 size={24} className="animate-spin text-indigo-600" />
      </div>
      <p className="text-xs font-black uppercase tracking-widest text-slate-400">Loading Section...</p>
    </div>
  </div>
);

const AdminLayout = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { settings } = useSettings();
  const adminThemeColor = normalizeHexColor(settings.customization?.admin_theme_color, '#405189');
  const sidebarTextColor = normalizeHexColor(settings.customization?.sidebar_text_color, '#CBD5E1');
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isCollapsed, setCollapsed] = useState(false);
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [notificationTab, setNotificationTab] = useState('ride_requests');
  const [searchTerm, setSearchTerm] = useState('');
  const [rideRequestFeed, setRideRequestFeed] = useState({
    results: [],
    paginator: { current_page: 1, last_page: 1, total: 0 },
  });
  const [bookingsFeed, setBookingsFeed] = useState([]);
  const [chatNotifications, setChatNotifications] = useState([]);
  const [registrationNotifications, setRegistrationNotifications] = useState([]);
  const [chatUnreadCount, setChatUnreadCount] = useState(0);
  const [supportPendingCount, setSupportPendingCount] = useState(0);
  const [rideRequestPage, setRideRequestPage] = useState(1);
  const [bookingPage, setBookingPage] = useState(1);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [dismissedNotifications, setDismissedNotifications] = useState(() => readDismissedNotifications());
  const [expandedSidebarGroups, setExpandedSidebarGroups] = useState(() => {
    if (typeof window === 'undefined') {
      return [];
    }

    try {
      const saved = window.localStorage.getItem(SIDEBAR_EXPANSION_STORAGE_KEY);
      const parsed = saved ? JSON.parse(saved) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const userMenuRef = useRef(null);
  const notificationsMenuRef = useRef(null);
  const [adminProfile, setAdminProfile] = useState(() => readAdminProfile());
  const isSubadmin = !isTaxiSuperAdminLike(adminProfile);
  const servicesAccessList = Array.isArray(adminProfile.servicesAccess) ? adminProfile.servicesAccess : [];

  const hasExplicitFood = servicesAccessList.includes('food') || (Array.isArray(adminProfile.food_zone_ids) && adminProfile.food_zone_ids.length > 0);
  const hasExplicitTaxi = servicesAccessList.includes('taxi') || (Array.isArray(adminProfile.service_location_ids) && adminProfile.service_location_ids.length > 0) || (Array.isArray(adminProfile.zone_ids) && adminProfile.zone_ids.length > 0);

  const showFoodTab = isSubadmin
    ? hasExplicitFood
    : (adminProfile.adminLevel === "platform_superadmin" || adminProfile.adminLevel === "food_superadmin" || hasExplicitFood);

  const showTaxiTab = isSubadmin
    ? hasExplicitTaxi
    : (adminProfile.adminLevel === "platform_superadmin" || adminProfile.adminLevel === "taxi_superadmin" || hasExplicitTaxi);

  const appName = settings.general?.app_name || 'App';

  useEffect(() => {
    if (showFoodTab) prefetchFoodAdmin();
  }, [showFoodTab]);

  useEffect(() => {
    if (isSubadmin && !showTaxiTab && showFoodTab) {
      navigate('/admin/food', { replace: true });
    }
  }, [isSubadmin, showTaxiTab, showFoodTab, navigate]);

  const switchAdminModule = (path) => {
    if (path === FOOD_ADMIN_HOME) prefetchFoodAdmin();
    if (path === GLOBAL_ADMIN_HOME) prefetchGlobalAdmin();
    startTransition(() => {
      navigate(path);
    });
  };

  useEffect(() => {
    let isMounted = true;
    const syncAdminProfile = async () => {
      try {
        const res = await adminService.getAdminProfile();
        const user = res?.data?.admin || res?.data?.data?.admin || res?.data?.data?.user || res?.data;
        if (user && isMounted) {
          const normalized = normalizeTaxiAdminProfile(user);
          const token = getUnifiedAdminToken();
          if (token) {
            setUnifiedAdminSession({ token, user: normalized });
          }
          setAdminProfile(normalized);
          return;
        }
      } catch (_) {}
      if (isMounted) setAdminProfile(readAdminProfile());
    };
    syncAdminProfile();
    const handleStorage = () => setAdminProfile(readAdminProfile());
    window.addEventListener('storage', handleStorage);
    return () => {
      isMounted = false;
      window.removeEventListener('storage', handleStorage);
    };
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    window.localStorage.setItem(NOTIFICATION_DISMISS_STORAGE_KEY, JSON.stringify(dismissedNotifications));
  }, [dismissedNotifications]);

  const dismissedRideRequestSet = useMemo(
    () => new Set((dismissedNotifications.ride_requests || []).map((item) => String(item).trim()).filter(Boolean)),
    [dismissedNotifications],
  );

  const dismissedBookingSet = useMemo(
    () => new Set((dismissedNotifications.bookings || []).map((item) => String(item).trim()).filter(Boolean)),
    [dismissedNotifications],
  );

  const dismissedChatSet = useMemo(
    () => new Set((dismissedNotifications.chats || []).map((item) => String(item).trim()).filter(Boolean)),
    [dismissedNotifications],
  );

  const visibleRideRequestResults = useMemo(
    () => rideRequestFeed.results.filter((item) => !dismissedRideRequestSet.has(getNotificationEntryId('ride_requests', item))),
    [dismissedRideRequestSet, rideRequestFeed.results],
  );

  const visibleBookingsFeed = useMemo(
    () => bookingsFeed.filter((item) => !dismissedBookingSet.has(getNotificationEntryId('bookings', item))),
    [bookingsFeed, dismissedBookingSet],
  );

  const visibleChatNotifications = useMemo(
    () => chatNotifications.filter((item) => !dismissedChatSet.has(getNotificationEntryId('chats', item))),
    [chatNotifications, dismissedChatSet],
  );

  const dismissNotification = (tab, item) => {
    const id = getNotificationEntryId(tab, item);
    if (!id) return;

    setDismissedNotifications((current) => {
      const existingItems = Array.isArray(current?.[tab]) ? current[tab] : [];
      if (existingItems.includes(id)) {
        return current;
      }

      return {
        ...current,
        [tab]: [id, ...existingItems].slice(0, 500),
      };
    });
  };

  const dismissCurrentNotifications = () => {
    if (notificationTab === 'ride_requests') {
      visibleRideRequestResults.forEach((item) => dismissNotification('ride_requests', item));
      return;
    }

    if (notificationTab === 'bookings') {
      visibleBookingsFeed.forEach((item) => dismissNotification('bookings', item));
      return;
    }

    visibleChatNotifications.forEach((item) => dismissNotification('chats', item));
  };

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    window.localStorage.setItem(
      SIDEBAR_EXPANSION_STORAGE_KEY,
      JSON.stringify(expandedSidebarGroups)
    );
  }, [expandedSidebarGroups]);

  const adminSections = useMemo(
    () => [
      {
        title: 'Home',
        items: [
          {
            icon: UserCog,
            label: 'Admin Management',
            subItems: [
              { label: 'Admins', path: '/taxi/admin/management/admins', permission: 'subadmins.manage' },
            ],
          },
          { icon: Home, label: 'Dashboard', path: '/taxi/admin/dashboard', permission: 'dashboard.view' },
          { icon: IndianRupee, label: 'Admin Earnings', path: '/taxi/admin/earnings', permission: 'earnings.view' },
          { icon: MessageCircle, label: 'Chat', path: '/taxi/admin/chat', permission: 'chat.view' },
          {
            icon: TrendingUp,
            label: 'Promotions Management',
            subItems: [
              { label: 'Promo Code', path: '/taxi/admin/promotions/promo-codes', permission: 'promotions.view' },
              { label: 'Push Notifications', path: '/taxi/admin/promotions/send-notification', permission: 'promotions.view' },
              //{ label: 'Banner Image', path: '/taxi/admin/promotions/banner-image', permission: 'promotions.view' },
            ],
          },
          {
            icon: IndianRupee,
            label: 'Price Management',
            subItems: [
              { label: 'Service Location', path: '/taxi/admin/pricing/service-location', permission: 'service_locations.view' },
              { label: 'Zone', path: '/taxi/admin/pricing/zone', permission: 'zones.view' },
              { label: 'Airport', path: '/taxi/admin/pricing/airport', permission: 'airports.view' },
              { label: 'App Modules', path: '/taxi/admin/pricing/app-modules', permission: 'settings.view' },
              { label: 'Vehicle Type', path: '/taxi/admin/pricing/vehicle-type', permission: 'vehicle_types.view' },
              { label: 'Rental Package Types', path: '/taxi/admin/pricing/rental-packages', permission: 'rental.view' },
              { label: 'Package Pricing', path: '/taxi/admin/pricing/package-pricing', permission: 'rental.view' },
              ...(RENTAL_ENABLED
                ? [
                    {
                      label: 'Rental',
                      subItems: [
                        { label: 'Service Stores', path: '/taxi/admin/pricing/service-stores', permission: 'service_stores.view' },
                        { label: 'Rental Vehicles', path: '/taxi/admin/pricing/rental-vehicles', permission: 'rental.view' },
                        { label: 'Track Vehicles', path: '/taxi/admin/pricing/rental-tracking', permission: 'rental.view' },
                        { label: 'Rental Requests', path: '/taxi/admin/pricing/rental-requests', permission: 'rental.view' },
                        { label: 'Rental Quote Requests', path: '/taxi/admin/pricing/rental-quotes', permission: 'rental.view' },
                      ],
                    },
                  ]
                : []),
              { label: 'Set Price', path: '/taxi/admin/pricing/set-price', permission: 'set_prices.view' },
              { label: 'Goods Types', path: '/taxi/admin/pricing/goods-types', permission: 'goods_types.view' },
            ],
          },
          {
            icon: Bus,
            label: 'Bus Service',
            subItems: [
              { label: 'All Buses', path: '/taxi/admin/bus-service', permission: 'bus_service.view' },
              { label: 'Pending Buses', path: '/taxi/admin/bus-service?status=pending_approval', permission: 'bus_service.view' },
              { label: 'Bus Commission', path: '/taxi/admin/bus-service/commission', permission: 'bus_service.view' },
              { label: 'Bus Bookings', path: '/taxi/admin/bus-service/bookings', permission: 'bus_service.view' },
            ],
          },
          ...(POOLING_ENABLED
            ? [
                {
                  icon: Share2,
                  label: 'Car Pooling',
                  subItems: [
                    { label: 'Pooling Vehicles', path: '/taxi/admin/pooling/vehicles', permission: 'pooling.view' },
                    { label: 'Routes & Stops', path: '/taxi/admin/pooling/routes', permission: 'pooling.view' },
                    { label: 'Pooling Bookings', path: '/taxi/admin/pooling/bookings', permission: 'pooling.view' },
                  ],
                },
              ]
            : []),
          {
            icon: MapPin,
            label: 'Geofencing',
            subItems: [
              { label: 'Heat Map', path: '/taxi/admin/geo/heatmap', permission: 'geofencing.view' },
              { label: "God's Eye", path: '/taxi/admin/geo/gods-eye', permission: 'geofencing.view' },
              { label: 'Peak Zone', path: '/taxi/admin/geo/peak-zone', permission: 'geofencing.view' },
            ],
          },
          { icon: Car, label: 'Trip Requests', path: '/taxi/admin/trips', permission: 'trips.view' },
          { icon: Car, label: 'Outstation Rides', path: '/taxi/admin/outstation-rides', permission: 'trips.view' },
          { icon: Ban, label: 'Cancellation Analytics', path: '/taxi/admin/cancellation-analytics', permission: 'cancellation_analytics.view' },
          { icon: Package, label: 'Delivery Requests', path: '/taxi/admin/deliveries', permission: 'deliveries.view' },
          { icon: Clock, label: 'Ongoing Requests', path: '/taxi/admin/ongoing', permission: 'ongoing.view' },
        ],
      },
      {
        title: 'Users',
        items: [
          {
            icon: Users,
            label: 'Customer Management',
            subItems: [
              { label: 'User List', path: '/taxi/admin/users', permission: 'users.view' },
              { label: 'Subscription Management', path: '/taxi/admin/users/subscriptions', permission: 'users.view' },
              { label: 'Delete Request Users', path: '/taxi/admin/users/delete-requests', permission: 'users.view' },
              { label: 'User Bulk Upload', path: '/taxi/admin/users/bulk-upload', permission: 'users.view' },
            ],
          },
          { icon: Wallet, label: 'Wallet Payment', path: '/taxi/admin/wallet/payment', permission: 'wallet.view' },
          {
            icon: Car,
            label: 'Driver Management',
            subItems: [
              { label: 'Pending Drivers', path: '/taxi/admin/drivers/pending', permission: 'drivers.view' },
              { label: 'Approved Drivers', path: '/taxi/admin/drivers', permission: 'drivers.view' },
              { label: 'Active Drivers', path: '/taxi/admin/drivers/active', permission: 'drivers.view' },
              { label: 'Subscription', path: '/taxi/admin/drivers/subscription', permission: 'drivers.view' },
              { label: 'Drivers Ratings', path: '/taxi/admin/drivers/ratings', permission: 'drivers.view' },
              {
                label: 'Driver Wallet',
                subItems: [
                  { label: 'Withdrawal Requests', path: '/taxi/admin/drivers/wallet/withdrawals', permission: 'wallet.view' },
                  { label: 'Negative Balance Drivers', path: '/taxi/admin/drivers/wallet/negative', permission: 'wallet.view' },
                ],
              },
              { label: 'Delete Request Drivers', path: '/taxi/admin/drivers/delete-requests', permission: 'drivers.view' },
              { label: 'Driver Needed Documents', path: '/taxi/admin/drivers/documents', permission: 'drivers.view' },
              { label: 'Driver Bulk Upload', path: '/taxi/admin/drivers/bulk-upload', permission: 'drivers.view' },
              { label: 'Payment Methods', path: '/taxi/admin/drivers/payment-methods', permission: 'wallet.view' },
            ],
          },
          {
            icon: Share2,
            label: 'Referral Management',
            subItems: [
              { label: 'Referral Dashboard', path: '/taxi/admin/referrals/dashboard', permission: 'referrals.view' },
              { label: 'User Referral Settings', path: '/taxi/admin/referrals/user-settings', permission: 'referrals.view' },
              { label: 'Driver Referral Settings', path: '/taxi/admin/referrals/driver-settings', permission: 'referrals.view' },
              { label: 'Referral Translation', path: '/taxi/admin/referrals/translation', permission: 'referrals.view' },
            ],
          },
          { icon: Briefcase, label: 'Owner Management', path: '/taxi/admin/owners/dashboard', permission: 'owners.view' },
          {
            icon: FileText,
            label: 'Report',
            subItems: [
              { label: 'User Report', path: '/taxi/admin/reports/user', permission: 'reports.view' },
              { label: 'Driver Report', path: '/taxi/admin/reports/driver', permission: 'reports.view' },
              { label: 'Driver Duty Report', path: '/taxi/admin/reports/driver-duty', permission: 'reports.view' },
              { label: 'Owner Report', path: '/taxi/admin/reports/owner', permission: 'reports.view' },
              { label: 'Finance Report', path: '/taxi/admin/reports/finance', permission: 'reports.view' },
              { label: 'Tax Report', path: '/taxi/admin/reports/tax', permission: 'reports.view' },
              { label: 'Fleet Finance Report', path: '/taxi/admin/reports/fleet-finance', permission: 'reports.view' },
            ],
          },
          {
            icon: ShieldCheck,
            label: 'Support Management',
            subItems: [
              { label: 'Ticket Title', path: '/taxi/admin/support/ticket-title', permission: 'support.view' },
              { label: 'Support Tickets', path: '/taxi/admin/support/tickets', permission: 'support.view' },
            ],
          },
        ],
      },
      {
        title: 'Masters',
        items: [
          { icon: Globe, label: 'Language', path: '/taxi/admin/masters/languages', permission: 'settings.view' },
          // { icon: Star, label: 'Preferences', path: '/taxi/admin/masters/preferences' },
          // { icon: ShieldCheck, label: 'Roles', path: '/taxi/admin/masters/roles' },
        ],
      },
      {
        title: 'Settings',
        items: [
          {
            icon: Settings,
            label: 'Business Settings',
            permission: 'settings.view',
            subItems: [
              { label: 'Transport Ride Settings', path: '/taxi/admin/settings/business/transport-ride', permission: 'settings.view' },
              { label: 'Bid Ride Settings', path: '/taxi/admin/settings/business/bid-ride', permission: 'settings.view' },
              { label: 'GST Settings', path: '/taxi/admin/settings/app/gst', permission: 'settings.view' },
            ],
          },
          // {
          //   icon: PlusCircle,
          //   label: 'Addons',
          //   subItems: [{ label: 'Dispatcher Addons', path: '/taxi/admin/settings/addons/dispatcher' }],
          // },
        ],
      },
    ],
    []
  );

  const ownerSections = useMemo(
    () => [
      {
        title: 'Owner Mode',
        items: [
          {
            icon: Briefcase,
            label: 'Owner Management',
            subItems: [
              { label: 'Owner Dashboard', path: '/taxi/admin/owners/dashboard', permission: 'owners.view' },
              { label: 'Pending Owners', path: '/taxi/admin/owners/pending', permission: 'owners.view' },
              { label: 'Manage Owners', path: '/taxi/admin/owners', permission: 'owners.view' },
              {
                label: 'Owner Wallet',
                subItems: [
                  { label: 'Payout Settings', path: '/taxi/admin/owners/payout-settings', permission: 'wallet.view' },
                  { label: 'Withdrawal Requests', path: '/taxi/admin/owners/wallet/withdrawals', permission: 'wallet.view' },
                ],
              },
              {
                label: 'Fleet Management',
                subItems: [
                  { label: 'Fleet Drivers', path: '/taxi/admin/fleet/drivers', permission: 'owners.view' },
                  { label: 'Pending Fleet Drivers', path: '/taxi/admin/fleet/blocked', permission: 'owners.view' },
                  { label: 'Fleet Needed Document', path: '/taxi/admin/fleet/documents', permission: 'owners.view' },
                  { label: 'Manage Fleet', path: '/taxi/admin/fleet/manage', permission: 'owners.view' },
                ],
              },
              { label: 'Owner Needed Document', path: '/taxi/admin/owners/documents', permission: 'owners.view' },
              { label: 'Deleted Owners', path: '/taxi/admin/owners/deleted', permission: 'owners.view' },
              { label: 'Bookings', path: '/taxi/admin/owners/bookings', permission: 'owners.view' },
            ],
          },
        ],
      },
    ],
    []
  );

  const isOwnerRoute = location.pathname.startsWith('/taxi/admin/owners') || location.pathname.startsWith('/taxi/admin/fleet');
  const isAdminChatRoute = pathMatches(location.pathname, '/taxi/admin/chat');
  const mode = (!isSubadmin && isOwnerRoute) ? OWNER_MODE : ADMIN_MODE;
  const sidebarSections = useMemo(
    () => filterSidebarSectionsByAccess(mode === OWNER_MODE ? ownerSections : adminSections, adminProfile),
    [adminProfile, adminSections, mode, ownerSections],
  );

  const handleModeChange = useCallback(
    (newMode) => {
      if (newMode === OWNER_MODE) {
        const filteredOwner = filterSidebarSectionsByAccess(ownerSections, adminProfile);
        const firstOwnerPath = findFirstAvailablePath(filteredOwner) || '/taxi/admin/owners/dashboard';
        navigate(firstOwnerPath);
      } else {
        const filteredAdmin = filterSidebarSectionsByAccess(adminSections, adminProfile);
        const firstAdminPath = findFirstAvailablePath(filteredAdmin) || '/taxi/admin/dashboard';
        navigate(firstAdminPath);
      }
    },
    [adminProfile, adminSections, ownerSections, navigate],
  );

  // Auto-redirect if subadmin accesses an unauthorized route or root /taxi/admin without dashboard permission
  useEffect(() => {
    if (!adminProfile || Object.keys(adminProfile).length === 0) return;

    const isSub = !isTaxiSuperAdminLike(adminProfile);
    if (!isSub) return;

    const allItems = flattenItems(adminSections);
    const findRequiredPermission = (items) => {
      for (const item of items) {
        if (item.path && pathMatches(location.pathname, item.path)) {
          return item.permission;
        }
        if (item.subItems) {
          const found = findRequiredPermission(item.subItems);
          if (found) return found;
        }
      }
      return null;
    };

    const requiredPermission = findRequiredPermission(allItems);
    const isRootAdminPath = location.pathname === '/taxi/admin' || location.pathname === '/taxi/admin/' || location.pathname === '/taxi/admin/dashboard';

    const lacksPermission = requiredPermission ? !hasAdminPermission(adminProfile, requiredPermission) : false;
    const lacksDashboard = isRootAdminPath && !hasAdminPermission(adminProfile, 'dashboard.view');

    if (lacksDashboard || lacksPermission) {
      const firstAvailable = findFirstAvailablePath(sidebarSections);
      if (firstAvailable && firstAvailable !== location.pathname) {
        navigate(firstAvailable, { replace: true });
      }
    }
  }, [adminProfile, adminSections, location.pathname, navigate, sidebarSections]);
  useEffect(() => {
    let active = true;
    const fetchSupportStats = async () => {
      try {
        const response = await adminSupportService.getTicketStats();
        if (!active) return;
        setSupportPendingCount(Number(response?.data?.pendingTickets || 0));
      } catch (_) {}
    };
    fetchSupportStats();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') fetchSupportStats();
    }, 30000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  const unreadCountsByPath = useMemo(() => {
    const counts = {
      '/taxi/admin/chat': chatUnreadCount,
      '/taxi/admin/support/tickets': supportPendingCount,
    };

    for (const item of registrationNotifications) {
      const role = String(item.role || item.type || '').toLowerCase();
      let path = '';
      if (role === 'driver') path = '/taxi/admin/drivers/pending';
      else if (role === 'owner') path = '/taxi/admin/owners/pending';
      else if (role === 'bus_driver') path = '/taxi/admin/bus-service/managers';
      else if (role === 'bus_pending' || role === 'bus_service') path = '/taxi/admin/bus-service?status=pending_approval';
      else if (role === 'refund') path = '/taxi/admin/drivers/wallet/withdrawals';
      else if (role === 'restaurant') path = '/food/admin/restaurants';
      else if (role === 'delivery_partner') path = '/food/admin/delivery-partners';

      if (path) {
        counts[path] = (counts[path] || 0) + 1;
      }
    }

    return counts;
  }, [chatUnreadCount, registrationNotifications, supportPendingCount]);
  useEffect(() => {
    const activeKeys = [];
    const traverse = (items, parentKey) => {
      items.forEach((item) => {
        if (item.subItems) {
          const currentKey = parentKey ? `${parentKey}:${item.label}` : item.label;
          if (hasActiveChild(location.pathname, item.subItems)) {
            activeKeys.push(currentKey);
          }
          traverse(item.subItems, currentKey);
        }
      });
    };

    sidebarSections.forEach((section) => {
      traverse(section.items, section.title);
    });

    if (activeKeys.length > 0) {
      setExpandedSidebarGroups((current) => {
        const next = [...current];
        let changed = false;
        activeKeys.forEach((key) => {
          if (!next.includes(key)) {
            next.push(key);
            changed = true;
          }
        });
        return changed ? next : current;
      });
    }
  }, [location.pathname, sidebarSections]);

  const pageTitle = resolvePageTitle(location.pathname, sidebarSections, appName);
  const searchEntries = useMemo(() => flattenSearchEntries(flattenItems(sidebarSections)), [sidebarSections]);
  const filteredSearchEntries = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    if (!query) {
      return searchEntries.slice(0, 10);
    }

    return searchEntries
      .filter((entry) => entry.keywords.includes(query) || entry.path.toLowerCase().includes(query))
      .slice(0, 14);
  }, [searchEntries, searchTerm]);

  const pagedBookings = useMemo(() => {
    const total = visibleBookingsFeed.length;
    const lastPage = Math.max(1, Math.ceil(total / NOTIFICATION_PAGE_SIZE));
    const currentPage = Math.min(bookingPage, lastPage);
    const start = (currentPage - 1) * NOTIFICATION_PAGE_SIZE;

    return {
      results: visibleBookingsFeed.slice(start, start + NOTIFICATION_PAGE_SIZE),
      paginator: {
        current_page: currentPage,
        last_page: lastPage,
        total,
      },
    };
  }, [bookingPage, visibleBookingsFeed]);

  const activeNotificationMeta =
    notificationTab === 'ride_requests'
      ? rideRequestFeed.paginator
      : notificationTab === 'bookings'
        ? pagedBookings.paginator
        : notificationTab === 'registrations'
          ? { current_page: 1, last_page: 1, total: registrationNotifications.length }
          : { current_page: 1, last_page: 1, total: chatNotifications.length };

  const totalNotificationItems =
    Math.max(0, Number(rideRequestFeed?.paginator?.total || 0) - dismissedRideRequestSet.size) +
    visibleBookingsFeed.length +
    registrationNotifications.length +
    visibleChatNotifications.length;

  const currentNotificationCount =
    notificationTab === 'ride_requests'
      ? visibleRideRequestResults.length
      : notificationTab === 'bookings'
        ? pagedBookings.results.length
        : notificationTab === 'registrations'
          ? registrationNotifications.length
          : visibleChatNotifications.length;

  const setMode = (nextMode) => {
    localStorage.setItem(MODE_STORAGE_KEY, nextMode);

    if (nextMode === OWNER_MODE && !isOwnerRoute) {
      navigate('/taxi/admin/owners/dashboard');
    }

    if (nextMode === ADMIN_MODE && isOwnerRoute) {
      navigate('/taxi/admin/dashboard');
    }
  };

  useEffect(() => {
    const handleDocumentClick = (event) => {
      if (!userMenuRef.current?.contains(event.target)) {
        setIsUserMenuOpen(false);
      }

      if (!notificationsMenuRef.current?.contains(event.target)) {
        setIsNotificationsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleDocumentClick);
    return () => {
      document.removeEventListener('mousedown', handleDocumentClick);
    };
  }, []);

  useEffect(() => {
    setIsSearchOpen(false);
    setSearchTerm('');
    setIsNotificationsOpen(false);
    setIsSidebarOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    const { token } = syncAdminSessionBridge();

    if (!token || mode !== ADMIN_MODE) {
      setChatUnreadCount(0);
      return undefined;
    }

    let active = true;

    const syncUnreadChats = async () => {
      try {
        const response = await getSupportConversations(token);
        const conversations = response?.data?.conversations || [];
        const unreadTotal = conversations.reduce(
          (sum, conversation) => sum + Math.max(0, Number(conversation?.unreadCount || 0)),
          0,
        );

        if (!active) {
          return;
        }

        if (isAdminChatRoute) {
          const unreadConversationKeys = conversations
            .filter((conversation) => Number(conversation?.unreadCount || 0) > 0)
            .map((conversation) => conversation.conversationKey)
            .filter(Boolean);

          if (unreadConversationKeys.length > 0) {
            await Promise.all(
              unreadConversationKeys.map((conversationKey) => markSupportMessagesRead(conversationKey, token)),
            );
          }

          if (!active) {
            return;
          }

          setChatNotifications([]);
          setChatUnreadCount(0);
          return;
        }

        setChatUnreadCount(unreadTotal);
      } catch (error) {
        if (!active) {
          return;
        }

        console.error('Failed to sync admin chat unread count:', error);
      }
    };

    syncUnreadChats();

    return () => {
      active = false;
    };
  }, [isAdminChatRoute, mode]);

  const fetchPendingRegistrationsAndRefunds = useCallback(async () => {
    try {
      const [pendingDriversRes, withdrawalsRes, busesRes] = await Promise.allSettled([
        adminService.getDrivers({ tab: 'pending', limit: 20 }),
        adminService.getDriverWithdrawalSummaries({ status: 'pending', limit: 20 }),
        adminService.listBusServices(),
      ]);

      const driversList =
        pendingDriversRes.status === 'fulfilled'
          ? pendingDriversRes.value?.data?.results || pendingDriversRes.value?.results || []
          : [];

      const withdrawalsList =
        withdrawalsRes.status === 'fulfilled'
          ? withdrawalsRes.value?.data?.results || withdrawalsRes.value?.results || []
          : [];

      const busesList =
        busesRes.status === 'fulfilled'
          ? busesRes.value?.data?.results || busesRes.value?.data?.data || busesRes.value?.results || busesRes.value?.data || (Array.isArray(busesRes.value) ? busesRes.value : [])
          : [];

      // Zone-scope: extract assigned service_location_ids / zone_ids from current adminProfile
      const isSubAdmin = !isTaxiSuperAdminLike(adminProfile);
      const assignedLocIds = isSubAdmin && Array.isArray(adminProfile?.service_location_ids)
        ? adminProfile.service_location_ids.map((loc) => String(loc?._id || loc?.id || loc)).filter(Boolean)
        : [];
      const assignedZoneIds = isSubAdmin && Array.isArray(adminProfile?.zone_ids)
        ? adminProfile.zone_ids.map((z) => String(z?._id || z?.id || z)).filter(Boolean)
        : [];
      const scopeActive = assignedLocIds.length > 0 || assignedZoneIds.length > 0;

      const isInScope = (item) => {
        if (!scopeActive) return true;
        const itemLocId = String(item?.service_location_id?._id || item?.service_location_id || item?.serviceLocationId || '');
        const itemZoneId = String(item?.zone_id?._id || item?.zone_id || item?.zoneId || '');
        const locMatch = !itemLocId || assignedLocIds.includes(itemLocId);
        const zoneMatch = !itemZoneId || assignedZoneIds.includes(itemZoneId);
        return locMatch || zoneMatch;
      };

      const mappedPendingDrivers = driversList
        .filter((d) => (String(d.status || '').toLowerCase() === 'pending' || !d.approve) && isInScope(d))
        .map((d) => ({
          id: `pending_driver:${d._id || d.id}`,
          title: 'Pending Driver Approval',
          name: d.name || d.driver_name || 'Driver',
          phone: d.phone || d.mobile || '',
          type: 'driver',
          role: 'driver',
          status: 'PENDING',
          createdAt: d.createdAt || new Date().toISOString(),
        }));

      const mappedWithdrawals = withdrawalsList
        .filter((w) => String(w.status || 'pending').toLowerCase() === 'pending' && isInScope(w))
        .map((w) => ({
          id: `pending_refund:${w._id || w.id || w.latest_request_id || Date.now()}`,
          title: `Pending Refund / Payout (₹${w.pending_amount || w.amount || 0})`,
          name: w.driver_name || w.name || 'Driver / Owner',
          phone: w.phone || w.mobile || '',
          type: 'refund',
          role: 'refund',
          status: 'PENDING',
          createdAt: w.latest_request_date || w.createdAt || new Date().toISOString(),
        }));

      const mappedPendingBuses = busesList
        .filter((b) => String(b.status || '').toLowerCase() === 'pending_approval' && isInScope(b))
        .map((b) => ({
          id: `pending_bus:${b._id || b.id}`,
          title: 'Pending Bus Service Approval',
          name: `${b.busName || 'Bus'} (${b.operatorName || 'Operator'})`,
          phone: b.driverPhone || '',
          type: 'bus_pending',
          role: 'bus_pending',
          status: 'PENDING',
          createdAt: b.createdAt || new Date().toISOString(),
        }));

      setRegistrationNotifications((prev) => {
        const socketOnlyItems = prev.filter(
          (p) => !p.id.startsWith('pending_driver:') && !p.id.startsWith('pending_refund:') && !p.id.startsWith('pending_bus:')
        );
        return [...mappedPendingDrivers, ...mappedWithdrawals, ...mappedPendingBuses, ...socketOnlyItems].slice(0, 50);
      });
    } catch (err) {
      console.error('Failed to fetch pending drivers/refunds/buses:', err);
    }
  }, [adminProfile]);

  useEffect(() => {
    fetchPendingRegistrationsAndRefunds();
  }, [fetchPendingRegistrationsAndRefunds]);

  useEffect(() => {
    if (!isNotificationsOpen) return undefined;

    let isMounted = true;

    const fetchNotifications = async () => {
      setNotificationsLoading(true);

      try {
        if (notificationTab === 'ride_requests') {
          const response = await adminService.getRideRequests({
            page: rideRequestPage,
            limit: NOTIFICATION_PAGE_SIZE,
            tab: 'all',
            search: '',
            light: true,
          });

          if (!isMounted) return;

          setRideRequestFeed({
            results: response?.data?.results || response?.results || [],
            paginator: response?.data?.paginator || response?.paginator || { current_page: 1, last_page: 1, total: 0 },
          });
          return;
        }

        if (notificationTab === 'registrations') {
          await fetchPendingRegistrationsAndRefunds();
          if (isMounted) {
            setNotificationsLoading(false);
          }
          return;
        }

        if (notificationTab === 'chats') {
          return;
        }

        const response = await adminService.getOwnerBookings();
        if (!isMounted) return;

        setBookingsFeed(response?.data?.results || response?.results || []);
      } catch (error) {
        console.error('Failed to load admin notifications:', error);

        if (!isMounted) return;

        if (notificationTab === 'ride_requests') {
          setRideRequestFeed({
            results: [],
            paginator: { current_page: 1, last_page: 1, total: 0 },
          });
        } else if (notificationTab === 'bookings') {
          setBookingsFeed([]);
        }
      } finally {
        if (isMounted) {
          setNotificationsLoading(false);
        }
      }
    };

    fetchNotifications();

    return () => {
      isMounted = false;
    };
  }, [bookingPage, fetchPendingRegistrationsAndRefunds, isNotificationsOpen, notificationTab, rideRequestPage]);

  useEffect(() => {
    if (!isSearchOpen) return undefined;

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setIsSearchOpen(false);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isSearchOpen]);

  useEffect(() => {
    const { token } = syncAdminSessionBridge();
    if (!token && !window.location.pathname.includes('/admin/login')) {
      navigate('/admin/login');
      return undefined;
    }

    if (!token) return undefined;

    socketService.connect({ role: 'admin', token });

    socketService.on('new_sos', (data) => {
      console.log('SOS ALERT RECEIVED:', data);
      alert(`SOS ALERT: Driver ${data.driver_name} is in trouble!`);
    });

    const handleRegistrationAlert = (data = {}) => {
      console.log('New registration notification alert:', data);

      // Zone-scope: subadmins only receive notifications for their assigned service locations / zones
      if (!isTaxiSuperAdminLike(adminProfile)) {
        const assignedLocIds = Array.isArray(adminProfile?.service_location_ids)
          ? adminProfile.service_location_ids.map((loc) => String(loc?._id || loc?.id || loc)).filter(Boolean)
          : [];
        const assignedZoneIds = Array.isArray(adminProfile?.zone_ids)
          ? adminProfile.zone_ids.map((z) => String(z?._id || z?.id || z)).filter(Boolean)
          : [];

        if (assignedLocIds.length > 0 || assignedZoneIds.length > 0) {
          const dataLocId = String(data?.service_location_id?._id || data?.service_location_id || '');
          const dataZoneId = String(data?.zone_id?._id || data?.zone_id || data?.zoneId || '');

          const locMatch = !dataLocId || assignedLocIds.includes(dataLocId);
          const zoneMatch = !dataZoneId || assignedZoneIds.includes(dataZoneId);

          if (!locMatch && !zoneMatch) {
            return; // out-of-scope registration, skip
          }
        }
      }

      const title = data.title || `New ${data.type || 'Account'} Registered`;
      const name = data.name || data.fullName || 'New Account';
      const phone = data.phone || data.mobile || '';

      toast(`🆕 ${title}: ${name}${phone ? ` (${phone})` : ''}`, {
        duration: 5000,
        className: 'font-bold text-[13px] rounded-2xl shadow-xl border border-emerald-100 bg-white text-slate-900',
      });

      setRegistrationNotifications((prev) => {
        const item = {
          id: `reg:${data.id || Date.now()}`,
          title,
          name,
          phone,
          type: data.type || 'user',
          role: data.role || data.type || 'user',
          createdAt: data.createdAt || new Date().toISOString(),
        };
        const next = [item, ...prev.filter((p) => p.id !== item.id)].slice(0, 50);
        return next;
      });
    };

    socketService.on('new_registration_alert', handleRegistrationAlert);
    socketService.on('new_driver_registration', handleRegistrationAlert);

    const handleSupportChatNotification = (payload = {}) => {
      const senderRole = String(payload.senderRole || payload.sender?.role || '').toLowerCase();
      const receiverRole = String(payload.receiverRole || payload.receiver?.role || '').toLowerCase();
      const messageBody = String(payload.message || payload.body || '').trim();

      if (!messageBody || senderRole === 'admin' || receiverRole !== 'admin') {
        return;
      }

      if (isAdminChatRoute) {
        if (payload.conversationKey) {
          markSupportMessagesRead(payload.conversationKey, token).catch((error) => {
            console.error('Failed to mark live admin chat message as read:', error);
          });
        }

        setChatNotifications([]);
        setChatUnreadCount(0);
        return;
      }

      const senderName =
        String(payload.sender?.name || '').trim() ||
        (senderRole === 'driver' ? 'Driver' : senderRole === 'user' ? 'User' : 'Support contact');

      const nextItem = {
        id: `support-chat:${payload.id || payload._id || payload.conversationKey || `${Date.now()}-${messageBody}`}`,
        title: `${senderName} sent a new chat`,
        body: messageBody,
        senderRole: senderRole || 'user',
        createdAt: payload.createdAt || new Date().toISOString(),
      };

      let wasAdded = false;

      setChatNotifications((current) => {
        const next = dedupeAdminChatNotifications([nextItem, ...current]).slice(0, 25);
        wasAdded = next.some((item) => item.id === nextItem.id) && !current.some((item) => item.id === nextItem.id);
        return next;
      });

      if (wasAdded) {
        setChatUnreadCount((current) => current + 1);
        toast(nextItem.body, {
          duration: 4500,
          className: 'font-bold text-[13px] rounded-2xl shadow-xl border border-sky-50 bg-white',
        });
      }
    };

    socketService.on('chat:message', handleSupportChatNotification);

    return () => {
      socketService.off('new_sos');
      socketService.off('new_registration_alert', handleRegistrationAlert);
      socketService.off('new_driver_registration', handleRegistrationAlert);
      socketService.off('chat:message', handleSupportChatNotification);
    };
  }, [isAdminChatRoute, navigate, adminProfile]);

  const handleLogout = () => {
    socketService.disconnect();
    clearUnifiedAdminSession();
    setIsUserMenuOpen(false);
    navigate('/admin/login');
  };

  return (
    <div className="flex h-[100dvh] overflow-hidden bg-neutral-200 font-sans text-gray-900">
      {isSidebarOpen && (
        <div
          className="fixed inset-0 z-[55] bg-gray-900/50 lg:hidden"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}

      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-[60] flex h-[100dvh] max-w-[85vw] shrink-0 flex-col overflow-hidden transition-all duration-300 bg-neutral-950 border-r border-neutral-800/60 lg:relative lg:z-50 lg:max-w-none",
          isCollapsed ? 'w-20' : 'w-72',
          isSidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        )}
      >
        <div className="flex h-full flex-col">
          <div className="group/sidebar-head relative mb-4 flex h-24 items-center border-b border-white/5 px-6">
            <div className="flex items-center gap-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-white/5 bg-white/5 p-1 transition-all group-hover/sidebar-head:scale-105">
                <img src={quickSpicyLogo} alt="Eqosy" className="h-10 w-10 object-contain" />
              </div>
              {!isCollapsed && (
                <div className="flex flex-col">
                  <h3 className="text-[15px] font-extrabold leading-tight text-white tracking-tight">
                    Eqosy Admin
                  </h3>
                  <div className="mt-1 flex items-center gap-1.5">
                    <div className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse shadow-[0_0_8px_rgba(16,185,129,0.5)]" />
                    <span className="text-[11px] font-bold uppercase tracking-widest text-slate-400">
                      {isSubadmin ? (adminProfile.role || 'Sub Admin') : 'System Admin'}
                    </span>
                  </div>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => setCollapsed((current) => !current)}
              className="absolute -right-3 top-9 z-[60] hidden h-7 w-7 items-center justify-center rounded-full border border-neutral-800 bg-neutral-900 text-neutral-300 shadow-lg ring-4 ring-neutral-950 transition-all hover:bg-white hover:text-black hover:scale-110 active:scale-90 lg:flex group/collapse"
            >
              {isCollapsed ? (
                <ChevronRight size={12} strokeWidth={3.5} className="transition-transform group-hover/collapse:translate-x-0.5" />
              ) : (
                <ChevronLeft size={12} strokeWidth={3.5} className="transition-transform group-hover/collapse:-translate-x-0.5" />
              )}
            </button>
          </div>

          {!isCollapsed && (
            <div className="px-6 mb-3">
              <h2 className="text-sm font-semibold text-neutral-300 uppercase tracking-wider text-left">
                Admin Panel
              </h2>
            </div>
          )}

          {!isSubadmin && (
            <div className="px-4 mb-4 lg:hidden">
              <ModeSwitcher mode={mode} setMode={handleModeChange} />
            </div>
          )}

          {/* Module Switcher Tabs */}
          {!isCollapsed && (showFoodTab || showTaxiTab) && (
            <div className="px-4 mb-4">
              <div className="flex p-1 bg-neutral-900/60 backdrop-blur-sm rounded-xl border border-white/5 shadow-inner">
                {showFoodTab && (
                  <button
                    type="button"
                    onClick={() => switchAdminModule(FOOD_ADMIN_HOME)}
                    onMouseEnter={prefetchFoodAdmin}
                    onFocus={prefetchFoodAdmin}
                    className={cn(
                      "flex-1 flex items-center justify-center gap-2 py-2 text-xs font-bold rounded-lg transition-all duration-300",
                      "text-neutral-400 hover:text-neutral-200 hover:bg-white/5"
                    )}
                  >
                    <UtensilsCrossed className="w-3.5 h-3.5 text-neutral-500" />
                    Food
                  </button>
                )}
                {showTaxiTab && (
                  <button
                    type="button"
                    onClick={() => switchAdminModule(TAXI_ADMIN_HOME)}
                    className={cn(
                      "flex-1 flex items-center justify-center gap-2 py-2 text-xs font-bold rounded-lg transition-all duration-300",
                      "bg-white text-black shadow-[0_4px_12px_rgba(255,255,255,0.15)] scale-[1.02]"
                    )}
                  >
                    <Truck className="w-3.5 h-3.5 text-black" />
                    Taxi
                  </button>
                )}
                {!isSubadmin && (
                <button
                  type="button"
                  onClick={() => switchAdminModule(GLOBAL_ADMIN_HOME)}
                  onMouseEnter={prefetchGlobalAdmin}
                  onFocus={prefetchGlobalAdmin}
                  className={cn(
                    "flex-1 flex items-center justify-center gap-2 py-2 text-xs font-bold rounded-lg transition-all duration-300",
                    "text-neutral-400 hover:text-neutral-200 hover:bg-white/5"
                  )}
                >
                  <Globe className="w-3.5 h-3.5 text-neutral-500" />
                  Global
                </button>
                )}
              </div>
            </div>
          )}

          <nav className="no-scrollbar mt-0 flex-1 space-y-8 overflow-y-auto px-4 pb-12 scroll-smooth">
            {sidebarSections.map((section) => (
              <div key={section.title} className="space-y-1">
                {!isCollapsed && (
                  <div className="px-4 mb-4 flex items-center gap-2">
                    <div className="h-3 w-1 rounded-full bg-white" />
                    <span className="text-[12px] font-black uppercase tracking-widest text-white/90">
                      {section.title}
                    </span>
                  </div>
                )}
                {section.items.map((item) =>
                  item.subItems ? (
                    <SidebarGroup
                      key={item.label}
                      {...item}
                      forceOpen={mode === OWNER_MODE}
                      isCollapsed={isCollapsed}
                      pathname={location.pathname}
                      groupKey={`${section.title}:${item.label}`}
                      expandedGroups={expandedSidebarGroups}
                      setExpandedGroups={setExpandedSidebarGroups}
                      sidebarTextColor={sidebarTextColor}
                      unreadCountsByPath={unreadCountsByPath}
                    />
                  ) : (
                    <SidebarItem
                      key={item.path}
                      {...item}
                      isCollapsed={isCollapsed}
                      sidebarTextColor={sidebarTextColor}
                      unreadCount={getSidebarItemCount(item, unreadCountsByPath)}
                    />
                  )
                )}
              </div>
            ))}
          </nav>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-neutral-100">
        <header className="sticky top-0 z-40 flex h-16 shrink-0 items-center justify-between gap-2 border-b border-neutral-200 bg-white px-3 shadow-sm lg:px-6">
          <div className="flex min-w-0 items-center gap-2 lg:gap-3">
            <button
              type="button"
              onClick={() => {
                setCollapsed(false);
                setIsSidebarOpen(true);
              }}
              className="rounded-lg p-2 text-neutral-700 hover:bg-neutral-100 lg:hidden"
              aria-label="Open menu"
            >
              <Menu size={20} />
            </button>
            <div className="hidden h-6 w-1 rounded-full bg-amber-600 sm:block" />
            <h2 className="truncate text-[15px] font-bold tracking-tight text-neutral-800">{pageTitle}</h2>
          </div>

          <div className="flex shrink-0 items-center gap-1 lg:gap-3">
            <LanguageButton />
            {!isSubadmin && (
              <div className="hidden lg:block">
                <ModeSwitcher mode={mode} setMode={handleModeChange} />
              </div>
            )}

            <div className="flex items-center gap-1 border-gray-100 leading-none lg:mr-1 lg:border-r lg:pr-4">
              <button
                type="button"
                onClick={() => setIsSearchOpen((current) => !current)}
                className="rounded-lg p-2 text-neutral-400 transition-all hover:bg-neutral-50 hover:text-amber-600"
              >
                <Search size={18} />
              </button>

              <div ref={notificationsMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setIsNotificationsOpen((current) => !current)}
                  className="relative rounded-lg p-2 text-neutral-400 transition-all hover:bg-neutral-50 hover:text-amber-600"
                >
                  <Bell size={18} />
                  {totalNotificationItems > 0 ? (
                    <span className="absolute right-1.5 top-1.5 inline-flex h-2.5 w-2.5 rounded-full bg-rose-500 ring-2 ring-white" />
                  ) : null}
                </button>

                <div
                  className={`fixed left-2 right-2 top-16 z-50 overflow-hidden sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[360px] rounded-[24px] border border-slate-100 bg-white shadow-2xl transition-all ${
                    isNotificationsOpen ? 'pointer-events-auto scale-100 opacity-100' : 'pointer-events-none scale-95 opacity-0'
                  }`}
                >
                  <div className="border-b border-slate-100 px-4 py-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-extrabold text-slate-900">Notifications</p>
                        <p className="mt-1 text-[11px] font-semibold text-slate-500">
                          Latest bookings, ride requests, and support chats
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {currentNotificationCount > 0 ? (
                          <button
                            type="button"
                            onClick={dismissCurrentNotifications}
                            className="rounded-full border border-slate-200 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-500 transition-all hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                          >
                            Clear
                          </button>
                        ) : null}
                        <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-700">
                          {totalNotificationItems}
                        </span>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-4 gap-1 rounded-2xl bg-slate-50 p-1">
                      <button
                        type="button"
                        onClick={() => {
                          setNotificationTab('ride_requests');
                          setRideRequestPage(1);
                        }}
                        className={`rounded-xl px-2 py-2 text-[10px] font-bold transition-all ${
                          notificationTab === 'ride_requests'
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-500 hover:text-slate-900'
                        }`}
                      >
                        Trips
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNotificationTab('bookings');
                          setBookingPage(1);
                        }}
                        className={`rounded-xl px-2 py-2 text-[10px] font-bold transition-all ${
                          notificationTab === 'bookings'
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-500 hover:text-slate-900'
                        }`}
                      >
                        Bookings
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNotificationTab('registrations');
                        }}
                        className={`rounded-xl px-2 py-2 text-[10px] font-bold transition-all ${
                          notificationTab === 'registrations'
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-500 hover:text-slate-900'
                        }`}
                      >
                        Accounts ({registrationNotifications.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNotificationTab('chats');
                        }}
                        className={`rounded-xl px-2 py-2 text-[10px] font-bold transition-all ${
                          notificationTab === 'chats'
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-500 hover:text-slate-900'
                        }`}
                      >
                        Chats
                      </button>
                    </div>
                  </div>

                  <div className="max-h-[420px] overflow-y-auto p-3">
                    {notificationsLoading && !(notificationTab === 'ride_requests' && rideRequestFeed.results.length > 0) ? (
                      <div className="flex items-center justify-center px-4 py-12 text-sm font-semibold text-slate-500">
                        Loading notifications...
                      </div>
                    ) : notificationTab === 'ride_requests' ? (
                      visibleRideRequestResults.length === 0 ? (
                        <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-8 text-center">
                          <p className="text-sm font-bold text-slate-900">No ride requests found</p>
                          <p className="mt-1 text-xs font-semibold text-slate-500">New ride requests will show up here.</p>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {visibleRideRequestResults.map((item) => (
                            <button
                              key={item.id || item.requestId}
                              type="button"
                              onClick={() => {
                                navigate('/taxi/admin/chat');
                                setIsNotificationsOpen(false);
                              }}
                              className="relative w-full rounded-2xl border border-slate-100 bg-white px-4 py-3 text-left transition-all hover:border-indigo-200 hover:bg-indigo-50/40"
                            >
                              <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-bold text-slate-900">
                                    {item.requestId} · {item.userName}
                                  </p>
                                  <p className="mt-1 truncate text-xs font-semibold text-slate-500">
                                    Pickup: {formatAdminNotificationLocation(item.pickupLabel, 'Pickup location set')}
                                  </p>
                                </div>
                                <span className="shrink-0 rounded-full bg-amber-50 px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-amber-700">
                                  {item.tripStatus || 'Upcoming'}
                                </span>
                              </div>
                            <div className="mt-2 flex items-center justify-between gap-3 text-[11px] font-semibold text-slate-400">
                              <span>
                                Destination: {formatAdminNotificationLocation(item.dropLabel, 'Destination set')}
                              </span>
                              <span>{formatRelativeAdminTime(item.date)}</span>
                            </div>
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                dismissNotification('ride_requests', item);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  dismissNotification('ride_requests', item);
                                }
                              }}
                              className="absolute right-3 top-3 inline-flex rounded-lg p-1.5 text-slate-400 transition-all hover:bg-rose-50 hover:text-rose-600"
                              aria-label="Delete notification"
                            >
                              <Trash2 size={14} />
                            </span>
                          </button>
                          ))}
                        </div>
                      )
                    ) : notificationTab === 'bookings' ? pagedBookings.results.length === 0 ? (
                      <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-8 text-center">
                        <p className="text-sm font-bold text-slate-900">No bookings found</p>
                        <p className="mt-1 text-xs font-semibold text-slate-500">Recent bookings will show up here.</p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {pagedBookings.results.map((item) => (
                          <button
                            key={item._id || item.id || item.booking_reference}
                            type="button"
                            onClick={() => {
                              navigate('/taxi/admin/owners/bookings');
                              setIsNotificationsOpen(false);
                            }}
                            className="relative w-full rounded-2xl border border-slate-100 bg-white px-4 py-3 text-left transition-all hover:border-indigo-200 hover:bg-indigo-50/40"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <p className="truncate text-sm font-bold text-slate-900">
                                  {item.booking_reference || 'Booking'} · {item.customer_name || 'Customer'}
                                </p>
                                <p className="mt-1 truncate text-xs font-semibold text-slate-500">
                                  {item.pickup_location || 'Pickup'} to {item.dropoff_location || 'Drop'}
                                </p>
                              </div>
                              <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-emerald-700">
                                {item.booking_status || 'Pending'}
                              </span>
                            </div>
                            <div className="mt-2 flex items-center justify-between gap-3 text-[11px] font-semibold text-slate-400">
                              <span>{item.owner_id?.name || item.owner_id?.company_name || 'Owner booking'}</span>
                              <span>{formatRelativeAdminTime(item.trip_date || item.createdAt)}</span>
                            </div>
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                dismissNotification('bookings', item);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  dismissNotification('bookings', item);
                                }
                              }}
                              className="absolute right-3 top-3 inline-flex rounded-lg p-1.5 text-slate-400 transition-all hover:bg-rose-50 hover:text-rose-600"
                              aria-label="Delete notification"
                            >
                              <Trash2 size={14} />
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : notificationTab === 'registrations' ? (
                      registrationNotifications.length === 0 ? (
                        <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-8 text-center">
                          <p className="text-sm font-bold text-slate-900">No new account signups</p>
                          <p className="mt-1 text-xs font-semibold text-slate-500">
                            New driver, owner, bus captain, restaurant, and user signups will show up here in real time.
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {registrationNotifications.map((item) => {
                            const role = String(item.role || item.type || '').toLowerCase();
                            const badgeColor =
                              role === 'refund'
                                ? 'bg-rose-50 text-rose-700 font-black border border-rose-200/80 shadow-xs'
                                : role === 'owner'
                                ? 'bg-indigo-50 text-indigo-700 font-bold'
                                : role === 'bus_driver'
                                ? 'bg-purple-50 text-purple-700 font-bold'
                                : role === 'driver'
                                ? 'bg-amber-50 text-amber-800 font-bold'
                                : role === 'restaurant'
                                ? 'bg-emerald-50 text-emerald-700 font-bold'
                                : role === 'delivery_partner'
                                ? 'bg-sky-50 text-sky-700 font-bold'
                                : 'bg-slate-100 text-slate-700 font-bold';

                            const targetPath =
                              role === 'refund'
                                ? '/taxi/admin/drivers/wallet/withdrawals'
                                : role === 'owner'
                                ? '/taxi/admin/owners'
                                : role === 'bus_driver'
                                ? '/taxi/admin/bus-service/managers'
                                : role === 'driver'
                                ? '/taxi/admin/drivers/pending'
                                : role === 'restaurant'
                                ? '/food/admin/restaurants'
                                : role === 'delivery_partner'
                                ? '/food/admin/delivery-partners'
                                : '/taxi/admin/users';

                            return (
                              <button
                                key={item.id}
                                type="button"
                                onClick={() => {
                                  navigate(targetPath);
                                  setIsNotificationsOpen(false);
                                }}
                                className="relative w-full rounded-2xl border border-slate-100 bg-white px-4 py-3 text-left transition-all hover:border-emerald-200 hover:bg-emerald-50/30"
                              >
                                <div className="flex items-start justify-between gap-3">
                                  <div className="min-w-0 space-y-0.5">
                                    <p className="truncate text-xs font-black text-slate-900">{item.title}</p>
                                    <p className="truncate text-xs font-semibold text-slate-700">{item.name}</p>
                                    {item.phone && (
                                      <p className="truncate text-[11px] font-semibold text-slate-400">📞 {item.phone}</p>
                                    )}
                                  </div>
                                  <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[9px] font-black uppercase tracking-wider ${badgeColor}`}>
                                    {role === 'refund' ? 'Refund Pending' : role.replace('_', ' ')}
                                  </span>
                                </div>
                                <div className="mt-2 flex items-center justify-between text-[10px] font-bold text-slate-400">
                                  <span className="text-emerald-600">Tap to inspect</span>
                                  <span>{formatRelativeAdminTime(item.createdAt)}</span>
                                </div>
                                <span
                                  role="button"
                                  tabIndex={0}
                                  onClick={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setRegistrationNotifications((prev) => prev.filter((p) => p.id !== item.id));
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter' || event.key === ' ') {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      setRegistrationNotifications((prev) => prev.filter((p) => p.id !== item.id));
                                    }
                                  }}
                                  className="absolute right-3 top-3 inline-flex rounded-lg p-1.5 text-slate-400 transition-all hover:bg-rose-50 hover:text-rose-600"
                                  aria-label="Delete notification"
                                >
                                  <Trash2 size={14} />
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )
                    ) : visibleChatNotifications.length === 0 ? (
                      <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-8 text-center">
                        <p className="text-sm font-bold text-slate-900">No new chats found</p>
                        <p className="mt-1 text-xs font-semibold text-slate-500">New user and driver support messages will show up here.</p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {visibleChatNotifications.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              navigate('/taxi/admin/chat');
                              setChatNotifications([]);
                              setIsNotificationsOpen(false);
                            }}
                            className="relative w-full rounded-2xl border border-slate-100 bg-white px-4 py-3 text-left transition-all hover:border-indigo-200 hover:bg-indigo-50/40"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <p className="truncate text-sm font-bold text-slate-900">{item.title}</p>
                                <p className="mt-1 truncate text-xs font-semibold text-slate-500">{item.body}</p>
                              </div>
                              <span className="shrink-0 rounded-full bg-sky-50 px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-sky-700">
                                {item.senderRole}
                              </span>
                            </div>
                            <div className="mt-2 flex items-center justify-end text-[11px] font-semibold text-slate-400">
                              <span>{formatRelativeAdminTime(item.createdAt)}</span>
                            </div>
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                dismissNotification('chats', item);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  dismissNotification('chats', item);
                                }
                              }}
                              className="absolute right-3 top-3 inline-flex rounded-lg p-1.5 text-slate-400 transition-all hover:bg-rose-50 hover:text-rose-600"
                              aria-label="Delete notification"
                            >
                              <Trash2 size={14} />
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-3">
                    <button
                      type="button"
                      disabled={(activeNotificationMeta?.current_page || 1) <= 1}
                      onClick={() => {
                        if (notificationTab === 'ride_requests') {
                          setRideRequestPage((current) => Math.max(1, current - 1));
                        } else {
                          setBookingPage((current) => Math.max(1, current - 1));
                        }
                      }}
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 transition-all hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Previous
                    </button>

                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-400">
                      Page {activeNotificationMeta?.current_page || 1} of {activeNotificationMeta?.last_page || 1}
                    </span>

                    <button
                      type="button"
                      disabled={(activeNotificationMeta?.current_page || 1) >= (activeNotificationMeta?.last_page || 1)}
                      onClick={() => {
                        if (notificationTab === 'ride_requests') {
                          setRideRequestPage((current) => current + 1);
                        } else {
                          setBookingPage((current) => current + 1);
                        }
                      }}
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 transition-all hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div ref={userMenuRef} className="relative">
              <button
                type="button"
                className="group flex cursor-pointer items-center gap-3 rounded-full border border-gray-100 bg-gray-50 p-1.5 transition-all hover:bg-gray-100 sm:px-3"
                onClick={() => setIsUserMenuOpen((current) => !current)}
              >
                <div className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-200 text-slate-500 transition-all group-hover:bg-primary group-hover:text-white">
                  <Users size={14} />
                </div>
                <div className="hidden text-left leading-tight sm:block">
                  <span className="block text-[11px] font-black text-gray-950">
                    {adminProfile?.name || 'Admin'}
                  </span>
                  <span className="block text-[9px] font-black uppercase tracking-[0.18em] text-slate-400">
                    {adminProfile?.admin_type === 'subadmin' ? adminProfile?.role || 'Subadmin' : 'Superadmin'}
                  </span>
                </div>
                <ChevronDown size={14} className="hidden text-gray-300 sm:block" />
              </button>

              <div
                className={`absolute right-0 top-full z-50 mt-2 w-48 rounded-2xl border border-gray-100 bg-white p-2 shadow-xl transition-all ${
                  isUserMenuOpen ? 'pointer-events-auto scale-100 opacity-100' : 'pointer-events-none scale-95 opacity-0'
                }`}
              >
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    handleLogout();
                  }}
                  className="flex w-full items-center gap-3 rounded-xl px-4 py-3 text-red-600 transition-all hover:bg-red-50"
                >
                  <LogOut size={16} />
                  <span className="text-[12px] font-bold">Logout Session</span>
                </button>
              </div>
            </div>
          </div>
        </header>

        {isSearchOpen && (
          <div
            className="fixed inset-0 z-[70] bg-slate-900/10 backdrop-blur-[1px]"
            onClick={() => setIsSearchOpen(false)}
          >
            <div className="mx-auto mt-20 w-full max-w-2xl px-4">
              <div
                className="overflow-hidden rounded-[28px] border border-slate-200 bg-white shadow-2xl"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="border-b border-slate-100 px-5 py-4">
                  <div className="flex items-center gap-3 rounded-2xl border border-neutral-200 bg-neutral-50 px-4 py-3">
                    <Search size={18} className="text-neutral-400" />
                    <input
                      autoFocus
                      type="text"
                      value={searchTerm}
                      onChange={(event) => setSearchTerm(event.target.value)}
                      placeholder="Search sidebar options..."
                      className="w-full bg-transparent text-sm font-semibold text-slate-900 outline-none placeholder:text-slate-400"
                    />
                    <button
                      type="button"
                      onClick={() => setIsSearchOpen(false)}
                      className="rounded-lg px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-slate-400 hover:bg-slate-200/70"
                    >
                      Close
                    </button>
                  </div>
                </div>

                <div className="max-h-[420px] overflow-y-auto p-3">
                  {filteredSearchEntries.length === 0 ? (
                    <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-8 text-center">
                      <p className="text-sm font-bold text-slate-900">No sidebar option found</p>
                      <p className="mt-1 text-xs font-semibold text-slate-500">Try searching for drivers, trips, pricing, reports, or settings.</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {filteredSearchEntries.map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => {
                            navigate(entry.path);
                            setIsSearchOpen(false);
                            setSearchTerm('');
                          }}
                          className="flex w-full items-center justify-between gap-4 rounded-2xl border border-slate-100 bg-white px-4 py-3 text-left transition-all hover:border-indigo-200 hover:bg-indigo-50/50"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-bold text-slate-900">{entry.label}</p>
                            <p className="mt-1 truncate text-[11px] font-semibold text-slate-500">
                              {[...entry.trail, entry.path].join(' • ')}
                            </p>
                          </div>
                          <ChevronRight size={16} className="shrink-0 text-slate-300" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        <main className="taxi-admin-main no-scrollbar flex-1 overflow-y-auto p-3 scroll-smooth lg:p-8">
          <style>{`
            @media (max-width: 767px) {
              .taxi-admin-main table { min-width: 640px; }
              .taxi-admin-main div:has(> table) { overflow-x: auto; }
              .taxi-admin-main > div > .flex.justify-between { flex-wrap: wrap; gap: 0.75rem; }
            }
          `}</style>
          <Suspense fallback={<AdminContentSkeleton />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  );
};

export default AdminLayout;
