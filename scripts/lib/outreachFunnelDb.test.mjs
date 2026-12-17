// Email-first sales funnel (migration 20261217120000) on the real migrations (PGlite): replies stored for
// Workflow 07, funnel decisions by an administrator, and the callback for Alejandro (agent-2) created only
// when the prospect agreed to a call and passes phone eligibility. Fictional data; nothing is sent.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction, AGENT, F } from './outreachFixtures.mjs';

let db;
before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
});
after(async () => {
  await db?.close();
});
const inTx = (work) => inTransaction(db, work);
const one = async (rows) => (await rows)[0].r;

const EMAIL = {
  [F.contactReady]: 'owner@fixture-roofing.test',
  [F.contactNoConsent]: 'owner@fixture-plumbing.test',
  [F.contactSuppressed]: 'owner@fixture-painting.test',
  [F.contactTest]: 'recipient@plw-internal-test.test',
  [F.contactForeign]: 'owner@fixture-tours.test',
};
const DOMAIN = (contactId) => EMAIL[contactId].split('@')[1];
const soon = () => new Date(Date.now() + 2 * 3600_000).toISOString();

/** The engine emailed this contact: an approved opening imported through a batch. */
async function markEmailed(asPostgres, contactId, n = 1) {
  await asPostgres(
    `INSERT INTO email_outreach.content_reviews (contact_id, campaign_id, business_name, email, domain, personalized_opening,
       evidence_used, word_count, review_status, reviewed_by, reviewed_at, import_status, instantly_lead_id, imported_at)
     VALUES ($1, $2, 'Fixture', $3, $4, 'Saw your crew handles same-day estimates.', '["Website"]', 7,
             'approved', 'admin-1', now(), 'imported', $5, now())`,
    [contactId, F.CAMPAIGN, EMAIL[contactId], DOMAIN(contactId), `b0000000-0000-4000-8000-00000000010${n}`]
  );
}
const reply = (service, email, text = 'Sounds interesting, tell me more.', at = new Date().toISOString(), signal = 'reply') =>
  one(service('SELECT public.plw_outreach_record_reply($1, $2, $3, $4, $5, $6, $7) AS r',
    [email, F.CAMPAIGN, at, 'Re: Quick question', text, 'https://app.instantly.ai/app/unibox?thread=fixture', signal]));
const stage = (admin, contactId, value, notes = 'Asked about pricing for a new website.') =>
  one(admin('SELECT public.plw_outreach_admin_set_funnel_stage($1, $2, $3) AS r', [contactId, value, notes]));
const callback = (admin, contactId, { due = soon(), phone = null, notes = 'Agreed by email to a call tomorrow.' } = {}) =>
  one(admin('SELECT public.plw_outreach_admin_create_callback($1, $2, $3, $4) AS r', [contactId, due, phone, notes]));
const enableAlejandro = (asPostgres, on = true) =>
  asPostgres(`UPDATE public.staff_profiles SET is_enabled = $1 WHERE id = 'agent-2'`, [on]);
const funnel = (admin, stageFilter = null) =>
  one(admin('SELECT public.plw_outreach_admin_list_funnel($1, 25, 0) AS r', [stageFilter]));

test('replies: stored once, matched to the contact, only for the campaign and only by the n8n API', async () => {
  await inTx(async ({ service, admin, asPostgres }) => {
    const first = await reply(service, ' Owner@Fixture-Roofing.test ');
    assert.deepEqual([first.status, first.matched, first.email, first.sending_enabled], ['success', true, EMAIL[F.contactReady], false]);
    const at = (await asPostgres('SELECT received_at FROM email_outreach.replies WHERE id = $1', [first.reply_id]))[0].received_at;
    assert.equal((await reply(service, EMAIL[F.contactReady], 'again', new Date(at).toISOString())).status, 'duplicate');
    assert.equal((await reply(service, 'stranger@elsewhere.test')).matched, false);
    await assert.rejects(service('SELECT public.plw_outreach_record_reply($1, $2, now(), $3, $4, NULL, $5)',
      [EMAIL[F.contactReady], F.OTHER_UUID, 's', 't', 'reply']), /Unauthorized campaign/);
    await assert.rejects(service(`SELECT public.plw_outreach_record_reply($1, $2, now() + interval '1 hour', 's', 't', NULL, 'reply')`,
      [EMAIL[F.contactReady], F.CAMPAIGN]), /Invalid event timestamp/);
    await assert.rejects(admin(`SELECT public.plw_outreach_record_reply('a@b.test', $1, now(), 's', 't', NULL, 'reply')`, [F.CAMPAIGN]),
      /permission denied/, 'a browser cannot write replies');
    await assert.rejects(asPostgres('UPDATE email_outreach.replies SET snippet = $1', ['changed']), /append-only/);
  });
});

