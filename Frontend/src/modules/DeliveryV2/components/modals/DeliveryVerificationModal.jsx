import React, { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ShieldCheck, DollarSign, CheckCircle2,
  QrCode, Loader2, Info, X, RefreshCw, Package, Camera, Image as ImageIcon,
  MessageCircle, Phone, Navigation
} from 'lucide-react';
import { deliveryAPI, uploadAPI } from '@food/api';
import { toast } from 'sonner';
import { ActionSlider } from '@/modules/DeliveryV2/components/ui/ActionSlider';
import { PaymentBadge, getRiderPaymentInfo } from '@/modules/DeliveryV2/components/PaymentBadge';
import { openCamera, openGallery } from "@food/utils/imageUploadUtils";
import { CustomerUnreachablePanel } from '@/modules/DeliveryV2/components/CustomerUnreachablePanel';

const Backdrop = ({ onClose }) => (
  <motion.div
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    exit={{ opacity: 0 }}
    className="absolute inset-0 bg-black/40 -z-10 pointer-events-auto"
    onClick={onClose}
  />
);

const DeliveryInstructionsPanel = ({ note }) => {
  const text = String(note || '').trim()
  if (!text) return null

  return (
    <div className="w-full rounded-3xl mb-6 overflow-hidden border border-orange-100 shadow-sm">
      <div className="bg-linear-to-r from-orange-500 to-amber-500 px-5 py-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 bg-white/20 rounded-2xl flex items-center justify-center text-white">
            <Package className="w-5 h-5" />
          </div>
          <div>
            <p className="text-[10px] font-black text-white uppercase tracking-[0.2em]">
              Delivery instruction
            </p>
            <p className="text-[11px] font-semibold text-white/90">
              Read before handover
            </p>
          </div>
        </div>
      </div>
      <div className="bg-orange-50 px-5 py-4">
        <p className="text-sm font-bold text-gray-950 leading-relaxed wrap-break-word">
          “{text}”
        </p>
      </div>
    </div>
  )
}

