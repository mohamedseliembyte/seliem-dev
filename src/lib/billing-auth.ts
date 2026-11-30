import { NextResponse, type NextRequest } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'

export async function billingAuth(req: NextRequest) {
  const supabase = getSupabaseAdmin()
  if (!supabase) return { response: NextResponse.json({ error: 'Billing is unavailable.' }, { status: 503 }) }
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
  if (!token) return { response: NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 }) }
  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data.user?.email || !data.user.email_confirmed_at) return { response: NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 }) }
  return { supabase, email: data.user.email.toLowerCase() }
}
