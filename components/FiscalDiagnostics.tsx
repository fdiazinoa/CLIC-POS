import { hasTicketRolePermission } from '../utils/ticketHistoryPermission';
import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, RefreshCw, ShieldCheck, ShieldAlert, Eraser, Loader2, ClipboardCopy } from 'lucide-react';
import { clicConfirm, clicPrompt, clicAlert } from '../services/dialog/ClicDialogService';
import type { RoleDefinition, User } from '../types';
import { offlineMarkerOnlyPaymentId } from '../services/fiscal/OfflineManualCashPayment';
import { canAuthorizeOfflineFiscalRecovery } from '../utils/offlineFiscalRecoveryPermission';
import type { AbsoluteFiscalRecoveryCandidate } from '../services/db/AbsoluteFiscalRecoveryStore';
import { ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID, isAbsoluteFiscalIncident28260de7 } from '../services/fiscal/AbsoluteFiscalRecoveryIdentity';

import { absoluteFiscalOffline28260de7TokenPattern } from '../services/fiscal/AbsoluteFiscalRecoveryConfirmation';

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;

const readSnapshot = async () => {
   const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
   const { needsTerminalReauthorization } = await import('../services/sync/TerminalReauthorizationService');
   const [diagnostics, ingenicoReviews] = await Promise.all([
      fiscalWorkflowV2Client.diagnostics(),
      fiscalWorkflowV2Client.parkedIngenicoPayments(),
   ]);
   let reauthorization = { required: false, reason: '' } as { required: boolean; reason: string };
   try { reauthorization = needsTerminalReauthorization(); } catch (error) { reauthorization = { required: true, reason: error instanceof Error ? error.message : String(error) }; }
   let e32: { value: string; available: boolean } | null = null;
   if (diagnostics.authStatus === 'OK' && diagnostics.readiness === 'READY_ALLOCATION') {
      try {
         const status = await fiscalWorkflowV2Client.checkoutFiscalStatus('E32');
         const remaining = status?.remaining ?? 0;
         e32 = status?.recovery
            ? { value: 'Solo recuperación del intento guardado', available: false }
            : { value: remaining > 0 ? `${remaining.toLocaleString('es-DO')} disponibles` : 'Sin secuencia disponible', available: remaining > 0 };
      } catch (error) {
         const code = error instanceof Error && /^[A-Z][A-Z0-9_]{1,79}$/.test(error.message) ? error.message : 'ERROR_DE_VALIDACION';
         e32 = { value: code, available: false };
      }
   }
   return { ...diagnostics, reauthorization, e32, ingenicoReviews };
};

const tone = (ok: boolean) => ok ? 'text-emerald-700 bg-emerald-50 border-emerald-200' : 'text-rose-700 bg-rose-50 border-rose-200';

/**
 * Everything the fiscal checkout consults before charging, in one screen.
 * It is read-only except for the two recovery actions, which never touch a document.
 */
