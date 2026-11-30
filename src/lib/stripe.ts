import Stripe from 'stripe'

// Match PostgreSQL numeric rounding, including older bills with sub-cent totals.
export function dollarsToCents(amount: unknown) {
  const decimal = String(amount).match(/^(\d+)(?:\.(\d+))?$/)
  if (!decimal) return NaN
  const fraction = (decimal[2] || '').padEnd(3, '0')
  return Number(decimal[1]) * 100 + Number(fraction.slice(0, 2)) + (Number(fraction[2]) >= 5 ? 1 : 0)
}

export function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('Stripe is not configured.')
  return new Stripe(key, { maxNetworkRetries: 2, httpClient: Stripe.createFetchHttpClient() })
}

export function billingOrigin() {
  const url = new URL(process.env.SITE_URL || 'https://seliem.dev')
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('SITE_URL must use HTTPS.')
  }
  return url.origin
}
