/**
 * Route-level contract tests for unmatched by-id product paths (issue
 * Dmytro925/manual_project_1#58, PID-008).
 *
 * GET /api/products/id/:id is the only route that matches the by-id path. Every
 * other shape under /api/products/id - missing, empty, doubled, trailing, or
 * extra segments, and non-GET verbs - must answer 404 with the documented JSON
 * error envelope, never the router's plain-text `404 Not Found` fallback and
 * never a 401 from the admin middleware. The envelope depends on how
 * worker/index.ts mounts the api app under /api (Hono only consults the notFound
 * handler of the instance that receives the fetch), so these requests go through
 * the real composed app rather than a local test app.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { app } from '../index';
import type { Env, ProductRow } from '../types/bindings';

const JWT_SECRET = 'unit-test-secret-value-with-at-least-32-characters';
const PRODUCT_ID = 13;

interface NotFoundPayload {
  success: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

interface ProductPayload {
  success: boolean;
  data?: { id?: number };
  error?: { code?: string };
}

/**
 * Minimal D1 stand-in. It records every query it is asked to run and answers
 * only the by-id product lookup, and only for the live product below - so a
 * control request can only resolve a product by reaching the real route.
 */
function createFakeDb() {
  const queries: { sql: string; binds: unknown[] }[] = [];

  const row: ProductRow = {
    id: PRODUCT_ID,
    name: 'Test Product',
    slug: 'test-product',
    description: null,
    price: 19.99,
    stock: 5,
    image_key: null,
    is_active: 1,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
  };

  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];

      const statement = {
        bind(...values: unknown[]) {
          binds = values;
          return statement;
        },
        async first<T>() {
          queries.push({ sql, binds });
          if (!sql.includes('FROM products')) return null;
          const [id] = binds as [unknown];
          return id === row.id ? ({ ...row } as unknown as T) : null;
        },
        async all<T>() {
          queries.push({ sql, binds });
          return { results: [] as T[] };
        },
        async run() {
          queries.push({ sql, binds });
          return { meta: { changes: 1, last_row_id: 1 } };
        },
      };

      return statement;
    },
  };

  return { db: db as unknown as Env['DB'], queries };
}

function envFor(db: Env['DB']) {
  return { DB: db, JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env;
}

// The nine requests from the issue, each sent without an Authorization header.
const unmatchedRequests: {
  label: string;
  path: string;
  init: { method: string; headers?: Record<string, string>; body?: string };
}[] = [
  { label: 'GET /api/products/id', path: '/api/products/id', init: { method: 'GET' } },
  { label: 'GET /api/products/id/', path: '/api/products/id/', init: { method: 'GET' } },
  { label: 'GET /api/products/id//13', path: '/api/products/id//13', init: { method: 'GET' } },
  { label: 'GET /api/products/id/13/', path: '/api/products/id/13/', init: { method: 'GET' } },
  {
    label: 'GET /api/products/id/13/extra',
    path: '/api/products/id/13/extra',
    init: { method: 'GET' },
  },
  {
    label: 'PUT /api/products/id/13',
    path: '/api/products/id/13',
    init: { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' },
  },
  { label: 'POST /api/products/id', path: '/api/products/id', init: { method: 'POST', body: '' } },
  {
    label: 'PATCH /api/products/id/13',
    path: '/api/products/id/13',
    init: {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isActive: false }),
    },
  },
  {
    label: 'DELETE /api/products/id/13',
    path: '/api/products/id/13',
    init: { method: 'DELETE' },
  },
];

describe('Unmatched by-id product routes return the JSON error envelope (PID-008)', () => {
  it.each(unmatchedRequests)('$label answers 404 NOT_FOUND', async ({ path, init }) => {
    const { db } = createFakeDb();
    const response = await app.request(path, init, envFor(db));
    const json = (await response.json()) as NotFoundPayload;

    // 404 - notably not 401: the by-id path is not behind the admin middleware.
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(json.success).toBe(false);
    expect(json.error?.code).toBe('NOT_FOUND');
    expect(typeof json.error?.message).toBe('string');
    expect((json.error?.message ?? '').length).toBeGreaterThan(0);
    // The response must not be a product record.
    expect(json).not.toHaveProperty('data');
  });
});

describe('The 404 envelope does not shadow the live by-id route', () => {
  it('GET /api/products/id/13 still returns the product', async () => {
    const { db, queries } = createFakeDb();
    const response = await app.request('/api/products/id/13', undefined, envFor(db));
    const json = (await response.json()) as ProductPayload;

    expect(response.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data?.id).toBe(PRODUCT_ID);
    expect(queries.length).toBeGreaterThan(0);
  });
});
