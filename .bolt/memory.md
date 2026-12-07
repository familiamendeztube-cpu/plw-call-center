# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and "PLW USA – Recepción" (inbound receptionist/callback). Service: answering client calls for solopreneurs while they work; USD 200/month with website included free.
- Inbound number +1 786-733-0959 routes to the AI receptionist. Outbound funnel history (731 calls → ~181 reached → 108 hung up) plus daily human-call analysis drives script iteration.
- Spanish-first; English only after caller answers in English; Mandarin/Vietnamese used only as short demo phrases. Never claim unsupported languages.
- Users/roles: owner (admin panel, `/acceso-administrador`), human agents Jose and Alejandro with an agent UI.

## Brand personality & voice

- Anna persona: warm, sales-oriented, brief turns; never more than two sentences without asking a question.
- Never impersonates a human; discloses AI identity ("asistente virtual") when asked — owner confirmed this disclosure must stay.
- No-pressure sales; never invent prices, guarantees, results, or promos. Interruption resume rule: "Le decía: …".
- Receptionist keeps its greeting "¿Recibió una llamada de nosotros?" with a shortened reason.

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- Dialer panel: lead priority breakdown (Alta/Media/Baja, active US queue only); status badges with last tic; SCREENED added as result in constraint/panel/metrics.
- Admin `/admin/prospectos`: remarcador panel via SECURITY DEFINER RPCs; load failures surface as "No se pudo cargar el remarcador."
- Prospect ficha (admin + agent) "Llamadas de IA" section: Anna outbound (us_calls), remarcador, inbound receptionist (ai_call_requests) — date in Costa Rica time, outcome, audio player, transcript (us_calls raw JSON normalized in UI).
- Agent home = "Mis prospectos" (first menu option; "Hoy" second), built on `listFollowups(null)` (RLS scopes to own); warm-interest prospects with next-business-day follow-ups appear on top.
- Auth UX: "Su sesión expiró" → login; connection errors distinct ("No se pudo conectar. Intenta de nuevo.").
- Debugging discipline: inspect function logs, fake-credential repro, never real password.

## Decisions, constraints & rationale

- No live transfers. Callback within 24h only with explicit interest + agreement; DST-aware. Samples via SMS only after confirmed-interest human conversation.
- Serverless functions: no cross-function imports — copy helpers locally. Browser-callable allowlist must include new functions.
- Preserve numbers, secrets, history, campaign state. No test calls/SMS. Never pause/stop/restart the main dialer or remarcador for deploys, config checks, or script updates (owner directive; if a pause were unavoidable, stop and tell the owner). Publish (botón Publicar) is owner's final step.
- ElevenLabs agents updated via API in the dialer tick (auto-reconfig, no pause); receptionist auto-update needs BOTH account keys (old account holds the CR voice). Turn eagerness set to `patient`, EXCEPT Anna (us-dialer): `normal` since c10-3 (owner 2026-12-04, so voicemails hang up sooner; never `eager`, which restarted the greeting).
- New call results/rules (script c6 `anna-2026-12-03-us-c6`, deployed 3-dic): SCREENED (call screener, nobody spoke — retryable, not voicemail); greeting never repeated (ack words = continue); time-waster cutoff (2 nonsense replies or 90 s); exact price phrasing ($200/mo fixed, <$7/day); credible-free-website script; Mandarin demo on interest.
- Warm-interest signals ("está bien", "¿cuánto cuesta?", "en la tarde"…) mark call as warm even on HUNG_UP/price-no → create/update prospect stage "Interesado", round-robin assignee, next business day 9:00 follow-up. Backfill rescued 12 prospects since Dec 3 (incl. MM Garage Door, J & H Handyman, Antonio's Landscaping, Franco Landscaping, Puertas y Ventanas, Palos Verdes Construction); Robinson Drywall not rescued (no-Spanish answerer).
- Stop-marking: WRONG_NUMBER, DO_NOT_CALL, IVR_NO_HUMAN x2 (emergency lines/department menus). NOT_SPANISH_SPEAKER only after "Do you speak Spanish?" once and English reply.
- Stage CHECK constraint widened to include 'interested'; migration idempotent; email nullable (test DB rebuilds from migrations).
- ElevenLabs account switch (3-dic): audio fetch tries both account keys; pre-switch recordings on old account, some deleted by ElevenLabs unrecoverable.
- Admin auth: password created once, encrypted server-side; heartbeat token renewal; 12-hour rolling window.
- Remarcador: all remarker_* functions SECURITY DEFINER. Lesson: prefer SECURITY DEFINER RPCs over table grants.
- Prioritized `priority_score` 0–100 (El Clasificado +30, named contact/owner +15, Spanish name +10, answered-Spanish +20; chains −40, IVR −25); order via `claim_us_call`.
- Dialer: always 10 lines, webhook frees line instantly, 10 s tick; calling window 9–17 Central; daily limit 1300 — do not touch. Remarcador line-budget counts limited dialer as "detenido".

## Open questions & assumptions

- Owner Publish pending after c6 deploy.
- Dialer currently shows "Detenido" (manual stop at 1,128/1,300 today) — owner must press Iniciar/Reanudar; confirm it resumes and the dialer is healthy.
- Owner should spot-check pre-Dec-3 audios (old/new ElevenLabs account fallback); some old recordings may be unrecoverable.
- Verify SCREENED shows correctly in panel/metrics and that rescued "Interesado" prospects appear atop "Mis prospectos" for Jose/Alejandro.