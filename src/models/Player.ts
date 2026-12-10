import { randomUUID } from 'node:crypto';

/**
 * A player. Three kinds, told apart by ownerId / userId:
 * - placeholder: added by an organiser (ownerId set, userId unset);
 * - account player: the player a signed-up user *is* (userId set, ownerId unset), one per account,
 *   kept in step with the user's profile;
 * - linked placeholder: an organiser's player the organiser matched to an account (both set).
 */
export class Player {
  id: string;
  name: string;
  /** Optional DUPR (Dynamic Universal Pickleball Rating) player ID, stored upper-cased. */
  duprId?: string;
  ownerId?: string;
  /** The account this player is, or has been linked to. */
  userId?: string;
  /** Contact details used only to match players to accounts; never sent to clients. */
  phone?: string;
  email?: string;

  constructor(name: string, id?: string) {
    this.id = id || randomUUID();
    this.name = name;
  }

  /** Leave contact details out of every API response that includes a player. */
  toJSON() {
    const { phone: _phone, email: _email, ...rest } = this;
    return rest;
  }
}
