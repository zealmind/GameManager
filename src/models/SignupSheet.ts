/**
 * Event signup sheet: a public, link-shared page where people enrol for an event
 * with their name, phone number and payment status.
 */

/** Paid people are enrolled; everyone else is on the waitlist until they pay. */
export type SignupPaymentStatus = 'PAID' | 'UNPAID' | 'PAY_AT_VENUE';

/** Every status; PAY_AT_VENUE is set only by the organiser and counts as enrolled. */
export const SIGNUP_PAYMENT_STATUSES: SignupPaymentStatus[] = ['PAID', 'UNPAID', 'PAY_AT_VENUE'];

/** What someone enrolling through the public link may choose. */
export const PUBLIC_PAYMENT_STATUSES: SignupPaymentStatus[] = ['PAID', 'UNPAID'];

/** Paid, or the organiser accepted payment at the venue: holds a spot. */
export function isConfirmedPayment(status: SignupPaymentStatus): boolean {
  return status === 'PAID' || status === 'PAY_AT_VENUE';
}

export const SIGNUP_LIMITS = {
  title: 120,
  venue: 120,
  city: 60,
  details: 2000,
  fee: 60,
  paymentInfo: 300,
  name: 60,
  partnerRequest: 60,
  maxEntries: 500,
  maxCapacity: 1000,
  /** Max length of the stored QR data URL (~500 KB image). */
  qrDataUrl: 700_000,
};

export interface SignupSheet {
  eventId: string;
  token: string;
  title: string;
  /** YYYY-MM-DD, or '' when not set. */
  date: string;
  /** Start, HH:MM (24h), or '' when not set. */
  time: string;
  /** End, HH:MM (24h), or '' when not set. */
  endTime: string;
  /** Where it is played, e.g. "Smash Arena, Court 2". */
  venue: string;
  /** Starts as the event's city. */
  city: string;
  /** Set from the event when the sheet is created; pages show the event's live format. */
  format: string;
  details: string;
  fee: string;
  /**
   * The organiser's UPI ID (name@handle), shown under the QR code with a Copy button.
   * Sheets saved before it was validated may still hold free text.
   */
  paymentInfo: string;
  /** data:image/...;base64,... or null. */
  paymentQr: string | null;  /** Max enrolled (paid) spots; later payers go to the waitlist. null = unlimited. */
  capacity: number | null;
  open: boolean;
  /** DUPR game: everyone enrolling through the link must give a DUPR ID. */
  duprRequired: boolean;
  createdAt: string;
  updatedAt: string;
}

/** SIGNUP = enrolled through the public link; ORGANIZER = a player the organiser added on the event page. */
export type SignupEntrySource = 'SIGNUP' | 'ORGANIZER';

