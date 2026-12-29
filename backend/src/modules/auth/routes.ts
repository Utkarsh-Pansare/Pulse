import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { AuthConfig } from '../../config/env.js';
import { requireSession, unauthenticated, type AccountRow, type AuthenticatedResponse, type GetAccountPool, type UserRow } from '../../middleware/auth.js';
import { ApiError, validationError } from '../../middleware/error.js';
import { hashPassword, sessionCookie, sessionCookieOptions, signSession, verifyPassword } from './session.js';

function accountFields(request: Request, allowed: string[]): Record<string, unknown> {
  if (Object.keys(request.query).length) {
    throw validationError({ query: 'Query parameters are not supported.' });
  }
  const body: unknown = request.body;
  if (body === undefined) {
    return {};
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw validationError({ body: 'Expected a JSON object.' });
  }
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw validationError({ body: 'Contains unsupported fields.' });
  }
  return body as Record<string, unknown>;
}

function displayName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 100 || name.includes('\0')) {
    throw validationError({ name: 'Expected a name from 1 to 100 characters.' });
  }
  return name;
}

const emailAtom = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const emailLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const emailPattern = new RegExp(`^${emailAtom}(?:\\.${emailAtom})*@(?:${emailLabel}\\.)+${emailLabel}$`);

function emailAddress(value: unknown) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || email.indexOf('@') > 64 || !emailPattern.test(email)) {
    throw validationError({ email: 'Expected a valid email address up to 254 characters.' });
  }
  return email;
}

function passwordField(value: unknown, field: string, minLength: number) {
  if (typeof value === 'string') {
    const length = [...value].length;
    if (length >= minLength && length <= 128) {
      return value;
    }
  }
  throw validationError({ [field]: `Expected a password from ${minLength} to 128 characters.` });
}

function sendUser(response: Response, user: UserRow, status = 200) {
  response.status(status).json({ data: {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.created_at,
    updatedAt: user.updated_at,
  } });
}

function invalidCredentials() {
  return new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
}

export function createAuthRouter(getPool: GetAccountPool, config: AuthConfig) {
  const router = Router();
  const authenticate = requireSession(getPool, config);
  const cookieOptions = sessionCookieOptions(config);

  router.post('/register', async (request, response) => {
    const fields = accountFields(request, ['name', 'email', 'password']);
    const name = displayName(fields.name);
    const email = emailAddress(fields.email);
    const passwordHash = await hashPassword(passwordField(fields.password, 'password', 12));
    const pool = await getPool();

    try {
      const { rows: [user] } = await pool.query<UserRow>(
        `INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)
         RETURNING id, name, email, created_at, updated_at`,
        [randomUUID(), name, email, passwordHash],
      );
      sendUser(response, user, 201);
    } catch (error) {
      const failure = error as { code?: string; constraint?: string };
      if (failure.code === '23505' && failure.constraint === 'users_email_key') {
        throw new ApiError(409, 'EMAIL_IN_USE', 'Email is already in use.');
      }
      throw error;
    }
  });

  router.post('/login', async (request, response) => {
    const fields = accountFields(request, ['email', 'password']);
    const email = emailAddress(fields.email);
    const password = passwordField(fields.password, 'password', 1);
    const pool = await getPool();
    const { rows: [user] } = await pool.query<AccountRow>(
      `SELECT id, name, email, created_at, updated_at, password_hash, token_version
       FROM users WHERE email = $1`,
      [email],
    );

    if (!user) {
      // Do comparable password work for an unknown account.
      await hashPassword(password);
      throw invalidCredentials();
    }
    if (!await verifyPassword(user.password_hash, password)) {
      throw invalidCredentials();
    }

    response.cookie(sessionCookie, signSession(config, user.id, user.token_version), {
      ...cookieOptions,
      maxAge: config.ttlSeconds * 1000,
    });
    sendUser(response, user);
  });

  router.get('/me', authenticate, (request, response: AuthenticatedResponse) => {
    accountFields(request, []);
    sendUser(response, response.locals.user);
  });

  router.patch('/me', authenticate, async (request, response: AuthenticatedResponse) => {
    const name = displayName(accountFields(request, ['name']).name);
    const { id, token_version } = response.locals.user;
    const pool = await getPool();
    const { rows: [user] } = await pool.query<UserRow>(
      `UPDATE users SET name = $1, updated_at = now() WHERE id = $2 AND token_version = $3
       RETURNING id, name, email, created_at, updated_at`,
      [name, id, token_version],
    );
    if (!user) {
      throw unauthenticated();
    }
    sendUser(response, user);
  });

  router.post('/password', authenticate, async (request, response: AuthenticatedResponse) => {
    const fields = accountFields(request, ['currentPassword', 'newPassword']);
    const currentPassword = passwordField(fields.currentPassword, 'currentPassword', 1);
    const newPassword = passwordField(fields.newPassword, 'newPassword', 12);
    const { id, token_version, password_hash } = response.locals.user;
    if (!await verifyPassword(password_hash, currentPassword)) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
    }

    const passwordHash = await hashPassword(newPassword);
    const pool = await getPool();
    const result = await pool.query(
      `UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = now()
       WHERE id = $2 AND token_version = $3`,
      [passwordHash, id, token_version],
    );
    if (!result.rowCount) {
      throw unauthenticated();
    }
    response.clearCookie(sessionCookie, cookieOptions).status(204).end();
  });

  router.post('/logout', authenticate, async (request, response: AuthenticatedResponse) => {
    accountFields(request, []);
    const { id, token_version } = response.locals.user;
    const pool = await getPool();
    const result = await pool.query(
      `UPDATE users SET token_version = token_version + 1, updated_at = now()
       WHERE id = $1 AND token_version = $2`,
      [id, token_version],
    );
    if (!result.rowCount) {
      throw unauthenticated();
    }
    response.clearCookie(sessionCookie, cookieOptions).status(204).end();
  });

  return router;
}
