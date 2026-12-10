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

  describe('Account players', () => {
    let n = 0;
    const newUser = (name: string) => db.createUser(`${name.toLowerCase()}-${Date.now()}-${n++}@test.local`, name, 'local');
    const accountPlayersOf = (userId: string) =>
      db.getAllPlayers().filter(p => p.userId === userId && Database.isAccountPlayer(p));

    it('gives every new account a player of its own, owned by no organiser', async () => {
      const { id } = await newUser('Asha');
      const p = db.getAccountPlayer(id)!;
      expect(p).toMatchObject({ name: 'Asha', userId: id, ownerId: undefined });
      expect(p.email).toMatch(/^asha-/);
      const row = mockData().players.find((r: any) => r.id === p.id);
      expect(row).toMatchObject({ user_id: id, owner_id: null });
    });

    it('never sends contact details to clients', async () => {
      const { id } = await newUser('Asha');
      await PlayerProfileStore.getInstance().save(id, 'asha@x.test', { name: 'Asha', phone: '+91 98765 43210', duprId: 'ASH123' });
      const json = JSON.parse(JSON.stringify(db.getAccountPlayer(id)));
      expect(json).toMatchObject({ name: 'Asha', duprId: 'ASH123', userId: id });
      expect(json.phone).toBeUndefined();
      expect(json.email).toBeUndefined();
    });

    it('follows the profile: name, DUPR ID and phone; clearing the DUPR ID clears it', async () => {
      const { id } = await newUser('Asha');
      const profiles = PlayerProfileStore.getInstance();
      await profiles.save(id, 'asha@x.test', { name: 'Asha K', phone: '+91 98765 43210', duprId: 'ash123' });
      expect(db.getAccountPlayer(id)).toMatchObject({ name: 'Asha K', duprId: 'ASH123', phone: '+91 98765 43210', email: 'asha@x.test' });
      await profiles.save(id, 'asha@x.test', { name: 'Asha K', phone: '', duprId: '' });
      expect(db.getAccountPlayer(id)).toMatchObject({ duprId: undefined, phone: undefined });
      expect(accountPlayersOf(id)).toHaveLength(1);
    });

    it('creates players for accounts made earlier, from the profile when there is one, only once', async () => {
      mockData().users.push(
        { id: 'old-1', email: 'old1@x.test', name: 'Old One', provider: 'local' },
        { id: 'old-2', email: 'old2@x.test', name: 'Old Two', provider: 'local' },
      );
      mockData().player_profiles.push({
        user_id: 'old-2', name: 'Ravi', phone: '+91 90000 00000', dupr_id: 'RAV999', email: 'old2@x.test', created_at: 't', updated_at: 't',
      });
      await db.init();
      await db.init();
      expect(accountPlayersOf('old-1')).toHaveLength(1);
      expect(db.getAccountPlayer('old-1')).toMatchObject({ name: 'Old One', email: 'old1@x.test' });
      expect(accountPlayersOf('old-2')).toHaveLength(1);
      expect(db.getAccountPlayer('old-2')).toMatchObject({ name: 'Ravi', duprId: 'RAV999', phone: '+91 90000 00000' });
    });

    it("stays out of organisers' player lists and lookups until linked", async () => {
      const { id: orgId } = await newUser('Org');
      const { id } = await newUser('Asha');
      await PlayerProfileStore.getInstance().save(id, 'asha@x.test', { name: 'Asha', phone: '', duprId: 'ASH123' });

      expect(db.getPlayersByOwner(orgId).map(p => p.name)).not.toContain('Asha');
      expect(db.getPlayersVisibleTo(orgId).some(p => p.userId === id)).toBe(false);
      expect(db.findPlayerByDuprId('ASH123', orgId)).toBeUndefined();
      // An organiser's own placeholder for the same person is still allowed (step 3 links them).
      const placeholder = await db.createPlayer('Asha', orgId, 'ASH123');
      expect(db.findPlayerByDuprId('ash123', orgId)?.id).toBe(placeholder.id);
    });

    it('lets an organiser who is also a player keep a placeholder with their own name', async () => {
      const { id } = await newUser('Raj');
      await expect(db.createPlayer('Raj', id)).resolves.toMatchObject({ ownerId: id });
      expect(accountPlayersOf(id)).toHaveLength(1);
    });
  });
});
