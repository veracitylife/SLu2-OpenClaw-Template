# Stripe Price ID to SLU2 Plan Map

Verified against the live Stripe catalog (live mode) on 2026-12-04.

| Plan slug | Stripe Price ID | Product | Amount (USD/month) | Active |
|-----------|-----------------|---------|--------------------|--------|
| master | price_1UiUcJAKWhniBSYFzlu8HmHm | SEO Master Club Membership | 129.99 | yes |
| grandmaster | price_1UiUfXAKWhniBSYFv6eNr3Ax | SEO Grand Master Club | 155.99 | yes |
| soke | price_1UiUhcAKWhniBSYFvP2HYSAF | SEO Soke Club | 184.49 | yes |

Stripe product IDs: master = prod_VjyZlmMs6OQtJh, grandmaster = prod_Vjycl5AtEcN8Lt, soke = prod_VjyesuVdNog8mX.

## How the API resolves a plan

api/server.js -> resolvePlan(price):

1. If the Stripe price has a lookup_key, slugify it (lowercase, strip non-alphanumerics) and use it.
   Example: the Grandmaster price has lookup_key "Grand master", which resolves to "grandmaster".
2. Otherwise, look up the price id in PLAN_BY_PRICE.
3. Otherwise fall back to "standard".

Note: the Master and Soke prices have no lookup_key set in Stripe; the Grandmaster price does.
The lookup_key is authoritative when present, so the PLAN_BY_PRICE map is the fallback for the other two.

## Keeping this current

When a price changes in Stripe, update PLAN_BY_PRICE in api/server.js and the table above in the
same commit. Re-verify with:

    curl -s -u "$STRIPE_SECRET_KEY:" https://api.stripe.com/v1/prices/<price_id>
