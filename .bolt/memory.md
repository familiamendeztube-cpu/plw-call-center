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
- Admin panel `/admin/prospectos` includes a remarcador (callback-redialer) panel reading state via RPC functions (snapshot, iniciar, continuar, pausar, detener, guardar límites); load failures surface as "No se pudo cargar el remarcador."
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

### Dialer concurrency fix (owner-urgent: always 10 lines; done live, never paused the dialer)
- Root cause chain: tick refill last; no immediate line release on call end (webhook now frees line instantly); "courtesy channel" removed from line budget; tick every 10 s (migration).
- `claim_us_call` rewritten to aggregate calls per lead in ONE pass → ~0.55 s/claim (was 13.1 s); tick reordered: claim + dispatch FIRST, sync after; claims run in parallel.
- No index on `us_calls.lead_id` — single-pass aggregation is the fix. Post-fix: avg 7.5/10 lines, 8.3 calls/min.
- 30/30 tests green (one pins tick order: claim before sync).

### Remarcador (callback redialer, /admin/prospectos)
- **Incident (fixed):** a migration accidentally revoked EXECUTE on `authenticated` for remarker RPC functions ("permission denied for function remarker_snapshot"). Restored EXECUTE for all panel RPCs; each still validates admin internally — never opened to `anon`. **Lesson: migrations must preserve GRANT EXECUTE on `authenticated` for panel functions.**
- Status confirmed (owner-initiated, untouched): iniciado/active, pausado=false, ronda 5, tics every 10 s.
- Rule adjustment: a main dialer that already met its daily limit (e.g. 300) counts as "detenido" for line-budget purposes, so the active remarcador can use the 10 lines without anyone pausing the main dialer — owner's states untouched.
- Calling window 9–17 hora Central; queue snapshot: 46 eligible when open, 510 Costa Rica hidden, 5 future appointments, 0 do-not-call.

## Open questions & assumptions

- Confirm occupancy holds at ~10 over a second measurement window; explain why a test call attempt returned false.
- Re-run deploys of other serverless functions (us-sms, chatwoot-webhook, plw-hotel-demo, plh-secretary-converse) if cross-function import fixes still pending.
- Admin auth: owner should confirm login at `/acceso-administrador` and that simultaneous logins don't kill each other's session.
- Verify remarcador panel loads numbers (cola 46, ocultos CR 510) without errors after permission fix, and that first remarcador calls happen at 9 AM Central.
- Pending validation: pickup rates in call-screen windows, first-turn hangups, priority-ordering conversion lift, c5's early web mention + email-on-rejection lead capture (track via DB).
- Owner may want priority weight tuning (e.g., English "plumbing" keywords); reviewing 10 examples per level via provided SQL query.
- Migration mirror file for the 10 s tick could not be created on disk (project safety block); migration applied in DB — recreate mirror when possible.