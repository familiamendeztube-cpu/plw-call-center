# PLW phone server

`setup.sh` builds a new server. `plw-agents.sh` adds browser phone logins to a working one.

**Do not run `setup.sh` on the working server.** It rewrites `pjsip.conf` and `extensions.conf`. Once agents exist it refuses to run.

## How the pieces fit

| Secret | Where it lives | Who can get it |
| --- | --- | --- |
| Vocex line password | Only in `/etc/asterisk/pjsip.conf` | Root on the server. It never reaches the app. |
| Agent phone password | `/etc/asterisk/pjsip_agents.conf`, and encrypted in `agent_sip_accounts` | Root on the server, and that agent's browser while logged in. Administrators can replace it but never read it back. |
| `SIP_CREDENTIAL_KEY` | Supabase server secret | The `telephony` server function only. |

The agent's browser receives its password from the `telephony` function after login and keeps it in memory only.

## Deploying

The server comes first, because it works on its own and can be rolled back without touching the app.

### 1. Add the agent login

**On your computer (PowerShell, in the repository folder):**

```powershell
scp infra/asterisk/plw-agents.sh root@207.246.112.58:/root/plw-agents.sh
ssh root@207.246.112.58
```

**On the Ubuntu server:**

```bash
install -m 700 /root/plw-agents.sh /usr/local/sbin/plw-agents
plw-agents setup agent-1
```

It makes a backup in `/root` and prints the file name. Keep that name, because rollback needs it. If anything fails it says so and puts the backup back by itself.

If your successful outgoing echo test used `506` in front of the number, run this instead:

```bash
VOCEX_PREFIX=506 plw-agents setup agent-1
```

Then check the result. The line must show `Registered`:

```bash
asterisk -rx 'pjsip show registrations'
asterisk -rx 'pjsip show endpoint agent-1' | grep -E 'Endpoint:|webrtc'
```

### 2. Add the backend

**On your computer (PowerShell, in the repository folder).** The key is created here and never displayed:

```powershell
supabase db push
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$key = -join ($bytes | ForEach-Object { $_.ToString('x2') })
supabase secrets set "SIP_CREDENTIAL_KEY=$key"
Remove-Variable key, bytes
supabase functions deploy telephony
```

If this key is ever replaced, enter every agent's password again.

### 3. Publish the app

Publish the new build the way you normally publish the site. The microphone only works on `https://` or `localhost`.

To test on `http://localhost:5173` with `npm run dev` instead, that address counts as a new device, so it needs an office enrollment code the first time.

### 4. Put the password into the app

The password goes from the server into your clipboard without appearing on screen. `plw-agents` refuses to print it to a terminal.

**On your computer (PowerShell):**

```powershell
ssh root@207.246.112.58 plw-agents password agent-1 | Set-Clipboard
```

**In the app:** log in as administrator, open **Agentes**, choose **Teléfono** on the agent's card, paste into **Contraseña SIP**, and save. The other fields are already filled in.

**On your computer (PowerShell)**, clear the clipboard:

```powershell
Set-Clipboard -Value ' '
```

If Windows clipboard history is on (Win+V), delete the entry there too. Never send this password by chat or email.

### 5. Log in as the agent

The agent must be enabled and have a PIN. After login the phone panel should say **Línea registrada**. The browser asks for the microphone on the first call. Choose **Allow**, because audio can't connect without it.

## Validating

A running WSS service does not prove any of this. Only a real call does. While testing, watch on the **Ubuntu server**:

```bash
asterisk -rx 'pjsip show contacts'         # agent-1 should be Avail
asterisk -rx 'core show channels'          # calls in progress
asterisk -rx 'pjsip show registrations'    # Vocex should stay Registered
tail -f /var/log/asterisk/messages
```

| # | Test | Passes when |
| --- | --- | --- |
| 1 | Agent logs in | The panel says **Línea registrada**, and `pjsip show contacts` lists `agent-1`. |
| 2 | Call your mobile from the app | It rings, you answer, and **each side hears the other**. |
| 3 | Hang up in the app during a call | The mobile disconnects, and `core show channels` shows none. |
| 4 | Call again, hang up on the mobile | The app shows **Finalizada** and the agent returns to normal. |
| 5 | Mute during a call | The mobile stops hearing the agent. The agent still hears the mobile. |
| 6 | Call +506 4010 6199 from the mobile | The app rings and shows **Contestar**. After answering, **each side hears the other**. |
| 7 | Call in, press **Rechazar** | The mobile gets a busy tone. |
| 8 | Call in, don't answer | After 25 seconds the mobile gets the carrier's unavailable message. |
| 9 | Call in with the agent logged out | The mobile gets the carrier's unavailable message right away. |
| 10 | Dial `12345678` or `15551234567` | The app refuses it, and no call appears in `core show channels`. |
| 11 | After all of the above | `pjsip show registrations` still shows `Registered`. |

## Rolling back

**On the Ubuntu server**, using the backup name that setup printed. This removes the agent logins, restores the echo test and undoes the `identify_by` line:

```bash
plw-agents rollback /root/asterisk-backup-YYYYMMDD-HHMMSS.tar.gz
```

