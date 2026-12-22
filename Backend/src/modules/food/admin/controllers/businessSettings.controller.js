import { FoodBusinessSettings } from '../models/businessSettings.model.js';
import { sendResponse } from '../../../../utils/response.js';

// Logos/favicons are stored directly in the database as compact data URLs,
// so saving from the admin panel never depends on Cloudinary or disk storage.
async function toDbImage(buffer, maxSize) {
    let out = buffer;
    let mime = 'image/png';
    try {
        const { default: sharp } = await import('sharp');
        out = await sharp(buffer)
            .rotate()
            .resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 90 })
            .toBuffer();
        mime = 'image/webp';
    } catch (_) {
        if (buffer.length > 1024 * 1024) throw new Error('Image is too large to store (max 1MB without compression)');
    }
    return { url: `data:${mime};base64,${out.toString('base64')}`, publicId: '' };
}

const APP_LOGO_KEYS = ['restaurant', 'delivery', 'taxiDriver'];

export async function getBusinessSettings(req, res, next) {
    try {
        let settings = await FoodBusinessSettings.findOne().lean();
        if (!settings) {
            // Create default settings if none exist
            settings = await FoodBusinessSettings.create({
                companyName: 'Eqosy',
                email: 'admin@eqosy.com'
            });
        }
        return sendResponse(res, 200, 'Business settings fetched successfully', settings);
    } catch (error) {
        return sendResponse(res, 200, 'Business settings fetched successfully', {
            companyName: 'Eqosy',
            email: 'admin@eqosy.com',
            phone: { countryCode: '+91', number: '' }
        });
    }
}

export async function updateBusinessSettings(req, res, next) {
    try {
        const data = req.body.data ? JSON.parse(req.body.data) : {};
        const { companyName, email, phoneCountryCode, phoneNumber, address, state, pincode, region } = data;

        // Validate only the fields that were sent, so a color-only save from Global Settings works.
        if (companyName !== undefined && (!companyName || companyName.trim().length < 2 || companyName.trim().length > 50)) {
            return res.status(400).json({ success: false, message: 'Company name must be between 2 and 50 characters' });
        }
        if (email !== undefined && (!email || email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
            return res.status(400).json({ success: false, message: 'Invalid email address (max 100 characters)' });
        }
        if (phoneNumber !== undefined && (!phoneNumber || !/^\d{7,15}$/.test(phoneNumber.trim()))) {
            return res.status(400).json({ success: false, message: 'Invalid phone number (7-15 digits required)' });
        }
        if (address && address.length > 250) {
            return res.status(400).json({ success: false, message: 'Address is too long (max 250 characters)' });
        }
        if (state && state.length > 50) {
            return res.status(400).json({ success: false, message: 'State name is too long (max 50 characters)' });
        }
        if (pincode && !/^\d{4,10}$/.test(pincode.trim())) {
            return res.status(400).json({ success: false, message: 'Invalid pincode (4-10 digits required)' });
        }

        let settings = await FoodBusinessSettings.findOne();
        if (!settings) {
            settings = new FoodBusinessSettings();
        }

        if (companyName) settings.companyName = companyName;
        if (email) settings.email = email;
        if (phoneCountryCode || phoneNumber) {
            settings.phone = {
                countryCode: phoneCountryCode || settings.phone?.countryCode || '+91',
                number: phoneNumber || settings.phone?.number || ''
            };
        }
        if (address !== undefined) settings.address = address;
        if (state !== undefined) settings.state = state;
        if (pincode !== undefined) settings.pincode = pincode;
        if (region) settings.region = region;

        const hexColor = /^#([0-9a-fA-F]{6})$/;
        for (const key of ['themeColor', 'landingThemeColor', 'sidebarTextColor']) {
            if (data[key] === undefined) continue;
            const value = String(data[key] || '').trim();
            if (value && !hexColor.test(value)) {
                return res.status(400).json({ success: false, message: `Invalid color for ${key} (use #RRGGBB)` });
            }
            settings[key] = value;
        }

        if (data.appColors && typeof data.appColors === 'object') {
            const appKeys = ['admin', 'user', 'delivery', 'restaurant', 'taxiUser', 'taxiDriver'];
            const next = {};
            for (const key of appKeys) {
                const entry = data.appColors[key];
                if (!entry) continue;
                const primary = String(entry.primary || '').trim();
                const secondary = String(entry.secondary || '').trim();
                if ((primary && !hexColor.test(primary)) || (secondary && !hexColor.test(secondary))) {
                    return res.status(400).json({ success: false, message: `Invalid color for ${key} (use #RRGGBB)` });
                }
                next[key] = { primary, secondary };
            }
            settings.appColors = next;
            settings.markModified('appColors');
        }

        // Handle file uploads
        if (req.files) {
            if (req.files.logo) {
                settings.logo = await toDbImage(req.files.logo[0].buffer, 640);
            }
            for (const key of APP_LOGO_KEYS) {
                const file = req.files[`logo_${key}`]?.[0];
                if (!file) continue;
                settings.appLogos = {
                    ...(settings.appLogos || {}),
                    [key]: await toDbImage(file.buffer, 640)
                };
                settings.markModified('appLogos');
            }
            if (req.files.favicon) {
                settings.favicon = await toDbImage(req.files.favicon[0].buffer, 256);
            }
        }

        if (Array.isArray(data.removeAppLogos) && data.removeAppLogos.length) {
            const next = { ...(settings.appLogos || {}) };
            for (const key of data.removeAppLogos) {
                if (APP_LOGO_KEYS.includes(key)) delete next[key];
            }
            settings.appLogos = next;
            settings.markModified('appLogos');
        }

        await settings.save();
        return sendResponse(res, 200, 'Business settings updated successfully', settings);
    } catch (error) {
        next(error);
    }
}

