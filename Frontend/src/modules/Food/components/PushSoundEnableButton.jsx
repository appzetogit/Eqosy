import { useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { BellRing, Volume2 } from "lucide-react";
import { Button } from "@food/components/ui/button";
import {
  enablePushNotificationSound,
  isPushSoundUnlockedInSession,
} from "@food/utils/firebaseMessaging";

// Inside the phone apps the page runs in a WebView, which rings without this prompt.
function isAppWebView() {
  if (typeof window === "undefined") return false;
  return (
    Boolean(window.__eqShell) ||
    Boolean(window.ReactNativeWebView) ||
    Boolean(window.flutter_inappwebview) ||
    /\bwv\b|WebView/i.test(navigator.userAgent || "")
  );
}

function isMobileDevice() {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;

  const userAgent = navigator.userAgent || "";
  const isMobileUserAgent = /Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i.test(userAgent);
  const isSmallViewport = window.matchMedia?.("(max-width: 768px)")?.matches;

  return Boolean(isMobileUserAgent || isSmallViewport || isAppWebView());
}

function isPartnerOrderRoute(pathname = "") {
  return (
    (pathname.startsWith("/food/restaurant") &&
      !pathname.startsWith("/food/restaurants") &&
      !pathname.includes("/login") &&
      !pathname.includes("/otp") &&
      !pathname.includes("/signup") &&
      !pathname.includes("/welcome")) ||
    (pathname.startsWith("/food/delivery") && !pathname.includes("/login") && !pathname.includes("/otp"))
  );
}

export default function PushSoundEnableButton() {
  const location = useLocation();
  const [sessionUnlocked, setSessionUnlocked] = useState(() => isPushSoundUnlockedInSession());
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isMobile, setIsMobile] = useState(() => isMobileDevice());
  const isAdminRoute = location.pathname.startsWith("/admin");
  const isPartnerRoute = isPartnerOrderRoute(location.pathname);

  const shouldShowPrompt = useMemo(() => {
    if (isAppWebView()) return false;
    if (isAdminRoute) return false;
    // On mobile browsers, show the sound/notification prompt on partner routes (restaurant/delivery)
    // because background/lockscreen rings require notification permission + a session tap to unlock audio.
    if (isMobile && !isPartnerRoute) return false;
    // Without the Notification API there is nothing to allow, so the tap alone must dismiss the prompt.
    if (permission === "denied" || permission === "unsupported") return !sessionUnlocked && isPartnerRoute;
    return permission !== "granted" || !sessionUnlocked;
  }, [sessionUnlocked, isAdminRoute, isMobile, isPartnerRoute, permission]);

  useEffect(() => {
    const syncState = () => {
      setSessionUnlocked(isPushSoundUnlockedInSession());
      setIsMobile(isMobileDevice());
      setPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
    };
    const handleBlocked = () => {
      setSessionUnlocked(false);
    };

    window.addEventListener("push-sound-enabled", syncState);
    window.addEventListener("push-sound-blocked", handleBlocked);
    window.addEventListener("resize", syncState);

    return () => {
      window.removeEventListener("push-sound-enabled", syncState);
      window.removeEventListener("push-sound-blocked", handleBlocked);
      window.removeEventListener("resize", syncState);
    };
  }, []);

  const handleEnable = async () => {
    setIsSubmitting(true);
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      const requestedPermission = await Notification.requestPermission().catch(() => Notification.permission);
      setPermission(requestedPermission);
    }

    const success = await enablePushNotificationSound();
    setSessionUnlocked(success || isPushSoundUnlockedInSession());
    setPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
    setIsSubmitting(false);
  };

  if (!shouldShowPrompt) return null;

  const needsNotifPerm = permission !== "granted" && permission !== "denied" && permission !== "unsupported";
  const title = needsNotifPerm ? "Enable order alerts & ring" : "Tap to enable order ring";
  const description = needsNotifPerm
    ? "Allow notifications & sound so new orders ring even when locked or in background."
    : "Tap once to unlock loud order ringtone in this browser session.";
  const buttonLabel = needsNotifPerm ? "Allow Ring & Alerts" : "Enable Ring Sound";

  return (
    <div className="fixed bottom-20 right-4 z-[100] max-w-[calc(100vw-2rem)] md:bottom-4">
      <div className="rounded-2xl border border-amber-200 bg-white/95 p-3 shadow-lg backdrop-blur">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-900">
          <BellRing className="h-4 w-4 text-amber-600" />
          {title}
        </div>
        <p className="mb-3 text-xs text-slate-600">
          {description}
        </p>
        <Button
          type="button"
          onClick={handleEnable}
          disabled={isSubmitting}
          className="h-9 w-full bg-slate-900 text-white hover:bg-slate-800"
        >
          <Volume2 className="mr-2 h-4 w-4" />
          {isSubmitting ? "Enabling..." : buttonLabel}
        </Button>
      </div>
    </div>
  );
}
