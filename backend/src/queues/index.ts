import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { validateCheckEnvironment } from '../config/env.js';

export type RedisTarget = ReturnType<typeof validateCheckEnvironment>['redis'];
export type CheckJob = { runId: string };

export const checksQueueName = 'checks';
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

export function createChecksQueue(redis: RedisTarget, prefix = checksPrefix) {
  const client = new Redis(checksConnection(redis));
  const queue = new Queue<CheckJob>(checksQueueName, {
    prefix,
    connection: client,
    defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
  });
  queue.on('error', () => console.error('The checks queue connection failed.'));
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

export type ChecksQueue = ReturnType<typeof createChecksQueue>['queue'];

export function dispatchJobId(runId: string, attempt: number) {
  return `${runId}-${attempt}`;
}

export function readDispatchAttempt(runId: string, jobId: string | undefined) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(runId) || !jobId?.startsWith(`${runId}-`)) return;
  const suffix = jobId.slice(runId.length + 1);
  const attempt = Number(suffix);
  if (/^[1-9]\d*$/.test(suffix) && attempt <= 2_147_483_647) return attempt;
}
