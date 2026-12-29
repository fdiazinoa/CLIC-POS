// The POS has one local writer. Never hold this lane over a network request.
// A read that started before an ACK cannot use an after-ACK ledger projection.
let generation = 0;
let lane: Promise<void> = Promise.resolve();

function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = lane.then(work);
  lane = result.then(() => undefined, () => undefined);
  return result;
}

export const inventoryReadGeneration = () => generation;
export const crossedAck = 'ERP_STOCK_SNAPSHOT_CROSSED_ACK';

export function assertInventoryRead(token: number) {
  if (token !== generation) {
    console.warn(crossedAck);
    throw new Error(crossedAck);
  }
}

export function commitInventoryRead<T>(token: number | undefined, apply: () => Promise<T>): Promise<T> {
  if (token === undefined) return apply();
  return exclusive(() => {
    assertInventoryRead(token);
    return apply();
  });
}

export function commitInventoryAck<T>(ack: () => Promise<T>): Promise<T> {
  return exclusive(async () => {
    try { return await ack(); }
    finally { generation++; }
  });
}