// Customer location + phone bar, so the rider can still navigate / call while verifying the handover.
const CustomerContactBar = ({ contact }) => {
  const { name, address, phone, mapNavUrl, onChat, unreadChatCount = 0 } = contact || {};
  if (!name && !address && !phone && !mapNavUrl && !onChat) return null;

  return (
    <div className="w-full mb-6 flex items-center justify-between gap-3 rounded-3xl border border-gray-100 bg-gray-50 px-4 py-3">
      <div className="min-w-0 flex-1">
        <span className="block text-[9px] font-black uppercase tracking-widest text-gray-400">Customer</span>
        {name && <p className="truncate text-sm font-black text-gray-950">{name}</p>}
        {address && <p className="line-clamp-2 text-[11px] font-bold leading-tight text-gray-500">{address}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {onChat && (
          <button
            type="button"
            onClick={onChat}
            className="relative flex h-11 w-11 items-center justify-center rounded-2xl border border-orange-100 bg-orange-50 text-orange-600 transition-colors active:scale-90"
            aria-label="Chat with customer"
          >
            <MessageCircle className="h-5 w-5" />
            {unreadChatCount > 0 && (
              <span className="absolute -right-1.5 -top-1.5 flex h-[20px] min-w-[20px] items-center justify-center rounded-full border-2 border-white bg-red-600 px-1 text-[10px] font-black text-white">
                {unreadChatCount}
              </span>
            )}
          </button>
        )}
        {phone && (
          <button
            type="button"
            onClick={() => { window.location.href = `tel:${phone}`; }}
            className="flex h-11 w-11 items-center justify-center rounded-2xl border border-emerald-100 bg-emerald-50 text-emerald-600 transition-colors active:scale-90"
            aria-label="Call customer"
          >
            <Phone className="h-5 w-5" />
          </button>
        )}
        {mapNavUrl && (
          <button
            type="button"
            onClick={() => window.open(mapNavUrl, '_blank')}
            className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gray-950 text-white shadow-xl transition-colors active:scale-90"
            aria-label="Navigate to customer"
          >
            <Navigation className="h-5 w-5" />
          </button>
        )}
      </div>
    </div>
  );
};

const OtpModal = ({ order, contact, onVerified, onClose, onReturnStatusChange, onReturned }) => {
  const [returnStatus, setReturnStatus] = useState(order?.undeliveredReturn?.status || 'none');
  // Once admin approves taking the food back, the handover code no longer applies.
  const isReturning = returnStatus === 'approved' || returnStatus === 'returned';
  const [otp, setOtp] = useState(['', '', '', '']);
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);
  const [isOtpVerified, setIsOtpVerified] = useState(false);
  const [isResendingOtp, setIsResendingOtp] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const inputRefs = [useRef(), useRef(), useRef(), useRef()];

  const isOrderForOther = Boolean(order?.recipient?.isSomeoneElse && order?.recipient?.phone);
  const recipientPhoneDigits = String(order?.recipient?.phone || '').replace(/\D/g, '');
  const maskedRecipientPhone = recipientPhoneDigits.length >= 4
    ? `••••••${recipientPhoneDigits.slice(-4)}`
    : '';

  useEffect(() => {
    const lastSentRaw = order?.deliveryVerification?.dropOtp?.lastSmsSentAt;
    if (!lastSentRaw) return;
    const elapsedSec = Math.floor((Date.now() - new Date(lastSentRaw).getTime()) / 1000);
    if (elapsedSec >= 0 && elapsedSec < 30) {
      setResendCooldown(30 - elapsedSec);
    }
  }, [order?.deliveryVerification?.dropOtp?.lastSmsSentAt]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  useEffect(() => {
    const savedCode = order?.deliveryVerification?.dropOtp?.code;
    if (savedCode && String(savedCode).length === 4) {
      setOtp(String(savedCode).split(''));
    }
    const timer = setTimeout(() => {
      inputRefs[0].current?.focus();
    }, 500);
    return () => clearTimeout(timer);
  }, [order?.deliveryVerification?.dropOtp?.code]);

  const orderId = order.orderId || order._id || 'ORD';

  const handleOtpChange = (index, value) => {
    if (value && !/^\d+$/.test(value)) return;
    const newOtp = [...otp];
    newOtp[index] = value.substring(value.length - 1);
    setOtp(newOtp);
    if (value && index < 3) inputRefs[index + 1].current?.focus();
  };

  const handleKeyDown = (index, e) => {
    if (e.key === 'Backspace' && !otp[index] && index > 0) inputRefs[index - 1].current?.focus();
  };

  const verifyOtp = async () => {
    const otpString = otp.join('');
    if (otpString.length < 4) return;
    setIsVerifyingOtp(true);
    try {
      const res = await deliveryAPI.verifyDropOtp(orderId, otpString);
      if (res?.data?.success) {
        setIsOtpVerified(true);
        // toast.success("OTP Verified Successfully");
        setTimeout(() => onVerified(otpString), 600);
      }
    } catch (err) {
      toast.error(err?.response?.data?.message || "Invalid OTP entered");
      throw err;
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  const handleResendRecipientOtp = async () => {
    if (!isOrderForOther || isResendingOtp || resendCooldown > 0) return;
    setIsResendingOtp(true);
    try {
      const res = await deliveryAPI.resendDropOtp(orderId);
      const masked = res?.data?.data?.maskedPhone || maskedRecipientPhone;
      toast.success(masked ? `OTP resent via SMS to ${masked}` : 'OTP resent to recipient');
      setResendCooldown(30);
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not resend OTP SMS');
    } finally {
      setIsResendingOtp(false);
    }
  };

  const isAlreadyVerified = order?.deliveryVerification?.dropOtp?.verified;

  return (
    <div className="absolute inset-0 z-120 flex items-end justify-center pointer-events-none">
      <Backdrop onClose={onClose} />
      <motion.div
        initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="w-full bg-white rounded-t-[3.5rem] shadow-[0_-25px_80px_rgba(0,0,0,0.5)] flex flex-col max-h-[85vh] pointer-events-auto max-w-lg overflow-hidden"
      >
        {/* Handle / Minimize */}
        <div className="w-full flex justify-center py-3 bg-white relative z-20">
          <div className="w-12 h-1.5 bg-gray-200 rounded-full" />
        </div>

        <div className="flex-1 overflow-y-auto no-scrollbar p-8 pt-4">
          <div className="flex justify-between items-center mb-8">
            <div className="flex items-center gap-4">
              <div className={`w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg ${isOtpVerified ? 'bg-emerald-100 text-emerald-600' : 'bg-gray-100 text-gray-400'}`}>
                <ShieldCheck className="w-8 h-8" />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">Handover Code</h2>
                <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">Step 1 of 3 • Secure Drop</p>
              </div>
            </div>
            <button onClick={onClose} className="p-3 bg-gray-50 rounded-2xl text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-all active:scale-90"><X className="w-5 h-5" /></button>
          </div>

          <CustomerContactBar contact={contact} />

          <DeliveryInstructionsPanel note={order?.note} />

          <PaymentBadge order={order} className="mb-6" />

          {!isReturning && (
          <div className="flex justify-center gap-4 mb-6">
            {otp.map((digit, i) => (
              <input
                key={i}
                ref={inputRefs[i]}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={1}
                disabled={isOtpVerified}
                value={digit}
                onChange={(e) => handleOtpChange(i, e.target.value)}
                onKeyDown={(e) => handleKeyDown(i, e)}
                className={`w-16 h-20 bg-gray-50 border-2 rounded-[1.5rem] text-center text-3xl font-black transition-all ${isOtpVerified ? 'border-emerald-500 bg-emerald-50 text-emerald-700 shadow-inner' : 'border-gray-100 focus:border-emerald-600 focus:bg-white text-gray-900'
                  }`}
              />
            ))}
          </div>
          )}

          {!isReturning && !isOtpVerified && !isAlreadyVerified && isOrderForOther && (
            <div className="mb-6 flex items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/70 px-4 py-3">
              <div className="min-w-0">
                <p className="text-[10px] font-black uppercase tracking-widest text-amber-700">
                  Order For Someone Else
                </p>
                <p className="text-xs font-bold text-gray-800 truncate">
                  OTP sent via SMS to {order?.recipient?.name || 'recipient'} ({maskedRecipientPhone})
                </p>
              </div>
              <button
                type="button"
                onClick={handleResendRecipientOtp}
                disabled={isResendingOtp || resendCooldown > 0}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-gray-950 px-3 py-2 text-xs font-black text-white transition-all active:scale-95 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isResendingOtp ? 'animate-spin' : ''}`} />
                {isResendingOtp
                  ? 'Sending...'
                  : resendCooldown > 0
                    ? `Resend (${resendCooldown}s)`
                    : 'Resend OTP'}
              </button>
            </div>
          )}

          {/* Customer not answering: after the wait timer, rider can ask admin to approve returning the order */}
          {!isOtpVerified && !isAlreadyVerified && (
            <div className="mb-4">
              <CustomerUnreachablePanel
                order={order}
                onStatusChange={(s) => {
                  setReturnStatus(s);
                  onReturnStatusChange?.(s);
                }}
                onReturned={onReturned}
              />
            </div>
          )}
        </div>

        {!isReturning && (
        <div className="p-8 pt-0 pb-12 bg-white border-t border-gray-50">
          <div className="pt-6">
            <ActionSlider
              key="action-otp"
              label={isVerifyingOtp ? "Verifying..." : isAlreadyVerified ? "Code verified ✓" : "Slide to Verify OTP"}
              successLabel="Verified!"
              disabled={otp.some(d => !d) || isVerifyingOtp || isOtpVerified || isAlreadyVerified}
              onConfirm={verifyOtp}
              color="bg-gray-950"
            />
          </div>
        </div>
        )}
      </motion.div>
    </div>
  );
};


const PaymentModal = ({ order, contact, otpString, onNext, onClose, onOrderUpdated }) => {
  const [showQrModal, setShowQrModal] = useState(false);
  const [collectQrLink, setCollectQrLink] = useState(null);
  const [collectQrImage, setCollectQrImage] = useState(null);
  const [isGeneratingQr, setIsGeneratingQr] = useState(false);
  // Online / wallet orders are already paid: this screen then only confirms "PAID", nothing to collect.
  const isInitialPaid =
    getRiderPaymentInfo(order).isPaid ||
    ['paid', 'captured', 'authorized'].includes(String(order.payment?.status || "").toLowerCase());
  const [paymentStatus, setPaymentStatus] = useState(isInitialPaid ? 'paid' : 'idle');
  const [isSyncing, setIsSyncing] = useState(false);
  const [isCashAccepted, setIsCashAccepted] = useState(false);
  const [isSwitchingToCash, setIsSwitchingToCash] = useState(false);
  const pollingRef = useRef(null);

  const orderId = order.orderId || order._id || 'ORD';
  const amountToCollect = Number(order.pricing?.total || order.total || order.amountToCollect || 0);


  const checkPaymentSync = useCallback(async () => {
    try {
      const res = await deliveryAPI.getPaymentStatus(orderId);
      const payload = res?.data?.data ?? res?.data ?? {};
      const status = String(payload?.payment?.status || "").toLowerCase();
      if (['paid', 'partially_paid', 'captured', 'authorized'].includes(status)) {
        setPaymentStatus('paid');
        if (pollingRef.current) {
          clearInterval(pollingRef.current);
          pollingRef.current = null;
        }
        setShowQrModal(false);
        toast.success("Payment Received!");
      }
    } catch (e) {
      console.error('[PaymentSync] poll failed:', e?.response?.data || e?.message);
    }
  }, [orderId]);

  const handleManualCheck = async () => {
    setIsSyncing(true);
    await checkPaymentSync();
    setTimeout(() => setIsSyncing(false), 800);
  };

  useEffect(() => {
    if (paymentStatus === 'pending' && !isCashAccepted) {
      checkPaymentSync();
      if (pollingRef.current) clearInterval(pollingRef.current);
      pollingRef.current = setInterval(checkPaymentSync, 4000);
    } else {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    }
    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, [paymentStatus, isCashAccepted, checkPaymentSync]);


  const generateQr = async () => {
    setIsGeneratingQr(true);
    try {
      // Name / phone are optional: the server uses the order's receiver details when these are empty.
      const res = await deliveryAPI.createCollectQr(orderId, {
        name: order.customerName || order.userName || '',
        phone: order.customerPhone || order.userPhone || ''
      });
      const link = res?.data?.data?.shortUrl || res?.data?.shortUrl || null;
      if (link) {
        setCollectQrLink(link);
        setCollectQrImage(res?.data?.data?.qrDataUrl || null);
        setPaymentStatus('pending');
        setShowQrModal(true);
        setIsCashAccepted(false);
      } else {
        toast.error("Could not generate QR code");
      }
    } catch (e) {
      toast.error("QR Generation failed");
    } finally {
      setIsGeneratingQr(false);
    }
  };

  const handleTakeCash = async () => {
    setIsSwitchingToCash(true);
    try {
      const res = await deliveryAPI.switchToCash(orderId);
      setIsCashAccepted(true);
      setPaymentStatus('idle');
      setShowQrModal(false);
      const updatedOrder = res?.data?.data?.order || res?.data?.order;
      if (updatedOrder) onOrderUpdated?.(updatedOrder);
      toast.success("Switched to Cash Collection");
    } catch (err) {
      const msg = err?.response?.data?.message || "Failed to switch to cash";
      toast.error(msg);
      if (String(msg).toLowerCase().includes('already paid')) {
        await checkPaymentSync();
      }
    } finally {
      setIsSwitchingToCash(false);
    }
  };

  const isPaid = paymentStatus === 'paid';
  const canComplete = isPaid || isCashAccepted;

  return (
    <>
      <div className="absolute inset-0 z-120 flex items-end justify-center pointer-events-none">
        <Backdrop onClose={onClose} />
        <motion.div
          initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }}
          transition={{ type: 'spring', damping: 30, stiffness: 300 }}
          className="w-full bg-white rounded-t-[3.5rem] shadow-[0_-25px_80px_rgba(0,0,0,0.5)] flex flex-col max-h-[85vh] pointer-events-auto max-w-lg"
        >
          <div className="w-full flex justify-center py-3 bg-white relative z-20">
            <div className="w-12 h-1.5 bg-gray-200 rounded-full" />
          </div>

          <div className="flex-1 overflow-y-auto no-scrollbar p-8 pt-4">
            <div className="flex justify-between items-center mb-8">
              <div className="flex items-center gap-4">
                <div className={`w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg ${isPaid ? 'bg-emerald-100 text-emerald-600' : isCashAccepted ? 'bg-blue-100 text-blue-600' : 'bg-amber-100 text-amber-600'}`}>
                  {isCashAccepted ? <CheckCircle2 className="w-8 h-8" /> : <DollarSign className="w-8 h-8" />}
                </div>
                <div>
                  <h2 className="text-2xl font-black text-gray-900 tracking-tight">{isPaid ? 'Payment Status' : 'Collect Payment'}</h2>
                  <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">Step 2 of 3 • Payment</p>
                </div>
              </div>
              <button onClick={onClose} className="p-3 bg-gray-50 rounded-2xl text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-all active:scale-90"><X className="w-5 h-5" /></button>
            </div>

            <CustomerContactBar contact={contact} />

            <DeliveryInstructionsPanel note={order?.note} />

            <div className="bg-amber-50/50 rounded-[2.5rem] p-8 border border-amber-100 mb-8 relative overflow-hidden group">
              <div className="absolute top-0 right-0 p-6 opacity-5 group-hover:opacity-10 transition-opacity">
                <DollarSign className="w-24 h-24" />
              </div>

              <div className="relative z-10">
                <p className="text-amber-700 text-[10px] font-black uppercase tracking-[0.25em] mb-2">
                  {isPaid ? "Bill Total" : isCashAccepted ? "Collect Cash" : "Amount to Collect"}
                </p>
                <div className="flex items-baseline gap-1 mb-3">
                  <span className="text-2xl font-bold text-amber-950/60">₹</span>
                  <p className="text-amber-950 text-5xl font-black tracking-tighter leading-none">{Number.isInteger(amountToCollect) ? amountToCollect : amountToCollect.toFixed(2)}</p>
                </div>
                {isPaid ? (
                  <div className="inline-flex items-center gap-2 bg-emerald-500 text-white pl-3 pr-4 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest shadow-lg shadow-emerald-500/20">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    PAID — Do not collect cash
                  </div>
                ) : isCashAccepted && (
                  <div className="inline-flex items-center gap-2 bg-blue-500 text-white pl-3 pr-4 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest shadow-lg shadow-blue-500/20">
                    <DollarSign className="w-3.5 h-3.5" />
                    Collecting Cash
                  </div>
                )}
              </div>


              {!isPaid && (
                <div className="space-y-4 relative z-10">
                  <button
                    onClick={generateQr}
                    disabled={isGeneratingQr || isSwitchingToCash}
                    className={`w-full py-5 bg-white border-2 text-[11px] font-black uppercase tracking-[0.15em] flex items-center justify-center gap-3 shadow-xl shadow-amber-900/5 active:scale-95 transition-all rounded-2xl ${isCashAccepted ? 'border-gray-100 text-gray-400 opacity-50' : 'border-amber-200 text-amber-800'}`}
                  >
                    {isGeneratingQr ? <Loader2 className="w-5 h-5 animate-spin" /> : <QrCode className="w-5 h-5" />}
                    Show Payment QR
                  </button>

                  {isCashAccepted ? (
                    <div className="w-full py-4 bg-blue-50 border-2 border-blue-400 rounded-2xl flex items-center justify-center gap-3">
                      <CheckCircle2 className="w-5 h-5 text-blue-600" />
                      <span className="text-blue-700 font-black text-[11px] uppercase tracking-[0.15em]">Cash Collection Mode</span>
                    </div>
                  ) : (
                    <button
                      onClick={handleTakeCash}
                      disabled={isGeneratingQr || isSwitchingToCash}
                      className="w-full py-5 bg-white border-2 border-gray-200 text-gray-700 text-[11px] font-black uppercase tracking-[0.15em] flex items-center justify-center gap-3 shadow-xl active:scale-95 transition-all rounded-2xl"
                    >
                      {isSwitchingToCash ? <Loader2 className="w-5 h-5 animate-spin" /> : <DollarSign className="w-5 h-5" />}
                      Take Cash
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="p-8 pt-0 pb-12 bg-white border-t border-gray-50">
            <div className="pt-6">
              <ActionSlider
                key={`action-payment-${isPaid}-${isCashAccepted}`}
                label={canComplete ? "Slide to Continue" : "Payment Required"}
                successLabel="Confirmed! ✓"
                disabled={!canComplete}
                onConfirm={async () => {
                  onNext();
                }}
                color={isPaid ? "bg-emerald-600" : isCashAccepted ? "bg-blue-600" : "bg-gray-400"}
              />
            </div>
          </div>
        </motion.div>
      </div>

      <AnimatePresence>
        {showQrModal && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-200 bg-black/80 flex items-center justify-center p-6 pointer-events-auto"
            onClick={() => setShowQrModal(false)}
          >
            <motion.div
              initial={{ scale: 0.9, y: 20 }} animate={{ scale: 1, y: 0 }}
              className="bg-white w-full max-w-sm rounded-3xl p-8 flex flex-col items-center text-center shadow-2xl"
              onClick={e => e.stopPropagation()}
            >
              <h3 className="text-gray-950 font-bold text-xl mb-2">Scan to Pay</h3>
              <p className="text-gray-500 text-sm mb-2 font-medium">Order Total: ₹{Number.isInteger(amountToCollect) ? amountToCollect : amountToCollect.toFixed(2)}</p>
              <p className="text-gray-400 text-xs mb-6">Customer scans with any UPI app or camera. The payment opens with the amount already filled.</p>

              <div className="relative p-6 bg-gray-50 rounded-3xl border-2 border-gray-100 mb-8">
                <img
                  src={collectQrImage || `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(collectQrLink)}`}
                  alt="Razorpay QR"
                  className="w-56 h-56"
                />
                <button
                  onClick={handleManualCheck}
                  disabled={isSyncing}
                  className="absolute top-2 right-2 flex gap-1.5 items-center bg-green-500 text-white px-3 py-1.5 rounded-full text-[9px] font-black uppercase tracking-widest shadow-lg active:scale-95 transition-all"
                >
                  {isSyncing ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                  Check Status
                </button>
              </div>

              <button
                onClick={() => setShowQrModal(false)}
                className="w-full py-4 bg-gray-100 text-gray-500 rounded-2xl font-bold text-xs uppercase tracking-widest"
              >
                Close QR
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};

const compressImageFile = async (file, maxSide = 1280, quality = 0.8) => {
  if (!file || !(file instanceof Blob) || !file.type.startsWith('image/')) return file;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const largestSide = Math.max(img.width, img.height);
        const scale = largestSide > maxSide ? maxSide / largestSide : 1;
        const width = Math.round(img.width * scale);
        const height = Math.round(img.height * scale);

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(file);

        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            if (!blob) return resolve(file);
            const compressedFile = new File([blob], file.name || 'handover.jpg', {
              type: 'image/jpeg',
              lastModified: Date.now(),
            });
            resolve(compressedFile);
          },
          'image/jpeg',
          quality
        );
      };
      img.onerror = () => resolve(file);
      img.src = e.target.result;
    };
    reader.onerror = () => resolve(file);
    reader.readAsDataURL(file);
  });
};

const HandoverPhotoModal = ({ order, contact, verifiedOtp, onComplete, onClose }) => {
  const [photoUrl, setPhotoUrl] = useState(order?.deliveryVerification?.handoverImageUrl || null);
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef(null);

  const processAndUploadFile = async (file) => {
    if (!file) return;

    // Instant local preview
    const tempPreview = URL.createObjectURL(file);
    setPhotoUrl(tempPreview);
    setIsUploading(true);

    try {
      // Compress image for fast mobile upload
      const compressedFile = await compressImageFile(file);

      const res = await uploadAPI.uploadMedia(compressedFile, { folder: 'eqosy/delivery/handovers' });
      const serverUrl = res?.data?.data?.url || res?.data?.url || res?.data?.data?.imageUrl || res?.url || res?.data?.data?.secure_url;
      if (serverUrl) {
        setPhotoUrl(serverUrl);
        toast.success("Handover photo uploaded!");
      } else {
        toast.success("Handover photo attached!");
      }
    } catch (err) {
      console.error('Handover photo upload error:', err);
      toast.warning("Photo attached. Slide to complete delivery.");
    } finally {
      setIsUploading(false);
    }
  };

  const handleTakeCamera = () => {
    openCamera({
      onSelectFile: (file) => processAndUploadFile(file),
      fileNamePrefix: `handover-${order.orderId || order._id || 'photo'}`
    });
  };

  const handlePickGallery = () => {
    openGallery({
      onSelectFile: (file) => processAndUploadFile(file),
      fileNamePrefix: `handover-${order.orderId || order._id || 'photo'}`
    });
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (file) {
      processAndUploadFile(file);
    }
    if (e.target) e.target.value = '';
  };

  return (
    <div className="absolute inset-0 z-120 flex items-end justify-center pointer-events-none">
      <Backdrop onClose={onClose} />
      <motion.div
        initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="w-full bg-white rounded-t-[3.5rem] shadow-[0_-25px_80px_rgba(0,0,0,0.5)] p-8 pb-12 pointer-events-auto max-w-lg mb-0"
      >
        <div className="w-12 h-1.5 bg-gray-200 rounded-full mx-auto mb-6" />

        <div className="flex justify-between items-center mb-6">
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-2xl bg-orange-100 text-orange-600 flex items-center justify-center shadow-lg">
              <Camera className="w-7 h-7" />
            </div>
            <div>
              <h2 className="text-2xl font-black text-gray-900 tracking-tight">Handover Photo</h2>
              <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">Final Step • Upload Drop Proof</p>
            </div>
          </div>
          <button onClick={onClose} className="p-3 bg-gray-50 rounded-2xl text-gray-400 hover:text-gray-600 active:scale-90"><X className="w-5 h-5" /></button>
        </div>

        <CustomerContactBar contact={contact} />

        <DeliveryInstructionsPanel note={order?.note} />

        <PaymentBadge order={order} className="mb-4" />

        {/* Hidden standard file input fallback */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleFileChange}
        />

        {/* Photo Options or Preview */}
        <div className="mb-8 space-y-4">
          {photoUrl ? (
            <div className="relative rounded-3xl overflow-hidden border-2 border-emerald-500 shadow-lg group">
              <img src={photoUrl} alt="Handover Proof" className="w-full h-48 object-cover" />
              <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                <button
                  type="button"
                  onClick={handleTakeCamera}
                  className="px-4 py-2 bg-white rounded-xl text-xs font-bold text-gray-900 shadow-md hover:bg-gray-100"
                >
                  Retake Photo
                </button>
              </div>
              <div className="absolute bottom-3 left-3 bg-emerald-500 text-white px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 shadow-md">
                <CheckCircle2 className="w-3.5 h-3.5" /> Photo Attached
              </div>
            </div>
          ) : (
            <>
              <div className="flex justify-center items-center gap-4 w-full">
                {!isUploading && (
                  <>
                    <button
                      type="button"
                      onClick={handleTakeCamera}
                      className="flex-1 flex items-center justify-center gap-3 py-5 rounded-[1.5rem] bg-gray-950 text-white font-black text-[11px] uppercase tracking-widest shadow-2xl active:scale-95 transition-all group"
                    >
                      <Camera className="w-5 h-5 group-hover:scale-110 transition-transform" />
                      <span>Camera</span>
                    </button>
                    <button
                      type="button"
                      onClick={handlePickGallery}
                      className="flex-1 flex items-center justify-center gap-3 py-5 rounded-[1.5rem] bg-orange-50 text-orange-600 border-2 border-dashed border-orange-200 font-black text-[11px] uppercase tracking-widest active:scale-95 transition-all group"
                    >
                      <ImageIcon className="w-5 h-5 group-hover:scale-110 transition-transform" />
                      <span>Gallery</span>
                    </button>
                  </>
                )}

                {isUploading && (
                  <div className="w-full flex items-center justify-center gap-3 py-5 rounded-[1.5rem] bg-gray-50 text-gray-400 border border-gray-100 font-black text-[11px] uppercase tracking-widest">
                    <Loader2 className="w-5 h-5 animate-spin text-orange-500" />
                    <span>Attaching Photo...</span>
                  </div>
                )}
              </div>

              {/* Dashed Dropzone */}
              <button
                type="button"
                onClick={handleTakeCamera}
                disabled={isUploading}
                className="w-full h-28 rounded-3xl border-2 border-dashed border-gray-300 bg-gray-50 hover:bg-gray-100/80 flex items-center justify-center gap-3 transition-all active:scale-98"
              >
                <div className="w-10 h-10 rounded-xl bg-orange-50 text-orange-500 flex items-center justify-center shadow-xs">
                  <Camera className="w-5 h-5" />
                </div>
                <div className="text-left">
                  <p className="text-xs font-bold text-gray-900">
                    {isUploading ? "Uploading photo..." : "Tap to capture handover photo"}
                  </p>
                  <p className="text-[10px] text-gray-400 font-medium mt-0.5">
                    Required to unlock delivery slider
                  </p>
                </div>
              </button>
            </>
          )}
        </div>

        <div className="pt-2">
          <ActionSlider
            key="action-complete"
            label={photoUrl ? "Slide to Complete Delivery" : "Upload Photo to Complete"}
            successLabel="Delivered! ✓"
            disabled={!photoUrl || isUploading}
            onConfirm={async () => {
              await onComplete(verifiedOtp, photoUrl);
            }}
            color={photoUrl ? "bg-emerald-600" : "bg-gray-400"}
          />
        </div>
      </motion.div>
    </div>
  );
};

export const DeliveryVerificationModal = ({ order, contact, onComplete, onClose, onReturnStatusChange, onReturned, onOrderUpdated }) => {
  const alreadyVerified = !!order?.deliveryVerification?.dropOtp?.verified;
  const paymentMethod = (
    order?.paymentMethod ||
    order?.payment?.method ||
    order?.transaction?.payment?.method ||
    order?.transaction?.paymentMethod ||
    'cod'
  ).toLowerCase();
  // Every order goes through the payment step: COD shows what to collect, online/wallet shows "PAID".
  const isCod = true;

  // Determine initial step: skip OTP if already verified
  const [step, setStep] = useState(() => {
    if (alreadyVerified) {
      return 'payment';
    }
    return 'otp';
  });
  const [verifiedOtp, setVerifiedOtp] = useState(alreadyVerified ? (order.deliveryVerification.dropOtp.code || '') : '');

  const handleOtpVerified = (otpValue) => {
    setVerifiedOtp(otpValue);
    setStep(isCod ? 'payment' : 'photo');
  };

  const handlePaymentNext = () => {
    setStep('photo');
  };

  if (!order) return null;

  return (
    <AnimatePresence mode="wait">
      {step === 'otp' && (
        <OtpModal
          key="otp-modal"
          order={order}
          contact={contact}
          onVerified={handleOtpVerified}
          onClose={onClose || (() => { })}
          onReturnStatusChange={onReturnStatusChange}
          onReturned={onReturned}
        />
      )}
      {step === 'payment' && (
        <PaymentModal
          key="payment-modal"
          order={order}
          contact={contact}
          otpString={verifiedOtp}
          onNext={handlePaymentNext}
          onClose={onClose || (() => { })}
          onOrderUpdated={onOrderUpdated}
        />
      )}
      {step === 'photo' && (
        <HandoverPhotoModal
          key="photo-modal"
          order={order}
          contact={contact}
          verifiedOtp={verifiedOtp}
          onComplete={onComplete}
          onClose={onClose || (() => { })}
        />
      )}
    </AnimatePresence>
  );
};