export default function FiscalDiagnostics({ onClose, users = [], roles = [] }: { onClose: () => void; users?: User[]; roles?: RoleDefinition[]; currentUser?: User | null }) {
   const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
   const [busy, setBusy] = useState<'refresh' | 'prepare' | 'release' | 'session' | 'absolute-recovery' | null>(null);
   const [note, setNote] = useState('');
   const [releaseOffered, setReleaseOffered] = useState(false);
   const [absoluteIdentity, setAbsoluteIdentity] = useState<AbsoluteFiscalRecoveryCandidate | null>(null);

   const refresh = useCallback(async () => {
      setBusy('refresh');
      setAbsoluteIdentity(null);
      try { setSnapshot(await readSnapshot()); } catch (error) { setNote(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(null); }
   }, []);

   useEffect(() => { void refresh(); }, [refresh]);

   const prepare = async () => {
      setBusy('prepare');
      try {
         const { reauthorizeTerminal } = await import('../services/sync/TerminalReauthorizationService');
         const result = await reauthorizeTerminal({ reconcileFiscalSession: true });
         setNote(result.message);
         setSnapshot(await readSnapshot());
      } catch (error) { setNote(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(null); }
   };

   /** Ask a supervisor with checkout permission to authorize recovery. */
   const requestSupervisor = async (localOnly?: 'ABSOLUTE' | 'ALLOCATION' | 'INGENICO'): Promise<{ actorId: string; userId: string; pin: string } | null> => {
      const authorized = users.filter(user => {
         if (localOnly === 'ALLOCATION' || localOnly === 'INGENICO') return canAuthorizeOfflineFiscalRecovery(user, roles);
         return hasTicketRolePermission(user, roles, 'POS_CHECKOUT');
      });
      const candidates = authorized;
      if (!candidates.length) { setNote('Ningún usuario de esta caja puede autorizar el cierre del intento.'); return null; }
      const prompt = localOnly === 'ALLOCATION' || localOnly === 'INGENICO'
         ? 'Introduce el PIN de un administrador o supervisor con permisos de cobro y ajustes para registrar la liberación.'
         : localOnly
            ? 'Introduce el PIN de un administrador o supervisor con permiso de cobro para registrar esta liberación local.'
            : 'Este intento ya registró un cobro. Escribe el PIN de un administrador o supervisor con permiso de cobro para que el ERP confirme el cierre.';
      const pin = await clicPrompt(prompt, { inputType: 'password', required: true });
      if (!pin) return null;
      const entered = String(pin).trim();
      const supervisor = candidates.find(user => String(user.pin) === entered);
      if (!supervisor) {
         const known = users.find(user => String(user.pin) === entered);
         setNote(known
            ? localOnly === 'ALLOCATION'
               ? `El PIN corresponde a ${known.name}, que necesita permisos de cobro y ajustes para autorizar el cierre.`
               : `El PIN corresponde a ${known.name}, que no tiene permiso de cobro para autorizar el cierre.`
            : 'PIN incorrecto.');
         return null;
      }
      return { actorId: `${supervisor.name} (${supervisor.id})`, userId: supervisor.id, pin: entered };
   };

   const release = async () => {
      setBusy('release');
      try {
         setReleaseOffered(false);
         const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
         const local = await fiscalWorkflowV2Client.localCheckout().catch(() => null);
         if (local?.phase === 'COMMITTED' || local?.phase === 'ACKNOWLEDGED') {
            setNote('Este intento ya registró una venta. Recupera el mismo comprobante desde el historial.');
            return;
         }
         if (local?.allocation && (local.phase === 'PREPARED' || local.phase === 'EFFECT_POSSIBLE')) {
            const ncf = local.allocation.ncf;
            if (local.localConfirmedPayments) {
               setNote('El pago de este intento está confirmado. Abre el mismo carrito y recupera la venta sin volver a cobrar.');
               return;
            }
            if (local.phase === 'PREPARED' && local.localTenderDraft) {
               const operator = await requestSupervisor('ALLOCATION');
               if (!operator) return;
               const declined = await clicConfirm(`Confirma que no se recibió ningún pago del intento ${ncf}. Si hubo un pago o tienes dudas, consérvalo para recuperar la misma venta.`, {
                  title: 'Cerrar sin pago recibido',
                  confirmLabel: 'No se recibió el pago',
                  cancelLabel: 'Volver',
               });
               if (!declined) return;
               await fiscalWorkflowV2Client.declineLocalPaymentConfirmation(local, {
                  userId: operator.userId, pin: operator.pin, confirmedNoPayment: true,
               });
               setNote(`Se cerró el intento. El e-NCF ${ncf} queda disponible si la reserva fiscal sigue vigente.`);
               setSnapshot(await readSnapshot());
               return;
            }
            const markerOnly = offlineMarkerOnlyPaymentId(local);
            const paidPossible = local.phase === 'EFFECT_POSSIBLE';
            if (paidPossible && !local.manualCashPayment && !markerOnly) {
               setNote('El intento tiene un posible pago sin evidencia local suficiente. Verifica si se cobró antes de continuar.');
               return;
            }
            const operator = paidPossible ? await requestSupervisor('ALLOCATION') : null;
            if (paidPossible && !operator) return;
            const confirmed = await clicConfirm(markerOnly
               ? `Confirma que nadie pagó el intento ${ncf}, ni en efectivo ni por otro medio. Si hubo un pago o tienes dudas, conserva el intento para conciliarlo.`
               : paidPossible
                  ? `Confirma que no se recibió efectivo para el intento ${ncf}. Si el cobro ocurrió, conserva el intento para recuperar el mismo pago.`
                  : `¿Cerrar la reserva pendiente ${ncf}? El POS comprobará si dejó algún efecto y conservará su historial.`);
            if (!confirmed) return;
            const approval = markerOnly && operator
               ? { userId: operator.userId, pin: operator.pin, confirmedNoPayment: true as const }
               : operator?.actorId;
            await fiscalWorkflowV2Client.retirePendingAllocation(local, approval);
            setNote(`Se cerró el intento. El e‑NCF ${ncf} queda disponible si la reserva fiscal sigue vigente.`);
            setSnapshot(await readSnapshot());
            return;
         }
         const confirmed = await clicConfirm('¿Cerrar el intento fiscal pendiente?\n\nLa caja pedirá al ERP que confirme que ese intento nunca emitió comprobante. Si el ERP tiene un documento, no se toca nada y te dirá por qué.');
         if (!confirmed) return;
         // Un intento con cobros ligados solo lo puede cerrar el ERP con autorización de un supervisor.
         const hasPayments = !/^sin pagos$/i.test(snapshot?.payments || 'sin pagos') || !/sin intentos de pago/i.test(snapshot?.paymentIntents || 'sin intentos de pago');
         const operator = hasPayments ? await requestSupervisor() : null;
         if (hasPayments && !operator) { setBusy(null); return; }
         const outcome = await fiscalWorkflowV2Client.cancelUnreconcilableAttempt(operator ? { operator } : {});
         setNote(outcome.note);
         // The ERP could not confirm the retirement and nothing points to an issued document:
         // the supervised release may still be the way out (the client re-checks for money).
         const documented = /COMPROBANTE|DOCUMENT|EFFECT|ISSUED|BORN|EMITIDO/i.test(outcome.note);
         setReleaseOffered(!outcome.cancelled && !documented);
         setSnapshot(await readSnapshot());
      } catch (error) {
         const code = error instanceof Error ? error.message : String(error);
         setNote(/^(OFFLINE_FISCAL_ABANDON_NOT_SAFE|FISCAL_WORKFLOW_RETIREMENT_RECONCILIATION_REQUIRED)$/.test(code)
            ? 'El POS conservó el intento porque no pudo comprobar que está sin pago. Si se recibió dinero, recupera esa misma venta sin volver a cobrar.'
            : code);
      } finally { setBusy(null); }
   };

   /** Break-glass: only when the ERP retirement service answers DISABLED/UNAVAILABLE, the attempt
    * has no local effects and a supervisor authorizes it with their PIN. */
   const releaseWithoutErp = async () => {
      const operator = await requestSupervisor();
      if (!operator) return;
      const confirmed = await clicConfirm(`Se liberará la caja del intento pendiente con la autorización de ${operator.actorId}. El intento queda registrado y no se puede reutilizar. ¿Continuar?`);
      if (!confirmed) return;
      setBusy('release');
      try {
         const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
         const outcome = await fiscalWorkflowV2Client.releasePendingAttempt(operator.actorId);
         setNote(outcome.note);
         setReleaseOffered(false);
         setSnapshot(await readSnapshot());
         if (outcome.released) await clicAlert('Caja liberada. No se emitió ni anuló ningún comprobante. Verifica en el ERP que el intento no tenga documento antes de volver a cobrar.');
      } catch (error) { setNote(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(null); }
   };

   const releaseUnchargedIngenico = async (parkedCheckoutId?: string) => {
      setBusy('release');
      try {
         const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
         const checkout = parkedCheckoutId ? null : await fiscalWorkflowV2Client.localCheckout();
         if (!parkedCheckoutId && (!checkout?.permit?.leaseId || checkout.paymentIds.length !== 1)) {
            throw Error('El intento cambió. Actualiza el diagnóstico.');
         }
         const confirmed = await clicConfirm(
            'Verifica en AZUL que este intento no generó un cobro y que no se recibió otro pago para esta venta.',
            { title: 'Registrar intento de Ingenico sin cobro', confirmLabel: 'Confirmo que no se cobró', cancelLabel: 'Volver' },
         );
         if (!confirmed) return;
         const operator = await requestSupervisor('INGENICO');
         if (!operator) return;
         const approval = { userId: operator.userId, pin: operator.pin, confirmedNoPayment: true as const };
         const released = parkedCheckoutId
            ? await fiscalWorkflowV2Client.resolveParkedIngenicoWithoutCharge(parkedCheckoutId, approval)
            : checkout && await fiscalWorkflowV2Client.releaseDeclinedAzulPayment(checkout, checkout.paymentIds[0], approval);
         if (!released) throw Error('El intento cambió. Actualiza el diagnóstico.');
         setNote('Intento de Ingenico registrado sin cobro.');
         setReleaseOffered(false);
         setSnapshot(await readSnapshot());
      } catch (error) { setNote(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(null); }
   };

   /** Session-only handshake: renews the ERP session without re-pairing the device. */
   const renewSession = async () => {
      setBusy('session');
      try {
         const { renewTerminalSession } = await import('../services/sync/TerminalSessionRenewal');
         const result = await renewTerminalSession();
         setNote(result.renewed
            ? (result.expiresAt ? `Sesión renovada hasta ${new Date(result.expiresAt).toLocaleString('es-DO')}.` : 'Sesión renovada sin vencimiento.')
            : `No se pudo renovar la sesión: ${result.reason}.`);
         setSnapshot(await readSnapshot());
      } catch (error) { setNote(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(null); }
   };

   const readAbsoluteIdentity = async () => {
      setBusy('absolute-recovery');
      setAbsoluteIdentity(null);
      try {
         const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
         const identity = await fiscalWorkflowV2Client.readAbsoluteRecoveryCandidate();
         if (!identity) { setNote('El intento específico de Absolute ya no está disponible en esta caja.'); return; }
         setAbsoluteIdentity(identity);
      } catch { setNote('No se pudo verificar la identidad fiscal del intento de Absolute.'); }
      finally { setBusy(null); }
   };

   const releaseAbsolute = async (candidate: AbsoluteFiscalRecoveryCandidate) => {
      setBusy('absolute-recovery');
      try {
         const incident28260de7 = isAbsoluteFiscalIncident28260de7(candidate.checkoutId);
         const offlineAttestation = incident28260de7 || candidate.checkoutId === ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID;
         const verification = offlineAttestation
            ? 'Confirma que la venta quedó sin cobrar y que la transacción y su e-NCF no figuran en el ERP. El POS comprobará si este intento dejó una venta, un pago o un envío local.'
            : 'Verifica que la venta quedó sin cobrar y que la transacción y su e-NCF no figuran en el ERP ni en MSeller.';
         const observed = await clicPrompt(`${verification} Escribe el e-NCF exacto para confirmar.`, { required: true });
         if (observed === null) return;
         if (observed.trim() !== candidate.ncf) { setNote('El e-NCF ingresado no coincide con el intento verificado.'); return; }
         const confirmation = await clicPrompt(offlineAttestation
            ? 'Introduce la confirmación firmada de la consulta al ERP y de que la venta quedó sin cobrar.'
            : 'Introduce la confirmación firmada de la consulta al ERP y a MSeller.', { required: true });
         if (confirmation === null) return;
         const tokenFormat = incident28260de7 ? absoluteFiscalOffline28260de7TokenPattern : offlineAttestation ? /^offline\.\d{13}\.[a-f0-9]{128}$/ : /^\d{13}\.[a-f0-9]{128}$/;
         if (!tokenFormat.test(confirmation.trim())) { setNote('El formato de la confirmación firmada no es válido.'); return; }
         const operator = await requestSupervisor(incident28260de7 ? 'ALLOCATION' : 'ABSOLUTE');
         if (!operator) return;
         const confirmed = await clicConfirm('¿Liberar el intento verificado de Absolute? Se conservarán el intento y la evidencia de la autorización.');
         if (!confirmed) return;
         const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
         await fiscalWorkflowV2Client.releaseAbsoluteRecovery(candidate, observed.trim(), confirmation.trim(), operator.actorId);
         setAbsoluteIdentity(null);
         setNote('Intento de Absolute liberado. Reinicia el POS y comprueba la disponibilidad E32 antes de abrir otra venta.');
         setSnapshot(await readSnapshot());
      } catch (error) { setNote(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(null); }
   };

   const copy = async () => {
      if (!snapshot) return;
      const text = [
         `Autorización: ${snapshot.authStatus}${snapshot.reauthorization.required ? ` · ${snapshot.reauthorization.reason}` : ''}`,
         `Ámbito: ${snapshot.scope}`,
         `Capacidad fiscal V2: ${snapshot.enabled ? 'sí' : 'no'}`,
         `Sesión: ${snapshot.session || 'sin vencimiento'}`,
         `Reserva offline: ${snapshot.readiness} · lista: ${snapshot.offlineReady ? 'sí' : 'no'}`,
         `Motivo de la reserva: ${snapshot.reserveReason || 'no aplica'}`,
         `Intento fiscal: ${snapshot.attempt}`,
         ...(snapshot.attemptAuthority ? [`Autoridad del intento: ${snapshot.attemptAuthority}`] : []),
         `Cobros ligados al intento: ${snapshot.payments || 'sin pagos'}`,
         `Payment intents: ${snapshot.paymentIntents || 'sin intentos de pago'}`,
         ...snapshot.ingenicoReviews.map(attempt => `Ingenico por revisar: ${attempt.currencyCode} ${attempt.amount.toFixed(2)} · transacción ${attempt.transactionId} · ${attempt.createdAt}`),
         `Retiro fiscal en el ERP: ${snapshot.erpRetirement || 'sin consultar'}`,
         `Vinculación: ${snapshot.binding}${snapshot.bindingHash ? ` · hash ${snapshot.bindingHash}` : ''}${snapshot.recordBindingHash ? ` · registro ${snapshot.recordBindingHash}` : ''}`,
         `Sesión/transporte: ${snapshot.transport || 'sin verificar'}`,
         `Comprobantes locales: ${snapshot.lease}`,
         `Último error de preparación: ${snapshot.lastError || 'ninguno'}`,
      ].join('\n');
      try { await navigator.clipboard.writeText(text); setNote('Diagnóstico copiado.'); } catch { setNote(text); }
   };

   const rows: Array<{ label: string; value: string; ok: boolean }> = snapshot ? [
      { label: 'Autorización de la terminal', value: snapshot.reauthorization.required ? `${snapshot.authStatus} · ${snapshot.reauthorization.reason}` : snapshot.authStatus, ok: snapshot.authStatus === 'OK' && !snapshot.reauthorization.required },
      { label: 'Capacidad fiscal V2', value: snapshot.enabled ? 'Habilitada' : 'No habilitada por el ERP', ok: snapshot.enabled },
      { label: 'Sesión de la terminal', value: snapshot.session || 'sin vencimiento', ok: true },
      { label: 'Reserva fiscal local', value: snapshot.readiness, ok: snapshot.offlineReady || /READY/.test(snapshot.readiness) },
      { label: 'Comprobantes locales', value: snapshot.lease, ok: snapshot.reserveAvailable },
      ...(snapshot.reserveAvailable ? [] : [{ label: 'Motivo de la reserva', value: snapshot.reserveReason || 'MISSING_AUTHORIZATION', ok: false }]),
      ...(snapshot.e32 ? [{ label: 'E32 para cobrar', value: snapshot.e32.value, ok: snapshot.e32.available }] : []),
      { label: 'Intento fiscal guardado', value: snapshot.attempt, ok: /NINGUNO|SIN INTENTO|COMMITTED|ACKNOWLEDGED/.test(snapshot.attempt) },
      ...(snapshot.attemptAuthority ? [{ label: 'Autoridad del intento', value: snapshot.attemptAuthority, ok: snapshot.attemptAuthority !== 'NO_CONTRACT' }] : []),
      { label: 'Cobros ligados al intento', value: snapshot.payments || 'sin pagos', ok: /^(sin pagos|sin intento)$/i.test(snapshot.payments || 'sin pagos') },
      { label: 'Payment intents', value: snapshot.paymentIntents || 'sin intentos de pago', ok: /sin intento|DECLINED/i.test(snapshot.paymentIntents || 'sin intentos de pago') },
      { label: 'Retiro fiscal en el ERP', value: snapshot.erpRetirement || 'sin consultar', ok: snapshot.erpRetirement === 'activo' },
      { label: 'Vinculación', value: [snapshot.binding || '—', snapshot.bindingHash ? `hash ${snapshot.bindingHash}` : '', snapshot.recordBindingHash ? `registro ${snapshot.recordBindingHash}` : ''].filter(Boolean).join(' · '), ok: /misma vinculación|autoridad local OK/.test(snapshot.binding) },
      { label: 'Sesión/transporte', value: snapshot.transport || 'sin verificar', ok: /verificada/i.test(snapshot.transport || '') },
      { label: 'Ámbito', value: snapshot.scope || '—', ok: Boolean(snapshot.scope) },
   ] : [];

   return (
      <div className="flex min-h-0 flex-1 flex-col bg-gray-50">
         <div className="flex items-center justify-between gap-3 border-b border-gray-200 bg-white px-4 py-3">
            <div className="flex items-center gap-3">
               <button onClick={onClose} className="rounded-full p-2 text-gray-500 hover:bg-gray-100"><ArrowLeft size={20} /></button>
               <div>
                  <h2 className="text-base font-black text-gray-900">Diagnóstico fiscal</h2>
                  <p className="text-xs text-gray-500">Estado real del cobro fiscal de esta caja</p>
               </div>
            </div>
            <div className="flex items-center gap-2">
               <button onClick={() => { void copy(); }} disabled={!snapshot} className="flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-2 text-xs font-bold text-gray-600 disabled:opacity-40"><ClipboardCopy size={14} /> Copiar</button>
               <button onClick={() => { void refresh(); }} disabled={busy !== null} className="flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-40">{busy === 'refresh' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Actualizar</button>
            </div>
         </div>

         <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {!snapshot ? <p className="p-6 text-center text-sm text-gray-500">{busy ? 'Leyendo el estado fiscal…' : 'Sin datos.'}</p> : (
               <div className="space-y-2">
                  {rows.map(row => (
                     <div key={row.label} className="flex flex-col gap-1 rounded-xl border border-gray-200 bg-white px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <span className="text-xs font-black uppercase tracking-wide text-gray-500">{row.label}</span>
                        <span className={`max-w-full break-words rounded-lg border px-2 py-1 text-xs font-bold ${tone(row.ok)}`}>{row.value}</span>
                     </div>
                  ))}
                  {snapshot.lastError && <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-bold text-amber-800">Último error de preparación: {snapshot.lastError}</p>}
               </div>
            )}

            {note && <p className="mt-3 whitespace-pre-wrap rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-xs font-bold text-sky-900">{note}</p>}
            {snapshot?.absoluteRecoveryAvailable && (
               <section className="mt-3 space-y-2 rounded-xl border border-slate-300 bg-white p-3 text-xs">
                  <button onClick={() => { void readAbsoluteIdentity(); }} disabled={busy !== null} className="rounded-lg bg-slate-700 px-4 py-2 font-bold text-white disabled:opacity-40">Consultar identidad para conciliación de Absolute</button>
                  {absoluteIdentity && <dl className="grid grid-cols-[max-content_1fr] gap-x-2 gap-y-1 break-all select-text">
                     <dt>e-NCF</dt><dd>{absoluteIdentity.ncf}</dd>
                     <dt>Intento</dt><dd>{absoluteIdentity.checkoutId}</dd>
                     <dt>Transacción</dt><dd>{absoluteIdentity.transactionId}</dd>
                     <dt>Operación</dt><dd>{absoluteIdentity.operationId}</dd>
                     <dt>Autorización fiscal</dt><dd>{absoluteIdentity.authorizationId}</dd>
                     <dt>Asignación fiscal</dt><dd>{absoluteIdentity.allocationId}</dd>
                     <dt>Huella del intento</dt><dd>{absoluteIdentity.snapshotHash}</dd>
                     {absoluteIdentity.deviceId && <><dt>Dispositivo</dt><dd>{absoluteIdentity.deviceId}</dd></>}
                  </dl>}
                  {absoluteIdentity && <button onClick={() => { void releaseAbsolute(absoluteIdentity); }} disabled={busy !== null} className="rounded-lg bg-rose-700 px-4 py-2 font-bold text-white disabled:opacity-40">Liberar el intento de Absolute tras la conciliación</button>}
               </section>
            )}
            {Boolean(snapshot?.ingenicoReviews.length) && (
               <section className="mt-3 space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm">
                  <h3 className="font-bold text-amber-900">Cobros de Ingenico por revisar</h3>
                  <p className="text-xs text-amber-900">Verifica el resultado en AZUL. Si el cobro aparece aprobado, comparte el diagnóstico para conciliarlo.</p>
                  {snapshot?.ingenicoReviews.map(attempt => (
                     <div key={attempt.checkoutId} className="space-y-2 rounded-lg border border-amber-200 bg-white p-3">
                        <p className="font-bold">
                           {new Intl.NumberFormat('es-DO', { style: 'currency', currency: attempt.currencyCode }).format(attempt.amount)}
                           {' · '}{new Date(attempt.createdAt).toLocaleString('es-DO')}
                        </p>
                        <p className="break-all text-xs text-gray-600">Transacción {attempt.transactionId}</p>
                        <button onClick={() => { void releaseUnchargedIngenico(attempt.checkoutId); }} disabled={busy !== null}
                           className="rounded-lg bg-amber-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-40">
                           Registrar sin cobro
                        </button>
                     </div>
                  ))}
               </section>
            )}
            {snapshot?.attemptAuthority === 'V1_OFFLINE_LEASE' && /RECONCILIATION_REQUIRED/.test(snapshot.paymentIntents) && (
               <button onClick={() => { void releaseUnchargedIngenico(); }} disabled={busy !== null}
                  className="mt-3 rounded-lg bg-amber-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-40">
                  Registrar Ingenico sin cobro
               </button>
            )}
            {releaseOffered && (
               <div className="mt-3 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3">
                  <p className="text-xs font-bold leading-relaxed text-rose-900">El ERP no puede confirmar ni retirar el intento (servicio deshabilitado). Si verificaste que no hay comprobante, un supervisor puede liberar la caja; queda registrado con su nombre.</p>
                  <button onClick={() => { void releaseWithoutErp(); }} disabled={busy !== null} className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-rose-700 px-4 py-3 text-sm font-black text-white disabled:opacity-40">{busy === 'release' ? <Loader2 size={16} className="animate-spin" /> : <ShieldAlert size={16} />} Liberar con autorización</button>
               </div>
            )}

            <div className="mt-4 grid gap-2 sm:grid-cols-3">
               <button onClick={() => { void renewSession(); }} disabled={busy !== null} className="flex items-center justify-center gap-2 rounded-xl bg-slate-700 px-4 py-3 text-sm font-black text-white disabled:opacity-40">{busy === 'session' ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />} Renovar sesión</button>
               <button onClick={() => { void prepare(); }} disabled={busy !== null} className="flex items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-3 text-sm font-black text-white disabled:opacity-40">{busy === 'prepare' ? <Loader2 size={16} className="animate-spin" /> : <ShieldCheck size={16} />} Renovar reserva fiscal</button>
               <button onClick={() => { void release(); }} disabled={busy !== null} className="flex items-center justify-center gap-2 rounded-xl bg-rose-600 px-4 py-3 text-sm font-black text-white disabled:opacity-40">{busy === 'release' ? <Loader2 size={16} className="animate-spin" /> : <Eraser size={16} />} Cerrar intento pendiente</button>
            </div>
            <p className="mt-3 flex items-start gap-2 rounded-xl border border-gray-200 bg-white px-4 py-3 text-[11px] font-medium leading-relaxed text-gray-500">
               <ShieldAlert size={14} className="mt-0.5 shrink-0 text-gray-400" />
               «Cerrar intento pendiente» verifica si el intento dejó efectos. En esta caja, un supervisor puede confirmar que no se recibió el pago para cerrar una reserva local. Los demás intentos con posible cobro requieren conciliación. Este botón conserva el historial fiscal.
            </p>
         </div>
      </div>
   );
}
