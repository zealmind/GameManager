"use strict";
/**
 * Event signup sheet: a public, link-shared page where people enrol for an event
 * with their name, phone number and payment status.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SIGNUP_LIMITS = exports.PUBLIC_PAYMENT_STATUSES = exports.SIGNUP_PAYMENT_STATUSES = void 0;
exports.isConfirmedPayment = isConfirmedPayment;
exports.normalizePhone = normalizePhone;
exports.maskPhone = maskPhone;
exports.validateSheetInput = validateSheetInput;
exports.validateEntryInput = validateEntryInput;
exports.orderEntries = orderEntries;
/** Every status; PAY_AT_VENUE is set only by the organiser and counts as enrolled. */
exports.SIGNUP_PAYMENT_STATUSES = ['PAID', 'UNPAID', 'PAY_AT_VENUE'];
/** What someone enrolling through the public link may choose. */
exports.PUBLIC_PAYMENT_STATUSES = ['PAID', 'UNPAID'];
/** Paid, or the organiser accepted payment at the venue: holds a spot. */
function isConfirmedPayment(status) {
    return status === 'PAID' || status === 'PAY_AT_VENUE';
}
exports.SIGNUP_LIMITS = {
    title: 120,
    format: 120,
    details: 2000,
    fee: 60,
    paymentInfo: 300,
    name: 60,
    maxEntries: 500,
    maxCapacity: 1000,
    /** Max length of the stored QR data URL (~500 KB image). */
    qrDataUrl: 700_000,
};
function cleanText(raw, max, label, multiline = false) {
    if (raw === undefined || raw === null)
        return { ok: true, value: '' };
    if (typeof raw !== 'string')
        return { ok: false, error: `${label} must be text` };
    let value = raw.replace(/\r\n/g, '\n');
    value = multiline ? value.trim() : value.replace(/\s+/g, ' ').trim();
    if (value.length > max)
        return { ok: false, error: `${label} must be at most ${max} characters` };
    return { ok: true, value };
}
/** Digits only, keeping a leading '+'. */
function normalizePhone(raw) {
    const trimmed = raw.trim();
    const digits = trimmed.replace(/\D/g, '');
    return trimmed.startsWith('+') ? `+${digits}` : digits;
}
/** Public view of a phone number: only the last 3 digits. */
function maskPhone(phone) {
    if (!phone)
        return '';
    const digits = phone.replace(/\D/g, '');
    if (digits.length <= 3)
        return '•••';
    return `•••• ${digits.slice(-3)}`;
}
/** Validate and normalise sheet fields. Only keys present in `input` are returned. */
function validateSheetInput(input) {
    if (!input || typeof input !== 'object')
        return { ok: false, error: 'Invalid request body' };
    const out = {};
    const textFields = [
        ['title', exports.SIGNUP_LIMITS.title, 'Title', false],
        ['format', exports.SIGNUP_LIMITS.format, 'Format', false],
        ['details', exports.SIGNUP_LIMITS.details, 'Details', true],
        ['fee', exports.SIGNUP_LIMITS.fee, 'Fee', false],
        ['paymentInfo', exports.SIGNUP_LIMITS.paymentInfo, 'Payment info', true],
    ];
    for (const [key, max, label, multiline] of textFields) {
        if (input[key] === undefined)
            continue;
        const r = cleanText(input[key], max, label, multiline);
        if (!r.ok)
            return r;
        out[key] = r.value;
    }
    if (out.title !== undefined && !out.title)
        return { ok: false, error: 'Title is required' };
    if (input.date !== undefined) {
        const date = typeof input.date === 'string' ? input.date.trim() : '';
        if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) {
            return { ok: false, error: 'Date must be YYYY-MM-DD' };
        }
        out.date = date;
    }
    if (input.time !== undefined) {
        const time = typeof input.time === 'string' ? input.time.trim() : '';
        if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
            return { ok: false, error: 'Time must be HH:MM' };
        }
        out.time = time;
    }
    if (input.capacity !== undefined) {
        if (input.capacity === null || input.capacity === '') {
            out.capacity = null;
        }
        else {
            const n = Number(input.capacity);
            if (!Number.isInteger(n) || n < 1 || n > exports.SIGNUP_LIMITS.maxCapacity) {
                return { ok: false, error: `Spots must be a whole number from 1 to ${exports.SIGNUP_LIMITS.maxCapacity}` };
            }
            out.capacity = n;
        }
    }
    if (input.open !== undefined) {
        if (typeof input.open !== 'boolean')
            return { ok: false, error: 'open must be true or false' };
        out.open = input.open;
    }
    if (input.paymentQr !== undefined) {
        if (input.paymentQr === null || input.paymentQr === '') {
            out.paymentQr = null;
        }
        else if (typeof input.paymentQr !== 'string'
            || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(input.paymentQr)) {
            return { ok: false, error: 'Payment QR must be a PNG, JPEG or WebP image' };
        }
        else if (input.paymentQr.length > exports.SIGNUP_LIMITS.qrDataUrl) {
            return { ok: false, error: 'Payment QR image is too large' };
        }
        else {
            out.paymentQr = input.paymentQr;
        }
    }
    return { ok: true, value: out };
}
/**
 * Validate and normalise enrolment fields. With `partial`, missing fields are left out.
 * `statuses` limits the payment statuses accepted (public callers cannot pick PAY_AT_VENUE).
 */
function validateEntryInput(input, { partial = false, statuses = exports.PUBLIC_PAYMENT_STATUSES } = {}) {
    if (!input || typeof input !== 'object')
        return { ok: false, error: 'Invalid request body' };
    const out = {};
    if (input.name !== undefined || !partial) {
        const r = cleanText(input.name, exports.SIGNUP_LIMITS.name, 'Name');
        if (!r.ok)
            return r;
        if (!r.value)
            return { ok: false, error: 'Name is required' };
        out.name = r.value;
    }
    if (input.phone !== undefined || !partial) {
        if (typeof input.phone !== 'string')
            return { ok: false, error: 'Phone number is required' };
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
    return { ok: true, value: out };
}
function byTime(key) {
    return (a, b) => {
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
function orderEntries(sheet, entries) {
    const paid = entries.filter(e => isConfirmedPayment(e.paymentStatus)).sort(byTime('paidAt'));
    const unpaid = entries.filter(e => !isConfirmedPayment(e.paymentStatus)).sort(byTime('createdAt'));
    const spots = sheet.capacity ?? Infinity;
    return [
        ...paid.map((e, i) => ({ ...e, waitlisted: i >= spots })),
        ...unpaid.map(e => ({ ...e, waitlisted: true })),
    ];
}
//# sourceMappingURL=SignupSheet.js.map