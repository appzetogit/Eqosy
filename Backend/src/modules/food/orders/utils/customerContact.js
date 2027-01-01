/**
 * Restaurants never get a customer's phone number: it is removed on the server from everything they are sent
 * (API responses and live events), so it cannot be read from the app's data either.
 * The restaurant's own number and the delivery partner's number are left alone.
 */
const CUSTOMER_PHONE_KEYS = new Set(['customerPhone', 'userPhone', 'recipientPhone']);
/** Objects that describe the customer or the person receiving the order. */
const CUSTOMER_OBJECT_KEYS = new Set(['userId', 'user', 'customer', 'recipient', 'bookedBy', 'deliveryAddress', 'customerAddress', 'address']);
const PHONE_KEYS = new Set(['phone', 'phoneNumber', 'mobile', 'mobileNumber', 'contactPhone', 'contactNumber', 'alternatePhone']);

function strip(value, insideCustomer) {
    if (Array.isArray(value)) return value.map((item) => strip(item, insideCustomer));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, child] of Object.entries(value)) {
        if (CUSTOMER_PHONE_KEYS.has(key)) continue;
        if (insideCustomer && PHONE_KEYS.has(key)) continue;
        out[key] = strip(child, insideCustomer || CUSTOMER_OBJECT_KEYS.has(key));
    }
    return out;
}

/** Returns a plain copy of an order, booking or response body without the customer's phone number. */
export function withoutCustomerPhone(payload) {
    if (payload === undefined || payload === null) return payload;
    // The JSON round trip turns Mongoose documents, ids and dates into exactly what would be sent anyway.
    return strip(JSON.parse(JSON.stringify(payload)), false);
}

/** Express middleware for restaurant routes that return orders or bookings. */
export function hideCustomerPhone(_req, res, next) {
    const json = res.json.bind(res);
    res.json = (body) => json(withoutCustomerPhone(body));
    next();
}
