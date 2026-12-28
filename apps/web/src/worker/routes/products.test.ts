/**
 * Route-level contract tests for the public product catalog (issue Dmytro925/manual_project_1#68).
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { productRoutes } from './products';
import { errorHandler } from '../middleware/error-handler';
import type { Env, Variables, ProductRow } from '../types/bindings';

interface CatalogProduct {
  id: number;
  slug: string;
  imageKey: string | null;
  imageUrl?: string;
}

interface CatalogResponse {
  success: boolean;
  data: CatalogProduct[];
  meta: { total: number };
}

/** Mirrors the production wiring in worker/index.ts: product routes plus the error handler. */
function createTestApp() {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.route('/products', productRoutes);
  app.onError(errorHandler);
  return app;
}

function productRow(overrides: Partial<ProductRow> & { id: number; name: string }): ProductRow {
  return {
    slug: `product-${overrides.id}`,
    description: 'A catalog product.',
    price: 10,
    stock: 5,
    image_key: `products/product-${overrides.id}.jpg`,
    is_active: 1,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
    ...overrides,
  };
}

/**
 * Minimal D1 stand-in. The catalog query takes no binds, so it just answers with the
 * given rows - already in the `ORDER BY name` order the SQL produces - and nothing else.
 */
function createFakeDb(rows: ProductRow[]) {
  const db = {
    prepare() {
      const statement = {
        bind() {
          return statement;
        },
        async all<T>() {
          return { results: rows as unknown as T[] };
        },
        async first<T>() {
          return (rows[0] as unknown as T) ?? null;
        },
        async run() {
          return { meta: { changes: 0, last_row_id: 0 } };
        },
      };
      return statement;
    },
  };
  return db as unknown as Env['DB'];
}

async function listCatalog(db: Env['DB']) {
  const response = await createTestApp().request('/products', undefined, { DB: db } as unknown as Env);
  const json = (await response.json()) as CatalogResponse;
  return { response, json };
}

// Same shape as the live drift in issue #68: seeded products that never got an image.
const ROWS: ProductRow[] = [
  productRow({ id: 1, name: 'Alpha Widget' }),
  productRow({ id: 2, name: 'Beta Gadget', image_key: null }),
  productRow({ id: 3, name: 'Gamma Gizmo', image_key: '' }),
  productRow({ id: 4, name: 'Delta Doohickey' }),
];

describe('GET /api/products catalog contract', () => {
  it('omits products that have no image', async () => {
    const { response, json } = await listCatalog(createFakeDb(ROWS));

    expect(response.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.map((product) => product.id)).toEqual([1, 4]);
  });

  it('reports meta.total for the products it actually returned', async () => {
    const { json } = await listCatalog(createFakeDb(ROWS));

    // PROD-001 compares len(data) with meta.total, so the meta must describe the
    // filtered response, not the raw active row count.
    expect(json.meta.total).toBe(json.data.length);
    expect(json.meta.total).toBe(2);
  });

  it('carries string imageKey and imageUrl on every item it returns', async () => {
    const { json } = await listCatalog(createFakeDb(ROWS));

    for (const product of json.data) {
      expect(typeof product.imageKey).toBe('string');
      expect(typeof product.imageUrl).toBe('string');
      expect(product.imageUrl).toBe(`/api/images/${product.imageKey}`);
    }
  });

  it('keeps a full catalog untouched', async () => {
    const { json } = await listCatalog(createFakeDb([ROWS[0], ROWS[3]]));

    expect(json.data.map((product) => product.id)).toEqual([1, 4]);
    expect(json.meta.total).toBe(2);
  });
});