test('funnel stages: only for contacts the engine emailed and who replied; opted-out contacts are not emailed again', async () => {
  await inTx(async ({ service, admin, asPostgres, call }) => {
    assert.equal((await stage(admin, F.contactReady, 'interested')).code, 'not_emailed');
    await markEmailed(asPostgres, F.contactReady);
    assert.equal((await stage(admin, F.contactReady, 'interested')).code, 'no_reply');
    await reply(service, EMAIL[F.contactReady]);
    assert.equal((await stage(admin, F.contactReady, 'qualifying')).code, 'mark_interested_first');
    assert.equal((await stage(admin, F.contactReady, 'interested', 'x')).code, 'notes_required');

    const interested = await stage(admin, F.contactReady, 'interested');
    assert.deepEqual([interested.status, interested.previous_stage, interested.stage], ['success', 'replied', 'interested']);
    assert.equal((await stage(admin, F.contactReady, 'interested')).code, 'already_in_stage');
    assert.equal((await stage(admin, F.contactReady, 'qualifying', 'Needs a new site; owner decides.')).status, 'success');
    assert.equal((await stage(admin, F.contactReady, 'qualifying', 'Budget about $1,500; wants it in January.')).status, 'success');

    // A suppressed address replied: tracked, but the funnel does not continue by email.
    await markEmailed(asPostgres, F.contactSuppressed, 2);
    await reply(service, EMAIL[F.contactSuppressed]);
    assert.equal((await stage(admin, F.contactSuppressed, 'interested')).code, 'contact_opted_out');

    // Not interested = an email opt-out, like Record opt-out.
    await markEmailed(asPostgres, F.contactNoConsent, 3);
    await reply(service, EMAIL[F.contactNoConsent], 'We are all set, thanks.');
    const no = await stage(admin, F.contactNoConsent, 'not_interested', 'Said they are all set.');
    assert.deepEqual([no.status, no.opted_out], ['success', true]);
    const [s] = await asPostgres('SELECT reason, source FROM email_outreach.suppressions WHERE email = $1', [EMAIL[F.contactNoConsent]]);
    assert.deepEqual(s, { reason: 'Replied not interested (funnel)', source: 'manual_revocation:admin-1' });
    assert.equal((await stage(admin, F.contactNoConsent, 'interested')).code, 'contact_opted_out');

    const audit = await asPostgres(`SELECT action, outcome, detail->>'code' AS code FROM email_outreach.admin_events
                                    WHERE action = 'funnel.stage' ORDER BY occurred_at, id`);
    assert.equal(audit.filter((a) => a.outcome === 'success').length, 4);
    assert.ok(audit.some((a) => a.code === 'not_emailed') && audit.some((a) => a.code === 'contact_opted_out'), 'refusals are audited');

    await assert.rejects(call(AGENT, 'SELECT public.plw_outreach_admin_set_funnel_stage($1, $2, $3)',
      [F.contactReady, 'qualifying', 'An agent tries.']), /not_authorized/);
    await assert.rejects(admin('SELECT public.plw_outreach_admin_set_funnel_stage($1, $2, $3)',
      [F.contactReady, 'qualifying', 'No gateway key.'], { gateway: null }), /not_authorized/);
    await assert.rejects(asPostgres('DELETE FROM email_outreach.funnel_events'), /append-only/);
  });
});

