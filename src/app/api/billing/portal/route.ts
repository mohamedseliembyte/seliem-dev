import { NextResponse, type NextRequest } from 'next/server'
import { billingAuth } from '@/lib/billing-auth'
import { enforceRateLimit } from '@/lib/admin-api'
import { getStripe, billingOrigin } from '@/lib/stripe'

export async function POST(req: NextRequest) {
  const auth = await billingAuth(req)
  if (auth.response) return auth.response
  const { supabase, email } = auth
  const body = await req.json().catch(() => null)
  if (typeof body?.id !== 'string') return NextResponse.json({ error: 'Care plan required.' }, { status: 400 })
  const { data: care, error } = await supabase.from('care_subscriptions').select('lead_id, stripe_customer_id').eq('id', body.id).maybeSingle()
  if (error) return NextResponse.json({ error: 'Billing is unavailable.' }, { status: 503 })
  if (!care) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const { data: lead, error: leadError } = await supabase.from('leads').select('email').eq('id', care.lead_id).maybeSingle()
  if (leadError) return NextResponse.json({ error: 'Billing is unavailable.' }, { status: 503 })
  if (lead?.email?.toLowerCase() !== email) return NextResponse.json({ error: 'Forbidden.' }, { status: 403 })
  if (!care.stripe_customer_id) return NextResponse.json({ error: 'Complete checkout first.' }, { status: 409 })
  const limited = await enforceRateLimit(supabase, email, 'billing-portal', 20, 3600)
  if (limited) return limited
  try {
    const portal = await getStripe().billingPortal.sessions.create({ customer: care.stripe_customer_id, return_url: `${billingOrigin()}/account` })
    return NextResponse.json({ url: portal.url })
  } catch {
    return NextResponse.json({ error: 'Billing management is unavailable.' }, { status: 503 })
  }
}
