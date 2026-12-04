/**
 * Makes the test fixture for the TCS statement reader from a real "Payment Detail" PDF — NOT run in CI.
 *
 *   node scripts/scrubTcsStatement.mjs <the PDF> [out.json]
 *
 * The real file holds an IBAN, a CNIC, the account holder's name and address and every consignee's name. This keeps only
 * the text items (page, x, y, text) the reader needs, replacing every personal item with X's of the same width, and changes
 * the account number to TEST00001. It refuses to write anything that still looks personal. Commit only the JSON, and read it
 * yourself first. Never commit the PDF.
 */
import fs from 'node:fs';
import { pdfTextItems } from '../utils/couriers/postexReceipt.js';

const [input, output = 'test/fixtures/tcs-statement-2026-11.json'] = process.argv.slice(2);
if (!input) {
  console.error('Usage: node scripts/scrubTcsStatement.mjs <statement.pdf> [out.json]');
  process.exit(1);
}

const items = await pdfTextItems(fs.readFileSync(input));
const mask = text => text.replace(/[A-Za-z0-9]/g, 'X');

// Page 1's header block: the values beside these labels are kept (none is personal); every other one is masked.
const KEEP = new Set([
  'Payment Period:',
  'Invoice Number:',
  'Reporting Date:',
  'Status:',
  'Net Payable:'
]);
const headerLabels = items.filter(
  i => i.page === 1 && i.x < 60 && i.y > 620 && i.str.trim().endsWith(':')
);
const labelFor = i => headerLabels.find(l => Math.abs(l.y - i.y) <= 3);

// The table's personal bands, in y: customer reference (a brand), booking date's neighbour, consignee, origin, destination.
const PERSONAL_BANDS = [
  [100, 140], // Cust Ref #
  [230, 270], // Consignee
  [290, 330], // Origin
  [340, 380] // Destination
];
// Every x: page 3's rows start further left than page 2's, because the label column is not repeated there.
const inPersonalBand = i => PERSONAL_BANDS.some(([from, to]) => i.y >= from && i.y < to);

const scrubbed = items.map(i => {
  if (i.page === 1 && i.x > 100 && i.y > 620 && !/TCS\s+Payment\s+Detail/i.test(i.str)) {
    const label = labelFor(i);
    if (label?.str.trim() === 'Account Number:') return { ...i, str: 'TEST00001' };
    if (!label || !KEEP.has(label.str.trim())) return { ...i, str: mask(i.str) };
    return i;
  }
  // Customer reference, consignee and cities in the table (page 2 onwards, to the right of the label column).
  if (i.page > 1 && inPersonalBand(i)) return { ...i, str: mask(i.str) };
  return i;
});

const PERSONAL = /PK\d{2}[A-Z]{4}|\d{5}-\d{7}-\d|\b03\d{9}\b|FGEC\d+/;
const leaked = scrubbed.filter(i => PERSONAL.test(i.str));
if (leaked.length) {
  console.error(`Refusing to write: ${leaked.length} item(s) still look personal.`);
  process.exit(1);
}
fs.writeFileSync(output, `${JSON.stringify(scrubbed, null, 2)}\n`);
console.log(`Wrote ${scrubbed.length} items to ${output}`);
