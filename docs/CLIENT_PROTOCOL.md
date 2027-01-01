# Lurker Client Protocol & API — a guide for client authors

> **Audience:** third-party client authors (native apps, TUIs, alternative web
> clients). Last verified against server code 2026-08-06 (`theme-presets-foundation`,
> protocol version **1**; settings/themes sections updated for that branch — the
> rest last swept 2026-07-21, `main` @ `fefbeee`). The server source is
> authoritative; `file:line` references point into this repository.
>
> Reference implementations:
> [`vue_client/`](https://github.com/amiantos/lurker/tree/main/vue_client)
> (first-party web, cookie auth) and
> [`lurker-ios`](https://github.com/amiantos/lurker-ios) (native, Bearer auth).
> Where this doc says "the web client does X," that is reference-client policy,
> not protocol — noted as such.

---

## 1. Architecture in one page

Lurker's server is a **persistent IRC client** (a bouncer with a database). Your
client never speaks IRC. The server owns IRC parsing, TLS/SASL, reconnection,
history storage, highlight matching, ignore filtering, and push delivery. Your
client speaks two things:

1. **One WebSocket** at `/ws` — all realtime traffic, _including message history_.
   Every frame in both directions is a JSON object.
2. **A REST surface** under `/api/*` — auth, config, networks CRUD, settings,
   uploads, push registration, and other request/response management tasks.

The envelope discriminator differs by direction, and this asymmetry is load-bearing:

- **Server → client** frames carry a top-level **`kind`** field (`snapshot`,
  `backlog`, `irc`, `read-state`, …).
- **Client → server** messages carry a top-level **`type`** field (`send`, `join`,
  `mark-read`, …).

Concepts your client models: **networks** (IRC connections the user configured),
**buffers** (channel / DM / server-log / system conversations), **messages**
(one global id sequence), **members** (channel nicklists), and **read state**
(server-authoritative unread/highlight counts).

**Editions.** A server runs as `standalone` (self-hosted) or `node` (a hosted
lurker.chat cell behind the control plane at `app.lurker.chat`). Discover which —
and the protocol version — before doing anything else:

```
GET /api/config            (no auth)
→ { "edition": "standalone" | "node",
    "protocolVersion": 2,
    "minProtocolVersion": 1,
    "features": { "linkPreviews": false } }
```

`features` carries instance-level flags an operator turned on. Treat a missing
flag as **off** — an older server that doesn't advertise one doesn't have it.
Settings whose registry entry names a feature (`requiresFeature`) must be
**hidden**, not merely disabled, when that flag is false: there is no server
behind them, and the endpoints aren't mounted, so a toggle would do nothing.
`linkPreviews` gates `chat.inline_media.enabled`, `chat.link_previews.enabled`,
`chat.link_previews.text_only`, and the `/api/link-preview/*` endpoints. `dcc` says the instance runs DCC at all;
each account also needs an admin's grant, which `GET /api/dcc/config` reports.
`markup` (2.9.0) is not an operator's switch: it says the server reads `markup`
on a send (§ Sending), which an older one ignores.

Node edition disables `/api/api-tokens` and `/uploads/*` static serving;
standalone has no `/api/node/*`. OAuth (§3.2) and `/mcp` work in both, but in
node edition the control plane answers OAuth registration and discovery at
`app.lurker.chat`, and a cell's codes and tokens begin with its name and a `~`.
The WS protocol itself is identical in both.
Health check: `GET /api/health` → `{"status":"ok","time":"<ISO 8601>"}` (no
auth, no version).

---

## 2. Compatibility contract

Defined in `server/protocol.ts`. The deal is:

- **Additive-only evolution.** New frame `kind`s, new event `type`s, and new fields
  may appear at any time. Existing fields are never repurposed. `protocolVersion`
  bumps only for a change the additive rule cannot express. It has once: version
  2 (Lurker 2.7) removed the WS `search` command — see
  [MIGRATION_2_7](/MIGRATION_2_7).
- **Unknown is never fatal — and your client must honor its half.** Ignore frame
  `kind`s you don't recognize, event `type`s you don't recognize, and fields you
  don't recognize. The server does the same: an unknown verb gets a non-fatal
  `{kind:'error', text:'unknown message type: …'}` and the socket stays open
  (`wsHub.ts:2900`).
- Announce your version on the upgrade: `/ws?v=2`. Omitting `?v` means "treat me
  as current" — **always send it** so a future `minProtocolVersion` bump rejects
  you cleanly (HTTP `426 Upgrade Required`) instead of feeding you frames you
  misparse. The `snapshot` frame also carries `protocolVersion`.

There is no capability negotiation beyond the version integer — no WS subprotocol,
no feature flags on the socket.

---

## 3. Authentication

Three credentials open every door (REST and WS) with the same access. The cookie
and the minted token resolve to the same `sessions` row; an OAuth access token
belongs to an app the member approved:

| Credential                             | Who uses it          | How                                                                                    |
| -------------------------------------- | -------------------- | -------------------------------------------------------------------------------------- |
| Signed cookie `lurker_session`         | Browsers             | Set by the login endpoints; `httpOnly`, `SameSite=Lax`, 30-day                         |
| `Authorization: Bearer <token>`        | Native / TUI clients | Token from the mint endpoints below; sent on every REST call **and on the WS upgrade** |
| `Authorization: Bearer <access token>` | Third-party clients  | Access token from the OAuth flow (§3.2); sent exactly like the minted token            |

Browsers can't set headers on a WS upgrade, hence the cookie path. Native clients
should use Bearer exclusively.

### 3.1 Self-hosted: mint a token

```
POST /api/auth/login/token          (no auth; failure-throttled)
{ "username": "...", "password": "..." }
→ 200 { "token": "...", "expiresAt": "<ISO8601>", "user": { "id", "username", "role" } }
→ 401 invalid credentials · 429 throttled (see §3.5)
```

The token is an opaque 32-byte base64url session token (`routes/auth.ts:558`,
`db/sessions.ts:17`) — the same value the cookie would carry, returned in the body.

- **Lifetime:** 30 days, fixed. **No refresh token** — re-login to renew.
  Expired tokens are deleted on lookup, plus an hourly purge.
- **Revoke:** `POST /api/auth/logout` with the Bearer deletes the row
  (per-device revoke). Password reset does not revoke other devices' cell
  sessions on standalone; each session is its own row.
- Store it in the platform keychain/keystore. The iOS app uses a Keychain
  generic-password item with after-first-unlock accessibility so background
  reconnects work (`SessionStore.swift:29`).
- Mint is **password-only**. A passkey-only account can't mint a native token
  until it sets a password (`PUT /api/auth/password`). Surface that case: the
  mint endpoint just returns 401.

### 3.2 OAuth for third-party clients

Self-hosted and hosted servers are both OAuth 2 authorization servers: the app
registers itself, the member approves it in the browser, and the app exchanges a
one-time code (PKCE `S256`) for an access token. The token has the same access as
the minted token above and is sent the same way, but it never expires. The app
never handles the password, so this is the recommended path for third-party
clients, and it works for passkey-only accounts — see
[OAuth for third-party clients](OAUTH.md). On hosted, use `https://app.lurker.chat`
as the server. The token reaches everything proxied to the member's cell and, like
the §3.3 token, none of the control plane's account or billing routes.

### 3.3 Hosted (`app.lurker.chat`): mint at the control plane

```
POST https://app.lurker.chat/_cp/auth/app/login     (no auth)
{ "email": "...", "password": "..." }
→ 200 { "token": "..." }
```

(`lurker-ios` `Backend.swift:26-39`.) The hosted token is a signed, **chat-scoped**
claim: it works for all proxied chat traffic (REST + WS against
`app.lurker.chat`) but is rejected on control-plane account/billing routes —
account administration stays on the web. Revocation is **global-only** (a
password change or reset invalidates every session, via the session epoch);
there is no per-device revoke on hosted. After minting, use the token exactly as
in §3.1 — same header, same endpoints — the control plane proxies you to the
right cell transparently.

### 3.4 Browser flows (for completeness)

WebAuthn/passkey and password login endpoints (`/api/auth/setup*`, `/invite/*`,
`/login/options|verify|password`, `/passkeys*`) set the `lurker_session` cookie
and are designed for the first-party web client; a native client doesn't need
them. `GET /api/auth/auth-methods` → `{passkey:boolean}` tells a login form what
to offer. `GET /api/auth/me` → `{user:{id,username,role,is_paused,restrictions}}`
validates a session; `restrictions` is `{networks: string[]|null, uploads: bool}`
(see "Account restrictions" in §3.5).

### 3.5 Cross-cutting auth behavior

- **401 semantics:** any `401` from `/api/*` or a refused WS upgrade means _dead
  session_ — clear the stored token and return to login. The server deliberately
  never uses 401 for downstream failures (upload provider errors are 502/400),
  so you can trust it. Exception: `401 invalid_client` from `/api/oauth/token`
  or `/api/oauth/revoke` (§3.2) rejects the app's `client_id`, not the session.
- **Rate limiting:** credential endpoints allow 10 failures / 15 min / IP →
  `429` + `Retry-After`; the whole `/api/auth` router is capped at 60 req/min/IP.
  Honor `Retry-After`.
- **Paused accounts** (hosted billing): every authed non-GET REST call returns
  `403 {"error":"account paused"}` (except logout and exports), and write-verbs
  on the WS return `{kind:'error', text:'account paused'}`. The
  `{kind:'account-state', paused:bool}` frame notifies live, and one rides
  every connect burst right behind the snapshot, so a reconnecting client
  learns the current state. Treat paused as read-only mode, not an error loop.
- **Account restrictions:** an account may be held to a list of IRC hosts
  and/or kept off the uploaders (set by the admin, or by the control plane for a
  hosted plan). `GET /api/auth/me` carries `restrictions:
  {networks: string[]|null, uploads: bool}`; `networks: null` means any host the
  instance allows, and a missing field (older server) means unrestricted. Hide
  what would be refused: offer only the listed hosts in a network picker and no
  manual host entry when `networks` is set, and no attach control when
  `uploads` is false. The server still refuses: network create/edit/connect with
  `403 {"error":"this account is limited to the networks it has been allowed"}`
  and `blocked: true` on the row, uploads and upload sessions with
  `403 {"error":"uploads are not enabled for this account"}`. The same
  `account-state` frame carries the `restrictions` object on connect and when
  the set changes; apply it only when present.
- **No CSRF tokens** exist; browser security rests on `SameSite=Lax` + the CORS
  allowlist (`CORS_ORIGIN` env, credentials mode). Native clients are unaffected.
- Global JSON body limit: **1 MB** (`app.ts:67`).

---

## 4. The WebSocket

### 4.1 Upgrade

```
GET /ws?v=2&since=<highest-message-id-seen>
Authorization: Bearer <token>        (native; browsers ride the cookie)
```

- Rejections are raw HTTP status lines before the upgrade completes
  (`wsHub.ts:1694-1718`), in order: `403` (browser Origin not same-origin or
  allowlisted — native clients send no Origin and pass), `426` (`?v` below
  `minProtocolVersion`), `401` (bad/missing credentials).
- `?since` is your resume cursor — the highest **persisted message id** your
  client has ever seen (see §4.4). Omit or `0` for a fresh connect.

### 4.2 Frame plumbing

- JSON text frames only. Max **inbound** frame: 256 KiB (uploads go over REST).
- Flood control: per-socket token bucket, capacity 120, refill 40/sec. Exhaustion
  → `{kind:'error', text:'message rate exceeded'}` then close `1008`. Don't
  machine-gun verbs; batch where the protocol lets you.
- Malformed JSON → `{kind:'error', text:'invalid json'}`; socket stays open.
- **Heartbeat is WS-level ping/pong, not JSON.** The server pings every 30 s and
  terminates sockets that don't pong by the next sweep. Browser and most WS
  libraries auto-pong; if yours doesn't, implement it or you'll be dropped every
  ~60 s. That heartbeat is the server testing you. To test the server from a
  page, which cannot see WS-level frames, there is the `ping` verb (§7).
- Delivery is at-most-once per socket, no per-frame acks. Reliability comes from
  the id cursor + reconnect gap-fill (§4.4), not from the transport.

### 4.3 Connect: the snapshot burst

On every successful connect the server immediately sends a **burst of separate
frames**, synchronously, in this order (`wsHub.ts` `sendSnapshotInner`, 2293):

1. `{kind:'snapshot', protocolVersion, maxUploadBytes, maxStaticImageDimension, maxChunkedUploadBytes, uploadChunkBytes, uploadCeilingBytes, jitsiUrl, networks, globalIgnores, settings, themes, cursor?}`
   — full live state for every network (see §5.1), **minus every channel's
   member list**: each channel arrives with `members: []` and
   `membersPending: true`, and the list itself comes as a `names` frame with
   the buffer's first hydration (§8, "Member lists"). `cursor` (present only on a
   fresh connect) is the current global max message id: **seed your resume
   cursor from it**, because the shell backlogs that follow carry no rows and
   would otherwise leave your cursor at 0. `maxUploadBytes` is the largest
   upload this account may send right now, and `maxStaticImageDimension` the
   longest edge the server keeps of a static image — see §Uploads.
   `maxChunkedUploadBytes` and `uploadChunkBytes` describe chunked uploads —
   see §Chunked uploads. `uploadCeilingBytes` is the instance ceiling the admin
   set: the bound on the account's own cap setting, not a cap to size against.
   `jitsiUrl` (2.7.0, absent on older servers) is the Jitsi Meet server the
   admin named, or `null`; a `settings` frame carries it again when it changes. A client with a `/jitsi` command posts
   `<base>/lurker-<random>`, taking the base from the user's `chat.jitsi_url`
   setting, then this, then `https://meet.jit.si`.
   `settings` (2.8.0, absent on older servers) is the user's stored setting
   overrides, the same map as `values` from `GET /api/settings/bootstrap`.
   **Replace your held values with it**: a `settings` frame sent while you were
   disconnected never arrived, and this is what catches you up. Absent means an
   older server, not "no overrides".
   `scopedSettings` (2.10.0, absent on older servers) is what the user has set
   for one network or one buffer: `{networks: {<networkId>: {key: value}},
   buffers: {<bufferId>: {key: value}}}`, the same object as `scoped` from the
   bootstrap. Replace what you hold with it, as with `settings`. To read a
   setting in a buffer, take the buffer's value, else its network's, else the
   user's own; see "Settings for one network or one buffer" in §10.
   `themes` (2.8.0, absent on older servers) is the saved theme list, the
   `items` of `GET /api/themes`, so a theme pointer in `settings` never names a
   theme you have not been given. Take it before `settings`; when absent, fetch
   the list as before.
2. `{kind:'draft-snapshot', drafts}` — saved per-buffer input drafts.
3. A `backlog` frame for the app-scoped **system buffer** (`networkId:null`,
   `target:':system:'`).
4. `{kind:'favorites-changed', favorites:[{networkId, target, bufferId}]}` —
   the user's favorite buffers in global order. Deliberately the SAME frame
   every later favorite/unfavorite/reorder correction uses (replace
   wholesale), so one handler covers seed and updates. Additive like frame 7:
   an older server never sends it — no frame ⇒ treat favorites as empty,
   don't wait on it. Right after it,
   `{kind:'categories-changed', categories:[…]}` (2.9.0) seeds the user's
   custom categories the same way: no frame ⇒ none.
   `{kind:'buffer-numbers-changed', numbers:[…]}` (2.10.0) follows, the
   user's numbered buffers: no frame ⇒ none.
   `{kind:'top-reactions-changed', values:[…]}` (2.10.0) follows, the
   reactions the user sends most: no frame ⇒ none.
5. One `backlog` frame per open buffer on each connected network.
6. Per **offline** network: a real backlog for its `:server:` log, shells for
   its channels/DMs.
7. `{kind:'backlog-complete'}` — terminal marker, nothing else in it.

Render progressively from frame 1; don't wait for the end.

**What frame 7 is for.** Until it arrives, "I have no row for this buffer _yet_"
and "there is no such buffer" are the same observation, and no amount of waiting
separates them. After it arrives, **absence is proof**: a buffer key with no
`backlog` frame is **not open** — for channels, DMs and `:server:` logs alike,
on connected and disconnected networks alike. That matters if you
navigate by **key** rather than by tapping a row that already exists (restoring
the last-read buffer at launch, opening one from a notification tap): without it
those screens sit on a spinner forever, because nothing ever says the row isn't
coming (#635).

**"Not open" is not "never existed", and the burst can't tell you which.** A
buffer the user closed from another client ships no frame either (it's dropped
from the enumeration — `wsHub.ts:609`), yet it keeps its full persisted history
and one `open-buffer` reopens it with that history intact. Both cases mean the
same thing for what you _render_ — it isn't in the buffer list — which is why
§9.1 models closed as absent. They differ for what you **destroy**: don't purge
local history, drafts, or a saved read position on the strength of a missing
frame, because the server hasn't forgotten any of it.

Two things that look like they'd answer the same question and don't:

- **`snapshot`'s per-network `channels` is not authoritative for buffer
  existence.** It's empty outright for any network with no live connection
  (paused account, manually disconnected, never autoconnected) even though
  those networks still own persisted buffers, and even on a live connection
  it's read at the `'connected'` instant — before auto-rejoin JOINs land. Judge
  membership from it and you'll decide a user left channels they're still in.
- **Don't probe with `open-buffer`.** For a `#channel` with no row the server
  reads that as "join it" (§9.1), so a probe silently re-JOINs a channel the
  user deliberately left from another client. `{type:'history', mode:'latest'}`
  (§4.3) is the read — it answers for any target without creating, reopening, or
  joining anything.

An older server never sends frame 7 (it's additive, and `protocolVersion` does
not move for it) — if you don't see one, keep whatever you do today rather than
concluding anything. A truncated burst withholds it too: the server only sends
it once the whole burst went out, so a snapshot that failed part-way through
never claims a buffer is missing.

**Shells vs. hydrated backlogs.** On a fresh connect (`since=0`) channel/DM
buffers arrive as _shells_: `{kind:'backlog', …, events:[], mode:'shell',
hasMoreOlder:true}` — "this buffer exists; fetch content when the user opens it."

Hydrate a shell with **`{type:'history', mode:'latest'}`**, and only with that.
It **changes nothing**: no reopen, no row minted, no JOIN, and nothing announced
to the user's other devices. Send it for any buffer you hold, as often as you
like. If you consolidate presence noise, send `countBy:'renderable'` with it —
or `countBy:'chat'` if you hide events entirely (§8). This is the fetch that
fills the first screenful, so it's where sizing a page in stored rows shows up
as a blank-looking channel.

It **always answers**, including for a target with no row and no history (an
empty `events` array). A client that spends one request per buffer can't tell
"no reply yet" from "never coming", so a silent branch would be a permanent
loading spinner.

It is also **not gated for paused accounts** — reading your own history is not a
write. That matters more than it sounds: see the warning below.

> ⚠ **`{type:'open-buffer'}` is a WRITE — don't hydrate with it.** It returns a
> populated `backlog` too, which is exactly why it was easy to reach for. But for
> a closed buffer with history it _reopens_ it (a persisted state flip), for a
> bare nick it mints a DM row, and for an unjoined `#channel` it JOINs. Hydrating
> with it means a user merely _opening a screen_ mutates state on every device
> they own — and since an open is now announced (below), visibly. Reserve it for
> explicit user intent ("open this DM", "join this channel"). Same hazard as the
> "don't probe with `open-buffer`" warning above, reached from a different
> direction.
>
> It is also gated for paused accounts, correctly, being a write. So a client
> that hydrates through it **cannot show a paused user anything at all**:
> `{kind:'error', text:'account paused'}`, then a loading spinner forever. That
> pairing is what makes this seam load-bearing rather than tidy — the paused gate
> has encoded it all along, and a client hydrating through the write verb was
> simply on the wrong side of it.

**A successful `open-buffer` is announced to the user's other devices**, which
receive a `backlog` **shell** for the buffer followed by `buffer-opened`. The
requesting socket gets its full backlog and the `buffer-opened` ack, and is
excluded from the announcement.

> ⚠ **`buffer-opened` is not a "focus this" instruction.** To the socket that
> asked, it's the reply resolving canonical casing, and focusing is reasonable.
> To every other device it means only _this buffer is now open_ — activating on
> it would drag the user to a buffer they opened on a different device. The two
> are the same frame, so the only thing that distinguishes them is whether you
> asked: track your own outstanding `open-buffer` targets and focus only on a
> match (`vue_client/src/stores/buffers.ts`, `pendingOpens`). Clear that record
> when the socket drops, or a reply that never arrived will claim someone else's
> open later.
>
> You don't need a `buffer-opened` handler to _materialize_ the buffer — the
> shell that travels with it already does, the same way every other
> buffer-creating frame works (§9.1). `buffer-reopened` (`wsHub.ts:1815`) is
> still emitted separately, when an incoming _event_ outranks a closed flag
> rather than a verb doing it.

### 4.4 Reconnect and resume (`?since`)

Every persisted message has an id from **one global monotonic sequence** across
all buffers (SQLite rowid — `db/messages.ts:115`). Track the highest id you have
ever seen and present it as `?since` on reconnect; the server then ships, per
buffer, only events with `id > since`.

Rules that keep resume correct:

- **The system buffer has a separate id sequence. Never feed its ids into your
  cursor.** Only events with `networkId != null` advance it. Getting this wrong
  corrupts resume for every other buffer (web: `trackSeenId` in `useSocket.ts`; iOS:
  `LurkerStore.swift:339`).
- Ephemeral events (§7.2) have no `id`; they never advance the cursor.
- Per buffer, a resume gap is capped at **500** events. If the true gap is
  larger, the server instead sends the latest **200** with **`reset:true`** —
  meaning _replace this buffer's contents wholesale; do not splice_ (there would
  be a hole). `buildResumeSlice`, `wsHub.ts:771`.
- An in-band `{type:'snapshot'}` message re-runs the whole burst as a gap-fill
  from the server's tracked cursor for your socket — useful after long
  background/hidden periods without dropping the socket (the web client does
  this after >30 s hidden).
- A socket can be dead without your being told: a mobile OS resets a
  backgrounded app's connections and the close does not always arrive. On
  every return to the foreground with a socket that claims to be open, the web
  client sends `{type:'ping'}` (or the snapshot above, after >30 s) and drops
  the socket if no frame at all arrives within 10 s.
- Reconnect policy is yours. References:
  - web (`useSocket.ts`) = exponential with ±25 % jitter: 1 s after a healthy
    connection drops, 2→30 s across failed attempts. The backoff resets only
    for a socket that stayed open 60 s, or one that opened on screen and was
    lost while the page was in the background (or within 15 s of its return).
    A socket that opens and drops young counts as a failed attempt, one opened
    and dropped in the background included, which keeps an accept-then-drop
    loop throttled. While the page is on screen, a pending retry runs at once
    when the page comes back or the browser reports the network back. A
    connection attempt is given up after 10 s.
  - iOS = exponential 1→30 s, reset on first received frame, short-circuited
    by reachability changes.
- **Signal "connected" on the first received frame, not on socket open** — a
  refused upgrade looks like an open-then-close to some WS APIs
  (`hasEmittedOpen` in `LurkerClient.swift`).

---

## 5. Data model

### 5.1 Network snapshot blob

One per network inside `kind:'snapshot'` (`ircConnection.snapshot()`,
`ircConnection.ts:4315` + `ircManager.ts:765`):

```
{ networkId, state,                    // 'connecting'|'connected'|'reconnecting'|'disconnected'
  nick, userModes, lagMs,
  sendQueueWaiting,                   // lines still to go out, paced (#1149); `send-queue` keeps it current
  sendPending: [ { id, target, kind, text, at, key? } ],  // the user's messages held in the send queue (#1326); `send-pending` / `send-pending-done` keep it current
  multilineLimits,
  modeSpec: { list, always, onSet, flags, prefix: [ { mode, symbol } ],
              maxModes, topicLen, statusmsg },
  canReact,                           // legacy: both reaction directions — see below
  canAddReaction, canRemoveReaction,  // reacting / taking yours back
  canReply,                           // a reply carries its tag
  canRedact,                          // a line can be deleted (draft/message-redaction)
  userhostBytes,                      // for estimating where a long message splits — see below
  casemapping,                        // 'ascii'|'rfc1459'|'rfc1459-strict'|'rfc7613'|null — how names fold here; see below
  away: { active, since, message, autoSet, backAt } | null,
  channels: [ { name, bufferId,              // bufferId: the channel's buffer (§5.2); null only if its row could not be written
                topic, topicSetBy, topicSetAt,
                modes, modeParams: { "<letter>": "<value>" }, createdAt,
                members: [],                 // ALWAYS empty here — see §8 "Member lists"
                membersPending: true,        // always, for the same reason — see §9.1
                metadata: { displayName?, avatarUrl? } } ],   // IRCv3 metadata on the channel (#607)
  peerPresence: { "<lowercased nick>": { nick, state, stateAt, awayMessage } },
  peerAccounts: { "<lowercased nick>": "<account>" },   // open DMs' peers known to be logged in to services (#646)
  userMetadata: { "<lowercased nick>": { displayName?, avatarUrl?, pronouns?, homepage?, status?, color?, tz? } },
  metadataLimits: { maxSubs, maxKeys, maxValueBytes, beforeConnect } | null,   // null: no draft/metadata-2
  pinned: [], collapsedNicklists: {}, channelNotify: {},
  // The same three by buffer id (§5.2). Key by these: a name here is the buffer row's
  // spelling, which can differ in case from `channels[].name`, the ircd's.
  pinnedIds: [ <bufferId> ],               // parallel-indexed with `pinned`
  collapsedNicklistIds: { "<bufferId>": true },
  channelNotifyBuffers: [ { bufferId, target } ],   // the buffers with notify-always on
  collapsed: false, hideMuted: false,      // sidebar view state for this network (#1432, #1034)
  e2eChannels: [],                         // always empty since 2.9.0 (RPE2E was removed); ignore
  fishTargets: [ "<channel or nick>" ],    // names with a FiSH key (2.9.0, §9.9). Never the keys
  ignoredMasks: [], nickNotes: [], nickMetadata: [], relayBots: [] }
```

`relayBots` is the nicks marked as relay/bridge bots on the network, each
`{ nick, pattern, source }`: `pattern` is the bot's envelope template (`''` for
the built-in formats) and `source` (#1620) a fixed source label, `''` when
there is none. Show `source` where you show a source the envelope carried, for
a line whose envelope carried none; in a chain, the innermost hop that has
either wins. `relay-bot-updated` carries `{ networkId, nick, marked, pattern,
source }`. On `set-relay-bot`, leaving `pattern` or `source` out keeps
the stored one and `''` resets it; `source` is cut to 64 characters. The nick
is matched to an existing mark by the network's casemapping, and the answer
names it as stored.

Offline networks appear with `state:'disconnected'`, `channels:[]`,
`peerPresence:{}`. `userMetadata` (#607) is every nick's IRCv3 metadata the
connection holds, keyed like `peerPresence` and kept current by `user-metadata`
events. It includes the last record heard of nicks no longer present
(#1246) — signed off, parted, renamed away — for 30 days after they left, so
their lines keep their avatar; such a record is the nick's last known profile,
not a sign they are here. Offline networks carry the same cached records.
`avatarUrl` is server-minted and opaque (the avatar route, usually a
square of at most 256 px but the origin's image behind a previews decoder too
old to resize it, or a CDN — never the origin URL the user set), and `null` when the server can't serve it,
in which case show your generated tile. Absent on a server that predates it.
`color` (#1452) is the colour the user asked for, always lower-case `#rrggbb`.
⚠ **Never paint it as sent**: it knows nothing of your theme. Adapt it to the
theme's nick palette: keep its hue, hold its lightness inside the palette's
range, and allow no more chroma than the palette's most vivid entry
(`adaptToPalette` in `shared/colorAdapt.ts` is the reference, with the maths),
and fall back to the nick's own palette colour when there is none. `tz` (#1450)
is an IANA zone (`Europe/Berlin`), the `timezone` key on the wire; treat a
zone your platform doesn't know as absent.
The snapshot does **not** include network display
names/hosts — fetch `GET /api/networks` for the roster (the iOS app does this
before opening the socket; it doubles as a token validity check). Each network
there carries `server_buffer_id`, the id of its `:server:<id>` console buffer
(§5.2), so the console of a network that has never connected can be opened.

Member `modes` are **prefix-mode letters, highest first in the network's own
PREFIX order** (`modeSpec.prefix`), _not_ sigils (`~ & @ % +`). `modeSpec.prefix`
pairs each letter with its sigil, so map through it for display rather than
hardcoding `q a o h v` — a network can rank letters you've never seen.

`modeSpec` is the network's channel-mode vocabulary, parsed from its ISUPPORT
on the server so a client never has to read 005 (`shared/channelModes.ts`):

- `list` / `always` / `onSet` / `flags` — the four CHANMODES groups: list modes
  (a mask on `+` and `-`: bans, exceptions, quiets), modes that always take a
  param (`k`), modes that take one only when set (`l`), and plain flags. A letter
  that is also in `prefix` appears only there. Before 005 these are the RFC
  defaults `beI`, `k`, `l`, `imnst`.
- `maxModes` — how many **param-taking** changes one MODE line may carry; `null`
  means no limit.
- `topicLen` — the longest topic the server accepts, in bytes; `null` when not
  advertised.

**`casemapping` is how this network folds names**, from its ISUPPORT
`CASEMAPPING`: `ascii` folds A-Z only; `rfc1459` also folds `[ \ ] ^` to
`{ | } ~`; `rfc1459-strict` folds `[ \ ]` but not `^`; `rfc7613` and `null` (the
network never declared one) fold with Unicode lowercase. Compare nicks and
targets by it — `foo[m]` and `foo{m}` are one nick under `rfc1459` — and never
by a bare lowercase. It is a property of the network, so a disconnected
network's blob carries it; a `casemapping` frame replaces it when the network
declares a different one. Absent on a server that predates it: fold with
lowercase. Maps the server keys by "lowercased nick" (`peerPresence` and its
neighbours) are keyed by the server and looked up as sent.

⚠ `modeSpec` is **`null` until the network's registration burst has ended** —
before then the server only has defaults, and a default is not the network
saying so. Treat null as "unknown", not as the RFC defaults. It arrives as a
`mode-spec` frame once the burst ends (usually just after the snapshot, since
005 follows 001) and again whenever a later 005 changes it.

`canAddReaction` is whether a `react` verb (§6) can go out on this network: it
has `message-tags` and `echo-message`, and its `CLIENTTAGDENY` doesn't forbid
`draft/react` or both reply tag names. `canRemoveReaction` is whether one of
yours can be taken back (`remove: true`): all of that, and `draft/unreact` not
forbidden. A network can allow the first and deny the second — irc.so's
UnrealIRCd does — so offer adding a reaction on `canAddReaction` and taking
yours back only on `canRemoveReaction`; the server refuses a removal there.
`canReply` is whether a line you send with `replyTo` (§6) carries its reply
tag: `message-tags`, and `CLIENTTAGDENY` allowing `reply` or `draft/reply`. It
needs no `echo-message`, so it can be `true` where reactions aren't. Where it's
`false` a reply still goes out, as a plain line.

`canRedact` is whether a `redact` verb (§6) can go out: the network negotiated
`draft/message-redaction`. It says nothing about which lines the network will
let this user delete — its own are the safe bet, an op's reach is the network's
rule (ergo: channel ops in their channel, opers anywhere) — so offer Delete on
the user's own lines, and on others' where the user holds a prefix mode, and let
a refusal come back as a `FAIL`. Absent from a server that predates it: read as
`false`.

`canReact` is the original field, kept for clients that predate the split: it
is `canRemoveReaction` — both directions work — so such a client never offers
a take-back the network refuses. A server that sends `canReact` without the
other three meant it to cover all of them.

All four share `modeSpec`'s timing: `false` until the burst ends (CLIENTTAGDENY
rides a 005), then kept current by `react-support` frames (§7.2). Absent on a
disconnected network — treat as `false`, and offer them only while `state` is
`'connected'`.

`userhostBytes` is the byte length of the `user@host` the network puts in front
of your lines. It's the real one once a line of yours has shown it (your JOIN,
a CHGHOST), else the longest it could be: a `~` on your ident and a host of the
network's `HOSTLEN` (63 if it doesn't say). The server splits a long message
so each line still fits 512 bytes as the network relays it —
`:nick!user@host PRIVMSG target :text\r\n` — and this is the one input to that
budget a client can't know. With it, a composer can show where a message will split:
`shared/wireBudget.ts` `textBudget()` is the formula (a `/me` body loses 9
bytes to its `\x01ACTION ` … `\x01` wrapper; never below 64). Kept current by
`line-budget` frames (§7.2). Absent from a server before it: assume 350 bytes
of text per line (341 for `/me`), which is what the server split by.

Per channel, `modeParams` holds the values of the set param modes
(`{ l: '50' }`). ⚠ Channel state **never carries the key** (`k`): it shows in
`modes` as the letter only. The `mode` row that set it does carry the value,
as it does for everyone in the channel. `topicSetBy` / `topicSetAt` (ISO) and `createdAt`
(ISO, from 329) are `null` until the server has said.

`nickNotes` rows are `{nick, note, updatedAt}` — the account's own free-form
notes about people, per network (the same nick on two networks is two rows,
because it may be two people). Live changes arrive as `nick-note-updated` with
that shape plus `networkId`, from any of the user's devices.

⚠ **A blank `note` is a delete**, in both directions, and blank means
**whitespace-only**, not just `''`: the server trims before deciding, so a
`set-nick-note` carrying `"   "` removes the row and echoes back `note: ''`. A
clear and a write are one verb and one frame shape. ⚠ The note is also **stored
trimmed**, so the value echoed back is not always the string that was sent —
render what the frame carries rather than what you submitted.

`nickMetadata` rows are `{nick, values}`: metadata the account set on **other
people**, for its own eyes (#1449). It is kept like a nick note (per network,
per nick, staying with the nick through a rename) and it works on networks
with no IRCv3 metadata at all. `values` maps a metadata key to a string, or to
`null`:

| Key            | A string is                                       | `null`      |
| -------------- | ------------------------------------------------- | ----------- |
| `display-name` | the name to show                                  | hide theirs |
| `avatar`       | never sent                                        | hide theirs |
| `color`        | a **slot** of the nick palette (`"3"`), not a hex | never sent  |
| `timezone`     | an IANA zone                                      | never sent  |

A key that is absent leaves the other person's value alone. **The client lays
these over `userMetadata`** wherever it shows a nick's metadata, in one lookup
(`effectiveMetadata` in `shared/nickMetadata.ts` is the reference): a string
replaces the field, `null` removes it, a colour slot paints
`palette[slot % palette.length]` ahead of any `color`. `userMetadata` itself is
never rewritten, so a profile view can show "theirs" beside "yours".

**A row whose `nick` is a channel** (`#`, `&`, `+` or `!`) is the name the
account gave that channel (#1698, 2.10.0): its only key is `display-name`,
always a string. Show it in place of the channel's name wherever a buffer is
listed, keep sorting and lookups on the real name, and keep the real name
within reach (a tooltip, a second line). It is set and cleared with the same
`set-nick-metadata` (`value` a string, or `reset: true`); `null` and the other
keys are refused for a channel. An older client ignores the row. Unlike a
person's row it **follows the channel**: on `buffer-renamed` with a channel
`from` and `to`, move the row from `from` to `to` (a row already under `to`
stays, and `from`'s is dropped), as the server has. No frame restates it.

⚠ **A relayed author gets none of it.** A line a relay bot carried in (the one
you show under the remote person's name) belongs to someone on another
network: give it no display name, avatar, colour or time zone from
`userMetadata` or `nickMetadata`, even when a local nick has the same name.

Send `set-nick-metadata` with `{networkId, nick, key, value}` to set (`value:
null` hides), or `{networkId, nick, key, reset: true}` to go back to theirs.
Every session then receives `nick-metadata-updated` `{networkId, nick, values}`
with the nick's **whole** record (`{}` when nothing is left): replace, don't
merge. A refused key or value is dropped without a frame, so change nothing
until the frame arrives. The server stores values vetted, so the echo is not
always the string sent (`europe/berlin` comes back `Europe/Berlin`).

### 5.2 Buffers

A buffer is one conversation: `kind ∈ channel | dm | server | system`. **The
server owns buffer existence and open/closed state** (a real `buffers` table
row per user/network/target). Clients never decide that a buffer exists — they
_materialize_ their local model in response to specific frames, and only those
(§9.1).

**Identity is `bufferId`** — the server-assigned integer that is stable for
the buffer's whole life (it will not change even when the buffer's NAME does;
renames are a coming feature). `(networkId, case-folded target)` remains a
valid, always-present _address_ for the same buffer, and is how the two ends
talked before `bufferId` existed. The connect burst doubles as the directory:
every `backlog` frame carries `bufferId` alongside `networkId`/`target`, so by
`backlog-complete` a client holds the full id⇄name mapping. New clients should
key their per-buffer state by `bufferId` and treat the name as a resolvable
attribute; old clients that ignore the field keep working unchanged.
Every frame that names a buffer carries its `bufferId`: a buffer listed in the
connect burst always has one (a joined channel with no row gets its row as it
is listed), and a live event that is not stored (`names`, `typing`, a status
line) is stamped with it as it goes out. So a client can create a buffer only
when a frame gives it the id, and find it by id from then on. `bufferId` is
absent in two cases, both about no buffer the client holds: an unstored event
for a target with no row (a `typing` from a nick with no DM), and the one
`buffer-opened` ack for a channel still being JOINed (no row exists until the
echo; `channel-joined` then carries it).

Two sentinel buffers use `:`-prefixed targets. They are REAL rows with real
`bufferId`s (minted at account/network creation), just uncloseable and never
user-managed:

- `:server:<networkId>` — per-network server log (`networkId` set). Catch-all
  for server-voice text (§7.3).
- `:system:` — app-scoped Lurker log (`networkId: null`). Read-mostly; carries
  `type:'system'` events. Separate message-id space (§4.4).

Sentinel targets are exact-match, never case-folded.

**Case folding:** IRC targets are case-insensitive and servers echo
inconsistently-cased names. Clients fold with plain `toLowerCase` for identity
(the first-party clients use their platform's Unicode lowercase; ASCII-only is
also fine) and keep the first/canonical casing for display. The _server_ folds
per the network's declared ISUPPORT `CASEMAPPING` (#707) — including the
RFC 1459 rule treating `{|}~` as the lowercase of `[\]^` — so two names a
client held apart may be one buffer server-side, and (rarely: non-ASCII
case-twins on an ascii-family network) two server buffers may collide under a
client's fold; prefer `bufferId` wherever a frame carries it. Don't implement
the server's fold client-side: when the server learns a mapping that collapses
names, it merges the rows and announces each merge with the ordinary
`buffer-renamed` frame (§9.7), which is all a client needs to converge.

### 5.3 Messages (`MessageEvent`)

Common fields on every **persisted** event (`db/messages.ts` `rowToEvent` +
`decorateMessage`, `wsHub.ts`):

```
{ id, networkId, target, time,        // ISO 8601 — see the note below
  bufferId,                           // buffers(id) — absent only where the
                                      // target has no buffer (§5.2)
  type,                               // see §7.2
  nick, text, kind,                   // kind = raw IRC command; see the ⚠ below
  self,                               // you sent it (any of your clients)
  userhost, alt, mirrored, dm,
  sentTo?,                            // { target, text }: a notice of yours kept in :server: (§9.1)
  statusmsg?,                         // '@', '+', …: sent to that rank of the channel and up (§7.2)
  private?,                           // true: sent to the user alone and filed in the channel it
                                      // names (IRCv3 +channel-context). On a message, action or
                                      // notice. Mark it as visible only to the user; the server
                                      // refuses a reply or a reaction to it, so offer neither.
  matched, matchedRuleId,             // highlight decoration
  fromIgnored, notifyAlways, notify,
  msgid?,                             // IRCv3 server message id, when supplied
  tags?,                              // IRCv3 vendor and relay tags (see below)
  relay?,                             // { bot, nick, source }: an IRCv3 RELAYMSG line (see below)
  replay?,                            // true on a line fetched after the fact (§9.3)
  bookmarked?,                        // true when you've saved this line
  reactions?,                         // IRCv3 reactions standing on this line
  replyTo?,                           // IRCv3 reply: the line this one answers
  redaction?,                         // the line was deleted; text is null (its words: redaction.text)
  fish?,                              // true: arrived FiSH-encrypted; `text` is what it said (§9.9)
  fishPlain?,                         // true: in the clear, in a buffer that has a FiSH key
  fishFailed? }                       // true: FiSH-encrypted and unreadable; `text` is the raw line
```

plus type-specific extras (`newNick`, `kicked`, `modes`, `members`, …).
**Ephemeral** event types (§7.2) carry no `id`.

`tags`, on messages, actions and notices, is a map of the line's
[IRCv3](https://ircv3.net/specs/extensions/message-tags) vendor tags
(`+bridge.example/avatar`, `bridge.example/class`) and `relaymsg` /
`draft/relaymsg`, kept only while the user has `chat.message_tags` on (off by
default). Keys are lowercased and keep their `+`; values are unescaped, `""` for
a tag without one. Absent when the line has none. Untrusted: anyone can set a
`+` tag on their own line.

`relay`, on messages and actions, marks a line a bridge sent with IRCv3
`draft/relaymsg`: the network delivers it from a relayed nick (`alice/web`) and
names the bot in a tag. `nick` stays as sent; `relay.nick` (`alice`) and
`relay.source` (`web`) are that nick split at the network's first reserved
separator, and `relay.bot` is the bridge. Draw it as a marked relay bot's line
is drawn, with `relay.nick` as the author, and no mark is needed. Kept whatever
`chat.message_tags` says. Absent on every other line. A reply's
`replyTo.parent` carries the answered line's `relay` the same way. A relayed
name is never the user, whatever nick it spells, and offers no relay mark.

**`time` is IRCv3 server-time** where the network offers it (the `@time=` tag),
receive time otherwise. Far-future stamps (> ~2 min ahead) fall back to receive
time. Rows persisted before this existed carry receive time. Because a bouncer
upstream can replay old messages live, and a line fetched after the fact
(`replay`) is stored after lines it precedes, `time` is **not** guaranteed
monotonic with respect to `id`. Page and dedupe by `id`, always (§9.3); show
rows by `time`, with `id` as the tiebreak, which is where a filled gap's lines
belong: the web client orders what it holds that way, and the apps follow.

**`replay: true`** marks a line Lurker fetched after the fact rather than heard
live: a gap filled from the network's history after a reconnect (IRCv3
`draft/chathistory`), or a bouncer's playback at attach. It is a real row — it
counts as unread, it carries its original `time` — and `notify` is always
`false` on it, so nothing toasts or pushes for history. Only the live frame
carries the flag; a history fetch does not.

**`msgid`** is the server-assigned IRCv3 message id (`message-tags` networks;
own sends learn theirs via `echo-message`). Absent — not null — on rows from
untagged networks and on optimistic self echoes. It is what a reaction replies
to: a row without one can't be reacted to.

**`bookmarked`** is `true` when the account reading the row has saved it, and
**absent — not `false`** otherwise, so unsaved rows (nearly all of them) cost
nothing on the wire. There is no bookmark snapshot in the connect burst: keep a
`Set` of the ids you've seen carrying this flag, add/remove on `bookmark-updated`,
and treat "not in the Set" as unsaved. That bounds the state you hold by what
you've loaded rather than by everything the account has ever saved. Full rows for
the saved-messages list come from `GET /api/bookmarks`, which is paginated.

**`reactions`** lists the IRCv3 reactions (`+draft/react`) standing on the row,
oldest first, as `[{ nick, value, self }]` — `self` is yours. Absent, not `[]`,
when there are none. Like `bookmarked`, keep a map of what you've seen: a row
that arrives is authoritative for itself (no `reactions` means none stand now),
and a `reaction` frame (§7.1) adds or removes one live. A `value` is an emoji or
short text (at most 64 grapheme clusters); group by `value` to render.

**`replyTo`** marks an IRCv3 reply (`+reply` / `+draft/reply`) as
`{ msgid, parent }`, where `parent` is the line it answers, found by `msgid` in
the same buffer: `{ id, nick, type, text, userhost, self }`, `text` clipped to
300 characters with formatting codes intact, `self` true when it's your line.
`parent.id` is the jump target. `parent` is `null` when no line we hold carries
that msgid — retention took it, it predates your history, it was a reaction, or
its author was ignored when it arrived — so show the reply without its context.
Absent on a line that isn't a reply. Rows from search, highlights, bookmarks and
the activity feed's highlight items carry it too, resolved the same way. A
reaction item in the activity feed isn't a message row and carries none, even
when the line reacted to is itself a reply: its `text` is that line's own text,
with no quote. A reply to one of your own lines, from someone else, is a
highlight and carries `replyToSelf: true` (absent otherwise) with
`matched: true`. Tint and count it from that stamp rather than from
`parent.self`: the parent can be gone, or stored after the reply, while the
stamp is what the server's counts and feeds read. Send one with `replyTo` on
`send`/`action` (§6).

**Roots.** `replyTo.root` is the msgid of the line at the top of the chain of
replies: the parent's own root, or the parent itself when it has none — held or
not. (Absent on rows stored before roots were tracked.) Each reply's
`replyTo.msgid` links the tree. The experimental reply threads built on it
(the `chat.threads` setting, a line's `thread` counts, the `thread`, `threads`
and `thread-read` verbs and the `threads-changed` frame) were removed in 2.9.0:
nothing sends `threads-changed` or a `thread` count, `thread` and `threads`
are answered empty (`root: null, replies: []`; `threads: []`) and `thread-read`
is dropped. Don't send them from a new client.

**A deleted line** (`draft/message-redaction`, #1013) keeps its row, author and
time, with `text: null` and **`redaction: { by, reason?, time, text? }`**: who
sent the REDACT (the author, or an op), the reason if one came (never a default
one), when, and what the line said (#1593). `redaction.text` is absent on a line
deleted before the server kept the words, and on one that had none. Show it only
when the user asks to see it (the web app puts a chevron after the placeholder
and draws the words under it, dimmed), never as a line still standing: no
previews, no reactions, no reply or quote. A deletion only reaches people on a
client that honours it, so everyone else in the channel still has the line. Draw a placeholder where the words were — "message deleted",
naming `by` when it isn't the author, and the reason — and offer nothing that
needs the words: no react, reply, quote or copy; the link and the bookmark still
point at the row. Its reactions came down with it (the server tombstoned them,
and no `reactions` ride a deleted row). The same rows out of the timeline
(search, bookmarks, activity) carry `redaction` too, and a reply's
`replyTo.parent` of a deleted line has `text: ''` and `redacted: true` — quote
it as deleted, not as unavailable; a quote never carries the kept words, and
search never matches them. A line deleted while you hold it arrives as a
`message-redacted` frame (§7.1); patch the row from that rather than refetching.
Absent — not `null` — on every other line, like `bookmarked`.

**Knowing a draft was saved.** A `draft-set` or `draft-clear` that carries a
`clientId` is answered with `{kind:'send-result', clientId, ok}` (since 2.7;
`ok: false` when it names no buffer of yours). Hold your local text as unsaved
until that arrives: a write sent into a socket that had already died is never
answered, and the `draft-snapshot` after the reconnect still has the older
text. Keep yours over the snapshot's for such a buffer, and send it again.

**A draft delivered late.** Every draft has a revision: `rev` on each
`draft-snapshot` entry, on `draft-updated`, and as `data.rev` on the answer to
your own write. Send the one you last had as `base` on `draft-set` /
`draft-clear` (and on each `POST /api/drafts/flush` entry), with `age`: how many
milliseconds ago the text was typed, by your own clock. If `base` is current
the write stands. If it is behind, someone else has written since, and the
write is refused with `error: 'stale'` when theirs was typed later; a
`draft-updated` with the draft that stands follows, to replace yours. That is
what keeps a device that was offline from bringing back a draft another device
changed or sent. Send one write per buffer at a time, so the next carries the
`rev` the last was given. A write with neither field always stands. Revisions
are only comparable for equality, and reset when the server restarts.

**A draft's reply.** The reply a composer is writing is part of its draft, so it
follows the user to another device and survives a reload. `draft-set` takes
`reply: { messageId, addressed }` — the line it answers, and whether your Reply
put `nick: ` into `body` (cancelling should then take that back out). Send
`reply: null` to clear it; a `draft-set` with no `reply` key leaves the stored
one as it is, so a client that doesn't know about replies can still edit the
text — except that one emptying `body` clears the whole draft, as a send does.
A reply with an empty `body` is a draft. `draft-snapshot` entries and
`draft-updated` carry `reply` back as `{ messageId, addressed, parent }` with
`parent` shaped as above, or `null` — also when the line is gone or no longer
one a reply can name, in which case the text stays. An up-arrow history entry
keeps the reply it was sent with the same way: `input-history-add` takes the
same `reply`, `input-history-added` carries it resolved, and frames with
`inputHistory` add `inputHistoryReplies` beside it, index for index, only when
some entry has one.

**`notify` is the server's delivery decision — the one flag to gate a live
alert (toast, sound, native buzz) on.** It is the union of the content signals
(`matched`, `dm`, `notifyAlways`) with the user's ignore/mute verdict **already
applied**. A **NONOTIFY** rule — a muted channel, network, DM, or sender (§6
`add-ignore`) — forces `notify:false` while the message is still delivered and
still counts toward unread; only the alert is suppressed. A hide-level ignore
also forces `notify:false`, but that message is _additionally_ excluded from
unread/highlight counts server-side (the `from_ignored` stamp) and hidden by
your render filter — so don't count it. So a muted-channel highlight arrives as
`matched:true, notify:false` — style it as a highlight in history, but do
**not** raise a notification for it. **Do not re-implement ignore
matching client-side for this decision** — the server owns it (it must: push
fires when no client is attached, so the veto can't live only in a client).
The raw signals stay on the wire beside `notify` so you can still pick the
toast kind / sound per signal type. Note a **NOHIGHLIGHT** rule is display-only
(it clears `matched`, not `notify`), so a de-highlighted DM still notifies —
`notify` and the client-applied render/hide filter (from the snapshot's
`globalIgnores` / `ignoredMasks`) are two different jobs: the server pre-resolves
the _notify_ verdict into this flag; you apply the _hide_ verdict yourself.

> ⚠ **Live-frame `kind` clobber.** When an event arrives live it is wrapped as
> `{...event, kind:'irc'}` — the event's own `kind` field is overwritten by the
> envelope discriminator. The raw-IRC-command `kind` (`privmsg`, `action`,
> `notice`, …) survives only inside `backlog`/`history` `events[]`. Dispatch on
> `type`, never on an event's `kind`.

### 5.4 Read state

Server-authoritative, per buffer:
`{networkId, target, bufferId, lastReadId, unread, highlights, highlightsCapped}` —
broadcast to **all** the user's sockets after every countable event and every
mark-read. Never count unread locally (§9.4).

**`unread` is the whole count, however large.** Older servers stopped
counting at 1000, so `1000` there meant "1000 or more"; render the number so it
fits (`1.2k`), don't cap it. One exception that needs no handling: when the
server has to count a long unread range from scratch (the first time such a
buffer is asked about, or after a mark-read into the middle of one), it does so
in the background and reports at most 1000 until it is done, then sends
`read-state` again with the whole number. So `unread` can drop to 1000 and come
back up with no new lines; don't read a rise as activity.

**A DM's `highlights` equals its `unread`** — every DM line is a mention of
you — **unless a whole-buffer NOUNREAD rule covers it** (the notification
menu's Muted rung on that DM, or on its network; §6 `add-ignore`). A muted DM
then counts like a channel: only real highlight-rule matches. Render a muted
buffer as highlights-only, DM or channel alike, and the right badge falls out.
Because this half of the count reads the live rule set, the server re-serves
`read-state` for every DM when a rule of that shape is added or removed (or
lapses), and for a DM behind every `buffer-renamed`, merged or not; a channel's
counts read insert-time stamps and get no frame.

---

## 6. Client → server verbs

**Addressing a buffer by id:** every verb below that operates on an existing
buffer also accepts an optional `bufferId` (number). When present and valid it
WINS over `networkId`/`target`, which may then be omitted; an id that doesn't
resolve to one of your buffers drops the verb — the same outcome as an unknown
name. `reorder-pins` takes `bufferIds:[…]` as the id-form alternative to
`targets`; `reorder-favorites` is id-form ONLY (favorites span networks, so
bare names can't address them — and every client holds the ids from
`favorites-changed`). Verbs that address IRC _entities_ rather than buffers (`send`,
`action`, `notice`, `join`, `part`, `typing`, `e2e`, `ctcp`) stay name-only —
the name is what goes on the IRC wire. `open-buffer`'s id form addresses an
existing row only; minting a new DM or JOINing a channel is inherently
name-first.

All messages are `{type:'<verb>', …}`. Any message carrying a `networkId` for a
network you don't own gets `{kind:'error', text:'unknown network'}`. Unknown
verbs are non-fatal (§2). Verbs marked ⏸ are rejected when the account is
paused. Dispatch: `handleClientMessage`, `wsHub.ts:2031`.

**Request/reply correlation.** There is no envelope-level request id. The verbs
that answer you carry a per-verb correlation field instead, which you generate
and the server echoes back (verbatim, with one length caveat noted below):

| Verb(s)                      | Field           | Echoed on         | Discipline                                                           |
| ---------------------------- | --------------- | ----------------- | -------------------------------------------------------------------- |
| `send` / `action` / `notice` | `clientId`      | `send-result`     | Optional. Omit it and you get no ack (the `irc` echo still arrives)  |
| `history`                    | `token`         | `history`         | Keep it monotonic and **drop replies whose token you've superseded** |
| `POST /api/uploads` (REST)   | `progressToken` | `upload-progress` | **Must be ≤64 chars** — see below; the only cross-transport one      |

> ⚠ `progressToken` is **truncated, not rejected**, at 64 characters
> (`routes/uploads.ts:250`). Send a longer one and the upload succeeds while
> every `upload-progress` frame carries the truncated token, matching nothing
> you're waiting on — so progress silently never appears and no error is raised
> anywhere. Keep yours short (a UUID is 36).

Three names for one concept is a historical accident, not a pattern to extend.
Nothing else is correlated: every other verb either replies with a frame whose
`(networkId, target)` identifies it unambiguously, or doesn't reply at all.
Match on those keys rather than inventing your own correlation. Frames
that describe one buffer also carry `bufferId`; matching on it is equivalent
and rename-proof.

### Sending ⏸

| `type`             | Fields                                                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send`             | `networkId, target, text, clientId?, idempotencyKey?, replyTo?, markup?` | PRIVMSG. Ack via `send-result` iff `clientId` present. `replyTo` is the `id` of a stored line in the same buffer this answers: the first line out carries `+reply`/`+draft/reply` with its msgid. Ignored — the text still goes, as a plain line — when that line has no msgid, is in another buffer, or the network can't carry the tags. `markup` (2.9.0): see **Typed markup** below                                                                                                                                           |
| `action`           | `networkId, target, text, clientId?, idempotencyKey?, replyTo?, markup?` | CTCP ACTION (`/me`). `replyTo` as for `send`. `markup` as for `send`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `notice`           | `networkId, target, text, clientId?, idempotencyKey?, markup?`           | NOTICE. `markup` as for `send`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `raw`              | `networkId, line, issuingTarget?, profile?`                              | Raw IRC line — the escape hatch for `/mode`, `/kick`, `/whois`, unknown commands. `issuingTarget` (2.7.0) is the buffer the user typed it in: an error that names no channel or nick is then also said there (§7.3). Send it for anything typed or tapped in a buffer. `profile` (2.8.0): see §7.5                                                                                                                                                                                                                                |
| `ctcp`             | `networkId, target, ctcpType, args, issuingTarget`                       | CTCP request (`/ping`, `/version` at a user)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `fish` ⏸           | `networkId, action, target, key?, issuingTarget?` (2.9.0)                | FiSH keys (§9.9). `action`: `setkey` (with `key`), `delkey`, `showkey`, `keyx`. `target` is the channel or nick the key is for; the answer is an `e2e` status line in `issuingTarget` (default `target`). `showkey` answers the asking socket alone                                                                                                                                                                                                                                                                               |
| `flush-send-queue` | `networkId, clientId?`                                                   | `/flushq`: drops the user's chat messages (messages, notices, `/me`) still waiting in that network's send queue, leaving raw lines, CTCP and XDCC requests and Lurker's own lines, so the `send-queue` count need not reach 0. Each dropped message arrives as an `error` line in its buffer, `not sent (send queue cleared): <text>`. The ACK's `data` is `{ ok, dropped }`, how many messages went                                                                                                                              |
| `save-login`       | `networkId, issuingTarget?`                                              | `/save` (2.8.0): after the user gives NickServ a password by hand (`IDENTIFY`, `REGISTER`) and the network confirms the login (900, or an `ACCOUNT` for our own nick), the server offers it as a `notice` from `lurker` where they typed. Only on a network that advertises SASL, which is what logs in with it. This frame writes the offered login to the network (`sasl_account`, `sasl_password`) and says so in `issuingTarget`; with nothing on offer it answers there with an `error` line. The offer ends with the socket |
| `react`            | `messageId, value, remove?`                                              | IRCv3 reaction (`+draft/react`, or `+draft/unreact` with `remove: true`) on one of your stored lines. Only a `message`/`action` with a `msgid`, in a channel or DM, per `canAddReaction` / `canRemoveReaction` (§5.1). Nothing is echoed here — the network's echo arrives as a `reaction` frame, and a refusal is silence, so never render a reaction optimistically                                                                                                                                                             |
| `redact`           | `messageId, reason?`                                                     | Ask the network to delete one stored line (`draft/message-redaction`): yours, or anyone's where you hold channel status — the network decides, so send and wait. Per `canRedact` (§5.1). Nothing is echoed here: the network's own `REDACT` comes back as a `message-redacted` frame, and a refusal as an `error` line in that buffer ("Couldn't delete the message: …"). Never render a deletion optimistically. The reason is sent as given (trimmed, at most 400 chars)                                                        |

**Typed markup (2.9.0).** `markup` on `send`, `action` or `notice` asks the
server to read markup the user typed in `text` and send it as IRC formatting
codes. Each level includes the one before:

| `markup`   | Read in `text`                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `spoiler`  | `\|\|hidden\|\|` (grey on grey, `\x0314,14`); a backslash in front of the pipes keeps them text |
| `markdown` | also `*italic*` `_italic_` `**bold**` `__underline__` `~~strike~~` `` `monospace` ``            |
| `all`      | also `$b` `$i` `$u` `$s` `$m` toggles, `$r` reset, `$c4` `$c4,9` `$cred` `$c` colour            |

Without the field, or with a value the server does not know, `text` goes out
exactly as sent, which is what a server before 2.9.0 does with every send. So
check `features.markup` in `GET /api/config` first: where it is missing, hide
`||spoiler||` yourself as before and send no `markup`, or the server sends the
secret in the clear. Where it is on, send the text as typed and do not rewrite
it first. Send `spoiler`
for an ordinary message, the user's `input.auto_format` setting (`markdown` or
`all`) when it is not `off`, `all` for `/format` and `spoiler` for `/plain`.
The server leaves URLs, quoted lines (`> …`) and the nicks in the channel
unread, and never rewrites a message to a services nick (NickServ and its kind).
The echo that comes back carries the codes. To measure what a line will come
to before sending (a split estimate), the parser is `shared/formatMarkup.ts`.

**Ack contract:** include a client-generated `clientId` on `send`/`action`/
`notice` and the server replies `{kind:'send-result', clientId, ok, error?}`.
`get-mode-list`, `set-channel-modes`, `set-topic` (§ Channels & buffers) and
`flush-send-queue` answer on the same frame with a `data` field carrying their
result; for
`set-topic`, `not-connected` means the TOPIC never went out.
This confirms acceptance only — the message itself comes back as a normal `irc`
echo with `self:true` and its real id (§9.3). The web client times acks out
after 8 s (client policy).

**Sending a line again: `idempotencyKey` (2.10.0).** A `send`/`action`/`notice`
may carry an `idempotencyKey`, a string of up to 128 characters that is unique
to the line (a UUID). One this user has already had answered `ok:true` is
answered `ok:true` again and the line is not sent. So a client that lost its
socket before the ack, and cannot tell whether the line went, sends the same
frame again on its next socket under the same key. A refusal is not
remembered: the key may be tried again. Not the `clientId`, which only has to
be unique on its socket and is never compared. The server keeps keys in memory
for 24 h (the newest 5000 a user), and a restart forgets them, so against a
server older than 2.10.0, or one restarted in the gap, a resend can post the
line twice. A line sent with a key is also announced as `send-pending` whether
or not it waits, with the key as `pending.key`, so the client that drew it at
the keypress can hand its row to the server's, which ends as the line's own
row lands. The web client shows every line from the keypress as a pending row;
holds those typed while its socket is down, or sent into one lost before the
ack, and sends them when the socket has its snapshot and the line's network is
connected: in order, each after the last was answered; and keeps a refused line
as a row to send again or drop. A `get-mode-list` answer waits on the IRC server, whose
reply timeout is 30 s, so give that ack longer. On networks that ACK `echo-message` upstream, that
`self:true` frame arrives only after the IRC server reflects the send back (one
upstream round trip, carrying the real `msgid` + server `time`); elsewhere it
is emitted immediately from the server's optimistic local copy.

### Channels & buffers ⏸

| `type`              | Fields                                                               | Notes                                                                                                                                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `join`              | `networkId, channel, key?`                                           | Request only — the buffer appears on `channel-joined` (§9.1). Without `key`, the channel's stored key is sent if the server has one                                                                                                                                                               |
| `part`              | `networkId, channel, reason?`                                        | Buffer survives, parted                                                                                                                                                                                                                                                                           |
| `open-buffer`       | `networkId, target, countBy?`                                        | **Write.** Reopen/create: replies `backlog` + `buffer-opened`, announces a shell + `buffer-opened` to the user's other devices; JOINs if an unjoined channel; mints an empty DM row for a bare nick                                                                                               |
| `names`             | `networkId, target` (or `bufferId`)                                  | Read. The channel's member list from server state as a `names` frame (§8 "Member lists"); no IRC traffic; no answer for a channel the connection is not in                                                                                                                                        |
| `close-buffer`      | `networkId, target, reason?`                                         | Closes (PARTs a joined channel, untracks a DM peer, ends a `=nick` DCC chat). `:server:` refuses                                                                                                                                                                                                  |
| `get-mode-list`     | `networkId, channel, letter, clientId`                               | Fetches a list mode (`b`, `e`, `I`, or `q` where it's a list) from the server. The `send-result` comes once the list is in, with the MCP verb's result as `data`: `{ entries: [{ mask, setBy, setAt }] }`, or `error: 'refused'` plus `numeric`/`text`. The replies never reach the server buffer |
| `set-topic`         | `networkId, channel, topic, clientId?`                               | The `set_topic` verb: `TOPIC #chan :topic` (an empty string clears). Unlike a `raw` TOPIC, the ACK says `not-connected` when the network is down                                                                                                                                                  |
| `set-channel-modes` | `networkId, channel, changes: [{ sign, letter, param? }], clientId?` | Validated against `modeSpec` (§5.1) and sent as the fewest MODE lines `maxModes` allows; `data.lines` says how many. A bare `-k` takes the stored key. The server's refusal (482, 467, 478) arrives as the channel's `error` row, not on the ack                                                  |

Every verb in this section is rejected while an account is paused — they are all
writes. **Hydration is not in this section for that reason:** it's
`{type:'history', mode:'latest'}` (§4.3, §8), which is a read and stays
available. A client that hydrates through `open-buffer` can't show a paused user
anything at all.

### View state (persisted server-side, fanned out to your other devices)

| `type`                                  | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mark-read`                             | `networkId, target, messageId` (or `bufferId, messageId`) — MAX-clamped server-side, idempotent. System buffer: `networkId: null, target: ':system:'` (send an explicit null, don't omit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `mark-all-read`                         | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `clear-buffer` / `unclear-buffer`       | `networkId, target` (or `bufferId`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pin-buffer` / `unpin-buffer`           | `networkId, target` (or `bufferId`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `reorder-pins`                          | `networkId, targets:[…]` (or `networkId, bufferIds:[…]`). Same subset semantics as `reorder-favorites`: unmentioned pins keep their relative order after the supplied ones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `favorite-buffer` / `unfavorite-buffer` | `networkId, target` (or `bufferId`). One flag for both UX labels: channels surface as "Favorites", DMs as "Friends". Server/system pseudo-buffers and CLOSED buffers are refused. Closing a buffer implies unfavorite; favoriting implies unpin (one placement per buffer — a `pins-changed` follows when a pin was dropped)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `reorder-favorites`                     | `bufferIds:[…]` (id-form only, global order). May be a subset — unmentioned favorites keep their relative order after the supplied ones, so a kind-filtered section reorders independently. A stale/foreign id ⇒ no write; either way the server echoes the authoritative `favorites-changed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `set-nicklist-collapsed`                | `networkId, target, collapsed` (or `bufferId, collapsed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `create-category`                       | `name`. Makes a custom category (2.9.0), last in the list. The name is trimmed, its runs of whitespace made one space, and cut at 64 characters; an empty name, or one the user already has (compared without case), makes nothing. With a buffer named too (`networkId, target`, or `bufferId`), the new category takes it, as `set-buffer-category` would. Like every category command, answered with `categories-changed` to every socket, refused or not: that frame is the only reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `rename-category`                       | `id, name`. The same rules as `create-category`; a category may take its own name in another case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `delete-category`                       | `id`. Its buffers go back under their networks; none is closed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `reorder-categories`                    | `ids:[…]`, every one of the user's categories exactly once, in the new order. Any other set ⇒ no write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `set-category-collapsed`                | `id, collapsed` (a boolean; a frame without it is ignored). Whether the sidebar folds this category down to its header, as `set-network-collapsed` does a network                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `set-section-collapsed`                 | `section` (`'friends'` or `'favorites'`), `collapsed` (a boolean; a frame without it is ignored). Whether the sidebar folds that built-in section, as a category folds. Answered with `categories-changed` to every socket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `set-buffer-category`                   | `networkId, target` (or `bufferId`), `categoryId`. Files the buffer last in that category, moving it out of any other; `categoryId:null` takes it out of the one it is in. A buffer is in at most one category. Server/system pseudo-buffers and CLOSED buffers are refused. One placement per buffer: filing implies unfavorite and unpin (a `favorites-changed` / `pins-changed` follows when one was dropped), and `favorite-buffer` and `pin-buffer` take the buffer out of its category. Closing a buffer does too                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `reorder-category-buffers`              | `categoryId, bufferIds:[…]`, every buffer in that category exactly once, in the new order. Any other set ⇒ no write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `set-buffer-number`                     | `bufferId` (or `networkId, target`), `number` (2.10.0). Gives the buffer that number, for `/go <n>` and the quick switcher: a whole number from 0 to 999999999. A number another buffer holds moves to this one, and the buffer's earlier number is freed. `number:null` takes the buffer's number away. Any open buffer takes one, a server console and the system buffer included; a CLOSED buffer is refused, and closing a buffer gives its number up. Answered with `buffer-numbers-changed` to every socket, even when nothing changed. Sent with a `clientId`, the asker also gets a `send-result`: `ok:true, data:{number, had, takenFrom}`, where `had` is the number the buffer had before (or null) and `takenFrom` the `bufferId` the number moved from (or null, and absent when clearing); or `ok:false` with `error` `unknown-buffer`, `invalid-number` or `buffer-closed`. Send every request, whatever the last list said: an earlier change may still be on its way |
| `set-network-collapsed`                 | `networkId, collapsed` (a boolean; a frame without it is ignored). Whether the sidebar folds this network down to its header. View state only; echoed to every socket as `network-collapsed-changed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `set-network-hide-muted`                | `networkId, hideMuted`. Whether the sidebar leaves this network's muted channels and DMs out. View state only; echoed to every socket as `network-hide-muted-changed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `set-channel-notify-always`             | `networkId, target, notifyAlways` (or `bufferId, notifyAlways`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `set-buffer-retention`                  | `networkId, target, maxLines` (or `bufferId, maxLines`). Per-buffer override of `data.retention.lines`: a number sets it (`0` = explicitly unlimited, otherwise ≥ the registry floor), `null` clears back to inherit. Channels and DMs only; an invalid value or a server pseudo-buffer is silently refused. A `buffer-retention-changed` fans out on success. Read the effective picture from `GET /api/retention/buffer`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `draft-set` / `draft-clear`             | `networkId, target, body?, reply?` (or `bufferId, body?, reply?`) — see §A draft's reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `input-history-add`                     | `networkId, target, text, reply?` (or `bufferId, text, reply?`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `set-bookmark` / `unset-bookmark`       | `messageId`. Saving is a silent no-op for a message you don't own, and for system-buffer lines (`networkId:null`) which have no owning network — no `bookmark-updated` follows, so don't render a toggle optimistically                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `set-nick-note`                         | `networkId, nick, note`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `set-nick-metadata`                     | `networkId, nick, key, value` (`null` hides) or `networkId, nick, key, reset: true`; see `nickMetadata` in §5.1 (#1449)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `set-relay-bot`                         | `networkId, nick, marked, pattern, source?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `add-ignore` / `remove-ignore`          | `networkId` (null = global), `rule`/`mask` / `id`/`mask`. `rule` = `{mask (null or '*' = anyone), channels?, pattern?, patternKind: substr\|full\|regex, levels? (default ALL), isExcept?, expiresAt?}` (`ignoreRuleInput.ts`). Channel/network **muting** is expressed here — a rule with no mask scoped to a channel — not via a dedicated verb                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Presence & status

| `type`              | Fields                                        | Notes                                                                                                                                                |
| ------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `presence`          | `visible: bool`                               | **Per-socket, resets to `false` on every new socket** — re-assert on connect (§9.5)                                                                  |
| `typing` ⏸          | `networkId, target, state`                    | Sends `+typing` TAGMSG                                                                                                                               |
| `away` ⏸ / `back` ⏸ | `message` / —, plus optional `networkId, all` | The network named, or every network when `all` is true, `networkId` is absent, or the `away.all_networks` setting is on and `all` isn't false (#994) |
| `probe-presence` ⏸  | `networkId, nick`                             | Silent WHOIS; answer arrives as a `peer-presence` event                                                                                              |

### Sync & fetch

| `type`            | Fields                                                                                                                | Reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`        | —                                                                                                                     | Re-runs the snapshot burst as a gap-fill (§4.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ping`            | —                                                                                                                     | `{kind:'pong'}`, to this socket alone. The cheapest request with a guaranteed reply: send it on a return to the foreground to learn whether the socket is still there, and treat no inbound frame at all within ~10 s as a dead socket. The web client also sends one every 15 s while its page is on screen, and with every request that carries a `clientId`: a browser tells a page nothing when a change of network kills the link under it (#1801). Not the WS-level heartbeat (§4.2), which the page cannot see. Since 2.8.1: an older server answers `{kind:'error'}` (unknown message type), which is a frame all the same |
| `history`         | `networkId, target, mode: before\|after\|around\|latest, limit (1–500), token?, countBy?, before?/afterId?/anchorId?` | `{kind:'history'}` (§8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sync-reactions`  | `messageIds:[…]` (≤5000)                                                                                              | Re-read the reactions on lines you already hold, after a resume: a `reaction` frame only reaches a connected socket, and `?since` ships only new rows. Answered to this socket as `reactions-sync`                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `list-channels` ⏸ | `networkId`                                                                                                           | Kicks off `/LIST`; progress via `chanlist-state`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `chanlist-search` | `networkId, query, sortBy, sortDir, offset, limit`                                                                    | `{kind:'chanlist-result'}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### E2E (RPE2E): removed in 2.9.0

RPE2E, the per-channel `/e2e` encryption, was removed in 2.9.0; FiSH (§9.9) is
the encryption Lurker has. The server still accepts the three verbs so an older
client gets an answer and not silence: `e2e` (`networkId, target, args`) is
answered with a `type:'e2e'` status line saying it is gone, and `e2e-export` /
`e2e-import` with `{kind:'e2eExport'|'e2eImport', ok:false, reason}`. Don't
send them from a new client. Lines RPE2E decrypted before the removal are
ordinary stored rows and still carry `e2e: true`.

---

## 7. Server → client frames

### 7.1 Frame kinds

| `kind`                                                                                                                                                     | Payload                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | When                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`                                                                                                                                                 | `protocolVersion, maxUploadBytes, maxStaticImageDimension, maxChunkedUploadBytes, uploadChunkBytes, uploadCeilingBytes, jitsiUrl, networks[], globalIgnores[], settings, themes[], cursor?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Connect burst / gap-fill                                                                                                                                                                                                                                                                                   |
| `pong`                                                                                                                                                     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The answer to `ping`                                                                                                                                                                                                                                                                                       |
| `draft-snapshot`                                                                                                                                           | `drafts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Connect burst                                                                                                                                                                                                                                                                                              |
| `backlog-complete`                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Last frame of the burst; absence is proof (§4.3)                                                                                                                                                                                                                                                           |
| `backlog`                                                                                                                                                  | `networkId, target, bufferId, events[], mode, reset?, hasMoreOlder, joined, lastReadId, unread, highlights, highlightsCapped, clearedBeforeId, clearedAt, speakers?, inputHistory?, inputHistoryReplies?` — **`mode ∈ replace\|append\|shell` is how you merge it (§8); `reset` is legacy**                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Burst, `open-buffer` reply, resume gap                                                                                                                                                                                                                                                                     |
| `irc`                                                                                                                                                      | A decorated `MessageEvent` (§5.3) with `kind` clobbered to `'irc'`; carries `bufferId` (§5.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Every live IRC-side event                                                                                                                                                                                                                                                                                  |
| `history`                                                                                                                                                  | `networkId, target, bufferId, mode, token, events[], speakers, hasMoreOlder, hasMoreNewer, hasMore, before/afterId/anchorId/anchorMissing` (per mode)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Reply to `history`                                                                                                                                                                                                                                                                                         |
| `read-state`                                                                                                                                               | see §5.4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | After every countable event / mark-read                                                                                                                                                                                                                                                                    |
| `send-result`                                                                                                                                              | `clientId, ok, error?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Ack for `send`/`action`/`notice`                                                                                                                                                                                                                                                                           |
| `buffer-opened` / `buffer-closed` / `buffer-reopened`                                                                                                      | `networkId, target, bufferId?` (absent only on the ack for a channel still being JOINed — no row yet)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Buffer lifecycle (§9.1). `buffer-opened` is an ack to the socket that asked **and** a fan-out to the user's other devices — only focus on your own (§4.3)                                                                                                                                                  |
| `buffer-cleared`                                                                                                                                           | `networkId, target, bufferId, clearedBeforeId, clearedAt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `/clear` marker                                                                                                                                                                                                                                                                                            |
| `buffer-renamed`                                                                                                                                           | `networkId, from, to, bufferId, merged, mergedFromBufferId?` — see §9.7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | A buffer kept its id across a name event: DM follows a peer's NICK, a channel was renamed, a CASEMAPPING refold merged case-twins, or the user merged two buffers                                                                                                                                          |
| `pins-changed`                                                                                                                                             | `networkId, pinned[], pinnedIds[]` (parallel-indexed: `pinnedIds[i]` is `pinned[i]`'s buffer)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Authoritative pin order                                                                                                                                                                                                                                                                                    |
| `networks-changed`                                                                                                                                         | none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A saved network was added, edited or removed (2.8.0): by any client, or by `/save`. It goes to every client, the one that made the change included. Read `GET /api/networks` again                                                                                                                         |
| `favorites-changed`                                                                                                                                        | `favorites:[{networkId, target, bufferId}]` — the FULL global order; replace wholesale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Connect burst + authoritative favorites order                                                                                                                                                                                                                                                              |
| `categories-changed`                                                                                                                                       | `categories:[{id, name, collapsed, buffers:[{networkId, target, bufferId}]}]` (2.9.0): the user's custom categories in sidebar order, each with its buffers in order; replace wholesale. A category may be empty. Beside it, `sections:{friends:{collapsed}, favorites:{collapsed}}`: whether each built-in section is folded (absent ⇒ leave them as they are). `bufferId` is the identity and `target` a display hint, as in `favorites-changed`. A buffer listed here is drawn under its category INSTEAD of under its network. A folded category still lists a buffer that is unread, highlighted, or the one the user is in, as a folded network does                                                                                                | Connect burst + after every category command, and after a close, part, merge, pin or favorite that changed a category                                                                                                                                                                                      |
| `buffer-numbers-changed`                                                                                                                                   | `numbers:[{bufferId, number}]` (2.10.0): every numbered buffer of the user's, in number order; replace wholesale. One buffer per number and one number per buffer. An entry whose buffer you do not hold is not an error: skip it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Connect burst + after every `set-buffer-number`, and after a close, merge, network delete or forwarded channel (470) that changed a number                                                                                                                                                                 |
| `top-reactions-changed`                                                                                                                                    | `values:[string]` (2.10.0): the reactions the user has made most, most used first, at most 16; replace wholesale. For a picker's quick picks. Counted from the user's own reactions as the network echoes them, from any client; taking one back uncounts it. A value is whatever was sent, text included: show the ones that suit your row                                                                                                                                                                                                                                                                                                                                                                                                               | Connect burst + after a `reaction` of the user's own that changed the list                                                                                                                                                                                                                                 |
| `nicklist-collapsed-changed` / `channel-notify-changed`                                                                                                    | `networkId, target, bufferId, …`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | View-state sync                                                                                                                                                                                                                                                                                            |
| `network-collapsed-changed`                                                                                                                                | `networkId, collapsed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | View-state sync. The same value is `collapsed` on each network in the snapshot and from `GET /api/networks`. A folded network stays folded until unfolded by hand, and still lists the buffer the user is in and any with unread lines or a highlight (a muted one for a highlight only)                   |
| `network-hide-muted-changed`                                                                                                                               | `networkId, hideMuted`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | View-state sync. The same value is `hideMuted` on each network in the snapshot, and `hide_muted` on each from `GET /api/networks`. A client that honours it still lists a muted buffer that has a highlight, is pinned or favorited, or is the one the user is in                                          |
| `e2e-channels-changed`                                                                                                                                     | `networkId, channels`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Never sent since 2.9.0 (RPE2E was removed); ignore                                                                                                                                                                                                                                                         |
| `fish-targets-changed`                                                                                                                                     | `networkId, targets` (2.9.0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A network's whole `fishTargets` list again, after a key was set, removed, exchanged or moved with a rename; replace it (§9.9)                                                                                                                                                                              |
| `buffer-retention-changed`                                                                                                                                 | `networkId, target, bufferId, maxLines` (`null` = inherit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Reply/fan-out to `set-buffer-retention`; safe to ignore if you don't render retention state                                                                                                                                                                                                                |
| `reaction`                                                                                                                                                 | `networkId, bufferId, target, messageId, nick, value, self, remove, toSelf, time`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | A reaction was added (or, with `remove`, taken back) on the line `messageId`. `toSelf`: the line is yours, so it belongs in the activity feed. Patch it in if you hold that line; it never reopens a closed buffer                                                                                         |
| `message-redacted`                                                                                                                                         | `networkId, bufferId, target, messageId, by, reason?, self, time, text?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The line `messageId` was deleted (§5.3): set `text` to null and `redaction` to `{ by, reason?, time, text? }` on your copy (`text`: what it said, when kept), drop its reactions, and show the placeholder. `self`: it was your line. Patch it in if you hold it; never a reason to reopen a closed buffer |
| `reactions-sync`                                                                                                                                           | `messageIds, reactions: { "<id>": [{ nick, value, self }] }, redactions?: { "<id>": { by, reason?, time, text? } }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The answer to `sync-reactions`. Every id in `messageIds` is authoritative: one absent from `reactions` has none standing now. `redactions` names the lines among them deleted meanwhile (§5.3): apply each as a `message-redacted` frame                                                                   |
| `draft-updated` / `input-history-added` / `bookmark-updated` / `nick-note-updated` / `nick-metadata-updated` / `relay-bot-updated` / `ignore-list-updated` | various                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Multi-device view-state fan-out                                                                                                                                                                                                                                                                            |
| `settings`                                                                                                                                                 | `changes`, `resets?`, `jitsiUrl?` (when the admin changed the instance's Jitsi server — then `changes` is empty), `maxUploadBytes?` + `maxStaticImageDimension?` + `maxChunkedUploadBytes?` + `uploadChunkBytes?` + `uploadCeilingBytes?` (all five, only when the upload cap or image dimension was touched, or when the admin moved the instance ceiling — then `changes` is `{}` and every connected user gets the frame). `resets` names keys whose stored override was DELETED; each also appears in `changes` as `{key: registryDefault}` for older clients. Apply `changes` first, then delete `resets` keys — for a `themed` registry key the two differ: a default-valued entry in `changes` alone is a real override of the active theme preset | Server-side settings changed                                                                                                                                                                                                                                                                               |
| `scoped-settings`                                                                                                                                          | `networkId` or `bufferId` (one of them), `changes`, `resets?` (2.10.0). A value set or cleared for one network or one buffer. Set each key in `changes` for that network or buffer and drop each key in `resets`. Never sent as a `settings` frame                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | A scoped setting changed, here or on another device                                                                                                                                                                                                                                                        |
| `themes-changed`                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Saved theme presets changed (any device) — re-fetch `GET /api/themes`                                                                                                                                                                                                                                      |
| `avatar-sets-changed`                                                                                                                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Uploaded avatar tile sets changed (any device) — re-fetch `GET /api/avatar-sets` (#607)                                                                                                                                                                                                                    |
| `highlight-rules-changed`                                                                                                                                  | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Re-fetch highlight rules                                                                                                                                                                                                                                                                                   |
| `aliases-changed`                                                                                                                                          | — (command aliases changed; refetch `GET /api/aliases`, §9.8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `account-state`                                                                                                                                            | `paused: bool`, `restrictions?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Hosted pause/resume                                                                                                                                                                                                                                                                                        |
| `chanlist-state` / `chanlist-result`                                                                                                                       | `/LIST` cache meta / result page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Channel browser                                                                                                                                                                                                                                                                                            |
| `e2eExport` / `e2eImport`                                                                                                                                  | `ok:false, reason` since 2.9.0 (RPE2E was removed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Replies, this socket only                                                                                                                                                                                                                                                                                  |
| `dcc-transfer`                                                                                                                                             | full transfer row (snake_case)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | DCC state changes                                                                                                                                                                                                                                                                                          |
| `dcc-file`                                                                                                                                                 | `file` (a DCC file, as `GET /api/dcc/files` lists it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A received file is kept, or changes                                                                                                                                                                                                                                                                        |
| `dcc-file-deleted`                                                                                                                                         | `id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A kept DCC file was deleted                                                                                                                                                                                                                                                                                |
| `dcc-transfers-cleared`                                                                                                                                    | `ids`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | DCC transfers were cleared from the list; their files stay                                                                                                                                                                                                                                                 |
| `upload-progress`                                                                                                                                          | `token, phase, destination, percent`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | During REST upload (correlate via `progressToken`)                                                                                                                                                                                                                                                         |
| `upload-thumbnail`                                                                                                                                         | `uploadId, thumbnail_url`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | A video or audio upload got its poster thumbnail, after the upload answered                                                                                                                                                                                                                                |
| `export`                                                                                                                                                   | `job`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Export job progress                                                                                                                                                                                                                                                                                        |
| `log-export`                                                                                                                                               | `job`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Chat-log export progress (`job.kind` is `logs`; also `scope`, `scopeLabel`)                                                                                                                                                                                                                                |
| `error`                                                                                                                                                    | `text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Non-fatal; also the reply to unknown verbs                                                                                                                                                                                                                                                                 |

### 7.2 `irc` event types (the inner `type` field)

Also the `type` of rows inside `backlog`/`history` `events[]`. **P** = persisted
(has `id`, advances the cursor); **E** = ephemeral (no `id`).

| `type`                        | P/E | Extra fields / meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message`                     | P   | PRIVMSG (`kind:'privmsg'` in stored rows). `statusmsg?` on a `message`, `action` or `notice` sent to one rank of a channel and up (IRC STATUSMSG, `NOTICE @#chan`): the rank's symbol. `target` is the channel itself. The user's own line to `@#chan` is filed the same way; send it with `target:'@#chan'`                                                                                                                                                                                                                                                      |
| `action`                      | P   | `/me`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `notice`                      | P   | `mirrored:true` on the `:server:` copy of a notice to a closed DM under `chat.notice_buffer` `private`. `sentTo?` on a notice of the user's kept in `:server:` (§9.1)                                                                                                                                                                                                                                                                                                                                                                                             |
| `join`                        | P   | `account?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `part` / `quit`               | P   | `text` = reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `kick`                        | P   | `kicked`, `text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `nick`                        | P   | `newNick`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `own-nick`                    | E   | your nick changed — `nick` is the new one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `mode`                        | P   | `text`, `modes[]` — see §7.4 for the entry shape and `kind`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `usermode`                    | E   | your user modes, whole string                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `topic`                       | P   | a topic _change_ (renders as a line); `nick` + `time` are its setter and time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `channel-topic`               | E   | `topic, setBy, setAt` — 332/331/333: set state, render nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `channel-modes`               | E   | `modes` (full letter string), `modeParams`, `createdAt` — never the key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `mode-spec`                   | E   | `modeSpec` — the network's channel-mode vocabulary changed (§5.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `casemapping`                 | E   | `casemapping` — how the network folds names changed (§5.1); sent ahead of any `buffer-renamed` it causes                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `react-support`               | E   | the `canReact` family, `canReply` or `canRedact` changed (§5.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `line-budget`                 | E   | `userhostBytes` — the bytes ahead of your text on each line changed (§5.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `channel-joined`              | E   | **you** are in the channel — the materialization signal (§9.1). Carries `bufferId` (§5.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `channel-parted`              | E   | you left, were removed, or lost the connection — mark parted, keep history                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `join-error`                  | E   | join failed — `text`, `reason`; do **not** create a buffer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `names`                       | E   | `members[…]` — full nicklist replace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `member-update`               | E   | `member{…}` — single-nick patch (away/account/host changes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `user-metadata`               | E   | `nick, values{displayName?, avatarUrl?, pronouns?, homepage?, status?, color?, tz?} \| null` — a nick's whole IRCv3 metadata record, replace it; `null` forgets the nick. Records outlive nicks (#1246): a quit keeps one, a rename copies. `target` is the server pseudo-buffer; never create a buffer (#607)                                                                                                                                                                                                                                                    |
| `channel-metadata`            | E   | `values{displayName?, avatarUrl?}` — the channel's own record, whole (#607)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `invite`                      | E/P | you were invited (`channel`, `from`) / op-visibility variant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `callerid-blocked`            | E   | your caller ID (+g) discarded someone's message — `from`, `userhost?`; offer `ACCEPT <from>`, for their next one                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `state`                       | E   | network `state` + `nick` on connect — drive the connection indicator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `motd`                        | P   | MOTD **and all otherwise-unclassified server text** (§7.3); E, in a channel, for a `/topic` or mode-list answer                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `error`                       | P   | server error text; `unknownCommand?` for 421s; E, in the buffer a command was typed in, for an error it drew (§7.3)                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `system`                      | P\* | system-buffer line; severity in `level: info\|warn\|error`, not in `type`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `away-state`                  | E   | your own away state per network                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `peer-presence`               | E   | `nick, state ∈ online\|offline\|away\|back, stateAt, awayMessage, cameOnline`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `peer-account`                | E   | `nick, account` — an open DM's peer is logged in to services (a string), or no longer known to be (`null`); replaces that nick's `peerAccounts` entry (#646)                                                                                                                                                                                                                                                                                                                                                                                                      |
| `typing`                      | E   | `nick, state ∈ active\|paused\|done`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `lag`                         | E   | `lagMs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `send-queue`                  | E   | `waiting` — lines still to go out on the network, paced (#1149); every line, Lurker's own included, so not a count of the user's messages (show those from `send-pending`). 0 comes once the queue has stayed empty 2 s, so a one-line-at-a-time walk doesn't blink                                                                                                                                                                                                                                                                                               |
| `send-pending`                | E   | `pending{ id, target, kind ∈ privmsg\|action\|notice, text, at, key? }` — a message of the user's that the send queue is holding (#1326). **The frame's `target` is the server buffer**; `pending.target` names the buffer to show it in, as the user's own row, dimmed, after the stored rows (not under a detached slice). Sent only for a message that did not go at once, or one sent with an `idempotencyKey` (`key`, 2.10.0), which is announced either way; `text` is what its row will carry (a `/me` without its CTCP wrapping, a multiline batch whole) |
| `send-pending-done`           | E   | `pendingId, sent` — that message's wait is over: remove its pending row. On the server buffer, like `send-pending`. It comes after the row that says what became of it: the stored row or the server's echo when `sent` (within a few seconds of the line going, echo or not), an `error` line when not                                                                                                                                                                                                                                                           |
| `whois_result`                | E   | `whois{…}` — a WHOIS reply, **no `target`**. See §7.5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ctcp`                        | E   | CTCP request/reply status text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `dcc`                         | P   | what happened to a DCC transfer or the XDCC queue, in the peer's DM (`text`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `chghost`                     | P   | `newIdent, newHost` — render only; the nicklist patch rides `member-update`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `e2e`                         | E   | Encryption status (FiSH, §9.9), `level` + `text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `chanlist-start/progress/end` | E   | `/LIST` refresh progress                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

\*`system` rows persist in their own table with their own id sequence — see §4.4.

### 7.3 Where server text lands

Events of type `motd`, `error`, `e2e`, `ctcp` may arrive with **no `target`**.
Route them to that network's `:server:` buffer. `motd` is deliberately the
catch-all for all "server voice" text that has no better home — don't build a
taxonomy on top of it. `system` events (with `networkId:null`) belong to
`:system:`.

A `motd` can also arrive **ephemeral, in a channel**: no `id`, `target` a channel
you are in. That is the answer to a bare `/topic` (`TOPIC #chan`), as up to two
status lines (`Topic for #chan: …`, then `Set by alice · 2026-05-09 15:30:00-0500`
in the user's `system.timezone`), and the answer to a list the user asked for
with `/mode #chan +b` (#315): one line an entry for a ban, ban exception (`+e`),
invite exception (`+I`) or quiet (`+q`) list, `Ban: *!*@host · set by alice ·
2026-05-09 15:30:00-0500`, or a single `No bans are set on #chan.` when the list
is empty. Only the list the user typed for: the fetch behind a channel-settings
screen (`get_mode_list`) says nothing in the channel. Show these like any status
line in that buffer and keep nothing; the server buffer still gets the server's
own lines, stored.

An `error` can arrive **ephemeral** the same way, in any open buffer: no `id`,
`target` the buffer a command was typed in (#816, 2.7.0). It is a second copy of
an error the server buffer already has, for a refusal that names no channel or
nick to place it by: an unknown command (421), a malformed one (461), an
oper-only one (481). The server sends it only for a `raw` frame that carried
`issuingTarget`, and to every socket the user has, so a client gets these for
commands typed on another device whether or not it sends the field itself. Show
it like any error line in that buffer and keep nothing. An error said this way
has no stored `error` line in the server buffer, so a 421 said this way carries
no `unknownCommand` to raise a toast for.

⚠ `whois_result` also arrives with no `target` and is **not** one of these — it
is not server text and does not belong in a buffer. See §7.5.

### 7.4 `mode` events: the `modes[]` entry shape

A single MODE message carries a list of changes. `text` is the raw form
(`"+o-b alice *!*@host"`) for display; `modes[]` is the parsed list, and each
entry is:

```
{ mode: "+o",            // the signed token
  param?: "alice",       // the argument, when the mode takes one
  kind?: "prefix" | "list" | "chan" }
```

`kind` is the server's classification of the letter, and it is **the only
correct way to tell one kind of change from another**:

| `kind`   | meaning                                        | examples                 |
| -------- | ---------------------------------------------- | ------------------------ |
| `prefix` | a member's status changed; `param` is a nick   | `+o alice`, `-v bob`     |
| `list`   | a mask was added to / removed from a list mode | `+b *!*@host`, `-e mask` |
| `chan`   | a channel flag or parameter mode               | `+m`, `+k key`, `+l 50`  |

⚠ **Do not classify mode letters yourself.** It requires the network's ISUPPORT
`PREFIX` and `CHANMODES`, which is not in any client-facing frame, and the
obvious shortcut is wrong: a hardcoded `q a o h v` prefix set disagrees with
solanum, where `+q` is a _quiet_ (a list mode) whose mask is often a bare nick —
so `+q troll` looks exactly like an owner grant and is nothing of the sort. That
is a real bug we shipped once (lurker#486). The member-`modes` letters in §5.1
are a **display** ordering for sigils and are not a classification set; don't
reuse them here.

An entry with **no `kind`** was stored before the server stamped it. Treat
missing as "not `prefix`": show the row, and don't fold or filter it. There is
no backfill.

Clients use this to decide what counts as presence churn. Lurker's own rules, in
`shared/modes.ts`, are two, and both judge the whole message, since a row renders
as a single line and can't be half-hidden:

- **What the smart filter may hide** (`isChurnMode`): a mode row is churn only if
  **every** entry in it is `prefix` with a `param`. One ban or channel flag
  anywhere in the message and the whole row is shown.
- **What folds into a consolidated run** (`isFoldableMode`), and so is free under
  `countBy:'renderable'` (§8): the same, plus user-limit changes, an entry
  stamped `chan` whose letter is `l`. A limit bot moves `+l` on every join and
  part; the summary keeps the last value ("user limit set to 407"). Every other
  `chan` or `list` entry still makes the row stand alone.

### 7.5 `whois_result`: a WHOIS reply

```
{ kind: 'irc', type: 'whois_result', networkId, whois: { nick, ... } }
```

Ephemeral, and one of the few `irc` events with **no `target`** that is not
server text (`own-nick` is the other): it is about a person on a network, not
about a conversation, so it belongs to whatever screen asked rather than to a
buffer. A client that recognises events only below a target guard will drop it
silently — which iOS did, for its whole life, until lurker-ios#12.

Ask with the ordinary `raw` verb — `WHOIS <nick>`. There is no dedicated verb.
The network's raw numerics _also_ render into `:server:` through the default-show
`raw` path (§7.3), **unless the `raw` frame carries `profile: true`** (2.8.0): a
client that shows the whole reply itself asks that way, and the lines of that
WHOIS are kept out of `:server:`. Only an error (a 401) is still said there.
Send it only once the screen shows every field below, `other` included, and
only for `WHOIS <nick>`: one nick, no server argument. Anything else ignores it.

A `profile` WHOIS goes to the network as `WHOIS <nick> <nick>`, which asks the
nick's own server and so brings `idle` and `logon` for a user on another server.
The client still sends `WHOIS <nick>`. Where the network refuses that form (a
402 for a nick nobody has, a 263 where it is paced) or never answers it, the
server asks again in the plain form and says nothing of the refusal, so the client sees one
`whois_result` either way.

**The `whois` object is passed through from irc-framework verbatim**, which
aggregates RPL_WHOIS\* (311/312/317/319/330/…) and emits once at
RPL_ENDOFWHOIS. The server does not reshape it, so the field names are
irc-framework's:

| field                                          | meaning                                                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nick`                                         | always present, on a miss too                                                                                                                                                                          |
| `ident`, `hostname`                            | the two halves of the hostmask                                                                                                                                                                         |
| `real_name`                                    | GECOS                                                                                                                                                                                                  |
| `actual_hostname`, `actual_ip`                 | RPL_WHOISACTUALLY — opers and self only                                                                                                                                                                |
| `server`, `server_info`                        | which server they're on                                                                                                                                                                                |
| `account`                                      | services account (RPL_WHOISACCOUNT)                                                                                                                                                                    |
| `channels`                                     | see below                                                                                                                                                                                              |
| `modes`                                        | user modes, when disclosed: the numeric's trailing text                                                                                                                                                |
| `operator`, `helpop`, `bot`, `registered_nick` | the numeric's trailing **text**, not a boolean                                                                                                                                                         |
| `secure`                                       | boolean `true` — the one genuinely boolean flag                                                                                                                                                        |
| `certfp`, `certfps`                            | the 276 line's trailing text; `certfps` is every one, an array                                                                                                                                         |
| `special`                                      | array: each RPL_WHOISSPECIAL (320) line's text                                                                                                                                                         |
| `country`, `asn`                               | the 344 and 569 lines' trailing text                                                                                                                                                                   |
| `other`                                        | array, Lurker's own, only on a `profile` WHOIS: the text of each line of the reply that irc-framework has no field for (an ircd's own numerics), without the leading nicks. Absent when there are none |
| `raw`                                          | array, Lurker's own, only on a `profile` WHOIS: every line of the reply as the network sent it, in order, without message tags. For copying out; render from the fields                                |
| `away`                                         | away reason, only if they were away when the whois ran                                                                                                                                                 |
| `idle`, `logon`                                | see below                                                                                                                                                                                              |
| `error`                                        | `'not_found'` — see below                                                                                                                                                                              |

⚠⚠ **`channels` is one space-separated string**, not an array:
`"@#foo +#bar #baz"`, accumulated across repeated numerics. Peel the membership
sigils to get a joinable name — but **not greedily**: `&` and `+` are membership
glyphs _and_ channel sigils (RFC 2811 §2.1), so a greedy `[~&@%+]*` turns `@&chan`
into `chan`, a channel that does not exist. Peel only as far as the remainder is
still a channel name.

⚠⚠ **`idle` and `logon` are numeric-valued strings**, not numbers — they are
assigned straight off the IRC parameters, which are text. `logon` is Unix
seconds. Accept either form; don't assume a JSON number.

⚠⚠ **`error: 'not_found'` does not come from ERR_NOSUCHNICK**, even though a
miss is usually accompanied by one. That numeric is mapped to a different event
entirely (`irc error`, with `error: 'no_such_nick'`) and never touches the whois
reply. The miss is _synthesized_ at **RPL_ENDOFWHOIS**, when the numerics that
came before it filled nothing in — so it arrives with a nick and little else.

The distinction is invisible in the common case, because a conforming server
sends the 401 and then the 318. It matters for anything that waits: a server
that sends the 401 and **no** 318 produces no signal at all, and a lookup
waiting on one waits forever. Neither first-party client has a timeout today.

---

## 8. History & backlog merging

All history flows over the WS. Request `{type:'history', mode, …}`; one reply
`{kind:'history'}`. `limit` clamps to 1–500. History is DB-backed and
connection-independent — offline networks still serve it.

| `mode`             | Request keys            | Semantics                                                         | Merge                                                 |
| ------------------ | ----------------------- | ----------------------------------------------------------------- | ----------------------------------------------------- |
| `before` (default) | `before` (exclusive id) | Older page (scroll up)                                            | **Prepend**, dedupe by id                             |
| `after`            | `afterId`               | Newer page (scroll down while detached)                           | **Append**, dedupe by id                              |
| `around`           | `anchorId`              | Jump-to-message window (max `2×limit+1`); `anchorMissing` if gone | **Replace** slice; buffer is now _detached_ from live |
| `latest`           | —                       | Newest slice; hydrates a shell; includes `inputHistory`           | **Replace**; buffer is live again                     |

`hasMoreOlder` / `hasMoreNewer` gate the pagers (`hasMore` is a legacy alias of
`hasMoreOlder`). Echo the request `token` discipline the web client uses if you
pipeline requests: keep a monotonically increasing token and drop any reply
whose token you've superseded.

**Stored history is NOT append-only.** Instances can enforce a retention
policy (an operator ceiling and/or a per-user setting) that permanently
deletes a buffer's oldest rows in the background. A reply and the lines it answers — the
line at the top and every reply under it — are kept whole until the newest of
them is past the limit, so their old lines can outlive the plain lines around
them; but nothing is kept further back than twice the limit, replied to or not,
except bookmarks, which are never deleted. Do not treat a message id
you once fetched as permanently fetchable: an `around` jump to it can come
back `anchorMissing` (empty: keep the rows you hold), a `before` page can return fewer rows with
`hasMoreOlder:false` earlier than history "should" end, and on the IRC
bouncer surface an empty CHATHISTORY batch can mean pruned as well as
never-existed. None of these are distinguishable from history that never
existed — cache accordingly.

To jump to a _place_ rather than a line, the read marker above all, send
`nearest: true` with `around`. If the anchor's row is gone, the reply is the
window around where it was, so with everything before it pruned it starts at the
oldest line left. `anchorMissing` then means only that the buffer holds nothing.
Servers before 2.9.1 ignore the field.

### Member lists arrive with the first hydration

The connect snapshot carries no channel's member list (§4.3, §5.1): every
channel comes with `members: []` and `membersPending: true`. A client shows one
nicklist at a time, and every list in one frame made the snapshot a single
multi-MB message on a large account — more than a native WebSocket reads by
default, so the app never saw its first frame (lurker-ios#257, lurker#1292).

Instead, **the first real slice a socket is handed for a channel the
connection is in is preceded by a `names` frame** (`kind:'irc', type:'names'`,
the same frame the 366 fan-out sends, with the real `membersPending` if NAMES
is still unheard) **on that socket**: the first `history` reply of any mode,
an `open-buffer` backlog, or — on a resume connect — the channel's frame in
the burst, gap slice or shell alike (you hold that buffer and will not ask for
its history again, so the list rides what you do get). A fresh connect's
shells get none: you hold nothing yet, and hydrating the buffer asks. Once
per socket per channel: later pages of the same buffer carry no list, a
reconnect's new socket is handed it again, and the ordinary `names` fan-out —
on every join's 366, an own-mode change, an away flip, a WHO backfill — still
reaches every socket as before. A DM, a `:server:` log, a channel the
connection is not in, or a channel on an offline network gets none: keep what
you hold.

For a list you need without a slice — Channel Settings on a channel you never
opened, a nicklist some path left behind — send **`{type:'names', networkId,
target}`** (or `bufferId`). It is answered from the server's own state with the
same `names` frame, every time, with no IRC traffic; a channel the connection
is not in gets no answer. This is not `/names`, which goes to IRC.

So: render a joined channel on a connected network whose list you have not
received as **loading, not empty** — the count unknown — until a non-pending
`names` lands; a parted channel or a down network has no list to wait for.
A pending `names` with anyone in it may be shown as what it is, a partial
list. A JOIN folded into an unknown list does not make it known.

### `countBy` — what `limit` counts

`limit` counts **stored rows**. If you consolidate presence noise — the web
client folds runs of `join`/`part`/`quit`/`nick`/`chghost`, **plus `mode` rows
that only grant or revoke member status or change the user limit**, into one
summary line, per `shared/consolidate.ts` — that is not the unit you render in, and on a busy
channel the gap is enormous: a 100-row page out of a netsplit can render as
three visible lines. You fetch, fold it to nothing, notice the page was short,
fetch again — and the user watches the buffer assemble itself.

⚠ **`CONSOLIDATABLE_TYPES` is not the fold set.** It is the five presence types,
and it is deliberately narrower than what folds: `mode` stays out of it because
that set also defines the `renderable` unit for every client, including shipped
ones. `foldsIntoRun` answers what folds; `countsTowardPage` answers what counts.
The two agree on which mode rows fold (`isFoldableMode` in `shared/modes.ts`)
and are free to diverge elsewhere.

Send **`countBy:'renderable'`** (every `history` mode, and `open-buffer`) and the
server sizes the page in rows that render as their own line — the five presence
types, and a `mode` row whose every change is a member-status grant or
revocation (§7.4) or a user-limit change (`l` stamped `chan`). The folded rows still come back — consolidation needs the
whole run to summarize it — they just don't spend the budget.

If you fold less than that (presence but **not** mode, or member status but not
the limit), `renderable` is still safe: you receive mode rows that cost nothing, so your page renders longer than you asked rather
than shorter. The rule to keep on the right side of is that the unit must never
be **finer** than what you draw. Default is `'event'`, i.e. today's behavior; an
older server ignores the field and answers exactly as before.

Send **`countBy:'chat'`** instead if you hide event noise **entirely** — the
`none` rung of the web client's event tier (`chat.events`). That unit also makes
`mode` free, because a client drawing nothing for a mode change would otherwise
spend budget on invisible rows. The canonical set is `NOISE_TYPES` in
`shared/eventFilter.ts`: the fold set plus `mode`.

There is deliberately **no unit for partial (smart) filtering**. Which events it
hides depends on who spoke recently in your client, which the server can't know;
ask for the unit your tier would otherwise use and accept the occasional short
page.

- **What counts is the complement of the set you hide**, not "messages". Under
  `'renderable'` a `kick`, `topic`, `error`, or `invite` each renders standalone,
  so each is worth one slot — as does a `mode` row that carries anything but
  member-status churn and user-limit changes. Under `'chat'` no `mode` row counts at all. Kicks, topics and invites
  are never free under either; that they aren't in the noise set is an
  undocumented default rather than a decision, so don't reason from it.
- **The slice is still a contiguous id range**, exactly like an event-counted
  one. `hasMoreOlder`, prepend-and-dedupe, and the `before: <oldest returned
  id>` cursor are unchanged. This cannot open a hole.
- **The scan is capped** (2000 rows). Past the cap you get fewer renderable rows
  than you asked for and `hasMoreOlder` stays true — a buffer holding tens of
  thousands of joins between two sentences degrades to today's behavior instead
  of shipping a huge frame.
- **Ask for the unit you actually render in** — and only once you _know_ what
  that is. If your client renders every event as its own line (the web client
  makes this a user setting), `'event'` is already the right unit, and
  `'renderable'` would hand you up to a full scan window of rows you then
  display in full. If the preference hasn't loaded yet, send `'event'`: of the
  wrong guesses, that one just costs a short first page.
- **On `around` it sizes each side**, so the window is up to `2×limit+1`
  _renderable_ rows. Worth sending: for a client that enters a buffer with a
  pending jump (a push tap, a highlight, jump-to-first-unread), the `around`
  slice **is** the hydrate — no `latest` or `open-buffer` precedes it.
- **A page can now be much bigger than your in-memory cap, if you keep one.**
  Two consequences, both silent when missed:
  - `hasMoreOlder` describes the slice the server _sent_. If your ring drops
    rows off the old edge, there is more older history than you hold regardless
    of what the flag said — re-arm the pager yourself.
  - Don't merge a page larger than your ring into an existing slice. It evicts
    the very rows the reader is looking at, and their scroll position ends up
    pointing at content that no longer exists. Take the end **adjacent** to what
    you hold (newest rows of an older page, oldest rows of a newer one), keep
    the merge contiguous, and treat the remainder as still fetchable. The web
    client caps an incremental merge at 250 rows for exactly this
    (`vue_client/src/stores/buffers.ts:28`).

**Jump-to-message detaches the buffer** (Discord/Slack convention): after
`around`, live events for that buffer should _not_ be spliced into the visible
slice (track them separately or refetch); `latest` reattaches.

**Merge rules that protect you from data loss:**

1. **Read `mode` on every `backlog` frame and do what it says.** It is the
   server stating how it built the slice — the only field you need to decide
   _how to merge_ (but not the only one you must record; see rule 4):

   | `mode`    | Meaning                                                | Action                                                      |
   | --------- | ------------------------------------------------------ | ----------------------------------------------------------- |
   | `replace` | Authoritative slice, **not** contiguous with your tail | Take `events`; **may** keep overlapping older rows — rule 5 |
   | `append`  | A contiguous gap-fill                                  | Splice onto your existing tail                              |
   | `shell`   | Buffer exists, nothing shipped (`events:[]`)           | Leave existing contents alone; fetch on open                |

   > Taking `events` wholesale is always **safe** on `replace`, and is the right
   > first implementation. Rule 5 is the refinement that stops it costing the
   > user their scrollback — read it before you ship.

2. **Ignore `reset`.** It predates `mode` and is not decodable on its own:
   `reset:false` means _append_ on a resume gap but _replace_ on a fresh
   connect and on the system buffer — three meanings, two values. Old clients
   derived it by also reading `networkId` and by knowing out-of-band whether
   they'd sent `?since` (iOS `FrameParser.swift:104-111`; web inferred from id
   non-overlap). It is still sent wherever it was sent before, unchanged — note
   that's only two of the four backlog shapes: shells and `open-buffer` replies
   have never carried it at all. Don't build on it.

   > A server predating `mode` omits the field entirely. If you must support
   > one: treat `events:[] && hasMoreOlder` as a shell **first** (absent `reset`
   > would otherwise fall into replace and un-hydrate it — rule 3), then append
   > only when `networkId != null && reset === false`, else replace.

3. **Never un-hydrate:** a `shell` for a buffer you already populated must not
   wipe it. This is why shells are their own `mode` rather than
   `replace`-with-empty.
4. **`mode` tells you how to merge; `hasMoreOlder` tells you whether the pager
   is still armed — record it on every frame, including `append` and `shell`.**
   It's the flag your open-time lazy fetch and scroll-up pager gate on, so
   dropping it on a gap-fill strands the buffer at whatever it happens to hold
   (`wsHub.ts:870-876`).
5. **`replace` permits preserving contiguous older history you already hold.**
   The rule it must never break is _don't create a hole_. So: if the incoming
   slice **overlaps** what you hold (its oldest id ≤ your newest id), you may
   dedupe-merge and keep older rows the user paged in — this is what the web
   client does (`vue_client/src/stores/buffers.ts:504-525`), and it matters
   because `:system:` and offline `:server:` buffers get a full `replace` frame
   on **every** snapshot, including the in-band `{type:'snapshot'}` resync a
   client may fire on visibility return. Dropping everything there would throw
   away the user's scrollback each time they tab back. If the slice is
   **disjoint** (its oldest id > your newest id), rows went missing in between —
   you must replace wholesale and let `hasMoreOlder` page the rest.
6. On any replace, **keep held live events newer than the slice tail** — a
   message can land mid-hydrate.
7. Dedupe everything by id against what you hold; drop legacy `away`/`back`
   rows if you encounter them in old history. Show what you hold by `time`,
   id as the tiebreak: a `replay` row carries an older time than its id says.
   A replayed row older than the oldest you hold shows at the top until the
   page before it loads and it slides into place.
8. The web client caps its in-memory ring at 500 events/buffer and pages the
   rest — policy, not protocol, but a sane default.

---

## 9. Rules your client must get right

The tribal-knowledge section. Every one of these was a real bug once.

### 9.1 Buffer materialization

The server decides existence; your client mirrors it in response to exactly
these signals:

- **A channel buffer materializes on `channel-joined` — never on the join
  request.** `{type:'join'}` is intent; record it as pending (the web client
  keeps a 10 s timeout that surfaces "no response joining"). `join-error`
  cancels the intent and creates nothing — a 470 forward means the channel you
  _asked for_ never existed; the channel you were _forwarded to_ announces
  itself with its own `channel-joined`.
- **A DM materializes on an incoming persisted `message`/`action`**, or locally
  when the user initiates one (send + activate, or `open-buffer` on a bare
  nick — the server persists an empty DM row, which survives reloads).
- **`buffer-closed` → drop the buffer from your model entirely** (messages,
  drafts, membership). Closed = absent.
- **`buffer-reopened` needs no handler** — the message that caused the reopen
  arrives as a normal `irc` event and materializes the buffer via the DM rule.
- **`channel-parted` → resolve, never materialize**: mark parted, clear members,
  keep the buffer and history. If you have no such buffer, ignore it. It also
  arrives for every joined channel when the connection to the IRC server drops;
  each rejoin that lands sends its own `channel-joined`, and one that the server
  refuses leaves the buffer parted.
- **`names` and `channel-topic` only ever name a channel you are in.** A `/names`
  or `/topic` for any other comes back as `motd` text in the server buffer.
- **`membersPending` (on a snapshot channel, or on a `names` event) → keep the
  members you already hold.** The frame is not the list. On a **snapshot**
  channel that is always so: the connect snapshot carries no channel's members
  (`members: []`), and the list comes as a `names` frame the first time you
  hydrate the buffer (§8, "Member lists"). On a **`names` event** it means the
  server has not heard the channel's NAMES since it last connected or attached
  — after an engine re-attach that is every channel until the restore asks, one
  at a time — so the list it sends is only the members learned so far, at least
  yourselves; rendering it looks like everyone left. Take that list only if you
  hold none, and treat "none held" as unknown, not as an empty channel: a
  JOIN landing on a channel you have not hydrated must not leave you showing a
  one-member list as the whole room. Normally a definitive `names` follows
  within seconds of a pending one; a restore step whose NAMES the server never
  answers sends nothing further, and the flag stays until a later `/names` or
  rejoin.
- **Never materialize from ambient signals:** `typing`, `member-update`,
  `user-metadata`, `channel-metadata`, and `read-state` for unknown buffers
  must resolve-or-drop. (`mark-all-read` fans
  out `read-state` for _closed_ buffers too — resurrecting them in the sidebar
  was bug #319; typing-tag DM creation was #292.)
- **Where a NOTICE to the user's nick is stored is the server's decision, and
  never reopens a closed buffer.** It arrives as an ordinary frame in the
  buffer the server chose: don't special-case it. The `chat.notice_buffer`
  setting (#1174) decides, for a notice **received** from a nick:

  | `chat.notice_buffer` | Sender's buffer is open | No buffer for the sender | Sender's buffer is closed                 |
  | -------------------- | ----------------------- | ------------------------ | ----------------------------------------- |
  | `auto` (default)     | that buffer             | `:server:`               | `:server:`                                |
  | `private`            | that buffer             | creates it, open         | **stays closed** → mirrored to `:server:` |
  | `server`             | `:server:`              | `:server:`               | `:server:`                                |

  A `message` or `action` is not affected: it creates the buffer, or reopens a
  closed one (`server/db/buffers.ts:21-29`).

  `private` was the only behaviour before 2.7.2: a notice from a nick you've
  never talked to opens a buffer for it, so services (NickServ, ChanServ) each
  get their own. In its closed-buffer case the real copy is persisted in the
  closed DM buffer (waiting for a reopen) and a second, durable copy lands in
  `:server:` carrying `mirrored:true`. Render the mirror like any other
  `:server:` line; it's excluded from search so it can't double up results.
  Under `auto` and `server` a notice in `:server:` is an ordinary line that is
  **not** `mirrored`: it is the only copy, and searchable. A notice from
  someone the user ignores is never put in `:server:`; it keeps the sender's
  buffer.

  A notice the user **sends** to a nick goes in that nick's buffer under
  `private` (creating it; a closed one stays closed) and, under `auto`, when
  that buffer is open. Otherwise it is stored in `:server:`: its row's `text`
  names who it was for (`→ bob: hi`), and it carries `sentTo{ target, text }`,
  the line as it was sent, live and in history. Render `text`. Offer delete on
  such a row as on any line of the user's: the server sends the REDACT to
  `sentTo.target`. A refusal of such a notice is the network's own line in
  `:server:`.

  A notice-only buffer is deliberately **not** a "conversation": the server
  won't start presence-tracking its nick (no MONITOR slot, no presence dot)
  until a real PRIVMSG/ACTION arrives (`db/messages.ts:440`).

- **Navigating to a buffer by key** (launch restore, notification tap) is the
  one case where you need to ask "does this exist?" rather than mirror a
  signal. Wait for `backlog-complete`; if the key still has no `backlog` frame
  after it, that buffer isn't open — say so instead of spinning. It may be
  closed rather than gone, so render it as absent but don't destroy anything
  local over it. Don't guess from `snapshot` and don't probe with `open-buffer`
  — see §4.3 for why both are traps.

### 9.2 Identity & case

Prefer `bufferId` wherever a frame carries it — it is fold-proof and (soon)
rename-proof (§5.2). When matching by name: fold targets with ASCII lowercase;
sentinels (`:server:<networkId>`, `:system:`) exact-match; first-seen casing
is display-canonical (§5.2).

### 9.3 Sending: no optimistic rendering

Do **not** locally append sent messages. Send `{type:'send', clientId}`; the
authoritative row echoes back as an `irc` event with `self:true` and the real
id — that's when it renders. `send-result` only tells you accepted/failed (drive
a spinner or an error toast from it). This is what makes multi-device echo,
ids, and ordering trivially correct. Consequences:

- A dead socket at send time = keep the input text, tell the user; nothing was
  sent.
- Your own echoes count for dedupe and cursor like any other event; skip
  self-events when building tab-completion "recent speakers".

### 9.4 Read state is server-authoritative

Render `read-state` verbatim; never count locally. Send `mark-read` with the id
the user has seen — the server MAX-clamps, so re-sending stale ids is safe.
Mark on focus-**in** and on live messages while focused (focus-out marking
loses the tab-close race). The unread divider is client policy: snapshot
`lastReadId` when the buffer becomes active and pin it until switch-away.
The web client moves it within a visit only once a line it shows has landed
after the user left the client (hidden or idle), to sit above that line; it
never removes it because the user looked away.
App badge = Σ `highlights` across buffers; recompute on every `read-state`
(a push notification can only _revise_ the OS badge, your client must correct
it when the user actually reads). An IRC client attached through the bouncer
moves the same pointer with `MARKREAD`, so `read-state` can arrive for a buffer
no app has touched.

### 9.5 Presence is per-socket and explicit

Every new socket starts `visible:false`. Assert `{type:'presence',
visible:true}` when your UI is actually in front of the user, `false` when it
leaves — **and re-assert after every reconnect**. Presence is what gates push
(no push while any client is visible) and auto-away (no visible client for
`away.auto.delay_seconds` → server sets away). An IRC client attached through the
bouncer also holds auto-away off, unless it sent `AWAY *`, but never push. An
open socket is deliberately _not_ presence: a backgrounded phone keeps its socket
and must still get push.
"In front of the user" means attended, not merely drawn: the web client also
sends `visible:false` after `client.idle.delay_seconds` without input, and
`true` again on the next input. A client on a device that sleeps on its own can
skip this; one that can sit open and unattended for hours should do the same,
and should only mark live lines read while it is asserting `visible:true`.
On mobile, flush `presence:false` before suspension if the platform allows; the
server's heartbeat reaper (~60 s) is the fallback.

### 9.6 Ordering & dedupe

Per buffer, apply a persisted event only if its id is greater than the newest
you hold; **run side effects (nicklist mutations, topic set, notification,
unread sounds) only when the event was fresh**. Replays happen by design
(resume overlap, backlog/live races) — the topic-revert and double-join-line
bugs both came from mutating state below a missing dedupe check. A row with
`replay: true` (§9.3) is never fresh in this sense, whatever its id: render it,
and leave the nicklist and the topic alone. Membership
side effects ride the same events you render: `join`→add member, `part`/`quit`→
remove, `kick`→remove `kicked`, `nick`→rename (`chghost` renders only; its
nicklist patch arrives separately as `member-update`).

---

### 9.7 Renames keep a buffer's identity

**Four producers emit this frame**, for buffers of any kind: a DM
following its peer's `/nick` (weechat/irssi parity), a channel the network
renamed (`draft/channel-rename`, #858), the CASEMAPPING refold (#707)
merging rows — channels included — that fold together under a newly-declared
mapping, and a merge the user asked for (`POST /api/buffers/merge`, #1007).
⚠ The producers orient `from`/`to` differently on a merge: the DM and
channel paths absorb the row that already held `to`, the refold and the
requested merge absorb the `from` row (the survivor keeps its own name, so
`from ≠ to` with no actual rename).
Never derive which buffer died from orientation — `mergedFromBufferId` is the
absorbed row, `bufferId` the survivor, and `to` is always the survivor's final
name.

```jsonc
{
  "kind": "buffer-renamed",
  "networkId": 4,
  "from": "alice", // canonical pre-rename name (registry casing)
  "to": "alice_away", // authoritative new name — key off THIS
  "bufferId": 42, // the SURVIVING buffer; its id did not change
  "merged": false,
  "mergedFromBufferId": 17, // present iff merged: the absorbed, now-deleted id
}
```

The contract, in the order a client should apply it:

- **The id never changes.** `bufferId` is the same id this buffer has always
  had; only the name moved. A client keying state by id has almost nothing to
  do; a client keying by name rekeys `from → to` in every store holding
  per-buffer state (the web client does this with one registry sweep —
  `lib/bufferLifecycle.ts`).
- **`merged: true` means another buffer was absorbed**, and
  `mergedFromBufferId` names it — drop THAT buffer everywhere first (by id,
  per the orientation warning above), then apply the rename; done in that
  order there is no key collision. The surviving conversation keeps its id.
  The merged history interleaves server-side, so wipe the local slice and
  re-hydrate rather than guessing at the interleave. The latest page is whole
  when the frame is sent. When the absorbed buffer was very large (past two
  thousand lines), the server moves its older history over the next few
  seconds, and a page far back fetched in that time can come up short.
- **Corrections ride behind a merge.** `read-state`, `pins-changed`,
  `favorites-changed`, `categories-changed`, `buffer-numbers-changed`, and (when the surviving draft changed) `draft-updated`
  frames follow immediately — the merge changed those server-side and an idle
  buffer would never otherwise learn. Favorites entries' `target` strings are
  display hints subject to `buffer-renamed`; `bufferId` is the identity.
- **Key off `to`, never a name you predicted**, and follow the active buffer:
  a rename of the buffer the user is reading is the same buffer, not a
  navigation.
- The frame reaches **every** socket including whichever device's action
  caused it — it describes a fact, not an instruction.
- The DM also receives an ordinary persisted `type:'nick'` row ("x is now
  known as y"), AFTER the rename, so it renders under the new name with the
  same code path channel nick rows use.
- A renamed channel receives an ordinary persisted `type:'motd'` row after
  the rename ("op renamed this channel from #old to #new (reason)"), and the
  channel's members, topic and modes are unchanged: they belong to the buffer,
  which is the same one. No `channel-parted` or `channel-joined` is sent,
  with one exception: when the rename was a merge (the user already held a
  buffer under the new name, which a client may have held as the joined one),
  `channel-joined`, `names`, `channel-topic` and `channel-modes` for the
  surviving buffer follow the frame.
- **Rule scopes follow the buffer** (#719). A mute is an ignore rule scoped to
  the buffer's name, and highlight and ignore rules can be scoped to names
  too; an entry that is the old name is rewritten to the new one server-side,
  for a rename and for a merge alike. The changed lists arrive the way any
  rule change does: `ignore-list-updated` for each bucket touched, ahead of
  the `buffer-renamed` frame, and `highlight-rules-changed`. A glob that only
  matched the old name is not rewritten, and a rule that spans other networks
  (a global ignore rule; a highlight rule with no network, or several) keeps
  the old name and gains the new one.

### 9.8 Command aliases

An alias is a name the user gives to one or more commands (`/alias greet /me waves at $1`).
The server stores and validates the list (`/api/aliases`, §10) and fans
`aliases-changed` when it moves; **expanding one is the client's job**, since
commands run in the client. A client with a command line should expand them the
same way, so an alias means one thing on every device. The reference is
`shared/aliases.ts` and its tests.

- **Names** are stored lower case, without the slash. No whitespace or `/`, no
  leading `-`, not only dots, at most 64 characters, and never `alias` or
  `unalias`.
- **An alias wins** over a built-in command of its name. Look the typed verb up
  in the alias list first, case-insensitively.
- **Body**: commands separated by `;` (`\;` is a literal semicolon). A command's
  leading `/` is optional.
- **Variables**, substituted once, in the body only (typed text is never
  re-read): `$1`..`$9` the typed words (split on runs of whitespace), `$N-` word
  N to the end, `$N-M` a span, `$*` the arguments as typed, `$channel` / `$chan`
  the buffer it was run in, `$nick` / `$me` the user's nick there, `$network`
  the network's name, `$$` a literal `$`. A word that wasn't typed is empty. A
  `-` after `$N` with a letter, `_`, `0` or `$` straight after it is a literal
  dash, not a range (`$1-bot`, `$1-$2`). A
  named variable must end at a non-word character (`$channels` is literal), and
  any other `$` is literal.
- **Appended arguments**: when no command in the body uses `$N`, a range or `$*`,
  the typed arguments are appended to the last command.
- **Nesting**: each resulting line runs as if typed, so it may name another
  alias. A name already running in the current chain is not expanded again, so
  an alias's own name inside its body is the command it replaced. Stop at 10
  aliases deep, and run nothing at all when one typed line comes to more than
  500 commands.

### 9.9 FiSH (Blowfish) encryption

FiSH is the shared-key scheme mIRC, HexChat, irssi and WeeChat users set keys
for: a keyed channel or nick sends `+OK <ciphertext>` (2.9.0, #1607). **The
server does all of it.** It holds the keys, encrypts what the user sends to a
name with a key (messages, `/me`, notices, topics) and stores what arrives as
the text it decrypts to. A client never sees ciphertext or a key, and needs no
cryptography: an app that does nothing still shows decrypted lines.

What a client can do with it:

- **Mark a keyed buffer.** `fishTargets` in the snapshot lists the names with a
  key on each network, and `fish-targets-changed` replaces a network's list.
  Match a name to a buffer case-insensitively (§5.2); a name may have no
  buffer (a key set for a nick before any DM).
- **Mark lines.** `fishPlain` on a line that came (or was sent) in the clear in
  a keyed buffer; `fishFailed` on one that was encrypted and could not be read,
  whose `text` is the raw `+OK` line. `fish` on a line that was decrypted needs
  no mark beside the buffer's own.
- **Offer the commands**, as the `fish` verb (§6): `/setkey [target] <key>`,
  `/delkey [target]`, `/showkey [target]`, `/keyx [nick]`. A key is 1 to 56
  bytes with no spaces; `ecb:` ahead of it picks the older mode (CBC is the
  default), and incoming lines are read in whichever mode they arrive. Keep a
  key out of anything you store or sync, input history included.
- **`+p ` ahead of a line** sends it in the clear in a keyed buffer; the server
  takes the prefix off. Nothing for a client to do but not strip it.

`/keyx` is DH1080: two NOTICEs, after which both ends hold a key for each
other's nick. The server answers a peer's request unasked, as every FiSH client
does, and says so with an `e2e` status line, which also says when the new key
replaced one the nick already had. It does not answer an ignored sender.

A client that does not know the commands sends `/setkey #chan key` as a `raw`
line. The server runs a raw `SETKEY`, `DELKEY`, `SHOWKEY` or `KEYX` as the verb
and never sends it on, so the key does not reach the network. The bouncer does
the same for an attached IRC client, answering with a NOTICE.

A key is for a name and follows its conversation: a DM's goes with its peer's
nick change, a channel's with a channel rename. FiSH authenticates nothing: a wrong key gives noise, not an
error, and DH1080 can be intercepted by the network it crosses.

## 10. HTTP API reference

Everything `requireAuth` unless noted. Errors are `{"error": "<message>"}` (some
add `key`/`code`/`status`). Exact multipart field names matter.

### Networks — `/api/networks`

| Method & path                                      | Body / notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                            | → `{networks:[…]}`. Passwords never returned — `has_password` / `has_sasl_password` booleans instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /`                                           | `{name*, host*, port, tls, nick*, username, realname, server_password, autoconnect, sasl_account, sasl_password, default_channel, connect_commands, trusted_certificates, generate_client_cert, proxy_enabled, proxy_type, proxy_host, proxy_port, proxy_username, proxy_password, flood_protection}` → `201 {network}`, connects immediately. `default_channel` is a channel list (commas or whitespace); when no name in it has a prefix each gets `#`, otherwise it's taken as typed, since a bare word beside a channel may be its key. `403` if host blocked by admin allowlist. `generate_client_cert` mints a CertFP pair BEFORE the first dial (`400` if `tls` is false) — attaching one afterwards misses the connect the user registers it from |
| `PATCH /:id` · `DELETE /:id`                       | Partial update / delete. `flood_protection` (default `true`) is whether outbound lines are paced against the server's flood clock (a server that advertises `SAFERATE` is never paced for what the user sends, whatever this says); `false` is for a network that exempts the user, and applies to a live connection at once                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /reorder`                                    | `{ids:[…]}` (409 on set mismatch, returns authoritative order)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /:id/connect` · `/disconnect` · `/reconnect` | `disconnect` takes `{reason?}`. A network disconnected here stays down across a server restart whatever its `autoconnect` says, until a `connect` or `reconnect`, or a bouncer client attaching to it, asks for it again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /:id/join` · `/part`                         | `{channel*, key?}` / `{channel*, reason?}`; `409` if not connected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /:id/certificate`                            | CertFP. `{mode:'generate'}` mints a self-signed pair; `{mode:'import', cert*, key*}` takes PEM you already use elsewhere. → `{network, certificate}`; `400` names what was wrong with the pair                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DELETE /:id/certificate`                          | Detach the pair → `{network}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /:id/certificate/export`                      | The pair as one PEM file (key then cert — the `client.pem` shape HexChat/WeeChat want), `Cache-Control: no-store`. `404` when no cert is attached. **The only route that returns the private key**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Your own metadata (#1189): `GET /api/networks/:id/metadata` →
`{values, unset, live, avatarPreview}`. `values` is what Lurker saved for you
on that network — the keys it sets again after every fresh registration, where
the server lacks them — and `unset` the keys it clears there. `live` is what the
server holds now, as far as Lurker would save it, `null` when the network isn't
connected or can't carry your keys (no `draft/metadata-2`, or `max-keys=0`). `avatarPreview` is the saved avatar through the media proxy, or
`null` with previews off. `PUT` with `{values: {key: value | null}}` saves the
keys named (`null` or `""` unsets one) and leaves the rest; `DELETE` unsets every
saved key, and every key Lurker shows. Both answer like `GET` and set what
differs right away; both are a `409` with the reason in `error` unless the
network is connected and can carry your keys, so a profile is never saved for a
network that would never set it. A value Lurker wouldn't show is a `400` naming
the `key`. The `/displayname`, `/avatar` and `/metadata
set|del|clear` lines save the same rows — a `SET` once the server accepts it —
so a client that sends those lines raw on a connected network needs neither
route.

CertFP: a network may carry a TLS client certificate, presented on the handshake
so services identify the user by its fingerprint — passively (NickServ CertFP) or
as SASL EXTERNAL. The network payload's `client_cert` is a **description, never a
PEM**: `{sha256, sha1, sha512, subject, validFrom, validTo}`, or `null` when none
is attached. All three digests are bare lowercase hex, the form
`/msg NickServ CERT ADD <fingerprint>` takes — which one a network wants is the
network's own business (Libera requires SHA-512 and rejects the others by
length), so carry all three rather than picking one. `CERT ADD` with no argument
takes it from the live connection instead, which sidesteps the question. `client_key` never appears in any
payload. A change takes effect on the next connect — a certificate is presented
during the TLS handshake, so there is nothing to renegotiate on a live socket.

`GET /api/network-presets` → `{presets, allowUserDefined}` for the add-network
form. A preset is `{id, name, host, port, tls, saslLikelyRequired, channels,
tags, users, channelCount, enabled, position}`: `channels` is the recommended
channel names, and `tags` (`string[]`, may be empty), `users` and `channelCount`
(a number or `null`) are what the admin chose to say about the network. Show
each only when given; a server before 2.7 sends none of the three.

`GET /api/about` → `{engine}` for an About screen: `null` when this instance
dials IRC itself, otherwise `{connected, version}` for the IRC engine holding its
sockets. `version` is the Lurker release that last changed the engine, so it can
trail the server's own; it is `null` until the engine has answered once.

### Settings & personalization

| Endpoint                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/settings/bootstrap` | → `{registry, values, themes, scoped}` (`scoped` since 2.10.0: the snapshot's `scopedSettings`) — the registry is self-describing (types, defaults, enums); build your settings UI from it rather than hardcoding keys. `themes` is the saved-theme list (same rows as `GET /api/themes`), bundled so theme-pointer resolution never races the list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PATCH /api/settings`         | `{changes?:{key:value,…}, resets?:[key,…]}` → `{values}`; at least one required. `resets` deletes stored overrides outright — applying a theme is one call: its pointer in `changes` + every `themed` key in `resets`. Other devices get the `settings` frame Keys renamed in schema v28 (`look.message.compact.*` → `look.message.modern.*`, `look.buffer.time_format_compact` / `date_format_compact` → `*_modern`; the table is `shared/settingsRenames.ts`): a current server stores a write under an old key as the new one and answers with the new one, so read both names, the new one first, to work against a server on either side of the rename. One choice was renamed in 2.10.0: `ctcp.msgbuffer` `private` is now `auto`, since it never opened a buffer for the sender (it takes the sender's buffer, or the channel the CTCP was sent to, only while that buffer is open, and the server buffer otherwise), and `auto` became the default, where `server` was. A current server reads a `private` it is sent as `auto`; the registry's `choices` say which name a server takes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/retention/limits`   | → `{maxLines, maxEventHours}` — the operator ceilings (null = none declared). Hide any retention preset above a ceiling; a stored value above it is enforced clamped, so don't render it as if it were in effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/retention/buffer`   | `?networkId=&target=` → `{bufferId, overrideLines (null = inherit), effectiveLines (0 = unlimited), effectiveEventHours, recentLinesPerDay (null = too little data)}` — one buffer's whole retention picture, resolved by the same code the sweeper enforces with. Writes go over the `set-buffer-retention` verb                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/buffers/merge`     | `{intoBufferId, fromBufferId}` or `{intoBufferId, from}` (2.9.0). Merge one buffer into another, for good: `intoBufferId` keeps its id and name and takes the other's history, read state, pin and draft; the other is gone. `from` is a name on the same network, and finds a closed buffer too. Same network and same kind only, a channel or a DM. `200 {networkId, bufferId, from, to}`; otherwise a `code`: `not_found` (404), `joined` (409: the buffer to merge away is a channel the user is in), `same_buffer`, `different_network`, `kind`, `bad_request` (400). `joined` also covers a JOIN or PART still unanswered. The surviving buffer keeps its own autojoin and key, the looser of the two history caps, and the earlier of the two `/clear` markers (none when either had none). Every client hears it as `buffer-renamed` with `merged` (§9.7) and then a `buffer-cleared` with the surviving buffer's marker, unless the surviving buffer is closed. It can't be undone, so confirm first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DELETE /api/settings/:key`   | Reset one key to its baseline (registry default, or the active theme's value for `themed` keys)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PATCH /api/settings/scoped`  | `{networkId or bufferId, changes?:{key:value,…}, resets?:[key,…]}` → `{scoped}` (2.10.0). Sets or clears values for one network or one buffer; `resets` return a key to what it inherits. Only a key whose registry entry has `scope` is accepted: `buffer` allows both, `network` allows a network only. `400` with `error` (and `key`) otherwise, and for a network or buffer that is not the user's. `404` on an older server. Other devices get a `scoped-settings` frame                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/api/themes`                 | Saved theme presets — CRUD: `GET /` → `{items}`, `POST /` `{name, values}`, `PUT /:id` `{name?, values?}`, `DELETE /:id`. `values` = a subset of the `themed` registry keys, type-validated; names ≤40 chars, per-user unique (ASCII case-insensitive), reserved: `default`, `dark`, `light`, `Monokai Plus`, `Monokai Plus Light`; 50 per user. The built-ins (ids `dark`/`light`, named "Monokai Plus" / "Monokai Plus Light") never appear here (`shared/themePresets.ts`). The `look.theme.*` settings store which theme is active: `'dark'`/`'light'` or a saved id as a decimal string; unknown ids resolve as the dark built-in. Deleting a theme resets any pointer aimed at it (broadcast as a `settings` frame)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `/api/avatar-sets`            | Uploaded avatar tile sets (#607): `GET /` → `{items:[{id, name, count, bytes, createdAt}]}`, `POST /` multipart `name` + `zip` → `201 {set, skipped:[{name, reason}]}`, `DELETE /:id`, `GET /:id/<nnn>.webp` one tile (`image/webp`, immutable). The zip's images are kept by their bytes, sorted by name, normalised to 256px square WebP; 4–256 tiles, 5 sets per user, names ≤40 (reserved: the bundled names and `default`). `look.avatars.set` points at the active set: a bundled id (`'ealain'`, the art set, at `/avatars/ealain/<nnn>.webp`; `'plain'`, a bust silhouette cut in each ink, at `/avatars/plain-light/<nnn>.webp` and `/avatars/plain-dark/<nnn>.webp` — each directory's count is in its own `manifest.json`; or `'initial'`, no files: draw the first letter of the display name or nick in the box) or a set id as a decimal string. The registry default is `'initial'`, and unknown ids resolve as it. The ink on a tile (the letter, the silhouette's directory, a placeholder glyph) follows the colour under it, `shared/avatarTiles.ts`'s `avatarInk`: dark ink where the colour's WCAG relative luminance is above `AVATAR_INK_LUMINANCE`, light ink otherwise. A server from before schema v28 has four ids in place of those two (`'plain-light'` / `'plain-dark'` and `'initial-light'` / `'initial-dark'`, the ink fixed by the set): read either pair as the set it became, and write the old id to a server whose registry default is still `'initial-dark'`. A current server stores an old id it is sent as the new one. Deleting a set resets a pointer aimed at it (a `settings` frame). The tile for a nick is `shared/avatarTiles.ts`'s `tileIndex` — a salted djb2 of the nick trimmed the way the nick colour trims it — so every client picks the same image |
| `/api/highlight-rules`        | CRUD: `GET /`, `POST /`, `PATCH /:id`, `DELETE /:id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/api/aliases`                | Command aliases (§9.8), keyed by name: `GET /` → `{aliases:[{name, body}]}` sorted by name, `PUT /:name` `{body}` defines or replaces (`201` new, `200` replaced; `{alias, created}`), `PATCH /:name` `{name?, body?}` edits in place (`409` when the new name is taken), `DELETE /:name`. `400 {error}` for a name or body the rules of §9.8 refuse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/activity`           | The activity feed: highlights and other people's reactions to your lines, newest first. `?limit (≤200), beforeMessage, beforeReaction, networkId, q, nick (repeatable), target` → `{items, next}`. Each item has `kind: 'highlight'\|'reaction'`; `id` is always the line (the jump target). A reaction item adds `reactionId, value`, its `nick`/`time` are the reaction's, and `text` is your line's. A highlight item is a full message row, `replyTo` included (§5.3). Page by passing `next`'s fields back as-is; `next: null` = nothing older. Can answer `503 {error}` as `GET /api/search` does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /api/highlights`         | Paginated highlight feed: `?limit (≤200), before, networkId, q, nick (repeatable), target` → `{items, nextBefore}`; rows carry `replyTo` (§5.3). Can answer `503 {error}` as `GET /api/search` does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET /api/bookmarks`          | `?limit, before` → `{items, nextBefore}`; rows carry `replyTo` (§5.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/search`             | Full-text + filtered message search: `?q, nick (repeatable, OR-matched), target, networkId, before, limit (≤100)` → `{items, nextBefore}`. Rows carry `replyTo` (§5.3); at least one of `q`/`nick`/`target`/`networkId` required or the page is empty. Unowned `networkId` → 404. Replaces the WS `search` command, removed in protocol version 2 ([MIGRATION_2_7](/MIGRATION_2_7)). Runs off the server's event loop, one search at a time: `503 {error}` when it took too long (30 s by default, waiting included), when too many are waiting, or when a newer search of yours displaced it — show the error and let the user retry; abort the request to cancel a search you no longer want                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/drafts/flush`      | Beacon-style: raw text body containing JSON `{drafts:[{networkId,target,body,reply?}]}` → `204`. For page-unload flush; live clients use the `draft-set` verb                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

**Themes and fonts (2.8.1).** Three things a client that draws themes needs to know:

- **Font size, weight and smoothing are not themed.** `look.font.size`,
  `look.font.size.mobile`, `look.font.weight` and `look.font.smoothing_macos`
  are ordinary settings now. `POST`/`PUT /api/themes` accept and drop them, so
  an older client's snapshot still saves. Do not reset them when applying a
  theme: build the reset list from the registry's `themed` flags, not a
  hardcoded one. (A `PATCH` that moves a theme pointer ignores resets of those
  four, for clients that have not caught up.)
- **The font is two settings.** `look.font.base` (`monospace`, `sans-serif` or
  `serif`) is the UI font. `look.font.family` is an optional custom font tried
  first, and its default is the empty string, meaning "none". A value equal to
  the old default stack (`ui-monospace, SFMono-Regular, Menlo, Consolas,
  monospace`), which older saved themes hold, also means none. See
  `shared/fontStack.ts`.
- **Some colors default to empty.** The event line colors
  (`look.color.event.*`), `look.color.message.highlight_bg` and `_fg`,
  `look.color.message.self_fg` and the two selection colors are `''` unless a
  theme sets them, and empty means "the built-in look", not black.

**Settings for one network or one buffer (2.10.0).** A registry entry with
`scope` can have a value of its own on one network (`scope: 'network'`) or in
one buffer (`scope: 'buffer'`, which allows a network too). An entry without it
has one value everywhere.

- **Reading.** In a buffer, a setting is the buffer's value if it has one, else
  its network's, else the user's own (`values`, then the registry default). A
  DM, a server buffer and the system buffer are buffers like any other; the
  system buffer is on no network.
- **`chat.events` covers both device classes.** A value set for a buffer or a
  network applies on a phone and a desktop alike. Only with none set does a
  phone read `chat.events.mobile`. Send `countBy` (§8) for the tier as it reads
  in the buffer being fetched.
- **Writing.** `PATCH /api/settings/scoped`. A value equal to the one it would
  inherit is kept, so it holds when that one changes; clear it with `resets`.
- **Lifetime.** A buffer's values stay while it is closed, move with it in a
  merge (the surviving buffer keeps its own where both have one), and go when
  the buffer or its network is deleted. They are in the export, except
  those of a server buffer or the system buffer, which an import does not carry
  (as with a buffer's number).
- **Server-side keys.** `chat.notice_buffer` is read by the server, per
  network. The rest are display settings the client applies.

### Uploads — `/api/uploads`

| Endpoint               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /`               | `multipart/form-data`, file field **`image`**; optional `uploaderId`, `progressToken` (≤64 chars — progress arrives as `upload-progress` WS frames), `purpose` (`upload`, the default, or `avatar`: an image cropped to a square of at most 512 px, 256 when it keeps its animation, its thumb of the crop, for the profile editor; `415` for anything not an image or an APNG). Fields go before the file. → `{id, url, mime, can_delete, thumbnail_url?}`. `413` over cap, `415` rejected type, `502` provider error (never 401) |
| `GET /`                | `?before, limit, q, kind, favorites` → `{items, providers, maxUploadBytes, maxStaticImageDimension, maxChunkedUploadBytes, uploadChunkBytes, uploadCeilingBytes}`. Each item carries `favorite: boolean`                                                                                                                                                                                                                                                                                                                           |
| `GET /:id/thumb`       | Binary thumbnail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PUT /:id/favorite`    | Star it → `{ok, favorite:true}`. `404` if no such upload                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DELETE /:id/favorite` | Unstar it → `{ok, favorite:false}`. Succeeds on an already-unstarred row; `404` only means no such upload                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DELETE /:id/record`   | Drop the row and leave the file wherever it is. Never asks a driver or the control plane to delete; `404` only for a row that isn't the caller's. On the hosted service a row the control plane hasn't indexed yet is reported first, and `503` (retry later) if that can't be done. Offer it where `can_delete` is false (moderation tombstones included), and as the fallback after a `DELETE /:id` has failed — deletability is a judgment, and a row it gets wrong must not be stuck on the list                               |
| `DELETE /:id`          | Destroys the bytes, then drops the row. `409` if not deletable (or taken down by moderation). On the hosted service the control plane deletes the bytes, so it can also answer `429` (with `Retry-After`), `502` or `503`; the row is kept and a retry is safe                                                                                                                                                                                                                                                                     |

`/api/uploaders` manages upload destinations (list/select/create/update/delete;
secrets write-only). Standalone serves local files publicly at
`GET /uploads/:key` (no auth, sandboxed CSP). Paste the returned `url` into a
message — the server does the rest.

**Thumbnails.** An image upload answers with its thumbnail. A video or audio
upload gets one only on an instance whose previews decoder can fetch the stored
file, and only after the upload has answered: the `POST` response carries no
`thumbnail_url`, and an `upload-thumbnail` frame (`{uploadId, thumbnail_url}`, the
same value `GET /` then lists) follows a few seconds later. It may never come.
Set the thumbnail of the row whose `id` is `uploadId` when it does, and show
the type icon until then. A frame can cross a list fetch already in flight, so
keep it for the rows that fetch returns. The
same frame arrives for older rows: `GET /` asks the decoder about the video and
audio rows on the page it returns that have no thumbnail yet, one at a time.

**Favourites** (`?favorites=1`) is the user's starred set — a curated quick-access
list, not another page of history, and it behaves differently in two ways worth
coding to. It is ordered by **when the upload was starred**, newest star first,
not by upload id; and because that ordering is incompatible with the `before` id
cursor, the server **ignores `before`** here. There is no way to page this view:
ask for as much of it as you want with `limit` (default 50, ceiling 200) in a
single request, and treat a full response as "there may be more" — a client that
sends `before` gets the same rows back forever. Moderated
(`removed`) uploads are excluded even when starred, since their bytes are gone —
they still appear in an unfiltered `GET /` as tombstones, and can still be
unstarred. `favorites` composes normally with `q` and `kind`.

**Size cap.** `maxUploadBytes` — on the `snapshot` frame and on `GET /api/uploads`
— is the largest **file** this account may send, and the number to compress media
against. **Do not hardcode a cap.** It is the smallest of three ceilings: the
instance ceiling (`uploadCeilingBytes` — 200 MB until the admin raises it on
Admin → Uploaders, with no upper bound; a hosted cell's comes from the operator),
the instance's declared transport limit (`LURKER_MAX_UPLOAD_MB` — what a CDN or
reverse proxy in front of Lurker will pass), and the per-user or operator-baked
uploader cap. None is universal, so a self-hosted instance and a CDN-fronted one
legitimately differ by a lot. The per-user setting (`uploads.image.max_upload_mb`)
has no registry `max`: `0`, its default, means the ceiling, and a stored value
above the ceiling is enforced as the ceiling — bound a settings field with
`uploadCeilingBytes`, not a constant.

It already has the multipart envelope subtracted, so a file at exactly
`maxUploadBytes` still fits inside the request body once the boundaries, part
headers, and `uploaderId` / `progressToken` fields are added. Size the **file**
to it; don't budget for the envelope yourself.

Treat it as advisory, not a contract: it is resolved for the account's **default**
uploader, so a per-upload `uploaderId` override with a tighter policy cap, or an
operator changing the limit mid-session, is still settled by a `413` carrying the
real number. It is refreshed on reconnect, and re-sent on the `settings` frame
whenever the user changes their own cap — so a client that reads it from both
frames never compresses against a stale number.

**Image dimension.** `maxStaticImageDimension` — on the same three carriers as
`maxUploadBytes` — is the longest edge, in pixels, the server keeps of a
**static** image. The pipeline downscales anything larger to fit, then re-encodes
it, so a client may **shrink** a static image to this longest edge before
uploading rather than send pixels the server will throw away (a 48 MP ProRAW is
~100 MB on the wire and ~300 KB once processed). Read this number, never the
`uploads.image.max_dimension` setting: on a hosted instance the operator's limit
overrides the user's, so the setting is wrong exactly where it matters.

- ⚠ **Static images only.** Animated GIF / WebP / APNG skip the resize and are
  stored verbatim, and SVG is a vector passed through as-is. A client that
  downscaled one would flatten an animation to a single frame or rasterize a
  vector. Detect animation from the decoded image (frame count > 1), not from the
  file extension.
- ⚠ **Shrink, don't re-encode.** Keep the source format. The server's re-encode
  owns the output format, the quality and the metadata scrub, all of which are the
  user's or operator's configuration; there is deliberately no format or quality
  field to target.
- **Absent means the server didn't say.** An older server never sends it; upload
  images as-is. Never substitute a default.
- It describes the **default** uploader. A per-upload `uploaderId` override may
  keep more pixels, and pixels shrunk away on the device are gone for good — so
  when you send an override, upload the image as-is and let the server resize it.
  Re-sent on the `settings` frame beside `maxUploadBytes` whenever the user
  changes either limit.

**Imports are capped separately.** `POST /api/imports` has its own, much larger
limit (500 MB) and is **not** bound by the upload ceiling — so
`maxUploadBytes` is the wrong number to check an archive against. Read
`maxImportBytes` from `GET /api/exports/preview` instead. Only the instance's
transport limit is shared between the two, which does mean lowering
`LURKER_MAX_UPLOAD_MB` lowers both. Over-limit archives get a `413` with
`code: "archive_too_large"`; there is no way to compress an archive to fit, so
check before uploading. Sent in chunks (below), an archive is held only to the
500 MB: the preview also carries `maxChunkedImportBytes` and `uploadChunkBytes`.

### Chunked uploads — `/api/upload-sessions`

A single request can't carry a file larger than the smallest request-body limit
between the client and Lurker (Cloudflare passes 100 MB), and one that drops near
the end starts again. An upload session takes the file a chunk per request
instead, and a client that loses its connection asks where the server got to and
carries on from there. Uploads and imports both go this way; what happens to the
finished file is the same as for the single request. A third purpose,
`dcc-send`, uploads a file to become one of the account's DCC files, to send
(§DCC).

| Endpoint             | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /`             | `{purpose: 'upload'\|'avatar'\|'import'\|'dcc-send', size, filename, mime?, uploaderId?}` (`avatar` as on `POST /api/uploads`) → `201` with the session (as `GET`). The size is checked here, before any bytes: `413` over the cap, `409 account_not_empty` for an import, `507` when the server's disk can't take it alongside what other sessions will still write. `uploaderId` is an upload's override. A `dcc-send` needs the DCC send grant (`403`) and is capped by `maxFileBytes` and the storage limit (`413`, `code: "dcc_storage_limit"`), not the upload cap |
| `PUT /:id`           | One chunk as the raw body (`application/octet-stream`), with an `Upload-Offset` header → `{offset}`. At most `chunkBytes`, and never past `size`                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /:id`           | → `{id, purpose, size, offset, chunkBytes, state, result?}`. `state` is `open` (taking chunks), `processing` (complete is handing the file on) or `done`, with `result: {status, body}`: what complete answered                                                                                                                                                                                                                                                                                                                                                          |
| `POST /:id/complete` | `{progressToken?}` → exactly what `POST /api/uploads` or `POST /api/imports` answers, with the same status and errors; for `dcc-send`, `{file}`, the DCC file it became. Asked again once done, it answers the same again                                                                                                                                                                                                                                                                                                                                                |
| `DELETE /:id`        | → `{ok:true}`. Drops the session and its bytes. `409` while a request is working on it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

**The offset is the server's.** A chunk is taken only at the session's current
offset, which is how many bytes it holds. Anything else is a `409` with
`code: "offset_mismatch"` and the real `offset`. A chunk that was cut off partway
leaves what arrived, so after any failure, `GET` the session (or read the
`offset` in the refusal) and send from there. Every refusal about a chunk
carries `offset`. Worth retrying: no answer at all, any `409`, `408`, `429`, and
any `5xx` (`507` is the server's disk filling, `500` its write failing).
`409 session_busy` means another request for the session is still running
(often the one your client gave up on), so wait and ask again. A `413` and a
`404` (no such session, or not yours) are final. A chunk can stall without
erroring when a network change leaves the connection half-open, so give up on
one that sends nothing for a while and ask the session.

**Complete can outlast the connection.** Handing on a large file takes time (a
500 MB import runs for minutes), longer than a proxy may wait (Cloudflare gives
up at 100 s). So the session keeps the answer: when complete's own response is
lost, times out or is a `409 processing`, `GET` the session until it is `done`
and read `result`; a `result.status` outside 2xx is the refusal the request
would have been. Don't `DELETE` a session you are still waiting on.

**Sizes.** `uploadChunkBytes` (on the `snapshot`, the `settings` frame beside
`maxUploadBytes`, and `GET /api/uploads`) is the largest chunk, and the same
number as a session's `chunkBytes`: 16 MiB, or less behind a proxy that declared
a smaller limit. `maxChunkedUploadBytes` is the largest file a session takes:
`maxUploadBytes` without the transport limit, so it is the number to compress
media against when you upload in chunks. Neither is bound by anything but the
instance ceiling and the account's own cap, so on a self-host with the ceiling
raised a chunked upload can be far larger than what the proxy passes. A file that fits in one chunk gains
nothing from a session; send it with `POST /api/uploads`. **Absent means the
server has no sessions**: upload in one request, as before.

A session survives a server restart; one cut off mid-complete by the restart
ends `done` with a `500` result, and the file has to be sent again. A session
idle for a day (counted from its last chunk, or from when it was done) is
removed, bytes and all.

### DCC — `/api/dcc` (self-hosted only)

DCC needs the instance switch (`features.dcc`) and, per account, an admin's
grant. It is granted in three parts: **chat**, **receive** (files) and **send**
(files). With the instance switch off, every route but `/config` is 403. With it
on, a grant is needed only to START something: `POST /:id/accept` needs receive,
`POST /chat` needs chat, `POST /send` and a `dcc-send` upload session need send,
and each is 403 without it. Reading (`GET /`, `GET|HEAD /:id/file`)
and stopping (`POST /:id/reject|cancel`, `POST /chat/close`) need no grant,
because revoking one stops what starts next and what an account received stays
its own.

`GET /config` answers either way: `{chat, receive, send}`, plus `maxFileBytes`,
`allowPrivateHosts`, `canListen`, `usedBytes` and `limitBytes` when `receive` or
`send` is true (`maxFileBytes` 0 for no cap; `limitBytes` null for no storage
limit; `canListen` false when the server has no public address and port range,
so a file send goes passive, and a peer's passive offer fails at accept). A transfer that would take the account over its
limit fails at accept, with the reason in the row's `error`. A client shows chat
actions only when `chat` is true, receiving actions only when `receive` is, and
sending only when `send` is.

A transfer row's `direction` is `recv` or `send`. A send's states are `offered`
(waiting for the peer) and `sending`, then `completed`, `failed` (its `error`
says why, among them an offer not accepted within 5 minutes), `rejected` (the
peer declined) or `cancelled`; a client that doesn't know a state shows it as
it is. A send's `file_id` is the file it sends and its `received_bytes` what the
peer has confirmed; it never has a `destination_path`.

A row's `secure` is 1 when the transfer runs over TLS — KVIrc's `SSEND`, which
is `SEND` with the connection wrapped in TLS and nothing else changed — and 0
otherwise. A client shows it ("secure") so the user knows the peer asked for
it; the same transfer controls apply. Nothing about the peer is verified: it
is encryption, not identity.

A transfer row's `network_id` is null once its network was deleted: the row,
and any file it owns, stay the user's. A row has a file while its
`destination_path` is non-null (never show the path itself); a resume moves a
partial to the newer row, and a delete clears it. A completed transfer's file
is one of the account's **files** (below), named by the row's `file_id`.

**Files.** A file the account receives is kept on the server, apart from the
transfer that brought it, until the user deletes it; nothing expires. Files
count against the storage limit, as does the partial of a transfer that
hasn't finished. `GET /files` → `{files: [{id, name, size, origin, created_at,
transfer_id, peer_nick, network_id, crc_status}]}`, newest first; `origin` is
`received` (with the peer and network it came from, and the transfer while that
is still on the list) or `uploaded` (through a `dcc-send` upload session).
`crc_status` is how a received file checked out, kept from its transfer:
`ok` and `mismatch` against the CRC32 in its name, `absent` when the name
carried none, `unverified` when a resumed file couldn't be read back to check.
A resume is checked by reading the whole file back, the transfer in state
`verifying` meanwhile. Null for an upload.
`GET /files/:id/file` downloads one, as `GET /:id/file` does (410 when it is
gone from disk). `DELETE /files/:id` → `{ok: true}` removes it, except while it
is offered to someone or being sent (409); the transfer
that received it stays, its `file_deleted_at` set. Live: a `dcc-file` frame
(`{file}`) when one is kept or changes (its transfer cleared from the list),
`dcc-file-deleted` (`{id}`) when one goes, from any route. Needs no grant.

`GET /?limit` list · `POST /:id/accept|reject|cancel`. Live updates via
`dcc-transfer` frames; a transfer's bytes move over IRC, not HTTP. The list
always holds every open row (still active, or holding a partial download)
however old, then the newest finished ones up to `limit`.

**The XDCC queue.** One queue per bot on a network, every bot's running at
once. A queued pack is a transfer row in state `queued`, with `pack` (the pack
number), `queue_seq` (its place: the lowest queued one goes next), `attempt`
(2 on the one automatic retry), `requested_at` and `bot_acked_at`. The server
asks a bot for its next pack (`XDCC SEND #<n>`, sent as the user's own line in
the bot's DM) only once nothing of that bot's is out; the row is then
`requested`. A private NOTICE or PRIVMSG from the bot refusing it (`Invalid
Pack Number`, `denied`, a full queue) fails it; any other sets `bot_acked_at`,
and the request then waits for the bot's offer up to 12 hours. A request the
bot doesn't answer within 2 minutes fails, its `error` saying the bot never
answered. A pack that fails is queued once more, at the back, resuming its
partial, unless the bot refused it or this server did for a reason that would
hold again (too big, over the storage limit, a blocked address). A disconnect,
or a fresh connection, puts a request that was out back at the front.
A user's own typed `xdcc send #N` to a bot joins its queue as the request out.

`POST /xdcc` (`{networkId, nick, packs: number[]}`, at most 500) queues packs
and returns `{transfers}`, the rows queued; a pack already waiting or out for
that bot is skipped. Needs receive. `POST /xdcc/remove` (`{networkId, nick,
packs: number[] | null}`) takes packs out, or with `null` the bot's whole queue,
and returns `{removed}`; a queued row is deleted (`dcc-transfers-cleared`), one
already out is cancelled. Cancelling a pack out tells the bot (`XDCC REMOVE` for
a request, `XDCC CANCEL` for a download). Needs no grant. `POST /:id/retry`
queues a pack that ended without its file again, at the FRONT, and returns
`{transfer}` (the new row); 409 for a row that isn't a failed pack. Needs
receive. Queueing and retrying answer 409 when the network has no connection;
removing works without one.

**Status lines.** What happens to a transfer (offered, received, failed,
refused, queued) is kept as a message of type `dcc` in the peer's DM, with
`text` — an offer from a stranger opens a DM with them, as their PM would.
`dcc` lines don't count toward unread and never notify; progress isn't
written as lines. A client that doesn't know the type may skip it.

`DELETE /:id` → `{ids}` clears a finished transfer from the list. Its kept file
stays. A partial it still holds (`received_bytes` > 0, no `file_id`) is deleted
with it, but only with `?partial=delete`, sent once the user has confirmed;
without it the answer is 409 with `partial: true`. 409 too while the transfer
is still active (cancel it first). `POST /clear` → `{ids}` clears every finished
transfer except one still holding a partial. Both publish
`dcc-transfers-cleared` (`{ids}`), and a `dcc-file` for each kept file whose
transfer went. Need no grant.

`GET /:id/file` downloads a `completed` transfer's file (attachment,
`application/octet-stream`, HTTP Range). 409 while the transfer is not
`completed`; 410 when the row is but the file is gone from the server.

`DELETE /:id/file` removes a finished transfer's file (a completed transfer's
kept file, or a failed or cancelled one's partial) from the server and returns
`{transfer}`. The
row stays, with `file_deleted_at` set. 409 while the transfer is still active
(cancel it first), and for a send, whose file is deleted under Files; 404 when
there is no file. Needs no grant.

`POST /send` (`{networkId, nick, fileId, passive?, secure?}`) offers one of the account's
files to a peer and returns `{transfer}`, `offered`. The rest arrives as
`dcc-transfer` frames, and as `dcc` lines in the peer's DM. Active by
default: the server listens on a port and the peer connects. `passive: true`
asks the peer to listen and the server connects to them instead. The server
makes the offer passive by itself when it can't listen (`canListen` false).
`secure: true` offers an `SSEND`, the transfer over TLS; the row's `secure` is
then 1. 400
for a channel, 404 for a file that isn't the account's, 409 when the network
isn't connected or goes through a proxy, and 410 when the file is gone from disk. A
peer's RESUME is answered and the send starts where it asked.

`POST /chat` (`{networkId, nick, passive?, secure?}`) opens a DCC CHAT, over TLS
(KVIrc's `SCHAT`) when `secure` is true; `POST /chat/close`
(`{networkId, nick}`) ends one. Both return as soon as the offer is away — a DCC
handshake takes as long as the peer takes to answer, so the outcome arrives as
notices in the chat's own buffer rather than in the response. Closing the `=nick`
buffer (`close-buffer`) also does what `POST /chat/close` does, as irssi and
WeeChat do when a DCC chat's window closes.

**An inbound offer is never auto-accepted.** It is recorded and surfaced as a
notice, and `POST /chat` for that peer accepts it instead of making a
counter-offer (the same doubling irssi's `/dcc chat <nick>` has), while
`POST /chat/close` declines it. Accepting is what makes the server dial an
address the peer chose, so it stays a deliberate act — as it is in WeeChat
(`xfer.file.auto_accept_chats`, off) and irssi (`dcc_autochat_masks`, empty).
Offers expire after ten minutes.

A DCC chat is surfaced as a buffer named `=nick` (the irssi convention), with
`kind: "dcc"`. **A `=` target is a buffer name, not an IRC target**: the server
routes anything sent to one over the direct socket instead of the wire, and such
buffers are deliberately absent from the bouncer's playback, CHATHISTORY TARGETS
and read markers, and from the MCP `list_buffers` surface. A client should treat
`kind: "dcc"` as its own thing rather than folding it into `dm` — a DCC peer has
no presence, so probing one is both meaningless and a way to put a non-nick on
the wire. For the same reason a `ctcp` frame naming a `=` target is refused (a
CTCP rides IRC), with a `ctcp` warning in the issuing buffer that names the nick
to use instead. A client defaulting a bare `/ping` to the current buffer should
default to the chat's peer.

Sessions are process-bound: a chat survives a reconnect (the socket is
independent of IRC) but not a server restart, while the buffer and its history
persist. Sending into a chat the server no longer holds fails and says so in the
buffer.

Three ephemeral events, each targeting the network's `:server:` buffer and naming
the peer in `from` (not `target`), carry DCC chat state to a client:

| Event                   | Fields                      | Meaning                                                        |
| ----------------------- | --------------------------- | -------------------------------------------------------------- |
| `dcc-chat-offer`        | `from`, `passive`, `secure` | A peer offered a chat; nothing is dialled until accepted.      |
| `dcc-chat-offer-closed` | `from`                      | That offer is gone — accepted, declined, expired or torn down. |
| `dcc-chat-state`        | `from`, `live`, `secure`    | A session with `from` opened (`true`) or ended (`false`).      |

`secure` is true for a chat over TLS (an `SCHAT`): the offer asked for it, or
the session runs (or ran) that way. A client may say so where it names the
chat; the server's own notices in the `=nick` buffer already do. Accepting such
an offer needs nothing extra — `POST /chat` for that peer takes it as offered,
while `POST /chat` with `secure: true` against a pending PLAIN offer is refused
with a notice rather than opening the chat in the clear. The snapshot's
`dccChats` carries nicks only; the subset over TLS rides beside it as
`dccSecureChats` (peer display nicks), so a reloaded client can still mark a
live chat secure. A session's end arrives as `live: false` with its `secure`
still set; a client that offers to start the chat again should offer the same
kind, since a plain re-offer would carry on in the clear.

An offer surface should be retired on `dcc-chat-offer-closed` rather than on a
timer, so it never outlives the offer it names. That event can be missed — the
client's socket drops, or the server restarts, while an offer is pending — so the
offers still awaiting an answer also ride every snapshot, as `dccChatOffers` (peer
display nicks) on each network's state. Reconcile against it on every snapshot and
retire anything no longer listed; otherwise a stale offer's Accept action sends the
peer a _new_ offer instead.

The current set of live sessions also rides every snapshot, as `dccChats` (peer
display nicks) on each network's state — **including a disconnected network's**,
because a chat outlives its IRC link. A client should seed from the snapshot and
apply `dcc-chat-state` on top; the events alone leave a freshly loaded client
unable to tell a live chat from a dead one. Whether a chat is live is independent
of the network's `state`, which is the reverse of a DM: a DM's peer reads as
offline the moment our link drops, a DCC chat does not.

### Export / import

`GET /api/exports/preview` · `POST /api/exports` (`{include_messages}`, allowed
while paused, → `202 {job}`, progress via `export` frames) ·
`GET /api/exports/:id/download` (`.lurk` archive, Range-capable) ·
`POST /api/imports` (multipart, field **`archive`**, ≤500 MB; `409
account_not_empty`), or an upload session with `purpose: 'import'` (§Chunked
uploads). A mobile/TUI client can skip all of this.

Chat logs as plain text are a second kind of export job, separate from the
`.lurk`: `POST /api/exports/logs` with `{scope: 'buffer', bufferId}`,
`{scope: 'network', networkId}` or `{scope: 'all'}` → `202 {job}` (`200` with
`alreadyRunning` and the in-flight job when one is building; `404` when the
buffer or network isn't the caller's; `409 nothing_to_export`). Progress comes
on `log-export` frames, `GET /api/exports/logs/latest` returns the newest job,
and the finished zip (a folder per network, a `.txt` per buffer) is fetched
from the same `GET /api/exports/:id/download`. It is kept for 7 days, and a new
one replaces it. It holds what the message list would show, in the list's
order: lines the user's ignore rules hide are left out, as is the text of a
deleted message. Times are in the user's `system.timezone`.

### Out of scope for third-party clients

- `/api/admin/*` — admin panel (users, invites, presence, instance uploaders/
  networks). Admin-gated; build against it only if you're making an admin tool.
- `/api/api-tokens` (standalone only) and `/mcp` — API tokens are a _separate_
  Bearer namespace for MCP/automation. **They cannot open the WS**; don't
  confuse them with session tokens or with OAuth access tokens (§3.2), which
  `/mcp` also accepts.
- `/api/node/*` (node edition) — control-plane internal, fleet-secret gated.

---

## 11. Push notifications

`GET /api/push/config` → `{publicKey, transports, relay?}` where
`transports ⊆ ['webpush','apns','fcm']`, **filtered to what this server can
actually deliver**. This is the source of truth — check it before asking the OS
for notification permission. `relay` appears only when the admin has turned on
the self-hosted push relay (see below).

| Endpoint                                  | Notes                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/push/devices`                  | `{token, transport: 'apns'\|'fcm'}` → `201`. Token validated by shape only. `503` if the transport isn't configured server-side                                                 |
| `DELETE /api/push/devices`                | `{token}` — **call before `POST /api/auth/logout`**, while the session still authenticates                                                                                      |
| `POST/GET/DELETE /api/push/subscriptions` | Web Push (VAPID) subscription CRUD                                                                                                                                              |
| `POST /api/push/heartbeat`                | `{endpoint}` — Web Push liveness. Answers `{present, enabled}`: the row exists; pushes are still sent to it                                                                     |
| `GET /api/push/log?limit=&before=`        | `{log: [...]}` — the caller's push log (#1272): one row per push attempt, newest first, 7 days. `limit` 1–1000 (default 100); `before=<id>` pages older                         |
| `GET /api/push/clients`                   | `{clients: [{userAgent, connectedAt, visible}]}` — the caller's open sockets, as the push gate sees them                                                                        |
| `POST /api/push/test`                     | → `{sent, dropped, devices, disabled}`. A `kind: 'test'` push to every enabled device, skipping every gate; logged like any other. `429` + `Retry-After` within 5 s of the last |

A push log row is `{id, at, kind, network_id, network_name, target, nick,
message_id, outcome, reason, transport, device, status}`. `outcome` is `sent`
(one row per device; `status` is the push service's HTTP status — the relay's
`201` means APNs/FCM accepted it), `failed` (`reason` is the sender's verdict
and diagnostic) or `suppressed` (`reason` names the gate: `visible_client`,
`kind_disabled`, `manual_away`, `quiet_hours`, `oversize`, `relay_off`,
`unconfigured`). An account with no device registered gets no rows at all. A
row never carries the message text. New reasons may appear; show an unknown
one as-is.

A `kind: 'test'` push carries `title` and `body` like any other, and
placeholder routing keys (`networkId: 0`, `target: 'test'`, no `bufferId`) so
every parser accepts it. There is nothing to open: a tap should do nothing
beyond showing the app.

> ### ⚠ Native push is effectively first-party-only today
>
> APNs/FCM delivery requires the **server** to hold push credentials for the
> _specific app_ a device token belongs to — the `.p8` signing key + bundle ID
> for iOS, the Firebase service account for Android. The hosted lurker.chat
> cells carry the official Lurker apps' credentials; therefore:
>
> - **Official clients + app.lurker.chat: push works.**
> - **Official clients + self-hosted: no native push** — the instance doesn't
>   (and can't) have the official signing keys. `GET /api/push/config` on a
>   self-hosted box reports `['webpush']` at most.
> - **Third-party clients: no native push anywhere.** This is structural, not a
>   policy gate: registration isn't checked against client identity, so on
>   hosted your `POST /api/push/devices` may return `201` — and delivery will
>   then _silently fail_, because the server signs with the official app's
>   credentials and APNs/FCM reject tokens belonging to a different app. Don't
>   burn hours debugging this; it cannot work.
>
> A **notification relay for self-hosters** (push.lurker.chat, a Web Push
> push service that forwards to the **official** apps over APNs/FCM) is being
> built. A server's admin opts in under Admin → Notifications; only then does
> `GET /api/push/config` include `relay` (the relay's origin). An official app
> contacts the relay only when that field is present. While the relay is off,
> `POST /api/push/subscriptions` refuses an endpoint on the relay's origin with
> `403`, and turning it off deletes the existing ones. A relay endpoint names a
> device the way a native token does, so registering one that another account
> holds moves it to the new account instead of answering `409`. The relay does
> not serve third-party clients.
>
> What third-party clients _can_ do today: **Web Push** works on any instance
> for browser-based clients; a TUI doesn't need push at all (it only matters
> when no client is attached — and presence gating already suppresses push
> while your client is visible). A native third-party app should treat
> "no push" as its baseline and lean on the `?since=` resume for fast catch-up.

Notification payload detail (for official-app parity): `networkId` and `target`
ride at the payload top level beside `aps`/`data` for tap-routing, and pushes
revise the OS badge — your client recomputes the true badge from `read-state`
(§9.4).

---

## 12. A minimal viable client

What the iOS app actually ships with (`FrameParser.parseWs`,
`LurkerStore.reduce`) — a useful floor for a v1:

- **Receive frames (7):** `snapshot`, `backlog`, `history`, `irc`,
  `read-state`, `send-result`, `error` — everything else safely ignored.
- **`irc` types rendered:** `message`, `action`, `notice`, `error`, `system`,
  `join`, `part`, `quit`, `nick`, `kick`, `mode`, `topic`, `motd`, `invite`
  (plus `channel-topic` for state). Unknown → drop.
- **Send verbs (8):** `presence`, `send`, `history` (`before`/`latest`; add
  `countBy:'renderable'` if you consolidate, `'chat'` if you hide events — §8),
  `mark-read`, `mark-all-read`,
  `join`, `open-buffer`, `close-buffer`. Hydrate with `{mode:'latest'}`, never
  with `open-buffer` — §4.3 for why that's the difference between reading a
  buffer and reopening it on every device the user owns.
- **REST (4):** `POST /api/auth/login/token` (or the CP login), `GET
  /api/networks`, `POST /api/auth/logout`, and optionally `GET
  /api/push/config`.

Known first-party gaps at this tier (fine to share): nicklist only as of last
snapshot (no live `names`/`member-update` patching), no typing/peer-presence,
no slash commands. **Slash commands are parsed client-side** — the server does
not interpret `/` in `send` text. Either implement a command table (translate
to typed verbs; fall back to `{type:'raw'}` for the rest — see
`MessageInput.vue:2670` for the reference table) or expose UI verbs directly
like iOS does. `/ns`/`/cs` style credential commands should go over `raw`
without local echo.

Suggested build order: config check → token mint → `GET /api/networks` → socket

- snapshot burst → render buffers/shells → hydrate on open → send with echo
  rendering → `mark-read` → resume cursor → reconnect policy → the §9 rules as
  you hit them.

---

## 13. Source-of-truth map

| Area                                                     | Files                                                                                                                                |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| WS upgrade, auth, snapshot burst, verb dispatch, fan-out | `server/services/ws/wsHub.ts`                                                                                                        |
| IRC event production, network snapshot blob              | `server/services/irc/ircConnection.ts`, `server/services/irc/ircManager.ts`                                                          |
| Protocol version & compat rules                          | `server/protocol.ts`, `server/routes/config.ts`                                                                                      |
| Message shape & id sequence                              | `server/db/messages.ts`                                                                                                              |
| Session auth (cookie + Bearer)                           | `server/middleware/auth.ts`, `server/routes/auth.ts`, `server/db/sessions.ts`                                                        |
| REST routers                                             | `server/routes/*.ts` (mounted in `server/app.ts`)                                                                                    |
| Shared portable data                                     | `shared/settingsRegistry.ts`, `shared/urlPattern.ts`                                                                                 |
| Reference web client                                     | `vue_client/src/composables/useSocket.ts`, `vue_client/src/stores/buffers.ts`, `vue_client/src/components/composer/MessageInput.vue` |
| Reference native client                                  | `lurker-ios/LurkerKit` (`LurkerClient.swift`, `LurkerStore.swift`, `FrameParser.swift`)                                              |