export interface SignupEntry {
  id: string;
  eventId: string;
  name: string;
  /** '' for organiser-added players with no phone on record. */
  phone: string;
  source: SignupEntrySource;
  /** Event player this entry stands for (organiser-added entries). */
  playerId: string | null;
  /** Signed-in player who enrolled with their profile; they can manage it from any device. */
  userId: string | null;
  paymentStatus: SignupPaymentStatus;
  editKeyHash: string;
  /** When the entry was last marked paid; orders the enrolled list. null when unpaid. */
  paidAt: string | null;
  /** UPI transaction reference (UTR) the payer gave, if any. Optional, not verified. */
  utr: string | null;
  /**
   * DUPR ID, uppercased: typed by a guest, or copied from a signed-in player's profile
   * (and kept in step with it). null when not given.
   */
  duprId: string | null;
  /**
   * The organiser has checked who this is. Self-enrolments start unapproved and keep their place
   * in the list, flagged, until approved; organiser-added rows are approved from the start.
   */
  approved: boolean;
  /**
   * The organiser has confirmed a self-reported Paid (e.g. against the UPI transaction ID).
   * Payment statuses the organiser sets are confirmed already. Only meaningful while PAID.
   */
  paymentVerified: boolean;
  /** Fixed-partner events: who the player would like to pair with, in their own words. */
  partnerRequest: string | null;
  /**
   * The enrolment they picked from those still looking for a partner (partnerRequest then
   * holds that person's name). null when they typed someone not enrolled yet, or no one.
   */
  partnerRequestId: string | null;
  /** Self-reported DUPR doubles rating, e.g. 3.75. Not checked with DUPR. */
  duprRating: number | null;
  /** Fixed-partner events: the entry the organiser paired this one with (set on both). */
  pairedWithId: string | null;
  /** The organiser approved the pair as a team (set on both). */
  teamApproved: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Self-reported Paid that the organiser has not confirmed yet. */
export function needsPaymentCheck(e: Pick<SignupEntry, 'paymentStatus' | 'paymentVerified'>): boolean {
  return e.paymentStatus === 'PAID' && !e.paymentVerified;
}

/** Approved, with any self-reported payment confirmed: ready to be added as an event player. */
export function isVerified(e: Pick<SignupEntry, 'approved' | 'paymentStatus' | 'paymentVerified'>): boolean {
  return e.approved && !needsPaymentCheck(e);
}

/** Organiser-only verification fields for an enrolment. */
export type VerificationInput = { approved?: boolean; paymentVerified?: boolean };

export function validateVerificationInput(input: any): Result<VerificationInput> {
  const out: VerificationInput = {};
  for (const key of ['approved', 'paymentVerified'] as const) {
    if (input?.[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return { ok: false, error: `${key} must be true or false` };
    out[key] = input[key];
  }
  return { ok: true, value: out };
}

export type SheetInput = Partial<Pick<SignupSheet,
  'title' | 'date' | 'time' | 'endTime' | 'venue' | 'city' | 'details' | 'fee' | 'paymentInfo' | 'paymentQr' | 'capacity'
  | 'open' | 'duprRequired'>>;

export type EntryInput = Partial<Pick<SignupEntry,
  'name' | 'phone' | 'paymentStatus' | 'utr' | 'duprId' | 'partnerRequest' | 'partnerRequestId' | 'duprRating'>>;

/** DUPR ratings run from 2.000 to 8.000; a little slack either side for new players. */
export const DUPR_RATING_RANGE = { min: 1, max: 8 };

/** '' or null clears it. Rounded to 3 decimals, like DUPR shows it. */
export function parseDuprRating(raw: unknown): Result<number | null> {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return { ok: true, value: null };
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n) || n < DUPR_RATING_RANGE.min || n > DUPR_RATING_RANGE.max) {
    return { ok: false, error: `DUPR rating should be a number from ${DUPR_RATING_RANGE.min} to ${DUPR_RATING_RANGE.max}, like 3.75` };
  }
  return { ok: true, value: Math.round(n * 1000) / 1000 };
}

/** DUPR IDs are 4–20 letters or digits; stored uppercased. */
export const DUPR_ID_PATTERN = /^[A-Z0-9]{4,20}$/;

/** '' or null clears it. */
export function parseDuprId(raw: unknown): Result<string | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'DUPR ID must be text' };
  const id = raw.replace(/\s/g, '').toUpperCase();
  if (!id) return { ok: true, value: null };
  if (!DUPR_ID_PATTERN.test(id)) return { ok: false, error: 'DUPR ID should be 4 to 20 letters or digits' };
  return { ok: true, value: id };
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function cleanText(raw: unknown, max: number, label: string, multiline = false): Result<string> {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: `${label} must be text` };
  let value = raw.replace(/\r\n/g, '\n');
  value = multiline ? value.trim() : value.replace(/\s+/g, ' ').trim();
  if (value.length > max) return { ok: false, error: `${label} must be at most ${max} characters` };
  return { ok: true, value };
}

/**
 * UPI ID (VPA): name@handle, e.g. asha.k@okhdfcbank or 9876543210@ybl.
 * The handle has no dot, which also rules out email addresses.
 */
export function isValidUpiId(value: string): boolean {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/.test(value);
}

