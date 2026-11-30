import { z } from 'zod';
import { ValidationError } from '../../../../core/auth/errors.js';

const rangeSchema = z.object({
    min: z.number().min(0),
    max: z.number().min(0),
    fee: z.number().min(0)
});

const distanceSlabAdminDeliveryCommissionSchema = z.object({
    distanceRuleId: z.string().min(1),
    isEnabled: z.boolean().optional(),
    adminDeliveryCommissionPercent: z.number().min(0).max(100).optional()
});

const deliveryPartnerIncentiveRuleSchema = z.object({
    isEnabled: z.boolean().optional(),
    minOrderAmount: z.number().min(0).optional(),
    incentivePercent: z.number().min(0).max(100).optional()
});

const additionalChargeSchema = z.object({
    _id: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    name: z.string().min(1, 'Charge name is required').max(60, 'Charge name must be 60 characters or fewer'),
    amount: z.number({ invalid_type_error: 'Charge amount must be a number' }).min(0, 'Charge amount must be 0 or greater'),
    applicableUnder: z.number({ invalid_type_error: 'Applicable under must be a number' }).min(0, 'Applicable under must be 0 or greater'),
    isEnabled: z.boolean(),
    belowMessage: z.string().max(200, 'Message must be 200 characters or fewer'),
    freeMessage: z.string().max(200, 'Message must be 200 characters or fewer'),
    freeLabel: z.string().max(20, 'Free label must be 20 characters or fewer')
});

const feeSettingsUpsertSchema = z.object({
    additionalCharges: z.array(additionalChargeSchema).optional(),
    deliveryFee: z.number().min(0).nullable().optional(),
    deliveryFeeRanges: z.array(rangeSchema).optional(),
    deliveryFeeComputationMode: z.enum(['distance_order_value']).optional(),
    distanceSlabAdminDeliveryCommission: z.array(distanceSlabAdminDeliveryCommissionSchema).optional(),
    deliveryPartnerIncentiveRule: deliveryPartnerIncentiveRuleSchema.optional(),
    freeDeliveryThreshold: z.number().min(0).nullable().optional(),
    platformFee: z.number().min(0).nullable().optional(),
    groceryFreePlatformFee: z.boolean().optional(),
    surgeTitle: z.string().optional(),
    gstRate: z.number().min(0).max(100).nullable().optional(),
    codLimit: z.number().min(0).nullable().optional(),
    codCharge: z.object({
        isEnabled: z.boolean(),
        amount: z.number({ invalid_type_error: 'COD charge must be a number' }).min(0, 'COD charge must be 0 or greater').max(1000, 'COD charge must be 1000 or less')
    }).optional(),
    prepaidDiscount: z.object({
        isEnabled: z.boolean(),
        discountType: z.enum(['percentage', 'flat']),
        value: z.number({ invalid_type_error: 'Prepaid discount value must be a number' }).min(0, 'Prepaid discount must be 0 or greater').max(10000, 'Prepaid discount must be 10000 or less'),
        minOrderAmount: z.number({ invalid_type_error: 'Min order amount must be a number' }).min(0, 'Min order amount must be 0 or greater')
    }).optional(),
    isActive: z.boolean().optional()
});

