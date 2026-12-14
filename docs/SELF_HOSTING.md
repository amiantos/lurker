# Self-Hosting Lurker

This guide walks through running your own Lurker server, from the first `docker compose up -d` through optional features like passkeys, push notifications, and exposing your instance to the internet over HTTPS.

If you just want the TL;DR, the [Quickstart](#quickstart) gets you a working instance on `http://localhost:8015` in two commands.

---

## Quickstart

You need Docker (with the Compose plugin). On a fresh machine:

```bash
curl -O https://raw.githubusercontent.com/amiantos/lurker/main/docker-compose.yml
docker compose up -d
```

That's it. Open <http://localhost:8015> in your browser and follow the first-run wizard to create your admin account (username + password). You're now connected to a Lurker server that will stay running across reboots; pair it with one or more IRC networks from the in-app settings.

All persistent state lives in a `./data/` directory next to your `docker-compose.yml` — back that up to back up Lurker.

## First-run wizard

The very first time you open the app it'll prompt you to create the initial admin user. You pick a username and a password (8+ characters). That user is automatically promoted to `admin`, which means they can:

- Invite additional users (each user gets their own IRC networks, history, and settings)
- Reset their own password from the settings panel
- Issue recovery links for anyone locked out (see [Account recovery](#account-recovery))
- Eventually manage the system from the admin panel

Lurker is multi-user — anyone you invite gets their own private set of networks. There is no public sign-up; new accounts can only be created through admin-issued invite links.

## Account recovery

Lurker accounts have no email address, so there is no "forgot my password" email to send. Recovery runs through you instead: in **Admin → Users**, the **recovery link** button on a member's row mints a single-use URL, and you hand it to them over a channel you already trust — IRC, Signal, in person.

Opening it lets them set a password _or_ enroll a new passkey. Both matter: a member whose only credential was a passkey on a lost phone has no password to reset.

Either way, the account ends up with **exactly one** sign-in method — the one they just chose. Recovery assumes the account may have been taken over, and a password an attacker set or a passkey they enrolled would otherwise survive it.

A few things worth knowing:

- **The URL is shown once.** Only its hash is stored, so nothing can display it again. Lost it? Issue another — that invalidates the first.
- **Single use, 24 hours.** Redeeming it or letting it expire ends it; **revoke recovery** ends it early.
- **Redeeming cuts off every other way in.** A lockout is indistinguishable from a takeover, so recovery assumes one: web sessions, open connections, attached bouncer clients, API tokens, and push registrations for that account all go. The member will need to sign in again on their other devices, re-issue any API tokens, and re-enable notifications.
- **Every other credential is replaced.** The old password and all previously enrolled passkeys stop working, so a member with several passkeys re-enrolls the ones they still have.

### When the only admin is locked out

Nobody is left to click the button, so mint the link from a shell on the server:

```bash
docker compose exec lurker npm run recovery-link -- your-username
```

It prints the same URL. `WEBAUTHN_ORIGIN` supplies the base address; pass `--url https://lurker.example.com` if you haven't set it.

## Updating

```bash
docker compose pull
docker compose up -d
```

Run these from the directory holding your `docker-compose.yml`. If you used the [one-shot DigitalOcean deploy](digitalocean.md), that's `/opt/lurker` — `cd` there first; the command is identical whether or not you enabled HTTPS.

Lurker auto-migrates its SQLite schema on boot, so updates are a pull + restart. The `data/` directory is not touched.

If something goes wrong, your `data/` directory still has your last-known-good state — back it up before major updates if you want a clean rollback path.

## Backups

Everything Lurker persists lives in `./data/`:

- `lurker.db` (and `-shm`, `-wal` files) — IRC history, settings, users, etc.
- `session-secret.key` — the secret used to sign session cookies. Backing this up means existing browser sessions survive a restore.
- `preview-cache/` — only if you enabled [preview image caching](#caching-preview-images-required-for-video-posters), and worth **excluding**: it's up to 2 GiB of re-fetchable bytes that would otherwise land in every backup. Restoring without it costs a re-fetch and nothing else.

A `cp -r data/ data-backup-$(date +%F)/` (with the server stopped, to avoid copying mid-write WAL files) is sufficient. If you need a hot copy, use the SQLite `.backup` command:

```bash
docker exec lurker sqlite3 /app/data/lurker.db ".backup '/app/data/lurker-snapshot.db'"
```

Then copy `data/lurker-snapshot.db` out.

---

## Exposing Lurker to the internet (recommended: Cloudflare Tunnel)

Lurker is a single-user-per-account always-on IRC client — most operators want to reach it from their phone or laptop while away from home. The simplest, most reliable way to do this is a **Cloudflare Tunnel** (`cloudflared`). You get:

- A public HTTPS URL on a domain you already own (terminated at Cloudflare's edge — no certificate management on your end)
- No port forwarding, no router configuration, no inbound firewall holes
- Works behind CGNAT, on a residential network, or anywhere with outbound HTTPS
- Free for personal use

> **Starting from a blank VPS?** If you don't already have a host, the [one-shot DigitalOcean deploy](digitalocean.md) brings up a fresh droplet with Lurker and automatic HTTPS (via Caddy) from a single pasted script — no SSH, no manual Docker install. The rest of this section covers exposing an instance you're already running.

### Setup

1. **Own a domain on Cloudflare.** You don't need to buy one through Cloudflare, but the DNS does need to be managed there. (Cloudflare's free plan is fine.)

2. **Create the tunnel** in the Cloudflare dashboard:
   - Go to **Zero Trust → Networks → Tunnels → Create a tunnel**, pick "Cloudflared", name it `lurker`, and copy the install command Cloudflare gives you. The command embeds a token tied to this tunnel.

3. **Add `cloudflared` to your `docker-compose.yml`** alongside Lurker:

   ```yaml
   services:
     lurker:
       # ... existing config ...

     cloudflared:
       image: cloudflare/cloudflared:latest
       container_name: lurker-tunnel
       restart: unless-stopped
       command: tunnel run
       environment:
         - TUNNEL_TOKEN=eyJ...your-token-here...
   ```

   Then `docker compose up -d`. The tunnel container will phone home to Cloudflare and stay connected.

4. **Route a hostname to Lurker.** Back in the Cloudflare dashboard, under your tunnel's "Public Hostname" tab, add:
   - **Subdomain**: `lurker` (or whatever you want)
   - **Domain**: pick one of your zones
   - **Service**: `http://lurker:8015` (the container talks to Lurker over Docker's internal network)

   Cloudflare provisions DNS automatically. Within a minute, `https://lurker.example.com` resolves and serves your Lurker instance over HTTPS.

5. **Update Lurker's environment** so passkeys and push notifications know about the public hostname (see [Optional features](#optional-features) below). At minimum, if you plan to enable passkeys:

   ```yaml
   environment:
     # ... existing config ...
     - WEBAUTHN_RP_ID=lurker.example.com
     - WEBAUTHN_RP_NAME=Lurker
     - WEBAUTHN_ORIGIN=https://lurker.example.com
   ```

   Then `docker compose up -d` to apply.

### Alternative: any reverse proxy

If you already run Caddy, Traefik, nginx, or another reverse proxy with an automatic-TLS story, point it at `http://localhost:8015` (or attach Lurker to your proxy network). For passkeys / push, the public origin must match `WEBAUTHN_ORIGIN`.

Two things the proxy **must** get right, because Lurker's live connection is a WebSocket:

1. **Forward the WebSocket upgrade.** The `/ws` endpoint needs the `Upgrade` and `Connection` headers passed through. Caddy and Traefik do this automatically. For nginx you have to add it explicitly (see below).
2. **Forward the browser's host** — either preserve the original `Host` header, or send `X-Forwarded-Host`. Lurker's WebSocket does a same-origin check on the upgrade (a CSRF protection against cross-site socket hijacking), comparing the browser's `Origin` against the host it sees. A proxy that rewrites `Host` to the upstream address (`127.0.0.1:8015`) breaks that match, and the socket is rejected with a `403`. Caddy and Traefik send `X-Forwarded-Host` by default; for nginx, set `Host` (shown below).

A minimal nginx `location` that satisfies both:

```nginx
location / {
    proxy_pass http://127.0.0.1:8015;
    proxy_set_header Host $http_host;         # same-origin WS check (see note)
    proxy_set_header Upgrade $http_upgrade;   # WebSocket upgrade
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Use `$http_host`, not `$host`, for the `Host` line: `$host` drops the port, so on a non-standard port the forwarded host (`irc.example.com`) won't match the browser's `Origin` (`irc.example.com:8443`) and the check still fails. `$http_host` forwards the host **and** port verbatim, so it's correct on any port. (On the standard 443 the two are equivalent.)

If you'd rather not (or can't) fix the forwarded host, set `CORS_ORIGIN` to your public origin as an explicit allowlist instead — e.g. `CORS_ORIGIN=https://irc.example.com`. It accepts a comma-separated list, and a trailing slash is tolerated, but the scheme, host, and port must otherwise match the address you load Lurker at exactly.

> **Upgraded to 1.1.1 and the connection stopped working?** This same-origin check is new in 1.1.1. If your reverse proxy rewrites `Host` and you don't set `CORS_ORIGIN`, the WebSocket now `403`s where it used to connect. Add `proxy_set_header Host $http_host;` (or `X-Forwarded-Host`), or set `CORS_ORIGIN`, per above.

---

## Optional features

### Passkeys (WebAuthn)

Lurker works fine with just username + password — passkeys are a quality-of-life addition (fingerprint / Face ID / hardware key login). (The [one-shot DigitalOcean deploy](digitalocean.md) sets these up for you.) To enable them elsewhere, set three environment variables that match the public origin your browsers actually hit:

```yaml
environment:
  - WEBAUTHN_RP_ID=lurker.example.com # hostname only, no scheme, no port
  - WEBAUTHN_RP_NAME=Lurker
  - WEBAUTHN_ORIGIN=https://lurker.example.com # full origin, scheme + port
```

`WEBAUTHN_ORIGIN` can be comma-separated if you log in from multiple URLs (e.g. a dev hostname and your public Cloudflare URL).

Restart Lurker, log in with your password, then visit **Settings → Passkeys** and register one. Passkeys require HTTPS for any non-localhost hostname — browsers won't allow the WebAuthn ceremony otherwise.

**Lost your passkey?** Just log in with your password and remove the dead passkey from the settings panel. If it was your only way in, ask your admin for a [recovery link](#account-recovery).

### Web Push notifications

Lurker supports background push notifications for highlights and DMs, delivered to your installed PWA even when the tab is closed. (The [one-shot DigitalOcean deploy](digitalocean.md) sets `VAPID_SUBJECT` for you.) To enable it elsewhere:

1. Make sure push has a contact address on a real domain. Safari and iOS refuse pushes without one; Chrome and Firefox don't mind. If `WEBAUTHN_ORIGIN` is your public `https://` URL, Lurker uses that and there's nothing to do. Otherwise set `VAPID_SUBJECT`:

   ```yaml
   environment:
     - VAPID_SUBJECT=mailto:you@example.com
   ```

   **Admin → Notifications** warns you if Safari and iOS will refuse this server's pushes.

2. Restart Lurker. The first time the push service is used, it generates a VAPID keypair and stores it in `data/lurker.db` (under `app_meta`). The same keypair is reused on subsequent boots so existing subscriptions keep working.

3. From a browser (HTTPS required), open Lurker, "Install" it as a PWA, and enable notifications in the settings.

If you change `VAPID_SUBJECT` later, existing subscriptions continue to work — the subject only affects new push JWTs, not the keypair.

### Push and the mobile apps

The Lurker apps for iOS and Android use native push (APNs and FCM). Only the publisher of an app can push to it, so a self-hosted server can't reach the App Store or Play Store builds on its own. [push.lurker.chat](https://push.lurker.chat) is a relay that does it for you, for $20/year per server, every user included.

Your server encrypts each notification for the phone and hands it to the relay, which forwards it to Apple or Google. The relay can't read what it forwards.

To set it up:

1. In **Admin → Notifications**, copy the server key.
2. Sign up at [push.lurker.chat](https://push.lurker.chat), paste the key, and subscribe.
3. Back in **Admin → Notifications**, turn on **Use push.lurker.chat for the iOS and Android apps**. Lurker asks the relay whether the key is active before it switches on, and tells you if it isn't.

Nothing contacts push.lurker.chat until you turn it on. Your server talks to it only while the switch is on, or when you press **check** next to the key. The apps use it only while your server advertises it (`relay` in `GET /api/push/config`). Turn the switch off and both stop.

If you build the apps yourself, signed with your own Apple or Google credentials, your server can push to those builds directly through `LURKER_APNS_*` and `LURKER_FCM_SERVICE_ACCOUNT`. Those variables don't make a server able to reach the official apps.

Web Push for the PWA, above, works regardless and needs no account.

### File uploads on your own disk

By default, images you paste or drop into the message box are uploaded to a third-party host (x0.at). If you'd rather keep them on your own server, pick **local** in **Settings → Uploads**. Lurker then writes the file to disk and serves it back from your own instance, and the link it pastes into IRC points at you — no third party involved.

Files land in `uploads/` next to the SQLite database (so they're on your mounted volume and already covered by the [backup](#backups) advice above). Point them somewhere else with:

```yaml
environment:
  - LOCAL_UPLOADS_DIR=/data/uploads
```

The link Lurker pastes into IRC has to be an **absolute** URL, or nobody else can open it. Lurker works the origin out from the incoming request, which is right for most reverse-proxy setups. If your links come out with the wrong hostname or scheme, pin it explicitly. The [bouncer](#irc-bouncer-attach-from-other-irc-clients) needs it set to offer file uploads to IRC clients, since it has no web request to work the origin out from:

```yaml
environment:
  - PUBLIC_BASE_URL=https://lurker.example.com
```

To serve the files from a different host, such as `files.example.com`, open **Admin → Uploaders**, choose **edit** on **Local disk**, and set **Public base URL** to `https://files.example.com`: an https address with nothing after the host. Links then point there, while Lurker itself and the bouncer's upload endpoint stay on `PUBLIC_BASE_URL`, so set that too. Point that host at Lurker in your reverse proxy, and pass through only `/uploads/`. Otherwise the whole app is reachable on your files host too. With Caddy:

```
files.example.com {
	handle /uploads/* {
		reverse_proxy localhost:8015
	}
	respond 404
}
```

::: warning Cloudflare users: turn off Hotlink Protection
If you expose Lurker through Cloudflare (including a [Cloudflare Tunnel](#exposing-lurker-to-the-internet-recommended-cloudflare-tunnel)), **Hotlink Protection will break local uploads.** It's a Cloudflare feature that blocks image files whenever they're loaded from a page on another domain — which is exactly what an uploaded image _is_ once you share the link on IRC. Cloudflare returns a `403` at the edge and the request never reaches Lurker, so the image loads for you but is broken for everyone else.

Fix it in the Cloudflare dashboard under **Scrape Shield → Hotlink Protection → Off**. If you want to keep it on for the rest of your site, leave it enabled and add a **Configuration Rule** that turns it off just for your uploads:

- **When incoming requests match:** `URI Path` `starts with` `/uploads/`
- **Then the settings are:** `Hotlink Protection` → `Off`

If you set this rule up before Lurker 1.0 it will say `/uploads/local/`. Uploads now live directly under `/uploads/`, so widen it — the shorter prefix still matches the old links, which keep working.

See [Uploaded images are broken for other people](#uploaded-images-are-broken-for-other-people-403) if you've already hit this.
:::

### Upload size

Nobody can upload more than the **upload ceiling**, set in **Admin → Uploaders**. It starts at 200 MB and has no upper bound: your disk is the bound, and an upload that would fill it is refused. Each person can set a lower cap for themselves in **Settings → Uploads**, where `0` means the ceiling, so raising the ceiling raises everyone who never set their own. (Before 2.5.0 those people were capped at 100 MB; now they get the ceiling.)

Behind a reverse proxy or a CDN, set `LURKER_MAX_UPLOAD_MB` to the request-body limit it enforces. That only matters for files that go up in one request: anything bigger than one chunk (16 MB) crosses the proxy in pieces and is bound by the ceiling alone. The iOS and Android apps still upload in one request, so behind Cloudflare they stay at its limit whatever the ceiling.

### Link previews & inline media

Off by default. When enabled, a link pasted into chat can unfurl into a preview
card (title, description, image — the way Slack or Discord do it); a link
straight to an image renders inline; and a link to a **video or audio file**
renders a poster frame that plays in place when clicked.

⚠ That last one needs one more setting: **video posters require the byte cache**
(`LURKER_PREVIEW_CACHE_MODE=local`). See
[Caching preview images](#caching-preview-images-required-for-video-posters)
below — without it, video links get a card with no frame on it.

With previews enabled, a video or audio file you **upload** also gets a poster
thumbnail in your shares, a few seconds after the upload. Older uploads get
theirs as you browse to them. This needs no byte
cache (the thumbnail is stored with the upload), but the decoder fetches the
uploaded file by its public URL, so an instance served only on a private
address gets none.

The avatars people set on their IRC profiles come through the same decoder.
Without it, everyone shows as a generated placeholder, including you after you
set an avatar of your own.

It's off by default because it makes your deployment fetch third-party URLs that
appear in chat — a behavior an operator should choose, not inherit.

#### You run a second container: `lurker-previews`

All of the fetching and media parsing happens in a separate service,
[`lurker-previews`](https://github.com/amiantos/lurker-previews), not in the main
server. That split is the point: the main process holds your users' sessions and
your database, and it never dials a stranger's URL or runs an image/video decoder
(`sharp`, `ffmpeg`) on bytes someone pasted. The decoder does that, in a box built
to be thrown away if it's ever compromised.

**Setting `LURKER_PREVIEWS_URL` to point at a running decoder is the entire enable
switch** — there's no separate on/off flag.

If you run the stock `docker-compose.yml`, there's a ready-made overlay that adds
the decoder and sets that variable for you:

```bash
curl -O https://raw.githubusercontent.com/amiantos/lurker/main/docker-compose.previews.yml
docker compose -f docker-compose.yml -f docker-compose.previews.yml up -d
```

(Add `-f docker-compose.caddy.yml` too if you front Lurker with Caddy.) On a
DigitalOcean droplet, [`ENABLE_LINK_PREVIEWS="true"`](digitalocean.md) in the
deploy script does all of this — including the hardening below — unattended.

If you keep your own compose file, the service is this:

```yaml
services:
  lurker:
    environment:
      - LURKER_PREVIEWS_URL=http://lurker-previews:8030
      # ...your other settings

  lurker-previews:
    image: ghcr.io/amiantos/lurker-previews:latest
    restart: unless-stopped
    # The decoder is meant to reach the public internet but nothing on your
    # private network. It proves that at boot and every ten minutes after, and
    # REFUSES TO SERVE (503s, the reason in its log) while it can reach a
    # private address — which, on a plain Docker network, it can (the host is
    # one hop away). For a home/VPS self-host, tell it to skip that
    # check: the in-process SSRF guard still refuses private URLs, so this is the
    # same protection the feature had before it was split out. See "Hardening"
    # below to enforce it at the network layer instead.
    environment:
      - LURKER_PREVIEWS_ALLOW_PRIVATE=1
      # Optional: what the decoder tells sites it is when it fetches a preview.
      # The default names Lurker and the traffic class (a social-preview fetch),
      # so an operator reading their logs can recognise and block it on purpose.
      # - LURKER_PREVIEW_USER_AGENT=
    # No ports published — only the Lurker container talks to it, over the
    # shared Docker network.
```

⚠ **Both containers must be on the same Docker network.** Declaring
`lurker-previews` as a service in the _same_ compose file does this for you — that
is the whole reason the block above is one file. If you instead start the decoder
on its own (a separate `docker run`, or a different compose project), the Lurker
container can't resolve the name `lurker-previews`, every preview silently fails
to resolve, and nothing renders even though the settings are on. The cell logs one
throttled `link-preview decoder unreachable` line when this happens — check for it
if previews stay blank.

**Enabling the instance doesn't show anyone a preview yet.** The feature is
double-gated: each user also has two toggles in **Settings → Chat** — **Link
previews** and **Inline media** — both defaulting to off. Those toggles only
_appear_ once a decoder is configured, so if a user can't find the setting,
`LURKER_PREVIEWS_URL` is the reason.

The decoder identifies itself honestly in its User-Agent, guards every fetch
against SSRF (loopback, RFC-1918, link-local including cloud metadata, CGNAT and
IPv4-in-IPv6 all refused, with DNS pinned so the answer can't change between the
check and the connection), and proxies preview **images** back through your
Lurker server so users' browsers never touch the third-party host. A video or
audio clip is never relayed — only its poster frame is — so pressing play goes
straight to the origin, the one request the reader deliberately made.

#### Hardening: enforce the egress limit at the network layer

`LURKER_PREVIEWS_ALLOW_PRIVATE=1` turns off the decoder's self-test so it
runs on an ordinary Docker network. The in-process SSRF guard is still active, so
a malicious _URL_ is refused either way — what you give up is protection against a
malicious _process_ (an RCE in the decoder reaching your LAN). For a trusted
group that's a fair trade; to close it, firewall the decoder so it can reach the
internet but not private ranges, and let the self-test run.

On a Linux host, [`deploy/previews-egress.sh`](https://github.com/amiantos/lurker/blob/main/deploy/previews-egress.sh)
does that for you:

```bash
# with LURKER_PREVIEWS_ALLOW_PRIVATE=0 in a .env beside your compose file
curl -O https://raw.githubusercontent.com/amiantos/lurker/main/deploy/previews-egress.sh
chmod +x previews-egress.sh
sudo ./previews-egress.sh --install
```

Two things to set alongside it:

- **Stop skipping the self-test.** The overlay reads
  `LURKER_PREVIEWS_ALLOW_PRIVATE` from your `.env`, so `=0` there is enough. If
  you wrote your own compose file from the block above, that hardcoded
  `- LURKER_PREVIEWS_ALLOW_PRIVATE=1` wins over any `.env` — delete the line.
- **Give the self-test a target that answers.** Its built-in probes are the
  cloud metadata address on both families and the bridge gateways' `:22`/`:80`;
  on a box with no sshd and nothing on `:80` they all time out whether or not
  your rules exist, and it passes vacuously. Name something private you know is
  listening — usually your Docker host's LAN address — via
  `LURKER_PREVIEWS_SELFTEST_TARGETS=192.168.1.10:22`; IPv6 targets go in
  brackets, `[fd00:1::10]:22`. The decoder re-probes every ten minutes, so a
  rule that lapses later is caught within that window.

The script adds `DOCKER-USER` rules dropping traffic from the decoder's address
to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` and
`100.64.0.0/10`, plus an `INPUT` rule for the host itself (⚠ container→host
traffic never reaches `DOCKER-USER`, so forward rules alone leave your own sshd
reachable from the container that parses hostile input). Replies to Lurker are
allowed by connection state rather than by subnet, so the decoder can answer
Lurker but cannot dial it. `--install` adds a systemd unit that re-applies
everything on boot and whenever Docker restarts. Then it restarts the decoder
and reads back its verdict, so you know it worked.

⚠ **DNS is deliberately allowed** — port 53 to any address. Without it, a host
whose resolver is a LAN address (a home router, a Pi-hole, systemd-resolved
pointing at either) resolves nothing, every preview fails, and the self-test
still passes, because it probes IP literals and cannot see DNS at all. What it
grants a compromised decoder is talking to DNS servers; not ssh, not an internal
API, not the metadata service. To close even that, give the decoder public
resolvers of its own with `dns:` in the overlay and delete the two port-53
rules.

Re-run the script after two things:

- **Anything that recreates the decoder container.** The rules are scoped to the
  address Docker gave it, and an update can hand it a new one. This failure is
  loud: the self-test stops passing, the decoder refuses to serve, and previews
  report themselves unavailable while everything else carries on.
- **Any change to a host firewall that owns the filter table** (`ufw allow …`,
  `firewall-cmd`). A reload rewrites `INPUT` and takes the host-protection rule
  with it. The decoder notices within ten minutes (its probes repeat) and stops
  serving until the rule is back, so previews go blank rather than quietly
  running with a route to your sshd — but nothing puts the rule back except
  running the script again. It warns at the end when it sees ufw or firewalld
  running.

(This is what the hosted fleet does per-cell, and why.)

#### Caching preview images (required for video posters)

For links and images this is a tuning knob: without a cache everything still
works, the server just re-fetches an image when nobody's browser has it cached.
**For video and audio it is the difference between a poster frame and a bare
card**, so if you want the feature described at the top of this section, turn it
on.

Why a video needs it when an image doesn't: a poster is the one preview image
with **no origin URL**. The decoder produces those bytes from the video itself,
so they exist nowhere else on the internet — if your instance has nowhere to put
them, there is nothing to serve later. The server is consistent about that
rather than half-working: with the cache off it doesn't ask the decoder for a
poster at all, won't record one against the link, and its poster route answers 404. The card renders without a frame and nothing logs, because a posterless
card is a supported state.

⚠ **Turning it on doesn't backfill.** A video someone pasted while the cache was
off is remembered as posterless for a week (the success TTL); it grows a frame
once that entry expires and someone posts the link again.

`LURKER_PREVIEW_CACHE_MODE` trades a little disk or a bucket for this, and for
not re-fetching popular images:

- **`off`** (default) — fetch through, store nothing. No video posters.
- **`local`** — the sensible self-host choice. Cached bytes live in a directory
  next to the database (2 GiB cap by default, least-recently-used eviction).
  It's a cache, not data: safe to delete while the server is stopped.
- **`s3`** — for instances already running behind a CDN: cached images go to a
  bucket you own and get served from its **public** base URL, so your server
  ships zero bytes for an image it has already fetched. This one has real
  operational requirements — the objects are publicly readable, the base URL
  must be https, and **you** own eviction via a lifecycle rule on the bucket.
  Thirty days is the recommendation: Lurker serves a stored object for up to 25
  days (judged on the object's own `Last-Modified`), so a rule comfortably above
  that keeps it from ever pointing a browser at an object you have deleted. That
  25 days is also the staleness ceiling for an image that changes at a fixed URL,
  so shorten the rule — but not below 25 days — if you want them refreshed sooner.

Posters work under `local` or `s3` — the gate is "a cache exists", not `local`
specifically.

Misconfiguration is never fatal: a bad cache config logs one warning, caching
turns off, and previews keep working.

Every variable is carried as a commented block in `docker-compose.previews.yml`,
on the `lurker` service — storing bytes needs credentials, and the container that
parses hostile input is the last place to keep any, so the decoder hands bytes
back and Lurker decides where they go. The full per-mode reference — every field,
the s3 caveats, and the reasoning — lives in
[`.env.example`](https://github.com/amiantos/lurker/blob/main/.env.example),
which is worth reading in full before turning on `s3`.

### Secure cookies

Lurker's session cookies are **not** flagged `Secure` by default, so they work on LAN / Tailscale / `*.local` hostnames over plain HTTP, where browsers drop Secure cookies on non-localhost origins.

Set it whenever the **browser** reaches Lurker over HTTPS — including behind Caddy, nginx, Cloudflare Tunnel or any other proxy that terminates TLS and talks plain HTTP to the container. The browser judges the flag by the scheme _it_ used, not by the proxy's hop to the container, so a Secure cookie still lands; what it buys you is that a stray `http://` link to your host can no longer send the cookie in the clear.

```yaml
environment:
  - COOKIE_SECURE=true
```

The Caddy overlay (`docker-compose.caddy.yml`) sets this, `LURKER_TRUST_PROXY` and `PUBLIC_BASE_URL` already, and its Caddyfile sends `Strict-Transport-Security`.

### Auth rate limiting behind a proxy

Lurker throttles repeated failed logins per client IP (a per-IP backoff on the login, token, and password-change endpoints, plus a coarse request cap on the auth surface). By default it uses the connection's socket address, which is correct when Lurker faces the internet directly.

If you run Lurker behind a reverse proxy or tunnel (Caddy, nginx, Cloudflare), the socket address is the _proxy_, so every visitor would share one bucket — and ten failed logins from anyone lock everyone out for 15 minutes. Set this **only** when a proxy you control populates `X-Forwarded-For`, so Lurker keys on the real client (the Caddy overlay does):

```yaml
environment:
  - LURKER_TRUST_PROXY=true
```

Do **not** set it on a directly-exposed instance — `X-Forwarded-For` is then attacker-spoofable and an attacker can dodge the limit by rotating a fake value.

### Custom session secret

By default Lurker generates a random 64-byte secret on first boot and writes it to `data/session-secret.key` (mode `0600`). All session cookies are signed with it. If you'd rather supply your own (e.g. pulled from a secrets manager), set:

```yaml
environment:
  - SESSION_SECRET=replace-me-with-a-long-random-string
```

When set, the env var takes precedence and the file is ignored.

### Outbound contact info (User-Agent)

When Lurker talks to external services (image hosts, link previews, etc.), it identifies itself with a User-Agent string. Set `USER_AGENT_CONTACT` to a `mailto:` or URL so the operators of those services can reach _you_ if your instance misbehaves:

```yaml
environment:
  - USER_AGENT_CONTACT=https://lurker.example.com
```

Unset, it falls back to the upstream project link.

### Your own Jitsi server

`/jitsi` posts a link to a new video call room, on the public `meet.jit.si` by default. To use a Jitsi Meet server you run, enter its address in Admin → General.

Anyone can point `/jitsi` at a different server for themselves, in Settings → Chat → Jitsi server.

### IRC bouncer (attach from other IRC clients)

Lurker can act as a bouncer (ZNC- and soju-compatible): enable the built-in IRC listener and any ordinary IRC client (WeeChat, irssi, Textual, HexChat, …) can attach to the same always-on connection your web UI uses — same nick, same channels, recent history replayed on attach, and anything you send from the client lands in your Lurker history and web tabs too. Detaching never disconnects you from IRC.

```yaml
environment:
  - LURKER_BOUNCER_ENABLED=true
  - LURKER_BOUNCER_PORT=6667 # remember to publish this port in docker-compose
```

Your members don't have to be told any of this: with the bouncer on, **Settings → Bouncer** shows each of them the address, their username, and the two login forms below, with their own network names filled in.

If the bouncer answers somewhere other than this instance's own hostname and listener — TLS terminated in front of it, or a hostname of its own — say so, and the pane shows that instead:

```yaml
environment:
  - LURKER_BOUNCER_PUBLIC_URL=ircs://irc.example.com:6697 # ircs = TLS, irc = without; give the port whenever it isn't Lurker's own
```

Point your IRC client at the host/port with a **server password** of:

- `username:secret` — when you have one network configured
- `username/networkname:secret` — to pick one of several (the network's name as shown in the web UI, or its numeric id)

Logging in as just `username` when you have several networks is not an error — you land on an idle connection that isn't attached to anything, and Lurker sends a notice naming the networks you can pick from. Reconnect with `username/networkname` to attach one. An account with no networks yet lands on that same idle connection with a notice telling you to add one in the web UI first; networks are created there, not from an IRC client.

The secret can be your Lurker account password, but a **read-write API token** (web UI → **Settings → API tokens**) is the better choice — IRC clients store the server password in plaintext config files, and a token can be revoked without changing your password. Revoking it also disconnects any IRC client still logged in with it.

Modern IRCv3 clients (Halloy, gamja, Goguma, …) get more than the server-password floor above:

- **SASL** — log in with the same credential via SASL PLAIN instead of a server password.
- **Network discovery** (`soju.im/bouncer-networks`) — the client lists and binds your networks itself, so you don't hardcode `username/networkname`; connect as just `username` and pick from the list. This is what the idle connection above is for.
- **On-demand scrollback** (`draft/chathistory`) — the client fetches the history it wants itself, so Lurker skips the replay on attach.
- **Read markers** (`draft/read-marker`) — what you read in one client shows as read in your other clients and in the web and iOS apps, and the other way round.
- **File uploads** (`soju.im/FILEHOST`) — attach a file in Goguma, gamja or Halloy and it goes through your uploader, same as a paste in the web app. This needs [`PUBLIC_BASE_URL`](#file-uploads-on-your-own-disk) set to your instance's **https** address; without it the bouncer doesn't offer uploads.

These are negotiated automatically; plain clients that don't support them keep working over the server-password path.

#### Bouncer TLS

Plain-text IRC would send that credential across the wire in the clear, so **the bouncer speaks TLS by default** — you don't have to do anything to get an encrypted connection. Connect in your IRC client's **TLS/SSL** mode. There are three ways the cert is sourced:

- **Self-signed (default, zero setup).** With no cert configured, Lurker generates a self-signed cert on first boot and persists it next to the database (so it survives container rebuilds). It's the ZNC model: the wire is encrypted, and to also protect against man-in-the-middle you **pin the certificate's fingerprint** in your client. Lurker prints the SHA-256 fingerprint at startup — in the container logs and in the in-app **system buffer** — e.g. `TLS certificate fingerprint (SHA-256): AB:CD:…`. Most clients (WeeChat, irssi, Textual, …) let you pin that fingerprint; do it once and any impostor cert is rejected thereafter.

- **Your own Let's Encrypt cert (browser-trusted, no pinning).** If you want a cert clients trust without pinning, get one for a hostname (e.g. `irc.example.com`) with certbot and point Lurker at the PEM files — bind-mount them into the container and set:

  ```yaml
  environment:
    - LURKER_BOUNCER_TLS_CERT=/certs/fullchain.pem
    - LURKER_BOUNCER_TLS_KEY=/certs/privkey.pem
  ```

  Note the bouncer is raw IRC over TCP, so your **HTTP reverse proxy (Caddy/Cloudflare) can't front it** — the bouncer terminates its own TLS. Lurker re-reads the cert files periodically and hot-swaps a renewed cert, so certbot renewals need no restart.

- **TLS via a reverse proxy.** If you're hiding Lurker behind a reverse proxy where you're handling TLS termination yourself, you'll want to set `LURKER_BOUNCER_BIND=<ip address>` and turn off Lurker's TLS with `LURKER_BOUNCER_TLS=off`.

Ten failed logins from one address within 15 minutes lock it out for 15 minutes; a successful login resets the count. To lift a lockout early, go to **Admin → Lockouts**. Restarting the server also clears it. The bouncer counts by the address the connection comes from, so behind a TCP proxy every client shares the proxy's address and one misconfigured client can lock everyone out.

Playback replays the last 50 lines per joined channel (plus your 20 most recently active DMs) on attach; tune with `LURKER_BOUNCER_PLAYBACK` (0 disables, max 1000). Clients that negotiate IRCv3 `server-time` get real timestamps on replayed lines. Clients that negotiate `draft/chathistory` get no playback, since they fetch their own.

A reply goes only to the client that asked for it: your WHOIS or LIST isn't seen by other attached clients or by the web app. Known limitations: Lurker-side ignore rules don't filter the live relay, and on end-to-end encrypted channels an attached client sees the wire ciphertext for incoming messages.

### DCC and XDCC

Lurker can receive and send files over DCC, queue packs from XDCC bots, and hold DCC chats ([how people use it](/guide/dcc)). It's off by default. Transfers run on the server: a received file lands on its disk, and people download it through the browser.

Turn it on and give it a directory on a volume:

```yaml
volumes:
  - ./downloads:/downloads
environment:
  - LURKER_DCC_ENABLED=true
  - LURKER_DCC_DIR=/downloads
```

Each account's files go under `<dir>/<username>/`. A separate volume keeps large downloads out of `./data/` and your backups of it.

Then give people access under **Admin → DCC**. Each person has three parts, each off until you turn it on: **chat**, **receive** and **send**. The same tab shows what each person's files take up, and sets a storage **limit** per person (blank for none). Turning a part off stops what starts next; anything running finishes, and files already received stay downloadable.

Limits:

- `LURKER_DCC_MAX_FILE_MB` caps one transfer, and one file uploaded to send. Unset or `0` is no cap.
- An offer that doesn't say its size is always refused.
- The per-person limit counts their kept files, files uploaded to send, the partials of failed and cancelled transfers, and the full size of anything still coming in.
- Lurker refuses a transfer that would leave less than 1 GB free on the disk.

#### Peers on private networks

A DCC offer names the address to connect to, and whoever sends it picks that address. So Lurker refuses offers that point at private, loopback, link-local or reserved addresses: otherwise anyone on IRC could make your server connect to something on your own network, or to a cloud metadata service. If you knowingly pull from a bot on your own LAN, set `LURKER_DCC_ALLOW_PRIVATE_HOSTS=true`.

#### Sending, chat offers and passive offers

Accepting a file or a chat needs nothing more: Lurker connects out to the sender. Three things need the other side to connect _in_ to Lurker: offering a chat, sending a file, and accepting a _passive_ offer (one where the sender can't listen, which is the default in halloy and HexDroid). For those, tell Lurker its public address and a port range, and publish that range:

```yaml
ports:
  - '30000-30009:30000-30009'
environment:
  - LURKER_DCC_EXTERNAL_HOST=203.0.113.5 # your server's public IPv4, a literal address
  - LURKER_DCC_LISTEN_PORT_MIN=30000
  - LURKER_DCC_LISTEN_PORT_MAX=30009
```

- The host must be an IP address, not a hostname: DCC carries the address as a number. Prefer IPv4. An IPv6 address works with irssi, WeeChat, KVIrc and HexDroid, but HexChat and ZNC's bouncedcc misread it.
- Open the same range in your firewall. Its size caps how many offers can wait at once.
- `LURKER_DCC_LISTEN_BIND` sets the bind address inside the container. The default follows the external host: `0.0.0.0` for IPv4, `::` for IPv6 (which also needs IPv6 enabled in Docker).

Without these, a file is sent as a _passive_ offer, which asks the other side to listen, and `/dcc chat` says what's missing; `/dcc chat -passive` makes a passive chat offer. Neither needs any of this, but not every client takes a passive offer (irssi, HexChat and repartee do; WeeChat and HexDroid don't). Passive DCC doesn't work through ZNC's bouncedcc module, which turns every offer into an active one.

#### Good to know

- **A network with a proxy refuses DCC.** DCC connects directly, outside the proxy, which would give away the address the proxy hides.
- **Turning `LURKER_DCC_ENABLED` off closes all of it**, including downloading and deleting files already received. They stay on disk under `LURKER_DCC_DIR`.
- **Deleting an account deletes its DCC files**, and its folder if that leaves it empty. Anything else put in the folder by hand stays.
- **Transfers run in the Lurker process, not the [IRC engine](#irc-engine-upgrade-without-dropping-irc).** Restarting Lurker ends any transfer in progress. It's kept as a partial and resumes the next time the file is offered, and a queued XDCC pack is requested again on its own.

### IRC engine (upgrade without dropping IRC)

_Available from 2.1.4._ Every Lurker upgrade restarts the container, and the container holds your IRC connections — so every upgrade has meant a reconnect: re-register, re-identify, rejoin, and a `Quit`/`Join` for everyone in your channels. The **engine** ends that. It is a second container that holds the IRC sockets and nothing else, and the ordinary upgrade never recreates it.

**Switching an instance you already run?** [Switching to the IRC engine](/MIGRATION_ENGINE) walks the whole thing through once, in order, including moving identd and proving it works. This section is the reference.

Enable it with the overlay:

```bash
echo "LURKER_ENGINE_SECRET=$(openssl rand -hex 32)" >> .env
docker compose -f docker-compose.yml -f docker-compose.engine.yml up -d
```

⚠ **If you keep a `docker-compose.override.yml`, name it too** — `-f docker-compose.yml -f docker-compose.engine.yml -f docker-compose.override.yml`. Compose merges the override automatically only while resolving files by default; the moment you pass `-f` you get exactly the files you list, and an unnamed override is silently dropped along with whatever lives in it (your reverse-proxy network, a `113:113` mapping, secrets). The same applies to the `COMPOSE_FILE` tip below.

That first `up -d` recreates `lurker` with the new setting and drops IRC one last time. From then on:

```bash
docker compose -f docker-compose.yml -f docker-compose.engine.yml pull
docker compose -f docker-compose.yml -f docker-compose.engine.yml up -d
```

replaces only the app. Your connections stay up — same nick, same channels, nothing re-registers — and whatever was said while the app was down is delivered when it comes back. The web UI reconnects on its own, as it does after any restart. (Tip: put `COMPOSE_FILE=docker-compose.yml:docker-compose.engine.yml` in `.env` — appending `:docker-compose.override.yml` if you keep one, per the warning above — and the commands go back to plain `pull` / `up -d`; remember that line when you turn the engine off again, below.)

Without the overlay nothing changes: the app dials IRC itself exactly as before. `LURKER_ENGINE_URL` is the whole switch.

**What still drops IRC:** an upgrade of the engine itself. Its image tag is `engine-1`, which only moves when a release changes the engine — rare, and called out in that release's notes. `pull` fetches nothing new for it otherwise, and `up -d` leaves it running. A release that needs `engine-2` is called out too, and for that one **stop the engine first** (`docker compose … stop lurker-engine`), then upgrade both: an old engine that refuses the new app would otherwise keep every session alive while the app dials its own and collides with its own ghosts. (The engine ends any session no app has claimed for an hour — `LURKER_ENGINE_ORPHAN_MS` — but that is a backstop, not a procedure.)

**identd moves with the socket.** If you run the built-in identd (`LURKER_IDENTD_ENABLED`, and `LURKER_IDENTD_PORT`/`LURKER_IDENTD_BIND` if set) or the oidentd file (`LURKER_OIDENTD_FILE`), they now belong on the engine — it is the process holding the connection the network asks about; the app ignores them while an engine is configured, and the engine logs which mode it resolved at boot. Where they live decides what to do:

- In `.env`: nothing to edit — the overlay forwards them to `lurker-engine`.
- In an `environment:` block on `lurker` in your `docker-compose.override.yml` (how most people set them): move that block to `lurker-engine`. The overlay cannot see values set there.

The host `:113` mapping is yours to add on `lurker-engine`, as it was yours to add on `lurker` — the overlay deliberately does not publish it, because a host that already runs its own ident daemon owns that port (that is what `LURKER_OIDENTD_FILE` mode is for). For oidentd, the file's bind mount moves too. In `docker-compose.override.yml`:

```yaml
services:
  lurker-engine:
    ports:
      - '113:113' # built-in identd
    volumes:
      - ./oidentd:/oidentd # oidentd file mode: LURKER_OIDENTD_FILE=/oidentd/lurker.conf
```

…and remove the same from `lurker` (if you used the DigitalOcean deploy's identd overlay, that is where its `113:113` lives). `LURKER_OUTGOING_ADDR` is the exception: it **stays on `lurker`** — the app reads it and tells the engine which address to bind — but the address must of course exist on the engine's host.

**identd behind a local proxy.** If something else owns the public `:113` and forwards to Lurker (for example [ident-proxy](https://git.sr.ht/~emersion/ident-proxy)), the query arrives from loopback and the network's address is lost. Set `LURKER_IDENTD_PROXY_PROTOCOL=true` and have the proxy send a [PROXY v1](https://www.haproxy.org/download/1.8/doc/proxy-protocol.txt) header. A loopback peer must then open with that header, and Lurker matches on the addresses it states; queries from anywhere else are answered as before. Leave it off unless everything that reaches the listener from loopback writes the header itself: a forwarder that passes bytes through would let anyone state those addresses. With an engine the setting belongs on the engine, and the overlay forwards it.

**Turning it off again.** Stop the engine first, or the network briefly sees two of you; then bring the stack up _without_ the overlay — and if you added the `COMPOSE_FILE` line to `.env`, take the overlay out of it first, otherwise the plain command still loads it and simply restarts the engine you just stopped:

```bash
docker compose -f docker-compose.yml -f docker-compose.engine.yml stop lurker-engine
COMPOSE_FILE=docker-compose.yml docker compose up -d --remove-orphans
```

**If the engine refuses the app** — wrong `LURKER_ENGINE_SECRET`, or an app that needs a newer engine — the app logs exactly that at startup and falls back to dialing IRC directly for that run: IRC works, but ident is not answered until you fix it (the engine owns `:113` now). **If the engine is merely unreachable** — it is down, or `LURKER_ENGINE_URL` has a typo — that is _not_ a fallback: the app stays in engine mode and its connections wait for it, retrying and logging that they are waiting, because the sockets may well still be alive in there. `docker compose logs lurker` says which of the two you are looking at.

**Buffering while the app is down.** The engine keeps what arrives per connection (4 MiB by default, 256 MiB in total; `LURKER_ENGINE_BUFFER_BYTES` / `LURKER_ENGINE_BUFFER_TOTAL_BYTES`, digits, at least 65536). Past that the oldest lines go, and the app notes where the hole is in the network's server buffer when it comes back. Deploys take seconds; the buffer covers hours of normal traffic.

**One engine, more than one Lurker.** Sessions are keyed to the Lurker database that opened them, not just to a user and network number — those are row ids, and two separate Lurker databases both number their first user and first network `1`. Each Lurker generates an identity for itself the first time it talks to an engine and keeps it in its own database, so two of them on one engine cannot see, attach to, drive or close each other's connections, and neither is told the other's exist. The engine refuses an app that does not identify itself at all rather than letting it share an id space with everyone else.

That makes the arrangement safe, not tuned: the buffer budget (`LURKER_ENGINE_BUFFER_TOTAL_BYTES`) is shared across everything the engine holds, and so is `:113` — one identd answers for every connection on that host, which is fine when the connections are yours and not what you want between strangers. **Keep the engine on a private network either way.** `LURKER_ENGINE_SECRET` is the only thing standing between the internet and every connection the engine holds, and the overlay deliberately publishes no port.

**Where the engine listens.** It binds `127.0.0.1:8016` unless told otherwise, so an engine nobody configured is not reachable from another machine. The overlay sets `LURKER_ENGINE_LISTEN=0.0.0.0:8016` because containers do not share a network namespace — a loopback bind inside `lurker-engine` is unreachable from `lurker` — and that is safe there precisely because no port is published: `:8016` exists only on the compose network. **Running without Docker**, app and engine on one host, the default already works — [the walkthrough](/MIGRATION_ENGINE#running-without-docker) has systemd units for both processes; point `LURKER_ENGINE_URL` at `tcp://127.0.0.1:8016` rather than `localhost`, which can resolve to `::1` first and be refused. Putting the engine on a _different_ host means widening the bind yourself, and then the secret is doing real work over a real network — give it a private network or a tunnel, not the open internet.

**Health.** `curl http://lurker-engine:8016/healthz` from inside the compose network answers `{"ok":true,"held":N}` with the number of connections it is holding; the overlay uses the same probe as the service's healthcheck. `LURKER_ENGINE_IMAGE` overrides the image reference — a locally built image, or a pinned release.

---

## Troubleshooting

### Locked out of an account

If you're an admin and still signed in somewhere, issue that member a recovery link from **Admin → Users**. If it's your own account and you're locked out everywhere, mint one from a shell:

```bash
docker compose exec lurker npm run recovery-link -- your-username
```

Either way, see [Account recovery](#account-recovery) — nothing is deleted and no history is lost.

### Port 8015 already in use

Edit the `ports:` line in your `docker-compose.yml` — the first number is the host port:

```yaml
ports:
  - '9999:8015'
```

Now Lurker is reachable on `http://localhost:9999`.

### Reverse-proxy / CORS errors

If you're seeing browser console errors about CORS, your browser is hitting a different origin than what Lurker expects. The bundled image serves both the API and the UI from the same port, so the default no-`CORS_ORIGIN` config is correct for almost everyone. Only set `CORS_ORIGIN` if you're running the Vue dev server (`npm run dev`) against a containerized API, or doing something similarly unusual.

A related failure mode is a **WebSocket that `403`s while the page itself loads fine** — the UI appears but never connects, and this typically shows up right after upgrading to 1.1.1. That's the same-origin check on the `/ws` upgrade, not a browser CORS error. It means your reverse proxy isn't forwarding the browser's host to Lurker. The server log says so, with the values it compared: look for `/ws upgrade refused (403)` in `docker logs lurker`. No such line usually means the proxy isn't forwarding the WebSocket upgrade at all, and the request never reached Lurker. (The log lists each refusal once per ten minutes, and at most twenty different ones.) Fix it at the proxy (`proxy_set_header Host $http_host;` on nginx, or `X-Forwarded-Host`), or set `CORS_ORIGIN` to your public origin. See [Alternative: any reverse proxy](#alternative-any-reverse-proxy) for the full `location` block. When you do set `CORS_ORIGIN`, it must match the address you load Lurker at exactly on scheme, host, and port — a trailing slash is fine and a comma-separated list is allowed, but `http` vs `https` or a stray port will not match.

### Uploaded images are broken for other people (403)

Symptom: you're using the **local** uploader, and an uploaded image loads fine when you open the link in a new tab, but shows as broken when it's embedded — in someone else's client, or in Lurker's own image viewer on a different domain.

That asymmetry is the tell. Opening a link directly and embedding it on a page are different requests: the embedded one carries a `Referer` header naming the page it's embedded on. **Cloudflare's Hotlink Protection blocks image files whose `Referer` is a different domain**, returning a `403` at the edge before the request ever reaches Lurker.

Confirm it with two `curl`s against the same URL, where the _only_ difference is the `Referer` header:

```bash
# 1. No referer → 200, and Lurker serves the image
curl -sS -o /dev/null -D - \
  https://lurker.example.com/uploads/<key>.<ext> \
  | grep -iE '^HTTP/|^content-type:'
#   HTTP/2 200
#   content-type: image/webp     ← or image/jpeg, depending on the upload

# 2. Cross-domain referer → 403, and your image never gets served
curl -sS -o /dev/null -D - -H 'Referer: https://example.org/' \
  https://lurker.example.com/uploads/<key>.<ext> \
  | grep -iE '^HTTP/|^content-type:|^vary:'
#   HTTP/2 403
#   content-type: text/plain; charset=UTF-8
#   vary: referer
```

If adding a `Referer` is all it takes to flip a `200` into a `403`, that's Hotlink Protection. The `403` comes back as `text/plain` (Cloudflare's block page) rather than your image, and `vary: referer` is Cloudflare telling you the decision was made on the referer.

> Don't try to tell the two apart by looking for `server: cloudflare` — Cloudflare proxies the _successful_ response too, so that header is on both. The status flip is the signal.

Turn Hotlink Protection off (or scope it around `/uploads/`) — see [File uploads on your own disk](#file-uploads-on-your-own-disk).

### Container logs

```bash
docker compose logs -f lurker
```

Will stream Lurker's stdout, including connection events, push delivery results, and any tracebacks.

---

## Advanced: docker-compose.override.yml

Compose auto-merges a `docker-compose.override.yml` file (gitignored, never committed) on top of the main `docker-compose.yml`. This is the clean way to add your own settings without touching the upstream file — useful if you want to `git pull` updates without conflicts.

A starter template is checked in as `docker-compose.override.yml.example`. Copy it to `docker-compose.override.yml` and edit. The example shows the pattern the upstream maintainer uses (pulling secrets from a `.env` file, attaching to an external reverse-proxy network).

---

## Running without Docker

If you'd rather run Lurker directly on a host:

```bash
git clone https://github.com/amiantos/lurker.git
cd lurker
npm run install:all
npm run client:build
npm start
```

The server listens on port 8010 by default. Configure with the same envvars described above (set them in a `.env` file next to `package.json`, or export them in your shell). Use a process supervisor (`systemd`, `pm2`, etc.) to keep it running: it restarts the server after a crash, which nothing else on this page does. Backgrounding with `disown` and logging out also works — the server survives its terminal going away — but console output is gone for good at that point (the in-app system log keeps recording), and a crash stays down until you notice.

Adding the IRC engine to a bare-metal install — a second process, so a second unit — is walked through in [Switching to the IRC engine → Running without Docker](/MIGRATION_ENGINE#running-without-docker).