test('callback: created for Alejandro only after an agreement, with eligible phone, never for the AI dialers', async () => {
  await inTx(async ({ service, admin, asPostgres }) => {
    await enableAlejandro(asPostgres);
    assert.equal((await callback(admin, F.contactReady)).code, 'not_emailed');
    await markEmailed(asPostgres, F.contactReady);
    assert.equal((await callback(admin, F.contactReady)).code, 'no_reply');
    await reply(service, EMAIL[F.contactReady], 'Yes, call me tomorrow at 10.');
    assert.equal((await callback(admin, F.contactReady, { due: new Date(Date.now() - 2 * 3600_000).toISOString() })).code, 'invalid_due_at');
    assert.equal((await callback(admin, F.contactReady, { due: new Date(Date.now() + 50 * 86400_000).toISOString() })).code, 'invalid_due_at');

    // The call center's own do-not-call list counts too.
    await asPostgres(`INSERT INTO public.ai_outbound_do_not_call (phone, reason) VALUES ('+18135550100', 'Fixture')`);
    const refused = await callback(admin, F.contactReady);
    assert.equal(refused.code, 'phone_not_eligible');
    const [why] = await asPostgres(`SELECT detail FROM email_outreach.admin_events WHERE action = 'funnel.callback' AND outcome = 'rejected'
                                    AND detail->>'code' = 'phone_not_eligible'`);
    assert.deepEqual(why.detail.checks.filter((c) => !c.ok).map((c) => c.key), ['not_on_call_center_do_not_call']);
    await asPostgres(`DELETE FROM public.ai_outbound_do_not_call WHERE phone = '+18135550100'`);

    await enableAlejandro(asPostgres, false);
    assert.equal((await callback(admin, F.contactReady)).code, 'agent_unavailable');
    await enableAlejandro(asPostgres);

    const due = soon();
    const made = await callback(admin, F.contactReady, { due });
    assert.deepEqual([made.status, made.agent_id, made.phone, made.sending_enabled], ['success', 'agent-2', '+18135550100', false]);
    const [p] = await asPostgres('SELECT * FROM public.prospects WHERE id = $1', [made.prospect_id]);
    assert.deepEqual([p.source, p.owner_id, p.stage, p.phone, p.idempotency_key, p.is_test],
      ['lista_agente', 'agent-2', 'interested', '+18135550100', `email_outreach:${F.contactReady}`, false]);
    const counts = (await asPostgres(`SELECT
        (SELECT count(*)::int FROM public.conversations WHERE prospect_id = $1) AS conversations,
        (SELECT count(*)::int FROM public.assignment_queue WHERE prospect_id = $1 AND status = 'assigned' AND assigned_to = 'agent-2') AS queue,
        (SELECT count(*)::int FROM public.assignment_history WHERE prospect_id = $1 AND to_owner_id = 'agent-2') AS history,
        (SELECT count(*)::int FROM public.private_notes WHERE prospect_id = $1 AND author_id = 'agent-2' AND body LIKE '%Hora acordada%') AS notes,
        (SELECT count(*)::int FROM public.notifications WHERE prospect_id = $1 AND staff_id = 'agent-2') AS notifications`, [made.prospect_id]))[0];
    assert.deepEqual(counts, { conversations: 1, queue: 1, history: 1, notes: 1, notifications: 1 });
    const [f] = await asPostgres('SELECT kind, agent_id, completed, due_at FROM public.followups WHERE id = $1', [made.followup_id]);
    assert.deepEqual([f.kind, f.agent_id, f.completed, new Date(f.due_at).toISOString()], ['callback', 'agent-2', false, due]);

    assert.equal((await callback(admin, F.contactReady)).code, 'callback_exists', 'one open callback at a time');
    await asPostgres('UPDATE public.followups SET completed = true WHERE id = $1', [made.followup_id]);
    const again = await callback(admin, F.contactReady, { notes: 'Missed the first call; agreed a new time by email.' });
    assert.equal(again.prospect_id, made.prospect_id, 'the same customer gets the new callback');
    assert.equal((await asPostgres(`SELECT count(*)::int AS n FROM public.prospects WHERE idempotency_key = $1`,
      [`email_outreach:${F.contactReady}`]))[0].n, 1);

    const list = await funnel(admin, 'call_agreed');
    assert.equal(list.total, 1);
    assert.deepEqual([list.rows[0].stage, list.rows[0].callback.completed, list.rows[0].call.eligible], ['call_agreed', false, true]);
    const audit = await asPostgres(`SELECT count(*)::int AS n FROM email_outreach.admin_events WHERE action = 'funnel.callback' AND outcome = 'success'`);
    assert.equal(audit[0].n, 2);
  });
});

