import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { CourierError } from './courierError.js';
import { amountToPaisa } from './postexReceipt.js';
import { cityMatchKey } from '../cities.js';

/**
 * TCS E-COM API, written from what the live service and its test service actually answered (2026-12-04, the saved replies in
 * `client_details/tcs-api/probe/replies/`) — not from the guide, which is wrong in places. This file only speaks to TCS: URLs,
 * parameter names, the sign-in and how TCS words an error. It never touches orders or money, and `fetch` is injected so no test
 * can reach the real service or book a real parcel.
 *
 * Sign-in: the business makes a **bearer token** in TCS's portal (valid about three years). Tracking, payment status and the
 * city list need only that. Cost centres (pickup points), booking, labels and cancel also need an **accesstoken**, made from the
 * bearer plus the account's username and password. A failed booking is still HTTP 200 (`consignmentNo: null`, a `FAILURE:`
 * message), so success is only ever a 12-digit consignment number.
 *
 * Personal details in TCS's tracking (the shipper, the consignee, who signed) are never read into anything this file returns.
 */
export const TCS_HOSTS = {
  live: 'https://ociconnect.tcscourier.com',
  test: 'https://devconnect.tcscourier.com'
};
const TIMEOUT_MS = 20_000;
/**
 * The weight declared on a booking (TCS re-weighs the parcel and bills from its own scale). Checked on the live service
 * 2026-12-05: Express takes 0.5 kg; Economy Express refuses anything under 1 kg ("Weight must be 1 KG or greater") and a
 * whole number ("Insert valid Decimal number"), and took 1.5 kg.
 */
const WEIGHT_KG = { O: 0.5, D: 1.5 };
export const weightFor = service => WEIGHT_KG[service] ?? WEIGHT_KG.O;
const MAX_COD = 250_000;
/** `O` Express (the default) or `D` Economy Express. Overland (`OLE`) is refused by TCS for the shop's account ("Invalid service"). */
const DEFAULT_SERVICE = 'O';
const REFRESH_EARLY_MS = 60_000;
const PKT = 5 * 60 * 60 * 1000;

/** Accesstokens by host + a hash of (bearer, username, account): different values never share one. */
const sessions = new Map();
export const clearTcsSessions = () => sessions.clear();

const text = (v, max) =>
  String(v ?? '')
    .trim()
    .slice(0, max);

/** TCS wants a first, a middle and a last name; a shop has one "customer name". */
export const splitName = full => {
  const parts = text(full, 150).split(/\s+/).filter(Boolean);
  const first = parts[0] ?? '';
  const rest = parts.slice(1);
  const long = s => (s.length >= 3 ? s : '');
  return {
    firstname: long(first) || text(full, 50),
    middlename: long(rest[0] ?? '') || long(first) || text(full, 50),
    lastname: long(rest.slice(1).join(' '))
  };
};

/** An address spread over TCS's three 120-character lines. */
export const addressLines = address => {
  const a = text(address, 360);
  return { address1: a.slice(0, 120), address2: a.slice(120, 240), address3: a.slice(240, 360) };
};

/** The three secrets saved for a TCS connection, or a sentence saying they are incomplete. */
const parseCredentials = raw => {
  try {
    const c = JSON.parse(raw);
    if (c.bearer && c.username && c.password) return c;
  } catch {
    /* falls through */
  }
  throw new CourierError('The TCS sign-in details saved for this courier are incomplete');
};

/** The expiry of a bearer token (its `exp` claim), or null. Only the date is read; the token is never logged. */
export const tokenExpiry = bearer => {
  try {
    const payload = JSON.parse(Buffer.from(String(bearer).split('.')[1], 'base64url').toString());
    return Number.isFinite(payload.exp) ? new Date(payload.exp * 1000) : null;
  } catch {
    return null;
  }
};

/** TCS's boilerplate ("For further info, please contact Customer Services…") is never shown. */
const clean = words =>
  String(words ?? '')
    .replace(/\s*\(For further info[^)]*\)/gi, '')
    .trim();

/**
 * "Tuesday Dec 01, 2026 15:01" / "Wednesday Dec 2, 2026 22:52" → an ISO instant. TCS prints Pakistan time with no zone; an
 * unreadable date is `null` (the step is kept without a time, never dropped).
 */
