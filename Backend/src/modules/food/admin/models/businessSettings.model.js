import mongoose from 'mongoose';

const businessSettingsSchema = new mongoose.Schema(
    {
        companyName: { type: String, required: true, default: 'Eqosy' },
        email: { type: String, required: true, default: 'admin@eqosy.com' },
        phone: {
            countryCode: { type: String, default: '+91' },
            number: { type: String, default: '' }
        },
        address: { type: String, default: '' },
        state: { type: String, default: '' },
        pincode: { type: String, default: '' },
        region: { type: String, default: 'India' },
        logo: {
            url: { type: String, default: '' },
            publicId: { type: String, default: '' }
        },
        favicon: {
            url: { type: String, default: '' },
            publicId: { type: String, default: '' }
        },
        // Per-app logos: { restaurant|delivery|taxiDriver: { url, publicId } }. Empty = app uses its bundled default.
        appLogos: { type: mongoose.Schema.Types.Mixed, default: {} },
        themeColor: { type: String, default: '' },
        landingThemeColor: { type: String, default: '' },
        sidebarTextColor: { type: String, default: '' },
        // Per-app color combinations: { admin|user|delivery|restaurant|taxiUser|taxiDriver: { primary, secondary } }
        appColors: { type: mongoose.Schema.Types.Mixed, default: {} }
    },
    { timestamps: true }
);

export const FoodBusinessSettings = mongoose.model('FoodBusinessSettings', businessSettingsSchema);

