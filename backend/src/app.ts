import express from 'express';
import type { Pool } from 'pg';
import { validateMonitorEnvironment, type AuthConfig, type MonitorConfig } from './config/env.js';
import { requireWriteOrigin } from './middleware/auth.js';
import { ApiError, apiErrorHandler, apiNotFound } from './middleware/error.js';
import { createAnalyticsRouter } from './modules/analytics/routes.js';
import { createAuthRouter } from './modules/auth/routes.js';
import { createChecksRouter } from './modules/checks/routes.js';
import { createEventStream, type StreamTiming } from './modules/events/stream.js';
import { createIncidentRouter } from './modules/incidents/routes.js';
import { createMonitorRouter } from './modules/monitors/routes.js';
import { createNotificationRouter } from './modules/notifications/routes.js';

type AppOptions = {
  getPool: () => Promise<Pool>; auth: AuthConfig; monitors?: MonitorConfig; manualCheckLimit?: number;
  streamTiming?: Partial<StreamTiming>;
};

export function createApp({
  getPool, auth, monitors = validateMonitorEnvironment({}), manualCheckLimit = 10, streamTiming,
}: AppOptions) {
  const app = express();
  const events = createEventStream(getPool, auth, streamTiming);

  app.get('/health', (_request, response) => {
    response.status(200).json({ status: 'ok' });
  });

  const api = express.Router();
  api.use(['/auth', '/monitors', '/incidents', '/notifications', '/events', '/analytics'], (_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });
  api.use(requireWriteOrigin(auth.appOrigin));
  api.use((request, _response, next) => {
    const hasBody = request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0;
    if (hasBody && !request.is('application/json')) {
      throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json for request bodies.');
    }
    next();
  });
  api.use(express.json({ strict: false }));
  api.use('/auth', createAuthRouter(getPool, auth));
  api.use(createAnalyticsRouter(getPool, auth));
  const monitorRouter = createMonitorRouter(getPool, auth, monitors);
  monitorRouter.use(createChecksRouter(getPool, manualCheckLimit));
  api.use('/monitors', monitorRouter);
  api.use('/incidents', createIncidentRouter(getPool, auth));
  api.use('/notifications', createNotificationRouter(getPool, auth));
  api.use('/events', events.router);
  api.use(apiNotFound);
  api.use(apiErrorHandler);
  app.use('/api/v1', api);

  return Object.assign(app, { closeEventStreams: events.close });
}
