import mongoose from 'mongoose';

const coordinateSchema = new mongoose.Schema(
    {
        latitude: { type: Number, required: true },
        longitude: { type: Number, required: true }
    },
    { _id: false }
);

const zoneSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            trim: true,
            index: true
        },
        zoneName: {
            type: String,
            trim: true
        },
        country: {
            type: String,
            required: true,
            trim: true,
            default: 'India',
            index: true
        },
        /** Display label e.g. city/area; optional, can mirror name */
        serviceLocation: {
            type: String,
            trim: true
        },
        unit: {
            type: String,
            enum: ['kilometer', 'miles'],
            default: 'kilometer'
        },
        coordinates: {
            type: [coordinateSchema],
            required: true,
            validate: {
                validator(v) {
                    return Array.isArray(v) && v.length >= 3;
                },
                message: 'Zone must have at least 3 coordinates (polygon).'
            }
        },
        isActive: {
            type: Boolean,
            default: true,
            index: true
        },
        /** Admin can pause new orders for a whole zone (e.g. heavy rain). Users see orderingPausedMessage. */
        orderingPaused: {
            type: Boolean,
            default: false,
            index: true
        },
        orderingPausedMessage: {
            type: String,
            trim: true,
            default: ''
        },
        orderingPausedAt: { type: Date, default: null },
        orderingPausedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
        /** Daily auto open/close for ordering. A manual pause (orderingPaused) always overrides this. */
        orderingSchedule: {
            enabled: { type: Boolean, default: false },
            openTime: { type: String, default: '09:00' },
            closeTime: { type: String, default: '23:00' },
            timezone: { type: String, default: 'Asia/Kolkata' }
        }
    },
    {
        collection: 'food_zones',
        timestamps: true
    }
);

zoneSchema.index({ isActive: 1, name: 1 });
zoneSchema.index({ country: 1, name: 1 });

export const FoodZone = mongoose.model('FoodZone', zoneSchema);
