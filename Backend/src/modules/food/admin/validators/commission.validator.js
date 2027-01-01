import { z } from 'zod';
import mongoose from 'mongoose';
import { ValidationError } from '../../../../core/auth/errors.js';
import { isValidTimeString } from '../../utils/zoneOrderingSchedule.js';
import { AUTO_SURGE_DEFAULTS, withAutoSurgeDefaults } from '../../utils/zoneSurge.js';

const restaurantCommissionUpsertSchema = z.object({
    restaurantId: z.string().min(1, 'Restaurant is required'),
    defaultCommission: z.object({
        type: z.enum(['percentage', 'amount']).default('percentage'),
        value: z.number().min(0, 'Commission value must be 0 or greater')
    }),
    notes: z.string().optional().or(z.literal(''))
});

export const validateRestaurantCommissionUpsertDto = (body) => {
    const normalized = {
        restaurantId: body?.restaurantId ? String(body.restaurantId) : '',
        defaultCommission: {
            type: body?.defaultCommission?.type,
            value: Number(body?.defaultCommission?.value)
        },
        notes: body?.notes != null ? String(body.notes) : ''
    };

    const result = restaurantCommissionUpsertSchema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }
    if (!mongoose.Types.ObjectId.isValid(result.data.restaurantId)) {
        throw new ValidationError('Invalid restaurantId');
    }
    if (result.data.defaultCommission.type === 'percentage' && (result.data.defaultCommission.value < 0 || result.data.defaultCommission.value > 100)) {
        throw new ValidationError('Percentage must be between 0-100');
    }
    return {
        restaurantId: result.data.restaurantId,
        defaultCommission: result.data.defaultCommission,
        notes: result.data.notes ? result.data.notes.trim() : ''
    };
};

const toggleBoolSchema = z.object({
    status: z.boolean().optional()
});

export const validateOptionalStatusDto = (body) => {
    const result = toggleBoolSchema.safeParse(body || {});
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }
    return result.data;
};

const deliveryRuleSchema = z.object({
    name: z.string().optional().or(z.literal('')),
    minDistance: z.number().min(0, 'Minimum distance must be 0 or greater'),
    maxDistance: z.number().nullable().optional(),
    userDeliveryFee: z.number().min(0, 'User delivery fee must be 0 or greater'),
    commissionPerKm: z.number().min(0, 'Commission per km must be 0 or greater'),
    basePayout: z.number().min(0, 'Base payout must be 0 or greater'),
    status: z.boolean().optional()
});

export const validateDeliveryCommissionRuleDto = (body) => {
    const normalized = {
        name: body?.name != null ? String(body.name) : '',
        minDistance: Number(body?.minDistance),
        maxDistance: body?.maxDistance === null || body?.maxDistance === undefined || body?.maxDistance === '' ? null : Number(body.maxDistance),
        userDeliveryFee: body?.userDeliveryFee === undefined ? Number(body?.commissionPerKm) : Number(body?.userDeliveryFee),
        commissionPerKm: Number(body?.commissionPerKm),
        basePayout: Number(body?.basePayout),
        status: body?.status
    };
    const result = deliveryRuleSchema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }
    return {
        name: result.data.name ? result.data.name.trim() : '',
        minDistance: result.data.minDistance,
        maxDistance: result.data.maxDistance ?? null,
        userDeliveryFee: result.data.userDeliveryFee,
        commissionPerKm: result.data.commissionPerKm,
        basePayout: result.data.basePayout,
        status: typeof result.data.status === 'boolean' ? result.data.status : undefined
    };
};

const surgeTimeSchema = z.string().refine(isValidTimeString, 'Night surge time must be in HH:mm format');
const autoSurgeSchema = (label, extra = {}) =>
    z
        .object({
            isEnabled: z.boolean(),
            amount: z
                .number({ invalid_type_error: `${label} amount must be a number` })
                .min(0, `${label} amount must be 0 or greater`),
            title: z.string().trim().max(40, `${label} title must be 40 characters or fewer`),
            ...extra
        })
        .refine((s) => !s.isEnabled || s.amount > 0, `Set the ${label} amount before turning it on`);

const autoSurgesSchema = z.object({
    rain: autoSurgeSchema('Rain surge'),
    hot: autoSurgeSchema('Heat surge', {
        minTempC: z
            .number({ invalid_type_error: 'Heat surge temperature must be a number' })
            .min(20, 'Heat surge temperature must be at least 20°C')
            .max(60, 'Heat surge temperature must be 60°C or less')
    }),
    night: autoSurgeSchema('Night surge', { startTime: surgeTimeSchema, endTime: surgeTimeSchema }).refine(
        (s) => s.startTime !== s.endTime,
        'Night surge start and end time cannot be the same'
    )
});

const normalizeAutoSurges = (input) =>
    Object.fromEntries(
        Object.entries(withAutoSurgeDefaults(input)).map(([type, s]) => [
            type,
            {
                ...s,
                isEnabled: s.isEnabled === true,
                amount: Math.round(Number(s.amount) * 100) / 100,
                title: String(s.title).trim() || AUTO_SURGE_DEFAULTS[type].title,
                ...(type === 'hot' ? { minTempC: Number(s.minTempC) } : {})
            }
        ])
    );

const zoneSurgeUpsertSchema = z.object({
    autoSurges: autoSurgesSchema.optional(),
    zoneId: z.string().min(1, 'zoneId is required'),
    isEnabled: z.boolean().optional(),
    surgeAmount: z.number().min(0, 'surgeAmount must be 0 or greater'),
    surgeTitle: z.string().optional()
});

export const validateZoneSurgeUpsertDto = (body) => {
    const normalized = {
        zoneId: body?.zoneId ? String(body.zoneId) : '',
        isEnabled: body?.isEnabled,
        // Left untouched when the client does not send it (older screens only edit the manual surge).
        autoSurges: body?.autoSurges && typeof body.autoSurges === 'object' ? normalizeAutoSurges(body.autoSurges) : undefined,
        surgeAmount: Number(body?.surgeAmount),
        surgeTitle: body?.surgeTitle != null ? String(body.surgeTitle).trim() : undefined
    };
    const result = zoneSurgeUpsertSchema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }
    if (!mongoose.Types.ObjectId.isValid(result.data.zoneId)) {
        throw new ValidationError('Invalid zoneId');
    }
    const rounded = Math.round((Number(result.data.surgeAmount) || 0) * 100) / 100;
    return {
        zoneId: result.data.zoneId,
        isEnabled: typeof result.data.isEnabled === 'boolean' ? result.data.isEnabled : undefined,
        surgeAmount: rounded,
        surgeTitle: result.data.surgeTitle ? result.data.surgeTitle.trim() : undefined,
        autoSurges: result.data.autoSurges
    };
};