If the `plw-agents` command is gone, the same thing by hand:

```bash
rm -f /etc/asterisk/pjsip_agents.conf
tar -C /etc -xzf /root/asterisk-backup-YYYYMMDD-HHMMSS.tar.gz
asterisk -rx 'module reload res_pjsip.so'
asterisk -rx 'dialplan reload'
asterisk -rx 'pjsip show registrations'
```

The app needs no rollback. Without a working server the phone panel shows an error and nothing else is affected.

## Everyday tasks

**Add another agent.** List every agent, with the one who receives incoming calls first. Existing passwords stay the same. Then repeat step 4 for the new agent.

```bash
plw-agents setup agent-1 agent-2
```

A new login starts in `from-agents`, which only dials Costa Rica: a US number fails with **El número no existe o no está permitido**. Give it the US route that agent-1 and agent-2 use (since 2026-12-07), changing `agent-N`:

```bash
sed -i '/^auth=agent-N$/{n;s/^context=.*/context=plw-alejandro-out/}' /etc/asterisk/pjsip_agents.conf
asterisk -rx 'module reload res_pjsip.so'
```

**Replace a password**, for example when someone leaves. Do this as well as disabling them in the app, because disabling only stops the app from handing out the password. A login the person already copied keeps working until it is replaced. Then repeat step 4.

```bash
plw-agents rotate agent-1
```

## If something goes wrong

| What you see | Likely cause | What to do |
| --- | --- | --- |
| **Error de conexión**, can't reach the server | The office network blocks port 8089, or the IP was banned | Open `https://phone.professionallatinoworkers.com:8089/ws` in the browser. A certificate warning or a timeout points to the network. |
| Worked, then stopped from one office | Fail2ban blocks an IP for an hour after 5 wrong passwords | On Ubuntu: `fail2ban-client set asterisk unbanip THE_IP` |
| **El servidor rechazó la cuenta de teléfono** | The password in the app doesn't match the server | Repeat step 4. |
| The call ends after 10 seconds with **no hubo conexión de audio** | Audio can't pass between the browser and the server | Make sure the browser's microphone permission is set to **Allow**: without it Chrome hides its address and Asterisk can't connect the audio. Then check that UDP 10000-20000 is open in any Vultr firewall group and on the office network. In Chrome, `chrome://webrtc-internals` shows the connection state. |
| Outgoing calls fail, incoming work | Vocex wants a different number format | Run setup again with or without `VOCEX_PREFIX=506`. |

## Known limits

- One browser per agent. A second tab takes over from the first.
- Every incoming call rings one agent, even if that agent is on pause.
- Hold, transfer and keypad tones during a call aren't available yet.
- 911 and other short codes can't be dialed from the app.
- The agent's own browser has to hold the phone password to log in, so a technical agent could extract it. It only works for calls to Costa Rican numbers. Replace it when an agent leaves.

## US line (Telnyx)

**Current setup (set up by hand on 2026-11-26). Do not run `plw-telnyx` on this server; it refuses to anyway.**

- Telnyx: FQDN connection **PLW-USA-ElevenLabs**, outbound credential authentication, US-only outbound profile, US number **+1 786-733-0959** assigned (since 2026-12-07; it replaced +1 754-799-1065).
- Agents' US calls: browser → this server → endpoint **plw-us-telnyx** → Telnyx. The dialplan sets the caller ID to +1 786-733-0959. Costa Rica calls still come in through the plw-inbound queue.
- Calls to the Hollywood number go from Telnyx straight to the ElevenLabs agent **PLW USA — Demo** (the number is imported in ElevenLabs as **PLW USA — Hollywood**). They don't ring the agents.
- Anna's US dialer (Marcador IA): not configured or tested yet. **Configurar** only reads ElevenLabs' number list, creates its own US agent, and saves the number and Alejandro's transfer address in PLW. It doesn't touch the Demo agent, the number's inbound assistant or Telnyx. Her transfer to Alejandro is still open: it's a SIP REFER to his browser login on this server, which only works if her calls run through this server.

### US number: greeting, then Alejandro, then the AI (2026-12-07)

Route on the server (`plw-us-inbound`, `/etc/asterisk/extensions_plw_us_inbound.conf`): Telnyx → `Answer()` → `Playback(/var/lib/asterisk/sounds/custom/plw-us-greeting)` → `Queue(plw-inbound,r,,,30)` → if nobody answers, `Dial(PJSIP/elevenlabs-overflow/sip:+17867330959@sip.rtc.elevenlabs.io…)`. The greeting is [sounds/plw-us-greeting.wav](sounds/plw-us-greeting.wav) (Melissa, Eleven v4 with emotion tags, 12.8 s, 8 kHz mono; owner picked take B of three): "¡Hola! ¿Recibió una llamada de nosotros? ¡ Somos Professional Latino Workers… Quédese en línea mientras le transfiero con uno de nuestros agentes." The AI is PLW USA — Recepción on the third ElevenLabs account (`ELEVENLABS_INBOUND_API_KEY`), which holds +1 786-733-0959 for inbound only, from this server's address. Telnyx sends the number to this server, never straight to ElevenLabs (owner, 2026-12-07).

