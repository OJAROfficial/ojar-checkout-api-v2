/**
 * Create Stripe Checkout Session
 * POST /api/create-checkout-session
 * 
 * Receives cart data from Shopify theme, creates a Stripe Checkout session
 * with the customer's selected currency and shipping calculated.
 * 
 * Gift box bundles automatically get 20% discount on gift box items only.
 * Absolute Oils-tagged items get a quantity-based discount (no stacking with gift box).
 * Abandoned checkouts (email + cart) are recorded in Supabase — never blocks checkout.
 */


const stripe = require('./utils/stripe');
const { createAbandonedCheckout, attachCheckoutId } = require('./utils/supabase');

/**
 * Extract gift box group data (shared across all items in a gift box).
 * Returns null if no gift box detected in cart.
 */
function extractGiftBoxData(cartItems) {
    for (const item of cartItems) {
        if (item.properties && item.properties._gift_box === 'true') {
            return {
                type: item.properties._gift_box_type || '',
                name: item.properties._gift_box_name || '',
                groupId: item.properties._gift_box_group_id || '',
                discount: item.properties._gift_box_discount_percent || '',
                total: item.properties._gift_box_total_items || ''
            };
        }
    }
    return null;
}


const { calculateShipping } = require('./utils/shipping');

// Currency configuration
const CURRENCY_CONFIG = {
    'USD': { symbol: '$', multiplier: 100 },
    'EUR': { symbol: '€', multiplier: 100 },
    'GBP': { symbol: '£', multiplier: 100 },
    'SAR': { symbol: 'SAR', multiplier: 100 },
    'AED': { symbol: 'AED', multiplier: 100 },
    'QAR': { symbol: 'QAR', multiplier: 100 },
    'OMR': { symbol: 'OMR', multiplier: 1000 }, // OMR uses 3 decimal places
    'KWD': { symbol: 'KWD', multiplier: 1000 }, // KWD uses 3 decimal places
    'BHD': { symbol: 'BHD', multiplier: 1000 }, // BHD uses 3 decimal places
};

