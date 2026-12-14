// The evidence of a grant is immutable. Clock samples are replaceable and scoped to its id.
type SQL = {
  query(sql: string, params?: any[]): Promise<{ values?: any[] }>;
  run(sql: string, params?: any[], transaction?: boolean): Promise<any>;
};
export const CLOCK_SCHEMA = `
CREATE TABLE IF NOT EXISTS pos_fiscal_time_anchor_v1(
  ref TEXT PRIMARY KEY, wall INTEGER NOT NULL, server INTEGER NOT NULL,
  elapsed INTEGER, boot INTEGER
);`;
type Tick = { boot: number; elapsed: number };
type Anchor = { wall: number; server: number; elapsed: number | null; boot: number | null };
const minute = 60_000;
export function signal(kind: 'blocked' | 'ok') {
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined')
    window.dispatchEvent(new CustomEvent('posFiscalClock', { detail: kind }));
}
function block(code = 'OFFLINE_FISCAL_CLOCK_INVALID'): never {
  signal('blocked');
  throw Error(code);
}
export function hasBootClock(): boolean {
  return typeof (globalThis as any).ClicPOSAppBridge?.fiscalClock === 'function';
}
function tick(): Tick | null {
  const bridge = (globalThis as any).ClicPOSAppBridge;
  if (!bridge?.fiscalClock) return null;
  try {
    const [boot, elapsed] = bridge.fiscalClock().split(':').map(Number);
    if (Number.isSafeInteger(boot) && boot >= 0 && Number.isSafeInteger(elapsed) && elapsed >= 0)
      return { boot, elapsed };
  } catch { /* An unusable Android clock cannot be replaced by wall time. */ }
  return block();
}
const civilDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Santo_Domingo', year: 'numeric', month: '2-digit', day: '2-digit',
});
export function validateSample(server: number, wall: number) {
  if (!Number.isSafeInteger(server) || !Number.isSafeInteger(wall)) block();
  // Only a platform without a boot clock must still rely on the local calendar.
  if (!hasBootClock() && civilDay.format(server) !== civilDay.format(wall)) block();
}
export async function anchorClock(sql: SQL, ref: string, server: number, wall: number) {
  validateSample(server, wall);
  const t = tick();
  // Never carry the wall offset into Android's monotonic timeline.
  const elapsed = t?.elapsed ?? null;
  await sql.run(`INSERT INTO pos_fiscal_time_anchor_v1(ref,wall,server,elapsed,boot)
    VALUES(?,?,?,?,?) ON CONFLICT(ref) DO UPDATE SET wall=excluded.wall,server=excluded.server,
    elapsed=excluded.elapsed,boot=excluded.boot WHERE excluded.server>=server`,
    [ref, wall, server, elapsed, t?.boot ?? null], false);
}
export function resolveFiscalTime(anchor: Anchor | undefined, t: Tick | null, wall: number, legacyOffset: number) {
  if (!anchor) {
    if (t || !Number.isSafeInteger(legacyOffset) || Math.abs(legacyOffset) > minute) block();
    return wall + legacyOffset;
  }
  if (t || anchor.boot !== null) {
    if (!t || t.boot !== anchor.boot || !Number.isSafeInteger(anchor.elapsed) ||
        anchor.elapsed === null || t.elapsed < anchor.elapsed) block();
    const fiscal = anchor.server + (t.elapsed - anchor.elapsed);
    if (!Number.isSafeInteger(fiscal)) block();
    return fiscal;
  }
  if (wall < anchor.wall) block('OFFLINE_FISCAL_CLOCK_ROLLBACK');
  const now = anchor.server + (wall - anchor.wall);
  validateSample(now, wall);
  return now;
}
export async function fiscalNow(sql: SQL, ref: string, legacyOffset: number) {
  const anchor = (await sql.query('SELECT * FROM pos_fiscal_time_anchor_v1 WHERE ref=?',[ref])).values?.[0];
  return resolveFiscalTime(anchor, tick(), Date.now(), legacyOffset);
}