/** Digits only, keeping a leading '+'. */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  return trimmed.startsWith('+') ? `+${digits}` : digits;
}

/** Public view of a phone number: only the last 3 digits. */
export function maskPhone(phone: string): string {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 3) return '•••';
  return `•••• ${digits.slice(-3)}`;
}

/** Validate and normalise sheet fields. Only keys present in `input` are returned. */
export function validateSheetInput(input: any): Result<SheetInput> {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid request body' };
  const out: SheetInput = {};

  const textFields: Array<[keyof SheetInput, number, string, boolean]> = [
    ['title', SIGNUP_LIMITS.title, 'Title', false],
    ['venue', SIGNUP_LIMITS.venue, 'Venue', false],
    ['city', SIGNUP_LIMITS.city, 'City', false],
    ['details', SIGNUP_LIMITS.details, 'Details', true],
    ['fee', SIGNUP_LIMITS.fee, 'Fee', false],
    ['paymentInfo', SIGNUP_LIMITS.paymentInfo, 'UPI ID', false],
  ];
  for (const [key, max, label, multiline] of textFields) {
    if (input[key] === undefined) continue;
    const r = cleanText(input[key], max, label, multiline);
    if (!r.ok) return r;
    (out as any)[key] = r.value;
  }
  if (out.title !== undefined && !out.title) return { ok: false, error: 'Title is required' };
  if (out.paymentInfo) {
    out.paymentInfo = out.paymentInfo.replace(/\s/g, '');
    if (!isValidUpiId(out.paymentInfo)) {
      return { ok: false, error: 'Enter a valid UPI ID, like name@okhdfcbank' };
    }
  }

  if (input.date !== undefined) {
    const date = typeof input.date === 'string' ? input.date.trim() : '';
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) {
      return { ok: false, error: 'Date must be YYYY-MM-DD' };
    }
    out.date = date;
  }
  for (const [key, label] of [['time', 'Start time'], ['endTime', 'End time']] as const) {
    if (input[key] === undefined) continue;
    const time = typeof input[key] === 'string' ? input[key].trim() : '';
    if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return { ok: false, error: `${label} must be HH:MM` };
    }
    out[key] = time;
  }
  // Zero-padded HH:MM compares correctly as text.
  if (out.time && out.endTime && out.endTime <= out.time) {
    return { ok: false, error: 'End time must be after the start time' };
  }
  if (input.capacity !== undefined) {
    if (input.capacity === null || input.capacity === '') {
      out.capacity = null;
    } else {
      const n = Number(input.capacity);
      if (!Number.isInteger(n) || n < 1 || n > SIGNUP_LIMITS.maxCapacity) {
        return { ok: false, error: `Spots must be a whole number from 1 to ${SIGNUP_LIMITS.maxCapacity}` };
      }
      out.capacity = n;
    }
  }
  if (input.open !== undefined) {
    if (typeof input.open !== 'boolean') return { ok: false, error: 'open must be true or false' };
    out.open = input.open;
  }
  if (input.duprRequired !== undefined) {
    if (typeof input.duprRequired !== 'boolean') return { ok: false, error: 'duprRequired must be true or false' };
    out.duprRequired = input.duprRequired;
  }
  if (input.paymentQr !== undefined) {
    if (input.paymentQr === null || input.paymentQr === '') {
      out.paymentQr = null;
    } else if (typeof input.paymentQr !== 'string'
      || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(input.paymentQr)) {
      return { ok: false, error: 'Payment QR must be a PNG, JPEG or WebP image' };
    } else if (input.paymentQr.length > SIGNUP_LIMITS.qrDataUrl) {
      return { ok: false, error: 'Payment QR image is too large' };
    } else {
      out.paymentQr = input.paymentQr;
    }
  }
  return { ok: true, value: out };
}

/**
 * Validate and normalise enrolment fields. With `partial`, missing fields are left out.
 * `statuses` limits the payment statuses accepted (public callers cannot pick PAY_AT_VENUE).
 * `phoneOptional` allows an empty phone (signed-in players are reachable by email).
 */
