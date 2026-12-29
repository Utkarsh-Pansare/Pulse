import { parseCookie } from 'cookie';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import type { Pool } from 'pg';
import type { AuthConfig } from '../config/env.js';
import { sessionCookie, verifySession } from '../modules/auth/session.js';
import { ApiError } from './error.js';

export type GetAccountPool = () => Promise<Pick<Pool, 'query'>>;

export type UserRow = {
  id: string;
  name: string;
  email: string;
  created_at: Date;
  updated_at: Date;
};

export type AccountRow = UserRow & { password_hash: string; token_version: number };

export type AuthenticatedResponse = Response<unknown, { user: AccountRow; sessionExpiresAt: number }>;

export function unauthenticated() {
  return new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
}

export function requireWriteOrigin(appOrigin: string): RequestHandler {
  return (request, _response, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.get('origin') !== appOrigin) {
      throw new ApiError(403, 'ORIGIN_REJECTED', 'Request origin is not allowed.');
    }
    next();
  };
}

export function requireSession(getPool: GetAccountPool, config: AuthConfig) {
  return async (request: Request, response: AuthenticatedResponse, next: NextFunction) => {
    const token = parseCookie(request.headers.cookie ?? '')[sessionCookie];
    const session = token && verifySession(config, token);
    if (!token || !session) {
      throw unauthenticated();
    }

    const pool = await getPool();
    const { rows: [user] } = await pool.query<AccountRow>(
      `SELECT id, name, email, created_at, updated_at, password_hash, token_version
       FROM users WHERE id = $1`,
      [session.userId],
    );
    if (!user || user.token_version !== session.version) {
      throw unauthenticated();
    }

    response.locals.user = user;
    // The signature and expiry were checked by verifySession.
    response.locals.sessionExpiresAt = (jwt.decode(token) as JwtPayload & { exp: number }).exp * 1000;
    next();
  };
}
