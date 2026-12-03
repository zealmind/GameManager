import type { createClient } from '@libsql/client';
import { type EntryInput, type SheetInput, type SignupEntry, type SignupSheet } from '../models/SignupSheet';
type Client = ReturnType<typeof createClient>;
type Result<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
    status?: number;
};
export declare function hashEditKey(key: string): string;
/**
 * Signup sheets (one per event) and their enrolments.
 * Kept in memory like the rest of the app's state, written through to the database.
 */
export declare class SignupStore {
    private static instance;
    private client;
    private sheets;
    private sheetsByToken;
    private entries;
    static getInstance(): SignupStore;
    init(client: Client): Promise<void>;
    private db;
    private load;
    private entryMap;
    private saveSheet;
    private saveEntry;
    getSheet(eventId: string): SignupSheet | undefined;
    getSheetByToken(token: string): SignupSheet | undefined;
    /** Create the event's sheet, or update the given fields of the existing one. */
    upsertSheet(eventId: string, input: SheetInput, defaults: {
        title: string;
        format: string;
    }): Promise<SignupSheet>;
    /** Replace the share token; the old link stops working. */
    refreshToken(eventId: string): Promise<SignupSheet | undefined>;
    /** Remove the sheet and all of its enrolments. */
    deleteForEvent(eventId: string): Promise<void>;
    listEntries(eventId: string): (SignupEntry & {
        waitlisted: boolean;
    })[];
    getEntry(eventId: string, entryId: string): SignupEntry | undefined;
    private findDuplicate;
    /** Add an enrolment. Returns the entry and the one-time edit key for the enrolling device. */
    addEntry(eventId: string, input: Required<EntryInput>): Promise<Result<{
        entry: SignupEntry;
        editKey: string;
    }>>;
    updateEntry(eventId: string, entryId: string, input: EntryInput): Promise<Result<SignupEntry>>;
    removeEntry(eventId: string, entryId: string): Promise<boolean>;
    /**
     * Mirror the event's players onto the sheet: each player without an entry (matched by
     * player id, else by name) gets an organiser entry, Not paid. Organiser entries whose
     * player has left the event are removed. Signup entries are never touched.
     */
    syncEventPlayers(eventId: string, players: Array<{
        id: string;
        name: string;
    }>): Promise<void>;
    /** True when `editKey` is the key issued for this entry. */
    canEdit(entry: SignupEntry, editKey: string | undefined): boolean;
    /** Test helper. */
    reset(): void;
}
export {};
//# sourceMappingURL=SignupStore.d.ts.map