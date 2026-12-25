// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import type { Network } from '../db/networks.js';
import {
  listNetworksForUser,
  getNetwork,
  createNetwork,
  updateNetwork,
  deleteNetwork,
  reorderNetworks,
  setNetworkClientCert,
} from '../db/networks.js';
import {
  generateClientCert,
  describeClientCert,
  validateClientCertPair,
  isClientCertProblem,
  clientCertBundle,
} from '../utils/clientCert.js';
import { listChannelsForNetwork, seedAutojoinChannel } from '../db/buffers.js';
import ircManager from '../services/irc/ircManager.js';
import {
  isNetworkHostAllowed,
  hostAllowedChecker,
  mayUseProxy,
  networkRefusal,
  networkRowRefusal,
} from '../services/networkPolicy.js';
import { validateProxy, isProxyProblem } from '../../shared/proxy.js';
import { parseChannelNames } from '../../shared/channels.js';
import {
  fanOutToUser,
  favoritesChangedFrame,
  categoriesChangedFrame,
} from '../services/ws/wsHub.js';
import { renumberFavorites } from '../db/favoriteBuffers.js';
import { dropXdccQueue } from '../db/dccTransfers.js';
import {
  clearNetworkMetadata,
  networkMetadataValues,
  saveNetworkMetadataMany,
} from '../db/networkMetadata.js';
import { ownMetadataToSave, sizedAvatarUrl } from '../services/irc/ircMetadata.js';
import { avatarClientUrl } from '../services/media/avatarProxy.js';
import { singleLine } from '../services/verbs/args.js';

const router = Router();
router.use(requireAuth);
// Paused accounts are read-only (every connect/reconnect/join/part and all
// network-config mutation here is blocked while GET listing still renders the
// sidebar). The write block lives centrally in requireAuth — see #573.

// `default_channel` is a channel list, matching IRC's own JOIN syntax ("JOIN #a,#b") —
// the onboarding flow and `/network add -channel` both send several at once.
// `parseChannelNames` has the rules: commas or whitespace, case-insensitive repeats,
// and a # for bare names (sweep L17).

// A stored certificate that won't parse is NOT the same as no certificate: the
// dial path refuses to connect while one is attached, so rendering it as null
// would leave the user looking at a network that says it has no certificate and
// refuses to connect because of one. Say it is unusable instead, and let the UI
// offer the one thing that helps — removing it.
function describeStoredPair(
  certPem: string | null,
  keyPem: string | null,
): ReturnType<typeof describeClientCert> | { unusable: true } | null {
  if (!certPem && !keyPem) return null;
  // Half a pair can't complete a handshake, so the dial refuses on it just as
  // it does on one that won't parse. Same answer here, for the same reason.
  if (!certPem || !keyPem) return { unusable: true };
  try {
    return describeClientCert(certPem);
  } catch {
    return { unusable: true };
  }
}

// `isAllowed` is injectable so a caller mapping over several networks can resolve
// the (instance-global) policy once instead of re-reading it per row.
/** Check a proxy arriving in a create or update body, and answer with the HTTP
 *  status the route should send. `null` means nothing is wrong.
 *
 *  Shared by POST and PATCH because they must refuse identically: a rule
 *  enforced on one and not the other is a rule you can edit your way around,
 *  which is how the host lockdown was nearly bypassed before its PATCH arm was
 *  added. */
