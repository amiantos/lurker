// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Must stay the first import: it installs the dead-pty stdout/stderr guards as a side
// effect (#442), and later imports write to stdio while they evaluate.
import { onStdioSuppressed, installFatalExceptionExit } from './utils/processGuards.js';
import 'dotenv/config';
import http from 'http';

import { buildApp } from './app.js';
import ircManager from './services/irc/ircManager.js';
import {
  EngineLink,
  engineConfigured,
  startEngineLink,
  stopEngineLink,
} from './services/engineLink.js';
import { attachWsHub } from './services/ws/wsHub.js';
import './services/verbs/index.js';
import { getNodeSecret } from './middleware/nodeAuth.js';
import { nodeUploadConfigured } from './services/uploadProviders/nodeUpload.js';
import * as systemLog from './services/systemLog.js';
import { purgeExpiredSessions } from './db/sessions.js';
import { purgeExpiredRecoveryTokens } from './db/accountRecovery.js';
import { purgeOAuth } from './db/oauth.js';
import { sweepExpiredPreviews } from './db/linkPreviews.js';
import { prunePushLog } from './db/pushLog.js';
import { sweepPreviewCache } from './services/previewCache/index.js';
import { startRetentionSweeper, onRetentionUserPass } from './services/retentionSweeper.js';
import { startUnreadFiller } from './services/unreadFiller.js';
import { kickMergeDrain } from './db/bufferMergeDrain.js';
import { listGrandfatheredUsernames } from './db/users.js';
import { backfillEncryptColumns } from './db/secretBackfill.js';
import { assertPushCredentials } from './services/push/credentials.js';
import { warnVapidSubject } from './services/push/pushService.js';
import { resolveSessionSecret } from './utils/sessionSecret.js';
import { getEdition, isNodeMode } from './utils/edition.js';
import { warnRetiredPreviewEnv } from './utils/previews.js';
import { startOrchestratorClient, stopOrchestratorClient } from './services/orchestratorClient.js';
import { startModerationReporter, stopModerationReporter } from './services/moderationReport.js';
import {
  startIdentd,
  stopIdentd,
  isIdentdEnabled,
  isIdentConfigured,
  identdPort,
  identdBindHost,
  isOidentdFileEnabled,
  initOidentdFile,
  stopOidentdFile,
} from './services/identd.js';
import {
  startBouncer,
  stopBouncer,
  isBouncerEnabled,
  bouncerPort,
  bouncerBindHost,
} from './services/bouncer/bouncer.js';
import {
  recoverInterruptedExports,
  startExportSweeper,
  shutdownExportJobs,
} from './services/exports/exportJobs.js';
import { startIgnoreSweeper, stopIgnoreSweeper } from './services/rules/ignoreSweeper.js';
import { sweepTempUploads } from './routes/uploads.js';
import { startUploadSessionSweeper } from './services/uploads/uploadSessions.js';
import { failInterruptedDccSends, settleInterruptedDccReceives } from './db/dccTransfers.js';
import { startEventLoopMonitor, stopEventLoopMonitor } from './services/eventLoopMonitor.js';
import { describeRecentSyncWork, timeSyncWork } from './services/syncWork.js';
import { noteStallForAdmins } from './services/stallNotice.js';
import { stopSearchRunner } from './services/searchRunner.js';
import restoreGate from './services/restoreGate.js';
import * as systemMessages from './db/systemMessages.js';

// Wired here because processGuards must stay import-free, and the system log only exists
// once the import phase is over.
onStdioSuppressed((detail) => {
  systemLog.log({
    scope: 'server',
    level: 'warn',
    text: `Console stream write failed (${detail}) — stdout/stderr logging is suspended; the system log is unaffected`,
  });
});

// Writes via systemMessages.insert, not systemLog.log, which would run the wsHub fan-out
// synchronously for frames the exit discards.
installFatalExceptionExit((text) =>
  systemMessages.insert({
    userId: null,
    ts: new Date().toISOString(),
    level: 'error',
    scope: 'server',
    source: 'server',
    text,
  }),
);

