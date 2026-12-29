import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validateMailEnvironment } from '../../src/config/env.js';
import { notificationLeaseMs, retryDelayMs, type NotificationClaim } from '../../src/modules/notifications/delivery.js';
import { buildMail, classifyDeliveryFailure, mailDeadlineMs } from '../../src/modules/notifications/mail.js';

describe('local notification delivery policy', () => {
  it('backs off by five and ten seconds and stops after the third claim', () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([5000, 10_000, null, null]);
    expect(mailDeadlineMs).toBeLessThan(notificationLeaseMs);
  });

  it.each([
    [{ code: 'ECONNREFUSED' }, 'CONNECTION', true],
    [{ code: 'ETIMEDOUT' }, 'TIMEOUT', true],
    [{ code: 'EABORT' }, 'TIMEOUT', true],
    [{ code: 'EENVELOPE', responseCode: 450 }, 'SMTP_TEMPORARY', true],
    [{ code: 'EENVELOPE', responseCode: 550 }, 'SMTP_PERMANENT', false],
    [null, 'DELIVERY_ERROR', false],
  ] as const)('categorizes a delivery error without persisting its details', (error, category, transient) => {
    expect(classifyDeliveryFailure({ ...error, message: 'sensitive recipient and SMTP response body' }))
      .toEqual({ category, transient });
  });

  it.each(['OPENED', 'RESOLVED'] as const)('builds a plain %s email with a stable identifier', (event_type) => {
    const claim: NotificationClaim = {
      id: randomUUID(), incident_id: randomUUID(), event_type, attempts: 1, claim_token: randomUUID(),
      monitor_name: 'Example\r\nMonitor', recipient: 'owner@example.test',
      event_at: new Date('2026-12-29T12:00:00Z'),
    };
    const mail = buildMail('pulse@example.test', claim);
    expect(mail).toEqual({
      from: 'pulse@example.test', to: 'owner@example.test', subject: `Pulse incident ${event_type.toLowerCase()}`,
      text: `Monitor: Example Monitor\nIncident: ${claim.incident_id}\nStatus: ${event_type.toLowerCase()}\nTime (UTC): 2026-12-29T12:00:00.000Z\n`,
      messageId: `<${claim.id}@pulse.example.test>`,
    });
    expect(buildMail('pulse@example.test', { ...claim, attempts: 2, claim_token: randomUUID() })).toEqual(mail);
  });

  it.each(['mail.example.test', '127.0.0.1.example.test', 'https://localhost'])('rejects SMTP host %s', (host) => {
    expect(() => validateMailEnvironment({ SMTP_HOST: host })).toThrow(/loopback/);
  });

  it('uses a local unauthenticated configuration and validates the port and sender', () => {
    expect(validateMailEnvironment({ SMTP_HOST: 'localhost' })).toEqual({
      host: '127.0.0.1', port: 1025, from: 'pulse@example.test',
    });
    expect(() => validateMailEnvironment({ SMTP_PORT: '65536' })).toThrow(/SMTP_PORT/);
    expect(() => validateMailEnvironment({ MAIL_FROM: 'pulse@example.test\r\nBcc: other@example.test' })).toThrow(/MAIL_FROM/);
  });
});
