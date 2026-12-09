/**
 * Shopify Admin API client for creating orders
 */

const SHOPIFY_STORE_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
const SHOPIFY_ADMIN_ACCESS_TOKEN = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;

// 3-decimal currencies: Stripe stores amounts with multiplier 1000 (not 100)
const THREE_DECIMAL_CURRENCIES = ['BHD', 'KWD', 'OMR'];

/**
 * Get the correct divisor for converting Stripe smallest-unit amounts to decimal.
 * BHD, KWD, OMR use 3 decimal places (divisor 1000), all others use 2 (divisor 100).
 */
function getCurrencyDivisor(currency) {
    return THREE_DECIMAL_CURRENCIES.includes(currency?.toUpperCase()) ? 1000 : 100;
}

/**
 * Get the correct number of decimal places for a currency.
 */
function getCurrencyDecimals(currency) {
    return THREE_DECIMAL_CURRENCIES.includes(currency?.toUpperCase()) ? 3 : 2;
}

/**
 * Map UAE emirate names from Stripe to Shopify province codes.
 * Shopify requires a valid province CODE for UAE billing/shipping, otherwise it
 * silently drops the whole address ("No billing address provided").
 *
 * Stripe sends the emirate in whatever script/language the customer typed — in
 * practice it comes through in ARABIC for UAE customers (e.g. "أبو ظبي"), while
 * the earlier version of this map only had English names, so nothing matched and
 * the raw Arabic string was forwarded to Shopify and rejected. We now cover both
 * English and Arabic variants for all 7 emirates. (Keys are compared lower-cased
 * and trimmed; Arabic has no case so it matches as-is.)
 */
const UAE_PROVINCE_MAP = {
    // Abu Dhabi
    'abu dhabi': 'AZ',
    'abu zaby': 'AZ',
    'أبو ظبي': 'AZ',
    'ابو ظبي': 'AZ',
    // Ajman
    'ajman': 'AJ',
    'عجمان': 'AJ',
    // Fujairah
    'fujairah': 'FU',
    'al fujairah': 'FU',
    'الفجيرة': 'FU',
    'الفجيره': 'FU',
    // Ras Al Khaimah
    'ras al-khaimah': 'RK',
    'ras al khaimah': 'RK',
    'رأس الخيمة': 'RK',
    'راس الخيمة': 'RK',
    // Sharjah
    'sharjah': 'SH',
    'al sharjah': 'SH',
    'الشارقة': 'SH',
    'الشارقه': 'SH',
    // Dubai
    'dubai': 'DU',
    'دبي': 'DU',
    'دبى': 'DU',
    // Umm Al Quwain
    'umm al-quwain': 'UQ',
    'umm al quwain': 'UQ',
    'أم القيوين': 'UQ',
    'ام القيوين': 'UQ',
};

/**
 * The 7 valid UAE Shopify province codes. Used as a safety check so we never
 * forward an invalid province to Shopify (which would make it drop the address).
 */
const UAE_VALID_CODES = ['AZ', 'AJ', 'FU', 'RK', 'SH', 'DU', 'UQ'];

/**
 * Clean an emirate string before matching:
 *  - lower-case + trim
 *  - strip a leading "إمارة" / "امارة" ("Emirate of …") prefix that Stripe
 *    sometimes includes, e.g. "إمارة دبيّ" -> "دبيّ", "إمارة الشارقة" -> "الشارقة"
 *  - drop the Arabic shadda (ّ) that occasionally trails the name ("دبيّ" -> "دبي")
 */
function cleanEmirate(value) {
    return String(value)
        .toLowerCase()
        .trim()
        .replace(/^(إمارة|امارة)\s+/, '') // remove "Emirate of" prefix
        .replace(/ّ/g, '')           // remove Arabic shadda diacritic
        .trim();
}

/**
 * Normalize province/state for Shopify. For UAE, map emirate names (English or
 * Arabic, with or without an "Emirate of" prefix) to the Shopify province code.
 *
 * IMPORTANT: for UAE we only ever return a VALID province code. If we cannot
 * confidently map the emirate, we return '' rather than a raw/invalid string —
 * an empty province keeps the rest of the address intact in Shopify, whereas an
 * invalid province makes Shopify discard the whole billing/shipping address.
 *
 * Non-UAE countries are unchanged: their state is returned exactly as before.
 */
function normalizeProvince(country, state, city) {
    if (country === 'AE') {
        // Try state first, then city (Stripe sometimes puts the emirate in city).
        const candidates = [state, city].filter(Boolean);
        for (const candidate of candidates) {
            const mapped = UAE_PROVINCE_MAP[cleanEmirate(candidate)];
            if (mapped) return mapped;
        }
        // If the raw value already IS a valid 2-letter code (e.g. "DU"), keep it.
        for (const candidate of candidates) {
            const code = String(candidate).trim().toUpperCase();
            if (UAE_VALID_CODES.includes(code)) return code;
        }
        // Couldn't map it — return '' so Shopify keeps the rest of the address
        // instead of dropping it over an invalid province.
        return '';
    }
    return state || '';
}

/**
 * Create an order in Shopify after successful Stripe payment
 * @param {Object} orderData - Order details from Stripe checkout
 * @returns {Object} Created Shopify order
 */
