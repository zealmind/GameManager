import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { OrganizerAccessStore } from '../storage/OrganizerAccessStore';
import { signJwt } from '../middleware/auth';
import { normalizeDuprId } from '../utils/dupr';
import app from '../server';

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

  describe('Organisers finding signed-up players', () => {
    let server: Server;
    let base: string;
    let n = 0;
    const originalEnv = process.env.SUPER_USER_EMAILS;
    let orgToken: string;
    let orgId: string;
    let asha: string;

    beforeAll(async () => {
      server = app.listen(0);
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      process.env.SUPER_USER_EMAILS = originalEnv;
      await new Promise(resolve => server.close(resolve));
    });

    beforeEach(async () => {
      OrganizerAccessStore.getInstance().reset();
      const orgEmail = `org-${Date.now()}-${n++}@test.local`;
      process.env.SUPER_USER_EMAILS = orgEmail; // super users may organise
      orgId = (await db.createUser(orgEmail, 'Org', 'local')).id;
      orgToken = signJwt(orgId);
      asha = (await db.createUser(`asha.k-${Date.now()}-${n++}@gmail.com`, 'Asha', 'local')).id;
      await PlayerProfileStore.getInstance().save(asha, 'asha.k@gmail.com',
        { name: 'Asha Krishnan', phone: '+91 98765 43210', duprId: 'ASH123' });
    });

    async function call(method: string, path: string, token?: string, body?: unknown) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json: any = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
      return { status: res.status, json };
    }
    const lookup = (q: string, token = orgToken) => call('GET', `/players/lookup?q=${encodeURIComponent(q)}`, token);

    it('finds a signed-up player by DUPR ID, phone, email or name, showing contact details only masked', async () => {
      const id = db.getAccountPlayer(asha)!.id;
      for (const [q, matchedBy] of [['ash123', 'dupr'], ['098765 43210', 'phone'], ['ASHA.K@gmail.com', 'email'], ['kri', 'name'], ['Asha', 'name']]) {
        const r = await lookup(q);
        expect(r.status).toBe(200);
        expect(r.json.find((x: any) => x.id === id)).toMatchObject({ name: 'Asha Krishnan', duprId: 'ASH123', account: true, matchedBy });
      }
      const hit = (await lookup('ash123')).json[0];
      expect(hit.contactHint).toBe('•••• 210');
      expect(JSON.stringify(hit)).not.toContain('98765');
      expect((await lookup('asha.k@gmail.com')).json[0].contactHint).toBe('a•••@gmail.com');
    });

    it('needs at least 3 characters and only finds signed-up players', async () => {
      await db.createPlayer('Ashwin', orgId);
      expect((await lookup('as')).json).toEqual([]);
      expect((await lookup('ashw')).json).toEqual([]);
    });

    it('is only for organisers', async () => {
      expect((await lookup('asha', signJwt(asha))).status).toBe(403);
      expect((await lookup('asha', '')).status).toBe(401);
    });

    it("lets an organiser add a signed-up player to their event, but not someone else's private player", async () => {
      const event = await db.createEvent('Saturday', 4, 1, orgId);
      const accountId = db.getAccountPlayer(asha)!.id;
      const r = await call('POST', `/events/${event.id}/players`, orgToken, { player_id: accountId });
      expect(r.status).toBe(201);
      expect(db.getEvent(event.id)!.getRegistration(accountId)).toBeTruthy();
      expect(r.json.player.phone).toBeUndefined();

      const othersPrivate = await db.createPlayer('Ben', 'someone-else');
      expect((await call('POST', `/events/${event.id}/players`, orgToken, { player_id: othersPrivate.id })).status).toBe(403);
    });

    it("keeps an organiser's new player's phone for later matching, without returning it", async () => {
      const r = await call('POST', '/players', orgToken, { name: 'Cara', phone: '90000 11111' });
      expect(r.status).toBe(201);
      expect(r.json.phone).toBeUndefined();
      expect(db.getPlayer(r.json.id)?.phone).toBe('90000 11111');
    });

    describe('linking organisers\' players to signed-up players', () => {
      const myPlayers = async (token = orgToken) => (await call('GET', '/players', token)).json as any[];
      const link = (playerId: string, userId: string, token = orgToken) =>
        call('POST', `/players/${playerId}/link`, token, { userId });

      it('suggests signed-up players by DUPR ID, phone, email or exact name, with contact masked', async () => {
        const byDupr = await db.createPlayer('A. Krishnan', orgId, 'ash123');
        const byPhone = await db.createPlayer('AK', orgId, undefined, { phone: '9876543210' });
        const byName = await db.createPlayer('asha  krishnan', orgId);
        const nobody = await db.createPlayer('Zed', orgId);
        const list = await myPlayers();
        const sugg = (id: string) => list.find(p => p.id === id).suggestions;
        expect(sugg(byDupr.id)).toEqual([expect.objectContaining({ userId: asha, name: 'Asha Krishnan', matchedBy: 'dupr', contactHint: '•••• 210' })]);
        expect(sugg(byPhone.id)[0]).toMatchObject({ userId: asha, matchedBy: 'phone' });
        expect(sugg(byName.id)[0]).toMatchObject({ userId: asha, matchedBy: 'name' });
        expect(sugg(nobody.id)).toEqual([]);
        expect(JSON.stringify(list)).not.toContain('98765');
      });

      it('replaces a player that is in no event with the signed-up player', async () => {
        const p = await db.createPlayer('A. Krishnan', orgId, 'ASH123');
        const r = await link(p.id, asha);
        expect(r.status).toBe(200);
        expect(r.json).toMatchObject({ merged: true, player: { id: db.getAccountPlayer(asha)!.id } });
        expect(db.getPlayer(p.id)).toBeUndefined();
        expect((await myPlayers()).some(x => x.id === p.id)).toBe(false);
      });

      it('keeps a player with event history, marks it linked, and can unlink it again', async () => {
        const p = await db.createPlayer('A. Krishnan', orgId);
        const event = await db.createEvent('Last month', 4, 1, orgId);
        event.addPlayer(p);
        const r = await link(p.id, asha);
        expect(r.json).toMatchObject({ merged: false, player: { id: p.id, userId: asha } });
        expect(db.getEvent(event.id)!.getRegistration(p.id)).toBeTruthy();
        let row = (await myPlayers()).find(x => x.id === p.id);
        expect(row).toMatchObject({ linkedTo: { userId: asha, name: 'Asha Krishnan' }, suggestions: [] });

        // A linked player with history can't be deleted by accident.
        expect((await call('DELETE', `/players/${p.id}`, orgToken)).status).toBe(409);

        expect((await call('POST', `/players/${p.id}/unlink`, orgToken)).status).toBe(200);
        row = (await myPlayers()).find(x => x.id === p.id);
        expect(row.linkedTo).toBeNull();
        expect(db.getPlayer(p.id)!.userId).toBeUndefined();
      });

      it('refuses when the two are in the same event, naming it', async () => {
        const p = await db.createPlayer('A. Krishnan', orgId);
        const event = await db.createEvent('Sunday Social', 4, 1, orgId);
        event.addPlayer(p);
        event.addPlayer(db.getAccountPlayer(asha)!);
        const r = await link(p.id, asha);
        expect(r.status).toBe(409);
        expect(r.json.error).toContain('Sunday Social');
        expect(db.getPlayer(p.id)!.userId).toBeUndefined();
      });

      it("copies a missing DUPR ID and phone to the person's profile, never overwriting theirs", async () => {
        const ben = (await db.createUser(`ben-${Date.now()}-${n++}@test.local`, 'Ben', 'local')).id;
        const p = await db.createPlayer('Ben', orgId, 'BEN111', { phone: '90000 22222' });
        await link(p.id, ben);
        expect(PlayerProfileStore.getInstance().get(ben)).toMatchObject({ duprId: 'BEN111', phone: '90000 22222' });
        expect(db.getAccountPlayer(ben)).toMatchObject({ duprId: 'BEN111' });

        const other = await db.createPlayer('Asha K', orgId, 'OTHER99', { phone: '90000 33333' });
        await link(other.id, asha);
        expect(PlayerProfileStore.getInstance().get(asha)).toMatchObject({ duprId: 'ASH123', phone: '+91 98765 43210' });
      });

      it("links several organisers' players to the same person; only owners (or super users) may link", async () => {
        const otherOrg = (await db.createUser(`org2-${Date.now()}-${n++}@test.local`, 'Org Two', 'local')).id;
        const otherToken = signJwt(otherOrg);
        const mine = await db.createPlayer('Asha', orgId);
        const theirs = await db.createPlayer('Asha K', otherOrg);
        for (const p of [mine, theirs]) db.getEvent((await db.createEvent('E', 4, 1, p.ownerId!)).id)!.addPlayer(p);

        expect((await link(mine.id, asha, otherToken)).status).toBe(403);
        expect((await link(theirs.id, asha, otherToken)).status).toBe(200);
        expect((await link(mine.id, asha)).status).toBe(200);
        expect(db.getPlayersOfUser(asha).map(p => p.id).sort())
          .toEqual([db.getAccountPlayer(asha)!.id, mine.id, theirs.id].sort());
        // Already linked to Asha: linking elsewhere needs an unlink first.
        const ben = (await db.createUser(`ben-${Date.now()}-${n++}@test.local`, 'Ben', 'local')).id;
        expect((await link(mine.id, ben)).status).toBe(409);
      });

      it('lets a super user see likely duplicates across organisers (not on name alone) and link them', async () => {
        const otherOrg = (await db.createUser(`org2-${Date.now()}-${n++}@test.local`, 'Org Two', 'local')).id;
        const byPhone = await db.createPlayer('AK', otherOrg, undefined, { phone: '+919876543210' });
        await db.createPlayer('Asha Krishnan', otherOrg); // name only: not listed

        expect((await call('GET', '/players/duplicates', signJwt(otherOrg))).status).toBe(403);
        const r = await call('GET', '/players/duplicates', orgToken);
        expect(r.status).toBe(200);
        const group = r.json.find((g: any) => g.account.userId === asha);
        expect(group.players).toEqual([expect.objectContaining({ id: byPhone.id, matchedBy: 'phone', owner: 'Org Two', events: 0 })]);

        expect((await link(byPhone.id, asha)).json.merged).toBe(true);
        const after = (await call('GET', '/players/duplicates', orgToken)).json;
        expect(after.find((g: any) => g.account.userId === asha)).toBeUndefined();
      });

      it("won't link a signed-up player's own player", async () => {
        const ben = (await db.createUser(`ben-${Date.now()}-${n++}@test.local`, 'Ben', 'local')).id;
        // Even a super user (this organiser) can't: account players are people, not organisers' copies.
        expect((await link(db.getAccountPlayer(asha)!.id, ben)).status).toBe(400);
      });
    });

    it("shows a player the events organisers added them to, through their own or a linked player", async () => {
      const ashaToken = signJwt(asha);
      const direct = await db.createEvent('Tuesday Doubles', 4, 1, orgId);
      direct.addPlayer(db.getAccountPlayer(asha)!);
      const copy = await db.createPlayer('A. Krishnan', orgId);
      const viaLink = await db.createEvent('Old Ladder', 4, 1, orgId);
      viaLink.addPlayer(copy);
      viaLink.endedAt = new Date('2026-01-01T00:00:00Z');
      await db.createEvent('Not hers', 4, 1, orgId);

      const titles = async () => ((await call('GET', '/me/profile/enrolments', ashaToken)).json.enrolments as any[]);
      expect((await titles()).map(e => e.title)).toEqual(['Tuesday Doubles']);

      await db.linkPlayerToUser(copy.id, asha);
      const list = await titles();
      expect(list.map(e => [e.title, e.ended, e.addedByOrganizer, e.token])).toEqual([
        ['Tuesday Doubles', false, true, null],
        ['Old Ladder', true, true, null],
      ]);
    });

    it("does not let an organiser edit or delete a signed-up player's own player", async () => {
      const accountId = db.getAccountPlayer(asha)!.id;
      expect((await call('PATCH', `/players/${accountId}`, orgToken, { name: 'X' })).status).toBe(403);
      expect((await call('DELETE', `/players/${accountId}`, orgToken)).status).toBe(403);
    });
  });
});
