import { useEffect, useState } from "react";
import { getCachedSettings, loadBusinessSettings } from "@food/utils/businessSettings";
import userLogo from "@food/assets/eqosy-logo.png";
import storeLogo from "@food/assets/eqosy-store-logo.png";
import captainLogo from "@food/assets/eqosy-captain-logo.png";
import deliveryLogo from "@food/assets/eqosy-delivery-logo.png";

// Bundled defaults per app. Admin can override restaurant/delivery/taxiDriver
// from Business Setup (stored in settings.appLogos).
export const DEFAULT_APP_LOGOS = {
  user: userLogo,
  restaurant: storeLogo,
  delivery: deliveryLogo,
  taxiDriver: captainLogo,
};

export const resolveAppLogo = (settings, appKey) =>
  (appKey !== "user" && settings?.appLogos?.[appKey]?.url) ||
  (appKey === "user" && settings?.logo?.url) ||
  DEFAULT_APP_LOGOS[appKey] ||
  userLogo;

export function useAppLogo(appKey) {
  const [logo, setLogo] = useState(() => resolveAppLogo(getCachedSettings(), appKey));
  useEffect(() => {
    let alive = true;
    const refresh = (s) => alive && setLogo(resolveAppLogo(s || getCachedSettings(), appKey));
    loadBusinessSettings().then(refresh).catch(() => {});
    const onUpdate = () => refresh();
    window.addEventListener("businessSettingsUpdated", onUpdate);
    return () => {
      alive = false;
      window.removeEventListener("businessSettingsUpdated", onUpdate);
    };
  }, [appKey]);
  return logo;
}
