import { measureSettingsReturnQa } from '../../settingsReturnQaTrace';
import {verifyReturnStatus} from '../fiscal/FiscalReturnStatus';
import {assertOfflineFiscalPaymentReceipts} from './OfflineFiscalPaymentAuthority';
import {OFFLINE_FISCAL_ALLOCATION_SCHEMA,saveAllocation,readAllocation,prepareAllocationCheckout,assertAllocationCheckout,consumeAllocationNumber,assertNoPendingAllocationTable,assertCommittedAllocationReceipt,allocationAvailability,allocationCommitPreconditions} from './OfflineFiscalAllocationStore';
import {OFFLINE_FISCAL_LEASE_SCHEMA,OFFLINE_FISCAL_ABANDON_SCHEMA,saveOfflineLeasePage,readOfflineLease,advanceOfflineLeaseClock,offlineSaleDate} from './OfflineFiscalLeaseStore';
import {offlineFiscalAuthorityFromConfig,offlineFiscalBindingCompatible} from '../fiscal/OfflineFiscalLeaseContext';
import {validateTableFiscalSaleContext,offlineFiscalRecordIdentityMatches} from '../fiscal/OfflineFiscalLease';
import {FISCAL_RETIREMENT_IDENTITY_SCHEMA,readRetirement,beginRetirement,completeRetirement,closeUnbornRetirement,assertNotRetired,assertRetirementHasNoEffects} from './FiscalWorkflowRetirementStore';
import type {FiscalRetirementProof,FiscalRetirementReceipt} from '../fiscal/FiscalWorkflowV2Types';
import {matchesPreparedRecovery,hasPreparedSalePermit} from '../fiscal/FiscalWorkflowCheckoutRecovery';
import {fiscalWorkflowScopeKey} from '../fiscal/FiscalWorkflowV2Types';
import {createUuid} from '../../utils/uuid';
import {financialIdentity} from './LargeMasterSyncV3FinancialRetention';
import type {PaymentEntry,Transaction} from '../../types';
import type {FiscalWorkflowCheckoutV2,FiscalWorkflowPermitV2,FiscalWorkflowStateV2,FiscalWorkflowStore,FiscalWorkflowBirthV2,FiscalWorkflowReserveOptions,IngenicoAlternativeTenders} from '../fiscal/FiscalWorkflowV2Types';
import {ABSOLUTE_FISCAL_RECOVERY_SCHEMA,absoluteFiscalRecoveryCandidate,releaseAbsoluteFiscalAttempt,type AbsoluteFiscalRecoveryCandidate} from './AbsoluteFiscalRecoveryStore';
import type {FiscalWorkflowScope,OfflineFiscalPaymentEvidence} from '../fiscal/FiscalWorkflowV2Types';
import {isRecoverableManualCash} from '../fiscal/OfflineManualCashPayment';
import { assertDeclinedAzulPayment } from './FiscalWorkflowRetirementStore';
import {localTenderSnapshot,sameLocalTenderSnapshot,hasSameLocalCheckoutIdentity} from '../fiscal/LocalOfflinePaymentEvidence';
import {resolvePaymentMethodTypeForRuntime} from '../../utils/creditRules';
import {allowsDefaultPaymentMethods} from '../../utils/erpPaymentMethods';
import {allocationRetirementTable,OFFLINE_ALLOCATION_RETIREMENT_SCHEMA,supportsOfflineCashRetirement,sameRetainedManualCash,isRetiredOfflineMarkerPayment,markerSupervisor,retireOfflineAllocation} from './OfflineFiscalAllocationRetirementStore';
import { PARKED_INGENICO_IDENTITY_SCHEMA, parkIngenicoPayment, listParkedIngenicoPayments, resolveParkedIngenicoWithoutCharge, isParkedIngenicoOperation, isParkedIngenicoPayment, planIngenicoAlternativeSale, bindIngenicoAlternativeSale, assertIngenicoAlternativeMarker, assertIngenicoAlternativeCommit } from './ParkedIngenicoPaymentStore';
type Connection={execute(sql:string,transaction?:boolean):Promise<any>;run(sql:string,params?:any[],transaction?:boolean):Promise<any>;query(sql:string,params?:any[]):Promise<{values?:any[]}>};
export const FISCAL_WORKFLOW_V2_SCHEMA=`
CREATE TABLE IF NOT EXISTS pos_fiscal_permits_v2(permit_id TEXT PRIMARY KEY,transaction_id TEXT NOT NULL UNIQUE,scope_key TEXT NOT NULL,permit_json TEXT NOT NULL,expires_at TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('AVAILABLE','RESERVED','CONSUMED')),checkout_id TEXT UNIQUE);
CREATE INDEX IF NOT EXISTS pos_fiscal_permits_pool_v2 ON pos_fiscal_permits_v2(scope_key,state,expires_at);
CREATE TABLE IF NOT EXISTS pos_fiscal_checkouts_v2(checkout_id TEXT PRIMARY KEY,transaction_id TEXT NOT NULL UNIQUE,scope_key TEXT NOT NULL,cart_identity TEXT NOT NULL,permit_id TEXT UNIQUE,checkout_json TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('PREPARED','EFFECT_POSSIBLE','COMMITTED','ACKNOWLEDGED')));
CREATE TABLE IF NOT EXISTS pos_fiscal_checkout_current_v2(scope_key TEXT PRIMARY KEY,checkout_id TEXT NOT NULL REFERENCES pos_fiscal_checkouts_v2(checkout_id));
CREATE TABLE IF NOT EXISTS pos_fiscal_watch_v2(transaction_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pos_fiscal_watch_scope_v2 ON pos_fiscal_watch_v2(scope_key,transaction_id);
CREATE TABLE IF NOT EXISTS pos_fiscal_refill_v2(scope_key TEXT PRIMARY KEY,operation_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pos_fiscal_state_v2(transaction_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,source_identity TEXT NOT NULL,source_original TEXT NOT NULL,state_json TEXT NOT NULL,version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pos_fiscal_attempt_releases_v1(checkout_id TEXT PRIMARY KEY,transaction_id TEXT NOT NULL UNIQUE,permit_id TEXT NOT NULL,scope_key TEXT NOT NULL,operation_id TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('PREPARED','EFFECT_POSSIBLE')),actor TEXT NOT NULL,created_at TEXT NOT NULL,reason TEXT NOT NULL CHECK(reason='ERP_RETIREMENT_UNAVAILABLE'));
CREATE TRIGGER IF NOT EXISTS pos_fiscal_attempt_release_immutable_v1 BEFORE UPDATE ON pos_fiscal_attempt_releases_v1 BEGIN SELECT RAISE(ABORT,'FISCAL_ATTEMPT_RELEASE_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_fiscal_attempt_release_delete_v1 BEFORE DELETE ON pos_fiscal_attempt_releases_v1 BEGIN SELECT RAISE(ABORT,'FISCAL_ATTEMPT_RELEASE_IMMUTABLE');END;
CREATE INDEX IF NOT EXISTS pos_fiscal_state_candidates_v2 ON pos_fiscal_state_v2(scope_key,transaction_id);
CREATE TRIGGER IF NOT EXISTS pos_fiscal_permit_identity_v2 BEFORE UPDATE ON pos_fiscal_permits_v2 WHEN OLD.permit_id IS NOT NEW.permit_id OR OLD.transaction_id IS NOT NEW.transaction_id OR OLD.scope_key IS NOT NEW.scope_key OR OLD.permit_json IS NOT NEW.permit_json OR OLD.expires_at IS NOT NEW.expires_at OR OLD.state='CONSUMED' AND NEW.state<>'CONSUMED' OR OLD.checkout_id IS NOT NULL AND OLD.checkout_id IS NOT NEW.checkout_id BEGIN SELECT RAISE(ABORT,'FISCAL_WORKFLOW_PERMIT_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_fiscal_checkout_identity_v2 BEFORE UPDATE ON pos_fiscal_checkouts_v2 WHEN OLD.checkout_id IS NOT NEW.checkout_id OR OLD.transaction_id IS NOT NEW.transaction_id OR OLD.scope_key IS NOT NEW.scope_key OR OLD.cart_identity IS NOT NEW.cart_identity OR OLD.permit_id IS NOT NEW.permit_id OR OLD.phase IN ('COMMITTED','ACKNOWLEDGED') AND NEW.phase NOT IN ('COMMITTED','ACKNOWLEDGED') BEGIN SELECT RAISE(ABORT,'FISCAL_WORKFLOW_CHECKOUT_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_fiscal_permit_delete_v2 BEFORE DELETE ON pos_fiscal_permits_v2 BEGIN SELECT RAISE(ABORT,'FISCAL_WORKFLOW_DURABLE_IDENTITY');END;
CREATE TRIGGER IF NOT EXISTS pos_fiscal_checkout_delete_v2 BEFORE DELETE ON pos_fiscal_checkouts_v2 BEGIN SELECT RAISE(ABORT,'FISCAL_WORKFLOW_DURABLE_IDENTITY');END;
CREATE TRIGGER IF NOT EXISTS pos_fiscal_state_delete_v2 BEFORE DELETE ON pos_fiscal_state_v2 BEGIN SELECT RAISE(ABORT,'FISCAL_WORKFLOW_DURABLE_IDENTITY');END;
DROP TRIGGER IF EXISTS pos_fiscal_state_identity_v2;
CREATE TRIGGER pos_fiscal_state_identity_v2 BEFORE UPDATE ON pos_fiscal_state_v2 WHEN OLD.transaction_id IS NOT NEW.transaction_id OR OLD.scope_key IS NOT NEW.scope_key OR OLD.source_identity IS NOT NEW.source_identity OR OLD.source_original IS NOT NEW.source_original OR NEW.version<OLD.version OR NEW.version=OLD.version AND NOT (json_extract(OLD.state_json,'$.sourceKind')='RETURN_SOURCE_V1' AND json_extract(OLD.state_json,'$.mode')='PREPARED' AND json_extract(NEW.state_json,'$.sourceKind')='RETURN_SOURCE_V1' AND json_extract(NEW.state_json,'$.mode')='WORKFLOW') BEGIN SELECT RAISE(ABORT,'FISCAL_WORKFLOW_SIDECAR_CAS');END;`+FISCAL_RETIREMENT_IDENTITY_SCHEMA+OFFLINE_FISCAL_LEASE_SCHEMA+OFFLINE_FISCAL_ABANDON_SCHEMA+ABSOLUTE_FISCAL_RECOVERY_SCHEMA+OFFLINE_ALLOCATION_RETIREMENT_SCHEMA+OFFLINE_FISCAL_ALLOCATION_SCHEMA+PARKED_INGENICO_IDENTITY_SCHEMA;
const fail=():never=>{throw Error('FISCAL_WORKFLOW_NATIVE_CONFLICT');};
const one=(r:{values?:any[]})=>r.values?.[0];
const parseJson=(value:unknown):any=>{try{return value===undefined||value===null?null:JSON.parse(String(value));}catch{return null;}};
export class NativeFiscalWorkflowV2Store implements FiscalWorkflowStore {
 constructor(private readonly connection:()=>Connection,private readonly lock:<T>(operation:()=>Promise<T>)=>Promise<T>,private readonly absoluteRecoveryTestPublicKey?:JsonWebKey){}
 private async transaction<T>(work:(sql:Connection)=>Promise<T>, traceAllocation = false):Promise<T>{
  return this.lock(() => {
   const execute = async () => {
    const sql = this.connection();
    await sql.execute('BEGIN IMMEDIATE;', false);
    try {
     const result = await work(sql);
     await sql.execute('COMMIT;', false);
     return result;
    } catch (error) {
     await sql.execute('ROLLBACK;', false).catch(() => undefined);
     throw error;
    }
   };
   return traceAllocation ? measureSettingsReturnQa('fiscal.allocationExecution', execute) : execute();
  });
 }
 async refillOperation(scopeKey:string):Promise<string>{return this.transaction(async sql=>{let row=one(await sql.query('SELECT operation_id FROM pos_fiscal_refill_v2 WHERE scope_key=?',[scopeKey]));if(!row){row={operation_id:createUuid()};await sql.run('INSERT INTO pos_fiscal_refill_v2(scope_key,operation_id)VALUES(?,?)',[scopeKey,row.operation_id],false);}return row.operation_id;});}
 /** The ERP rejects a reused operation id after a lease rotation; rotate it once instead of looping 409s. */
 async rotateRefillOperation(scopeKey:string):Promise<string>{return this.transaction(async sql=>{await sql.run('DELETE FROM pos_fiscal_refill_v2 WHERE scope_key=?',[scopeKey],false);const operation_id=createUuid();await sql.run('INSERT INTO pos_fiscal_refill_v2(scope_key,operation_id)VALUES(?,?)',[scopeKey,operation_id],false);return operation_id;});}
 async savePermits(scopeKey:string,operationId:string,permits:FiscalWorkflowPermitV2[]):Promise<void>{await this.transaction(async sql=>{const operation=one(await sql.query('SELECT operation_id FROM pos_fiscal_refill_v2 WHERE scope_key=?',[scopeKey]));if(operation?.operation_id!==operationId)fail();if(permits.length>16)fail();for(const permit of permits){const encoded=JSON.stringify(permit);const old=one(await sql.query('SELECT permit_json FROM pos_fiscal_permits_v2 WHERE permit_id=?',[permit.permitId]));if(old){const previous=JSON.parse(old.permit_json);if(JSON.stringify({...previous,state:undefined})!==JSON.stringify({...permit,state:undefined}))fail();continue;}if(permit.state&&permit.state!=='PERMIT')continue;await sql.run("INSERT INTO pos_fiscal_permits_v2(permit_id,transaction_id,scope_key,permit_json,expires_at,state)VALUES(?,?,?,?,?,'AVAILABLE')",[permit.permitId,permit.transactionId,fiscalWorkflowScopeKey(permit.scope),encoded,permit.expiresAt],false);}await sql.run('DELETE FROM pos_fiscal_refill_v2 WHERE scope_key=? AND operation_id=?',[scopeKey,operationId],false);});}
 async checkoutForTable(scopeKey:string,accountId:string,tableId:string):Promise<FiscalWorkflowCheckoutV2|null>{return this.lock(async()=>{
  const row=(await this.connection().query("SELECT c.checkout_json FROM pos_fiscal_checkouts_v2 c JOIN documents s ON s.collection_name='v3TicketSettlements' AND s.doc_id=? AND json_extract(s.data,'$.transactionId')=c.transaction_id WHERE c.scope_key=? AND c.phase IN ('COMMITTED','ACKNOWLEDGED')",[accountId,scopeKey])).values?.[0];
  const checkout=row?JSON.parse(row.checkout_json) as FiscalWorkflowCheckoutV2:null;if(checkout?.allocation)await assertCommittedAllocationReceipt(this.connection(),checkout);
  return (checkout?.permit?.leaseId||checkout?.allocation)&&checkout.fiscalSaleContext?.accountId===accountId&&checkout.fiscalSaleContext.tableId===tableId?checkout:null;
 });}
 async abandonedOfflineOperation(scopeKey:string,operationId:string):Promise<FiscalWorkflowCheckoutV2|null>{return this.lock(async()=>{const row=(await this.connection().query('SELECT a.original_identity,c.checkout_json FROM pos_offline_fiscal_abandoned_v1 a JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=a.checkout_id WHERE a.scope_key=? AND a.operation_id=?',[scopeKey,operationId])).values?.[0];if(!row)return null;if(row.original_identity!==row.checkout_json)throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');const expected=JSON.parse(row.original_identity) as FiscalWorkflowCheckoutV2;
 // A released attempt is "dead" whether it was released before or after a payment was marked
 // possible: the caller only needs to know that this operation id must not be reused. Requiring
 // PREPARED here broke the paid offline release (allowOfflineEffect), which abandons EFFECT_POSSIBLE.
 if(expected.scopeKey!==scopeKey||expected.operationId!==operationId)throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');if(!expected.permit?.leaseId)return null;return expected;});}
 async abandonOfflinePrepared(expected:FiscalWorkflowCheckoutV2):Promise<void>{await this.transaction(async sql=>{
  const proof=(await sql.query('SELECT original_identity FROM pos_offline_fiscal_abandoned_v1 WHERE checkout_id=?',[expected.checkoutId])).values?.[0];if(proof){if(proof.original_identity!==JSON.stringify(expected))throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');return;}
  const row=(await sql.query('SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id AND c.scope_key=p.scope_key WHERE p.scope_key=? AND p.checkout_id=?',[expected.scopeKey,expected.checkoutId])).values?.[0];
  if(!row||row.checkout_json!==JSON.stringify(expected)||!expected.permit?.leaseId||expected.phase!=='PREPARED'||!Array.isArray(expected.paymentIds)||expected.paymentIds.length)throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');
  const permit=(await sql.query('SELECT * FROM pos_fiscal_permits_v2 WHERE permit_id=?',[expected.permit.permitId])).values?.[0];
  if(!permit||permit.state!=='RESERVED'||permit.checkout_id!==expected.checkoutId||permit.transaction_id!==expected.transactionId||permit.scope_key!==expected.scopeKey||permit.permit_json!==JSON.stringify(expected.permit))throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');
  await assertRetirementHasNoEffects(sql,{transactionId:expected.transactionId,checkoutId:expected.checkoutId,permitId:expected.permit.permitId},{targetedQueues:true});
  await sql.run("INSERT INTO pos_offline_fiscal_abandoned_v1(checkout_id,transaction_id,permit_id,scope_key,operation_id,original_identity,created_at,reason)VALUES(?,?,?,?,?,?,?,'PREPARED_WITHOUT_EFFECTS')",[expected.checkoutId,expected.transactionId,expected.permit.permitId,expected.scopeKey,expected.operationId,row.checkout_json,new Date().toISOString()],false);
  await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?',[expected.scopeKey,expected.checkoutId],false);
 });}
 /** Releases a PREPARED attempt that never acquired effects, whatever its permit kind.
  * It is the online-permit counterpart of abandonOfflinePrepared: same immutable proof table,
  * same no-effects assertions, and the same durable fence for the retired identity. */
 /** Supervised escape hatch for a box the ERP cannot reconcile: the retirement service is
  * unavailable (503 FISCAL_WORKFLOW_DISABLED) and the attempt provably has no effects here.
  * It only frees the current pointer and leaves an immutable audit row; the permit and the
  * checkout stay fenced, so the same identity can never be reused. */
 async releaseAttemptWithoutErp(expected:FiscalWorkflowCheckoutV2,actor:string,options:{releasedPayments?:string[]}={}):Promise<void>{await this.transaction(async sql=>{
  const row=(await sql.query('SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id AND c.scope_key=p.scope_key WHERE p.scope_key=? AND p.checkout_id=?',[expected.scopeKey,expected.checkoutId])).values?.[0];
  if(!row||row.checkout_json!==JSON.stringify(expected))throw Error('FISCAL_ATTEMPT_RELEASE_NOT_SAFE: CURRENT_CHECKOUT_MISMATCH');
  if(!expected.permit?.permitId)throw Error('FISCAL_ATTEMPT_RELEASE_NOT_SAFE: MISSING_PERMIT');
  if(!['PREPARED','EFFECT_POSSIBLE'].includes(expected.phase))throw Error('FISCAL_ATTEMPT_RELEASE_NOT_SAFE: PHASE_NOT_RELEASABLE');
  if(!expected.operationId||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(expected.operationId))throw Error('FISCAL_ATTEMPT_RELEASE_NOT_SAFE: INVALID_OPERATION_ID');
  await assertRetirementHasNoEffects(sql,{transactionId:expected.transactionId,checkoutId:expected.checkoutId,permitId:expected.permit.permitId},{targetedQueues:true,releasedPayments:options.releasedPayments});
  if(actor.length<2||actor.length>120)throw Error('FISCAL_ATTEMPT_RELEASE_NOT_SAFE: INVALID_SUPERVISOR');
  await sql.run("INSERT INTO pos_fiscal_attempt_releases_v1(checkout_id,transaction_id,permit_id,scope_key,operation_id,phase,actor,created_at,reason)VALUES(?,?,?,?,?,?,?,?,'ERP_RETIREMENT_UNAVAILABLE')",[expected.checkoutId,expected.transactionId,expected.permit.permitId,expected.scopeKey,expected.operationId,expected.phase,actor,new Date().toISOString()],false);
  await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?',[expected.scopeKey,expected.checkoutId],false);
  if(Number((await sql.query('SELECT changes() count')).values?.[0]?.count)!==1)throw Error('FISCAL_ATTEMPT_RELEASE_NOT_SAFE: CURRENT_CHECKOUT_DELETE_MISMATCH');
 });}
 async isRetiredOfflineMarkerPayment(paymentId:string){
  return this.lock(async()=>{
   const sql=this.connection();
   if(await isRetiredOfflineMarkerPayment(sql,paymentId))return true;
   // Retain the local proof across an app restart before the UI rotates the payment namespace.
   return Boolean((await sql.query(`SELECT 1 FROM payment_intents_v2 i
    WHERE i.idempotency_key=? AND i.payment_id=? AND i.status='DECLINED'
     AND i.provider IN ('AZUL','INGENICO_AZUL_WEBAPI')
     AND (EXISTS(SELECT 1 FROM pos_offline_fiscal_abandoned_v1 a WHERE a.transaction_id=i.transaction_id)
       OR EXISTS(SELECT 1 FROM ${allocationRetirementTable} a WHERE a.transaction_id=i.transaction_id)) LIMIT 1`,
    [`pos-payment:${paymentId}`,paymentId])).values?.length);
  });
 }
 async retireOfflineAllocation(expected:FiscalWorkflowCheckoutV2,approval?:import('../fiscal/FiscalWorkflowV2Types').OfflineAllocationRetirementApproval,declinedAzulPaymentId?:string){
  return this.transaction(sql=>retireOfflineAllocation(sql,expected,approval,declinedAzulPaymentId));
 }
 async readAbsoluteRecoveryCandidate(scope:FiscalWorkflowScope):Promise<AbsoluteFiscalRecoveryCandidate|null>{
  return absoluteFiscalRecoveryCandidate(await this.currentCheckout(fiscalWorkflowScopeKey(scope)),scope);
 }
 async parkIngenicoPayment(scopeKey:string,expected?:FiscalWorkflowCheckoutV2,paymentId?:string){
  return this.transaction(sql=>parkIngenicoPayment(sql,scopeKey,expected,paymentId));
 }
 async parkedIngenicoPayments(scopeKey:string){
  return this.lock(()=>listParkedIngenicoPayments(this.connection(),scopeKey));
 }
 async resolveParkedIngenicoWithoutCharge(scopeKey:string,checkoutId:string,approval:import('../fiscal/FiscalWorkflowV2Types').OfflineMarkerSupervisorApproval){
  return this.transaction(sql=>resolveParkedIngenicoWithoutCharge(sql,scopeKey,checkoutId,approval));
 }
 async isParkedIngenicoOperation(scopeKey:string,operationId:string){
  return this.lock(()=>isParkedIngenicoOperation(this.connection(),scopeKey,operationId));
 }
 async isParkedIngenicoPayment(paymentId:string){
  return this.lock(()=>isParkedIngenicoPayment(this.connection(),paymentId));
 }
 async reserveIngenicoAlternativeCheckout(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,heldCheckoutId:string,cartIdentity:string,operationId:string,payments:readonly PaymentEntry[]){
  return this.transaction(async sql=>{
   const scopeKey=fiscalWorkflowScopeKey(authority.scope);
   const plan=await planIngenicoAlternativeSale(sql,scopeKey,heldCheckoutId,cartIdentity,operationId,payments);
   if('existing' in plan)return plan.existing;
   const lease=await readOfflineLease(sql,authority);
   if(!lease)throw Error('OFFLINE_FISCAL_LEASE_REQUIRED');
   const checkout=await reserveFiscalWorkflowCheckoutInTransaction(sql,scopeKey,cartIdentity,undefined,operationId,
    {requirePermit:true,authorityHash:lease.authorityHash,offline:{authority,leaseId:lease.leaseId}},plan.tender);
   if(checkout.ingenicoAlternative?.heldCheckoutId!==heldCheckoutId)fail();
   return checkout;
  });
 }
 async releaseAbsoluteRecovery(scope:FiscalWorkflowScope,expected:AbsoluteFiscalRecoveryCandidate,observedNcf:string,confirmation:string,actor:string){
  return this.transaction(sql=>releaseAbsoluteFiscalAttempt(sql,scope,expected,observedNcf,confirmation,actor,this.absoluteRecoveryTestPublicKey));
 }
 async abandonPreparedWithoutEffects(expected:FiscalWorkflowCheckoutV2,options:{allowOfflineEffect?:boolean;declinedAzulPaymentId?:string;ingenicoApproval?:import('../fiscal/FiscalWorkflowV2Types').OfflineMarkerSupervisorApproval}={}):Promise<void>{await this.transaction(async sql=>{
  const proof=(await sql.query('SELECT original_identity FROM pos_offline_fiscal_abandoned_v1 WHERE checkout_id=?',[expected.checkoutId])).values?.[0];if(proof){if(proof.original_identity!==JSON.stringify(expected))throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');return;}
  const row=(await sql.query('SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id AND c.scope_key=p.scope_key WHERE p.scope_key=? AND p.checkout_id=?',[expected.scopeKey,expected.checkoutId])).values?.[0];
  // An offline-lease attempt never leaves this device: its number is only consumed by the local
  // financial commit, so a payment marked as possible without local effects is still discardable.
  const offlineEffect=options.allowOfflineEffect===true&&expected.phase==='EFFECT_POSSIBLE'&&Boolean(expected.permit?.leaseId);
  if(!row||row.checkout_json!==JSON.stringify(expected)||!expected.permit?.permitId||(expected.phase!=='PREPARED'&&!offlineEffect)||!Array.isArray(expected.paymentIds)||(expected.paymentIds.length&&!offlineEffect))throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');
  if(options.ingenicoApproval){
   const paymentId=options.declinedAzulPaymentId;
   if(!offlineEffect||!paymentId||expected.paymentIds.length!==1||expected.paymentIds[0]!==paymentId
    ||expected.manualCashPayment||expected.localTenderDraft||expected.localConfirmedPayments||expected.fiscalSaleContext)
    throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');
   const {userId}=await markerSupervisor(sql,options.ingenicoApproval);
   await sql.run(`UPDATE payment_intents_v2 SET status='DECLINED', response_code='SUPERVISOR_NO_CHARGE',
     last_error=last_error || ' | Confirmado sin cobro por ' || ?, updated_at=?
     WHERE transaction_id=? AND payment_id=? AND provider='INGENICO_AZUL_WEBAPI'
       AND status='RECONCILIATION_REQUIRED' AND last_error='Ingenico respondió HTTP 500.'
       AND coalesce(authorization_code,'')='' AND coalesce(provider_reference,'')=''
       AND (SELECT count(*) FROM payment_intents_v2 WHERE transaction_id=?)=1`,
    [userId,new Date().toISOString(),expected.transactionId,paymentId,expected.transactionId],false);
   if(Number((await sql.query('SELECT changes() n')).values?.[0]?.n)!==1)throw Error('INGENICO_NO_CHARGE_NOT_ELIGIBLE');
  }
  if(options.declinedAzulPaymentId){
   if(!offlineEffect)throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');
   await assertDeclinedAzulPayment(sql,expected,options.declinedAzulPaymentId);
  }
  const permit=(await sql.query('SELECT * FROM pos_fiscal_permits_v2 WHERE permit_id=?',[expected.permit.permitId])).values?.[0];
  if(!permit||permit.state!=='RESERVED'||permit.checkout_id!==expected.checkoutId||permit.transaction_id!==expected.transactionId||permit.scope_key!==expected.scopeKey||permit.permit_json!==JSON.stringify(expected.permit))throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE');
  await assertRetirementHasNoEffects(sql,{transactionId:expected.transactionId,checkoutId:expected.checkoutId,permitId:expected.permit.permitId},{targetedQueues:true,releasedPayments:options.declinedAzulPaymentId?[options.declinedAzulPaymentId]:undefined});
  await sql.run("INSERT INTO pos_offline_fiscal_abandoned_v1(checkout_id,transaction_id,permit_id,scope_key,operation_id,original_identity,created_at,reason)VALUES(?,?,?,?,?,?,?,'PREPARED_WITHOUT_EFFECTS')",[expected.checkoutId,expected.transactionId,expected.permit.permitId,expected.scopeKey,expected.operationId,row.checkout_json,new Date().toISOString()],false);
  await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?',[expected.scopeKey,expected.checkoutId],false);
 });}
 async saveAllocation(value:import('../fiscal/OfflineFiscalAllocation').OfflineFiscalAllocation,authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,serverTime:string){await this.transaction(sql=>saveAllocation(sql,value,authority,serverTime));}
 async offlineAllocation(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,id?:string,recovery=false){return this.transaction(sql=>readAllocation(sql,authority,id,recovery));}
 async reserveAllocationCheckout(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,cartIdentity:string,operationId:string,context?:import('../fiscal/OfflineFiscalLease').TableFiscalSaleContext){return this.transaction(sql=>prepareAllocationCheckout(sql,authority,cartIdentity,operationId,context));}
 async allocationAvailability(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,type?:string){
  return measureSettingsReturnQa('fiscal.allocationQueued', () => this.transaction(sql=>allocationAvailability(sql,authority,type), true));
 }
 async allocationCommitPreconditions(checkout:FiscalWorkflowCheckoutV2){return this.transaction(sql=>allocationCommitPreconditions(sql,checkout));}
 /** Draft read: validates the grant without touching the clock (diagnostics/readiness/COBRAR use it). */
 async allocationDraft(checkout:FiscalWorkflowCheckoutV2){return this.transaction(async sql=>{const proof=await assertAllocationCheckout(sql,checkout,checkout.phase==='EFFECT_POSSIBLE',false);return {ncf:checkout.allocation!.ncf,fiscalIssuance:checkout.allocationIssuance!,fiscalEnvironment:proof.authority.environment,fiscalTimeMs:proof.now};});}
 async saveOfflineLeasePage(lease:import('../fiscal/OfflineFiscalLease').OfflineFiscalLease,permits:FiscalWorkflowPermitV2[],authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,serverTime:string):Promise<void>{await this.transaction(sql=>saveOfflineLeasePage(sql,lease,permits,authority,serverTime));}
 /** Pure read: never advances the lease clock. Checkout/commit paths advance it explicitly. */
 async offlineLease(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority,allowExpired=false,leaseId?:string){return this.lock(()=>readOfflineLease(this.connection(),authority,leaseId,allowExpired));}
 /** True when a stored checkout hash matches the current identity hash, or when the local reserve was
  * downloaded by an older build under the same fiscal identity (legacy hash includes token + sync base).*/
 async offlineBindingCompatible(storedHash:unknown,authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority):Promise<boolean>{return this.lock(async()=>{
  if(typeof storedHash!=='string'||!storedHash)return false;if(storedHash===authority.bindingHash)return true;
  const sql=this.connection(),key=fiscalWorkflowScopeKey(authority.scope);
  const leases=(await sql.query('SELECT lease_json,binding_hash FROM pos_offline_fiscal_leases_v1 WHERE scope_key=? AND revoked=0',[key])).values||[];
  if(leases.some(row=>row.binding_hash!==authority.bindingHash&&offlineFiscalRecordIdentityMatches(authority,parseJson(row.lease_json))))return true;
  const grants=(await sql.query('SELECT authority_json,binding_hash FROM pos_offline_fiscal_allocations_v2 WHERE scope_key=? AND revoked=0',[key])).values||[];
  return grants.some(row=>row.binding_hash!==authority.bindingHash&&offlineFiscalRecordIdentityMatches(authority,parseJson(row.authority_json)));
 });}
 /** Support-only view of the stored binding hashes; read-only and never exposes secrets. */
 async offlineReserveBindingHashes(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority):Promise<{lease:string|null;allocation:string|null}>{return this.lock(async()=>{
  const sql=this.connection(),key=fiscalWorkflowScopeKey(authority.scope);
  const lease=one(await sql.query('SELECT binding_hash FROM pos_offline_fiscal_leases_v1 WHERE scope_key=? AND revoked=0 ORDER BY rowid DESC LIMIT 1',[key]));
  const allocation=one(await sql.query('SELECT binding_hash FROM pos_offline_fiscal_allocations_v2 WHERE scope_key=? AND revoked=0 ORDER BY rowid DESC LIMIT 1',[key]));
  return {lease:lease?.binding_hash||null,allocation:allocation?.binding_hash||null};
 });}
 async offlineLeaseReason(authority:import('../fiscal/OfflineFiscalLease').OfflineFiscalLocalAuthority){return this.lock(async()=>{
  const rows=(await this.connection().query('SELECT * FROM pos_offline_fiscal_leases_v1 WHERE scope_key=? ORDER BY rowid DESC',[fiscalWorkflowScopeKey(authority.scope)])).values||[];
  const identity=rows.map(row=>({row,lease:parseJson(row.lease_json)})).filter(entry=>offlineFiscalRecordIdentityMatches(authority,entry.lease));
  if(!identity.length)return rows.length?'AUTHORITY_CHANGED':'MISSING_AUTHORIZATION';
  const current=identity.find(entry=>!entry.row.revoked);
  if(!current)return 'AUTHORITY_REVOKED';
  return Date.now()+current.row.server_offset_ms>=Date.parse(current.lease.validUntil)?'EXPIRED_V1':'MISSING_AUTHORIZATION';
 });}
 async offlineLeasePermitCount(leaseId:string,availableOnly=false){return this.lock(async()=>Number((await this.connection().query("SELECT count(*) n FROM pos_fiscal_permits_v2 WHERE json_extract(permit_json,'$.leaseId')=? AND (?=0 OR state='AVAILABLE')",[leaseId,availableOnly?1:0])).values?.[0]?.n||0));}
 async revokeAllocations(scopeKey:string){await this.transaction(async sql=>{await sql.run("UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE scope_key=? OR ?='*'",[scopeKey,scopeKey],false);});}
 async revokeOfflineLeases(scopeKey:string){await this.transaction(async sql=>{await sql.run("UPDATE pos_offline_fiscal_leases_v1 SET revoked=1 WHERE scope_key=? OR ?='*'",[scopeKey,scopeKey],false);});}
 async reserveCheckout(scopeKey:string,cartIdentity:string,selection?:{operationKind:'RETURN'|'VOID';originalReference:NonNullable<FiscalWorkflowPermitV2['originalReference']>},operationId?:string,options?:FiscalWorkflowReserveOptions):Promise<FiscalWorkflowCheckoutV2>{return this.transaction(sql=>reserveFiscalWorkflowCheckoutInTransaction(sql,scopeKey,cartIdentity,selection,operationId,options));}
 /** Stage the exact tender terms before the cashier can confirm receipt. */
 async stageLocalPaymentConfirmation(expected:FiscalWorkflowCheckoutV2,payments:readonly PaymentEntry[]):Promise<void>{
  await this.writeLocalPaymentConfirmation(expected,payments,false);
 }
 /** One native transaction promotes the entire staged snapshot or leaves it awaiting confirmation. */
 async markLocalPaymentsPossible(expected:FiscalWorkflowCheckoutV2,payments:readonly PaymentEntry[]):Promise<void>{
  await this.writeLocalPaymentConfirmation(expected,payments,true);
 }
 private async writeLocalPaymentConfirmation(expected:FiscalWorkflowCheckoutV2,payments:readonly PaymentEntry[],confirm:boolean):Promise<void>{
  const snapshot=localTenderSnapshot(payments);
  if(!snapshot)throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
  const original=JSON.stringify(expected);
  expected=JSON.parse(original) as FiscalWorkflowCheckoutV2;
  await this.transaction(async sql=>{
   const checkoutId=expected.checkoutId;
   await assertNotRetired(sql,checkoutId);
   await assertNotAbandoned(sql,checkoutId);
   const row=one(await sql.query(
    'SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id AND c.scope_key=p.scope_key WHERE p.scope_key=? AND p.checkout_id=?',
    [expected.scopeKey,checkoutId]));
   if(!row)fail();
   const checkout=JSON.parse(row.checkout_json) as FiscalWorkflowCheckoutV2;
   if(!hasSameLocalCheckoutIdentity(expected,checkout)||!supportsOfflineCashRetirement(checkout))fail();
   // Staged local confirmation must remain eligible for the existing audited release if unpaid.
   if(JSON.parse(checkout.cartIdentity).items.some((line: {isReturnLine?:boolean;inventoryPresentation?:unknown;quantity:number})=>
    line.isReturnLine||line.inventoryPresentation||!(Number(line.quantity)>0)))
    throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   if(confirm&&checkout.phase==='EFFECT_POSSIBLE'&&checkout.localConfirmedPayments
    && sameLocalTenderSnapshot(checkout.localConfirmedPayments,snapshot)
    && JSON.stringify(checkout.paymentIds)===JSON.stringify(snapshot.map(payment=>payment.id)))return;
   if(checkout.phase!=='PREPARED'||checkout.paymentIds.length||checkout.manualCashPayment||checkout.localConfirmedPayments
    || row.checkout_json!==original)throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   if(checkout.localTenderDraft){
    if(!sameLocalTenderSnapshot(checkout.localTenderDraft,snapshot))throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
    if(!confirm)return;
   }else if(confirm)throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   for(const payment of snapshot)if(await isRetiredOfflineMarkerPayment(sql,payment.id))throw Error('OFFLINE_FISCAL_ABANDONED');
   const paymentIds=snapshot.map(payment=>payment.id);
   const ids=paymentIds.map(()=>'?').join(',');
   if(one(await sql.query(`SELECT 1 FROM payment_intents_v2 WHERE transaction_id=? OR payment_id IN (${ids}) LIMIT 1`,[checkout.transactionId,...paymentIds]))
    ||one(await sql.query('SELECT 1 FROM pos_dispatch_precharge_v1 WHERE checkout_id=? OR transaction_id=? LIMIT 1',[checkoutId,checkout.transactionId]))
    ||one(await sql.query('SELECT 1 FROM pos_tracking_operations_v1 WHERE checkout_id=? OR transaction_id=? LIMIT 1',[checkoutId,checkout.transactionId])))
    throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   const proof=await assertAllocationCheckout(sql,checkout,false,true);
   const config=proof.planned.config;
   const enabledMethods=(config.paymentMethods||[]).filter(method=>method.isEnabled);
   for(const payment of snapshot){
    const method=enabledMethods.find(candidate=>candidate.id===payment.methodId);
    const useDefault=enabledMethods.length===0&&allowsDefaultPaymentMethods(config)
     && ['CASH','CARD','QR'].includes(payment.method)&&payment.methodId===payment.method;
    if(!useDefault&&(!method||method.integrationMode==='INTEGRATED'||method.integrationId
     ||method.integration&&method.integration!=='NONE'
     ||resolvePaymentMethodTypeForRuntime(method.type,method.name,method.id)!==payment.method))
     throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   }
   if(!confirm){
    checkout.localTenderDraft=snapshot;
    await sql.run("UPDATE pos_fiscal_checkouts_v2 SET checkout_json=? WHERE checkout_id=? AND phase='PREPARED' AND checkout_json=?",
     [JSON.stringify(checkout),checkoutId,original],false);
    if(Number(one(await sql.query('SELECT changes() AS n'))?.n)!==1)fail();
    return;
   }
   delete checkout.localTenderDraft;
   const saleDate=new Date(proof.now).toISOString();
   checkout.offlineEffectAt=saleDate;
   checkout.offlineSaleDate=saleDate;
   checkout.localConfirmedPayments=snapshot;
   if(snapshot.length===1&&isRecoverableManualCash(snapshot[0]))checkout.manualCashPayment=snapshot[0];
   checkout.phase='EFFECT_POSSIBLE';
   checkout.paymentIds=paymentIds;
   await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='EFFECT_POSSIBLE' WHERE checkout_id=? AND state='PREPARED'",[checkoutId],false);
   if(Number(one(await sql.query('SELECT changes() AS n'))?.n)!==1)fail();
   await sql.run("UPDATE pos_fiscal_checkouts_v2 SET phase='EFFECT_POSSIBLE',checkout_json=? WHERE checkout_id=? AND phase='PREPARED' AND checkout_json=?",
    [JSON.stringify(checkout),checkoutId,original],false);
   if(Number(one(await sql.query('SELECT changes() AS n'))?.n)!==1)fail();
  });
 }
 async markPaymentPossible(checkoutId:string,paymentId:string,evidence?:OfflineFiscalPaymentEvidence):Promise<void>{
  await this.transaction(async sql=>{
   await assertNotParkedIngenico(sql,checkoutId);
   await assertNotRetired(sql,checkoutId);
   await assertNotAbandoned(sql,checkoutId);
   if(await isRetiredOfflineMarkerPayment(sql,paymentId))throw Error('OFFLINE_FISCAL_ABANDONED');
   const row=one(await sql.query('SELECT checkout_json FROM pos_fiscal_checkouts_v2 WHERE checkout_id=?',[checkoutId]));
   if(!row)fail();
   const checkout=JSON.parse(row.checkout_json) as FiscalWorkflowCheckoutV2;
   if(!['PREPARED','EFFECT_POSSIBLE'].includes(checkout.phase))fail();
   assertIngenicoAlternativeMarker(checkout,paymentId);
   if(checkout.localConfirmedPayments||checkout.localTenderDraft)throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   if(checkout.allocation){
    const proof=await assertAllocationCheckout(sql,checkout,checkout.phase==='EFFECT_POSSIBLE'&&checkout.paymentIds.includes(paymentId),true);
    checkout.offlineEffectAt=checkout.offlineEffectAt||new Date(proof.now).toISOString();
    checkout.offlineSaleDate=checkout.offlineEffectAt;
    const payment=evidence?.manualCashDop===true?evidence.payment:undefined;
    if(checkout.phase==='PREPARED'&&!checkout.paymentIds.length&&isRecoverableManualCash(payment,paymentId)&&supportsOfflineCashRetirement(checkout)){
     checkout.manualCashPayment=payment;
    }else if(checkout.manualCashPayment&&!sameRetainedManualCash(checkout.manualCashPayment,payment)){
     // Only a retry of exactly the cash that was durably marked can use this checkout.
     throw Error('OFFLINE_FISCAL_MANUAL_CASH_CHANGED');
    }
    await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='EFFECT_POSSIBLE' WHERE checkout_id=? AND state IN('PREPARED','EFFECT_POSSIBLE')",[checkoutId],false);
   }
   if(checkout.permit?.leaseId){
    await assertOfflineCheckoutAuthority(sql,checkout,checkout.phase==='EFFECT_POSSIBLE'&&checkout.paymentIds.includes(paymentId));
    checkout.offlineEffectAt=checkout.offlineEffectAt||await offlineSaleDate(sql,checkout.permit.leaseId);
   }
   checkout.phase='EFFECT_POSSIBLE';
   checkout.paymentIds=[...new Set([...checkout.paymentIds,paymentId])];
   await sql.run("UPDATE pos_fiscal_checkouts_v2 SET phase='EFFECT_POSSIBLE',checkout_json=? WHERE checkout_id=?",[JSON.stringify(checkout),checkoutId],false);
  });
 }
 async acknowledgeCheckout(checkoutId:string):Promise<void>{await this.transaction(async sql=>{const row=one(await sql.query("SELECT checkout_json FROM pos_fiscal_checkouts_v2 WHERE checkout_id=? AND phase IN ('COMMITTED','ACKNOWLEDGED')",[checkoutId]));if(!row)fail();const checkout=JSON.parse(row.checkout_json);if(checkout.phase==='ACKNOWLEDGED')return;checkout.phase='ACKNOWLEDGED';await sql.run("UPDATE pos_fiscal_checkouts_v2 SET phase='ACKNOWLEDGED',checkout_json=? WHERE checkout_id=?",[JSON.stringify(checkout),checkoutId],false);});}
 async currentCheckout(scopeKey:string):Promise<FiscalWorkflowCheckoutV2|null>{return this.lock(async()=>{const row=one(await this.connection().query('SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id WHERE p.scope_key=?',[scopeKey]));const checkout=row?JSON.parse(row.checkout_json):null;if(checkout?.allocation)await assertCommittedAllocationReceipt(this.connection(),checkout);return checkout;});}
 /** Payment intents bound to an attempt's transaction: the reason a local release may refuse. */
 async intentStates(transactionId:string):Promise<Array<{paymentId:string;status:string}>>{return this.lock(async()=>(await this.connection().query('SELECT payment_id,status FROM payment_intents_v2 WHERE transaction_id=? COLLATE NOCASE ORDER BY rowid',[transactionId])).values?.map(row=>({paymentId:String(row.payment_id||''),status:String(row.status||'')}))||[]);}
 async readCheckout(checkoutId:string):Promise<FiscalWorkflowCheckoutV2|null>{return this.lock(async()=>{const row=one(await this.connection().query('SELECT checkout_json FROM pos_fiscal_checkouts_v2 WHERE checkout_id=?',[checkoutId]));const checkout=row?JSON.parse(row.checkout_json):null;if(checkout?.allocation)await assertCommittedAllocationReceipt(this.connection(),checkout);return checkout;});}
 async readReturnAttempt(transactionId:string){return this.lock(async()=>{const r=one(await this.connection().query('SELECT data FROM pos_fiscal_return_attempts_v1 WHERE transaction_id=?',[transactionId]));return r?JSON.parse(r.data):null;});}
 async readState(transactionId:string):Promise<FiscalWorkflowStateV2|null>{return this.lock(async()=>{const row=one(await this.connection().query('SELECT state_json FROM pos_fiscal_state_v2 WHERE transaction_id=?',[transactionId]));return row?JSON.parse(row.state_json):null;});}
 async saveState(source:Transaction,state:FiscalWorkflowStateV2,expectedVersion:number|null):Promise<void>{await this.transaction(async sql=>{const retained=one(await sql.query("SELECT data FROM documents WHERE collection_name='transactionHistory' AND doc_id=?",[source.id]));if(!retained||financialIdentity(JSON.parse(retained.data))!==financialIdentity(source)||source.id!==state.transactionId)fail();
 const old=one(await sql.query('SELECT * FROM pos_fiscal_state_v2 WHERE transaction_id=?',[source.id]));
 if(source.ncfType==='E34'&&!(source as any).articleFormatWire||state.sourceKind==='RETURN_SOURCE_V1'){const attempt=one(await sql.query('SELECT data FROM pos_fiscal_return_attempts_v1 WHERE transaction_id=?',[source.id]));if(!await verifyReturnStatus(source,state,attempt?JSON.parse(attempt.data):null,old?JSON.parse(old.state_json):undefined))fail();}
if(old){const proof=JSON.parse(old.state_json) as FiscalWorkflowStateV2;if(old.version!==expectedVersion||old.source_identity!==financialIdentity(source)||state.observationVersion<=old.version&&!(proof.mode==='PREPARED'&&state.mode==='WORKFLOW'&&state.observationVersion===old.version)||proof.mode!=='PREPARED'&&proof.originalDigestV2!==state.originalDigestV2||proof.decision!=='PENDING'&&proof.decision!==state.decision||proof.signature&&JSON.stringify(proof.signature)!==JSON.stringify(state.signature))fail();await sql.run('UPDATE pos_fiscal_state_v2 SET state_json=?,version=? WHERE transaction_id=? AND version=?',[JSON.stringify(state),state.observationVersion,source.id,expectedVersion],false);}else{if(expectedVersion!==null)fail();await sql.run('INSERT INTO pos_fiscal_state_v2(transaction_id,scope_key,source_identity,source_original,state_json,version)VALUES(?,?,?,?,?,?)',[source.id,fiscalWorkflowScopeKey(state.scope),financialIdentity(source),JSON.stringify(source),JSON.stringify(state),state.observationVersion],false);}});}
 async retirement(scopeKey:string){return this.lock(()=>readRetirement(this.connection(),scopeKey));}
 async beginRetirement(scopeKey:string,expected:FiscalRetirementProof){return this.transaction(sql=>beginRetirement(sql,scopeKey,expected));}
 async completeRetirement(scopeKey:string,receipt:FiscalRetirementReceipt){return this.transaction(sql=>completeRetirement(sql,scopeKey,receipt));}
 async closeUnbornRetirement(scopeKey:string,proof:FiscalRetirementProof,receipt:FiscalRetirementReceipt){return this.transaction(sql=>closeUnbornRetirement(sql,scopeKey,proof,receipt));}
 async candidates(scopeKey:string,afterId:string,limit:number):Promise<string[]>{return this.lock(async()=>{const rows=await this.connection().query(`SELECT transaction_id FROM (SELECT transaction_id FROM pos_fiscal_state_v2 WHERE scope_key=? AND (json_extract(state_json,'$.decision')='PENDING' OR json_extract(state_json,'$.decision') IN ('ACCEPTED','ACCEPTED_CONDITIONAL') AND json_extract(state_json,'$.signature') IS NULL) UNION SELECT w.transaction_id FROM pos_fiscal_watch_v2 w WHERE w.scope_key=? AND NOT EXISTS(SELECT 1 FROM pos_fiscal_state_v2 s WHERE s.transaction_id=w.transaction_id)) WHERE transaction_id>? ORDER BY transaction_id LIMIT ?`,[scopeKey,scopeKey,afterId,Math.min(10,Math.max(0,limit))]);return (rows.values||[]).map(r=>r.transaction_id);});}
}
/** Called on the financial writer's ALREADY OWNED connection/transaction; never BEGIN/COMMIT here. */
export async function consumeFiscalWorkflowBirth(sql:Connection,input:{checkoutId:string;transactionId:string;birth:FiscalWorkflowBirthV2|null},source:Transaction,eventId?:string):Promise<void>{
 await assertNotParkedIngenico(sql,input.checkoutId);
 await assertNotRetired(sql,input.checkoutId);await assertNotAbandoned(sql,input.checkoutId);
 const row=one(await sql.query('SELECT checkout_json FROM pos_fiscal_checkouts_v2 WHERE checkout_id=?',[input.checkoutId]));if(!row)fail();const checkout=JSON.parse(row.checkout_json) as FiscalWorkflowCheckoutV2;
 if(!['PREPARED','EFFECT_POSSIBLE'].includes(checkout.phase)||checkout.transactionId!==source.id||checkout.transactionId!==input.transactionId)fail();
 await assertIngenicoAlternativeCommit(sql,checkout,source);
 if(checkout.allocation){
  const birth=input.birth;if(!birth||birth.schemaVersion!==3||birth.authorizationId!==checkout.allocation.authorizationId||birth.authorityHash!==checkout.allocation.authorityHash||birth.transactionId!==checkout.transactionId||birth.checkoutId!==checkout.checkoutId||!eventId)fail();
  await consumeAllocationNumber(sql,checkout,source,eventId);
 }
 if(checkout.permit?.leaseId){
  await assertOfflineFiscalPaymentReceipts(sql,source);
  const lease=await assertOfflineCheckoutAuthority(sql,checkout,checkout.phase==='EFFECT_POSSIBLE');
  const issuance=source.fiscalIssuance;
  if(source.fiscalEnvironment!==lease.environment||source.fiscalProvider!=='MSELLER'||source.fiscalMode!=='ECF'||source.terminalId!==lease.scope.terminalId
   ||!issuance||issuance.schemaVersion!==1||issuance.source!=='POS_FISCAL_RESERVATION_V1'||issuance.issuerRnc!==lease.issuerRnc||issuance.tenantId!==lease.scope.tenantId||issuance.companyId!==lease.scope.companyId||issuance.terminalId!==lease.scope.terminalId||issuance.ncf!==source.ncf||issuance.ncfType!==source.ncfType)throw Error('OFFLINE_FISCAL_SOURCE_AUTHORITY_CHANGED');
  if(!Number.isFinite(Date.parse(source.date))||source.date!==checkout.offlineSaleDate||Date.parse(source.date)<Date.parse(lease.issuedAt)||Date.parse(source.date)>=Date.parse(lease.validUntil))throw Error('OFFLINE_FISCAL_LEASE_REQUIRED');
  if(JSON.stringify((source as any).fiscalSaleContext)!==JSON.stringify(checkout.fiscalSaleContext)||(source as any).fiscalOfflineLeaseId!==lease.leaseId)throw Error('OFFLINE_FISCAL_TABLE_SOURCE_REQUIRED');
 }
 if(checkout.permit){const permit=checkout.permit,birth=input.birth;if(!birth||birth.schemaVersion!==2||birth.permitId!==permit.permitId||birth.nonce!==permit.nonce||birth.transactionId!==permit.transactionId||birth.checkoutId!==checkout.checkoutId)fail();
 await sql.run("UPDATE pos_fiscal_permits_v2 SET state='CONSUMED' WHERE permit_id=? AND state='RESERVED' AND checkout_id=?",[permit.permitId,checkout.checkoutId],false);if(Number(one(await sql.query('SELECT changes() count'))?.count)!==1)fail();}else if(input.birth&&!checkout.allocation)fail();
 await sql.run('INSERT INTO pos_fiscal_watch_v2(transaction_id,scope_key)VALUES(?,?)',[checkout.transactionId,checkout.scopeKey],false);
 if(checkout.allocation)checkout.committedNumbering={displayId:source.displayId,globalSequence:source.globalSequence,seriesNumber:source.seriesNumber};
 checkout.phase='COMMITTED';await sql.run("UPDATE pos_fiscal_checkouts_v2 SET phase='COMMITTED',checkout_json=? WHERE checkout_id=?",[JSON.stringify(checkout),checkout.checkoutId],false);
}

async function assertOfflineCheckoutAuthority(sql:Connection,checkout:FiscalWorkflowCheckoutV2,allowPaidRecovery:boolean){
 const row=(await sql.query("SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'")).values?.[0];
 if(!row)throw Error('OFFLINE_FISCAL_BINDING_CHANGED');
 const authority=await offlineFiscalAuthorityFromConfig(JSON.parse(row.data));
 const lease=await readOfflineLease(sql,authority,checkout.permit!.leaseId,allowPaidRecovery);
 if(lease)await advanceOfflineLeaseClock(sql,lease.leaseId);
 const leaseRow=one(await sql.query('SELECT binding_hash FROM pos_offline_fiscal_leases_v1 WHERE lease_id=?',[checkout.permit!.leaseId]));
 if(!lease||!await offlineFiscalBindingCompatible(checkout.offlineBindingHash,authority,{localReserveValidated:Boolean(leaseRow&&leaseRow.binding_hash!==authority.bindingHash)})||lease.authorityHash!==checkout.permit!.authorityHash)throw Error('OFFLINE_FISCAL_LEASE_REQUIRED');
 if(allowPaidRecovery&&(!Number.isFinite(Date.parse(checkout.offlineEffectAt||''))||Date.parse(checkout.offlineEffectAt!)<Date.parse(lease.issuedAt)||Date.parse(checkout.offlineEffectAt!)>=Date.parse(lease.validUntil)))throw Error('OFFLINE_FISCAL_LEASE_REQUIRED');
 return lease;
}

async function assertNotAbandoned(sql:Connection,checkoutId:string){if((await sql.query(`SELECT 1 FROM pos_offline_fiscal_abandoned_v1 WHERE checkout_id=? COLLATE NOCASE UNION ALL SELECT 1 FROM pos_absolute_fiscal_recovery_audit_v4 WHERE checkout_id=? COLLATE NOCASE UNION ALL SELECT 1 FROM ${allocationRetirementTable} WHERE checkout_id=? COLLATE NOCASE`,[checkoutId,checkoutId,checkoutId])).values?.length)throw Error('OFFLINE_FISCAL_ABANDONED');}
async function assertNotParkedIngenico(sql:Connection,checkoutId:string){
 if(one(await sql.query('SELECT 1 FROM pos_ingenico_review_holds_v1 WHERE checkout_id=? COLLATE NOCASE',[checkoutId])))throw Error('INGENICO_PAYMENT_HELD_FOR_REVIEW');
}

/** Uses the caller-owned writer transaction. Never opens, commits or releases a transaction. */
export async function reserveFiscalWorkflowCheckoutInTransaction(sql:Connection,scopeKey:string,cartIdentity:string,selection?:{operationKind:'RETURN'|'VOID';originalReference:NonNullable<FiscalWorkflowPermitV2['originalReference']>},operationId?:string,options?:FiscalWorkflowReserveOptions,alternative?:IngenicoAlternativeTenders):Promise<FiscalWorkflowCheckoutV2>{
 if(operationId&&await isParkedIngenicoOperation(sql,scopeKey,operationId))throw Error('INGENICO_PAYMENT_HELD_FOR_REVIEW');
 if(operationId&&(await sql.query('SELECT 1 FROM pos_offline_fiscal_abandoned_v1 WHERE scope_key=? AND operation_id=? COLLATE NOCASE',[scopeKey,operationId])).values?.length)throw Error('OFFLINE_FISCAL_ABANDONED');
 let legacyLeaseBinding=false;
 if(options?.offline){
  await assertNoPendingAllocationTable(sql,options.offline.authority.scope,options.offline.fiscalSaleContext);
  let paidRecovery=false;
  if(options.offline.allowPaidRecovery){
   const row=(await sql.query('SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id WHERE p.scope_key=?',[scopeKey])).values?.[0];
   const retained=row?JSON.parse(row.checkout_json) as FiscalWorkflowCheckoutV2:null;
   paidRecovery=Boolean(retained?.phase==='EFFECT_POSSIBLE'&&retained.operationId===operationId&&retained.cartIdentity===cartIdentity&&retained.permit?.leaseId===options.offline.leaseId);
   if(!paidRecovery)throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
   await assertOfflineCheckoutAuthority(sql,retained!,true);
  }
  const lease=await readOfflineLease(sql,options.offline.authority,options.offline.leaseId,paidRecovery);
  if(lease){await advanceOfflineLeaseClock(sql,lease.leaseId);
   // A lease row downloaded by an older build keeps a legacy hash; its fiscal identity was already
   // validated by the pure read above, so an existing checkout may still carry that legacy hash.
   const leaseRow=one(await sql.query('SELECT binding_hash FROM pos_offline_fiscal_leases_v1 WHERE lease_id=?',[lease.leaseId]));
   legacyLeaseBinding=Boolean(leaseRow&&leaseRow.binding_hash!==options.offline.authority.bindingHash);}
  if(!lease||lease.authorityHash!==options.authorityHash||fiscalWorkflowScopeKey(options.offline.authority.scope)!==scopeKey)throw Error('OFFLINE_FISCAL_LEASE_REQUIRED');
  if(options.offline.fiscalSaleContext)validateTableFiscalSaleContext(options.offline.fiscalSaleContext);
 }
 const permitNow=options?.offline?Date.parse(await offlineSaleDate(sql,options.offline.leaseId)):Date.now();
 if(operationId&&(await sql.query('SELECT 1 FROM pos_fiscal_checkout_retirements_v1 WHERE scope_key=? AND operation_id=? COLLATE NOCASE',[scopeKey,operationId])).values?.length)throw Error('FISCAL_WORKFLOW_RETIREMENT_FENCED');
 const current=one(await sql.query('SELECT c.checkout_json,c.checkout_id,c.transaction_id,c.scope_key,c.cart_identity,c.phase,c.permit_id FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id WHERE p.scope_key=?',[scopeKey]));
 if(current)await assertNotRetired(sql,current.checkout_id);
 if(options?.expectedCurrent!==undefined){
  const expected=options.expectedCurrent;let retained:FiscalWorkflowCheckoutV2|null=null;
  try{retained=current?JSON.parse(current.checkout_json):null;}catch{/* Invalid proof remains held. */}
  if(!matchesPreparedRecovery(retained,expected)||expected.scopeKey!==scopeKey||expected.cartIdentity!==cartIdentity||expected.operationId!==operationId
    ||current.checkout_id!==expected.checkoutId||current.transaction_id!==expected.transactionId||current.scope_key!==expected.scopeKey
    ||current.cart_identity!==expected.cartIdentity||current.phase!=='PREPARED')throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
  if(options.requirePermit!==true||!hasPreparedSalePermit(retained!,scopeKey,options.authorityHash,permitNow))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
  const permit=one(await sql.query('SELECT * FROM pos_fiscal_permits_v2 WHERE permit_id=?',[retained!.permit!.permitId]));
  if(!permit||current.permit_id!==retained!.permit!.permitId||permit.checkout_id!==expected.checkoutId||permit.transaction_id!==expected.transactionId
    ||permit.scope_key!==expected.scopeKey||permit.state!=='RESERVED'||JSON.stringify(JSON.parse(permit.permit_json))!==JSON.stringify(retained!.permit))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
 }
 if(current){const checkout=JSON.parse(current.checkout_json) as FiscalWorkflowCheckoutV2;if(options?.offline&&!['COMMITTED','ACKNOWLEDGED'].includes(checkout.phase)&&(checkout.permit?.leaseId!==options.offline.leaseId||checkout.offlineBindingHash!==options.offline.authority.bindingHash&&!legacyLeaseBinding||JSON.stringify(checkout.fiscalSaleContext)!==JSON.stringify(options.offline.fiscalSaleContext)))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');if(checkout.phase==='ACKNOWLEDGED'&&operationId&&checkout.operationId!==operationId){await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?',[scopeKey,checkout.checkoutId],false);}else{if(operationId&&checkout.operationId!==operationId&&!['COMMITTED','ACKNOWLEDGED'].includes(checkout.phase))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');if(selection&&(checkout.permit?.operationKind!==selection.operationKind||JSON.stringify(checkout.permit?.originalReference)!==JSON.stringify(selection.originalReference)))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');if(options?.requirePermit&&!checkout.permit)throw Error('FISCAL_WORKFLOW_PERMIT_REQUIRED');if(options?.requirePermit&&!['COMMITTED','ACKNOWLEDGED'].includes(checkout.phase)&&(!options.authorityHash||checkout.permit?.authorityHash!==options.authorityHash||!Number.isFinite(Date.parse(checkout.permit?.expiresAt||''))||!options.offline?.allowPaidRecovery&&Date.parse(checkout.permit?.expiresAt||'')<=permitNow))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');if(checkout.cartIdentity!==cartIdentity&&checkout.phase!=='COMMITTED')throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');return checkout;}}
 if(options?.requirePermit&&!options.authorityHash)throw Error('FISCAL_WORKFLOW_PERMIT_REQUIRED');
 const pool=one(await sql.query("SELECT * FROM pos_fiscal_permits_v2 WHERE scope_key=? AND state='AVAILABLE' AND expires_at>? AND json_extract(permit_json,'$.operationKind')=? AND (? IS NULL OR json_extract(permit_json,'$.originalReference')=json(?)) AND (? IS NULL OR json_extract(permit_json,'$.authorityHash')=?) AND ((? IS NULL AND json_extract(permit_json,'$.leaseId') IS NULL) OR json_extract(permit_json,'$.leaseId')=?) ORDER BY expires_at,permit_id LIMIT 1",[scopeKey,new Date(permitNow).toISOString(),selection?.operationKind||'SALE',selection?JSON.stringify(selection.originalReference):null,selection?JSON.stringify(selection.originalReference):null,options?.authorityHash||null,options?.authorityHash||null,options?.offline?.leaseId||null,options?.offline?.leaseId||null]));
 if(selection&&!pool)throw Error('FISCAL_WORKFLOW_REFERENCED_PERMIT_REQUIRED');
 if(options?.requirePermit&&!pool)throw Error('FISCAL_WORKFLOW_PERMIT_REQUIRED');
 const permit=pool?JSON.parse(pool.permit_json) as FiscalWorkflowPermitV2:null,checkout:FiscalWorkflowCheckoutV2={checkoutId:createUuid(),operationId:operationId||createUuid(),transactionId:permit?.transactionId||createUuid(),scopeKey,cartIdentity,permit,phase:'PREPARED',paymentIds:[],...(options?.offline?{offlineBindingHash:options.offline.authority.bindingHash,offlineSaleDate:await offlineSaleDate(sql,options.offline.leaseId),...(options.offline.fiscalSaleContext?{fiscalSaleContext:options.offline.fiscalSaleContext}:{})}:{})};
 if(permit){await sql.run("UPDATE pos_fiscal_permits_v2 SET state='RESERVED',checkout_id=? WHERE permit_id=? AND state='AVAILABLE'",[checkout.checkoutId,permit.permitId],false);if(Number(one(await sql.query('SELECT changes() count'))?.count)!==1)fail();}
 if(alternative)await bindIngenicoAlternativeSale(sql,checkout,alternative);
 await sql.run('INSERT INTO pos_fiscal_checkouts_v2(checkout_id,transaction_id,scope_key,cart_identity,permit_id,checkout_json,phase)VALUES(?,?,?,?,?,?,?)',[checkout.checkoutId,checkout.transactionId,scopeKey,cartIdentity,permit?.permitId||null,JSON.stringify(checkout),checkout.phase],false);await sql.run('INSERT INTO pos_fiscal_checkout_current_v2(scope_key,checkout_id)VALUES(?,?)',[scopeKey,checkout.checkoutId],false);return checkout;
}
