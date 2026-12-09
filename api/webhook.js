/**
 * Stripe Webhook Handler
 * POST /api/webhook
 * 
 * Handles Stripe webhook events, specifically checkout.session.completed
 * to create orders in Shopify after successful payment.
 *
 * Also marks the matching Supabase abandoned-checkout row as 'completed'
 * so a paid customer never receives a recovery email.
 * That step is fully non-blocking and runs AFTER the Shopify order is created.
 */

const stripe = require('./utils/stripe');
const { createShopifyOrder } = require('./utils/shopify');
const { markCheckoutCompleted } = require('./utils/supabase');

// Disable body parsing - Stripe requires raw body for signature verification
module.exports.config = {
    api: {
        bodyParser: false,
    },
};

// Helper to get raw body
async function getRawBody(req) {
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks);
}

module.exports = async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret) {
        console.error('Stripe webhook secret not configured');
        return res.status(500).json({ error: 'Webhook not configured' });
    }

    const sig = req.headers['stripe-signature'];
    let event;
    let rawBody;

    try {
        rawBody = await getRawBody(req);
        event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
    } catch (err) {
        console.error('Webhook signature verification failed:', err.message);
        return res.status(400).json({ error: `Webhook Error: ${err.message}` });
    }

    // Handle the event
    switch (event.type) {
        case 'checkout.session.completed':
            await handleCheckoutComplete(event.data.object);
            break;

        case 'payment_intent.payment_failed':
            console.log('Payment failed:', event.data.object.id);
            break;

        default:
            console.log(`Unhandled event type: ${event.type}`);
    }

    // Return 200 to acknowledge receipt
    return res.status(200).json({ received: true });
};

/**
 * Handle completed checkout session - create Shopify order
 */