function proxyBodyProblem(
  body: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
  userId: number,
): { status: number; error: string } | null {
  const KEYS = [
    'proxy_enabled',
    'proxy_type',
    'proxy_host',
    'proxy_port',
    'proxy_username',
    'proxy_password',
  ];
  if (!KEYS.some((k) => k in body)) return null;
  // ⚠ Validate the row as it WILL BE, not the body as it arrived. A PATCH is
  // partial: `{proxy_enabled: true}` on a network whose host and type are
  // already stored is the ordinary way to switch a configured proxy back on,
  // and validating the body alone would refuse it for having no type.
  const merged = (key: string): unknown => (key in body ? body[key] : existing?.[key]);

  // ⚠⚠ The lockdown refuses a proxy being SET, not a body that merely mentions
  // one. The network form sends all six columns on every save — it has to, since
  // that is the only way it can send `proxy_enabled: false` — so gating on key
  // presence made every save on a locked-down instance 403: renaming a network,
  // changing a nick, creating one from an admin preset. Worse, it trapped a user
  // whose stored proxy the connect path now refuses, because turning it off is
  // itself a body that mentions a proxy. Two consequences fall out:
  //
  //   - a request that leaves the network UNPROXIED is always allowed. Turning
  //     one off must never be the thing you are not permitted to do.
  //   - a request that changes nothing about the proxy is allowed even when the
  //     network is proxied, so an unrelated edit still saves. The dial is
  //     refused separately (ircConnection.proxyBlockedReason), which is where
  //     that policy belongs.
  const enabling = !!merged('proxy_enabled');
  // ⚠ Compared by MEANING, not by JS identity. A client may legitimately send
  // the port as a string (validateProxy accepts one) and the type in any case
  // (it lowercases), so a raw `!==` reads `'9050'` vs stored `9050` — or
  // `'SOCKS5'` vs `'socks5'` — as a change, and under lockdown that 403s a save
  // that altered nothing. `''` and null are likewise the same "not set" to the
  // columns, so a form sending empty strings over nulls is not a change either.
  const norm = (key: string, v: unknown): string => {
    if (v === null || v === undefined) return '';
    if (key === 'proxy_enabled') return v ? '1' : '';
    if (key === 'proxy_port') return String(Number(v));
    if (key === 'proxy_type') return String(v).toLowerCase();
    return String(v);
  };
  const changed = KEYS.some((k) => k in body && norm(k, body[k]) !== norm(k, existing?.[k]));
  if (enabling && changed && !mayUseProxy(userId)) {
    return {
      status: 403,
      error: 'this server does not allow connecting through a proxy of your own',
    };
  }

  // Only validate what will actually be dialled through. Clearing the fields,
  // or filling them in while leaving the network direct, is not an error — the
  // form saves a half-finished proxy the same way it saves a half-finished
  // anything, and `proxy_enabled` is what decides.
  if (!enabling) return null;
  const checked = validateProxy({
    type: merged('proxy_type') as string | null,
    host: merged('proxy_host') as string | null,
    port: merged('proxy_port') as number | null,
    username: merged('proxy_username') as string | null,
    password: merged('proxy_password') as string | null,
  });
  return isProxyProblem(checked) ? { status: 400, error: checked.error } : null;
}

