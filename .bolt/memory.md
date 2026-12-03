# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and a reception/inbound agent.
- Goal: answer client calls for solopreneurs while they work, capture messages, notify via SMS, and sell the service (USD 200/month, website included free). Owner wants the free web + weekly commercials promoted more prominently in sales calls.
- Spanish-first; English and Mandarin supported only with verified/pronounce-enabled voices. Never claim unsupported languages.
- Outbound pipeline tracks conversion funnel (731 calls → ~181 reached human → 108 hung up), driving iterative script improvements.

## Brand personality & voice

- Anna persona: bilingual (Spanish-first), warm, sales-oriented with spoken examples, listens, brief turns.
- Never impersonates a human; discloses AI identity only on direct question — never "asistente virtual" in the opening.
- No-pressure sales; only closes when explicit interest shown.

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- UI has a US agent card; live-transfer UI/status text removed.
- Publishing flow: "Configurar" (sync script/voice to ElevenLabs) then "Iniciar"; dialer kept DETAINED while changes deploy — **except** when owner says not to pause; deploy script changes live while dialer keeps calling, then verify via inspect.
- Dialer panel shows lead priority breakdown (Alta/Media/Baja counts, active US queue only).
- Auth UX: "Su sesión expiró" + jump to login for genuine expiry only. Admin login at `/acceso-administrador`; connection errors surface as "No se pudo conectar. Intenta de nuevo." (distinct from wrong-password errors).
- Debugging discipline for admin auth incidents: inspect function logs, reproduce with a fake credential, never use the real password.

## Decisions, constraints & rationale

- No live transfers: removed `transfer_to_number` tool, prompts, verifiers, UI status, and live-availability requirements.
- Callback within 24h only if explicit interest + agreement; DST-aware, no appointments without agreement.
- Fixed pricing USD 200/month; website included free. No invented fees, guarantees, results, or promos.
- Inbound prioritizes caller intent (support first), not selling. Samples sent via SMS only after follow-up human conversation with confirmed interest.
- Serverless functions: no cross-function imports — copy helpers locally.
- Preserve existing numbers, secrets, history, campaign state. No test calls/SMS to clients.

### Admin auth (root-cause fixed; server-side only, no site publish needed)
- Password created once, never rotated (rotation had revoked all sessions); stored encrypted server-side, first login after deploy sets it once.
- Heartbeat: token auto-renewed every 55 min, on tab refocus, after session actions; server slides a true 12-hour rolling window.
- Browser allowlist of permitted serverless functions must include new functions.

### Outbound script v c5 (deployed)
- Call screen: one-phrase answer then silent up to 45 s waiting for human; 20 s cutoff only when no call screen. Opening in a single turn; no "¿hablo con…?" / "asistente virtual".
- Promotion before appointment: web + 2 weekly commercials mentioned in one short phrase before asking for the 10-min call.
- Web offer on rejection ("ahora no", "próximo año", "ya tengo a alguien", no interest): free web + ask for email (max twice, spelled out). Exception: "no me llame más" → hang up, no offer.
- Interruption resume rule: Anna resumes pending phrase next turn ("Le decía: …").
- Lead source matches reference field: "El Clasificado" only for those leads; else "vi su negocio en línea".
- "No tengo trabajo ahorita" / sick: offer callback another day, like any callback.
- Smart retries: 7:30–9:00, 12:00–13:00, 17:00–18:00 local Mon–Fri, max 3 attempts; DO_NOT_CALL excluded forever.
- Latency: eager turn-taking, speculative responses, minimal reasoning, turbo voice; no `tts_extra` (deprecated, can block sync).

### US lead prioritization (DB; ordering-only)
- `priority_score` (0–100) in `us_leads`; ordering within "never-called first" + timezone windows; recalculated on import and "Reclasificar lista".
- Raise: El Clasificado +30, named contact +15, owner-operated +15, Spanish name +10, answered Spanish before +20. Lower: chains −40, receptionist/IVR-only −25. Levels: ≥70 alta, ≥40 media, else baja. Classification in `us_classify_lead_rows`; order by `claim_us_call`; DB + repo mirror edits together.
- No `unaccent` extension — explicit-accent regex. Failed call counts as retry only from next day.

### Dialer concurrency fix (owner-urgent: always 10 lines; done live, never paused the dialer, no billing/Telnyx-limit changes)
- Root cause chain: (1) 30 s tick with line refill last; (2) no immediate line release on call end — webhook now frees the line the instant ElevenLabs closes the conversation (late `finished_at` sync had inflated "in flight"); (3) "courtesy channel" removed from the line budget (only real Telnyx channel-limit errors should temporarily lower it, re-raise after 2 min); (4) tick now runs every 10 s (migration).
- Deeper bottleneck: `claim_us_call` took 13.1 s/claim (full `us_calls` scan per candidate via unindexed `lead_id`); rewritten to aggregate calls per lead in ONE pass → ~0.55 s/claim. Tick reordered: claim + dispatch FIRST, sync/reconcile maintenance after; each dispatch fires as soon as its claim resolves (not batch-waiting). Claims run in parallel.
- Measured 3-min window post-fix: avg 7.5/10 lines occupied (was ~3–4), 8.3 calls/min (was 3.4). Not 10 because many no-answer/invalid numbers.
- No index was added on `us_calls.lead_id` — the single-pass aggregation in the function is the fix.
- Test suite: 30/30 green (one new test pins the tick order: claim before sync).

## Open questions & assumptions

- Confirm occupancy holds at ~10 over a second measurement window; explain why auto-returning a test call attempt returned false (test reservation deleted; lead fully restored manually — no call counted).
- Owner must paste the post-call webhook secret in the new-account panel.
- Re-run deploys of other serverless functions (us-sms, chatwoot-webhook, plw-hotel-demo, plh-secretary-converse) if cross-function import fixes still pending.
- Admin auth final fix deployed server-side; owner should confirm login works at `/acceso-administrador` and that simultaneous logins don't kill each other's session.
- Pending validation: pickup rates in call-screen windows, first-turn hangups, priority-ordering conversion lift, and whether c5's early web mention + email-on-rejection improves lead capture (track via DB).
- Owner may want weight tuning (e.g., English "plumbing" keywords raising priority); reviewing 10 examples per level via provided SQL query.
- Migration mirror file for the 10 s tick could not be created on disk (project safety block); migration applied in DB — recreate mirror when possible.