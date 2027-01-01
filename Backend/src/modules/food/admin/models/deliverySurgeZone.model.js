import mongoose from 'mongoose';

const autoSurgeFields = {
    isEnabled: { type: Boolean, default: false },
    amount: { type: Number, default: 0, min: 0 },
    title: { type: String, trim: true, maxlength: 40 }
};

const deliverySurgeZoneSchema = new mongoose.Schema(
    {
        zoneId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodZone',
            required: true,
            unique: true,
            index: true
        },
        isEnabled: { type: Boolean, default: false, index: true },
        surgeAmount: { type: Number, default: 0, min: 0 },
        surgeTitle: { type: String, default: 'Surge Charge', trim: true },
        // Automatic surges, charged only while the condition is true in the zone (see utils/zoneSurge.js).
        autoSurges: {
            rain: { ...autoSurgeFields },
            hot: { ...autoSurgeFields, minTempC: { type: Number } },
            night: { ...autoSurgeFields, startTime: { type: String }, endTime: { type: String } }
        },
        // Last weather reading for the zone, written by surgeWeather.service.js.
        weather: {
            isRaining: { type: Boolean },
            tempC: { type: Number },
            description: { type: String },
            checkedAt: { type: Date }
        },
        updatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodUser',
            default: null
        }
    },
    { collection: 'food_delivery_surge_zones', timestamps: true }
);

deliverySurgeZoneSchema.index({ createdAt: -1 });

export const FoodDeliverySurgeZone = mongoose.model('FoodDeliverySurgeZone', deliverySurgeZoneSchema);
