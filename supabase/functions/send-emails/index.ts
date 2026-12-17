// Sends the emails queued in public.email_outbox through Resend.
//
// Called every minute by pg_cron (see supabase/cron.sql) while emails are
// waiting. Deployed with JWT verification OFF; the x-cron-secret header
// must match the CRON_SECRET secret.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   RESEND_API_KEY  Resend API key (sending access)
//   EMAIL_FROM      e.g. "Liste de Noël <noel@gifts.vrainord.ca>"
//   CRON_SECRET     random string, same value as vault secret email_cron_secret
//   SITE_URL        optional, defaults to the GitHub Pages address
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

import { createClient } from 'npm:@supabase/supabase-js@2';

type Outbox = {
  id: number;
  to_email: string;
  kind: 'invite' | 'item_removed';
  payload: Record<string, unknown>;
};

type Email = { subject: string; html: string; text: string };

const SITE_URL = (Deno.env.get('SITE_URL') || 'https://roychababi.github.io/Daoust_Christmas_List/').replace(/\/?$/, '/');

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function layout(fr: string, en: string, button?: { href: string; fr: string; en: string }) {
  const btn = button
    ? `<p style="margin:28px 0"><a href="${esc(button.href)}" style="background:#9f1d2b;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;display:inline-block">${esc(button.fr)} · ${esc(button.en)}</a></p>`
    : '';
  return `<!doctype html><html><body style="margin:0;background:#f6f1e7;font-family:Georgia,'Times New Roman',serif;color:#22201c">
<div style="max-width:560px;margin:0 auto;padding:32px 20px">
  <p style="font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#1f4a3a;margin:0 0 18px">Liste de Noël · Christmas list</p>
  <div style="background:#fffdf8;border:1px solid #e7dcc6;border-radius:14px;padding:26px 24px;font-size:16px;line-height:1.55">
    ${fr}
    ${btn}
    <hr style="border:0;border-top:1px solid #e7dcc6;margin:26px 0">
    <div style="color:#5d574c">${en}</div>
  </div>
  <p style="font-size:12px;color:#8a8273;margin-top:18px">${esc(SITE_URL)}</p>
</div></body></html>`;
}