### Calls to the US number that drop (found 2026-12-03)

Since 11-26 most calls to the US number that no agent answers are cut at 0 seconds: the phone server picks up, finds nobody in the queue and hangs up. The AI receptionist hasn't taken a single call since 11-26. The Costa Rica route (`plw-dental-ring` in `dental/plw-dental.sh`) does it right: 30 s in the queue, then the AI. Make the US route do the same. PLW now turns every missed call from a customer or a business Anna called into a "Devolver llamada perdida" follow-up, but the caller should reach someone the first time.

1. **Find the route** (as root): `grep -n -B2 -A8 'plw-inbound' /etc/asterisk/extensions*.conf` and `asterisk -rx 'dialplan show from-telnyx'` (use whatever context the Telnyx number lands in). If the lines after `Queue(plw-inbound,...)` are only `Hangup()`, that's the bug.
2. **Fix it**: keep the first line(s) as they are and replace everything from `Queue(` down with this. `elevenlabs-overflow` is the AI receptionist that Costa Rica calls already reach.
   ```
    same => n,Queue(plw-inbound,,,,30)
    same => n,GotoIf($["${QUEUESTATUS}" = "JOINEMPTY"]?ai)
    same => n,GotoIf($["${QUEUESTATUS}" = "LEAVEEMPTY"]?ai)
    same => n,GotoIf($["${QUEUESTATUS}" = "JOINUNAVAIL"]?ai)
    same => n,GotoIf($["${QUEUESTATUS}" = "LEAVEUNAVAIL"]?ai)
    same => n,GotoIf($["${QUEUESTATUS}" = "TIMEOUT"]?ai)
    same => n,GotoIf($["${QUEUESTATUS}" = "FULL"]?ai)
    same => n,Hangup()
    same => n(ai),Dial(PJSIP/elevenlabs-overflow,45)
    same => n,Hangup()
   ```
   Then `asterisk -rx 'dialplan reload'`. Nothing else changes; calls in progress aren't dropped.
3. **Test from a mobile phone**, calling the US number:
   - Every agent logged out of the browser phone: the AI answers within a few seconds (no silence, no hang-up). Ask it for a callback: a request appears in PLW under *Solicitudes IA* within about 2 minutes.
   - Alejandro logged in but not answering: it rings about 30 s, then the AI answers.
   - Alejandro answers: a normal call.
   - 5 minutes later, *Resumen > Llamadas perdidas* in PLW doesn't list the two AI calls.

Everything below was the original plan for a server without a US line, kept for reference only.

Every outbound call goes to the US (owner, 2026-11-26); Costa Rica calls still come in. The Telnyx number carries Anna's US calls, the agents' calls from the browser phone, and the US texts. Anna's calls go ElevenLabs → this server → Telnyx, so her transfers still ring Alejandro's browser phone. Calls to the US number join the same queue as Costa Rica calls; the app labels every caller **EE. UU.** or **Costa Rica**. The app only lets agents dial US numbers; their old Costa Rica lines on this server are left in place. `telnyx/plw-telnyx.sh` adds this next to Vocex without editing anything that exists. It needs `plw-dental` installed first.

| Secret | Where it lives | Who can get it |
| --- | --- | --- |
| Telnyx SIP password | Only in `/etc/asterisk/pjsip_telnyx.conf` | Root on the server. Typed at the install prompt. |
| `plw-us-dialer` password (ElevenLabs' login here) | `/etc/asterisk/pjsip_telnyx.conf` and ElevenLabs | Root (`plw-telnyx password`). |
| `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY` | Supabase server secrets | The `us-sms` server function only. |

Steps, in order:

1. **Telnyx portal, voice.** Create a SIP connection of type *Credentials* (write down its username and password). Give it an Outbound Voice Profile that allows **United States only**. Assign the US number to that connection.
2. **Telnyx portal, texts.** Put the number on a messaging profile and set the profile's webhook to `https://meagbbmittuhdgwnhvxa.supabase.co/functions/v1/us-sms?telnyx=1`. Turn on the profile's STOP/HELP automatic replies. US carriers block texts from a 10-digit number until its 10DLC brand and campaign are registered in Telnyx.
3. **Supabase secrets.** On your PC, from the repo: `npx supabase secrets set TELNYX_API_KEY=... TELNYX_PUBLIC_KEY=... --project-ref meagbbmittuhdgwnhvxa`. The public key is under *Keys & Credentials > Public Key*. Never put either in the repo or a chat.
4. **This server.** Copy `telnyx/plw-telnyx.sh` over and run `bash plw-telnyx.sh install` as root. It asks for the SIP username, password and the number, checks itself, and puts everything back if a check fails. Undo later with `plw-telnyx rollback /root/plw-before-telnyx-....tar.gz`.
5. **ElevenLabs.** Import the number as a SIP trunk with the values the install prints.
6. **PLW.** *Marcador IA > EE. UU.*: type the number and press **Configurar Anna EE. UU.** It finds the number in ElevenLabs and saves it. Then make a test call to your own US phone before pressing **Iniciar**.
