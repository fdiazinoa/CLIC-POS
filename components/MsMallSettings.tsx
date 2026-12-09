import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import {
  defaultMsMallSettings, flushMsMallQueue, getMsMallSettings, getMsMallStatus,
  saveMsMallSettings, testMsMallConnection, type MsMallSettings as Settings,
} from '../services/msmall/msMallIntegration';
import { msMallOptionalFields, type MsMallOptionalField } from '../services/msmall/saleRows';

const connectionFields = {
  url: 'URL del API',
  mallId: 'Mall ID',
  localId: 'Local ID',
  clientId: 'Client ID',
  timeZone: 'Zona horaria',
} as const;

const inputClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2';
const buttonClass = 'rounded-lg border border-slate-300 px-4 py-2 font-semibold disabled:opacity-50';

export default function MsMallSettings({ onClose }: { onClose: () => void }) {
  const [settings, setSettings] = useState(defaultMsMallSettings);
  const [secret, setSecret] = useState('');
  const [hasSecret, setHasSecret] = useState(false);
  const [status, setStatus] = useState<Awaited<ReturnType<typeof getMsMallStatus>>>();
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    let mounted = true;
    void getMsMallSettings().then(result => {
      if (!mounted) return;
      setSettings(result.settings);
      setHasSecret(result.hasSecret);
      setReady(true);
    }).catch(() => {
      if (mounted) {
        setReady(true);
        setNotice({ text: 'No se pudo leer la conexión protegida. Puedes volver a introducir las credenciales.', error: true });
      }
    });
    const refresh = () => {
      void getMsMallStatus().then(result => { if (mounted) setStatus(result); }).catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, []);

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setNotice(undefined);
    try {
      await action();
      setNotice({ text: success });
    } catch (error) {
      setNotice({ text: (error as Error).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  function toggleField(field: MsMallOptionalField) {
    setSettings(current => ({
      ...current,
      fields: current.fields.includes(field) ? current.fields.filter(item => item !== field) : [...current.fields, field],
    }));
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-50 p-6">
      <div className="mx-auto max-w-3xl space-y-5">
        <header className="flex items-center gap-3">
          <button type="button" aria-label="Volver a ajustes" onClick={onClose} className={buttonClass}><ArrowLeft size={19} /></button>
          <h1 className="text-xl font-bold text-slate-900">Integraciones / MsMall</h1>
        </header>

        <form onSubmit={event => {
          event.preventDefault();
          void run(async () => {
            await saveMsMallSettings(settings, secret);
            const saved = await getMsMallSettings();
            setSettings(saved.settings);
            setHasSecret(saved.hasSecret);
            setSecret('');
            void flushMsMallQueue().catch(() => {});
          }, 'Conexión guardada.');
        }}>
          <fieldset disabled={!ready || busy} className="space-y-5">
            <section className="space-y-4 rounded-xl border bg-white p-5">
              <h2 className="font-bold">Conexión</h2>
              <p className="text-sm text-slate-600">Usa la cuenta de servicio creada en MsMall para el mall y local de esta caja.</p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={settings.enabled} onChange={event => setSettings({ ...settings, enabled: event.target.checked })} />
                Activar envío de facturas
              </label>
              <div className="grid gap-4 md:grid-cols-2">
                {Object.entries(connectionFields).map(([key, label]) => {
                  const field = key as keyof typeof connectionFields;
                  return (
                    <label key={field} className="space-y-1 text-sm font-medium">
                      <span>{label}</span>
                      <input
                        className={inputClass} value={settings[field]}
                        autoCapitalize="none" spellCheck={false}
                        onChange={event => setSettings({ ...settings, [field]: event.target.value })}
                      />
                    </label>
                  );
                })}
                <label className="space-y-1 text-sm font-medium">
                  <span>Client Secret</span>
                  <input
                    type="password" autoComplete="new-password" className={inputClass}
                    value={secret} placeholder={hasSecret ? 'Guardado. Introduce uno nuevo para cambiarlo.' : ''}
                    onChange={event => setSecret(event.target.value)}
                  />
                </label>
              </div>
            </section>
            <section className="space-y-4 rounded-xl border bg-white p-5">
              <h2 className="font-bold">Envío de facturas</h2>
              <p className="text-sm"><strong>Frecuencia</strong> · Al confirmar el cierre Z</p>
              <p className="text-sm text-slate-600">Incluye fecha, hora, número de ticket, total bruto, impuesto y total neto. Los documentos de devolución quedan fuera de este envío.</p>
              <div className="flex flex-wrap gap-4">
                {Object.entries(msMallOptionalFields).map(([field, label]) => (
                  <label key={field} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox" checked={settings.fields.includes(field as MsMallOptionalField)}
                      onChange={() => toggleField(field as MsMallOptionalField)}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </section>
            <div className="flex flex-wrap gap-3">
              <button type="button" className={buttonClass} onClick={() => void run(
                () => testMsMallConnection(settings, secret), 'MsMall aceptó la autenticación y el lote vacío de prueba.',
              )}>Probar conexión</button>
              <button type="submit" className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white">Guardar</button>
            </div>
          </fieldset>
        </form>

        {!!status && <section className="space-y-2 rounded-xl border bg-white p-5">
          <h2 className="font-bold">Estado de envíos</h2>
          <p className="text-sm">Cierres pendientes · {status.pending}</p>
          {status.lastSent && <p className="text-sm">Último envío confirmado · {new Date(status.lastSent).toLocaleString('es-DO')}</p>}
          {!!status.previousDestination && <p className="text-sm text-amber-800">
            {status.previousDestination} cierre(s) pendiente(s) de una conexión anterior.
          </p>}
          {status.error && <p className="text-sm text-amber-800">{status.error}</p>}
          {!!status.pending && <button
            type="button" className={buttonClass} disabled={busy}
            onClick={() => void run(async () => {
              await flushMsMallQueue(true);
              const result = await getMsMallStatus();
              setStatus(result);
              if (result.error) throw new Error(result.error);
            }, 'Estado de envíos actualizado.')}
          >Reintentar pendientes</button>}
        </section>}
        {notice && <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'text-red-700' : 'text-emerald-700'}>
          {notice.text}
        </p>}
      </div>
    </div>
  );
}
