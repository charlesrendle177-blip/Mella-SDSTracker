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

// Daily check. Problems go to the app's banner and, if Twilio works, a text.
async function health() {
  const problems: string[] = [];
  const auth = { Authorization: 'Basic ' + btoa(`${SID}:${TOKEN}`) };
  const A = `https://api.twilio.com/2010-04-01/Accounts/${SID}`;
  const { data: h, error } = await db.rpc('mella_health');
  if (error || !h) problems.push('the database check failed');
  else {
    if (h.failed) problems.push(`${h.failed} text(s) failed in the last day`);
    if (h.overdue) problems.push(`${h.overdue} text(s) overdue`);
    if (h.stuck) problems.push(`${h.stuck} text(s) stuck while sending`);
    if (!h.dispatch_ok) problems.push('the automatic schedule is not running');
    if (h.missing_cvs) problems.push(`${h.missing_cvs} CV(s) missing`);
  }
  try {
    const b = await fetch(`${A}/Balance.json`, { headers: auth });
    if (!b.ok) problems.push(`Twilio login refused (${b.status})`);
    else { const j = await b.json(); if (Number(j.balance) < 5) problems.push(`Twilio balance low: ${j.balance} ${j.currency}`); }
    const since = new Date(Date.now() - 25 * 3600_000).toISOString();
    const { data: sent } = await db.from('scheduled_messages').select('twilio_sid').eq('status', 'sent').gte('sent_at', since);
    let undelivered = 0;
    for (const m of sent ?? []) {
      if (!m.twilio_sid) continue;
      const r = await fetch(`${A}/Messages/${m.twilio_sid}.json`, { headers: auth });
      if (r.ok && ['failed', 'undelivered'].includes((await r.json()).status)) undelivered++;
    }
    if (undelivered) problems.push(`${undelivered} text(s) not delivered`);
  } catch { problems.push('Twilio could not be reached'); }
  const now = new Date().toISOString();
  const { error: saveErr } = await db.from('hub_data').upsert({ key: 'mella_health', value: { checkedAt: now, problems }, updated_at: now });
  let alerted = false;
  const to = Deno.env.get('ALERT_NUMBER');
  if (problems.length && to) {
    try {
      const r = await fetch(`${A}/Messages.json`, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: to, MessagingServiceSid: SERVICE, Body: 'Mella tracker problem: ' + problems.join('; ') }),
      });
      alerted = r.ok;
    } catch { /* the banner still shows it */ }
  }
  return { ok: !saveErr, problems, alerted };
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
  if (body.mode === 'health') {
    const { data: ok } = await db.rpc('mella_cron_ok', { candidate: req.headers.get('x-cron-secret') ?? '' });
    if (ok !== true) return reply({ ok: false, error: 'forbidden' }, 403);
    return reply(await health());
  }
  return reply({ ok: false, error: 'unknown mode' }, 400);
});
