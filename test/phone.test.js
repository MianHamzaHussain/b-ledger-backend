import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, toWhatsApp } from '../utils/phone.js';

/** One spelling per number — including the digits an Urdu keyboard types, which `\D` would have thrown away. */
test('Urdu and Arabic-Indic digits become the same number as ordinary ones', () => {
  assert.equal(normalizePhone('۰۳۰۰۱۲۳۴۵۶۷'), '03001234567');
  assert.equal(normalizePhone('٠٣٠٠١٢٣٤٥٦٧'), '03001234567');
  assert.equal(normalizePhone('+۹۲ ۳۰۰ ۱۲۳۴۵۶۷'), '03001234567');
  assert.equal(normalizePhone('0300-۱۲۳۴۵۶۷'), '03001234567');
});

test('ordinary numbers are unchanged', () => {
  for (const typed of ['0300-1234567', '+92 300 1234567', '00923001234567', '3001234567']) {
    assert.equal(normalizePhone(typed), '03001234567');
  }
  assert.equal(normalizePhone('042 111 222 333'), '042111222333');
  assert.equal(toWhatsApp('03001234567'), '923001234567');
});
