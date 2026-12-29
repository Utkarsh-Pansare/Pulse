import nodemailer from 'nodemailer';
import type { MailConfig } from '../../config/env.js';
import type { DeliveryFailure, NotificationClaim } from './delivery.js';

export const mailDeadlineMs = 5000;

export function buildMail(from: string, claim: NotificationClaim) {
  const event = claim.event_type === 'OPENED' ? 'opened' : 'resolved';
  const name = claim.monitor_name.replace(/[\r\n\t]+/g, ' ');
  return {
    from,
    to: claim.recipient,
    subject: `Pulse incident ${event}`,
    text: `Monitor: ${name}\nIncident: ${claim.incident_id}\nStatus: ${event}\nTime (UTC): ${claim.event_at.toISOString()}\n`,
    messageId: `<${claim.id}@pulse.example.test>`,
  };
}

export function classifyDeliveryFailure(error: unknown): DeliveryFailure {
  const { code, responseCode } = (error ?? {}) as { code?: string; responseCode?: number };
  if (typeof responseCode === 'number' && responseCode >= 500 && responseCode < 600) {
    return { category: 'SMTP_PERMANENT', transient: false };
  }
  if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 500) {
    return { category: 'SMTP_TEMPORARY', transient: true };
  }
  if (code === 'ETIMEDOUT' || code === 'EABORT') return { category: 'TIMEOUT', transient: true };
  if (code && ['ECONNECTION', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EDNS', 'ESOCKET'].includes(code)) {
    return { category: 'CONNECTION', transient: true };
  }
  return { category: 'DELIVERY_ERROR', transient: false };
}

export type SendNotification = (claim: NotificationClaim, signal: AbortSignal) => Promise<void>;

export function createMailSender(config: MailConfig): SendNotification {
  const transport = nodemailer.createTransport({
    host: config.host, port: config.port, secure: false,
    connectionTimeout: mailDeadlineMs, greetingTimeout: mailDeadlineMs, socketTimeout: mailDeadlineMs,
  });
  return async (claim, signal) => {
    const message = { ...buildMail(config.from, claim), signal };
    await transport.sendMail(message);
  };
}