const PORT = Number(process.env.PORT || 8010);
// Unset listens on all interfaces.
const HOST = process.env.HOST?.trim() || undefined;
const EDITION = getEdition();
const { secret: SESSION_SECRET, source: sessionSecretSource } = resolveSessionSecret();
if (sessionSecretSource === 'generated') {
  console.log('[lurker] generated new session secret in data/session-secret.key');
}
console.log(`[lurker] edition: ${EDITION}`);
if (isNodeMode() && !getNodeSecret()) {
  console.warn(
    '[lurker] node edition is active but LURKER_NODE_SECRET is unset — the node control API will reject every request (503) until it is configured',
  );
}
if (isNodeMode() && !nodeUploadConfigured()) {
  console.warn(
    '[lurker] node edition is active but LURKER_NODE_UPLOAD_URL / LURKER_NODE_UPLOAD_API_KEY are unset — image and text uploads will fail (400) until they are configured',
  );
}
// Not awaited, so a down engine cannot hold up the HTTP listener. A refusal turns engine
// mode off for this run.
if (engineConfigured()) {
  void startEngineLink();
  EngineLink.shared().once('refused', () => {
    console.warn(
      '[lurker] engine refused — starting the ident services in this process instead. Note that :113 is normally published on the engine container, so they may not be reachable until the engine is fixed.',
    );
    startIdentServices();
  });
}

if (isNodeMode() && !engineConfigured() && !isIdentConfigured()) {
  console.warn(
    '[lurker] node edition is active but neither LURKER_IDENTD_ENABLED nor LURKER_OIDENTD_FILE is set — IRC networks cannot attribute individual users; they will appear with an unverified ~ident behind the cell IP',
  );
}
// Not gated on edition: self-hosters upgrading from 2.1.1 need it.
warnRetiredPreviewEnv();

const app = buildApp(SESSION_SECRET);
const server = http.createServer(app);
attachWsHub(server, SESSION_SECRET);

// A lock met at boot (a WAL checkpoint after a migration, #748) is a warning: the hourly
// pass retries. Any other error fails boot.
function bootPass(label: string, run: () => void): void {
  try {
    run();
  } catch (err) {
    const code = (err as { code?: string }).code ?? '';
    if (!code.startsWith('SQLITE_BUSY')) throw err;
    console.warn(`[lurker] ${label} hit a lock at boot (next hourly pass retries): ${code}`);
  }
}
bootPass('session purge', purgeExpiredSessions);
setInterval(() => timeSyncWork('session purge', purgeExpiredSessions), 60 * 60 * 1000).unref();
// Every query filters on expires_at; this keeps a stale row from holding an account's
// single slot.
bootPass('recovery-token purge', () => purgeExpiredRecoveryTokens());
setInterval(
  () => timeSyncWork('recovery-token purge', () => purgeExpiredRecoveryTokens()),
  60 * 60 * 1000,
).unref();
// Expired authorization codes, and app registrations nobody approved within the hour
// (#891). The latter bounds a table the open registration endpoint lets anyone write to.
bootPass('OAuth purge', () => purgeOAuth());
setInterval(() => timeSyncWork('OAuth purge', () => purgeOAuth()), 60 * 60 * 1000).unref();
// The push log keeps a week (#1272).
bootPass('push log prune', () => prunePushLog());
setInterval(() => timeSyncWork('push log prune', () => prunePushLog()), 60 * 60 * 1000).unref();

// Not gated on previewsEnabled(): rows cached while the feature was on must still expire.
bootPass('preview sweep', sweepExpiredPreviews);
setInterval(() => timeSyncWork('preview sweep', sweepExpiredPreviews), 60 * 60 * 1000).unref();

// For s3 nothing else bounds this table, and a row that outlives its object yields a
// public URL that 404s.
void sweepPreviewCache();
setInterval(() => void sweepPreviewCache(), 60 * 60 * 1000).unref();

// Started unconditionally: with no ceiling and no user opt-in the boot-seeded first pass
// drains to nothing and every later tick is a no-op.
startRetentionSweeper();
// Unread counts a previous process was still building (#1436).
startUnreadFiller();
// A buffer merge the last process was still moving history for (#1307).
kickMergeDrain();
// A pass may have removed a departed nick's last line (#1246).
onRetentionUserPass((userId) => ircManager.pruneUserMetadataCaches(userId));

systemLog.log({ scope: 'server', text: `Lurker server starting up (edition: ${EDITION})` });

// Logs synchronous event-loop stalls, which starve IRC socket I/O and trip ping timeouts.
// The stall line names the handler that just held the loop, if one did, and the
// engine-restore refreshes in flight, if any (#842).
startEventLoopMonitor({
  context: () =>
    [describeRecentSyncWork(), restoreGate.describeInFlight()].filter(Boolean).join('; ') || null,
  onStall: noteStallForAdmins,
});

