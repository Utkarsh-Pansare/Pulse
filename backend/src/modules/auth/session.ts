import { Algorithm, hash, verify } from '@node-rs/argon2';
import type { CookieOptions } from 'express';
import jwt from 'jsonwebtoken';
import type { AuthConfig } from '../../config/env.js';

export const sessionCookie = 'pulse_session';

const userIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function hashPassword(password: string) {
  return hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

export function verifyPassword(passwordHash: string, password: string) {
  return verify(passwordHash, password);
}

export function signSession(config: AuthConfig, userId: string, version: number) {
  return jwt.sign({ ver: version }, config.secret, {
    algorithm: 'HS256',
    subject: userId,
    expiresIn: config.ttlSeconds,
  });
}

export function verifySession(config: AuthConfig, token: string) {
  try {
    const payload = jwt.verify(token, config.secret, { algorithms: ['HS256'] });
    if (
      typeof payload !== 'string' &&
      typeof payload.sub === 'string' && userIdPattern.test(payload.sub) &&
      Number.isSafeInteger(payload.exp) &&
      typeof payload.ver === 'number' && Number.isSafeInteger(payload.ver) && payload.ver >= 0
    ) {
      return { userId: payload.sub, version: payload.ver };
    }
  } catch (error) {
    if (!(error instanceof jwt.JsonWebTokenError)) {
      throw error;
    }
  }
  return null;
}

export function sessionCookieOptions(config: AuthConfig): CookieOptions {
  return { httpOnly: true, path: '/', sameSite: 'lax', secure: config.secure };
}
