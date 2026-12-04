# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and "PLW USA – Recepción" (inbound). Service: answering client calls for solopreneurs while they work; USD 200/month with website included free.
- Inbound number +1 754-799-1065 routes to the AI receptionist (not the phone-agent queue) — motivation: 63 US inbound calls in 3 days, 41 were businesses Anna had called, 35 cut after 2–4 s without speaking to anyone.
- Spanish-first; English and Mandarin supported only with verified/pronounce-enabled voices. Never claim unsupported languages.
- Outbound funnel history (731 calls → ~181 reached human → 108 hung up) drives script iteration.
- Users/roles: owner (admin panel, `/acceso-administrador`), human agents Jose and Alejandro who log into an agent UI.

## Brand personality & voice

- Anna persona: bilingual (Spanish-first), warm, sales-oriented with spoken examples, listens, brief turns. Receptionist opens with "¡Hola! ¿Cómo está? Le habla Anna de Professional Latino Workers. ¿Recibió una llamada de nosotros?" and explains the reason (missing services costing them clients) before the offer.
- Never impersonates a human; discloses AI identity only on direct question — never "asistente virtual" in the opening.
- English speakers: receptionist asks if they speak Spanish; continues in Spanish.
- No-pressure sales; only closes when explicit interest shown. Never invent prices, guarantees, results, or promos. Interruption resume rule: "Le decía: …".

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- US agent card in UI; live-transfer UI/status text removed. "Configurar" then "Iniciar"; dialer never paused for config verification.
- Dialer panel: lead priority breakdown (Alta/Media/Baja, active US queue only); status badges with last tic in remarcador and main dialer (snapshot RPC returns dialer state + window-open flag).
- Admin `/admin/prospectos`: remarcador panel via SECURITY DEFINER RPCs; load failures surface as "No se pudo cargar el remarcador."
- Prospect ficha (admin + agent) now has a "Llamadas de IA" section: every AI call tied by phone or lead_id — Anna outbound (us_calls), remarcador (prospect_remarker_calls), inbound receptionist (ai_call_requests) — each with date in Costa Rica time, outcome, summary, audio player, and full "Anna / Cliente" transcript (us_calls stored transcripts are raw JSON entries; UI normalizes to text). RPC access check lives inside the function.
- Agent home = "Mis prospectos": assigned prospects, Interesados and pending callbacks on top, next follow-up, call button, "Abrir ficha" to the ficha with audios. First menu option; "Hoy" second. Built on `listFollowups(null)` (RLS scopes to own).
- Solicitudes IA cards show inbound calls: linked business/phone, Spanish summary, transcript, audio player; interested clients at top in "Interesado" stage with follow-up task. All panel times rendered in Costa Rica time.
- Auth UX: "Su sesión expiró" → login for genuine expiry; `/acceso-administrador`; connection errors distinct ("No se pudo conectar. Intenta de nuevo.").
- Debugging discipline: inspect function logs, fake-credential repro, never real password.

## Decisions, constraints & rationale

- No live transfers (tool, prompts, verifiers, UI all removed). Callback within 24h only with explicit interest + agreement; DST-aware. Samples via SMS only after confirmed-interest human conversation.
- Serverless functions: no cross-function imports — copy helpers locally. Browser-callable allowlist must include new functions (isolation test).
- Preserve existing numbers, secrets, history, campaign state. No test calls/SMS to clients. Never pause or stop the main dialer or remarcador for deploys or config checks (owner directive).
- Publish (botón Publicar) is owner's final step after deploys.

### Receptionist as callback+sales agent (deployed)
- `us-dialer/reception.js` script (agent `agent_0601m8yybj4ye2pv8qwgwp4ydcxv`): open "¿Recibió una llamada de nosotros?", c5 offer (24/7 answering in any client language, 2 weekly commercials, free website regardless, email max twice spelled out, 10-min meeting), ask caller's name + business. Current clients/job seekers/"atiendan": take message + callback time.
- ElevenLabs: number assigned as inbound to receptionist; outbound calls still pass Anna's agent_id explicitly, so dialer unaffected.
- Telnyx: inbound FQDN `sip.rtc.elevenlabs.io`; previous state saved in settings keys `us_telnyx_inbound_previous` / `us_number_previous_agent`; billing, limits, outbound profile untouched.
- Inbound webhook: stores summary, transcript, audio, email, outcome, time; links number to us_leads/prospects Anna called; interest → stage "Interesado" + 10-min follow-up task assigned round-robin.
- Migration adjusted (email nullable) because test DB rebuilds schema from migration files.

### ElevenLabs account switch (3-dic afternoon) — audio fix (deployed)
- Calls before the switch live in the OLD ElevenLabs account. `ai-call-audio` previously only tried the second key on 404; other errors (e.g. access denied) aborted. Fix: try both account keys until one returns audio.
- Measured: 2,420 calls with conversation (2,420 outbound + 2 receptionist); ~1,029 pre-switch calls could fail depending on key order — now all fetch from the correct account. Recordings deleted by ElevenLabs from the old account are unrecoverable.
- New RPC gathers all AI calls per prospect (admin + agent ficha) with access check inside the function; covered by tests.

### Admin auth (root-cause fixed; server-side only)
- Password created once, never rotated; encrypted server-side, first login sets it. Heartbeat token renewal every 55 min / refocus / after actions; true 12-hour rolling window.

### Remarcador permissions (root-cause fixed, deployed)
- All six remarker_* functions SECURITY DEFINER, fixed search_path, admin validated internally. **Lesson: prefer SECURITY DEFINER RPCs over table grants for panel access.**

### Outbound script v c5 (deployed)
- Call screen: one-phrase answer, silent up to 45 s; 20 s cutoff only without call screen. Single-turn opening; no "¿hablo con…?" / "asistente virtual". Web + weekly commercials promoted before the 10-min appointment ask. On rejection (except "no me llame más" → hang up): free web offer + email (max twice, spelled out). Lead source "El Clasificado" only for those leads. "No tengo trabajo ahorita"/sick → callback another day. Smart retries 7:30–9:00, 12:00–13:00, 17:00–18:00 local Mon–Fri, max 3; DO_NOT_CALL forever. Latency: eager turn-taking, speculative responses, turbo voice, no `tts_extra`.

### US lead prioritization (DB; ordering-only)
- `priority_score` 0–100: El Clasificado +30, named contact +15, owner-operated +15, Spanish name +10, answered-Spanish +20; chains −40, receptionist/IVR-only −25. ≥70 alta, ≥40 media. Order via `claim_us_call`; DB + repo mirror edits together. No `unaccent` — explicit-accent regex. Failed call counts as retry only from next day.

### Dialer concurrency (always 10 lines, live)
- Webhook frees line instantly; tick every 10 s; `claim_us_call` single-pass (~0.55 s/claim), claims parallel, claim+dispatch before sync. Avg 7.5/10 lines, 8.3 calls/min post-fix. Remarcador line-budget: main dialer that met daily limit counts as "detenido". Calling window 9–17 Central. Daily limit 1300 — do not touch.

## Open questions & assumptions

- Awaiting owner Publish after the latest deploy (audios/fichas, Mis prospectos, Costa Rica times).
- Owner should confirm agents (Jose, Alejandro) see "Mis prospectos" first on login and fichas show their AI calls.
- Owner should spot-check pre-Dec-3 audios now play (old vs new ElevenLabs account fallback); some old recordings may be deleted and unrecoverable.
- Verify inbound calls reach the AI receptionist end…