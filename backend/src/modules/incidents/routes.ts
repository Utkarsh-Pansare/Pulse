import { Router } from 'express';
import type { Pool } from 'pg';
import type { AuthConfig } from '../../config/env.js';
import { requireSession, type AuthenticatedResponse } from '../../middleware/auth.js';
import { checkQuery, readEnum, readId, readPage, readUuid, rejectReadBody } from '../monitors/routes.js';
import { findIncident, incidentStates, listIncidents } from './queries.js';

export function createIncidentRouter(getPool: () => Promise<Pool>, auth: AuthConfig) {
  const router = Router();
  router.use(requireSession(getPool, auth));

  router.get('/', async (request, response: AuthenticatedResponse) => {
    rejectReadBody(request);
    checkQuery(request, ['page', 'limit', 'monitorId', 'state']);
    const { monitorId, state } = request.query;
    const page = readPage(request.query.page, 'page', 1, Number.MAX_SAFE_INTEGER);
    const limit = readPage(request.query.limit, 'limit', 20, 100);
    response.json(await listIncidents(await getPool(), response.locals.user.id, {
      page, limit,
      monitorId: monitorId === undefined ? undefined : readUuid(monitorId, 'monitorId'),
      state: state === undefined ? undefined : readEnum(state, incidentStates, 'state'),
    }));
  });

  router.get('/:id', async (request, response: AuthenticatedResponse) => {
    rejectReadBody(request);
    checkQuery(request);
    const id = readId(request);
    response.json({ data: await findIncident(await getPool(), response.locals.user.id, id) });
  });

  return router;
}