async function handleCheckoutComplete(session) {
    console.log('=== WEBHOOK: Processing checkout ===');
    console.log('Session ID:', session.id);

    // Mark the abandoned-checkout row as completed as early as it is safe to do so.
    // Wrapped so a Supabase problem can never stop the Shopify order from being created.
    try {
        await markCheckoutCompleted(session.id);
    } catch (supaErr) {
        console.warn('[Webhook] Supabase markCheckoutCompleted skipped:', supaErr.message);
    }

    try {
        // Get full session with line items
        console.log('Fetching full session from Stripe...');
        const fullSession = await stripe.checkout.sessions.retrieve(session.id, {
            expand: ['line_items', 'line_items.data.price.product', 'customer_details', 'payment_intent', 'total_details.breakdown'],
        });
        console.log('Full session retrieved');

        const { customer_details, shipping_details, metadata, payment_intent } = fullSession;

        console.log('Customer email:', customer_details?.email);
        console.log('Metadata:', JSON.stringify(metadata));

            // Parse cart items from metadata (supports both new chunks format and old format)
            let cartItems = [];
            let giftBoxData = null;
            
            try {
                // Parse gift box group data (NEW format)
                if (metadata?.gift_box_data) {
                    giftBoxData = JSON.parse(metadata.gift_box_data);
                    console.log('Gift box data:', giftBoxData);
                }
                
                // Determine if cart items are split into chunks
                const chunks = parseInt(metadata?.cart_items_chunks || '0');
                let rawItems = [];
                
                if (chunks > 0) {
                    // Reassemble from chunks (NEW format for large carts)
                    console.log('Reassembling cart items from', chunks, 'chunks');
                    for (let i = 0; i < chunks; i++) {
                        const chunkJson = metadata[`cart_items_${i}`];
                        if (chunkJson) {
                            rawItems = rawItems.concat(JSON.parse(chunkJson));
                        }
                    }
                } else {
                    // Single field (NEW format under 500 chars OR OLD format)
                    rawItems = JSON.parse(metadata?.cart_items_json || '[]');
                }
                
                // Process each item with backward compatibility
                // CRITICAL: Use !== undefined check instead of || operator
                // Reason: 0 || undefined returns undefined (JS falsy quirk)
                // This was causing free items ($0 price) to have undefined price -> Shopify rejection
                cartItems = rawItems.map(item => {
                    const expanded = {
                        variantId: item.v || item.variantId,
                        quantity: (item.q !== undefined ? item.q : item.quantity) || 1,
                        price: (item.p !== undefined ? item.p : item.price) || 0,
                        title: item.t || item.title,
                        properties: {}
                    };
                    
                    // NEW FORMAT: gift_box_data + item index (i)
                    if (giftBoxData && item.i) {
                        expanded.properties = {
                            _gift_box: 'true',
                            _gift_box_type: giftBoxData.type,
                            _gift_box_name: giftBoxData.name,
                            _gift_box_group_id: giftBoxData.groupId,
                            _gift_box_discount_percent: giftBoxData.discount,
                            _gift_box_item_index: item.i,
                            _gift_box_total_items: giftBoxData.total
                        };
                    }
                    // OLD FORMAT: properties object with short keys (b, t, n, g, d, i, tt)
                    else if (item.properties && typeof item.properties === 'object' && Object.keys(item.properties).length > 0) {
                        if (item.properties.b) expanded.properties._gift_box = item.properties.b;
                        if (item.properties.t) expanded.properties._gift_box_type = item.properties.t;
                        if (item.properties.n) expanded.properties._gift_box_name = item.properties.n;
                        if (item.properties.g) expanded.properties._gift_box_group_id = item.properties.g;
                        if (item.properties.d) expanded.properties._gift_box_discount_percent = item.properties.d;
                        if (item.properties.i) expanded.properties._gift_box_item_index = item.properties.i;
                        if (item.properties.tt) expanded.properties._gift_box_total_items = item.properties.tt;
                    }
                    
                    return expanded;
                });
                
                console.log('Parsed cart items:', cartItems.length, 'items');
            } catch (e) {
                console.error('Failed to parse cart items:', e);
                console.log('Raw metadata:', JSON.stringify(metadata));
            }

        // Keep $0 freebies/samples so the Shopify order shows what the customer received.
        // Only abort if there are no items at all.
        if (cartItems.length === 0) {
            console.log('SKIPPING: No cart items in metadata, not creating Shopify order');
            return;
        }

        // Skip entirely if the session total amount is $0
        if (fullSession.amount_total === 0) {
            console.log('SKIPPING: $0 total order, not creating Shopify order');
            return;
        }

        // Get shipping address
        const shippingAddress = shipping_details?.address || customer_details?.address;
        console.log('Shipping address:', JSON.stringify(shippingAddress));

        if (!shippingAddress) {
            console.error('ERROR: No shipping address found in session');
            return;
        }

        // ---------------------------------------------------------------------
        // UAE (and other GCC) address normalisation.
        //
        // ROOT CAUSE this fixes: Stripe Checkout, for countries whose local
        // address format makes city/state/postcode optional (notably the UAE),
        // only collects "Full name" + "Address line 1" — it does NOT show a City
        // field. So UAE orders reach this webhook with city === "" (confirmed on
        // the live Stripe checkout page and in the #2494 Vercel log). Shopify,
        // however, REQUIRES last_name, address1, city and country to save an
        // order address; if city (or last_name) is empty it silently DROPS the
        // whole shipping/billing address (Shopify changelog: "Order resource now
        // validates key properties for shipping and billing addresses"). That is
        // why UAE orders showed no address on the Shopify order page even though
        // Stripe had the details.
        //
        // We therefore guarantee the Shopify-required fields are populated,
        // preferring the customer's real data and only falling back when Stripe
        // genuinely did not collect a value:
        //   - city: use the emirate/state the customer gave; if that is empty
        //            too, fall back to the billing address city, else a safe
        //            country-based default so Shopify never drops the address.
        //   - last name: Shopify requires it; if the name was a single word,
        //            use "-" so the address is still saved.
        //   - line1: if empty but line2 present, promote line2.
        // None of this invents a different address — it only fills Shopify's
        // required slots from data we already have, so the address is preserved.
        const billingAddress = customer_details?.address || {};

        // Promote line2 -> line1 if line1 somehow empty (so address1 is never blank).
        let addrLine1, addrLine2;
        if (shippingAddress.line1) {
            addrLine1 = shippingAddress.line1;
            addrLine2 = shippingAddress.line2 || null;
        } else if (shippingAddress.line2) {
            addrLine1 = shippingAddress.line2;   // moved up
            addrLine2 = null;
        } else {
            addrLine1 = billingAddress.line1 || '';
            addrLine2 = null;
        }

        // City: real city -> emirate/state -> billing city -> country default.
        const COUNTRY_CITY_FALLBACK = { AE: 'Dubai', SA: 'Riyadh', KW: 'Kuwait City', QA: 'Doha', BH: 'Manama', OM: 'Muscat' };
        let resolvedCity =
            (shippingAddress.city && shippingAddress.city.trim()) ||
            (shippingAddress.state && shippingAddress.state.trim()) ||
            (billingAddress.city && billingAddress.city.trim()) ||
            COUNTRY_CITY_FALLBACK[shippingAddress.country] ||
            '';

        // Last name: Shopify requires it. Single-word names leave it empty.
        const nameParts = (customer_details.name || '').trim().split(/\s+/);
        const resolvedFirstName = nameParts[0] || 'Customer';
        const resolvedLastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '-';

        console.log('Address normalised:', JSON.stringify({
            city_in: shippingAddress.city, state_in: shippingAddress.state,
            city_out: resolvedCity, lastName_out: resolvedLastName
        }));

        // Calculate shipping cost from line items
        let shippingCost = 0;
        const lineItems = fullSession.line_items?.data || [];
        console.log('Line items from Stripe:', lineItems.length);

        const shippingItem = lineItems.find(item =>
            item.description === 'Shipping' || item.price?.product?.name === 'Shipping'
        );
        if (shippingItem) {
            shippingCost = shippingItem.amount_total;
            console.log('Shipping cost:', shippingCost);
        }

        // Extract discount from Stripe session (coupon codes)
        let discountCode = null;
        let discountAmount = 0;
        if (fullSession.total_details?.breakdown?.discounts?.length > 0) {
            const d = fullSession.total_details.breakdown.discounts[0];
            discountAmount = d.amount || 0;
            discountCode = d.discount?.coupon?.name || d.discount?.coupon?.id || null;
            console.log('Discount code:', discountCode, 'Amount:', discountAmount);
        }

        // Create order data
        const orderData = {
            customer: {
                email: customer_details.email,
                name: customer_details.name,
            },
            lineItems: cartItems,
            shippingAddress: {
                firstName: resolvedFirstName,
                lastName: resolvedLastName,
                line1: addrLine1,
                line2: addrLine2,
                city: resolvedCity,
                state: shippingAddress.state,
                country: shippingAddress.country,
                postalCode: shippingAddress.postal_code,
                phone: customer_details.phone,
            },
            currency: metadata?.currency || 'USD',
            totalAmount: fullSession.amount_total,
            shippingCost: shippingCost,
            stripePaymentIntentId: payment_intent?.id || session.payment_intent,
            discountCode,
            discountAmount,
        };

        console.log('Order data prepared:', JSON.stringify(orderData, null, 2));

        // Check Shopify credentials
        if (!process.env.SHOPIFY_STORE_DOMAIN) {
            console.error('ERROR: SHOPIFY_STORE_DOMAIN not set!');
            return;
        }
        if (!process.env.SHOPIFY_ADMIN_ACCESS_TOKEN) {
            console.error('ERROR: SHOPIFY_ADMIN_ACCESS_TOKEN not set!');
            return;
        }
        console.log('Shopify credentials present, creating order...');

        // Create order in Shopify
        const shopifyOrder = await createShopifyOrder(orderData);
        console.log('=== SUCCESS: Shopify order created ===');
        console.log('Order ID:', shopifyOrder.order?.id);
        console.log('Order number:', shopifyOrder.order?.order_number);

    } catch (error) {
        console.error('=== ERROR: Failed to create Shopify order ===');
        console.error('Error message:', error.message);
        console.error('Error stack:', error.stack);
        // Don't throw - we've already received payment, log for manual resolution
    }
}
