import { test } from 'node:test';
import assert from 'node:assert/strict';

import swaggerSpec from '../config/swagger.js';

// A broken file glob gives an empty spec and no error, so the paths are counted.
test('the API docs still find the route files', () => {
  const paths = Object.keys(swaggerSpec.paths ?? {});
  assert.ok(paths.length > 100, `only ${paths.length} paths`);
  assert.ok(paths.includes('/auth/login'));
  assert.ok(paths.includes('/orders/{id}'));
  // A block with a YAML mistake is skipped with only a log line: Brands once went missing that way.
  assert.ok(paths.includes('/brands/lookup'));
});