test('callback: no valid US number, a foreign business, an internal test or a do-not-call never reaches Alejandro', async () => {
  await inTx(async ({ service, admin, asPostgres }) => {
    await enableAlejandro(asPostgres);
    const cases = [
      [F.contactNoConsent, null, ['has_valid_us_phone']],
      [F.contactForeign, null, ['has_valid_us_phone', 'us_business']],
      [F.contactTest, null, ['not_internal_test']],
      [F.contactForeign, '813-555-0103', ['us_business']],
    ];
    let n = 1;
    for (const [contactId] of new Map(cases.map((c) => [c[0], c]))) {
      await markEmailed(asPostgres, contactId, n++);
      await reply(service, EMAIL[contactId], 'Call me.');
    }
    for (const [contactId, phone, failing] of cases) {
      assert.equal((await callback(admin, contactId, { phone })).code, 'phone_not_eligible', `${contactId} ${phone}`);
      const call = await one(asPostgres('SELECT email_outreach.call_eligibility(c.lead_id, $2) AS r FROM email_outreach.contacts c WHERE c.id = $1',
        [contactId, phone]));
      assert.deepEqual(call.checks.filter((c) => !c.ok).map((c) => c.key), failing);
    }
    // PLW's outreach do-not-call list stops the callback; a number the prospect gave is checked the same way.
    await markEmailed(asPostgres, F.contactReady, 9);
    await reply(service, EMAIL[F.contactReady], 'Call my cell instead.');
    await asPostgres(`INSERT INTO email_outreach.phone_suppressions (phone, reason, source) VALUES ('8135550104', 'Asked not to be called', 'fixture')`);
    assert.equal((await callback(admin, F.contactReady, { phone: '(813) 555-0104' })).code, 'phone_not_eligible');
    const ok = await callback(admin, F.contactNoConsent, { phone: '+1 813 555 0105' });
    assert.deepEqual([ok.status, ok.phone], ['success', '+18135550105'], 'a number the prospect gave, when eligible');
  });
});

test('callback: an email opt-out does not cancel a call the prospect asked for; a number another customer owns is refused', async () => {
  await inTx(async ({ service, admin, asPostgres }) => {
    await enableAlejandro(asPostgres);
    await markEmailed(asPostgres, F.contactReady);
    await reply(service, EMAIL[F.contactReady], 'Stop emailing me, just call me.');
    await asPostgres(`SELECT email_outreach.revoke_email_consent($1, 'Reply asked to stop', 'fixture')`, [F.contactReady]);

    await asPostgres(`INSERT INTO public.prospects (business_name, phone, source, owner_id) VALUES ('Someone Else', '813-555-0100', 'ai_call_us', 'agent-1')`);
    assert.equal((await callback(admin, F.contactReady)).code, 'phone_belongs_to_other_customer');
    await asPostgres(`DELETE FROM public.prospects WHERE business_name = 'Someone Else'`);

    const made = await callback(admin, F.contactReady);
    assert.equal(made.status, 'success', 'phone eligibility is separate from email');
    assert.equal((await one(asPostgres('SELECT email_outreach.email_eligibility($1) AS r', [F.contactReady]))).eligible, false,
      'and the address stays suppressed for email');
  });
});

test('funnel list: needs a decision after every new reply; replies from unknown addresses are listed apart', async () => {
  await inTx(async ({ service, admin, asPostgres }) => {
    await markEmailed(asPostgres, F.contactReady);
    const t0 = new Date(Date.now() - 3600_000).toISOString();
    await reply(service, EMAIL[F.contactReady], 'Interested.', t0);
    await reply(service, 'stranger@elsewhere.test', 'Who is this?');
    let list = await funnel(admin);
    assert.deepEqual([list.total, list.counts.needs_decision, list.counts.replied, list.unmatched.length], [1, 1, 1, 1]);
    assert.deepEqual([list.rows[0].emailed, list.rows[0].reply_count, list.rows[0].call.phone], [true, 1, '8135550100']);
    await stage(admin, F.contactReady, 'interested');
    list = await funnel(admin, 'needs_decision');
    assert.equal(list.total, 0);
    await reply(service, EMAIL[F.contactReady], 'What would it cost?');
    list = await funnel(admin, 'needs_decision');
    assert.deepEqual([list.total, list.rows[0].stage, list.rows[0].decisions.length], [1, 'interested', 1]);
    assert.equal(list.sending_enabled, false);
    await assert.rejects(admin(`SELECT public.plw_outreach_admin_list_funnel('bogus', 25, 0)`), /invalid stage/);
  });
});

