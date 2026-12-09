/**
 * A player's own profile, tied to their (Google) sign-in. Lets them enrol on any signup
 * sheet in one tap instead of typing their name and phone number each time.
 */

import { normalizePhone, parseDuprId } from './SignupSheet';

export interface PlayerProfile {
  userId: string;
  name: string;
  /** '' when not given. */
  phone: string;
  /** DUPR ID, upper-cased; '' when not given. */
  duprId: string;
  /** Copied from the sign-in account so the organiser can reach players without a phone. */
  email: string;
  createdAt: string;
  updatedAt: string;
}

export type ProfileInput = Pick<PlayerProfile, 'name' | 'phone' | 'duprId'>;

export const PROFILE_LIMITS = { name: 60 };

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateProfileInput(input: any): Result<ProfileInput> {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid request body' };

  const name = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim() : '';
  if (!name) return { ok: false, error: 'Name is required' };
  if (name.length > PROFILE_LIMITS.name) return { ok: false, error: `Name must be at most ${PROFILE_LIMITS.name} characters` };

  let phone = '';
  if (input.phone !== undefined && input.phone !== null && input.phone !== '') {
    if (typeof input.phone !== 'string') return { ok: false, error: 'Phone number must be text' };
    phone = normalizePhone(input.phone);
    const digits = phone.replace(/\D/g, '');
    if (digits && (digits.length < 7 || digits.length > 15)) {
      return { ok: false, error: 'Enter a valid phone number (7 to 15 digits)' };
    }
    if (!digits) phone = '';
  }

  const dupr = parseDuprId(input.duprId);
  if (!dupr.ok) return dupr;

  return { ok: true, value: { name, phone, duprId: dupr.value ?? '' } };
}
