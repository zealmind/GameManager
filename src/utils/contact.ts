/**
 * Compare phone numbers by their last 10 digits, so "+91 98765 43210" and "098765 43210" match.
 * Returns '' when there are too few digits to be a phone number.
 */
export function phoneKey(phone: string | null | undefined): string {
  const digits = (phone || '').replace(/\D/g, '');
  return digits.length >= 7 ? digits.slice(-10) : '';
}

export function emailKey(email: string | null | undefined): string {
  return (email || '').trim().toLowerCase();
}

/** "asha.k@gmail.com" -> "a•••@gmail.com". */
export function maskEmail(email: string | null | undefined): string {
  const e = (email || '').trim();
  const at = e.indexOf('@');
  if (at < 1) return '';
  return `${e[0]}•••${e.slice(at)}`;
}
