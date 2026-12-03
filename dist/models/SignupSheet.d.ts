/**
 * Event signup sheet: a public, link-shared page where people enrol for an event
 * with their name, phone number and payment status.
 */
/** Paid people are enrolled; everyone else is on the waitlist until they pay. */
export type SignupPaymentStatus = 'PAID' | 'UNPAID' | 'PAY_AT_VENUE';
/** Every status; PAY_AT_VENUE is set only by the organiser and counts as enrolled. */
export declare const SIGNUP_PAYMENT_STATUSES: SignupPaymentStatus[];
/** What someone enrolling through the public link may choose. */
export declare const PUBLIC_PAYMENT_STATUSES: SignupPaymentStatus[];
/** Paid, or the organiser accepted payment at the venue: holds a spot. */
export declare function isConfirmedPayment(status: SignupPaymentStatus): boolean;
export declare const SIGNUP_LIMITS: {
    title: number;
    format: number;
    details: number;
    fee: number;
    paymentInfo: number;
    name: number;
    maxEntries: number;
    maxCapacity: number;
    /** Max length of the stored QR data URL (~500 KB image). */
    qrDataUrl: number;
};
export interface SignupSheet {
    eventId: string;
    token: string;
    title: string;
    /** YYYY-MM-DD, or '' when not set. */
    date: string;
    /** HH:MM (24h), or '' when not set. */
    time: string;
    format: string;
    details: string;
    fee: string;
    /** Free text shown next to the QR code, e.g. a UPI ID or payee name. */
    paymentInfo: string;
    /** data:image/...;base64,... or null. */
    paymentQr: string | null;
    /** Max enrolled (paid) spots; later payers go to the waitlist. null = unlimited. */
    capacity: number | null;
    open: boolean;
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
    paymentStatus: SignupPaymentStatus;
    editKeyHash: string;
    /** When the entry was last marked paid; orders the enrolled list. null when unpaid. */
    paidAt: string | null;
    createdAt: string;
    updatedAt: string;
}
export type SheetInput = Partial<Pick<SignupSheet, 'title' | 'date' | 'time' | 'format' | 'details' | 'fee' | 'paymentInfo' | 'paymentQr' | 'capacity' | 'open'>>;
export type EntryInput = Partial<Pick<SignupEntry, 'name' | 'phone' | 'paymentStatus'>>;
type Result<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
};
/** Digits only, keeping a leading '+'. */
export declare function normalizePhone(raw: string): string;
/** Public view of a phone number: only the last 3 digits. */
export declare function maskPhone(phone: string): string;
/** Validate and normalise sheet fields. Only keys present in `input` are returned. */
export declare function validateSheetInput(input: any): Result<SheetInput>;
/**
 * Validate and normalise enrolment fields. With `partial`, missing fields are left out.
 * `statuses` limits the payment statuses accepted (public callers cannot pick PAY_AT_VENUE).
 */
export declare function validateEntryInput(input: any, { partial, statuses }?: {
    partial?: boolean;
    statuses?: SignupPaymentStatus[];
}): Result<EntryInput>;
/**
 * Enrolled first, then the waitlist.
 * Enrolled = paid, in the order they paid, up to capacity.
 * Waitlist = paid people beyond capacity (in the order they paid), then unpaid people (in the order they signed up).
 */
export declare function orderEntries(sheet: SignupSheet, entries: SignupEntry[]): Array<SignupEntry & {
    waitlisted: boolean;
}>;
export {};
//# sourceMappingURL=SignupSheet.d.ts.map