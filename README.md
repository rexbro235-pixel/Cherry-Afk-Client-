# Cherry AFK Client

A web dashboard that keeps Minecraft Java accounts connected to servers, built with Node.js, Express,
Mineflayer and WebSockets. It runs on a host (for example Render) instead of your phone, so you can close
the browser, put the phone down and the connections keep running.

- Dark red/black responsive dashboard with sidebar navigation
- Up to 50 saved accounts: **offline-mode** and **Microsoft** (official device-code login)
- Multiple saved servers, with real status pings (players, version, latency)
- Connect / disconnect, optional auto-reconnect, live console with a Clear logs button
- Real-time updates over WebSockets
- Connection limit (`MAX_CONNECTIONS`) to protect your host's CPU and memory

## What it does and does not do

It joins a server and **stays connected**. It does not move, fight, chat or bypass anything.
It will not defeat anti-bot or anti-AFK systems, and it deliberately does **not** reconnect after a ban,
a whitelist block, or a kick that mentions AFK/idle. Only connect to servers whose rules allow AFK clients.
Many servers forbid them, and some block datacenter IP addresses. That is the server's decision.

Connection statuses are never invented. `Online` appears only after Mineflayer emits its `spawn` event.

## Staying online while you are AFK (important)

| Hosting | Keeps running with your phone off? | Keeps your data? |
|---|---|---|
| Render **Free** | No. It sleeps after ~15 minutes without web traffic and drops every bot | No. No disk, everything is wiped on restart |
| Render **Starter** (paid, ~US$7/month) | **Yes**, always on | **Yes**, with the persistent disk in `render.yaml` |

For real AFK use you need an always-on paid instance. The Blueprint is set to `starter` for that reason.
After a restart or redeploy, bots do **not** reconnect on their own. Open the dashboard and press Connect again.
Microsoft logins survive restarts, because they are stored on the disk.

## Deploy to Render from GitHub (no Termux)

1. Create a new GitHub repository and upload this folder. Do **not** upload `node_modules` or `.env`; `.gitignore` already excludes them.
2. In Render: **New → Blueprint**, connect GitHub, select the repository. Render reads `render.yaml`.
3. When asked for `ADMIN_PASSWORD`, enter a long passphrase (8+ characters). This is the password for *this dashboard* only.
4. Approve the plan (Starter + 1 GB disk) and deploy. When it is live, open the `https://....onrender.com` URL and sign in.
5. Choose the Render region closest to your Minecraft server in `render.yaml` (`region:`) before deploying if you want lower latency.

Updating: push to GitHub and Render redeploys (`autoDeploy: true`). Data on the disk is kept.

## Using the dashboard

1. **Servers → Add server**: name, IP/host, port (default 25565). Version is optional. Leave it empty to auto-detect.
2. **Accounts → Add account**
   - *Offline*: type a username (3-16 letters, numbers, underscore). Works only on offline-mode servers.
   - *Microsoft*: type any label, save, then press **Sign in**. A box appears with a code and a link to Microsoft's own page
     (`microsoft.com/link`). Enter the code there, log in on Microsoft's site, and approve. Your Microsoft password is never typed into this dashboard.
3. **Connections**: choose account and server, optionally enable auto-reconnect, press **Connect**.
4. Watch the **Live console**. Use **Clear logs** to wipe it.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | required in production | Dashboard password |
| `SESSION_SECRET` | derived from password | Signs login cookies |
| `DATA_DIR` | `./data` | Storage for profiles and Microsoft auth cache. Must be a persistent disk |
| `MAX_CONNECTIONS` | `3` | Simultaneous connected accounts. Raise carefully; each bot uses memory |
| `MAX_ACCOUNTS` | `50` | Saved accounts (hard maximum 50) |
| `MAX_SERVERS` | `50` | Saved servers |
| `RECONNECT_MAX_ATTEMPTS` | `5` | Auto-reconnect tries before giving up |
| `RECONNECT_MIN_DELAY_SEC` | `30` | First retry delay (doubles each time, max 10 min) |
| `LOG_CHAT` | `true` | Show server chat in the console |
| `ALLOW_PRIVATE_HOSTS` | `false` | Allow LAN/localhost servers (keep off on public hosting) |
| `ALLOWED_ORIGINS` | empty | Extra allowed browser origins |

## Run locally

```bash
npm install
npm test
ADMIN_PASSWORD='a-long-passphrase' npm start   # http://localhost:3000
```

Without `ADMIN_PASSWORD` in development a temporary one is printed to the terminal. Production refuses to start without it.

## Security notes

- Dashboard login with a signed, `HttpOnly`, `SameSite=Strict` cookie; sign-in attempts are rate limited.
- All state-changing API calls require same-origin plus a custom header (CSRF protection); the WebSocket checks the cookie and origin.
- Strict Content-Security-Policy; the UI inserts server text with `textContent` only.
- Stored data: account labels/usernames and server addresses (`store.json`, mode 600). Microsoft tokens exist only in the per-account cache folder on the disk (mode 700), are never sent to the browser, and are deleted by **Sign out** or by deleting the account.
- Servers pointing at private/loopback addresses are refused by default, so the host cannot be used to probe internal networks.
- Use HTTPS (Render provides it) and a strong `ADMIN_PASSWORD`.

## Project layout

```
server.js            entry point
src/app.js           Express routes and security middleware
src/botManager.js    Mineflayer sessions, statuses, Microsoft device-code flow
src/ws.js            WebSocket broadcasts
src/store.js         JSON storage + auth cache folders
src/statusChecker.js real server status pings
public/              dashboard (index.html, app.js, style.css)
test/                unit tests (npm test)
render.yaml          Render Blueprint
```

## Troubleshooting

- **"Connection refused" / "timed out"**: wrong IP/port, server offline, or the server blocks your host's IP.
- **"Kicked: ... " / "banned"**: the server's decision. Auto-reconnect is disabled for these.
- **"Unsupported version"**: set the exact Minecraft version in the server profile, or update `mineflayer` in `package.json`.
- **Microsoft sign-in fails**: the account must own Minecraft: Java Edition. Codes expire after about 15 minutes; press Sign in again.
- **Account `Online` but the server shows nothing**: check the console. Statuses come straight from the connection.