function render(e: Outbox): Email {
  const p = e.payload as Record<string, any>;
  if (e.kind === 'invite') {
    const link = `${SITE_URL}#/invite/${p.token}`;
    const fam = esc(p.family_name);
    const code = esc(p.family_code);
    const pinFr = p.has_pin ? 'Connecte-toi avec ton NIP habituel.' : 'Tu choisiras ton NIP à 4 chiffres en ouvrant le lien.';
    const pinEn = p.has_pin ? 'Log in with your usual PIN.' : "You'll choose your 4-digit PIN when you open the link.";
    return {
      subject: `🎄 Liste de Noël de la famille ${p.family_name} · ${p.family_name} family Christmas list`,
      html: layout(
        `<p>Bonjour ${esc(p.member_name)},</p>
         <p>Tu as été ajouté(e) à la liste de Noël de la famille <strong>${fam}</strong>. Ajoute tes idées de cadeaux et vois celles des autres, sans que personne n'achète le même cadeau en double.</p>
         <p>${pinFr}</p>
         <p>Code de la famille pour les prochaines fois : <strong style="font-size:20px;letter-spacing:.15em">${code}</strong></p>`,
        `<p>Hi ${esc(p.member_name)},</p>
         <p>You've been added to the <strong>${fam}</strong> family Christmas list. Add your wishes and see everyone else's, with no more duplicate gifts.</p>
         <p>${pinEn}</p>
         <p>Family code for next time: <strong>${code}</strong></p>`,
        { href: link, fr: 'Ouvrir ma liste', en: 'Open my list' },
      ),
      text: `Bonjour ${p.member_name},\n\nTu as été ajouté(e) à la liste de Noël de la famille ${p.family_name}.\n${pinFr}\nOuvrir : ${link}\nCode de la famille : ${p.family_code}\n\n---\n\nHi ${p.member_name},\n\nYou've been added to the ${p.family_name} family Christmas list.\n${pinEn}\nOpen: ${link}\nFamily code: ${p.family_code}\n`,
    };
  }

  // item_removed
  const bought = p.bought === true || p.bought === 'true';
  const owner = esc(p.owner_name);
  const item = esc(p.item_name);
  const fr = bought
    ? `<p>Bonjour ${esc(p.claimer_name)},</p>
       <p><strong>${owner}</strong> a retiré <strong>« ${item} »</strong> de sa liste. Tu l'avais déjà <strong>acheté</strong>.</p>
       <p>Tu peux le garder quand même, ou vérifier discrètement avec quelqu'un avant Noël. ${owner} ne sait pas que tu l'avais pris.</p>`
    : `<p>Bonjour ${esc(p.claimer_name)},</p>
       <p><strong>${owner}</strong> a retiré <strong>« ${item} »</strong> de sa liste. Tu l'avais <strong>réservé</strong>.</p>
       <p>Tu voudras peut-être choisir autre chose. ${owner} ne sait pas que tu l'avais pris.</p>`;
  const en = bought
    ? `<p>Hi ${esc(p.claimer_name)},</p>
       <p><strong>${owner}</strong> removed <strong>"${item}"</strong> from their list. You had already <strong>bought</strong> it.</p>
       <p>You can keep it anyway, or quietly check with someone before Christmas. ${owner} doesn't know you had it.</p>`
    : `<p>Hi ${esc(p.claimer_name)},</p>
       <p><strong>${owner}</strong> removed <strong>"${item}"</strong> from their list. You had <strong>claimed</strong> it.</p>
       <p>You may want to pick something else. ${owner} doesn't know you had it.</p>`;
  return {
    subject: bought
      ? `${p.owner_name} a retiré un cadeau que tu as acheté · removed a gift you bought`
      : `${p.owner_name} a retiré un cadeau que tu as réservé · removed a gift you claimed`,
    html: layout(fr, en, { href: `${SITE_URL}#/claims`, fr: 'Voir mes cadeaux', en: 'See my gifts' }),
    text: `${p.owner_name} a retiré « ${p.item_name} » de sa liste (${bought ? 'acheté' : 'réservé'}).\n${p.owner_name} removed "${p.item_name}" from their list (you had ${bought ? 'bought' : 'claimed'} it).\n\n${SITE_URL}#/claims\n`,
  };
}

Deno.serve(async (req) => {
  const secret = Deno.env.get('CRON_SECRET');
  if (!secret || req.headers.get('x-cron-secret') !== secret) {
    return new Response('forbidden', { status: 403 });
  }
  const apiKey = Deno.env.get('RESEND_API_KEY');
  const from = Deno.env.get('EMAIL_FROM');
  if (!apiKey || !from) {
    return Response.json({ skipped: 'RESEND_API_KEY or EMAIL_FROM not set; emails stay queued' });
  }

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
  const { data, error } = await db.rpc('email_claim_batch', { p_limit: 20 });
  if (error) return Response.json({ error: error.message }, { status: 500 });

  let sent = 0;
  let failed = 0;
  for (const e of (data ?? []) as Outbox[]) {
    let ok = false;
    let err: string | null = null;
    try {
      const mail = render(e);
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [e.to_email], subject: mail.subject, html: mail.html, text: mail.text }),
      });
      ok = res.ok;
      if (!ok) err = `Resend ${res.status}: ${(await res.text()).slice(0, 300)}`;
    } catch (x) {
      err = String(x);
    }
    await db.rpc('email_mark', { p_id: e.id, p_ok: ok, p_error: err });
    ok ? sent++ : failed++;
  }
  return Response.json({ sent, failed });
});