export const validateFeeSettingsUpsertDto = (body) => {
    const normalized = {
        deliveryFee:
            body?.deliveryFee === null
                ? null
                : body?.deliveryFee !== undefined
                    ? Number(body.deliveryFee)
                    : undefined,
        deliveryFeeRanges: Array.isArray(body?.deliveryFeeRanges)
            ? body.deliveryFeeRanges.map((r) => ({
                min: Number(r?.min),
                max: Number(r?.max),
                fee: Number(r?.fee)
            }))
            : undefined,
        deliveryFeeComputationMode:
            body?.deliveryFeeComputationMode !== undefined
                ? String(body.deliveryFeeComputationMode)
                : undefined,
        distanceSlabAdminDeliveryCommission: Array.isArray(body?.distanceSlabAdminDeliveryCommission)
            ? body.distanceSlabAdminDeliveryCommission.map((row) => ({
                distanceRuleId: String(row?.distanceRuleId || ''),
                isEnabled: row?.isEnabled !== undefined ? Boolean(row.isEnabled) : false,
                adminDeliveryCommissionPercent:
                    row?.adminDeliveryCommissionPercent !== undefined
                        ? Number(row.adminDeliveryCommissionPercent)
                        : 0
            }))
            : undefined,
        deliveryPartnerIncentiveRule: body?.deliveryPartnerIncentiveRule
            ? {
                isEnabled: body.deliveryPartnerIncentiveRule.isEnabled !== undefined
                    ? Boolean(body.deliveryPartnerIncentiveRule.isEnabled)
                    : false,
                minOrderAmount: body.deliveryPartnerIncentiveRule.minOrderAmount !== undefined
                    ? Number(body.deliveryPartnerIncentiveRule.minOrderAmount)
                    : 0,
                incentivePercent: body.deliveryPartnerIncentiveRule.incentivePercent !== undefined
                    ? Number(body.deliveryPartnerIncentiveRule.incentivePercent)
                    : 0,
            }
            : undefined,
        additionalCharges: Array.isArray(body?.additionalCharges)
            ? body.additionalCharges.map((c) => ({
                _id: c?._id ? String(c._id) : undefined,
                name: String(c?.name ?? '').trim(),
                amount: Number(c?.amount),
                applicableUnder: Number(c?.applicableUnder),
                isEnabled: c?.isEnabled !== false,
                belowMessage: String(c?.belowMessage ?? '').trim(),
                freeMessage: String(c?.freeMessage ?? '').trim(),
                freeLabel: String(c?.freeLabel ?? '').trim()
            }))
            : undefined,
        freeDeliveryThreshold:
            body?.freeDeliveryThreshold === null
                ? null
                : body?.freeDeliveryThreshold !== undefined
                    ? Number(body.freeDeliveryThreshold)
                    : undefined,
        platformFee:
            body?.platformFee === null ? null : body?.platformFee !== undefined ? Number(body.platformFee) : undefined,
        groceryFreePlatformFee:
            body?.groceryFreePlatformFee !== undefined ? Boolean(body.groceryFreePlatformFee) : undefined,
        surgeTitle:
            body?.surgeTitle !== undefined ? String(body.surgeTitle).trim() : undefined,
        gstRate:
            body?.gstRate === null ? null : body?.gstRate !== undefined ? Number(body.gstRate) : undefined,
        codLimit:
            body?.codLimit === null || body?.codLimit === ''
                ? null
                : body?.codLimit !== undefined
                    ? Number(body.codLimit)
                    : undefined,
        codCharge: body?.codCharge && typeof body.codCharge === 'object'
            ? {
                isEnabled: body.codCharge.isEnabled === true,
                amount: body.codCharge.amount === '' || body.codCharge.amount == null ? 0 : Number(body.codCharge.amount)
            }
            : undefined,
        prepaidDiscount: body?.prepaidDiscount && typeof body.prepaidDiscount === 'object'
            ? {
                isEnabled: body.prepaidDiscount.isEnabled === true,
                discountType: body.prepaidDiscount.discountType === 'flat' ? 'flat' : 'percentage',
                value: body.prepaidDiscount.value === '' || body.prepaidDiscount.value == null ? 0 : Number(body.prepaidDiscount.value),
                minOrderAmount: body.prepaidDiscount.minOrderAmount === '' || body.prepaidDiscount.minOrderAmount == null ? 0 : Number(body.prepaidDiscount.minOrderAmount)
            }
            : undefined,
        isActive: body?.isActive !== undefined ? Boolean(body.isActive) : undefined
    };

    const result = feeSettingsUpsertSchema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }

    // Validate ranges: min < max, non-overlapping after sorting
    const ranges = Array.isArray(result.data.deliveryFeeRanges) ? result.data.deliveryFeeRanges : undefined;
    if (ranges) {
        const sorted = [...ranges].sort((a, b) => a.min - b.min);
        for (const r of sorted) {
            if (r.min >= r.max) {
                throw new ValidationError('Each range must have min less than max');
            }
        }
        for (let i = 1; i < sorted.length; i++) {
            const prev = sorted[i - 1];
            const cur = sorted[i];
            if (cur.min < prev.max) {
                throw new ValidationError('Delivery fee ranges must not overlap');
            }
        }
        result.data.deliveryFeeRanges = sorted;
    }

    if (Array.isArray(result.data.distanceSlabAdminDeliveryCommission)) {
        const dedupe = new Set();
        result.data.distanceSlabAdminDeliveryCommission = result.data.distanceSlabAdminDeliveryCommission.map((row) => {
            if (dedupe.has(row.distanceRuleId)) {
                throw new ValidationError('Duplicate distanceRuleId found in admin delivery commission config');
            }
            dedupe.add(row.distanceRuleId);
            const pct = Math.round((Number(row.adminDeliveryCommissionPercent || 0) * 100)) / 100;
            return {
                distanceRuleId: row.distanceRuleId,
                isEnabled: row.isEnabled === true,
                adminDeliveryCommissionPercent: pct
            };
        });
    }

    if (result.data.deliveryPartnerIncentiveRule) {
        result.data.deliveryPartnerIncentiveRule = {
            isEnabled: result.data.deliveryPartnerIncentiveRule.isEnabled === true,
            minOrderAmount: Math.round((Number(result.data.deliveryPartnerIncentiveRule.minOrderAmount || 0)) * 100) / 100,
            incentivePercent: Math.round((Number(result.data.deliveryPartnerIncentiveRule.incentivePercent || 0)) * 100) / 100,
        };
    }

    if (result.data.codCharge) {
        result.data.codCharge.amount = Math.round(result.data.codCharge.amount * 100) / 100;
    }

    if (result.data.prepaidDiscount) {
        const pd = result.data.prepaidDiscount;
        if (pd.discountType === 'percentage' && pd.value > 100) {
            throw new ValidationError('Prepaid discount percentage cannot exceed 100%');
        }
        if (pd.isEnabled && pd.value <= 0) {
            throw new ValidationError('Prepaid discount value must be greater than 0 when enabled');
        }
        result.data.prepaidDiscount = {
            isEnabled: pd.isEnabled === true,
            discountType: pd.discountType,
            value: Math.round(pd.value * 100) / 100,
            minOrderAmount: Math.round(pd.minOrderAmount * 100) / 100,
        };
    }

    return result.data;
};