function networkPayload(
  network: Network | undefined | null,
  isAllowed?: (host: string) => boolean,
  proxyOk?: boolean,
): Record<string, unknown> | null {
  if (!network) return null;
  // Judged for the row's OWNER: the instance lockdown and their own account
  // restrictions both decide whether this row can connect, and so does a
  // proxy of their own on an account held to a host list.
  isAllowed ??= (host: string) => isNetworkHostAllowed(host, network.user_id);
  proxyOk ??= mayUseProxy(network.user_id);
  // client_key is destructured to keep it OUT of `safe` — the private key leaves
  // the server through exactly one route, and never in a listing — and because
  // whether it is THERE decides what the payload says about the pair.
  const {
    server_password,
    sasl_password,
    client_cert,
    client_key,
    // Destructured OUT of `safe` so the raw columns can never ride along: the
    // password is a secret, and the rest is re-shaped below into one `proxy`
    // object the client reads instead of six loose fields.
    proxy_type,
    proxy_host,
    proxy_port,
    proxy_username,
    proxy_password,
    // Server bookkeeping (#1588): what the bulk connect paths skip. Clients read
    // whether a network is connected from its state, not from this.
    user_disconnected: _userDisconnected,
    ...safe
  } = network;
  return {
    ...safe,
    tls: !!network.tls,
    trusted_certificates: !!network.trusted_certificates,
    autoconnect: !!network.autoconnect,
    flood_protection: !!network.flood_protection,
    collapsed: !!network.collapsed,
    hide_muted: !!network.hide_muted,
    has_password: !!server_password,
    has_sasl_password: !!sasl_password,
    // CertFP (#459). Neither PEM is in the payload: the key is a secret, and the
    // certificate on its own is of no use to the UI, which needs the digests to
    // paste at NickServ. `null` means no certificate; `{unusable: true}` means
    // there is one and it doesn't parse (archive import writes these columns
    // verbatim, so that is reachable without anyone pasting anything).
    client_cert: describeStoredPair(client_cert, client_key),
    // The proxy set (#303), with the password reduced to a boolean — the same
    // contract server_password and sasl_password have. This is what makes the
    // stored shape parts rather than a URL: with parts the form can offer
    // "leave blank to keep", which a redacted URL cannot.
    proxy:
      proxy_host || proxy_type
        ? {
            enabled: !!network.proxy_enabled,
            type: proxy_type,
            host: proxy_host,
            port: proxy_port,
            username: proxy_username,
            has_password: !!proxy_password,
          }
        : null,
    // Channel rows in the retired channels-table wire shape (`joined` is the
    // autojoin flag), sourced from the buffers registry.
    channels: listChannelsForNetwork(network.id).map((b) => ({
      id: b.id,
      network_id: network.id,
      name: b.target,
      joined: b.autojoin ? 1 : 0,
      created_at: b.createdAt,
      key: b.key,
    })),
    // True when the admin has locked the instance down and this network's host
    // isn't on the list (#298). The row survives untouched — it just can't
    // connect — so the client needs this to say why, rather than leaving the user
    // to click Connect and watch nothing happen.
    blocked: !isAllowed(network.host) || (!!network.proxy_enabled && !proxyOk),
  };
}

router.get('/', (req: Request, res: Response) => {
  const isAllowed = hostAllowedChecker(req.user!.id);
  const proxyOk = mayUseProxy(req.user!.id);
  const networks = listNetworksForUser(req.user!.id).map((n) =>
    networkPayload(n, isAllowed, proxyOk),
  );
  res.json({ networks });
});

// Not an async handler, for the reason attachCertificate documents: the async
// body answers its own failures so the promise handed back never rejects.
router.post('/', (req: Request, res: Response) => {
  void createAndConnect(req, res);
});

async function createAndConnect(req: Request, res: Response): Promise<void> {
  try {
    await createAndConnectInner(req, res);
  } catch (err) {
    console.error('[lurker] network create failed:', err);
    res.status(500).json({ error: 'failed to create the network' });
  }
}

