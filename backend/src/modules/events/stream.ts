import { Router } from 'express';
import type { Pool } from 'pg';
import type { AuthConfig } from '../../config/env.js';
import { requireSession, unauthenticated, type AuthenticatedResponse } from '../../middleware/auth.js';
import { ApiError } from '../../middleware/error.js';
import { checkQuery, rejectReadBody } from '../monitors/routes.js';

type Client = {
  response: AuthenticatedResponse;
  sequence: number;
  version: number;
  expiresAt: number;
  heartbeatAt: number;
  cleanup: () => void;
};
type Owner = { clients: Set<Client>; monitors?: Map<string, string>; reconcileAt: number };
type Summary = { owner_id: string; token_version: number; monitor_id: string | null; updated_at: string | null };
export type StreamTiming = { pollMs: number; heartbeatMs: number; reconcileMs: number };

function write(client: Client, frame: string) {
  if (client.response.destroyed || client.response.writableEnded) {
    client.cleanup();
  } else if (!client.response.write(frame)) {
    client.cleanup();
    client.response.destroy();
  }
}

function close(client: Client) {
  client.cleanup();
  client.response.end();
}

function refresh(client: Client, monitorId: string | null) {
  write(client, `event: refresh\ndata: ${JSON.stringify({ monitorId })}\n\n`);
}

export function createEventStream(
  getPool: () => Promise<Pool>, auth: AuthConfig,
  { pollMs = 2000, heartbeatMs = 15_000, reconcileMs = 60_000 }: Partial<StreamTiming> = {},
) {
  const router = Router();
  const owners = new Map<string, Owner>();
  let timer: NodeJS.Timeout | undefined;
  let polling = false;
  let stopped = false;
  let connections = 0;

  async function poll() {
    const entries = [...owners];
    const latestConnection = connections;
    const { rows } = await (await getPool()).query<Summary>(
      `SELECT u.id AS owner_id, u.token_version, m.id AS monitor_id, m.updated_at::text AS updated_at
       FROM users u LEFT JOIN monitors m ON m.user_id = u.id WHERE u.id = ANY($1::uuid[])`,
      [entries.map(([id]) => id)],
    );
    const summaries = new Map<string, { version: number; monitors: Map<string, string> }>();
    for (const row of rows) {
      let summary = summaries.get(row.owner_id);
      if (!summary) {
        summary = { version: row.token_version, monitors: new Map() };
        summaries.set(row.owner_id, summary);
      }
      if (row.monitor_id !== null && row.updated_at !== null) summary.monitors.set(row.monitor_id, row.updated_at);
    }

    const now = Date.now();
    for (const [id, owner] of entries) {
      if (owners.get(id) !== owner) continue;
      const current = summaries.get(id);
      const previous = owner.monitors;
      owner.monitors = current?.monitors;
      const changed = previous && current
        ? [...current.monitors].filter(([monitorId, updatedAt]) => previous.get(monitorId) !== updatedAt)
        : [];
      const removed = previous && current && [...previous.keys()].some((monitorId) => !current.monitors.has(monitorId));
      const reconcile = now >= owner.reconcileAt;
      if (reconcile) owner.reconcileAt = now + reconcileMs;

      for (const client of owner.clients) {
        // A connection authenticated during this poll can have a newer session version.
        if (client.sequence > latestConnection) continue;
        if (now >= client.expiresAt || client.version !== current?.version) {
          close(client);
        } else if (reconcile || removed || changed.length > 1) {
          refresh(client, null);
        } else if (changed.length === 1) {
          refresh(client, changed[0][0]);
        }
      }
    }
  }

  function tick() {
    const now = Date.now();
    for (const { clients } of owners.values()) {
      for (const client of clients) {
        if (now >= client.expiresAt) {
          close(client);
        } else if (now >= client.heartbeatAt) {
          client.heartbeatAt = now + heartbeatMs;
          write(client, ': heartbeat\n\n');
        }
      }
    }
    if (!owners.size || polling) return;
    polling = true;
    void poll().catch(() => console.error('An event stream poll failed.')).finally(() => { polling = false; });
  }

  router.use(requireSession(getPool, auth));
  router.get('/', (request, response: AuthenticatedResponse) => {
    checkQuery(request);
    rejectReadBody(request);
    if (request.method !== 'GET') {
      response.set('Allow', 'GET').status(405).end();
      return;
    }
    const now = Date.now();
    const { user, sessionExpiresAt } = response.locals;
    if (now >= sessionExpiresAt) throw unauthenticated();
    if (stopped) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'The event stream is shutting down.');
    let owner = owners.get(user.id);
    if (!owner) {
      owner = { clients: new Set(), reconcileAt: now + reconcileMs };
      owners.set(user.id, owner);
    }
    const { clients } = owner;
    const client: Client = {
      response,
      sequence: ++connections,
      version: user.token_version,
      expiresAt: sessionExpiresAt,
      heartbeatAt: now + heartbeatMs,
      cleanup() {
        response.off('close', client.cleanup);
        clients.delete(client);
        if (!clients.size && owners.get(user.id)?.clients === clients) owners.delete(user.id);
        if (!owners.size) {
          clearInterval(timer);
          timer = undefined;
        }
      },
    };
    clients.add(client);
    response.once('close', client.cleanup);
    response.status(200).set({
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
    }).flushHeaders();
    refresh(client, null);
    if (owners.size) timer ??= setInterval(tick, pollMs).unref();
  });

  return {
    router,
    close() {
      stopped = true;
      for (const { clients } of owners.values()) {
        for (const client of clients) close(client);
      }
    },
  };
}
