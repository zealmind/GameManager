import { Router } from 'express';
import { authenticate, type AuthUser } from '../middleware/auth';
import { validateProfileInput, type PlayerProfile } from '../models/PlayerProfile';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { SignupStore } from '../storage/SignupStore';

const profiles = PlayerProfileStore.getInstance();

function view(user: AuthUser, profile: PlayerProfile | undefined) {
  return {
    email: user.email,
    // Prefills the name on a first visit.
    accountName: user.name,
    profile: profile ? { name: profile.name, phone: profile.phone, duprId: profile.duprId } : null,
  };
}

/** The signed-in player's own profile, mounted under /me/profile. */
const router = Router();

router.get('/', authenticate, (req, res) => {
  const user = (req as any).user as AuthUser;
  res.json(view(user, profiles.get(user.id)));
});

router.put('/', authenticate, async (req, res) => {
  try {
    const user = (req as any).user as AuthUser;
    if (user.impersonator) {
      return res.status(403).json({ error: 'Profiles cannot be changed while acting as another user' });
    }
    const parsed = validateProfileInput(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    // A DUPR ID identifies one player: it can belong to only one profile.
    if (profiles.findOtherByDuprId(parsed.value.duprId, user.id)) {
      return res.status(409).json({
        error: 'This DUPR ID is already on another player profile. Check the ID, or sign in with the account that has it.',
      });
    }
    const signups = SignupStore.getInstance();
    if (!parsed.value.duprId) {
      const dupr = signups.duprSheetsOfUser(user.id).find(s => s.open);
      if (dupr) {
        return res.status(409).json({
          error: `You're enrolled in "${dupr.title}", a DUPR game — keep your DUPR ID, or withdraw from it first.`,
        });
      }
    }
    const profile = await profiles.save(user.id, user.email, parsed.value);
    await signups.updateUserEntries(user.id, { name: profile.name, phone: profile.phone, duprId: profile.duprId || null });
    res.json(view(user, profile));
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