// Must bind before connections register their idents. In engine mode the engine answers
// :113 (the socket 4-tuples are its), so this runs here only if the engine refuses.
function startIdentServices(): void {
  if (isIdentdEnabled()) startIdentd(identdPort(), identdBindHost());
  if (isOidentdFileEnabled()) {
    if (isIdentdEnabled()) {
      console.warn(
        '[lurker] both LURKER_IDENTD_ENABLED and LURKER_OIDENTD_FILE are set — Lurker will bind :113 AND maintain the oidentd file; running both is usually unintended, pick one',
      );
    }
    initOidentdFile();
  }
}
if (!engineConfigured()) startIdentServices();

// A misconfigured native push credential fails boot: at delivery time the same error is
// swallowed as a failed push (#490). Unset passes.
assertPushCredentials();
// A warning, not a failed boot: Chrome and Firefox still deliver with a contact Safari
// refuses.
warnVapidSubject();

// Before IRC connects. No-op unless LURKER_SECRET_KEY is set.
const wrapped = backfillEncryptColumns();
if (wrapped.encrypted > 0) {
  console.log(`[lurker] encrypted ${wrapped.encrypted} secret column value(s) at rest`);
  systemLog.log({ scope: 'server', text: `Encrypted ${wrapped.encrypted} secret column value(s)` });
}

const legacyNames = listGrandfatheredUsernames();
if (legacyNames.length > 0) {
  console.warn(
    `[lurker] ${legacyNames.length} account name(s) predate the username rules and are ` +
      'grandfathered (they keep logging in with them): ' +
      legacyNames.map((u) => `#${u.id} "${u.username}" — ${u.why}`).join('; '),
  );
}

// DCC receives whose sockets died with the last process fail, keeping their partial to
// resume (#1085). Before initAll, so no connection pumps a half-settled queue.
{
  // Under the engine the IRC sockets outlived this process, and the bots still hold the
  // requests.
  const receives = settleInterruptedDccReceives({ requestsSurvive: engineConfigured() });
  if (receives.failed + receives.requeued > 0) {
    console.log(
      `[lurker] ${receives.failed} DCC receive(s) ended by the restart, ` +
        `${receives.requeued} XDCC pack(s) back in the queue`,
    );
  }
}

ircManager.initAll();

// After initAll, so an attaching client finds its network.
if (isBouncerEnabled()) {
  // Not awaited: first-boot self-signed TLS generation is async.
  startBouncer(bouncerPort(), bouncerBindHost()).catch((err) => {
    console.error(`[bouncer] failed to start: ${(err as Error).message}`);
  });
}

recoverInterruptedExports();
startExportSweeper();

startIgnoreSweeper();

// No-op in standalone or when unconfigured.
startOrchestratorClient();

// Retries upload moderation records that did not reach the control plane. No-op in
// standalone.
startModerationReporter();

// The request handler removes its temp file on every exit except a crash mid-upload (#543).
void sweepTempUploads().catch((err: unknown) => {
  console.warn('[lurker] upload temp sweep failed:', (err as Error).message);
});
// Chunked upload sessions outlive a restart; an abandoned one goes after a day idle (#650).
startUploadSessionSweeper();
// A DCC send's listener and socket die with the process (#1086). Before listen,
// so no offer made by this process can be swept with them.
{
  const failed = failInterruptedDccSends();
  if (failed > 0) console.log(`[lurker] ${failed} DCC send(s) ended by the restart`);
}

server.listen(PORT, HOST, () => {
  console.log(`[lurker] listening on http://${HOST || '0.0.0.0'}:${PORT}`);
  systemLog.log({ scope: 'server', text: `Listening on port ${PORT}` });
});

function shutdown(signal: string): void {
  console.log(`[lurker] received ${signal}, shutting down`);
  systemLog.log({ scope: 'server', level: 'warn', text: `Received ${signal}, shutting down` });
  stopOrchestratorClient();
  stopModerationReporter();
  stopIdentd();
  stopOidentdFile();
  stopBouncer();
  shutdownExportJobs();
  stopIgnoreSweeper();
  stopEventLoopMonitor();
  stopSearchRunner();
  ircManager.shutdown();
  // The engine link must flush its detaches before exit: server.close with no client calls
  // back on the next tick, and exiting then resets the link with bytes unsent.
  void stopEngineLink().then(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
