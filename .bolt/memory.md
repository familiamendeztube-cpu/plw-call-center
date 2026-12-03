# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and a reception/inbound agent.
- Goal: answer client calls for solopreneurs while they work, capture messages, notify via SMS, and sell the service (USD 200/month, website included free).
- Spanish-first; English and Mandarin supported only with verified/pronounce-enabled voices. Never claim unsupported languages.
- Outbound pipeline tracks conversion funnel (731 calls → ~181 reached human → 108 hung up), driving iterative script improvements.

## Brand personality & voice

- Anna persona: bilingual (Spanish-first), warm, sales-oriented with spoken examples, listens, brief turns.
- Never impersonates a human; discloses AI identity only on direct question — never "asistente virtual" in the opening.
- No-pressure sales; only closes when explicit interest shown.

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- UI has a US agent card; live-transfer UI/status text removed.
- Publishing flow: "Configurar" (sync script/voice to ElevenLabs) then "Iniciar"; dialer kept DETAINED while changes deploy.
- Dialer panel shows lead priority breakdown (Alta/Media/Baja counts, active US queue only).
- Auth UX: "Su sesión expiró" + jump to login for genuine expiry only. Admin login at `/acceso-administrador`; connection errors surface as "No se pudo conectar. Intenta de nuevo." (distinct from wrong-password errors).
- Debugging discipline for admin auth incidents: inspect function logs, reproduce with a fake credential (expect "credenciales incorrectas" fast response, not connection error), never use the real password.

## Decisions, constraints & rationale

- No live transfers: removed `transfer_to_number` tool, prompts, verifiers, UI status, and live-availability requirements.
- Callback within 24h only if explicit interest + agreement; DST-aware, no appointments without agreement.
- Fixed pricing USD 200/month; website included free (est. value USD 2,000–5,000). No invented fees, guarantees, results, or promos.
- Inbound prioritizes caller intent (support first), not selling. Samples sent via SMS only after follow-up human conversation with confirmed interest.
- Serverless functions: no cross-function imports — copy helpers locally.
- Preserve existing numbers, secrets, history, campaign state. No test calls/SMS to clients.

### Admin auth (root-cause fixed across two incidents; server-side only, no site publish needed)
- Incident 1: login rewrote the auth user's random password every sign-in → Supabase revoked all sessions (~15-min panel deaths). Fix: password created once, never rotated on login.
- Incident 2 (v161 publish): the session fix broke login for existing users — login attempted with a fresh/empty internal password that no longer matched the stored one → server error on every admin login ("No se pudo conectar", not a password error).
- Final fix: internal admin password generated once, stored encrypted in a private server-side table (invisible to browser), reused on each login; first login after deploy sets it once. Never rotate.
- Heartbeat: token auto-renewed every 55 min, on tab refocus, after session actions; server slides a true 12-hour rolling window.
- Browser allowlist of permitted serverless functions must include new functions (e.g. panel-counts).
- Server-only fixes require no site publish; deploy then verify via logs + fake-credential reproduction.

### Outbound script v anna-2026-12-03-us-c1 (deployed)
- Call screen: Anna answers in one phrase then stays silent up to 45 s waiting for human; 20 s cutoff only when no call screen.
- Opening in a single turn (greeting + name + hook); no "¿hablo con…?" / "asistente virtual".
- Lead source must match actual reference field: "El Clasificado" only for El Clasificado leads; otherwise "vi su negocio en línea".
- Value prop: answer, capture job data, schedule quote, send text summary. Info requests: capture email (confirm) or mobile; summary sent later by human via existing SMS/email, logged in DB.
- "No tengo trabajo ahorita" / sick: offer callback another day, schedule like any callback.
- Smart retries: answer-friendly windows (7:30–9:00, 12:00–13:00, 17:00–18:00 local, Mon–Fri), max 3 attempts; DO_NOT_CALL excluded forever.
- Latency: eager turn-taking, speculative responses, minimal reasoning, turbo voice; `tts_extra` NOT used (deprecated; can block script sync).

### US lead prioritization (live in DB; ordering-only)
- `priority_score` (0–100) in `us_leads`; dialer orders by it within "never-called first" + timezone windows; recalculated on import and via "Reclasificar lista".
- Raise: El Clasificado (+30), named contact (+15), owner-operated signals (+15), Spanish name (+10), answered Spanish before (+20). Lower: chains (−40), receptionist/IVR-only (−25).
- Levels: ≥70 alta, ≥40 media, else baja. Counts: Alta 1,797 · Media 5,859 · Baja 32.
- Classification in `us_classify_lead_rows` (Pacific/Honolulu safe zone); order decided by `claim_us_call`. Migration mirrored in repo; DB + mirror edits together.
- No `unaccent` extension — Spanish matching uses explicit-accent regex. Failed call counts as retry only from next day.
- No deploy needed for prioritization; user presses "Iniciar" to start with high-priority leads.

## Open questions & assumptions

- Admin auth: final fix deployed server-side; owner should confirm login works at `/acceso-administrador` and that a second simultaneous login doesn't kill the other device's session.
- Other serverless functions (us-sms, chatwoot-webhook, plw-hotel-demo, plh-secretary-converse): earlier cross-function import fixes; re-run deploy if still pending.
- Verify ElevenLabs agent configs after "Configurar" sync of anna-2026-12-03-us-c1.
- Validated: tests + UI tests green, build OK (pre-existing bundle-size warnings only). Assumption: no additional packages needed.
- Pending validation: pickup rates in new windows, call-screen pass rate, first-turn hangups, priority-ordering conversion lift.
- User may want weight tuning (e.g. English "plumbing" keywords raising priority); owner reviewing 10 examples per level via provided SQL query.