async function createAndConnectInner(req: Request, res: Response): Promise<void> {
  const {
    name,
    host,
    port,
    tls,
    trusted_certificates,
    nick,
    username,
    realname,
    server_password,
    autoconnect,
    sasl_account,
    sasl_password,
    default_channel,
    connect_commands,
    // CertFP at creation (#459). Every network's instructions are the same
    // shape — connect with the certificate, then register it from that
    // connection — so a certificate attached after the fact means the first
    // connect is the one connect that can't do the registering. Both ways of
    // getting one are offered here for that reason, not just minting: someone
    // arriving from another client has a pair already, and making them create
    // the network first would waste the same connect.
    generate_client_cert,
    client_cert,
    client_key,
    proxy_enabled,
    proxy_type,
    proxy_host,
    proxy_port,
    proxy_username,
    proxy_password,
    flood_protection,
  } = req.body || {};
  if (!name || !host || !nick) {
    res.status(400).json({ error: 'name, host, and nick are required' });
    return;
  }
  const refusal = networkRefusal(host, req.user!.id);
  if (refusal) {
    res.status(403).json({ error: refusal });
    return;
  }
  const proxyProblem = proxyBodyProblem(req.body || {}, undefined, req.user!.id);
  if (proxyProblem) {
    res.status(proxyProblem.status).json({ error: proxyProblem.error });
    return;
  }
  // Checked before anything is written: a network that exists but couldn't be
  // given the certificate that was asked for is a worse answer than no network.
  const importing = !!(client_cert || client_key);
  if (generate_client_cert && importing) {
    res
      .status(400)
      .json({ error: 'send either generate_client_cert or a cert/key pair, not both' });
    return;
  }
  if ((generate_client_cert || importing) && !tls) {
    res.status(400).json({
      error: 'a client certificate can only be used on a TLS network — enable TLS first',
    });
    return;
  }
  let imported: { cert: string; key: string } | null = null;
  if (importing) {
    const validated = validateClientCertPair(client_cert, client_key);
    if (isClientCertProblem(validated)) {
      res.status(400).json({ error: validated.error });
      return;
    }
    imported = validated;
  }

  const network = createNetwork(req.user!.id, {
    name,
    host,
    port,
    tls,
    trusted_certificates,
    nick,
    username,
    realname,
    server_password,
    autoconnect,
    sasl_account,
    sasl_password,
    connect_commands,
    proxy_enabled,
    proxy_type,
    proxy_host,
    proxy_port,
    proxy_username,
    proxy_password,
    flood_protection,
  });
  if (!network) {
    res.status(500).json({ error: 'failed to create network' });
    return;
  }
  // BEFORE startNetwork, deliberately: the certificate is presented during the
  // TLS handshake, so one attached after the dial would miss the very connect
  // the user needs it on.
  const pair =
    imported ??
    (generate_client_cert ? await generateClientCert(network.nick || network.name) : null);
  const withCert = pair
    ? (setNetworkClientCert(network.id, req.user!.id, pair) ?? network)
    : network;
  for (const channel of parseChannelNames(default_channel)) {
    seedAutojoinChannel(req.user!.id, network.id, channel);
  }
  // Creating a network is an explicit "Save & connect" action, so connect now
  // regardless of `autoconnect`. The `autoconnect` flag governs only whether a
  // network is connected automatically at cold-start (connectScheduler /
  // ircManager.initAll) and on un-pause resume — not whether this initial,
  // user-initiated setup connects.
  // Announced first, so a bouncer client hears of the network before its state.
  ircManager.networkChanged(req.user!.id, network.id);
  ircManager.startNetwork(req.user!.id, network.id);
  res.status(201).json({ network: networkPayload(withCert) });
}

// Rewrite sidebar order for the caller. Body: { ids: [n1, n2, ...] } in the
// new order. Must match the user's current set exactly — partial reorders
// rejected with 409 so the caller refetches and tries again.
router.post('/reorder', (req: Request, res: Response) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (!ids) {
    res.status(400).json({ error: 'ids array required' });
    return;
  }
  const isAllowed = hostAllowedChecker(req.user!.id);
  const next = reorderNetworks(req.user!.id, ids);
  if (next === null) {
    const networks = listNetworksForUser(req.user!.id).map((n) => networkPayload(n, isAllowed));
    res.status(409).json({ error: 'network set mismatch', networks });
    return;
  }
  const networks = listNetworksForUser(req.user!.id).map((n) => networkPayload(n, isAllowed));
  fanOutToUser(req.user!.id, { kind: 'networks-changed' });
  res.json({ networks });
});

