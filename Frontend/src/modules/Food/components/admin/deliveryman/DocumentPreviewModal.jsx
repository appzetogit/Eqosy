import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { X, ExternalLink } from "lucide-react"

const isPdf = (url) => /\.pdf(\?|#|$)/i.test(String(url || ""))

/**
 * In-page preview for documents / selfies so admin stays on the same screen
 * (no new tab / window navigation, no redirect on back).
 * Usage: <DocumentPreviewModal url={url} title="Aadhar Card" onClose={() => setUrl(null)} />
 */
export default function DocumentPreviewModal({ url, title = "Preview", onClose }) {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [url])

  useEffect(() => {
    if (!url) return undefined
    const onKey = (e) => {
      if (e.key === "Escape") onClose?.()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [url, onClose])

  if (!url) return null

  return createPortal(
    <div
      style={{ pointerEvents: "auto" }}
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/80 p-4"
      onClick={onClose}
    >
      <div
        className="relative flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h3 className="text-sm font-bold text-slate-900">{title}</h3>
          <div className="flex items-center gap-2">
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700"
            >
              <ExternalLink className="h-3 w-3" /> Open original
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100"
              aria-label="Close preview"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-auto bg-slate-100 p-2">
          {isPdf(url) ? (
            <iframe src={url} title={title} className="h-[75vh] w-full rounded-lg bg-white" />
          ) : failed ? (
            <p className="p-8 text-center text-sm text-slate-500">
              Image load nahi ho saki. "Open original" try karein.
            </p>
          ) : (
            <img
              src={url}
              alt={title}
              className="mx-auto max-h-[75vh] w-auto max-w-full object-contain"
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
