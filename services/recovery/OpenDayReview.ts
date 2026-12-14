type SyncTick = {lastSyncTime: string | null};
type OperationalSync = {
    getState(): SyncTick;
    subscribe(listener: (state: SyncTick) => void): () => void;
};

// Run only after a sync cycle or a reconnect. The normal worker already
// schedules the next attempt, including after a period of sale activity.
export function attachOpenDayReview(sync: OperationalSync, connection: EventTarget,
    canRun: () => boolean, review: () => Promise<void>) {
    const check = () => {
        if (canRun()) void review().catch(() => {
            // Keep the original and the Z hold until a successful durable review.
        });
    };
    let lastSync = sync.getState().lastSyncTime;
    const unsubscribe = sync.subscribe(state => {
        if (state.lastSyncTime && state.lastSyncTime !== lastSync) {
            lastSync = state.lastSyncTime;
            check();
        }
    });
    connection.addEventListener('online', check);
    return () => {
        unsubscribe();
        connection.removeEventListener('online', check);
    };
}