test('workflow 07 hand-off, email first: only an explicit agreement to a call reaches Alejandro, once; demo and interest wait for a person', async () => {
  await inTx(async ({ service, admin, asPostgres }) => {
    await enableAlejandro(asPostgres);
    const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
    const customers = async () => (await asPostgres(`SELECT count(*)::int AS n FROM public.prospects WHERE idempotency_key = $1`,
      [`email_outreach:${F.contactReady}`]))[0].n;
    // Not emailed by this engine, or an unknown address: stored, never handed over.
    assert.deepEqual((await reply(service, EMAIL[F.contactReady], 'Call me', ago(9), 'call')).handoff, { status: 'refused', code: 'not_emailed' });
    assert.deepEqual((await reply(service, 'stranger@elsewhere.test', 'Call me', ago(9), 'call')).handoff, { status: 'refused', code: 'contact_not_found' });
    await markEmailed(asPostgres, F.contactReady);

    // A demo request or interest is stored for a person and creates no callback.
    for (const [text, signal, min] of [['Thanks', 'reply', 8], ['Demo', 'demo', 7], ['How much is it?', 'interested', 6]]) {
      assert.deepEqual((await reply(service, EMAIL[F.contactReady], text, ago(min), signal)).handoff, { status: 'not_applicable', code: null }, signal);
    }
    assert.equal(await customers(), 0);
    const waiting = (await funnel(admin, 'needs_decision')).rows[0];
    assert.deepEqual([waiting.stage, waiting.reply_count], ['replied', 4]);

    const at = ago(5);
    const call = await reply(service, EMAIL[F.contactReady], 'Yes, call me tomorrow at 10.', at, 'call');
    assert.deepEqual([call.status, call.handoff, call.sending_enabled], ['success', { status: 'success', code: null }, false]);
    const [p] = await asPostgres(`SELECT id, owner_id, source, stage, created_by FROM public.prospects WHERE idempotency_key = $1`,
      [`email_outreach:${F.contactReady}`]);
    assert.deepEqual([p.owner_id, p.source, p.stage, p.created_by], ['agent-2', 'lista_agente', 'interested', null]);
    const handed = (await asPostgres(`SELECT
        (SELECT count(*)::int FROM public.followups WHERE prospect_id = $1 AND agent_id = 'agent-2' AND kind = 'callback'
           AND NOT completed AND title LIKE 'Llamar (pidió llamada por correo)%') AS callbacks,
        (SELECT count(*)::int FROM public.private_notes WHERE prospect_id = $1 AND body LIKE '%pidiendo una llamada%'
           AND body LIKE '%call me tomorrow at 10%') AS notes,
        (SELECT count(*)::int FROM public.notifications WHERE prospect_id = $1 AND staff_id = 'agent-2') AS notifications,
        (SELECT count(*)::int FROM public.assignment_history WHERE prospect_id = $1 AND actor_id IS NULL) AS history,
        (SELECT count(*)::int FROM email_outreach.funnel_events WHERE decided_by = 'system:reply_rules') AS decisions`, [p.id]))[0];
    assert.deepEqual(handed, { callbacks: 1, notes: 1, notifications: 1, history: 1, decisions: 1 });

    // The same webhook again stores nothing and hands nothing; a later call request finds the open callback.
    const again = await reply(service, EMAIL[F.contactReady], 'Yes, call me tomorrow at 10.', at, 'call');
    assert.deepEqual([again.status, again.handoff.status], ['duplicate', 'not_applicable']);
    const later = await reply(service, EMAIL[F.contactReady], 'Call me at 3 instead.', ago(-1), 'call'); // after the hand-off (now() is frozen in a transaction)
    assert.deepEqual(later.handoff, { status: 'refused', code: 'callback_exists' });
    assert.equal((await asPostgres(`SELECT count(*)::int AS n FROM public.followups WHERE prospect_id = $1`, [p.id]))[0].n, 1);
    assert.equal(await customers(), 1);
    const row = (await funnel(admin, 'call_agreed')).rows[0];
    assert.deepEqual([row.stage, row.needs_decision, row.decisions[0].decided_by], ['call_agreed', true, 'system:reply_rules'],
      'the newer reply waits for a person');

    // No valid US phone, or Alejandro off: the reply waits in the Funnel tab.
    await markEmailed(asPostgres, F.contactNoConsent, 2);
    assert.deepEqual((await reply(service, EMAIL[F.contactNoConsent], 'Call me', ago(4), 'call')).handoff,
      { status: 'refused', code: 'phone_not_eligible' });
    await enableAlejandro(asPostgres, false);
    await markEmailed(asPostgres, F.contactForeign, 3);
    assert.equal((await reply(service, EMAIL[F.contactForeign], 'Call me', ago(4), 'call')).handoff.status, 'refused');
    assert.equal((await funnel(admin, 'needs_decision')).total, 3);
    await assert.rejects(service(`SELECT email_outreach.hand_to_agent($1, now(), NULL, 'x', 'n8n', 'reply_call')`, [F.contactReady]),
      /permission denied/, 'only the database functions call the hand-off');
  });
});
