// Sends queued texts through Twilio. Deploy with verify_jwt = false: this
// function does its own checks (the public key must never be enough).
//   { mode: 'immediate', id }  signed-in, allow-listed user
//   { mode: 'dispatch' }       pg_cron, with the Vault-held cron secret
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const cors = {
  'Access-Control-Allow-Origin': 'https://charlesrendle177-blip.github.io',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const SID = Deno.env.get('TWILIO_ACCOUNT_SID') ?? '';
const TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN') ?? '';
const SERVICE = Deno.env.get('TWILIO_MESSAGING_SERVICE_SID') ?? '';
const MAX_LATE_MS = 6 * 3600_000; // never send a backlog
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const reply = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

async function sendOne(id: string): Promise<{ ok: boolean; error?: string }> {
  // Unconfigured: leave the row queued rather than burning it.
  if (!SID || !TOKEN || !SERVICE) return { ok: false, error: 'Twilio is not connected yet' };
  // Claim first, so the browser and cron can never both send one row.
  const { data: row, error: claimErr } = await db.from('scheduled_messages')
    .update({ status: 'sending' }).eq('id', id).eq('status', 'pending').select().maybeSingle();
  if (claimErr) return { ok: false, error: claimErr.message };
  if (!row) return { ok: false, error: 'already sent or cancelled' };
  const fail = async (error: string) => {
    await db.from('scheduled_messages').update({ status: 'failed', error }).eq('id', id);
    return { ok: false, error };
  };
  if (Date.now() - new Date(row.scheduled_for).getTime() > MAX_LATE_MS) return fail('expired: too late to send');
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + btoa(`${SID}:${TOKEN}`), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: row.to_number, MessagingServiceSid: SERVICE, Body: row.message_body }),
    });
    const j = await res.json();
    if (!res.ok) return fail(`Twilio ${j.code ?? res.status}: ${j.message ?? 'error'}`);
    await db.from('scheduled_messages')
      .update({ status: 'sent', sent_at: new Date().toISOString(), twilio_sid: j.sid }).eq('id', id);
    return { ok: true };
  } catch (e) { return fail(String(e)); }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const body = await req.json().catch(() => ({}));
  if (body.mode === 'immediate' && typeof body.id === 'string') {
    const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
    const { data } = await db.auth.getUser(jwt);
    if (!data?.user) return reply({ ok: false, error: 'not signed in' }, 401);
    const { data: ok } = await db.rpc('mella_allowed', { uid: data.user.id });
    if (ok !== true) return reply({ ok: false, error: 'not allowed' }, 403);
    const { data: due } = await db.from('scheduled_messages').select('scheduled_for').eq('id', body.id).maybeSingle();
    if (!due || new Date(due.scheduled_for).getTime() > Date.now() + 120_000) return reply({ ok: false, error: 'not due' });
    return reply(await sendOne(body.id));
  }
  if (body.mode === 'dispatch') {
    const { data: ok } = await db.rpc('mella_cron_ok', { candidate: req.headers.get('x-cron-secret') ?? '' });
    if (ok !== true) return reply({ ok: false, error: 'forbidden' }, 403);
    const { data: rows, error } = await db.from('scheduled_messages').select('id')
      .eq('status', 'pending').lte('scheduled_for', new Date().toISOString()).order('scheduled_for').limit(50);
    if (error) return reply({ ok: false, error: error.message }, 500);
    let sent = 0;
    for (const r of rows ?? []) if ((await sendOne(r.id)).ok) sent++;
    return reply({ ok: true, due: rows?.length ?? 0, sent });
  }
  return reply({ ok: false, error: 'unknown mode' }, 400);
});