export function validateEntryInput(
  input: any,
  { partial = false, statuses = PUBLIC_PAYMENT_STATUSES, phoneOptional = false }:
    { partial?: boolean; statuses?: SignupPaymentStatus[]; phoneOptional?: boolean } = {},
): Result<EntryInput> {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid request body' };
  const out: EntryInput = {};

  if (input.name !== undefined || !partial) {
    const r = cleanText(input.name, SIGNUP_LIMITS.name, 'Name');
    if (!r.ok) return r;
    if (!r.value) return { ok: false, error: 'Name is required' };
    out.name = r.value;
  }
  if (phoneOptional && (input.phone === '' || (typeof input.phone === 'string' && !input.phone.trim()))) {
    out.phone = '';
  } else if (input.phone !== undefined || !partial) {
    if (typeof input.phone !== 'string') return { ok: false, error: 'Phone number is required' };
    const phone = normalizePhone(input.phone);
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      return { ok: false, error: 'Enter a valid phone number (7 to 15 digits)' };
    }
    out.phone = phone;
  }
  if (input.paymentStatus !== undefined || !partial) {
    const status = input.paymentStatus ?? 'UNPAID';
    if (!statuses.includes(status)) {
      return { ok: false, error: `Payment status must be ${statuses.join(', ')}` };
    }
    out.paymentStatus = status;
  }
  // Optional: the payer may give the UPI transaction ID so the organiser can match it.
  if (input.utr !== undefined && input.utr !== null) {
    if (typeof input.utr !== 'string') return { ok: false, error: 'Transaction ID must be text' };
    const utr = input.utr.replace(/[\s-]/g, '').toUpperCase();
    if (utr && !/^[A-Z0-9]{6,35}$/.test(utr)) {
      return { ok: false, error: 'Transaction ID should be 6 to 35 letters or digits' };
    }
    out.utr = utr || null;
  } else if (input.utr === null) {
    out.utr = null;
  }
  if (input.duprId !== undefined) {
    const r = parseDuprId(input.duprId);
    if (!r.ok) return r;
    out.duprId = r.value;
  }
  if (input.partnerRequest !== undefined) {
    const r = cleanText(input.partnerRequest, SIGNUP_LIMITS.partnerRequest, 'Partner');
    if (!r.ok) return r;
    out.partnerRequest = r.value || null;
  }
  if (input.partnerRequestId !== undefined) {
    if (input.partnerRequestId !== null && typeof input.partnerRequestId !== 'string') {
      return { ok: false, error: 'Partner must be someone on this sheet' };
    }
    out.partnerRequestId = input.partnerRequestId || null;
  }
  if (input.duprRating !== undefined) {
    const r = parseDuprRating(input.duprRating);
    if (!r.ok) return r;
    out.duprRating = r.value;
  }
  return { ok: true, value: out };
}

function byTime(key: 'paidAt' | 'createdAt') {
  return (a: SignupEntry, b: SignupEntry) => {
    const ta = a[key] || a.createdAt;
    const tb = b[key] || b.createdAt;
    return ta === tb ? a.id.localeCompare(b.id) : ta.localeCompare(tb);
  };
}

/**
 * Enrolled first, then the waitlist.
 * Enrolled = paid, in the order they paid, up to capacity.
 * Waitlist = paid people beyond capacity (in the order they paid), then unpaid people (in the order they signed up).
 */
export function orderEntries(sheet: SignupSheet, entries: SignupEntry[]): Array<SignupEntry & { waitlisted: boolean }> {
  const paid = entries.filter(e => isConfirmedPayment(e.paymentStatus)).sort(byTime('paidAt'));
  const unpaid = entries.filter(e => !isConfirmedPayment(e.paymentStatus)).sort(byTime('createdAt'));
  const spots = sheet.capacity ?? Infinity;
  return [
    ...paid.map((e, i) => ({ ...e, waitlisted: i >= spots })),
    ...unpaid.map(e => ({ ...e, waitlisted: true })),
  ];
}
