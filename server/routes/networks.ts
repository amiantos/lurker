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
import { ensureServerBuffer, listChannelsForNetwork, seedAutojoinChannel } from '../db/buffers.js';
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
  bufferNumbersChangedFrame,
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
// requireAuth blocks every write here for paused accounts (#573).

// An unparseable stored certificate is not "no certificate": the dial refuses
// while one is attached, so the UI has to be able to offer removing it.
function describeStoredPair(
  certPem: string | null,
  keyPem: string | null,
): ReturnType<typeof describeClientCert> | { unusable: true } | null {
  if (!certPem && !keyPem) return null;
  // Half a pair makes the dial refuse too.
  if (!certPem || !keyPem) return { unusable: true };
  try {
    return describeClientCert(certPem);
  } catch {
    return { unusable: true };
  }
}

/** Checks a proxy in a create or update body; `null` means nothing is wrong.
 *  Shared by POST and PATCH so both refuse identically. */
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
  // Validates the row as it will be: a PATCH is partial, and `{proxy_enabled: true}`
  // alone switches a stored proxy back on.
  const merged = (key: string): unknown => (key in body ? body[key] : existing?.[key]);

  // The lockdown refuses a proxy being set, not a body that mentions one: the form
  // sends all six columns on every save. Turning a proxy off, or changing nothing
  // about it, is always allowed; ircConnection.proxyBlockedReason refuses the dial.
  const enabling = !!merged('proxy_enabled');
  // Compared by meaning: the port may arrive as a string, the type in any case,
  // and '' is the same "not set" as null.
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

  // Only an enabled proxy is validated; a half-filled one saves while disabled.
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
  // Judged for the row's owner: the instance lockdown and their account
  // restrictions both apply.
  isAllowed ??= (host: string) => isNetworkHostAllowed(host, network.user_id);
  proxyOk ??= mayUseProxy(network.user_id);
  // client_key stays out of `safe`: the private key leaves the server only
  // through the export route.
  const {
    server_password,
    sasl_password,
    client_cert,
    client_key,
    // The raw proxy columns stay out of `safe`: the password is a secret.
    proxy_type,
    proxy_host,
    proxy_port,
    proxy_username,
    proxy_password,
    // Server bookkeeping (#1588), not for clients.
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
    // The network's console buffer (CLIENT_PROTOCOL §5.2). A client holds a buffer by its
    // id, and a network that has never connected has sent no frame to give this one.
    server_buffer_id: ensureServerBuffer(network.id)?.id ?? null,
    has_password: !!server_password,
    has_sasl_password: !!sasl_password,
    // CertFP (#459): digests only, neither PEM. `null` means no certificate;
    // `{unusable: true}` means one that does not parse (archive import writes
    // the columns verbatim).
    client_cert: describeStoredPair(client_cert, client_key),
    // Proxy (#303), with the password reduced to a boolean.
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
    // `joined` is the autojoin flag.
    channels: listChannelsForNetwork(network.id).map((b) => ({
      id: b.id,
      network_id: network.id,
      name: b.target,
      joined: b.autojoin ? 1 : 0,
      created_at: b.createdAt,
      key: b.key,
    })),
    // The row cannot connect under the host lockdown (#298) or the proxy rule;
    // the client uses this to say why.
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

// Not an async handler: Express 5 turns a rejection out of one into an
// unhandled rejection, so the async body answers its own failures.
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
    // CertFP at creation (#459): registering a certificate takes a connection
    // that presented it, so it has to be there for the first connect.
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
  // Checked before anything is written, so a refused certificate leaves no network.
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
  // Before startNetwork: the certificate is presented during the TLS handshake.
  const pair =
    imported ??
    (generate_client_cert ? await generateClientCert(network.nick || network.name) : null);
  const withCert = pair
    ? (setNetworkClientCert(network.id, req.user!.id, pair) ?? network)
    : network;
  for (const channel of parseChannelNames(default_channel)) {
    seedAutojoinChannel(req.user!.id, network.id, channel);
  }
  // Connects regardless of `autoconnect`, which governs only cold start and
  // un-pause. Announced first, so a bouncer client hears of the network before
  // its state.
  ircManager.networkChanged(req.user!.id, network.id);
  ircManager.startNetwork(req.user!.id, network.id);
  res.status(201).json({ network: networkPayload(withCert) });
}

// Body: { ids } in the new order. A set that is not exactly the user's
// networks gets 409 with the current list.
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
  // A changed host clears the same bar as creating one, or an approved network
  // could be repointed anywhere. An unchanged off-list host stays editable.
  const nextHost = (req.body || {}).host;
  if (typeof nextHost === 'string' && nextHost.toLowerCase() !== existing.host.toLowerCase()) {
    const refusal = networkRefusal(nextHost, req.user!.id);
    if (refusal) {
      res.status(403).json({ error: refusal });
      return;
    }
  }
  // Turning TLS off under a certificate would leave the network unconnectable:
  // the dial refuses, and this route cannot clear the certificate.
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
  // Before the row goes: a DCC chat that outlived a Disconnect belongs to a
  // connection disposeNetwork cannot see.
  ircManager.endDccChats(req.user!.id, id, 'network removed');
  // A queued XDCC pack cannot be requested on a deleted network (#1085).
  // Received files and partials stay.
  const unqueued = dropXdccQueue(req.user!.id, id);
  if (unqueued.length) fanOutToUser(req.user!.id, { kind: 'dcc-transfers-cleared', ids: unqueued });
  deleteNetwork(id, req.user!.id);
  ircManager.networkChanged(req.user!.id, id);
  // The buffers' favorite rows cascaded away, leaving holes in the user's
  // global favorites order.
  renumberFavorites(req.user!.id);
  fanOutToUser(req.user!.id, favoritesChangedFrame(req.user!.id));
  // Category rows went the same way (#1531); they need no renumber.
  fanOutToUser(req.user!.id, categoriesChangedFrame(req.user!.id));
  // So did the buffers' numbers (#1734).
  fanOutToUser(req.user!.id, bufferNumbersChangedFrame(req.user!.id));
  res.json({ ok: true });
});

// CertFP (#459). Dedicated routes, so only a parsed, pair-checked PEM reaches
// tls.connect, where a malformed key throws synchronously. Archive import
// writes the columns verbatim, so the dial path re-validates.
// Not an async handler, for the same reason as POST /.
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
  // Another tab can delete the network between the lookup and the write.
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

// The pair as the single file other clients keep on disk (HexChat's
// client.pem, WeeChat's ssl.crt). Its own route, so the private key is sent
// only when asked for.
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
  // An unencrypted private key must not sit in a disk cache or an intermediary.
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
  // startNetwork enforces the lockdown by returning null; the refusal is
  // reported here.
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
  // restartNetwork goes through startNetwork, which refuses silently.
  const refusal = networkRowRefusal(network, req.user!.id);
  if (refusal) {
    res.status(403).json({ error: refusal });
    return;
  }
  ircManager.restartNetwork(req.user!.id, id);
  res.json({ ok: true });
});

// Own IRCv3 metadata on the network (#1189). `live` is what the server has
// now, as far as Lurker would save it; null when not connected or the network
// cannot carry it. `avatarPreview` is the saved avatar through the media proxy.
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

// 409 with the reason unless connected to a network that carries metadata.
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

// `{ values: { key: value | null } }`: null or '' unsets a key, and keys not
// named are left as they are.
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
  // A user-initiated reconcile reports a FAIL.
  ircManager.getConnection(req.user!.id, id)?.reconcileOwnMetadata('user');
  res.json(metadataPayload(req.user!.id, id));
});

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
