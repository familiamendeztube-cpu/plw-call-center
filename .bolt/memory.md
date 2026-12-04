# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and "PLW USA – Recepción" (inbound). Service: answering client calls for solopreneurs while they work; USD 200/month with website included free.
- Inbound number +1 754-799-1065 now routes to the AI receptionist instead of the agent phone queue — motivation: 63 US inbound calls in 3 days, 41 were businesses Anna had called, 35 cut after 2–4 s without speaking to anyone.
- Spanish-first; English and Mandarin supported only with verified/pronounce-enabled voices. Never claim unsupported languages.
- Outbound funnel history (731 calls → ~181 reached human → 108 hung up) drives script iteration.

## Brand personality & voice

- Anna persona: bilingual (Spanish-first), warm, sales-oriented with spoken examples, listens, brief turns. Receptionist opens with "¡Hola! ¿Cómo está? Le habla Anna de Professional Latino Workers. ¿Recibió una llamada de nosotros?" and explains the reason (missing services costing them clients) before the offer.
- Never impersonates a human; discloses AI identity only on direct question — never "asistente virtual" in the opening.
- English speakers: receptionist asks if they speak Spanish; continues in Spanish.
- No-pressure sales; only closes when explicit interest shown. Never invent prices, guarantees, results, or promos. Interruption resume rule: "Le decía: …".

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- US agent card in UI; live-transfer UI/status text removed. "Configurar" then "Iniciar"; dialer never paused for config verification — verification never checks number-to-agent assignment anyway.
- Dialer panel: lead priority breakdown (Alta/Media/Baja, active US queue only); status badges with last tic in remarcador and main dialer (snapshot RPC returns dialer state + window-open flag).
- Admin `/admin/prospectos` remarcador panel reads via SECURITY DEFINER RPCs; load failures surface as "No se pudo cargar el remarcador."
- Solicitudes IA cards now show inbound calls: linked business/phone, Spanish summary, "Anna / Cliente" transcript, audio player; interested clients appear at top in "Interesado" stage with follow-up task.
- Auth UX: "Su sesión expiró" → login for genuine expiry; `/acceso-administrador`; connection errors distinct ("No se pudo conectar. Intenta de nuevo.").
- Debugging discipline: inspect function logs, fake-credential repro, never real password.

## Decisions, constraints & rationale

- No live transfers (tool, prompts, verifiers, UI all removed). Callback within 24h only with explicit interest + agreement; DST-aware. Samples via SMS only after confirmed-interest human conversation.
- Serverless functions: no cross-function imports — copy helpers locally.
- Preserve existing numbers, secrets, history, campaign state. No test calls/SMS to clients. Never pause or stop the main dialer for deploys or config checks (owner directive).
- Publish (botón Publicar) is owner's final step after deploys.

### Receptionist as callback+sales agent (deployed)
- `us-dialer/reception.js` script (agent `agent_0601m8yybj4ye2pv8qwgwp4ydcxv`): open "¿Recibió una llamada de nosotros?", c5 offer (24/7 answering in any client language, 2 weekly commercials, free website regardless, email max twice spelled out, 10-min meeting), ask caller's name + business. Current clients/job seekers/"atiendan": take message + callback time.
- ElevenLabs: number assigned as inbound to receptionist; outbound calls still pass Anna's agent_id explicitly, so dialer unaffected.
- Telnyx: connection "PLW-USA-ElevenLabs" inbound FQDN now `sip.rtc.elevenlabs.io` (was phone server `phone.professionallatinoworkers.com:5061`). Previous state saved in settings keys `us_telnyx_inbound_previous` / `us_number_previous_agent`; billing, limits, outbound profile untouched.
- Inbound webhook: stores summary, transcript, audio, email, outcome, time; links number to us_leads/prospects Anna called; interest → stage "Interesado" + 10-min follow-up task assigned round-robin to an agent.
- Migration adjusted (email nullable) because test DB rebuilds schema from migration files.

### Admin auth (root-cause fixed; server-side only)
- Password created once, never rotated; encrypted server-side, first login sets it. Heartbeat token renewal every 55 min / refocus / after actions; true 12-hour rolling window. Browser allowlist must include new serverless functions.

### Remarcador permissions (root-cause fixed, deployed)
- All six remarker_* functions SECURITY DEFINER, fixed search_path, admin validated internally; no direct table grants needed. **Lesson: prefer SECURITY DEFINER RPCs over table grants for panel access.**

### Outbound script v c5 (deployed)
- Call screen: one-phrase answer, silent up to 45 s; 20 s cutoff only without call screen. Single-turn opening; no "¿hablo con…?" / "asistente virtual". Web + weekly commercials promoted before the 10-min appointment ask. On rejection (except "no me llame más" → hang up): free web offer + email (max twice, spelled out). Lead source "El Clasificado" only for those leads. "No tengo trabajo ahorita"/sick → callback another day. Smart retries 7:30–9:00, 12:00–13:00, 17:00–18:00 local Mon–Fri, max 3; DO_NOT_CALL forever. Latency: eager turn-taking, speculative responses, turbo voice, no `tts_extra`.

### US lead prioritization (DB; ordering-only)
- `priority_score` 0–100: El Clasificado +30, named contact +15, owner-operated +15, Spanish name +10, answered-Spanish +20; chains −40, receptionist/IVR-only −25. ≥70 alta, ≥40 media. Order via `claim_us_call`; DB + repo mirror edits together. No `unaccent` — explicit-accent regex. Failed call counts as retry only from next day.

### Dialer concurrency (always 10 lines, live)
- Webhook frees line instantly; tick every 10 s; `claim_us_call` single-pass (~0.55 s/claim), claims parallel, claim+dispatch before sync. Avg 7.5/10 lines, 8.3 calls/min post-fix. Remarcador line-budget: main dialer that met daily limit counts as "detenido". Calling window 9–17 Central. Owner raised daily limit to 1300 — do not touch.

## Open questions & assumptions

- Verify inbound calls actually reach the AI receptionist end-to-end (Telnyx FQDN → ElevenLabs) and appear in Solicitudes IA with linked leads.
- Confirm Configurar verification still passes with the number assigned to the receptionist (no changes were needed, but validate on next publish).
- Test call attempt earlier returned false — still unexplained; check occupancy holds at ~10 over a second window.
- Admin auth: owner confirm login at `/acceso-administrador` and that simultaneous logins don't kill sessions.
- Pending validation: pickup rates in call-screen windows, first-turn hangups, priority-ordering conversion lift, c5's early web mention + email-on-rejection capture (track via DB).
- Owner may tune priority weights (e.g., English "plumbing" keywords); reviewing 10 examples per level via SQL.
- Migration mirror file for the 10 s tick couldn't be created on disk (project safety block); recreate when possible.
- Owner-driven states untouched: main dialer limit 1300 (414 done at last check), remarcador ronda 8.