router.patch('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const existing = getNetwork(id, req.user!.id);
  if (!existing) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  // Editing the host has to clear the same bar as creating one, or the lockdown
  // is a formality: create an approved network, then point it anywhere. Only a
  // *changed* host is checked — an existing off-list network stays editable
  // (rename it, fix its nick) even while it's blocked from connecting, since the
  // policy blocks connections, not custody of the row.
  const nextHost = (req.body || {}).host;
  if (typeof nextHost === 'string' && nextHost.toLowerCase() !== existing.host.toLowerCase()) {
    const refusal = networkRefusal(nextHost, req.user!.id);
    if (refusal) {
      res.status(403).json({ error: refusal });
      return;
    }
  }
  // Turning TLS off on a network that carries a client certificate would leave
  // it permanently unconnectable — there is no handshake to present the
  // certificate in, so every dial is refused — and the certificate cannot be
  // cleared through this route (it isn't on the allowlist). Refuse the edit and
  // name the order to do it in.
  const body = req.body || {};
  if ('tls' in body && !body.tls && existing.client_cert) {
    res.status(400).json({
      error:
        'remove this network’s client certificate before turning TLS off — a certificate can only be presented over TLS',
    });
    return;
  }
  const proxyProblem = proxyBodyProblem(
    body,
    existing as unknown as Record<string, unknown>,
    req.user!.id,
  );
  if (proxyProblem) {
    res.status(proxyProblem.status).json({ error: proxyProblem.error });
    return;
  }
  const updated = updateNetwork(id, req.user!.id, body);
  ircManager.networkChanged(req.user!.id, id);
  res.json({ network: networkPayload(updated) });
});

router.delete('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const existing = getNetwork(id, req.user!.id);
  if (!existing) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  ircManager.disposeNetwork(req.user!.id, id, 'network removed');
  // Before the row goes: a chat that outlived a Disconnect is owned by a
  // connection disposeNetwork can no longer see (see ircManager.endDccChats).
  ircManager.endDccChats(req.user!.id, id, 'network removed');
  // Its XDCC queue too (#1085): a queued pack can't be asked for on a network
  // that's gone. Received files and partials stay, as they always have.
  const unqueued = dropXdccQueue(req.user!.id, id);
  if (unqueued.length) fanOutToUser(req.user!.id, { kind: 'dcc-transfers-cleared', ids: unqueued });
  deleteNetwork(id, req.user!.id);
  ircManager.networkChanged(req.user!.id, id);
  // The network's buffers cascaded away and took their favorite rows with
  // them, leaving holes mid-sequence in the user's global favorites order.
  // Re-densify and re-publish so open tabs drop the dead entries instead of
  // keeping them until the next reconnect re-seeds.
  renumberFavorites(req.user!.id);
  fanOutToUser(req.user!.id, favoritesChangedFrame(req.user!.id));
  // Category rows went the same way (#1531); they need no renumber.
  fanOutToUser(req.user!.id, categoriesChangedFrame(req.user!.id));
  res.json({ ok: true });
});

// CertFP (#459). The cert is a validated PEM pair, so it moves through these
// dedicated routes rather than the PATCH allowlist — nothing that hasn't been
// parsed and pair-checked can reach tls.connect, where a malformed key throws
// synchronously. The routes are not the only writer, though (archive import
// inserts the columns verbatim), so the dial path re-validates before it
// presents anything.
//
// A change takes effect on the next connect: the certificate is presented during
// the TLS handshake, so there is nothing to renegotiate on a live socket. The
// client says so; reconnecting is the user's call, the same as for every other
// network edit.
// Not an async handler: Express 5 turns a rejection out of one into an
// unhandled rejection rather than a response, so the async body answers its own
// failures and the promise handed back here never rejects.
router.post('/:id/certificate', (req: Request, res: Response) => {
  void attachCertificate(req, res);
});

async function attachCertificate(req: Request, res: Response): Promise<void> {
  try {
    await attachCertificateInner(req, res);
  } catch (err) {
    console.error('[lurker] client certificate write failed:', err);
    res.status(500).json({ error: 'failed to store the client certificate' });
  }
}

