import React, { useEffect, useRef, useState } from 'react';
import { dbAdapter } from '../services/db';
import { apiSyncAdapter } from '../services/sync/ApiSyncAdapter';
import { restoreOpenDay, type RestoredDay } from '../services/recovery/CommercialOpenDay';
import { openDayScope } from '../services/recovery/OpenDayFlag';

export function OpenDayGate({ scopeKey, onReady }: {
    scopeKey: string;
    onReady: (day: RestoredDay | null) => void;
}) {
    const [error, setError] = useState('');
    const [attempt, setAttempt] = useState(0);
    const ready = useRef(onReady);
    ready.current = onReady;
    useEffect(() => {
        let active = true;
        restoreOpenDay(dbAdapter, { scope: openDayScope, fetch: () => apiSyncAdapter.fetchOpenDay() })
            .then(day => {
                if (!active) return;
                if (openDayScope().key !== scopeKey) throw Error('OPEN_DAY_SCOPE');
                ready.current(day);
            })
            .catch(reason => {
                if (!active) return;
                setError(reason?.message === 'OPEN_DAY_NO_BASELINE'
                    ? 'Esta caja todavía no tiene un cierre Z de referencia confirmado. Solicita a soporte que revise la jornada anterior.'
                    : 'No se pudo comprobar la jornada con el ERP. Revisa la conexión y la vinculación de esta caja antes de continuar.');
            });
        return () => { active = false; };
    }, [scopeKey, attempt]);

    return <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <section className="max-w-md rounded-2xl bg-white p-8 text-center text-slate-900 shadow" aria-live="polite">
            <h1 className="text-xl font-bold">{error ? 'Jornada pendiente de verificación' : 'Comprobando la jornada de caja…'}</h1>
            {error && <>
                <p className="my-4">{error}</p>
                <button className="rounded-xl bg-blue-700 px-5 py-3 font-bold text-white"
                    onClick={() => { setError(''); setAttempt(value => value + 1); }}>Reintentar</button>
            </>}
        </section>
    </main>;
}
