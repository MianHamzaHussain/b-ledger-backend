import { amountToPaisa, pdfTextItems } from './postexReceipt.js';
import { limitProblems, paperWords } from './problems.js';

// TCS's own words for a total that could not be read (a code key never reaches a person).
const STATEMENT_LABELS = {
  shippingPaisa: 'Shipping Charges',
  osaPaisa: 'OSA',
  handlingPaisa: 'Handling',
  otherChargesPaisa: 'Other Charges',
  priceAdjustmentPaisa: 'Price Adjustment',
  fuelPaisa: 'Fuel Surcharge',
  notificationPaisa: 'Notification Charges',
  netShippingPaisa: 'Net Shipping Charges',
  salesTaxPaisa: 'Sales Tax',
  codCollectedPaisa: 'COD Collected Amount',
  codPaisa: 'Total COD Amount',
  returnCodPaisa: 'Return COD Amount',
  preSchedulePaisa: 'Pre Schedule Payment Adj',
  gstWhPaisa: 'GST WH',
  itWhPaisa: 'IT WH',
  extraWhPaisa: 'Addl.Non Filer IT WH',
  othersDeductionsPaisa: 'Others Deductions',
  arrearsPaisa: 'Arrears',
  netPayablePaisa: 'Net Payable',
  invoicePaisa: 'Total Invoice Amount',
  insurancePaisa: 'Insurance'
};
const ROW_LABELS = {
  cod: 'COD',
  shipping: 'shipping',
  it: 'income tax',
  addl: 'extra tax',
  net: 'net'
};

/**
 * Reading a TCS "Payment Detail" statement — the PDF TCS's ENVIO portal gives for each month's payouts. It is the only record
 * of what TCS actually collected, withheld and charged, parcel by parcel, so it (not a calculation) fills the courier's wallet.
 *
 * The page is laid out SIDEWAYS: each statement row is a column of text and each field is a band of the page, so every cell is
 * found by POSITION — a row is the stretch of x from its "Sr. #" to the next one, a field is a band of y, and a number that
 * wrapped inside its cell (`5293.1` + `6`) is joined back. The file is accepted only if it adds up (every row against TCS's own
 * rule, and the rows against the printed totals): a layout change shows up as a refusal, never a half-read statement.
 *
 * Personal details printed on the statement (IBAN, CNIC, NTN, STRN, the account holder's name and address, every consignee) are
 * never returned. Only figures, tracking numbers, the invoice number and the account number are.
 */

/** Where each field of the table sits down the page (y bands). Numbers are right-aligned, so each is a range. */
const BANDS = {
  sr: [15, 40],
  cn: [48, 75],
  status: [440, 470],
  cod: [500, 552],
  shipping: [572, 600],
  osaGst: [625, 660],
  it: [668, 695],
  addl: [700, 725],
  pre: [730, 760],
  net: [775, 800]
};

/** TCS adds a 30 % fuel surcharge and 16 % sales tax to shipping and OSA: 1.30 × 1.16. */
const CHARGE_FACTOR = 1.508;
/** A row's printed shipping is rounded to the rupee while TCS works from the exact figure: at most about 77 paisa apart. */
const ROW_TOLERANCE = 80;
/** TCS rounds each printed total to the rupee. */
const TOTAL_TOLERANCE = 100;

const STATUS_OF = [
  [/return\s*to\s*origin/i, 'return-to-origin'],
  [/return\s*to\s*shipper/i, 'return-to-shipper'],
  [/in\s*process/i, 'in-process'],
  [/delivered/i, 'delivered']
];

const MONTHS = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
};

