import { NextResponse, type NextRequest } from 'next/server'
import { billingAuth } from '@/lib/billing-auth'
import { enforceRateLimit } from '@/lib/admin-api'
import { billingOrigin, dollarsToCents, getStripe } from '@/lib/stripe'
import { CARE_PLANS, type CarePlan, type CareInterval } from '@/lib/care-plans'

export async function POST(req: NextRequest) {
  const auth = await billingAuth(req)
  if (auth.response) return auth.response
  const { supabase, email } = auth
  const body = await req.json().catch(() => null)
  if (!body || !['payment', 'invoice', 'care'].includes(body.kind) || typeof body.id !== 'string') {
    return NextResponse.json({ error: 'A valid billing item is required.' }, { status: 400 })
  }
  const table = { payment: 'payments', invoice: 'invoices', care: 'care_subscriptions' }[body.kind as 'payment' | 'invoice' | 'care']
  const { data: item, error } = await supabase.from(table).select('*').eq('id', body.id).maybeSingle()
  if (error) return NextResponse.json({ error: 'Could not load billing item.' }, { status: 503 })
  if (!item) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const { data: lead, error: leadError } = await supabase.from('leads').select('email').eq('id', item.lead_id).maybeSingle()
  if (leadError) return NextResponse.json({ error: 'Could not verify billing owner.' }, { status: 503 })
  if (lead?.email?.toLowerCase() !== email) return NextResponse.json({ error: 'Forbidden.' }, { status: 403 })
  const payable = body.kind === 'invoice' ? item.status === 'sent' : (body.kind === 'care' ? ['pending', 'incomplete'].includes(item.status) : item.status === 'pending')
  if (!payable) return NextResponse.json({ error: 'This item is no longer awaiting payment. Refresh your account.' }, { status: 409 })
  const limited = await enforceRateLimit(supabase, email, 'billing-checkout', 20, 3600)
  if (limited) return limited

  const plan = CARE_PLANS[item.plan as CarePlan]
  const interval = item.interval as CareInterval
  if (body.kind === 'care' && (!plan || !['month', 'year'].includes(interval))) {
    return NextResponse.json({ error: 'Invalid care plan.' }, { status: 400 })
  }
  const cents = body.kind === 'care' ? plan[interval] : dollarsToCents(body.kind === 'invoice' ? item.total : item.amount)
  const currency = (item.currency || 'usd').toLowerCase()
  if (currency !== 'usd' || !Number.isSafeInteger(cents) || cents < 50 || cents > 99999999) {
    return NextResponse.json({ error: 'This amount or currency is not supported by checkout.' }, { status: 400 })
  }

  try {
    const stripe = getStripe()
    const origin = billingOrigin()
    // One persisted checkout identity per bill. Concurrent clicks share a Stripe
    // idempotency key, including retries after a crash between Stripe and the DB.
    const { error: insertError } = await supabase.from('stripe_checkouts').upsert({
      kind: body.kind, record_id: item.id, lead_id: item.lead_id, amount_cents: cents, currency,
    }, { onConflict: 'kind,record_id', ignoreDuplicates: true })
    if (insertError) throw insertError
    const { data: checkout, error: checkoutError } = await supabase.from('stripe_checkouts').select('*').eq('kind', body.kind).eq('record_id', item.id).single()
    if (checkoutError) throw checkoutError
    if (checkout.amount_cents !== cents || checkout.currency !== currency || checkout.paid_at) {
      return NextResponse.json({ error: 'Billing has changed. Contact us before paying.' }, { status: 409 })
    }
    if (checkout.session_id) {
      const existing = await stripe.checkout.sessions.retrieve(checkout.session_id)
      if (existing.status === 'open' && existing.url) return NextResponse.json({ url: existing.url })
      if (existing.status !== 'expired') return NextResponse.json({ error: 'Payment is processing. Refresh your account shortly.' }, { status: 409 })
      // Claim a new generation only after Stripe confirms the old one expired.
      const { data: claimed, error: claimError } = await supabase.from('stripe_checkouts')
        .update({ generation: checkout.generation + 1, session_id: null, attempt_started_at: new Date().toISOString() })
        .eq('id', checkout.id).eq('generation', checkout.generation).is('paid_at', null).select('generation').maybeSingle()
      if (claimError) throw claimError
      if (!claimed) return NextResponse.json({ error: 'Checkout is being refreshed. Please try again.' }, { status: 409 })
      checkout.generation = claimed.generation
      checkout.attempt_started_at = new Date().toISOString()
      checkout.session_id = null
    }
    if (!checkout.session_id && Date.now() - new Date(checkout.attempt_started_at).getTime() >= 23 * 3600000) {
      return NextResponse.json({ error: 'This checkout needs review. Please contact us before paying.' }, { status: 409 })
    }
    const metadata = { checkout_id: checkout.id, care_id: body.kind === 'care' ? item.id : '' }
    const session = await stripe.checkout.sessions.create({
      mode: body.kind === 'care' ? 'subscription' : 'payment',
      customer_email: lead.email,
      client_reference_id: checkout.id,
      metadata,
      allowed_payment_method_types: ['card'],
      line_items: [{ quantity: 1, price_data: {
        currency, unit_amount: cents,
        product_data: { name: body.kind === 'care' ? `${plan.name} website care` : body.kind === 'invoice' ? `Seliem.dev invoice #${item.invoice_no}` : item.description },
        ...(body.kind === 'care' ? { recurring: { interval } } : {}),
      } }],
      ...(body.kind === 'care' ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
      success_url: `${origin}/account?checkout=success`,
      cancel_url: `${origin}/account?checkout=canceled`,
    }, { idempotencyKey: `checkout-${checkout.id}-${checkout.generation}` })
    const { error: saveError } = await supabase.from('stripe_checkouts').update({ session_id: session.id })
      .eq('id', checkout.id).eq('generation', checkout.generation)
    if (saveError) throw saveError
    if (!session.url) throw new Error('Checkout did not return a URL.')
    return NextResponse.json({ url: session.url })
  } catch (error) {
    console.error('[stripe checkout]', error instanceof Error ? error.message : 'Billing operation failed')
    return NextResponse.json({ error: 'Checkout is unavailable. Please try again later.' }, { status: 503 })
  }
}
