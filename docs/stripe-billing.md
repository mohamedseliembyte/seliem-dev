# Stripe billing

Clients pay project deposits, balances and sent invoices from `/account`. Admin
creates payment requests and invoices through the existing controls. Each request
is its own bill, so create a deposit request and a balance request for a split
project. An agreement alone does not create either charge.

Admin can offer Basic, Pro or Ultra care with monthly or annual billing. The
client must complete subscription checkout before automatic renewals begin.
The shared catalog in `src/lib/care-plans.ts` also supplies public care pricing.
Amounts are USD. Checkout uses server-side amounts and a client-owned billing
record, never a browser-provided price.

## Configure an existing Stripe sandbox

1. Review and apply `supabase/migrations/20261129000000_stripe_billing.sql` to the
   staging database. It adds server-only checkout and subscription tables, two
   settlement functions, and Stripe identifiers on payment records.
2. Set server-side `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in the
   environment. Use a sandbox/test key first. Set `SITE_URL` to the canonical
   deployment origin, or `http://localhost:3000` for local development.
3. Register `POST /api/stripe/webhook` using the API version supported by the
   pinned Stripe SDK. Subscribe to the following events.

   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`

4. Configure Stripe's customer portal in the same sandbox. Enable payment method
   updates, invoice history and cancellation at the end of the billing period.
   Keep subscription plan switching disabled until a supported catalog and
   proration policy are configured. Clients open the portal from their care plan.
5. Test checkout, renewal, payment failure, cancellation and retry delivery before
   configuring production credentials. Deploy only after the schema and
   environment are ready.

Keep the existing Supabase environment variables, `ADMIN_EMAIL`, and the
`consume_admin_rate_limit` function from the existing prospect migration. Billing
fails closed if request protection or the database is unavailable. Never put
secret keys in a `NEXT_PUBLIC_*` variable or send them in chat.

## Payment behavior

Stripe Checkout collects payment details. Success redirects only show a pending
confirmation message. Signed webhook events settle the local billing record.
A verified email session is required to pay or manage an owned bill.

Repeated clicks reuse the existing Checkout Session. Concurrent creation shares
a persistent idempotency key. A replacement session is created only after Stripe
confirms the prior session expired. If a process loses a newly created session
before saving it and the retry exceeds Stripe's idempotency retention window,
checkout requires operator reconciliation rather than risking a second charge.

Settlement is atomic in PostgreSQL. Repeated deliveries preserve the first paid
timestamp. Each paid care invoice appears once in the payment ledger. Subscription
events retrieve current Stripe state, and older events cannot overwrite a newer
recorded status. Failed renewal and cancellation status appear in the client
account and admin.

Clients manage renewal cancellation and payment methods through Stripe's portal.
Refunds and disputes are handled in Stripe's Dashboard. They do not currently
update the local paid status. Project suspension remains an admin decision.
The prospect workspace's manually entered deal fields remain independent from
the client billing ledger.

PayPal remains the account fallback while Stripe is unconfigured. Once Stripe is
configured, existing unpaid requests and sent invoices use Stripe checkout.
Reminder emails direct Stripe clients to their account.

## Verification performed locally

Run `npm ci` and `npm run test:billing` for the repeatable regression suite.
It runs the real billing migration and settlement functions in an isolated
PostgreSQL engine. It requires no Stripe credentials or network connection.
The suite checks currency rounding, settlement retries, transaction rollback,
renewal deduplication, event ordering, and database access permissions.

The app's real API routes and account payment button were exercised with
simulated Stripe/auth responses and a local PostgreSQL engine. Checks covered
ownership, server-controlled amounts, concurrent clicks, signature rejection,
unpaid completion, duplicate delivery, invoice settlement, expired sessions,
annual care pricing, renewal deduplication, failed payments, cancellation and
delayed subscription events. This does not verify a real Stripe account, live
Google sign-in, or a deployed webhook.
