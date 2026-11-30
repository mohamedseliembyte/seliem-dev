import { NextResponse, type NextRequest } from 'next/server'
import type Stripe from 'stripe'
import { getStripe } from '@/lib/stripe'
import { getSupabaseAdmin } from '@/lib/supabase'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  const supabase = getSupabaseAdmin()
  if (!secret || !process.env.STRIPE_SECRET_KEY || !supabase) {
    return NextResponse.json({ error: 'Webhook not configured.' }, { status: 503 })
  }
  const stripe = getStripe()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(await req.text(), req.headers.get('stripe-signature') || '', secret)
  } catch {
    return NextResponse.json({ error: 'Invalid signature.' }, { status: 400 })
  }
  if (event.livemode !== /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY)) {
    return NextResponse.json({ error: 'Stripe mode mismatch.' }, { status: 400 })
  }

  async function syncCare(subscriptionId: string, invoice?: Stripe.Invoice) {
    // Retrieve current state so delayed webhooks cannot restore an old status.
    const subscription = await stripe.subscriptions.retrieve(subscriptionId)
    const careId = subscription.metadata.care_id
    if (!careId) return // unrelated subscriptions in the same Stripe account
    const periodEnd = subscription.items.data[0]?.current_period_end
    const customer = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id
    const { error } = await supabase!.rpc('sync_stripe_care', {
      p_care_id: careId, p_subscription_id: subscription.id, p_customer_id: customer,
      p_status: subscription.status, p_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      p_cancel: subscription.cancel_at_period_end, p_event_created: event.created,
      p_invoice_id: invoice?.id || null, p_amount: invoice?.amount_paid || null,
      p_paid_at: invoice?.status_transitions.paid_at ? new Date(invoice.status_transitions.paid_at * 1000).toISOString() : null,
    })
    if (error) throw error
  }

  try {
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = await stripe.checkout.sessions.retrieve(event.data.object.id)
      if (session.metadata?.checkout_id && session.payment_status === 'paid') {
        if (session.mode === 'subscription' && session.subscription) {
          await syncCare(typeof session.subscription === 'string' ? session.subscription : session.subscription.id)
        } else if (session.mode === 'payment') {
          const paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id
          if (!paymentIntent) throw new Error('Paid session has no payment intent.')
          const { error } = await supabase.rpc('settle_stripe_checkout', {
            p_checkout_id: session.metadata.checkout_id, p_session_id: session.id,
            p_amount: session.amount_total, p_currency: session.currency,
            p_payment_intent: paymentIntent, p_paid_at: new Date(event.created * 1000).toISOString(),
          })
          if (error) throw error
        }
      }
    } else if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      await syncCare(event.data.object.id)
    } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
      const invoice = await stripe.invoices.retrieve(event.data.object.id)
      const subscription = invoice.parent?.subscription_details?.subscription
      if (subscription) {
        if (invoice.currency !== 'usd') throw new Error('Unexpected care invoice currency.')
        await syncCare(typeof subscription === 'string' ? subscription : subscription.id, invoice.status === 'paid' ? invoice : undefined)
      }
    }
    return NextResponse.json({ received: true })
  } catch (error) {
    console.error('[stripe webhook]', error instanceof Error ? error.message : 'Database operation failed')
    // Stripe retries failures. Never acknowledge an unapplied payment.
    return NextResponse.json({ error: 'Could not update billing.' }, { status: 500 })
  }
}
