import { test } from 'node:test';
import assert from 'node:assert/strict';
import ErrorResponse from '../utils/errorResponse.js';
import errorHandler from '../middlewares/errorHandler.js';

const run = err => {
  let body;
  let code;
  const res = {
    status(c) {
      code = c;
      return this;
    },
    json(b) {
      body = b;
    }
  };
  errorHandler(err, { method: 'POST', originalUrl: '/x' }, res, () => {});
  return { code, body };
};

test('a list of problems is kept as a list and joined by lines', () => {
  const e = new ErrorResponse(['First problem', 'Second problem'], 400);
  assert.deepEqual(e.errors, ['First problem', 'Second problem']);
  assert.equal(e.message, 'First problem\nSecond problem');
});

test('a plain string is unchanged', () => {
  const e = new ErrorResponse('Nope', 404);
  assert.equal(e.message, 'Nope');
  assert.equal(e.errors, undefined);
});

test('the handler answers an array for a list and a string otherwise', () => {
  const list = run(new ErrorResponse(['A', 'B'], 400));
  assert.equal(list.code, 400);
  assert.deepEqual(list.body, { success: false, error: ['A', 'B'] });
  const one = run(new ErrorResponse('Only one', 400));
  assert.deepEqual(one.body, { success: false, error: 'Only one' });
});

test('a Mongoose validation error answers every message as a list', () => {
  const err = {
    name: 'ValidationError',
    errors: { a: { message: 'Name is required' }, b: { message: 'Phone is required' } }
  };
  const { body } = run(err);
  assert.deepEqual(body.error, ['Name is required', 'Phone is required']);
});

import { limitProblems, paperWords } from '../utils/couriers/problems.js';

test('a long run of per-parcel problems is shortened, totals stay', () => {
  const lines = [
    ...Array.from({ length: 12 }, (_, i) => `Parcel 10${i}: wrong`),
    'Net total: the parcels add up to 1, the receipt says 2'
  ];
  const out = limitProblems(lines);
  assert.equal(out.filter(l => l.startsWith('Parcel ')).length, 5);
  assert.ok(out.includes('…and 7 more parcels'));
  assert.ok(out.includes('Net total: the parcels add up to 1, the receipt says 2'));
});

test('six or fewer per-parcel problems are all kept', () => {
  const lines = Array.from({ length: 6 }, (_, i) => `Row ${i}: wrong`);
  assert.deepEqual(limitProblems(lines), lines);
});

test('a code key is told in the paper words, never as a key', () => {
  assert.equal(
    paperWords({ deductionPaisa: 'Deduction (4%)' }, 'deductionPaisa'),
    'Deduction (4%)'
  );
  assert.equal(paperWords({}, 'someThingPaisa'), 'someThing');
});
