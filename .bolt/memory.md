# Project memory

## Product intent & audience

- PLW (Professional Latino Workers) voice-agent product for US-based small businesses (plumbing, auto repair, painting, etc.).
- Two ElevenLabs agents: Anna (outbound dialer / sales) and a reception/inbound agent.
- Goal: answer client calls for solopreneurs while they work, capture messages, notify via SMS, and sell the service (USD 200/month, website included free).
- Spanish-first; English and Mandarin supported only with verified/pronounce-enabled voices. Never claim unsupported languages.
- Outbound calling pipeline tracks conversion funnel (731 calls → ~181 reached human → 108 hung up), driving iterative script improvements.

## Brand personality & voice

- Anna persona: bilingual (Spanish-first), warm, sales-oriented with spoken examples, listens, brief turns.
- Never impersonates a human; discloses AI identity clearly when asked (truthful "yes, virtual assistant of PLW") — but no longer says "asistente virtual" in the opening; AI disclosure only on direct question.
- No-pressure sales; only closes when explicit interest shown.

## Visual design & UX direction

- Vite + React + Tailwind + lucide-react; `@/` alias → `src/`.
- UI has a US agent card; live-transfer UI/status text removed.
- Publishing flow: user presses "Configurar" (sync script/voice to ElevenLabs) then "Iniciar" to resume dialing; dialer can be kept DETAINED while changes are prepared/deployed.

## Decisions, constraints & rationale

- No live transfers: removed `transfer_to_number` tool, prompts, verifiers, UI status, and live-availability requirements.
- Callback within 24h only if explicit interest + agreement; DST-aware, no appointments without agreement.
- Fixed pricing USD 200/month; website design included free (est. value USD 2,000–5,000). No invented fees, guarantees, results, or promos.
- Inbound prioritizes caller intent (support first), not selling. Samples (web/voice) sent via SMS only after follow-up human conversation with confirmed interest.
- Serverless functions: no cross-function imports allowed by packager — copy helpers locally (e.g. `readLimited` into chatwoot-webhook, `authorizeStaff` into us-sms).
- Preserve existing numbers, secrets, history, campaign state. No test calls/SMS to clients.

### Outbound script v anna-2026-12-03-us-c1 (conversion improvements, deployed; dialer kept stopped)
- Google/operator call screen: Anna answers in one phrase ("Anna with Professional Latino Workers, about answering your business calls") then stays silent up to 45 s waiting for the human; don't hang up on the silence cutoff (20 s cutoff applies only when no call screen).
- Opening in a single turn: greeting + name + hook question in one sentence; no "¿hablo con…?" and no "asistente virtual" up front (previously 3 turns and 39 first-turn hangups).
- Lead source must match actual reference field: say "El Clasificado" only for El Clasificado leads; otherwise "vi su negocio en línea" (was wrongly said in 106 calls).
- Value proposition: "yo contesto, tomo los datos del trabajo y le agendo la cita o el estimado directo en su calendario, y le mando un texto con todo".
- Info requests: capture email (repeat to confirm) or confirm mobile; summary with PLW link sent later by a human via existing SMS/email system, logged in DB.
- "No tengo trabajo ahorita" / "estoy enfermo": offer to call another day and schedule the retry like any callback.
- Smart retries: voicemail/no-answer leads retried a different day in an answer-friendly window (7:30–9:00, 12:00–13:00, 17:00–18:00 local business time, Mon–Fri), max 3 attempts per lead; DO_NOT_CALL excluded forever (existing requests bulk-loaded).
- Latency: eager turn-taking, speculative responses, minimal reasoning, turbo voice; `tts_extra` deliberately NOT used — parameter is deprecated in ElevenLabs and could permanently block script sync via "Configurar".
- Retry claim ordering: leads compete by attempt count (fewest attempts claimed first).

## Open questions & assumptions

- Deployment of us-dialer with new script done; other functions (us-sms, chatwoot-webhook, plw-hotel-demo, plw-secretary-converse) — earlier cross-function import fixes; re-run deploy if still pending.
- ElevenLabs agent configs should be re-read/verified after "Configurar" sync of anna-2026-12-03-us-c1.
- Local verified: full test suite green (431 internal + 134 UI tests), build OK (pre-existing bundle-size warnings only).
- Assumption: no additional packages needed (Tailwind + lucide-react sufficient).
- Next day's results (pickup rates in new windows, call-screen pass rate, first-turn hangups) needed to validate the 8 conversion changes.