/** "04 Dec, 2026" → "2026-12-04" (a Pakistan day), or null. */
const reportingDay = text => {
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*,?\s+(\d{4})/.exec(String(text ?? ''));
  const month = m && MONTHS[m[2].toLowerCase()];
  return month ? `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
};

/** "+ 118,490" / "- 41,500" / "0" → paisa (a sign may be printed apart from the number). */
const signedPaisa = text => {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const negative = raw.startsWith('-');
  const value = amountToPaisa(raw.replace(/^[+-]\s*/, ''));
  return value === null ? null : negative ? -value : value;
};

/** A table cell: "--" or blank is zero (and `has` says it was not printed), anything else a number. */
const cellPaisa = text => {
  const t = String(text ?? '').trim();
  if (!t || /^-+$/.test(t)) return { has: false, paisa: 0 };
  const paisa = signedPaisa(t);
  return paisa === null ? null : { has: true, paisa };
};

/** Does this PDF carry TCS's "Payment Detail" title on its first page? */
export const isTcsStatement = items =>
  items.some(i => i.page === 1 && /TCS\s+Payment\s+Detail/i.test(i.str));

/** The value printed beside a label on page 1 ("Invoice Number:" → its value), in the header block. */
const headerValue = (items, label) => {
  const tag = items.find(i => i.page === 1 && i.str.trim() === label && i.x < 60);
  if (!tag) return null;
  return (
    items
      .filter(i => i.page === 1 && i.x > tag.x + 40 && Math.abs(i.y - tag.y) <= 3)
      .sort((a, b) => a.x - b.x)
      .map(i => i.str.trim())
      .join(' ') || null
  );
};

/** The figure printed on the same line as a summary label, on one side of page 1 ('left' = invoice, 'right' = payment). */
const summaryValue = (items, startsWith, side) => {
  const tag = items.find(
    i =>
      i.page === 1 &&
      i.y > 440 &&
      i.y < 600 &&
      (side === 'left' ? i.x < 100 : i.x > 280 && i.x < 400) &&
      i.str.trim().toLowerCase().startsWith(startsWith.toLowerCase())
  );
  if (!tag) return null;
  const value = items
    .filter(
      i =>
        i.page === 1 &&
        Math.abs(i.y - tag.y) <= 2 &&
        (side === 'left' ? i.x > 150 && i.x < 290 : i.x > 480)
    )
    .sort((a, b) => a.x - b.x)
    .map(i => i.str.trim())
    .join(' ');
  return signedPaisa(value);
};

const inBand = (item, [from, to]) => item.y >= from && item.y < to;

/** The text of one cell of one row: its fragments in order of x, joined. */
const cellText = (rowItems, band, joiner = '') =>
  rowItems
    .filter(i => inBand(i, band))
    .sort((a, b) => a.x - b.x)
    .map(i => i.str.trim())
    .join(joiner);

/**
 * Every page prints "Page 2 of" and, a little lower, its total ("3") at the far edge. The page is sideways, so that edge is
 * the LAST row's stretch of x: on a full page the lone digit landed in that row's Net cell ("-199.44" read as "-199.443"), and
 * the row — and with it the whole statement — was refused. The footer is never part of a row, so it is dropped first.
 */
const withoutPageFooters = items => {
  const footers = items.filter(i => /^Page\s+\d+\s+of/i.test(i.str.trim()));
  if (!footers.length) return items;
  return items.filter(
    i =>
      !footers.includes(i) &&
      !(
        /^\d+$/.test(i.str.trim()) &&
        footers.some(
          f => f.page === i.page && Math.abs(f.x - i.x) <= 8 && Math.abs(f.y - i.y) <= 60
        )
      )
  );
};

/**
 * Text items `{ page, x, y, str }` → `{ statement, problems }`. `statement` is null when anything does not add up;
 * `problems` then says what, in plain words.
 */
export const parseTcsStatement = rawItems => {
  const problems = [];
  const items = withoutPageFooters(rawItems);
  if (!isTcsStatement(items)) {
    return { statement: null, problems: ['This is not a TCS Payment Detail statement'] };
  }

  const accountNumber = headerValue(items, 'Account Number:');
  const invoiceNumber = headerValue(items, 'Invoice Number:');
  const period = headerValue(items, 'Payment Period:');
  const reportingDate = reportingDay(headerValue(items, 'Reporting Date:'));
  const filerStatus = headerValue(items, 'Status:');
  if (!accountNumber) problems.push("No account number found on the statement's first page");
  if (!invoiceNumber) problems.push('No invoice number found on the statement');
  if (!reportingDate) problems.push('No reporting date found on the statement');

  const left = label => summaryValue(items, label, 'left');
  const right = label => summaryValue(items, label, 'right');
  const totals = {
    shippingPaisa: left('Shipping Charges'),
    osaPaisa: left('OSA'),
    handlingPaisa: left('Handling'),
    otherChargesPaisa: left('Other Charges'),
    priceAdjustmentPaisa: left('Price Adjustment'),
    fuelPaisa: left('Fuel Surcharge'),
    notificationPaisa: left('Notification Charges'),
    netShippingPaisa: left('Net Shipping Charges'),
    salesTaxPaisa: left('Sales Tax'),
    insurancePaisa: left('Insurance'),
    invoicePaisa: left('Total Invoice Amount'),
    codPaisa: right('Total COD Amount'),
    returnCodPaisa: right('Return COD Amount'),
    codCollectedPaisa: right('COD Collected Amount'),
    preSchedulePaisa: right('Pre Schedule Payment Adj'),
    gstWhPaisa: right('GST WH'),
    itWhPaisa: right('IT WH'),
    extraWhPaisa: right('Addl.Non Filer IT WH'),
    othersDeductionsPaisa: right('Others Deductions'),
    arrearsPaisa: right('Arrears'),
    netPayablePaisa: right('Net Payable')
  };
  for (const [name, value] of Object.entries(totals)) {
    if (value === null)
      problems.push(
        `The statement's "${paperWords(STATEMENT_LABELS, name)}" line could not be read`
      );
  }

  // One row per "Sr. #" on a page: its stretch of x is everything up to the next row's.
  const rows = [];
  for (const page of new Set(items.map(i => i.page))) {
    const onPage = items.filter(i => i.page === page);
    // Only a page with tracking numbers in the table has rows (page 1 prints "Page 1 of 3" in the same band as "Sr. #").
    if (!onPage.some(i => inBand(i, BANDS.cn) && /^\d{8,16}$/.test(i.str.trim()))) continue;
    const srs = onPage
      .filter(i => /^\d{1,3}$/.test(i.str.trim()) && inBand(i, BANDS.sr) && i.x > 15 && i.x < 560)
      .sort((a, b) => a.x - b.x);
    srs.forEach((sr, index) => {
      const to = srs[index + 1]?.x ?? sr.x + 30;
      const rowItems = onPage.filter(i => i.x >= sr.x - 1 && i.x < to - 1);
      const tracking = cellText(rowItems, BANDS.cn);
      const statusText = cellText(rowItems, BANDS.status, ' ');
      const status = STATUS_OF.find(([re]) => re.test(statusText))?.[1] ?? null;
      const cod = cellPaisa(cellText(rowItems, BANDS.cod));
      const shipping = cellPaisa(cellText(rowItems, BANDS.shipping));
      // OSA and GST WH share one cell on the page ("0 120"): the first figure is OSA, the second GST WH.
      const [osaText, gstText] = cellText(rowItems, BANDS.osaGst).split(/\s+/).filter(Boolean);
      const osa = cellPaisa(osaText);
      const gst = cellPaisa(gstText);
      const it = cellPaisa(cellText(rowItems, BANDS.it));
      const addl = cellPaisa(cellText(rowItems, BANDS.addl));
      const net = cellPaisa(cellText(rowItems, BANDS.net));
      rows.push({
        sr: Number(sr.str),
        tracking,
        status,
        statusText,
        cod,
        shipping,
        osa: osa ?? { has: false, paisa: 0 },
        gst: gst ?? { has: false, paisa: 0 },
        it,
        addl,
        net
      });
    });
  }
  if (!rows.length) problems.push('No parcels were found on the statement');

  const clean = [];
  for (const r of rows) {
    const where = r.tracking || `row ${r.sr}`;
    if (!/^\d{8,16}$/.test(r.tracking)) {
      problems.push(`Row ${r.sr}: no tracking number could be read`);
      continue;
    }
    if (!r.status) {
      problems.push(`Row ${r.tracking}: its status "${r.statusText}" is not one this import knows`);
      continue;
    }
    const missing = ['cod', 'shipping', 'it', 'addl', 'net'].filter(k => r[k] === null);
    if (missing.length) {
      problems.push(
        `Row ${where}: could not read ${missing.map(k => paperWords(ROW_LABELS, k)).join(', ')}`
      );
      continue;
    }
    clean.push({
      sr: r.sr,
      tracking: r.tracking,
      status: r.status,
      hasCod: r.cod.has,
      codPaisa: r.cod.paisa,
      hasShipping: r.shipping.has,
      shippingPaisa: r.shipping.paisa,
      osaPaisa: r.osa.paisa,
      gstWhPaisa: r.gst.paisa,
      itWhPaisa: r.it.paisa,
      extraWhPaisa: r.addl.paisa,
      netPaisa: r.net.paisa
    });
  }

  // Every row against TCS's own rule: net = COD − withholdings − (shipping + OSA) × 1.30 × 1.16.
  for (const r of clean) {
    const wh = r.gstWhPaisa + r.itWhPaisa + r.extraWhPaisa;
    const charge = Math.round((r.shippingPaisa + r.osaPaisa) * CHARGE_FACTOR);
    const expected = r.codPaisa - wh - charge;
    if (Math.abs(expected - r.netPaisa) > ROW_TOLERANCE) {
      problems.push(
        `Row ${r.tracking}: TCS's net ${r.netPaisa / 100} does not match its own columns (${expected / 100}). This file can't be read safely.`
      );
    }
  }

  // The rows against the totals printed on the statement.
  const delivered = clean.filter(r => r.status === 'delivered');
  const sumOf = (list, key) => list.reduce((s, r) => s + r[key], 0);
  const near = (label, got, printed, within = TOTAL_TOLERANCE) => {
    if (printed !== null && Math.abs(got - printed) > within) {
      problems.push(
        `${label}: the parcels add up to ${got / 100}, the statement says ${printed / 100}. This file can't be read safely.`
      );
    }
  };
  near('COD Collected', sumOf(delivered, 'codPaisa'), totals.codCollectedPaisa, 0);
  if (
    totals.codPaisa !== null &&
    totals.returnCodPaisa !== null &&
    totals.codCollectedPaisa !== null
  ) {
    near(
      'Total COD less Return COD',
      totals.codPaisa + totals.returnCodPaisa,
      totals.codCollectedPaisa,
      0
    );
  }
  near('GST WH', sumOf(clean, 'gstWhPaisa'), totals.gstWhPaisa);
  near('IT WH', sumOf(clean, 'itWhPaisa'), totals.itWhPaisa);
  near('Addl. Non Filer IT WH', sumOf(clean, 'extraWhPaisa'), totals.extraWhPaisa);
  if (clean.length && totals.shippingPaisa !== null) {
    // Each row's shipping is printed to the rupee, so the total can be a little off by rows.
    near(
      'Shipping Charges',
      sumOf(clean, 'shippingPaisa'),
      totals.shippingPaisa,
      clean.length * 50
    );
  }
  if (
    [
      totals.codCollectedPaisa,
      totals.gstWhPaisa,
      totals.itWhPaisa,
      totals.extraWhPaisa,
      totals.invoicePaisa,
      totals.netPayablePaisa
    ].every(v => v !== null)
  ) {
    // Net Payable = COD collected − the three withholdings − the invoice, with TCS's own other lines. Each printed total is
    // rounded to the rupee, so it may be off by a rupee per summed figure.
    const computed =
      totals.codCollectedPaisa -
      totals.gstWhPaisa -
      totals.itWhPaisa -
      totals.extraWhPaisa -
      Math.abs(totals.invoicePaisa) +
      (totals.arrearsPaisa ?? 0) -
      Math.abs(totals.othersDeductionsPaisa ?? 0) +
      (totals.preSchedulePaisa ?? 0);
    near('Net Payable', computed, totals.netPayablePaisa, 4 * TOTAL_TOLERANCE);
  }
  const seen = new Set();
  for (const r of clean) {
    // One parcel may have two rows (its charge, and later its COD) — never two of the same kind.
    const key = `${r.tracking}|${r.hasCod && r.status === 'delivered' ? 'cod' : 'charge'}`;
    if (seen.has(key)) problems.push(`Parcel ${r.tracking} appears twice on the statement`);
    seen.add(key);
  }

  if (problems.length) return { statement: null, problems: limitProblems(problems) };

  // What TCS charged that belongs to no parcel (its notification charge, its rounding): the invoice less the parcels' own.
  const rowChargesPaisa = clean.reduce(
    (s, r) => s + (r.codPaisa - r.gstWhPaisa - r.itWhPaisa - r.extraWhPaisa - r.netPaisa),
    0
  );
  const invoicePaisa = Math.abs(totals.invoicePaisa);
  return {
    statement: {
      invoiceNumber,
      accountNumber,
      period,
      reportingDate,
      filerStatus,
      totals: {
        netPayablePaisa: totals.netPayablePaisa,
        codCollectedPaisa: totals.codCollectedPaisa,
        whPaisa: totals.gstWhPaisa + totals.itWhPaisa,
        gstWhPaisa: totals.gstWhPaisa,
        itWhPaisa: totals.itWhPaisa,
        extraWhPaisa: totals.extraWhPaisa,
        invoicePaisa,
        notificationPaisa: totals.notificationPaisa ?? 0,
        statementChargesPaisa: invoicePaisa - rowChargesPaisa
      },
      rows: clean
    },
    problems: []
  };
};

/** A TCS statement PDF → `{ statement, problems }`. An unreadable file is a problem, not a crash. */
export const readTcsStatement = async bytes => {
  try {
    return parseTcsStatement(await pdfTextItems(bytes));
  } catch {
    return { statement: null, problems: ['This file could not be read as a PDF'] };
  }
};
