import { Database } from '../storage/Database';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { normalizeDuprId } from '../utils/dupr';

/** One person, one identity: DUPR IDs match whatever case or spacing they were typed in. */
describe('Player identity', () => {
  let db: Database;
  const mockData = () => (db.client as any).data;

  beforeAll(async () => {
    db = Database.getInstance();
    await db.init();
  });

  beforeEach(async () => {
    await db.clear();
    PlayerProfileStore.getInstance().reset();
  });

  describe('DUPR ID normalization', () => {
    it('upper-cases and strips spaces', () => {
      expect(normalizeDuprId(' ab c123 ')).toBe('ABC123');
      expect(normalizeDuprId(undefined)).toBe('');
      expect(normalizeDuprId(null)).toBe('');
    });

    it('stores new and edited player DUPR IDs upper-cased', async () => {
      const p = await db.createPlayer('Asha', 'org-1', 'ash 123');
      expect(p.duprId).toBe('ASH123');
      const updated = await db.updatePlayer(p.id, { duprId: 'xyz789' });
      expect(updated?.duprId).toBe('XYZ789');
      expect(mockData().players.find((r: any) => r.id === p.id).dupr_id).toBe('XYZ789');
    });

    it('finds a player by DUPR ID typed in another case', async () => {
      const p = await db.createPlayer('Asha', 'org-1', 'ABC123');
      expect(db.findPlayerByDuprId('abc123', 'org-2')?.id).toBe(p.id);
    });

    it('rejects a second player of the same owner whose DUPR ID differs only by case', async () => {
      await db.createPlayer('Asha', 'org-1', 'ABC123');
      await expect(db.createPlayer('Asha K', 'org-1', 'abc123')).rejects.toThrow('already exists');
    });

    it('upper-cases DUPR IDs saved earlier, and clears a case-only duplicate instead of failing', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockData().players.push(
        { id: 'p1', name: 'Asha', nick_name: null, owner_id: 'org-1', dupr_id: 'abc123' },
        { id: 'p2', name: 'Asha K', nick_name: null, owner_id: 'org-1', dupr_id: 'ABC123' },
        { id: 'p3', name: 'Asha', nick_name: null, owner_id: 'org-2', dupr_id: ' abc123 ' },
      );
      await db.init();
      warn.mockRestore();

      expect(db.getPlayer('p1')?.duprId).toBe('ABC123');
      expect(db.getPlayer('p2')?.duprId).toBeUndefined();
      expect(db.getPlayer('p3')?.duprId).toBe('ABC123'); // another owner may share it
      const stored = Object.fromEntries(mockData().players.map((r: any) => [r.id, r.dupr_id]));
      expect(stored).toEqual({ p1: 'ABC123', p2: null, p3: 'ABC123' });
    });

    it('upper-cases profile DUPR IDs saved earlier and matches them across accounts', async () => {
      mockData().player_profiles.push({
        user_id: 'u1', name: 'Asha', phone: '', dupr_id: 'ash123', email: 'a@x', created_at: 't', updated_at: 't',
      });
      await db.init();
      const profiles = PlayerProfileStore.getInstance();
      expect(profiles.get('u1')?.duprId).toBe('ASH123');
      expect(mockData().player_profiles[0].dupr_id).toBe('ASH123');
      expect(profiles.findOtherByDuprId('Ash123', 'u2')?.userId).toBe('u1');
    });
  });
});
