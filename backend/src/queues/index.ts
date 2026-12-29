import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { validateCheckEnvironment } from '../config/env.js';

export type RedisTarget = ReturnType<typeof validateCheckEnvironment>['redis'];
export type CheckJob = { runId: string };
export type NotificationJob = { notificationId: string };

export const checksQueueName = 'checks';
export const notificationsQueueName = 'notifications';
export const checksPrefix = 'pulse';

export function checksConnection(redis: RedisTarget, worker = false) {
  return {
    ...redis,
    connectTimeout: 3000,
    lazyConnect: !worker,
    enableOfflineQueue: worker,
    maxRetriesPerRequest: worker ? null : 1,
    commandTimeout: worker ? undefined : 3000,
  };
}

function createQueue<Data>(redis: RedisTarget, prefix: string, name: string, removeFinished: number | boolean) {
  const client = new Redis(checksConnection(redis));
  const queue = new Queue<Data>(name, {
    prefix,
    connection: client,
    defaultJobOptions: { attempts: 1, removeOnComplete: removeFinished, removeOnFail: removeFinished },
  });
  queue.on('error', () => console.error(`The ${name} queue connection failed.`));
  return {
    client,
    queue,
    async close() {
      try {
        await queue.close();
      } finally {
        client.disconnect();
      }
    },
  };
}

export function createChecksQueue(redis: RedisTarget, prefix = checksPrefix) {
  return createQueue<CheckJob>(redis, prefix, checksQueueName, 100);
}

export function createNotificationsQueue(redis: RedisTarget, prefix = checksPrefix) {
  return createQueue<NotificationJob>(redis, prefix, notificationsQueueName, true);
}

export type ChecksQueue = ReturnType<typeof createChecksQueue>['queue'];
export type NotificationsQueue = ReturnType<typeof createNotificationsQueue>['queue'];

export function dispatchJobId(runId: string, attempt: number) {
  return `${runId}-${attempt}`;
}

export function readDispatchAttempt(runId: string, jobId: string | undefined) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(runId) || !jobId?.startsWith(`${runId}-`)) return;
  const suffix = jobId.slice(runId.length + 1);
  const attempt = Number(suffix);
  if (/^[1-9]\d*$/.test(suffix) && attempt <= 2_147_483_647) return attempt;
}
