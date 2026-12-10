/**
 * DUPR IDs are compared and stored upper-cased with no spaces, so the same ID typed as
 * "abc123", "ABC 123" or "Abc123" by different organisers, players or imports matches.
 * Returns '' for a missing or blank ID.
 */
export function normalizeDuprId(duprId: string | null | undefined): string {
  return (duprId || '').replace(/\s/g, '').toUpperCase();
}
