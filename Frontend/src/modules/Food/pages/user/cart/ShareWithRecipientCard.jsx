import { Copy, MessageCircle, Share2 } from "lucide-react"
import { toast } from "sonner"

// WhatsApp marks bold text as *text*; show it the same way in the preview.
const renderLine = (line) =>
  line.split(/(\*[^*]+\*)/).map((part, i) =>
    part.startsWith("*") && part.endsWith("*") && part.length > 2 ? <strong key={i}>{part.slice(1, -1)}</strong> : part,
  )

/** Shown after an "Order for someone else" order: the ready message (written by the server in the customer's language) and ways to send it. */
export default function ShareWithRecipientCard({ recipientName, recipientPhone, message, trackUrl }) {
  const text = message || `Hi ${recipientName}, an order has been placed for you on Eqosy. Track it live: ${trackUrl}`

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success("Message copied")
    } catch {
      toast.error("Could not copy the message")
    }
  }

  const share = async () => {
    if (!navigator.share) return copy()
    try {
      await navigator.share({ text })
    } catch {
      /* user closed the share sheet */
    }
  }

  const secondaryButton =
    "flex flex-1 items-center justify-center gap-2 rounded-xl border border-gray-300 py-2.5 text-sm font-semibold text-gray-800 dark:border-gray-700 dark:text-gray-100"

  return (
    <div
      className="mt-8 w-full max-w-sm rounded-2xl border border-gray-200 bg-white p-4 text-left shadow-sm dark:border-gray-800 dark:bg-[#1a1a1a]"
      style={{ animation: "slideUp 0.5s ease-out 0.9s both" }}
    >
      <p className="text-base font-bold text-gray-900 dark:text-white">
        Let <span className="notranslate">{recipientName}</span> track this order
      </p>
      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Send this message with the live tracking link.</p>

      {/* Already in the customer's language, so Google Translate must leave it alone. */}
      <div dir="auto" className="notranslate mt-3 rounded-xl rounded-tl-sm bg-[#e7f8dd] px-3.5 py-3 text-sm leading-relaxed text-gray-900 dark:bg-[#123d2b] dark:text-gray-100">
        {text.split("\n").map((line, i) => (
          <p key={i} className={line ? "break-words" : "h-2"}>
            {line.startsWith("http") ? <span className="font-medium text-blue-700 dark:text-blue-300">{line}</span> : renderLine(line)}
          </p>
        ))}
      </div>

      <a
        href={`https://wa.me/91${recipientPhone}?text=${encodeURIComponent(text)}`}
        target="_blank"
        rel="noreferrer"
        className="mt-3 flex items-center justify-center gap-2 rounded-xl bg-green-700 py-3 text-sm font-bold text-white"
      >
        <MessageCircle className="h-4 w-4" />
        Send on WhatsApp
      </a>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={share} className={secondaryButton}>
          <Share2 className="h-4 w-4" />
          Share
        </button>
        <button type="button" onClick={copy} className={secondaryButton}>
          <Copy className="h-4 w-4" />
          Copy
        </button>
      </div>
    </div>
  )
}
