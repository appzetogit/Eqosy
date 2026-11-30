import mongoose from 'mongoose';

const deliveryFeeRangeSchema = new mongoose.Schema(
    {
        min: { type: Number, required: true, min: 0 },
        max: { type: Number, required: true, min: 0 },
        fee: { type: Number, required: true, min: 0 }
    },
    { _id: false }
);

// Admin-defined extra charge, e.g. "Small Cart Charge": `amount` is charged while the item total
// is below `applicableUnder`, and waived once the item total reaches it.
const additionalChargeSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 60 },
    amount: { type: Number, required: true, min: 0 },
    applicableUnder: { type: Number, required: true, min: 0 },
    isEnabled: { type: Boolean, default: true },
    // Customer-facing texts, all admin-defined. Placeholders: {name} {amount} {threshold} {remaining}.
    // Empty means "use the system default wording" (resolved on the server).
    belowMessage: { type: String, default: '', trim: true, maxlength: 200 },
    freeMessage: { type: String, default: '', trim: true, maxlength: 200 },
    freeLabel: { type: String, default: '', trim: true, maxlength: 20 }
});

const feeSettingsSchema = new mongoose.Schema(
    {
        // No defaults here; admin must explicitly configure values.
        deliveryFee: { type: Number, min: 0 },
        deliveryFeeRanges: { type: [deliveryFeeRangeSchema], default: [] },
        deliveryFeeComputationMode: {
            type: String,
            enum: ['order_value_range', 'distance_order_value'],
            default: 'distance_order_value'
        },
        distanceOrderDeliveryFeeRules: {
            type: [
                new mongoose.Schema(
                    {
                        distanceRuleId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodDeliveryCommissionRule', required: true },
                        priceSlabs: {
                            type: [
                                new mongoose.Schema(
                                    {
                                        minOrderValue: { type: Number, required: true, min: 0 },
                                        maxOrderValue: { type: Number, required: true, min: 0 },
                                        deliveryFee: { type: Number, required: true, min: 0 },
                                        isActive: { type: Boolean, default: true }
                                    },
                                    { _id: false }
                                )
                            ],
                            default: []
                        }
                    },
                    { _id: false }
                )
            ],
            default: []
        },
        distanceSlabAdminDeliveryCommission: {
            type: [
                new mongoose.Schema(
                    {
                        distanceRuleId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodDeliveryCommissionRule', required: true },
                        isEnabled: { type: Boolean, default: false },
                        adminDeliveryCommissionPercent: { type: Number, min: 0, max: 100, default: 0 }
                    },
                    { _id: false }
                )
            ],
            default: []
        },
        deliveryPartnerIncentiveRule: {
            type: new mongoose.Schema(
                {
                    isEnabled: { type: Boolean, default: false },
                    minOrderAmount: { type: Number, min: 0, default: 0 },
                    incentivePercent: { type: Number, min: 0, max: 100, default: 0 }
                },
                { _id: false }
            ),
            default: {
                isEnabled: false,
                minOrderAmount: 0,
                incentivePercent: 0
            }
        },
        freeDeliveryThreshold: { type: Number, min: 0 },
        platformFee: { type: Number, min: 0 },
        groceryFreePlatformFee: { type: Boolean, default: false },
        surgeTitle: { type: String, default: 'Surge Charge', trim: true },
        additionalCharges: { type: [additionalChargeSchema], default: [] },
        gstRate: { type: Number, min: 0, max: 100 },
        codLimit: { type: Number, min: 0 },
        // COD handling charge added to Cash on Delivery orders only (never shown on online/wallet orders).
        // The amount goes to the delivery partner who verifies the order; 18% GST is charged on top of it.
        codCharge: {
            type: new mongoose.Schema(
                {
                    isEnabled: { type: Boolean, default: false },
                    amount: { type: Number, min: 0, default: 0 }
                },
                { _id: false }
            ),
            default: () => ({ isEnabled: false, amount: 0 })
        },
        // Discount given to prepaid (online / wallet) orders only, calculated on item subtotal.
        prepaidDiscount: {
            type: new mongoose.Schema(
                {
                    isEnabled: { type: Boolean, default: false },
                    discountType: { type: String, enum: ['percentage', 'flat'], default: 'percentage' },
                    value: { type: Number, min: 0, default: 0 },
                    minOrderAmount: { type: Number, min: 0, default: 0 }
                },
                { _id: false }
            ),
            default: () => ({ isEnabled: false, discountType: 'percentage', value: 0, minOrderAmount: 0 })
        },
        // Which payment options customers may use at checkout (all open by default).
        paymentMethods: {
            type: new mongoose.Schema(
                {
                    cash: { type: Boolean, default: true },
                    online: { type: Boolean, default: true },
                    wallet: { type: Boolean, default: true }
                },
                { _id: false }
            ),
            default: () => ({ cash: true, online: true, wallet: true })
        },
        isActive: { type: Boolean, default: true, index: true }
    },
    { collection: 'food_fee_settings', timestamps: true }
);

feeSettingsSchema.index({ isActive: 1, createdAt: -1 });

export const FoodFeeSettings = mongoose.model('FoodFeeSettings', feeSettingsSchema);

