# Court hourly discount

Apply `bun run db:court-hourly-discount` and `bun run db:generate` before deploying the backend. The Docker entrypoint applies the additive, idempotent SQL automatically. Existing bookings remain unchanged and regular source classification is retained.

Admin court booking accepts a rupiah discount per court hour, prorated for slot duration and capped separately at each remaining court charge after account tariffs and coaching discounts. Membership, recurring and in-house bookings do not accept this discount. Coach and other service charges are unchanged. Checkout recalculates prices from database slots and validates expectedTotal; final court charges, booking totals and invoice are saved atomically.

Bookings with an applied manual discount retain courtDiscountPerHour as a historical snapshot and appear as Customer Diskon in Income by Source, transaction filters and exports. They are excluded from the Cashier bucket to avoid double counting. Other price discounts do not change source classification. A cashier channel filter still includes these cashier-handled transactions.
