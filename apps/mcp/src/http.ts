// SPDX-License-Identifier: AGPL-3.0-only
// MCP over Streamable HTTP at POST /mcp. Put it behind HTTPS; each request carries an
// Attendra API key as a bearer token.
import { connect, createPhiCipher, logConnectionRole, serviceDatabaseUrl } from '@attendra/db';
import { createLogger } from '@attendra/observability';
import { bossQueue, createBoss, eventSink } from '@attendra/worker/queue';
import { createServer } from 'node:http';
import { loadEnv } from './config';
import { forwardedAddress, mcpHttpHandler } from './http-handler';

const env = loadEnv();
const log = createLogger({ name: 'mcp', level: env.LOG_LEVEL });
// queries on the services' role when given (migration 0051); pg-boss on the owner's URL
const db = connect(serviceDatabaseUrl(env), { onError: (code) => log.error({ code }, 'database connection error') });
await logConnectionRole(db, log, !!env.ATTENDRA_SERVICE_DATABASE_URL);
// sends events only (a request closed here reaches the clinic's webhooks); the worker delivers them
const boss = createBoss({ connectionString: env.DATABASE_URL }, { producer: true });
boss.on('error', (err: Error & { code?: string }) => log.error({ code: err.code ?? 'unknown' }, 'job queue error'));
await boss.start();
const events = eventSink(bossQueue(boss));
const handle = mcpHttpHandler({
  db, cipher: createPhiCipher(env.ATTENDRA_DATA_KEY, env.ATTENDRA_DATA_KEYRING), log,
  // behind a proxy, every request comes from the proxy's address: count failures by the client's
  ...(env.TRUST_PROXY ? { addressOf: forwardedAddress } : {}),
  onRequestDone: (clinicId, facts) => events.emit(clinicId, { type: 'request.done', key: String(facts.requestId), data: facts }),
});
const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    log.error({ err: { name: (err as Error).name } }, 'mcp request failed');
    if (!res.headersSent) { res.writeHead(500); res.end(); }
  });
});
server.listen(env.MCP_PORT, '0.0.0.0', () => log.info({ port: env.MCP_PORT }, 'mcp server on http'));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.close(); void boss.stop({ graceful: true }).then(() => process.exit(0)); });
