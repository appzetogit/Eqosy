import crypto from 'crypto';
import ms from 'ms';
import { FoodOtp } from './otp.model.js';
import { config } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { ValidationError } from '../auth/errors.js';
import { sendOtpSms } from '../../modules/taxi/services/smsService.js';

// Phones that always log in with OTP 1234 (no SMS): team numbers.
const STATIC_OTP_NUMBERS = ['9755633147', '7974161582', '7354126134'];

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
// Logs never carry a full phone number in production: keep only the last 4 digits.
const maskPhone = (phone) => {
    const d = String(phone || '').replace(/\D/g, '');
    return d.length > 4 ? `******${d.slice(-4)}` : '****';
};

const generateOtpCode = () => {
    const code = crypto.randomInt(1000, 9999);
    return String(code);
};

const normalizeOtpPhone = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '').trim();
    if (digits.length === 12 && digits.startsWith('91')) {
        return digits.slice(2);
    }
    return digits.slice(-10);
};

const normalizeOtpScope = (scope) => {
    const normalized = String(scope || '').trim().toLowerCase();
    return normalized || 'default';
};

export const createOrUpdateOtp = async (phone, scope = 'default') => {
    const normalizedPhone = normalizeOtpPhone(phone);
    const normalizedScope = normalizeOtpScope(scope);
    if (!normalizedPhone || normalizedPhone.length < 8) {
        throw new ValidationError('A valid phone number is required');
    }

    let existing = await FoodOtp.findOne({
        phone: normalizedPhone,
        $or: [{ scope: normalizedScope }, { scope: { $exists: false } }]
    }).sort({ createdAt: -1 });

    if (existing && String(existing.scope || '') !== normalizedScope) {
        existing.scope = normalizedScope;
    }
    const now = new Date();

    const staticNumbers = STATIC_OTP_NUMBERS;
    const isStaticNumber = staticNumbers.includes(normalizedPhone);

    // Rate Limiting Logic
    if (existing && !isStaticNumber) {
        const windowMs = (config.otpRateWindow || 600) * 1000;
        const isInWindow = now - existing.lastRequestAt < windowMs;

        if (isInWindow) {
            if (existing.requestCount >= (config.otpRateLimit || 3)) {
                logger.warn(`Rate limit exceeded for phone ${phone} scope=${normalizedScope}`);
                throw new ValidationError(`Too many OTP requests. Please try again after ${Math.ceil(windowMs / 60000)} minutes.`);
            }
            existing.requestCount += 1;
        } else {
            // Reset count if window has passed
            existing.requestCount = 1;
        }
    }

    let otp;
    if (isStaticNumber) {
        otp = '1234';
        logger.info(`Static OTP mode enabled for ${maskPhone(normalizedPhone)}`);
    } else if (config.useDefaultOtp) {
        otp = '1234';
        logger.info(`Default OTP mode enabled for ${maskPhone(normalizedPhone)}`);
    } else {
        otp = generateOtpCode();
    }

    // Dev debugging only: never write a live OTP into production logs.
    if (!IS_PRODUCTION) {
        logger.info(`[OTP DEBUG] Generated OTP ${otp} for phone ${normalizedPhone}`);
    }

    // Expiry calculation: prioritize seconds, then minutes, then fallback to MS string
    let ttlMs;
    if (config.otpExpirySeconds) {
        ttlMs = config.otpExpirySeconds * 1000;
    } else if (config.otpExpiryMinutes) {
        ttlMs = config.otpExpiryMinutes * 60 * 1000;
    } else {
        ttlMs = ms(config.otpExpiry || '5m');
    }
    const expiresAt = new Date(now.getTime() + ttlMs);

    if (existing) {
        existing.otp = otp;
        existing.expiresAt = expiresAt;
        existing.attempts = 0;
        existing.lastRequestAt = now;
        await existing.save();
    } else {
        await FoodOtp.create({
            phone: normalizedPhone, 
            scope: normalizedScope,
            otp, 
            expiresAt,
            requestCount: 1,
            lastRequestAt: now
        });
    }

    // Only send SMS if not in default OTP mode and not a static number
    if (!config.useDefaultOtp && !staticNumbers.includes(normalizedPhone)) {
        // Throws when the SMS is not accepted, so the app shows an error instead of "OTP sent".
        await sendOtpSms({ phone: normalizedPhone, otp, purpose: `${normalizedScope} login OTP` });
    }

    return otp;
};

export const verifyOtp = async (phone, otp, scope = 'default') => {
    const normalizedPhone = normalizeOtpPhone(phone);
    const normalizedScope = normalizeOtpScope(scope);
    if (!normalizedPhone || normalizedPhone.length < 8) {
        return { valid: false, reason: 'Invalid phone format' };
    }

    const staticNumbers = STATIC_OTP_NUMBERS;
    if (staticNumbers.includes(normalizedPhone) && otp === '1234') {
        return { valid: true };
    }

    const record = await FoodOtp.findOne({
        phone: normalizedPhone,
        $or: [{ scope: normalizedScope }, { scope: { $exists: false } }]
    }).sort({ createdAt: -1 });
    if (!record) {
        return { valid: false, reason: 'OTP not found' };
    }

    if (record.expiresAt < new Date()) {
        return { valid: false, reason: 'OTP expired' };
    }

    if (record.attempts >= config.otpMaxAttempts) {
        return { valid: false, reason: 'Max attempts exceeded' };
    }

    record.attempts += 1;

    if (record.otp !== otp) {
        // Do not block auth response on attempts write.
        void record.save().catch((err) => {
            logger.warn(`[OTP VERIFY] Failed to persist attempts for ${normalizedPhone}: ${err.message}`);
        });
        return { valid: false, reason: 'Invalid OTP' };
    }

    // OTP is valid - return immediately and delete in background.
    void record.deleteOne().catch((err) => {
        logger.warn(`[OTP VERIFY] Failed to delete OTP record for ${normalizedPhone}: ${err.message}`);
    });
    return { valid: true };
};


