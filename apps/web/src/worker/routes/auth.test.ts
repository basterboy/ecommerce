/**
 * Route-level contract tests for the auth endpoints (issue Dmytro925/manual_project_1#50).
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { authRoutes } from './auth';
import { errorHandler } from '../middleware/error-handler';
import { generateRefreshToken, hashToken } from '../middleware/auth';
import type { Env, Variables } from '../types/bindings';

const JWT_SECRET = 'unit-test-secret-value-with-at-least-32-characters';

interface StoredSession {
  id: string;
  user_id: number;
  refresh_token_hash: string;
  expires_at: string;
}

interface AuthPayload {
  success: boolean;
  data?: { accessToken?: string; refreshToken?: string; user?: { id: number } };
  error?: { code: string };
}

/** Mirrors the production wiring in worker/index.ts: auth routes plus the error handler. */
function createTestApp() {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.route('/auth', authRoutes);
  app.onError(errorHandler);
  return app;
}

/**
 * Minimal D1 stand-in. It records the sessions it is asked to write and answers only the
 * queries these routes issue. The users lookup deliberately returns no row, so login falls
 * back to the built-in test accounts - the same path a freshly seeded database takes.
 */
function createFakeDb(options: { failSessionInserts?: boolean } = {}) {
  const sessions: StoredSession[] = [];

  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];

      const statement = {
        bind(...values: unknown[]) {
          binds = values;
          return statement;
        },
        async first<T>() {
          if (!sql.includes('FROM sessions')) return null;
          const stored = sessions.find((row) => row.refresh_token_hash === binds[0]);
          if (!stored) return null;
          return {
            ...stored,
            username: 'standard_user',
            user_type: 'standard',
            email: null,
            phone: null,
            avatar_url: null,
          } as unknown as T;
        },
        async all<T>() {
          return { results: [] as T[] };
        },
        async run() {
          if (sql.includes('INSERT INTO sessions')) {
            if (options.failSessionInserts) {
              throw new Error('D1_ERROR: simulated write failure');
            }
            const [id, user_id, refresh_token_hash, expires_at] = binds as [
              string,
              number,
              string,
              string,
            ];
            sessions.push({ id, user_id, refresh_token_hash, expires_at });
          }
          if (sql.includes('DELETE FROM sessions')) {
            const index = sessions.findIndex((row) => row.refresh_token_hash === binds[0]);
            if (index !== -1) sessions.splice(index, 1);
          }
          return { meta: { changes: 1, last_row_id: 1 } };
        },
      };

      return statement;
    },
  };

  return { db: db as unknown as Env['DB'], sessions };
}

function envFor(db: Env['DB']) {
  return { DB: db, JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env;
}

async function login(db: Env['DB']) {
  const response = await createTestApp().request(
    '/auth/login',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'standard_user', password: 'standard123' }),
    },
    envFor(db)
  );
  const json = (await response.json()) as AuthPayload;
  return { response, json };
}

function refresh(db: Env['DB'], init: { body?: string; cookie?: string }) {
  const headers: Record<string, string> = {};
  if (init.body) headers['content-type'] = 'application/json';
  if (init.cookie) headers.cookie = init.cookie;

  return createTestApp().request(
    '/auth/refresh',
    { method: 'POST', headers, body: init.body },
    envFor(db)
  );
}

describe('POST /api/auth/login response contract', () => {
  it('returns the refresh token in the body', async () => {
    const { db } = createFakeDb();
    const { response, json } = await login(db);

    expect(response.status).toBe(200);
    expect(typeof json.data?.refreshToken).toBe('string');
    expect(json.data?.refreshToken).not.toBe('');
  });

  it('stores the session for the refresh token it handed out', async () => {
    const { db, sessions } = createFakeDb();
    const { json } = await login(db);

    const refreshToken = json.data?.refreshToken as string;
    expect(sessions).toHaveLength(1);
    expect(sessions[0].refresh_token_hash).toBe(await hashToken(refreshToken));
  });

  it('still sets the HttpOnly refresh cookie', async () => {
    const { db } = createFakeDb();
    const { response } = await login(db);

    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('refresh_token=');
    expect(cookie).toContain('HttpOnly');
  });

  it('fails the login when the session cannot be stored', async () => {
    const { db, sessions } = createFakeDb({ failSessionInserts: true });
    const { response, json } = await login(db);

    // A login without a persisted session cannot be refreshed once the 15 minute
    // access token dies, so it must not be reported as a success.
    expect(response.status).toBe(500);
    expect(json.error?.code).toBe('INTERNAL_ERROR');
    expect(sessions).toHaveLength(0);
  });
});

describe('POST /api/auth/login session isolation', () => {
  it('issues a different refresh token for every login', async () => {
    const { db, sessions } = createFakeDb();

    const first = await login(db);
    const second = await login(db);

    expect(first.json.data?.refreshToken).not.toBe(second.json.data?.refreshToken);
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map((session) => session.refresh_token_hash)).size).toBe(2);
  });

  it('keeps sessions independent when one signs out', async () => {
    const { db, sessions } = createFakeDb();

    const first = await login(db);
    await login(db);

    const response = await createTestApp().request(
      '/auth/logout',
      { method: 'POST', headers: { cookie: `refresh_token=${first.json.data?.refreshToken}` } },
      envFor(db)
    );

    expect(response.status).toBe(200);
    expect(sessions).toHaveLength(1);
  });
});

describe('generateRefreshToken', () => {
  it('signs a distinct token per session id', async () => {
    const first = await generateRefreshToken(7, JWT_SECRET, 'session-a');
    const second = await generateRefreshToken(7, JWT_SECRET, 'session-b');

    expect(first).not.toBe(second);
    expect(await hashToken(first)).not.toBe(await hashToken(second));
  });
});

describe('POST /api/auth/refresh', () => {
  it('accepts the refresh token in the request body', async () => {
    const { db } = createFakeDb();
    const { json } = await login(db);

    const response = await refresh(db, { body: JSON.stringify({ refreshToken: json.data?.refreshToken }) });
    const body = (await response.json()) as AuthPayload;

    expect(response.status).toBe(200);
    expect(typeof body.data?.accessToken).toBe('string');
  });

  it('still accepts the refresh cookie', async () => {
    const { db } = createFakeDb();
    const { response: loginResponse } = await login(db);
    const cookie = (loginResponse.headers.get('set-cookie') ?? '').split(';')[0];

    const response = await refresh(db, { cookie });
    const body = (await response.json()) as AuthPayload;

    expect(response.status).toBe(200);
    expect(typeof body.data?.accessToken).toBe('string');
  });

  it('rejects a token that has no session', async () => {
    const { db } = createFakeDb();
    const response = await refresh(db, { body: JSON.stringify({ refreshToken: 'not.a.real.token' }) });

    expect(response.status).toBe(401);
  });

  it('rejects a request with neither body token nor cookie', async () => {
    const { db } = createFakeDb();
    const response = await refresh(db, {});

    expect(response.status).toBe(401);
  });
});
