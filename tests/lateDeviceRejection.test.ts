import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSyncAdapter } from '../services/sync/ApiSyncAdapter';
import { SYNC_DEVICE_TOKEN_KEY, getSyncDeviceToken } from '../services/sync/deviceToken';

test('a rejection of a previous registration cannot invalidate the replacement', () => {
    const values = new Map([[SYNC_DEVICE_TOKEN_KEY, 'replacement-device-token']]);
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable:true, value:{
        getItem:(key:string) => values.get(key) ?? null,
        setItem:(key:string,value:string) => values.set(key,value),
        removeItem:(key:string) => values.delete(key),
    }});
    try {
        const adapter = new ApiSyncAdapter() as any;
        adapter.erpAuthToken = 'replacement-session';
        const error = adapter.handleDeviceTokenInvalid({
            requestHeaders:{'X-Device-Token':'previous-device-token'},
            tokenResolution:{token:getSyncDeviceToken()},
        });
        assert.match(error.message,/POS_SESSION_CHANGED/);
        assert.equal(adapter.erpAuthToken,'replacement-session');
        assert.equal(getSyncDeviceToken(),'replacement-device-token');
    } finally {
        if (original) Object.defineProperty(globalThis,'localStorage',original);
        else Reflect.deleteProperty(globalThis,'localStorage');
    }
});
