import mongoose from 'mongoose';

const restaurantChangeRequestSchema = new mongoose.Schema(
    {
        restaurantId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodRestaurant',
            required: true,
            index: true
        },
        requestType: {
            type: String,
            enum: ['location', 'cod'],
            required: true,
            index: true
        },
        status: {
            type: String,
            enum: ['pending', 'approved', 'rejected'],
            default: 'pending',
            index: true
        },
        /** Restaurant's current zoneId at request time (used for zone-scoped subadmin visibility). */
        zoneId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodZone',
            default: null,
            index: true
        },
        /** Snapshot of live values at request time (for before/after review). */
        currentData: {
            type: mongoose.Schema.Types.Mixed,
            default: {}
        },
        /** Requested new values; applied to FoodRestaurant only when status becomes 'approved'. */
        requestedData: {
            type: mongoose.Schema.Types.Mixed,
            default: {}
        },
        requestedAt: {
            type: Date,
            default: Date.now,
            index: true
        },
        reviewedAt: {
            type: Date,
            default: null
        },
        reviewedBy: {
            type: mongoose.Schema.Types.ObjectId,
            default: null
        },
        rejectionReason: {
            type: String,
            trim: true,
            default: ''
        }
    },
    {
        collection: 'food_restaurant_change_requests',
        timestamps: true
    }
);

restaurantChangeRequestSchema.index({ restaurantId: 1, requestType: 1, status: 1 });
restaurantChangeRequestSchema.index({ status: 1, requestedAt: -1 });
restaurantChangeRequestSchema.index({ zoneId: 1, status: 1, requestedAt: -1 });

export const FoodRestaurantChangeRequest = mongoose.model(
    'FoodRestaurantChangeRequest',
    restaurantChangeRequestSchema
);
