import { z } from 'zod';
import mongoose from 'mongoose';
import { ValidationError } from '../../../../core/auth/errors.js';

const createOfferSchema = z.object({
    couponCode: z.string().min(1, 'Coupon code is required'),
    discountType: z.enum(['percentage', 'flat-price']).default('percentage'),
    discountValue: z.number().positive('Discount value must be greater than 0'),
    customerScope: z.enum(['all', 'first-time']).default('all'),
    restaurantScope: z.enum(['all', 'selected']).default('all'),
    restaurantId: z.string().optional(),
    endDate: z.string().nullable().optional().or(z.literal('')).or(z.undefined()),
    startDate: z.string().nullable().optional().or(z.literal('')).or(z.undefined()),
    minOrderValue: z.number().min(0).nullable().optional(),
    maxDiscount: z.number().min(0).nullable().optional(),
    usageLimit: z.number().min(0).nullable().optional(),
    perUserLimit: z.number().min(0).nullable().optional(),
    isFirstOrderOnly: z.boolean().optional(),
    status: z.enum(['active', 'paused', 'inactive']).optional()
});

const parseOptionalNumber = (val) => {
    if (val === null || val === '') return null;
    if (val === undefined) return undefined;
    return Number(val);
};

const parseOfferDto = (body, { isUpdate = false } = {}) => {
    const normalized = {
        ...body,
        couponCode: typeof body?.couponCode === 'string' ? body.couponCode.trim() : body?.couponCode,
        discountType: body?.discountType,
        discountValue: Number(body?.discountValue),
        customerScope: body?.customerScope,
        restaurantScope: body?.restaurantScope,
        restaurantId: body?.restaurantId ? String(body.restaurantId) : undefined,
        endDate: body?.endDate === null ? null : body?.endDate ? String(body.endDate) : (isUpdate ? null : undefined),
        startDate: body?.startDate === null ? null : body?.startDate ? String(body.startDate) : (isUpdate ? null : undefined),
        minOrderValue: parseOptionalNumber(body?.minOrderValue),
        maxDiscount: parseOptionalNumber(body?.maxDiscount),
        usageLimit: parseOptionalNumber(body?.usageLimit),
        perUserLimit: parseOptionalNumber(body?.perUserLimit),
        isFirstOrderOnly: body?.isFirstOrderOnly !== undefined ? Boolean(body.isFirstOrderOnly) : undefined,
        status: body?.status !== undefined ? String(body.status) : undefined
    };

    const result = createOfferSchema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }

    if (result.data.restaurantScope === 'selected') {
        if (!result.data.restaurantId || !mongoose.Types.ObjectId.isValid(result.data.restaurantId)) {
            throw new ValidationError('Valid restaurantId is required for selected restaurant scope');
        }
    }

    const endDate = result.data.endDate ? new Date(`${result.data.endDate}T00:00:00.000Z`) : (result.data.endDate === null ? null : undefined);
    if (endDate && Number.isNaN(endDate.getTime())) {
        throw new ValidationError('Invalid endDate');
    }
    const startDate = result.data.startDate ? new Date(`${result.data.startDate}T00:00:00.000Z`) : (result.data.startDate === null ? null : undefined);
    if (startDate && Number.isNaN(startDate.getTime())) {
        throw new ValidationError('Invalid startDate');
    }
    if (endDate && startDate && endDate.getTime() < startDate.getTime()) {
        throw new ValidationError('endDate must be on or after startDate');
    }
    if (!isUpdate && endDate && endDate.getTime() <= Date.now()) {
        throw new ValidationError('endDate must be a future date');
    }
    // Business rule: percentage coupon must have maxDiscount; flat ignores it
    let maxDiscount = result.data.maxDiscount;
    if (result.data.discountType === 'percentage') {
        if (maxDiscount === undefined || maxDiscount === null || Number.isNaN(Number(maxDiscount))) {
            throw new ValidationError('maxDiscount is required for percentage coupons');
        }
        maxDiscount = Math.max(0, Number(maxDiscount) || 0);
    } else {
        maxDiscount = isUpdate ? null : undefined; // ignore for flat-price
    }

    return {
        couponCode: result.data.couponCode.trim().toUpperCase(),
        discountType: result.data.discountType,
        discountValue: result.data.discountValue,
        customerScope: result.data.customerScope,
        restaurantScope: result.data.restaurantScope,
        restaurantId: result.data.restaurantScope === 'selected' ? result.data.restaurantId : undefined,
        endDate,
        startDate,
        minOrderValue: result.data.minOrderValue,
        maxDiscount,
        usageLimit: result.data.usageLimit,
        perUserLimit: result.data.perUserLimit,
        isFirstOrderOnly: result.data.isFirstOrderOnly,
        ...(result.data.status !== undefined ? { status: result.data.status } : {})
    };
};

export const validateCreateOfferDto = (body) => parseOfferDto(body, { isUpdate: false });

export const validateUpdateOfferDto = (body) => parseOfferDto(body, { isUpdate: true });

const cartVisibilitySchema = z.object({
    itemId: z.string().min(1, 'itemId is required'),
    showInCart: z.boolean()
});

export const validateUpdateOfferCartVisibilityDto = (body) => {
    const result = cartVisibilitySchema.safeParse(body || {});
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }
    return result.data;
};