async function attachCertificateInner(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  const network = getNetwork(id, req.user!.id);
  if (!network) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  // A certificate is presented during a TLS handshake. On a plaintext network
  // there is no handshake to present it in, so attaching one would hand the
  // user a fingerprint to register that the network is never shown.
  if (!network.tls) {
    res.status(400).json({
      error: 'a client certificate can only be used on a TLS network — enable TLS first',
    });
    return;
  }
  const mode = (req.body || {}).mode;
  let pair;
  if (mode === 'generate') {
    pair = await generateClientCert(network.nick || network.name);
  } else if (mode === 'import') {
    const result = validateClientCertPair((req.body || {}).cert, (req.body || {}).key);
    if (isClientCertProblem(result)) {
      res.status(400).json({ error: result.error });
      return;
    }
    pair = result;
  } else {
    res.status(400).json({ error: "mode must be 'generate' or 'import'" });
    return;
  }
  // The write can land on nothing: the network is looked up, then written, and
  // another tab can delete it in between. Answering 200 with a certificate for
  // a network that no longer exists is worse than the 404 the caller would have
  // got a moment earlier.
  const updated = setNetworkClientCert(id, req.user!.id, pair);
  if (!updated) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  fanOutToUser(req.user!.id, { kind: 'networks-changed' });
  res.json({ network: networkPayload(updated), certificate: describeClientCert(pair.cert) });
}

router.delete('/:id/certificate', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!getNetwork(id, req.user!.id)) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  const updated = setNetworkClientCert(id, req.user!.id, null);
  if (!updated) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  fanOutToUser(req.user!.id, { kind: 'networks-changed' });
  res.json({ network: networkPayload(updated) });
});

// The pair in the single-file form other clients keep on disk (HexChat's
// client.pem, WeeChat's ssl.crt). Its own route, never part of a listing: a
// certificate you can't take with you is lock-in, but a private key must be
// asked for explicitly rather than shipped with every sidebar refresh.
router.get('/:id/certificate/export', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const network = getNetwork(id, req.user!.id);
  if (!network) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  if (!network.client_cert || !network.client_key) {
    res.status(404).json({ error: 'this network has no client certificate' });
    return;
  }
  res.type('application/x-pem-file');
  // A 200 carrying an unencrypted private key must not sit in a disk cache (or
  // in any intermediary in front of a cell that terminates TLS upstream).
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `attachment; filename="lurker-${id}-client.pem"`);
  res.send(clientCertBundle({ cert: network.client_cert, key: network.client_key }));
});

router.post('/:id/connect', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const network = getNetwork(id, req.user!.id);
  if (!network) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  ircManager.connectAsked(req.user!.id, id);
  // startNetwork enforces the lockdown itself (that's the real gate — it also
  // covers boot autoconnect), but it enforces it by returning null. Say so out
  // loud here, or the user clicks Connect and watches nothing whatsoever happen.
  const refusal = networkRowRefusal(network, req.user!.id);
  if (refusal) {
    res.status(403).json({ error: refusal });
    return;
  }
  ircManager.startNetwork(req.user!.id, id);
  res.json({ ok: true });
});

router.post('/:id/disconnect', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const network = getNetwork(id, req.user!.id);
  if (!network) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  // Reaches client.quit(), which writes the line verbatim, and the quit lines
  // Lurker stores (#1510): one line, as the disconnect_network verb takes it.
  const reason = singleLine(req.body?.reason, { malformed: 'reason must be a single line' });
  if ('error' in reason) {
    res.status(400).json({ error: reason.error });
    return;
  }
  ircManager.stopNetwork(req.user!.id, id, reason.value);
  res.json({ ok: true });
});

router.post('/:id/reconnect', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const network = getNetwork(id, req.user!.id);
  if (!network) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  ircManager.connectAsked(req.user!.id, id);
  // Same as /connect: restartNetwork routes through startNetwork, which refuses
  // silently. Report it instead of a no-op "ok".
  const refusal = networkRowRefusal(network, req.user!.id);
  if (refusal) {
    res.status(403).json({ error: refusal });
    return;
  }
  ircManager.restartNetwork(req.user!.id, id);
  res.json({ ok: true });
});

