/**
 * Route-level contract tests for the FR-ERR-001 validation-error envelope
 * (docs/FRD-QADemo.md §10.1), reported in issue basterboy/ecommerce#3.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { authRoutes } from './auth';
import { errorHandler } from '../middleware/error-handler';
import type { Env, Variables } from '../types/bindings';

interface ValidationPayload {
  success: boolean;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, string[]>;
    // Fields of the raw ZodError that must never reach the client.
    issues?: unknown;
    name?: string;
  };
}

const JWT_SECRET = 'unit-test-secret-value-with-at-least-32-characters';

/**
 * These requests fail request-body validation, so no handler - and therefore no
 * DB access - is ever reached. The fake is only here to satisfy the binding type.
 */
function createFakeDb() {
  return {
    prepare() {
      throw new Error('validation failures must not reach the database');
    },
  } as unknown as Env['DB'];
}

/** Mirrors the production wiring in worker/index.ts: routes plus the error handler. */
function createTestApp() {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.route('/auth', authRoutes);
  app.onError(errorHandler);
  return app;
}

async function postJson(path: string, body: unknown) {
  const response = await createTestApp().request(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    { DB: createFakeDb(), JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env
  );
  const json = (await response.json()) as ValidationPayload;
  return { response, json };
}

/** The three fields FR-ERR-001 promises, plus no leak of the Zod internals. */
function expectValidationEnvelope(json: ValidationPayload) {
  expect(json.success).toBe(false);
  expect(json.error?.code).toBe('VALIDATION_ERROR');
  expect(json.error?.message).toBe('Validation failed');
  expect(json.error?.details).toBeTypeOf('object');
  expect(json.error?.issues).toBeUndefined();
  expect(json.error?.name).toBeUndefined();
  expect(JSON.stringify(json)).not.toContain('ZodError');
}

describe('POST /api/auth/login validation errors (FR-ERR-001)', () => {
  it('answers an empty body with the documented VALIDATION_ERROR envelope', async () => {
    const { response, json } = await postJson('/auth/login', {});

    expect(response.status).toBe(400);
    expectValidationEnvelope(json);
    // An absent key fails zod's type check before the schema's custom min(1) message,
    // so the message is zod's built-in 'Required' - the same message the issue's live
    // sample shows. The contract only requires it to be mapped into details.<field>.
    expect(json.error?.details?.username).toEqual(['Required']);
    expect(json.error?.details?.password).toEqual(['Required']);
  });

  it('reports only the field that is missing', async () => {
    const { response, json } = await postJson('/auth/login', { username: 'standard_user' });

    expect(response.status).toBe(400);
    expectValidationEnvelope(json);
    expect(json.error?.details?.username).toBeUndefined();
    expect(json.error?.details?.password).toEqual(['Required']);
  });

  it('keeps the per-field message of a blank-but-present value', async () => {
    const { response, json } = await postJson('/auth/login', { username: '', password: 'x' });

    expect(response.status).toBe(400);
    expectValidationEnvelope(json);
    expect(json.error?.details?.username).toEqual(['Username or email is required']);
  });
});

describe('POST /api/auth/signup validation errors (FR-ERR-001)', () => {
  it('normalizes every failing field into error.details', async () => {
    const { response, json } = await postJson('/auth/signup', {
      email: 'not-an-email',
      phone: '12',
      password: 'short',
      username: '!!',
    });

    expect(response.status).toBe(400);
    expectValidationEnvelope(json);
    expect(json.error?.details?.email).toEqual(['Please enter a valid email address']);
    expect(json.error?.details?.phone).toEqual(['Phone number must be at least 7 digits']);
    // Zod reports every failing check of one field, so assert the schema's own
    // human-readable messages show up per field rather than pinning exact arrays.
    expect(json.error?.details?.password).toContain('Password must be at least 8 characters');
    expect(json.error?.details?.username).toContain('Username must be at least 3 characters');
  });
});
