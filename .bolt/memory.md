# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and a reception/inbound agent.
- Goal: answer client calls for solopreneurs while they work, capture messages, notify via SMS, and sell the service (USD 200/month, website included free).
- Spanish-first; English and Mandarin supported only with verified/pronounce-enabled voices. Never claim unsupported languages.
- Outbound calling pipeline tracks conversion funnel (731 calls → ~181 reached human → 108 hung up), driving iterative script improvements.

## Brand personality & voice

- Anna persona: bilingual (Spanish-first), warm, sales-oriented with spoken examples, listens, brief turns.
- Never impersonates a human; discloses AI identity clearly when asked — but no "asistente virtual" in the opening; AI disclosure only on direct question.
- No-pressure sales; only closes when explicit interest shown.

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- UI has a US agent card; live-transfer UI/status text removed.
- Publishing flow: "Configurar" (sync script/voice to ElevenLabs) then "Iniciar" to resume dialing; dialer kept DETAINED while changes are prepared/deployed.
- Dialer panel shows lead priority-level breakdown (Alta/Media/Baja counts, active US queue only).
- Auth UX: "Su sesión expiró" notice + jump to login screen remains for genuine expiry case only.

## Decisions, constraints & rationale

- No live transfers: removed `transfer_to_number` tool, prompts, verifiers, UI status, and live-availability requirements.
- Callback within 24h only if explicit interest + agreement; DST-aware, no appointments without agreement.
- Fixed pricing USD 200/month; website included free (est. value USD 2,000–5,000). No invented fees, guarantees, results, or promos.
- Inbound prioritizes caller intent (support first), not selling. Samples (web/voice) sent via SMS only after follow-up human conversation with confirmed interest.
- Serverless functions: no cross-function imports allowed by packager — copy helpers locally.
- Preserve existing numbers, secrets, history, campaign state. No test calls/SMS to clients.

### Admin session/auth (fixed; server-side deployed, frontend pending site publish)
- Root cause of ~15-min panel session deaths: login rewrote the auth user's random password on every sign-in, and Supabase revokes existing sessions on password change.
- Fix: stable password (created once, never rotated on login) — new logins no longer kill other devices'/tabs' sessions; key verification unchanged.
- Browser heartbeat: token auto-renewed every 55 min, on tab refocus, and after session actions; server slides a true 12-hour rolling window on each refresh. Re-login required only after 12 h of inactivity.
- Browser allowlist of permitted serverless functions had to include the new panel-counts function.

### Outbound script v anna-2026-12-03-us-c1 (deployed; dialer kept stopped)
- Call screen: Anna answers in one phrase then stays silent up to 45 s waiting for human; 20 s silence cutoff only when no call screen.
- Opening in a single turn (greeting + name + hook); no "¿hablo con…?" / "asistente virtual" up front.
- Lead source must match actual reference field: "El Clasificado" only for El Clasificado leads; otherwise "vi su negocio en línea".
- Value prop: answer, capture job data, schedule quote in calendar, send text summary.
- Info requests: capture email (repeat to confirm) or confirm mobile; summary with PLW link sent later by human via existing SMS/email, logged in DB.
- "No tengo trabajo ahorita" / sick: offer to call another day, schedule like any callback.
- Smart retries: different day, answer-friendly windows (7:30–9:00, 12:00–13:00, 17:00–18:00 local, Mon–Fri), max 3 attempts; DO_NOT_CALL excluded forever.
- Latency: eager turn-taking, speculative responses, minimal reasoning, turbo voice; `tts_extra` NOT used (deprecated in ElevenLabs, can block script sync via "Configurar").

### US lead prioritization (live in DB; ordering-only change, nobody deleted/excluded)
- `priority_score` (0–100) column in `us_leads`; dialer orders by it within "never-called first" + timezone-window rules; recalculated on import and via "Reclasificar lista".
- Raise: El Clasificado source (+30), named contact (+15), owner-operated small business signals (+15), Spanish name/surname (+10), answered in Spanish before (+20).
- Lower: chains/franchises (−40), prior receptionist/IVR-only calls (−25).
- Levels: ≥70 alta, ≥40 media, else baja. Current counts: Alta 1,797 · Media 5,859 · Baja 32 (active US queue).
- Classification lives in `us_classify_lead_rows` (includes Pacific/Honolulu safe zone); call order decided by `claim_us_call`. Migration mirrored in repo; classification edits must go to DB + mirror together.
- No `unaccent` extension in DB — Spanish matching uses explicit-accent regex.
- Failed call counts as a retry attempt only from the next day.
- No deploy needed for prioritization (DB + panel only); user presses "Iniciar" to start with high-priority leads.

## Open questions & assumptions

- Auth: server-side session fix deployed; frontend heartbeat lands on next site publish. Verify panel session survives a full shift + a second simultaneous login afterward.
- Other serverless functions (us-sms, chatwoot-webhook, plw-hotel-demo, plh-secretary-converse) — earlier cross-function import fixes; re-run deploy if still pending.
- ElevenLabs agent configs should be re-read/verified after "Configurar" sync of anna-2026-12-03-us-c1.
- Validated: 433 internal tests + UI tests green, build OK (pre-existing bundle-size warnings only).
- Assumption: no additional packages needed (Tailwind + lucide-react sufficient).
- Pending validation: pickup rates in new windows, call-screen pass rate, first-turn hangups, and whether priority ordering lifts conversions.
- User may want weight tuning (e.g. English "plumbing" keywords also raising priority); owner reviewing 10 examples per level via provided SQL query.