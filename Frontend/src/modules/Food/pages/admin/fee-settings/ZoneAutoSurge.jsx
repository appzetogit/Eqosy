import { CloudRain, Moon, ThermometerSun } from "lucide-react"

const TYPES = [
  { key: "rain", label: "Rain surge", icon: CloudRain, needsWeather: true, hint: "On while it is raining in this zone" },
  { key: "hot", label: "Hot surge", icon: ThermometerSun, needsWeather: true, hint: "On while the temperature is at or above the limit" },
  { key: "night", label: "Night surge", icon: Moon, needsWeather: false, hint: "On every day between these times (IST)" },
]

const inputClass =
  "w-full px-2.5 py-1.5 border border-slate-300 rounded-md text-xs bg-white focus:ring-2 focus:ring-blue-500 outline-none"

function Field({ label, ...props }) {
  return (
    <label className="block">
      <span className="block text-[10px] font-semibold text-slate-500 mb-1">{label}</span>
      <input className={inputClass} {...props} />
    </label>
  )
}

/** Automatic rain / hot / night surge settings of one zone. Toggles save immediately; other fields save with the zone's Save button. */
export default function ZoneAutoSurge({ zone, saving, weatherConfigured, onChange, onSave }) {
  const autoSurges = zone.autoSurges || {}
  const { weather, activeSurge } = zone

  const withField = (type, patch) => ({ ...autoSurges, [type]: { ...autoSurges[type], ...patch } })

  return (
    <div className="col-span-12 border-t border-slate-100 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <p className="text-xs font-semibold text-slate-700">Automatic surge</p>
        <p className="text-xs text-slate-500">
          {weather && (
            <span className="mr-3">
              {weather.tempC}°C, {weather.description || (weather.isRaining ? "rain" : "no rain")} at{" "}
              {new Date(weather.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} (OpenWeather)
            </span>
          )}
          {activeSurge?.surgeAmount > 0 ? (
            <span className="font-semibold text-emerald-700">
              Applied now: {activeSurge.surgeTitle || "Surge Charge"} ₹{activeSurge.surgeAmount}
            </span>
          ) : (
            <span>No surge applied now</span>
          )}
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {TYPES.map(({ key, label, icon: Icon, needsWeather, hint }) => {
          const surge = autoSurges[key] || {}
          const isOn = surge.isEnabled === true
          const set = (field) => (e) => onChange(withField(key, { [field]: e.target.value }))
          return (
            <div key={key} className={`rounded-lg border p-3 ${isOn ? "border-emerald-300 bg-emerald-50/50" : "border-slate-200 bg-slate-50"}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                  <Icon className="w-4 h-4 text-slate-500" />
                  {label}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isOn}
                  aria-label={`${label} for ${zone.zoneName || "zone"}`}
                  disabled={saving}
                  onClick={() => onSave(withField(key, { isEnabled: !isOn }))}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${isOn ? "bg-emerald-600" : "bg-slate-300"}`}
                >
                  <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${isOn ? "translate-x-[18px]" : "translate-x-0.5"}`} />
                </button>
              </div>
              <p className="text-[11px] text-slate-500 mt-1 mb-2">{hint}</p>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Amount (₹)" type="number" min="0" step="0.01" value={surge.amount ?? 0} onChange={set("amount")} />
                <Field label="Title on bill" type="text" maxLength={40} value={surge.title ?? ""} onChange={set("title")} />
                {key === "hot" && (
                  <Field label="Temperature limit (°C)" type="number" min="20" max="60" value={surge.minTempC ?? ""} onChange={set("minTempC")} />
                )}
                {key === "night" && (
                  <>
                    <Field label="Start time" type="time" value={surge.startTime ?? ""} onChange={set("startTime")} />
                    <Field label="End time" type="time" value={surge.endTime ?? ""} onChange={set("endTime")} />
                  </>
                )}
              </div>
              {needsWeather && isOn && !weatherConfigured && (
                <p className="text-[11px] text-amber-700 mt-2">Waiting for the weather key on the server.</p>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
