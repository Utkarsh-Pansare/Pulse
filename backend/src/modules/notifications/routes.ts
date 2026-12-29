import { Router } from 'express';
import type { Pool } from 'pg';
import type { AuthConfig } from '../../config/env.js';
import { requireSession, type AuthenticatedResponse } from '../../middleware/auth.js';
import { checkQuery, readEnum, readPage, readUuid, rejectReadBody } from '../monitors/routes.js';

const states = ['PENDING', 'SENDING', 'SENT', 'FAILED'] as const;
type Notification = {
  id: string;
  incidentId: string;
  eventType: 'OPENED' | 'RESOLVED';
  state: typeof states[number];
  attempts: number;
  createdAt: Date;
  nextAttemptAt: Date | null;
  sentAt: Date | null;
};

export function createNotificationRouter(getPool: () => Promise<Pool>, auth: AuthConfig) {
  const router = Router();
  router.use(requireSession(getPool, auth));
  router.get('/', async (request, response: AuthenticatedResponse) => {
    rejectReadBody(request);
    checkQuery(request, ['incidentId', 'state', 'page', 'limit']);
    const page = readPage(request.query.page, 'page', 1, Number.MAX_SAFE_INTEGER);
    const limit = readPage(request.query.limit, 'limit', 20, 100);
    const { incidentId, state } = request.query;
    const offset = BigInt(page - 1) * BigInt(limit);
    const { rows } = await (await getPool()).query<Notification>(
      `SELECT n.id, n.incident_id AS "incidentId", n.event_type AS "eventType", n.state, n.attempts,
         n.created_at AS "createdAt", n.next_attempt_at AS "nextAttemptAt", n.sent_at AS "sentAt"
       FROM notifications n JOIN incidents i ON i.id = n.incident_id JOIN monitors m ON m.id = i.monitor_id
       WHERE m.user_id = $1 AND ($2::uuid IS NULL OR n.incident_id = $2) AND ($3::text IS NULL OR n.state = $3)
       ORDER BY n.created_at DESC, n.id DESC LIMIT $4 OFFSET $5`,
      [response.locals.user.id, incidentId === undefined ? undefined : readUuid(incidentId, 'incidentId'),
        state === undefined ? undefined : readEnum(state, states, 'state'), limit + 1, offset.toString()],
    );
    response.json({ data: rows.slice(0, limit), meta: { page, limit, hasNext: rows.length > limit } });
  });
  return router;
}
