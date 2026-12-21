/**
 * Shared request validation middleware.
 *
 * The default @hono/zod-validator failure response serializes the raw ZodError
 * (`{ success: false, error: { name: 'ZodError', issues: [...] } }`) to the client,
 * which is neither the FR-ERR-001 envelope (docs/FRD-QADemo.md §10.1) nor the shape
 * the published API contract promises (issue #3). Throwing the ZodError instead -
 * the same pattern the manual safeParse sites in routes/admin.ts already use -
 * hands it to the global error handler, which maps it to
 * `VALIDATION_ERROR` / `Validation failed` / `details[field] = [message]`.
 */
import { zValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { z } from 'zod';
import type { Env, Variables } from '../types/bindings';

type AppEnv = { Bindings: Env; Variables: Variables };

export const validator = <T extends z.ZodTypeAny, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T
) =>
  zValidator<T, Target, AppEnv, string>(target, schema, (result) => {
    if (!result.success) {
      throw result.error;
    }
  });
