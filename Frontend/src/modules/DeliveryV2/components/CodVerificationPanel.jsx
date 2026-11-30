import React, { useEffect, useMemo, useState } from 'react';
import { Phone, PhoneOff, CheckCircle2, Clock3, Loader2, XCircle, IndianRupee } from 'lucide-react';
import { toast } from 'sonner';
import { deliveryAPI } from '@food/api';

// Must match COD_MIN_CALL_ATTEMPTS in codVerification.service.js (server).
const MIN_CALL_ATTEMPTS = 3;

const formatClock = (totalSeconds) => {
  const safe = Math.max(0, Math.floor(totalSeconds));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
};

const unwrapOrder = (res) => {
  const data = res?.data?.data;
  return data?.order || data || null;
};

/**
 * COD order accepted by the rider for phone verification before it reaches the restaurant.
 * The rider calls the customer:
 *   - If the customer agrees -> verify & send to restaurant.
 *   - If the customer denies -> cancel the order immediately.
 *   - If the customer doesn't pick up -> after 3+ call attempts, mark not reachable & cancel.
 */
export const CodVerificationPanel = ({ order, onConfirmed, onCancelled }) => {
  const orderId = order?.orderMongoId || order?._id || order?.orderId;
  const cv = order?.codVerification || {};
  const [attempts, setAttempts] = useState(Number(cv.callAttempts || 0));
  const [busy, setBusy] = useState('');
  const [now, setNow] = useState(Date.now());

  useEffect(() => setAttempts(Number(order?.codVerification?.callAttempts || 0)), [orderId, order?.codVerification?.callAttempts]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const startedAt = useMemo(() => {
    if (cv.approvedAt) {
      const ts = new Date(cv.approvedAt).getTime();
      if (Number.isFinite(ts)) return ts;
    }
    return Date.now();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId, cv.approvedAt]);
  const elapsedSeconds = Math.max(0, (now - startedAt) / 1000);

  const customerName = order?.customerName || order?.deliveryAddress?.fullName || order?.deliveryAddress?.name || order?.userId?.name || 'Customer';
  const customerPhone = order?.customerPhone || order?.deliveryAddress?.phone || order?.userId?.phone || '';
  const cashToCollect = Number(order?.pricing?.total || order?.total || 0);
  const codCharge = Number(order?.pricing?.codCharge || order?.codCharge || 0);
  const items = Array.isArray(order?.items) ? order.items : [];
  const canMarkUnreachable = attempts >= MIN_CALL_ATTEMPTS;

  const handleCall = async () => {
    if (!customerPhone) {
      toast.error('Customer phone number is not available');
      return;
    }
    try {
      const res = await deliveryAPI.logCodCallAttempt(orderId);
      const next = res?.data?.data?.codVerification?.callAttempts;
      setAttempts((a) => (Number.isFinite(Number(next)) ? Number(next) : a + 1));
    } catch (err) {
      const msg = err?.response?.data?.message;
      if (msg) toast.error(msg);
    }
    window.location.href = `tel:${customerPhone}`;
  };

  const handleConfirm = async () => {
    if (busy) return;
    setBusy('confirm');
    try {
      const res = await deliveryAPI.confirmCodOrder(orderId);
      toast.success('Order verified and sent to the restaurant');
      onConfirmed?.(unwrapOrder(res));
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not verify the order. Please try again.');
      if (String(err?.response?.data?.message || '').toLowerCase().includes('cancel')) onCancelled?.();
    } finally {
      setBusy('');
    }
  };

  const handleDenied = async () => {
    if (busy) return;
    if (!window.confirm('Cancel this order because the customer denied it?')) return;
    setBusy('denied');
    try {
      await deliveryAPI.cancelCodOrder(orderId, { reasonType: 'customer_denied' });
      toast('Order cancelled: customer denied');
      onCancelled?.();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not cancel the order. Please try again.');
      if (String(err?.response?.data?.message || '').toLowerCase().includes('cancel')) onCancelled?.();
    } finally {
      setBusy('');
    }
  };

  const handleUnreachable = async () => {
    if (busy || !canMarkUnreachable) return;
    if (!window.confirm('Cancel this order because the customer is not picking up?')) return;
    setBusy('unreachable');
    try {
      await deliveryAPI.markCodCustomerUnreachable(orderId);
      toast('Order cancelled: customer not reachable');
      onCancelled?.();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not update the order. Please try again.');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="absolute inset-0 z-[120] flex items-end justify-center pointer-events-none">
      <div className="w-full max-w-lg bg-white rounded-t-[2rem] shadow-[0_-25px_80px_rgba(0,0,0,0.5)] pointer-events-auto max-h-[90dvh] overflow-y-auto">
        <div className="px-6 py-5 text-white bg-gradient-to-br from-amber-500 to-orange-600">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-white/80">
            Verify COD order #{order?.order_id || order?.orderId || ''}
          </p>
          <div className="mt-1 flex items-end justify-between gap-3">
            <h2 className="text-xl font-black leading-tight">Call the customer to verify</h2>
            <div className="rounded-2xl bg-white/15 border border-white/25 px-3 py-1.5 text-center min-w-[78px]">
              <span className="block text-[9px] font-black uppercase tracking-widest text-white/70">Elapsed</span>
              <span className="block text-2xl font-black tabular-nums leading-none">{formatClock(elapsedSeconds)}</span>
            </div>
          </div>
          <p className="mt-2 text-xs font-semibold text-white/85">
            Verify the order if the customer agrees, or cancel if they deny or don&apos;t pick up.
          </p>
        </div>

        <div className="px-6 py-5 space-y-4">
          <div className="rounded-3xl border border-gray-100 bg-gray-50 p-4 flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Customer</p>
              <p className="text-lg font-black text-gray-950 truncate">{customerName}</p>
              <p className="text-xs font-bold text-gray-500">
                {customerPhone || 'Phone not available'} · Calls made: {attempts}
              </p>
            </div>
            <button
              type="button"
              onClick={handleCall}
              disabled={Boolean(busy)}
              className="shrink-0 w-14 h-14 rounded-2xl bg-emerald-500 text-white flex items-center justify-center shadow-lg shadow-emerald-500/30 disabled:bg-gray-300 disabled:shadow-none active:scale-90"
              aria-label="Call customer"
            >
              <Phone className="w-6 h-6" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-2xl border border-gray-100 p-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-gray-400">Collect cash</p>
              <p className="text-lg font-black text-gray-950 flex items-center"><IndianRupee className="w-4 h-4" />{cashToCollect.toFixed(cashToCollect % 1 ? 2 : 0)}</p>
            </div>
            <div className="rounded-2xl border border-emerald-100 bg-emerald-50 p-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-emerald-600">COD charge (yours)</p>
              <p className="text-lg font-black text-emerald-700 flex items-center"><IndianRupee className="w-4 h-4" />{codCharge}</p>
            </div>
          </div>

          {items.length > 0 && (
            <div className="rounded-2xl border border-gray-100 p-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-1">Read the order to the customer</p>
              <ul className="space-y-0.5">
                {items.slice(0, 8).map((it, i) => (
                  <li key={`${it.itemId || i}-${i}`} className="text-xs font-bold text-gray-700">
                    {it.quantity} × {it.name}{it.variantName ? ` (${it.variantName})` : ''}
                  </li>
                ))}
                {items.length > 8 && <li className="text-xs font-bold text-gray-400">+{items.length - 8} more</li>}
              </ul>
            </div>
          )}

          <button
            type="button"
            onClick={handleConfirm}
            disabled={Boolean(busy)}
            className="w-full rounded-2xl bg-emerald-600 py-4 text-[12px] font-black uppercase tracking-[0.15em] text-white disabled:bg-gray-300 flex items-center justify-center gap-2 active:scale-95"
          >
            {busy === 'confirm' ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-5 h-5" />}
            Customer agreed - verify order
          </button>

          <button
            type="button"
            onClick={handleDenied}
            disabled={Boolean(busy)}
            className="w-full rounded-2xl border-2 border-red-200 bg-red-50 py-3.5 text-[11px] font-black uppercase tracking-[0.15em] text-red-700 disabled:opacity-50 flex items-center justify-center gap-2 active:scale-95"
          >
            {busy === 'denied' ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />}
            Customer denied - cancel order
          </button>

          <button
            type="button"
            onClick={handleUnreachable}
            disabled={Boolean(busy) || !canMarkUnreachable}
            className="w-full rounded-2xl border-2 border-gray-200 py-3.5 text-[11px] font-black uppercase tracking-[0.15em] text-gray-800 disabled:text-gray-400 flex items-center justify-center gap-2 active:scale-95"
          >
            {busy === 'unreachable' ? <Loader2 className="w-4 h-4 animate-spin" /> : canMarkUnreachable ? <PhoneOff className="w-4 h-4" /> : <Clock3 className="w-4 h-4" />}
            {canMarkUnreachable
              ? "Customer didn't pick up - cancel order"
              : `No answer (call ${MIN_CALL_ATTEMPTS - attempts} more time${MIN_CALL_ATTEMPTS - attempts === 1 ? '' : 's'})`}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CodVerificationPanel;