// Our own IRCv3 metadata on the network (#1189): what Lurker saved and re-sets
// after each connect, and the saved unsets. `live` is what the server has now,
// as far as Lurker would save it (null when the network isn't connected or
// can't carry it), so a form filled from it saves; `avatarPreview` is the
// saved avatar as other people's clients fetch it, through the media proxy.
function metadataPayload(userId: number, networkId: number) {
  const { values, unset } = networkMetadataValues(networkId);
  const server = ircManager.getConnection(userId, networkId)?.ownMetadataOnServer() ?? null;
  const live = server
    ? Object.fromEntries(
        Object.entries(server).flatMap(([key, value]) => {
          const kept = ownMetadataToSave(key, value);
          return kept ? [[key, kept]] : [];
        }),
      )
    : null;
  return {
    values,
    unset,
    live,
    avatarPreview: values.avatar ? avatarClientUrl(sizedAvatarUrl(values.avatar)) : null,
  };
}

// A profile is edited only where it can go now: connected, to a network that
// carries metadata. `409` with the reason otherwise.
function ownMetadataRefused(userId: number, networkId: number, res: Response): boolean {
  const conn = ircManager.getConnection(userId, networkId);
  const refusal = conn ? conn.ownMetadataRefusal() : 'not connected';
  if (!refusal) return false;
  res.status(409).json({ error: refusal });
  return true;
}

router.get('/:id/metadata', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!getNetwork(id, req.user!.id)) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  res.json(metadataPayload(req.user!.id, id));
});

// `{ values: { key: value | null } }`: the keys named are saved (null or ''
// unsets one), the rest left as they are, and what the server lacks is set
// now. The same rules as /metadata set.
router.put('/:id/metadata', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!getNetwork(id, req.user!.id)) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  const raw = req.body?.values;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    res.status(400).json({ error: 'values must be an object' });
    return;
  }
  if (ownMetadataRefused(req.user!.id, id, res)) return;
  const values = new Map<string, string | null>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value !== null && typeof value !== 'string') {
      res.status(400).json({ error: `${key}: value must be a string or null` });
      return;
    }
    const saved = ownMetadataToSave(key, value);
    if (saved === undefined) {
      res.status(400).json({ error: `${key}: not a value Lurker can save`, key });
      return;
    }
    values.set(key, saved);
  }
  saveNetworkMetadataMany(req.user!.id, id, values);
  // The user's own act: a FAIL is told, as for /metadata set.
  ircManager.getConnection(req.user!.id, id)?.reconcileOwnMetadata('user');
  res.json(metadataPayload(req.user!.id, id));
});

// Every saved key unset, here and on the server.
router.delete('/:id/metadata', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!getNetwork(id, req.user!.id)) {
    res.status(404).json({ error: 'network not found' });
    return;
  }
  if (ownMetadataRefused(req.user!.id, id, res)) return;
  clearNetworkMetadata(req.user!.id, id);
  ircManager.getConnection(req.user!.id, id)?.reconcileOwnMetadata('user');
  res.json(metadataPayload(req.user!.id, id));
});

router.post('/:id/join', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { channel, key } = req.body || {};
  if (!channel) {
    res.status(400).json({ error: 'channel required' });
    return;
  }
  if (!ircManager.joinChannel(req.user!.id, id, channel, key)) {
    res.status(409).json({ error: 'network not connected' });
    return;
  }
  res.json({ ok: true });
});

router.post('/:id/part', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { channel, reason } = req.body || {};
  if (!channel) {
    res.status(400).json({ error: 'channel required' });
    return;
  }
  if (!ircManager.partChannel(req.user!.id, id, channel, reason)) {
    res.status(409).json({ error: 'network not connected' });
    return;
  }
  res.json({ ok: true });
});

export default router;