module.exports = async function handler(req, res) {
    // Get origin from request
    const origin = req.headers.origin;
    const allowedOrigins = ['https://ojarofficial.com', 'https://www.ojarofficial.com', 'https://ojarofficial.myshopify.com'];

    // Set CORS headers for allowed origins
    if (allowedOrigins.includes(origin) || !origin) {
        res.setHeader('Access-Control-Allow-Origin', origin || '*');
    } else {
        res.setHeader('Access-Control-Allow-Origin', 'https://ojarofficial.com');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
    res.setHeader('Access-Control-Allow-Credentials', 'true');

    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        const {
            cartItems,        // Array of { handle, variantId, title, quantity, price, image }
            currency,         // Selected currency code (USD, EUR, GBP, etc.)
            countryCode,      // Customer's country code for shipping
            customerEmail,    // Optional: pre-fill email
            cartToken,        // Shopify cart token for restoration
        } = req.body;

        // Validate required fields
        if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
            return res.status(400).json({ error: 'Cart items are required' });
        }

        if (!currency || !CURRENCY_CONFIG[currency]) {
            return res.status(400).json({ error: 'Invalid currency' });
        }

        const currencyLower = currency.toLowerCase();
        const currencyMultiplier = CURRENCY_CONFIG[currency].multiplier;

        // Reject only if the entire cart is empty. We KEEP $0 items so freebies/samples
        // appear as line items on the Stripe checkout page (Stripe allows unit_amount: 0
        // when the session total is > 0).
        const paidCartItems = cartItems.filter(item => item.price > 0);
        if (paidCartItems.length === 0) {
            return res.status(400).json({ error: 'No paid items in cart (cannot create $0 checkout)' });
        }

        // Calculate cart total from paid items only (used for shipping threshold)
        const cartTotal = paidCartItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);

        // Check if cart contains only test products (skip shipping for testing)
        const isTestOrder = cartItems.every(item =>
            item.handle?.includes('-copy') || item.handle?.includes('test')
        );

        // Calculate shipping (skip for test orders)
        const shippingCost = isTestOrder ? 0 : calculateShipping(countryCode || 'US', currency, cartTotal);

        // Build Stripe line items — include ALL items (paid + freebies). Freebies render
        // at $0 on the Stripe page so the customer sees what they're getting.
        const lineItems = cartItems.map(item => ({
            price_data: {
                currency: currencyLower,
                product_data: {
                    name: item.title,
                    images: item.image ? [item.image] : [],
                    metadata: {
                        shopify_handle: item.handle,
                        shopify_variant_id: item.variantId,
                    },
                },
                unit_amount: Math.max(0, Math.round(item.price)),
            },
            quantity: item.quantity,
        }));

        // Add shipping as a line item if there's a cost
        if (shippingCost > 0) {
            lineItems.push({
                price_data: {
                    currency: currencyLower,
                    product_data: {
                        name: 'Shipping',
                        description: 'International shipping',
                    },
                    unit_amount: shippingCost,
                },
                quantity: 1,
            });
        }

        // Build metadata with smart chunking for large gift box carts
        const sessionMetadata = (function() {
            const meta = {
                shopify_cart_token: cartToken || '',
                currency: currency,
                country_code: countryCode || '',
            };
            
            // Extract gift box group data (shared across all items in a gift box)
            const giftBoxData = extractGiftBoxData(cartItems);
            if (giftBoxData) {
                meta.gift_box_data = JSON.stringify(giftBoxData);
            }
            
            // Build minimal cart items (only per-item data, drop redundant gift box fields)
            const compactItems = cartItems.map(item => {
                const compact = {
                    v: item.variantId,
                    q: item.quantity,
                    p: item.price,
                    t: item.title,
                };
                // Per-item gift box data (only item index)
                if (item.properties && item.properties._gift_box === 'true') {
                    compact.i = item.properties._gift_box_item_index || '';
                }
                return compact;
            });
            
            // Try single field first
            const singleJson = JSON.stringify(compactItems);
            
            if (singleJson.length <= 500) {
                // Fits in single metadata field
                meta.cart_items_json = singleJson;
                meta.cart_items_chunks = '0';
            } else {
                // Split into chunks (max 480 chars per chunk for safety)
                let chunkIndex = 0;
                let currentChunk = [];
                let currentSize = 2; // for [] brackets
                
                for (const item of compactItems) {
                    const itemJson = JSON.stringify(item);
                    // If adding this item exceeds limit, finalize current chunk
                    if (currentSize + itemJson.length + 1 > 480 && currentChunk.length > 0) {
                        meta[`cart_items_${chunkIndex}`] = JSON.stringify(currentChunk);
                        chunkIndex++;
                        currentChunk = [item];
                        currentSize = itemJson.length + 2;
                    } else {
                        currentChunk.push(item);
                        currentSize += itemJson.length + 1; // +1 for comma
                    }
                }
                
                // Save last chunk
                if (currentChunk.length > 0) {
                    meta[`cart_items_${chunkIndex}`] = JSON.stringify(currentChunk);
                    chunkIndex++;
                }
                
                meta.cart_items_chunks = String(chunkIndex);
            }
            
            return meta;
        })();

        // ===== GIFT BOX 20% DISCOUNT LOGIC =====
        // Apply 20% discount ONLY to gift box items (regular products stay full price)
        let sessionDiscounts = null;
        
        const giftBoxItems = cartItems.filter(item => 
            item.properties && item.properties._gift_box === 'true'
        );
        
        if (giftBoxItems.length > 0) {
            try {
                // Calculate gift box subtotal (only gift box items, not regular products)
                const giftBoxSubtotal = giftBoxItems.reduce(
                    (sum, item) => sum + (item.price * item.quantity), 0
                );
                
                // Calculate 20% discount amount
                const discountAmount = Math.round(giftBoxSubtotal * 0.20);
                
                // Get gift box name for coupon label
                const giftBoxName = giftBoxItems[0].properties._gift_box_name || 'Gift Box';
                
                console.log('[CreateSession] Gift box detected:', {
                    items: giftBoxItems.length,
                    subtotal: giftBoxSubtotal,
                    discount: discountAmount,
                    currency: currency,
                    name: giftBoxName
                });
                
                // Create one-time fixed-amount coupon
                // Using fixed amount (not percentage) to ensure discount applies ONLY to gift box items
                // FIX: Stripe coupon name has 40 char limit — shortened from "30% Bundle Discount" to "20% OFF"
                // and added .substring(0, 40) as safety net for future longer box names
                const couponName = `${giftBoxName} - 20% OFF`.substring(0, 40);
                
                const coupon = await stripe.coupons.create({
                    amount_off: discountAmount,
                    currency: currencyLower,
                    duration: 'once',
                    name: couponName,
                    metadata: {
                        gift_box_type: giftBoxItems[0].properties._gift_box_type || '',
                        gift_box_group_id: giftBoxItems[0].properties._gift_box_group_id || '',
                        gift_box_subtotal: String(giftBoxSubtotal),
                        applied_via: 'auto_gift_box_bundle'
                    }
                });
                
                sessionDiscounts = [{ coupon: coupon.id }];
                console.log('[CreateSession] Coupon created:', coupon.id);
                
            } catch (couponError) {
                console.error('[CreateSession] Coupon creation failed:', couponError);
                console.error('Continuing without discount to avoid blocking checkout');
                // Continue without discount - don't block checkout
                sessionDiscounts = null;
            }
        }

        // ===== BLACK FRIDAY BUNDLE 40% DISCOUNT LOGIC =====
        // Bundle items are identified by the _bundle property (added by oj-bundle.js).
        // Apply flat 40% ONLY to bundle items' subtotal (regular products stay full price).
        // Independent of the gift-box block above; only runs if no discount applied yet
        // (no stacking). Fully wrapped in try/catch — any failure => checkout continues
        // with NO discount (never blocks).
        if (!sessionDiscounts) {
            const bundleItems = cartItems.filter(item =>
                item.properties && item.properties._bundle === 'true'
            );

            if (bundleItems.length > 0) {
                try {
                    // Bundle subtotal (only bundle items)
                    const bundleSubtotal = bundleItems.reduce(
                        (sum, item) => sum + (item.price * item.quantity), 0
                    );

                    // Flat 40% (read percent from property, fallback 40)
                    const pctRaw = parseFloat(bundleItems[0].properties._bundle_discount_percent || '40');
                    const bundlePct = (isNaN(pctRaw) ? 40 : pctRaw) / 100;
                    const bundleDiscountAmount = Math.round(bundleSubtotal * bundlePct);

                    const bundleName = bundleItems[0].properties._bundle_name || 'Bundle';

                    console.log('[CreateSession] Bundle detected:', {
                        items: bundleItems.length,
                        subtotal: bundleSubtotal,
                        discount: bundleDiscountAmount,
                        currency: currency,
                        name: bundleName
                    });

                    if (bundleDiscountAmount > 0) {
                        // Fixed-amount coupon so discount applies ONLY to bundle items.
                        // Stripe coupon name has a 40 char limit — substring guards it.
                        const bundleCouponName = `${bundleName} - 40% OFF`.substring(0, 40);

                        const bundleCoupon = await stripe.coupons.create({
                            amount_off: bundleDiscountAmount,
                            currency: currencyLower,
                            duration: 'once',
                            name: bundleCouponName,
                            metadata: {
                                bundle_name: bundleName,
                                bundle_group_id: bundleItems[0].properties._bundle_group_id || '',
                                bundle_subtotal: String(bundleSubtotal),
                                applied_via: 'auto_black_friday_bundle'
                            }
                        });

                        sessionDiscounts = [{ coupon: bundleCoupon.id }];
                        console.log('[CreateSession] Bundle coupon created:', bundleCoupon.id);
                    }
                } catch (bundleError) {
                    console.error('[CreateSession] Bundle coupon creation failed:', bundleError);
                    console.error('Continuing without discount to avoid blocking checkout');
                    sessionDiscounts = null;
                }
            }
        }

        // ===== ABSOLUTE OILS QUANTITY DISCOUNT =====
        // Items tagged 'absolute-oil' (frontend sends isAbsolute: true) get a quantity-based discount:
        //   1 item = 10%, 2 = 25%, 3+ = 40%. Counts total absolute-oil quantity.
        // Applies ONLY to absolute-oil items' subtotal (regular products stay full price).
        // Campaign window: 1 September 2026 (00:00 UTC) to 30 September 2026 (23:59:59 UTC).
        // Skipped if a gift-box discount is already applied (no stacking).
        // Fully wrapped in try/catch: any failure => checkout continues with NO discount (never blocks).
        if (!sessionDiscounts) {
            try {
                // Campaign start/end (UTC). Month is 0-indexed: 8 = September.
                // To change the campaign window, edit these two dates.
                const ABSOLUTE_OFFER_START = Date.UTC(2026, 8, 1, 0, 0, 0);    // 1 Sept 2026
                const ABSOLUTE_OFFER_END   = Date.UTC(2026, 0, 1, 0, 0, 0);    // past = OFF
                const nowUtc = Date.now();

                if (nowUtc >= ABSOLUTE_OFFER_START && nowUtc <= ABSOLUTE_OFFER_END) {
                    const absoluteItems = cartItems.filter(it => it.isAbsolute === true && it.price > 0);
                    const absoluteQty = absoluteItems.reduce((sum, it) => sum + (it.quantity || 0), 0);

                    let absolutePct = 0;
                    if (absoluteQty >= 3) absolutePct = 0.40;
                    else if (absoluteQty === 2) absolutePct = 0.25;
                    else if (absoluteQty === 1) absolutePct = 0.10;

                    if (absolutePct > 0) {
                        const absoluteSubtotal = absoluteItems.reduce(
                            (sum, it) => sum + (it.price * it.quantity), 0
                        );
                        const absoluteDiscountAmount = Math.round(absoluteSubtotal * absolutePct);

                        if (absoluteDiscountAmount > 0) {
                            const absoluteCouponName = `Absolute Oils - ${Math.round(absolutePct * 100)}% Off`.substring(0, 40);
                            const absoluteCoupon = await stripe.coupons.create({
                                amount_off: absoluteDiscountAmount,
                                currency: currencyLower,
                                duration: 'once',
                                name: absoluteCouponName,
                                metadata: {
                                    applied_via: 'auto_absolute_quantity',
                                    absolute_qty: String(absoluteQty),
                                    absolute_pct: String(absolutePct),
                                    absolute_subtotal: String(absoluteSubtotal),
                                }
                            });

                            sessionDiscounts = [{ coupon: absoluteCoupon.id }];
                            console.log('[CreateSession] Absolute Oils discount applied:', {
                                qty: absoluteQty,
                                pct: absolutePct,
                                subtotal: absoluteSubtotal,
                                discount: absoluteDiscountAmount,
                                currency: currency
                            });
                        }
                    }
                }
            } catch (absoluteErr) {
                console.error('[CreateSession] Absolute discount failed (continuing without):', absoluteErr);
                // Never block checkout — leave sessionDiscounts as-is (null)
                sessionDiscounts = sessionDiscounts || null;
            }
        }

        // Build Stripe Checkout session config
        const sessionConfig = {
            payment_method_types: ['card'],
            line_items: lineItems,
            mode: 'payment',
            success_url: `${process.env.SUCCESS_REDIRECT_URL || 'https://ojarofficial.com/pages/thank-you'}?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${process.env.CANCEL_REDIRECT_URL || 'https://ojarofficial.com/cart'}?cancelled=true&restore=${cartToken || ''}`,
            customer_email: customerEmail || undefined,
            phone_number_collection: {
                enabled: true,
            },
            billing_address_collection: 'required',
            shipping_address_collection: {
                // Countries OJAR ships to (per shipping spreadsheet, updated 2026-03-29)
                allowed_countries: [
                    // Europe
                    'AD', 'AL', 'AT', 'BA', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES',
                    'FI', 'FR', 'GB', 'GR', 'HR', 'IE', 'IT', 'LI', 'LT', 'MC', 'ME', 'MT',
                    'NL', 'NO', 'PL', 'PT', 'RO', 'RS', 'SE', 'SI', 'SK',
                    // GCC
                    'AE', 'BH', 'KW', 'OM', 'QA', 'SA',
                    // Middle East
                    'LB',
                    // USA
                    'US',
                ],
            },
            metadata: sessionMetadata,
        };

        // Apply discounts vs allow_promotion_codes (Stripe restriction: mutually exclusive)
        if (sessionDiscounts) {
            sessionConfig.discounts = sessionDiscounts;
            // Note: When auto-discount applied, customer cannot enter manual promo codes
        } else {
            sessionConfig.allow_promotion_codes = true;
        }

        // Create Stripe Checkout session
        const session = await stripe.checkout.sessions.create(sessionConfig);

        // ===== ABANDONED CHECKOUT TRACKING (Supabase) =====
        // Records email + cart so a recovery email can be sent if payment is never completed.
        // Fully non-blocking: any failure here must never affect the checkout redirect.
        try {
            if (customerEmail) {
                const rowId = await createAbandonedCheckout({
                    email: customerEmail,
                    cartItems: cartItems.map(i => ({
                        title: i.title,
                        handle: i.handle,
                        quantity: i.quantity,
                        price: i.price,
                        image: i.image || null,
                    })),
                    cartTotal: (session.amount_total || 0) / currencyMultiplier,
                    currency: currency,
                });

                if (rowId) {
                    await attachCheckoutId(rowId, session.id);
                }
            } else {
                console.log('[CreateSession] No customerEmail provided, skipping abandoned checkout record');
            }
        } catch (abandonErr) {
            console.warn('[CreateSession] Abandoned checkout tracking skipped:', abandonErr.message);
        }
        // ===== END ABANDONED CHECKOUT TRACKING =====

        // Return the checkout session URL
        return res.status(200).json({
            sessionId: session.id,
            checkoutUrl: session.url,
        });

    } catch (error) {
        console.error('Stripe Checkout error:', error);
        return res.status(500).json({
            error: 'Failed to create checkout session',
            message: error.message
        });
    }
};
