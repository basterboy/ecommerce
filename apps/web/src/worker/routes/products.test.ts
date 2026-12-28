/**
 * Route-level contract tests for GET /api/products/id/:id
 * (issue Dmytro925/manual_project_1#57).
 *
 * The documented contract (docs/openapi.yaml `ProductId`: integer >= 1) is an
 * exact positive-integer segment. `parseInt` accepted decorated segments
 * ('13abc', '13.5', '013', '+13', leading/trailing whitespace) and resolved
 * them to the real product with HTTP 200 instead of refusing them with the
 * VALIDATION_ERROR envelope.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { productRoutes } from './products';
import { errorHandler } from '../middleware/error-handler';
import type { Env, Variables, ProductRow } from '../types/bindings';

const PRODUCT_ID = 13;

interface ProductPayload {
  success: boolean;
  data?: { id?: number };
  error?: { code?: string; message?: string };
}

/** Mirrors the production wiring in worker/index.ts: product routes plus the error handler. */
function createTestApp() {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.route('/products', productRoutes);
  app.onError(errorHandler);
  return app;
}

/**
 * Minimal D1 stand-in. It records every query it is asked to run and answers
 * only the by-id product lookup, and only for the live product below - so a
 * 200 for a decorated segment could not hide an id coercion.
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

function getById(db: Env['DB'], segment: string) {
  return createTestApp().request(
    `/products/id/${encodeURIComponent(segment)}`,
    undefined,
    { DB: db, JWT_SECRET: 'unit-test-secret-value-with-at-least-32-characters', ENVIRONMENT: 'test' } as unknown as Env
  );
}

describe('GET /api/products/id/:id accepts an exact positive integer', () => {
  it('resolves the live product for a plain id segment', async () => {
    const { db } = createFakeDb();
    const response = await getById(db, `${PRODUCT_ID}`);
    const json = (await response.json()) as ProductPayload;

    expect(response.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data?.id).toBe(PRODUCT_ID);
  });
});

describe('GET /api/products/id/:id refuses decorated id segments (PID-005)', () => {
  // Every variant decorates the same live id: junk suffix, decimal fraction,
  // leading zero, leading plus, surrounding whitespace. The two last rows keep
  // coverage of the plain malformed segments the old guard already rejected.
  const decorated = ['13abc', '13.5', '013', '+13', '13 ', ' 13', '0', '-13', 'abc'];

  it.each(decorated)('refuses %j with the VALIDATION_ERROR envelope, not the product', async (segment) => {
    const { db, queries } = createFakeDb();
    const response = await getById(db, segment);
    const json = (await response.json()) as ProductPayload;

    expect(response.status).toBe(400);
    expect(json.success).toBe(false);
    expect(json.error?.code).toBe('VALIDATION_ERROR');
    expect(json.error?.message).toBeTypeOf('string');
    expect((json.error?.message ?? '').length).toBeGreaterThan(0);
    // The decorated segment must not resolve a product record.
    expect(json).not.toHaveProperty('data');
    // Refusal happens before any lookup, so no id coercion can happen.
    expect(queries).toHaveLength(0);
  });
});
