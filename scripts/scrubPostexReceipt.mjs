/**
 * Makes a test fixture for the PostEx receipt reader from a real Cash Payment Receipt PDF — NOT run in CI.
 *
 *   node scripts/scrubPostexReceipt.mjs <the PDF> <out.json>
 *
 * The real file holds the merchant's name, address, phone and email, and every parcel's origin and destination city.
 * This keeps only the text items (page, x, y, text) the reader needs and replaces each personal item. It then refuses to
 * write if anything it replaced still appears, or if anything that looks like an email or a mobile number is left. Commit
 * only the JSON, and read it yourself first. Never commit the PDF.
 */
import fs from 'node:fs';
import { pdfTextItems } from '../utils/couriers/postexReceipt.js';

const TEST_PHONE = '0300-0000000';
const TEST_EMAIL = 'merchant@example.com';
const HEADER_WORDS = new Set(['Origin City', 'Destination City', 'Status']);

/** Items → `{ scrubbed, problems }`. `problems` is empty only when nothing personal is left. */
export const scrubPostexItems = items => {
  // Page 1, left column: the merchant block (between "Merchant Details" and the end of "Contact Details").
  const block = items.filter(i => i.page === 1 && i.x < 250 && i.y > 400 && i.y < 580);
  const labels = new Set(['Merchant Details', 'Contact Details', 'Mobile Phone', 'Email']);
  const sorted = [...block].sort((a, b) => b.y - a.y);
  const originals = new Set();
  const replacement = new Map();
  let seenName = false;
  let afterAddress = false;
  for (const i of sorted) {
    const text = i.str.trim();
    if (labels.has(text)) {
      if (text === 'Contact Details') afterAddress = true;
      continue;
    }
    if (!text) continue;
    originals.add(text);
    if (/@/.test(text)) replacement.set(i, TEST_EMAIL);
    else if (/^0\d{2,3}-?\d{6,8}$/.test(text)) replacement.set(i, TEST_PHONE);
    else if (!seenName) {
      replacement.set(i, 'TEST MERCHANT');
      seenName = true;
    } else if (!afterAddress && /,/.test(text)) replacement.set(i, 'TEST STREET');
    else replacement.set(i, 'TEST CITY');
  }

  const scrubbed = items.map(i => {
    if (replacement.has(i)) return { ...i, str: replacement.get(i) };
    // The origin and destination city columns of every parcel row (the status column starts at x ≈ 216).
    if (
      i.x >= 100 &&
      i.x < 212 &&
      !HEADER_WORDS.has(i.str.trim()) &&
      /^[A-Za-z .-]+$/.test(i.str.trim())
    ) {
      // On page 1 only the rows below the table header; later pages are rows from top to bottom.
      if (i.page > 1 || i.y < 310) return { ...i, str: 'CITY' };
    }
    return i;
  });

  const problems = [];
  for (const i of scrubbed) {
    if (i.str !== TEST_EMAIL && /[\w.+-]+@[\w-]+\.[\w.]+/.test(i.str))
      problems.push(`an email is left: page ${i.page}`);
    if (i.str !== TEST_PHONE && /\b03\d{2}-?\d{7}\b/.test(i.str))
      problems.push(`a mobile number is left: page ${i.page}`);
    if (
      originals.has(i.str.trim()) &&
      !i.str.startsWith('TEST ') &&
      i.str !== TEST_EMAIL &&
      i.str !== TEST_PHONE
    )
      problems.push(`"${i.str.slice(0, 3)}…" from the merchant block is left`);
  }
  return { scrubbed, problems: [...new Set(problems)] };
};

// Run as a command only when it is the entry file, so a test can import the function above.
if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    console.error('Usage: node scripts/scrubPostexReceipt.mjs <receipt.pdf> <out.json>');
    process.exit(1);
  }
  const { scrubbed, problems } = scrubPostexItems(await pdfTextItems(fs.readFileSync(input)));
  if (problems.length) {
    console.error(`Refusing to write — still looks personal:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  fs.writeFileSync(output, `${JSON.stringify(scrubbed)}\n`);
  console.log(`Wrote ${scrubbed.length} items to ${output}`);
}
