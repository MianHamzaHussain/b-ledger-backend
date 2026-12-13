import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { REDACT_PATHS } from '../utils/logger.js';

test('a logged sign-in step carries no code, ticket, password, secret or backup codes', () => {
  const lines = [];
  const log = pino(
    { redact: { paths: REDACT_PATHS, censor: '[redacted]' } },
    { write: line => lines.push(line) }
  );
  log.info(
    {
      req: { body: { ticket: 'T1CKET', code: '123456', password: 'hunter2hunter2' } },
      user: { secret: 'BASE32SECRET', backupCodes: ['AAAAA-BBBBB'] }
    },
    'two-step'
  );
  const text = lines.join('');
  for (const leak of ['T1CKET', '123456', 'hunter2hunter2', 'BASE32SECRET', 'AAAAA-BBBBB']) {
    assert.ok(!text.includes(leak), leak);
  }
});