export const trackingTime = value => {
  const m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})/.exec(
    String(value ?? '')
  );
  if (!m) return null;
  const month = [
    'jan',
    'feb',
    'mar',
    'apr',
    'may',
    'jun',
    'jul',
    'aug',
    'sep',
    'oct',
    'nov',
    'dec'
  ].indexOf(m[1].toLowerCase());
  if (month < 0) return null;
  const at = Date.UTC(Number(m[3]), month, Number(m[2]), Number(m[4]), Number(m[5])) - PKT;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};

/** "Nov 26, 2026" (TCS's booking date, Pakistan time) → a Pakistan day `2026-11-26`, or null. */
export const bookingDay = value => {
  const m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})/.exec(String(value ?? ''));
  if (!m) return null;
  const month = [
    'jan',
    'feb',
    'mar',
    'apr',
    'may',
    'jun',
    'jul',
    'aug',
    'sep',
    'oct',
    'nov',
    'dec'
  ].indexOf(m[1].toLowerCase());
  return month < 0
    ? null
    : `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
};

/** "10/11/2026 03:48 PM" (dd/mm/yyyy, Pakistan time) → an ISO instant, or null. */
const paymentTime = value => {
  const m = /(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM))?/i.exec(
    String(value ?? '')
  );
  if (!m) return null;
  let hour = Number(m[4] ?? 0);
  if (m[6]?.toUpperCase() === 'PM' && hour < 12) hour += 12;
  if (m[6]?.toUpperCase() === 'AM' && hour === 12) hour = 0;
  return new Date(
    Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), hour, Number(m[5] ?? 0)) - PKT
  ).toISOString();
};

export const createTcs = ({
  token,
  account,
  fetchImpl = fetch,
  base,
  environment,
  service,
  labelType,
  costCenter
}) => {
  if (!token) throw new CourierError('There are no TCS sign-in details saved for this courier');
  const credentials = parseCredentials(token);
  const host = base ?? (environment === 'test' ? TCS_HOSTS.test : TCS_HOSTS.live);
  const sessionKey = `${host}|${crypto
    .createHash('sha256')
    .update(`${credentials.bearer}|${credentials.username}|${account ?? ''}`)
    .digest('hex')}`;

  const raw = async (method, path, { query, body, headers = {}, binary = false } = {}) => {
    const target = new URL(`${host}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, String(v));
    }
    try {
      return await fetchImpl(target, {
        method,
        headers: {
          Accept: binary ? 'application/pdf' : 'application/json',
          Authorization: `Bearer ${credentials.bearer}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (err) {
      throw new CourierError('TCS could not be reached. Try again in a moment.', {
        retryable: true,
        cause: err
      });
    }
  };

  const refused = status =>
    new CourierError(
      "This business's TCS token no longer works. A new one may have been made in the TCS portal. Paste the current token here.",
      { code: status, unauthorized: true }
    );

  /** The accesstoken: the bearer plus the account's username and password, remembered until it expires. */
  const accesstoken = async () => {
    const hit = sessions.get(sessionKey);
    if (hit && hit.expiresAt - REFRESH_EARLY_MS > Date.now()) return hit.accesstoken;
    const response = await raw('GET', '/ecom/api/authentication/token', {
      query: { username: credentials.username, password: credentials.password }
    });
    const json = await response.json().catch(() => ({}));
    if (response.status === 401) throw refused(401);
    if (!response.ok || !json.accesstoken) {
      throw new CourierError(
        'TCS did not accept the username and password. Check them in the TCS portal.',
        { code: response.status }
      );
    }
    const expiry = Date.parse(json.expiry ?? '');
    sessions.set(sessionKey, {
      accesstoken: json.accesstoken,
      expiresAt: Number.isFinite(expiry) ? expiry : Date.now() + 30 * 60_000
    });
    return json.accesstoken;
  };

  /** One call. `signed` adds the accesstoken (cost centres, booking, label, cancel); the rest need only the bearer. */
  const send = async (
    method,
    path,
    { query, body, binary = false, signed = false } = {},
    retried = false
  ) => {
    const t = signed ? await accesstoken() : null;
    const response = await raw(method, path, {
      query: signed && method === 'GET' ? { ...query, accesstoken: t } : query,
      body: signed && body ? { ...body, accesstoken: t } : body,
      binary
    });
    if (response.status === 401 || response.status === 403) {
      sessions.delete(sessionKey);
      if (signed && !retried) return send(method, path, { query, body, binary, signed }, true);
      throw refused(response.status);
    }
    const type = response.headers?.get?.('content-type') ?? '';
    if (binary && response.ok && /pdf|octet-stream/i.test(type)) {
      return Buffer.from(await response.arrayBuffer());
    }
    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new CourierError(plainMessage(json), {
        code: response.status,
        retryable: response.status >= 500
      });
    }
    return json;
  };

  /** GETs are safe to repeat once on a network blip; a create is never repeated blindly. */
  const get = async (path, options) => {
    try {
      return await send('GET', path, options);
    } catch (err) {
      if (err instanceof CourierError && err.retryable) return send('GET', path, options);
      throw err;
    }
  };

  const costCenters = async () => {
    const json = await get('/ecom/api/inquiry/costcenterinquiry', {
      query: { customerno: account },
      signed: true
    });
    return (json.detail ?? []).map(c => ({
      code: c.costcentercode,
      originCity: c.costcentercity,
      name: c.costcentername,
      phone: c.phoneno,
      address: text(c.pickupaddress, 120)
    }));
  };

  let cityCache = null;
  const cityList = async () => {
    cityCache ??=
      (await get('/ecom/api/setup/citylistbycountry', { query: { countrycode: 'PK' } })).data ?? [];
    return cityCache;
  };
  /** A typed city to the code TCS wants. Several codes for one name, or none, is refused before booking. */
  const cityCode = async typed => {
    const key = cityMatchKey(typed);
    const list = await cityList();
    const found = [
      ...new Set(list.filter(c => cityMatchKey(c.cityname) === key).map(c => c.citycode))
    ];
    if (found.length === 1) return found[0];
    const near = list
      .filter(c => key && cityMatchKey(c.cityname).includes(key.slice(0, 4)))
      .map(c => c.cityname)
      .slice(0, 4);
    throw new CourierError(
      found.length > 1
        ? `TCS lists "${typed}" under more than one code. Choose the city as TCS spells it.`
        : `TCS does not list "${typed}" as a city${near.length ? ` — did you mean ${near.join(', ')}?` : ''}.`
    );
  };

  const api = {
    /** Cities TCS delivers to in Pakistan, as the names TCS spells them. */
    async cities() {
      return [...new Set((await cityList()).map(c => c.cityname).filter(Boolean))];
    },

    /** The merchant's pickup points (TCS calls them cost centres); the code is what a booking names. */
    async addresses() {
      if (!account) {
        throw new CourierError('Add the TCS account number in this courier’s settings first');
      }
      return (await costCenters()).map(c => ({
        addressCode: c.code,
        address: c.address,
        cityName: c.originCity,
        contactPersonName: c.name
      }));
    },

    /** Book a parcel. Success is only a 12-digit consignment number — TCS answers 200 even when it refuses. */
    async createOrder(parcel) {
      if (!account) {
        throw new CourierError('Add the TCS account number in this courier’s settings first');
      }
      const cod = Math.round(Number(parcel.invoicePayment) || 0);
      if (cod > MAX_COD) {
        throw new CourierError(
          `TCS takes at most Rs ${MAX_COD.toLocaleString('en-PK')} cash on delivery per parcel`
        );
      }
      const center = (await costCenters()).find(
        c => c.code === (parcel.pickupAddressCode || costCenter)
      );
      if (!center) {
        throw new CourierError('That pickup point is not on the TCS account. Choose it again.');
      }
      if (!/^\d{11}$/.test(String(center.phone ?? ''))) {
        throw new CourierError(
          'The TCS pickup point has no 11-digit phone number. Ask TCS to add one.'
        );
      }
      const [shipperCity, consigneeCity] = await Promise.all([
        cityCode(center.originCity),
        cityCode(parcel.cityName)
      ]);
      const pieces = Math.max(1, Number(parcel.items) || 1);
      const contents = text(parcel.orderDetail, 50);
      const body = {
        shipperinfo: {
          tcsaccount: text(account, 12),
          shippername: text(center.name, 50),
          ...addressLines(center.address),
          countrycode: 'PK',
          countryname: 'Pakistan',
          citycode: shipperCity,
          cityname: text(center.originCity, 50),
          mobile: center.phone
        },
        consigneeinfo: {
          ...splitName(parcel.customerName),
          ...addressLines(parcel.deliveryAddress),
          countrycode: 'PK',
          countryname: 'Pakistan',
          citycode: consigneeCity,
          cityname: text(parcel.cityName, 50),
          mobile: parcel.customerPhone
        },
        shipmentinfo: {
          costcentercode: center.code,
          // Our order number: it comes back on tracking and payment status as TCS's "order no".
          referenceno: text(parcel.orderRefNumber, 50),
          contentdesc: contents,
          servicecode: service || DEFAULT_SERVICE,
          currency: 'PKR',
          codamount: cod,
          weightinkg: weightFor(service || DEFAULT_SERVICE),
          pieces,
          fragile: false,
          remarks: text(parcel.transactionNotes, 500),
          skus: [
            {
              description: contents || 'Order',
              quantity: pieces,
              uom: 'KG',
              weight: weightFor(service || DEFAULT_SERVICE),
              unitprice: Math.max(1, Math.round(cod / pieces))
            }
          ]
        }
      };
      const json = await send('POST', '/ecom/api/booking/create', { body, signed: true });
      const trackingNumber = String(json.consignmentNo ?? json.consignmentno ?? '');
      if (!/^\d{12}$/.test(trackingNumber)) {
        const said = String(json.message ?? '');
        throw new CourierError(
          /origin is not matched/i.test(said)
            ? "TCS's pickup point does not match your city — choose another in the TCS connection."
            : plainMessage(json)
        );
      }
      return { trackingNumber, orderStatus: 'Booked' };
    },

    /** Cancel a booking TCS has not collected yet. A second cancel ("No Record Founds") means it is already cancelled. */
    async cancel(trackingNumber) {
      const json = await send('POST', '/ecom/api/booking/cancel', {
        body: { consignmentnumber: trackingNumber },
        signed: true
      });
      const said = String(json.message ?? '');
      if (/success/i.test(said) || /no record/i.test(said)) return;
      throw new CourierError(plainMessage(json));
    },

    /** One parcel's journey, stage and (once TCS has billed it) charge. */
    async track(trackingNumber) {
      const json = await get('/tracking/api/Tracking/GetDynamicTrackDetail', {
        query: { consignee: trackingNumber }
      });
      const found = normalizeTracking(json, trackingNumber);
      if (found.found && /^(delivered|returned)$/i.test(found.status)) {
        // The charge, once billed, pre-fills the order's charge box (a figure to check, never final money).
        const paid = await api.paymentStatus(trackingNumber).catch(() => null);
        if (paid?.billed) {
          found.fee = (paid.parts.delivery + paid.parts.osa) / 100;
          found.tax = paid.parts.salesTax / 100;
        }
      }
      return found;
    },

    /** Several parcels: TCS answers one consignment per call, so a few at a time. */
    async trackBulk(trackingNumbers) {
      const out = [];
      for (let i = 0; i < trackingNumbers.length; i += 5) {
        const group = trackingNumbers.slice(i, i + 5);
        out.push(
          ...(await Promise.all(
            group.map(async cn => {
              try {
                return await api.track(cn);
              } catch (err) {
                // A refused sign-in is not "parcel not found": let it surface so the connection can be marked.
                if (err?.unauthorized) throw err;
                return { trackingNumber: cn, found: false };
              }
            })
          ))
        );
      }
      return out;
    },

    /** Airway bills: one PDF per consignment, joined into one. */
    async airwayBill(trackingNumbers) {
      const pdfs = [];
      for (const cn of trackingNumbers.slice(0, 10)) {
        const pdf = await get('/ecom/api/print/label', {
          query: {
            consignmentno: cn,
            shipperDetails: true,
            printtype: labelType || 1,
            accounttype: 1
          },
          binary: true,
          signed: true
        });
        if (!Buffer.isBuffer(pdf)) {
          throw new CourierError(plainMessage(pdf ?? {}) || 'TCS did not send the label');
        }
        pdfs.push(pdf);
      }
      if (pdfs.length === 1) return pdfs[0];
      const out = await PDFDocument.create();
      for (const buffer of pdfs) {
        const source = await PDFDocument.load(buffer);
        (await out.copyPages(source, source.getPageIndices())).forEach(p => out.addPage(p));
      }
      return Buffer.from(await out.save());
    },

    /** TCS has no load sheet in this API. */
    async loadSheet() {
      throw new CourierError('TCS does not provide a load sheet here');
    },

    /** TCS has no "parcels made on its site, not yet collected" list in this API. */
    async unbooked() {
      return [];
    },

    /**
     * What TCS has billed for a parcel, and whether it paid the COD out. The charge is delivery + OSA + sales tax — never the
     * fuel field, which is a breakdown of the delivery charge. TCS truncates delivery to whole rupees, so this can be up to
     * about Rs 1 under its statement: a figure to check, never final money. "Invalid CN" means not billed yet.
     */
    async paymentStatus(trackingNumber) {
      const json = await get('/ecom/api/Payment/status', {
        query: { customerno: account, cnno: trackingNumber }
      });
      const row = json.detail?.[0];
      if (!row) return { billed: false, settled: false, settlementDate: null };
      const paisa = key => amountToPaisa(String(row[key] ?? 0)) ?? 0;
      const parts = {
        delivery: paisa('delivery charges'),
        osa: paisa('osa charges'),
        fuel: paisa('fuel surcharge'),
        salesTax: paisa('sales tax')
      };
      const paidFlag = String(row['payment status'] ?? '').toUpperCase();
      const paymentDate = paymentTime(row['payment date']);
      return {
        billed: true,
        paid: paidFlag ? paidFlag === 'Y' : null,
        settled: paidFlag === 'Y',
        settlementDate: paymentDate,
        paymentDate,
        amountPaidPaisa: paisa('amount paid'),
        gstWhPaisa: paisa('whgst'),
        itWhPaisa: paisa('whit'),
        extraWhPaisa: paisa('addwhit'),
        withholdingPaisa: paisa('whgst') + paisa('whit') + paisa('addwhit'),
        chargePaisa: parts.delivery + parts.osa + parts.salesTax,
        parts,
        raw: { cnStatus: row['cn status'] ?? null, paymentStatus: row['payment status'] ?? null }
      };
    },

    /** TCS has no shipper advice in this API. */
    async shipperAdvice() {
      throw new CourierError('TCS does not take a re-attempt or return instruction here');
    }
  };
  return api;
};

/**
 * The few fields the app uses, from TCS's tracking record. `deliveryinfo` carries codes (newest first), `checkpoints` only
 * words; they are merged into one journey, oldest first, with each step's time (Pakistan time) when it can be read. Only
 * what the app needs is kept — never the shipper, the consignee or who signed.
 */
export const normalizeTracking = (json, trackingNumber) => {
  const info = json?.shipmentinfo?.[0];
  const delivery = json?.deliveryinfo ?? [];
  const checkpoints = json?.checkpoints ?? [];
  if (!info && !delivery.length && !checkpoints.length) return { trackingNumber, found: false };

  const steps = [];
  const seen = new Set();
  for (const step of [
    ...delivery.map(d => ({
      code: String(d.code ?? '').toUpperCase(),
      words: d.status,
      when: d.datetime
    })),
    ...checkpoints.map(c => ({ code: '', words: c.status, when: c.datetime }))
  ]) {
    const message = clean(step.words);
    const at = trackingTime(step.when);
    // The same event often appears in both lists: once with its code, once as the scan's words.
    const key = `${at ?? step.when}|${message.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    steps.push({ code: step.code, message, at });
  }
  const timed = steps.every(s => s.at);
  const history = (
    timed ? [...steps].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) : [...steps].reverse()
  ).map(s => ({ code: s.code, message: s.message, at: s.at }));
  const delivered = history.find(s => s.code === 'OK');
  const returned = history.find(s => s.code === 'RS');
  const newest = history.at(-1);
  return {
    trackingNumber,
    found: true,
    orderRefNumber: info?.referenceno,
    cityName: info?.destination,
    // What a typed-in number is matched on (never the shipper or the consignee, which are names): the city TCS is sending it
    // to, and the day it was booked.
    destination: info?.destination ?? null,
    bookedOn: bookingDay(info?.bookingdate),
    // The courier's own words, except the two final outcomes, which are the words the status check understands.
    status: delivered ? 'Delivered' : returned ? 'Returned' : (newest?.message ?? ''),
    fee: 0,
    tax: 0,
    reversalFee: 0,
    reversalTax: 0,
    deliveredAt: delivered?.at ?? null,
    returnedAt: returned?.at ?? null,
    history
  };
};

/** TCS's own wording when it is readable, with its boilerplate removed; the code only picks a fallback. */
const plainMessage = json => {
  const named = (json?.error ?? []).map(e => clean(e.errorname)).filter(Boolean);
  if (named.length) return `TCS says: ${named.join('; ')}`;
  const message = clean(String(json?.message ?? json?.MESSAGE ?? '').replace(/^failure:\s*/i, ''));
  if (message && !/^success/i.test(message)) return `TCS says: ${message}`;
  return 'TCS did not accept the request';
};
