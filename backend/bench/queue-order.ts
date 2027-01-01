import type { ChecksQueue } from '../src/queues/index.js';
import { priorityRank } from '../src/scheduling/policy.js';

type QueueJob = Parameters<ChecksQueue['addBulk']>[0][number];

export function rankJob(job: QueueJob, rank: number): QueueJob {
  if (!Number.isInteger(rank) || rank < priorityRank.LOW || rank > priorityRank.CRITICAL) {
    throw new Error('Missing or invalid scheduler admission rank.');
  }
  return { ...job, opts: { ...job.opts, priority: priorityRank.CRITICAL - rank + 1 } };
}

export function withPrioritized(types: Parameters<ChecksQueue['getJobCounts']>) {
  return [...new Set([...types, 'prioritized' as const])];
}

export type Deadline = { earliest: number; latest: number };
type Publication = { submit?: number; enqueued?: number; deadline?: Deadline; delivered?: number };

export function publicationTiming(attempt: Publication) {
  if (attempt.enqueued === undefined) return 'unconfirmed';
  if (!attempt.deadline) return 'uncertain';
  if (attempt.enqueued < attempt.deadline.earliest) return 'eligible';
  if (attempt.submit !== undefined && attempt.submit >= attempt.deadline.latest) return 'expired';
  return 'uncertain';
}

export function preProbeLoss(attempts: Publication[]) {
  if (!attempts.length) return 'before reservation';
  const states = attempts.map(publicationTiming);
  if (states.every(state => state === 'unconfirmed')) return 'unconfirmed publication';
  if (states.every(state => state === 'expired' || state === 'unconfirmed')) return 'enqueue after deadline';
  const eligible = attempts.filter(attempt => publicationTiming(attempt) === 'eligible');
  if (!eligible.length) return 'enqueue deadline uncertain';
  if (eligible.every(attempt => attempt.delivered === undefined)) return 'expired queued without delivery';
  if (eligible.every(attempt => attempt.delivered === undefined || attempt.delivered >= attempt.deadline!.latest)) {
    return 'expired waiting for worker';
  }
  if (eligible.some(attempt => attempt.delivered !== undefined && attempt.delivered < attempt.deadline!.earliest)) {
    return 'worker entered before deadline';
  }
  return 'worker deadline uncertain';
}