async function createShopifyOrder(orderData) {
    const {
        customer,
        lineItems,
        shippingAddress,
        currency,
        totalAmount,
        stripePaymentIntentId,
        shippingCost,
        discountCode,
        discountAmount,
    } = orderData;

    // Guard: never create $0 orders (Stripe should never send these, but defend anyway)
    if (!totalAmount || totalAmount <= 0) {
        console.log('SKIPPING: Refusing to create $0 Shopify order (totalAmount:', totalAmount, ')');
        return { order: null, skipped: true };
    }

    // Keep ALL line items including $0 freebies/samples so the Shopify order reflects
    // what the customer actually received. Only the order total must be > 0.
    const validLineItems = lineItems;
    if (validLineItems.length === 0) {
        console.log('SKIPPING: No line items, refusing to create Shopify order');
        return { order: null, skipped: true };
    }

    // Use correct divisor based on currency (1000 for BHD/KWD/OMR, 100 for all others)
    const divisor = getCurrencyDivisor(currency);
    const decimals = getCurrencyDecimals(currency);
    console.log(`Currency: ${currency}, divisor: ${divisor}, decimals: ${decimals}`);

    // Normalize province for UAE addresses
    const province = normalizeProvince(
        shippingAddress.country,
        shippingAddress.state,
        shippingAddress.city
    );

    // Safety net for Shopify's required address fields (last_name, address1,
    // city, country). Shopify silently DROPS the whole shipping/billing address
    // if any of these is empty. The webhook already fills these, but we guard
    // here too (defense in depth) so a UAE order — where Stripe may not collect
    // a city — never loses its address. We only fill blanks; real values are
    // left untouched.
    const GCC_CITY_FALLBACK = { AE: 'Dubai', SA: 'Riyadh', KW: 'Kuwait City', QA: 'Doha', BH: 'Manama', OM: 'Muscat' };
    const safeLastName = (shippingAddress.lastName && String(shippingAddress.lastName).trim()) || '-';
    const safeAddress1 = (shippingAddress.line1 && String(shippingAddress.line1).trim())
        || (shippingAddress.line2 && String(shippingAddress.line2).trim()) || '';
    const safeCity = (shippingAddress.city && String(shippingAddress.city).trim())
        || (shippingAddress.state && String(shippingAddress.state).trim())
        || GCC_CITY_FALLBACK[shippingAddress.country]
        || '';

    const shopifyOrder = {
        order: {
            email: customer.email,
            financial_status: 'paid',
            send_receipt: true,
            send_fulfillment_receipt: true,
            note: `Stripe Payment ID: ${stripePaymentIntentId}`,
            tags: 'stripe-checkout, multi-currency',
            currency: currency,
            line_items: validLineItems.map(item => {
                const lineItem = {
                    variant_id: item.variantId,
                    quantity: item.quantity,
                    price: (item.price / divisor).toFixed(decimals),
                };
            
                // Properties already expanded in webhook with full _gift_box_* names
                // Just map to Shopify line item properties format
                if (item.properties && Object.keys(item.properties).length > 0) {
                    lineItem.properties = Object.entries(item.properties).map(([name, value]) => ({
                        name: name,
                        value: String(value)
                    }));
                }
                
                return lineItem;
            }),
            shipping_address: {
                first_name: shippingAddress.firstName,
                last_name: safeLastName,
                address1: safeAddress1,
                address2: shippingAddress.line2 || '',
                city: safeCity,
                province: province,
                country_code: shippingAddress.country,
                zip: shippingAddress.postalCode || '',
                phone: shippingAddress.phone || '',
            },
            billing_address: {
                first_name: shippingAddress.firstName,
                last_name: safeLastName,
                address1: safeAddress1,
                address2: shippingAddress.line2 || '',
                city: safeCity,
                province: province,
                country_code: shippingAddress.country,
                zip: shippingAddress.postalCode || '',
                phone: shippingAddress.phone || '',
            },
            shipping_lines: [
                {
                    title: 'International Shipping',
                    price: (shippingCost / divisor).toFixed(decimals),
                    code: 'INTL',
                }
            ],
            transactions: [
                {
                    kind: 'sale',
                    status: 'success',
                    amount: (totalAmount / divisor).toFixed(decimals),
                    gateway: 'Stripe',
                }
            ],
            // Forward Stripe coupon/discount to Shopify so admin panel shows correct breakdown
            discount_codes: discountCode ? [
                {
                    code: discountCode,
                    amount: (discountAmount / divisor).toFixed(decimals),
                    type: 'fixed_amount',
                }
            ] : [],
        }
    };

    const response = await fetch(
        `https://${SHOPIFY_STORE_DOMAIN}/admin/api/2024-01/orders.json`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Shopify-Access-Token': SHOPIFY_ADMIN_ACCESS_TOKEN,
            },
            body: JSON.stringify(shopifyOrder),
        }
    );

    if (!response.ok) {
        const error = await response.text();
        throw new Error(`Shopify order creation failed: ${error}`);
    }

    return response.json();
}

/**
 * Get variant ID by product handle and SKU
 * @param {string} handle - Product handle
 * @returns {Object} Product data with variants
 */
async function getProductByHandle(handle) {
    const response = await fetch(
        `https://${SHOPIFY_STORE_DOMAIN}/admin/api/2024-01/products.json?handle=${handle}`,
        {
            headers: {
                'X-Shopify-Access-Token': SHOPIFY_ADMIN_ACCESS_TOKEN,
            },
        }
    );

    if (!response.ok) {
        throw new Error(`Failed to fetch product: ${handle}`);
    }

    const data = await response.json();
    return data.products[0];
}

module.exports = {
    createShopifyOrder,
    getProductByHandle,
};
