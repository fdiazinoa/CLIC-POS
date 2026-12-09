import { ABSOLUTE_FISCAL_INCIDENT_28260DE7_PREFIX, ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID } from '../fiscal/AbsoluteFiscalRecoveryIdentity';
import { measureSettingsReturnQa } from '../../settingsReturnQaTrace';
import {issuedBaseLine} from '../dispatch/IssuedDispatchBaseLine';
import {canonicalDispatchJSON} from './CompanyDispatchEscrowStore';
import {assertDopFiscalSettlement,configuredFiscalBaseCurrency} from '../fiscal/DopFiscalSettlement';
import {assertDirectFiscalCharge} from '../fiscal/OfflineFiscalCharge';
import {assertOfflineFiscalPaymentReceipts} from './OfflineFiscalPaymentAuthority';
import {sameLocalTenderSnapshot} from '../fiscal/LocalOfflinePaymentEvidence';
import {allocationRetirementTable,retireOfflineAllocation,sameRetainedManualCash} from './OfflineFiscalAllocationRetirementStore';
import type {BusinessConfig,FiscalAllocation,FiscalRangeDGII,LocalFiscalBuffer,Transaction} from '../../types';
import type {FiscalWorkflowCheckoutV2} from '../fiscal/FiscalWorkflowV2Types';
import {fiscalWorkflowScopeKey} from '../fiscal/FiscalWorkflowV2Types';
import type {OfflineFiscalLocalAuthority,TableFiscalSaleContext} from '../fiscal/OfflineFiscalLease';
import {validateTableFiscalSaleContext,offlineFiscalRecordIdentityMatches} from '../fiscal/OfflineFiscalLease';
import {allocationFail,validateOfflineFiscalAllocation,assertAllocationMemberTime,type OfflineFiscalAllocation,type OfflineFiscalAllocationMember,type OfflineFiscalAllocationSelection} from '../fiscal/OfflineFiscalAllocation';
import {offlineFiscalAuthorityFromConfig} from '../fiscal/OfflineFiscalLeaseContext';
import {createUuid} from '../../utils/uuid';
import {recordCheckoutTrace} from '../audit/CheckoutTrace';
import {formatFiscalNumber} from '../../utils/fiscalNumber';
import {fiscalIssuerRnc,snapshotFiscalIssuance} from '../../utils/fiscalIssuance';
import {validateFiscalBufferReservation} from '../../utils/fiscalBufferAuthority';
import {planNativeFiscalReceipt} from './NativeFiscalReservation';

type SQL={query(sql:string,params?:any[]):Promise<{values?:any[]}>;run(sql:string,params?:any[],transaction?:boolean):Promise<any>};
const ERP_FISCAL_FUTURE_WINDOW_MS = 5 * 60_000;
const ALLOCATION_CLOCK_SAMPLE_TOLERANCE_MS = 60_000;

export const OFFLINE_FISCAL_ALLOCATION_SCHEMA=`
CREATE TABLE IF NOT EXISTS pos_offline_fiscal_allocations_v2(authorization_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,authority_json TEXT NOT NULL,binding_hash TEXT NOT NULL,server_offset_ms INTEGER NOT NULL,max_local_ms INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN(0,1)));
CREATE INDEX IF NOT EXISTS pos_offline_fiscal_allocation_active_v2 ON pos_offline_fiscal_allocations_v2(authorization_id) WHERE revoked=0;
CREATE INDEX IF NOT EXISTS pos_offline_fiscal_allocation_scope_v2 ON pos_offline_fiscal_allocations_v2(scope_key,revoked);
CREATE TRIGGER IF NOT EXISTS pos_allocation_immutable_v2 BEFORE UPDATE ON pos_offline_fiscal_allocations_v2 WHEN OLD.authorization_id IS NOT NEW.authorization_id OR OLD.scope_key IS NOT NEW.scope_key OR OLD.authority_json IS NOT NEW.authority_json OR OLD.binding_hash IS NOT NEW.binding_hash OR OLD.server_offset_ms IS NOT NEW.server_offset_ms OR NEW.max_local_ms<OLD.max_local_ms OR OLD.revoked=1 AND NEW.revoked<>1 BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ALLOCATION_IMMUTABLE');END;
CREATE TABLE IF NOT EXISTS pos_offline_fiscal_clock_refresh_v2(
 authorization_id TEXT PRIMARY KEY REFERENCES pos_offline_fiscal_allocations_v2(authorization_id),
 local_sample_ms INTEGER NOT NULL,
 server_offset_ms INTEGER NOT NULL CHECK(server_offset_ms BETWEEN -60000 AND 60000)
);
CREATE TRIGGER IF NOT EXISTS pos_allocation_durable_v2 BEFORE DELETE ON pos_offline_fiscal_allocations_v2 BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ALLOCATION_DURABLE');END;
CREATE TABLE IF NOT EXISTS pos_fiscal_authority_withdrawals_v2(id INTEGER PRIMARY KEY,collection_name TEXT NOT NULL,doc_id TEXT NOT NULL,data TEXT NOT NULL,recorded_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pos_fiscal_authority_withdrawal_document_v2 ON pos_fiscal_authority_withdrawals_v2(collection_name,doc_id,id DESC);
CREATE TRIGGER IF NOT EXISTS pos_fiscal_withdrawal_immutable_update_v2 BEFORE UPDATE ON pos_fiscal_authority_withdrawals_v2 BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_WITHDRAWAL_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_fiscal_withdrawal_immutable_delete_v2 BEFORE DELETE ON pos_fiscal_authority_withdrawals_v2 BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_WITHDRAWAL_IMMUTABLE');END;
CREATE TABLE IF NOT EXISTS pos_fiscal_pending_numbers_v2(checkout_id TEXT PRIMARY KEY,transaction_id TEXT NOT NULL UNIQUE,authorization_id TEXT NOT NULL REFERENCES pos_offline_fiscal_allocations_v2(authorization_id),issuer_rnc TEXT NOT NULL,environment INTEGER NOT NULL,account_key TEXT,buffer_id TEXT NOT NULL,allocation_id TEXT NOT NULL,ncf TEXT NOT NULL,sequence INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN('PREPARED','EFFECT_POSSIBLE','CONSUMED','ABANDONED')));
CREATE UNIQUE INDEX IF NOT EXISTS pos_fiscal_pending_unique_v2 ON pos_fiscal_pending_numbers_v2(allocation_id,sequence) WHERE state<>'ABANDONED';
CREATE UNIQUE INDEX IF NOT EXISTS pos_fiscal_pending_ncf_v2 ON pos_fiscal_pending_numbers_v2(issuer_rnc,environment,ncf) WHERE state<>'ABANDONED';
CREATE UNIQUE INDEX IF NOT EXISTS pos_fiscal_pending_account_v2 ON pos_fiscal_pending_numbers_v2(account_key) WHERE account_key IS NOT NULL AND state<>'ABANDONED';
CREATE INDEX IF NOT EXISTS pos_fiscal_pending_active_ncf_v2 ON pos_fiscal_pending_numbers_v2(ncf,issuer_rnc) WHERE state IN('PREPARED','EFFECT_POSSIBLE');
CREATE INDEX IF NOT EXISTS pos_fiscal_pending_active_allocation_v2 ON pos_fiscal_pending_numbers_v2(allocation_id) WHERE state IN('PREPARED','EFFECT_POSSIBLE');
CREATE INDEX IF NOT EXISTS pos_fiscal_pending_abandoned_v2 ON pos_fiscal_pending_numbers_v2(checkout_id) WHERE state='ABANDONED';
CREATE INDEX IF NOT EXISTS pos_fiscal_pending_buffer_v2 ON pos_fiscal_pending_numbers_v2(buffer_id,state);
DROP TRIGGER IF EXISTS pos_pending_number_identity_v2;
CREATE TRIGGER pos_pending_number_identity_v2 BEFORE UPDATE ON pos_fiscal_pending_numbers_v2 WHEN OLD.checkout_id IS NOT NEW.checkout_id OR OLD.transaction_id IS NOT NEW.transaction_id OR OLD.authorization_id IS NOT NEW.authorization_id OR OLD.account_key IS NOT NEW.account_key OR OLD.issuer_rnc IS NOT NEW.issuer_rnc OR OLD.environment IS NOT NEW.environment OR OLD.buffer_id IS NOT NEW.buffer_id OR OLD.allocation_id IS NOT NEW.allocation_id OR OLD.ncf IS NOT NEW.ncf OR OLD.sequence IS NOT NEW.sequence OR OLD.state IN('CONSUMED','ABANDONED') AND NEW.state<>OLD.state OR OLD.state='EFFECT_POSSIBLE' AND NEW.state NOT IN('EFFECT_POSSIBLE','CONSUMED') AND NOT (NEW.state='ABANDONED' AND OLD.account_key IS NULL AND (EXISTS(
 SELECT 1 FROM ${allocationRetirementTable} r JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=r.checkout_id AND c.checkout_json=r.original_identity AND c.scope_key=r.scope_key AND c.phase='EFFECT_POSSIBLE' JOIN pos_fiscal_checkout_current_v2 p ON p.checkout_id=c.checkout_id AND p.scope_key=c.scope_key
 WHERE r.reason='SUPERVISOR_CONFIRMED_UNPAID' AND r.checkout_id=OLD.checkout_id AND r.transaction_id=OLD.transaction_id AND r.ncf=OLD.ncf
 AND c.transaction_id=OLD.transaction_id AND r.operation_id=json_extract(c.checkout_json,'$.operationId')
 AND json_extract(c.checkout_json,'$.allocation.authorizationId')=OLD.authorization_id AND json_extract(c.checkout_json,'$.allocation.allocationId')=OLD.allocation_id
 AND json_extract(c.checkout_json,'$.allocation.bufferId')=OLD.buffer_id AND json_extract(c.checkout_json,'$.allocation.sequence')=OLD.sequence
 AND (json_extract(c.checkout_json,'$.manualCashPayment.id')=json_extract(c.checkout_json,'$.paymentIds[0]')
  OR (json_extract(c.checkout_json,'$.manualCashPayment') IS NULL AND json_array_length(c.checkout_json,'$.paymentIds')=1
   AND EXISTS(SELECT 1 FROM pos_offline_allocation_marker_attestations_v1 m WHERE m.checkout_id=r.checkout_id AND m.scope_key=r.scope_key
    AND m.transaction_id=r.transaction_id AND m.operation_id=r.operation_id AND m.ncf=r.ncf
    AND m.authorization_id=OLD.authorization_id AND m.authority_hash=json_extract(c.checkout_json,'$.allocation.authorityHash')
    AND m.device_id=json_extract(r.scope_key,'$.deviceId') AND m.payment_id=json_extract(c.checkout_json,'$.paymentIds[0]') AND m.payment_prefix=r.payment_prefix)))
 ) OR EXISTS(
 SELECT 1 FROM pos_absolute_fiscal_recovery_audit_v4 r JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=r.checkout_id AND c.checkout_json=r.checkout_json AND c.scope_key=r.scope_key AND c.phase='EFFECT_POSSIBLE' JOIN pos_fiscal_checkout_current_v2 p ON p.checkout_id=c.checkout_id AND p.scope_key=c.scope_key
 WHERE r.checkout_id=OLD.checkout_id AND r.transaction_id=OLD.transaction_id AND c.transaction_id=r.transaction_id AND r.operation_id=json_extract(c.checkout_json,'$.operationId') AND r.payment_id=json_extract(c.checkout_json,'$.paymentIds[0]') AND r.authority_hash=json_extract(c.checkout_json,'$.allocation.authorityHash') AND r.authorization_id=OLD.authorization_id AND r.issuer_rnc=OLD.issuer_rnc AND r.environment=OLD.environment AND r.buffer_id=OLD.buffer_id AND r.allocation_id=OLD.allocation_id AND r.ncf=OLD.ncf AND r.sequence=OLD.sequence
 AND (r.checkout_id<>'${ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID}' OR EXISTS(SELECT 1 FROM pos_absolute_fiscal_offline_attestation_73896d01_v1 a WHERE a.checkout_id=r.checkout_id AND a.ncf=r.ncf AND a.confirmation_sha256=r.remote_reference))
 AND (substr(r.checkout_id,1,9)<>'${ABSOLUTE_FISCAL_INCIDENT_28260DE7_PREFIX}' OR (
  json_extract(c.checkout_json,'$.manualCashPayment') IS NULL AND json_array_length(c.checkout_json,'$.paymentIds')=1
  AND EXISTS(SELECT 1 FROM pos_absolute_fiscal_offline_attestation_28260de7_v1 a WHERE a.checkout_id=r.checkout_id AND a.ncf=r.ncf AND a.confirmation_sha256=r.remote_reference AND a.device_id=json_extract(r.scope_key,'$.deviceId'))))
 ))) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_OWNER_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_pending_number_durable_v2 BEFORE DELETE ON pos_fiscal_pending_numbers_v2 BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_OWNER_DURABLE');END;
`;
// Older documents omit the prefix and use the fiscal type as their effective prefix.
const allocationPrefix=(data:string)=>`coalesce(nullif(json_extract(${data},'$.prefix'),''),json_extract(${data},'$.ncfType'))`;
const allocationIdentityStillOwned=(oldData:string)=>[
 ...['terminalId','fiscalRangeId','ncfType','reservedStart','reservedEnd'].map(key=>`json_extract(NEW.data,'$.${key}') IS json_extract(${oldData},'$.${key}')`),
 `${allocationPrefix('NEW.data')} IS ${allocationPrefix(oldData)}`,
 "json_extract(NEW.data,'$.status') IN('ACTIVE','EXHAUSTED')",
 "json_extract(NEW.data,'$.releasedAt') IS NULL",
].join(' AND ');
const previousAllocationData="coalesce((SELECT data FROM documents WHERE collection_name=NEW.collection_name AND doc_id=NEW.doc_id),(SELECT data FROM pos_fiscal_authority_withdrawals_v2 WHERE collection_name=NEW.collection_name AND doc_id=NEW.doc_id ORDER BY id DESC LIMIT 1))";
/** Install after documents exists. Covers all generic, snapshot, V1 and format numbering writers.
 * Keep multi-statement trigger bodies on one line: Android UtilsSQLite splits at semicolon+newline. */
export const OFFLINE_FISCAL_ALLOCATION_WRITER_SCHEMA=`
CREATE TRIGGER IF NOT EXISTS pos_pending_receipt_v2 BEFORE INSERT ON documents WHEN NEW.collection_name='nativeFiscalReservations' AND EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 p JOIN pos_offline_fiscal_allocations_v2 a ON a.authorization_id=p.authorization_id WHERE p.state IN('PREPARED','EFFECT_POSSIBLE') AND p.ncf=(substr(upper(trim(json_extract(NEW.data,'$.ncf'))),1,3)||printf('%010d',cast(substr(trim(json_extract(NEW.data,'$.ncf')),4) as integer))) AND json_extract(a.authority_json,'$.issuerRnc')=json_extract(NEW.data,'$.issuerRnc')) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_RESERVED');END;

DROP TRIGGER IF EXISTS pos_pending_allocation_pointer_v2;
CREATE TRIGGER pos_pending_allocation_pointer_v2 BEFORE UPDATE ON documents WHEN OLD.collection_name='fiscalAllocations' AND (${allocationIdentityStillOwned('OLD.data')}) AND json_extract(NEW.data,'$.nextNumber') IS NOT json_extract(OLD.data,'$.nextNumber') AND EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 p WHERE p.allocation_id=OLD.doc_id AND p.state IN('PREPARED','EFFECT_POSSIBLE')) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_RESERVED');END;
CREATE TRIGGER IF NOT EXISTS pos_pending_buffer_insert_v2 BEFORE INSERT ON documents WHEN NEW.collection_name='localFiscalBuffer' AND EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 p WHERE (p.buffer_id=NEW.doc_id OR p.allocation_id=json_extract(NEW.data,'$.allocationId')) AND p.state IN('PREPARED','EFFECT_POSSIBLE')) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_RESERVED');END;
DROP TRIGGER IF EXISTS pos_pending_authority_delete_v2;
CREATE TRIGGER pos_pending_authority_delete_v2 BEFORE DELETE ON documents WHEN OLD.collection_name IN('config','fiscalAllocations','fiscalRanges') BEGIN  INSERT INTO pos_fiscal_authority_withdrawals_v2(collection_name,doc_id,data,recorded_at) SELECT OLD.collection_name,OLD.doc_id,OLD.data,strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE EXISTS(SELECT 1 FROM pos_offline_fiscal_allocations_v2 a WHERE OLD.collection_name='config' AND OLD.doc_id='current' OR EXISTS(SELECT 1 FROM json_each(a.authority_json,'$.allocations') m WHERE OLD.collection_name='fiscalAllocations' AND json_extract(m.value,'$.allocationId')=OLD.doc_id OR OLD.collection_name='fiscalRanges' AND json_extract(m.value,'$.fiscalRangeId')=OLD.doc_id));  UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND (OLD.collection_name='config' AND OLD.doc_id='current' OR EXISTS(SELECT 1 FROM json_each(authority_json,'$.allocations') m WHERE OLD.collection_name='fiscalAllocations' AND json_extract(m.value,'$.allocationId')=OLD.doc_id OR OLD.collection_name='fiscalRanges' AND json_extract(m.value,'$.fiscalRangeId')=OLD.doc_id)); END;
DROP TRIGGER IF EXISTS pos_pending_allocation_replace_v2;
CREATE TRIGGER pos_pending_allocation_replace_v2 BEFORE INSERT ON documents WHEN NEW.collection_name='fiscalAllocations' AND (${allocationIdentityStillOwned(previousAllocationData)}) AND EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 p WHERE p.allocation_id=NEW.doc_id AND p.state IN('PREPARED','EFFECT_POSSIBLE') AND json_extract(NEW.data,'$.nextNumber') IS NOT json_extract(coalesce((SELECT data FROM documents WHERE collection_name=NEW.collection_name AND doc_id=NEW.doc_id),(SELECT data FROM pos_fiscal_authority_withdrawals_v2 WHERE collection_name=NEW.collection_name AND doc_id=NEW.doc_id ORDER BY id DESC LIMIT 1)),'$.nextNumber')) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_RESERVED');END;
CREATE TRIGGER IF NOT EXISTS pos_pending_buffer_update_v2 BEFORE UPDATE ON documents WHEN OLD.collection_name='localFiscalBuffer' AND EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 p WHERE p.buffer_id=OLD.doc_id AND p.state IN('PREPARED','EFFECT_POSSIBLE') AND (NEW.collection_name<>OLD.collection_name OR NEW.doc_id<>OLD.doc_id OR json_extract(NEW.data,'$.currentNumber') IS NOT json_extract(OLD.data,'$.currentNumber') OR json_remove(NEW.data,'$.currentNumber') IS NOT json_remove(OLD.data,'$.currentNumber'))) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_RESERVED');END;
CREATE TRIGGER IF NOT EXISTS pos_pending_buffer_delete_v2 BEFORE DELETE ON documents WHEN OLD.collection_name='localFiscalBuffer' AND EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 p WHERE p.buffer_id=OLD.doc_id AND p.state IN('PREPARED','EFFECT_POSSIBLE')) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_NUMBER_RESERVED');END;

CREATE TRIGGER IF NOT EXISTS pos_allocation_config_revoke_insert_v2 AFTER INSERT ON documents WHEN NEW.collection_name='config' AND NEW.doc_id='current' BEGIN UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND (replace(replace(replace(replace(json_extract(NEW.data,'$.companyInfo.rnc'),' ',''),'-',''),'.',''),char(9),'') IS NOT json_extract(authority_json,'$.issuerRnc') OR NOT EXISTS(SELECT 1 FROM json_each(NEW.data,'$.terminals') t WHERE coalesce(json_extract(t.value,'$.config.erpTerminalId'),json_extract(t.value,'$.id'))=json_extract(authority_json,'$.scope.terminalId') AND json_extract(t.value,'$.config.currentDeviceId')=json_extract(authority_json,'$.scope.deviceId') AND json_extract(t.value,'$.config.erpBinding.tenantId')=json_extract(authority_json,'$.scope.tenantId') AND json_extract(t.value,'$.config.erpBinding.companyId')=json_extract(authority_json,'$.scope.companyId') AND json_extract(t.value,'$.config.erpBinding.storeId')=json_extract(authority_json,'$.scope.storeId') AND json_extract(t.value,'$.config.isPrimaryNode')=1 AND coalesce(json_extract(t.value,'$.config.governedByMaster'),0)=0 AND json_extract(t.value,'$.config.syncConfig.mode')='MASTER' AND json_extract(t.value,'$.config.fiscal.mode')='ECF' AND json_extract(t.value,'$.config.fiscal.providerId')='MSELLER' AND coalesce(json_extract(t.value,'$.config.fiscal.enabled'),1)=1 AND json_extract(t.value,'$.config.fiscal.environment')=json_extract(authority_json,'$.environment') AND json_extract(t.value,'$.config.fiscal.credentialKey')=json_extract(authority_json,'$.issuerRnc')));END;
CREATE TRIGGER IF NOT EXISTS pos_allocation_range_revoke_insert_v2 AFTER INSERT ON documents WHEN NEW.collection_name='fiscalRanges' BEGIN UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND EXISTS(SELECT 1 FROM json_each(authority_json,'$.allocations') m WHERE json_extract(m.value,'$.fiscalRangeId')=NEW.doc_id AND (json_extract(NEW.data,'$.isActive') IS NOT 1 OR json_extract(NEW.data,'$.type') IS NOT json_extract(m.value,'$.ncfType') OR json_extract(NEW.data,'$.prefix') IS NOT json_extract(m.value,'$.prefix') OR json_extract(NEW.data,'$.startNumber') IS NOT json_extract(m.value,'$.rangeStart') OR json_extract(NEW.data,'$.endNumber') IS NOT json_extract(m.value,'$.rangeEnd') OR nullif(json_extract(NEW.data,'$.expiryDate'),'') IS NOT json_extract(m.value,'$.expiryDate')));END;
CREATE TRIGGER IF NOT EXISTS pos_allocation_member_revoke_insert_v2 AFTER INSERT ON documents WHEN NEW.collection_name='fiscalAllocations' BEGIN UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND EXISTS(SELECT 1 FROM json_each(authority_json,'$.allocations') m WHERE json_extract(m.value,'$.allocationId')=NEW.doc_id AND (json_extract(NEW.data,'$.status') NOT IN('ACTIVE','EXHAUSTED') OR json_extract(NEW.data,'$.releasedAt') IS NOT NULL OR json_extract(NEW.data,'$.terminalId') IS NOT json_extract(authority_json,'$.scope.terminalId') OR json_extract(NEW.data,'$.fiscalRangeId') IS NOT json_extract(m.value,'$.fiscalRangeId') OR json_extract(NEW.data,'$.ncfType') IS NOT json_extract(m.value,'$.ncfType') OR json_extract(NEW.data,'$.reservedStart') IS NOT json_extract(m.value,'$.start') OR json_extract(NEW.data,'$.reservedEnd') IS NOT json_extract(m.value,'$.end')));END;

CREATE TRIGGER IF NOT EXISTS pos_allocation_config_revoke_update_v2 AFTER UPDATE ON documents WHEN NEW.collection_name='config' AND NEW.doc_id='current' BEGIN UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND (replace(replace(replace(replace(json_extract(NEW.data,'$.companyInfo.rnc'),' ',''),'-',''),'.',''),char(9),'') IS NOT json_extract(authority_json,'$.issuerRnc') OR NOT EXISTS(SELECT 1 FROM json_each(NEW.data,'$.terminals') t WHERE coalesce(json_extract(t.value,'$.config.erpTerminalId'),json_extract(t.value,'$.id'))=json_extract(authority_json,'$.scope.terminalId') AND json_extract(t.value,'$.config.currentDeviceId')=json_extract(authority_json,'$.scope.deviceId') AND json_extract(t.value,'$.config.erpBinding.tenantId')=json_extract(authority_json,'$.scope.tenantId') AND json_extract(t.value,'$.config.erpBinding.companyId')=json_extract(authority_json,'$.scope.companyId') AND json_extract(t.value,'$.config.erpBinding.storeId')=json_extract(authority_json,'$.scope.storeId') AND json_extract(t.value,'$.config.isPrimaryNode')=1 AND coalesce(json_extract(t.value,'$.config.governedByMaster'),0)=0 AND json_extract(t.value,'$.config.syncConfig.mode')='MASTER' AND json_extract(t.value,'$.config.fiscal.mode')='ECF' AND json_extract(t.value,'$.config.fiscal.providerId')='MSELLER' AND coalesce(json_extract(t.value,'$.config.fiscal.enabled'),1)=1 AND json_extract(t.value,'$.config.fiscal.environment')=json_extract(authority_json,'$.environment') AND json_extract(t.value,'$.config.fiscal.credentialKey')=json_extract(authority_json,'$.issuerRnc')));END;
CREATE TRIGGER IF NOT EXISTS pos_allocation_range_revoke_update_v2 AFTER UPDATE ON documents WHEN NEW.collection_name='fiscalRanges' BEGIN UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND EXISTS(SELECT 1 FROM json_each(authority_json,'$.allocations') m WHERE json_extract(m.value,'$.fiscalRangeId')=NEW.doc_id AND (json_extract(NEW.data,'$.isActive') IS NOT 1 OR json_extract(NEW.data,'$.type') IS NOT json_extract(m.value,'$.ncfType') OR json_extract(NEW.data,'$.prefix') IS NOT json_extract(m.value,'$.prefix') OR json_extract(NEW.data,'$.startNumber') IS NOT json_extract(m.value,'$.rangeStart') OR json_extract(NEW.data,'$.endNumber') IS NOT json_extract(m.value,'$.rangeEnd') OR nullif(json_extract(NEW.data,'$.expiryDate'),'') IS NOT json_extract(m.value,'$.expiryDate')));END;
CREATE TRIGGER IF NOT EXISTS pos_allocation_member_revoke_update_v2 AFTER UPDATE ON documents WHEN NEW.collection_name='fiscalAllocations' BEGIN UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE revoked=0 AND EXISTS(SELECT 1 FROM json_each(authority_json,'$.allocations') m WHERE json_extract(m.value,'$.allocationId')=NEW.doc_id AND (json_extract(NEW.data,'$.status') NOT IN('ACTIVE','EXHAUSTED') OR json_extract(NEW.data,'$.releasedAt') IS NOT NULL OR json_extract(NEW.data,'$.terminalId') IS NOT json_extract(authority_json,'$.scope.terminalId') OR json_extract(NEW.data,'$.fiscalRangeId') IS NOT json_extract(m.value,'$.fiscalRangeId') OR json_extract(NEW.data,'$.ncfType') IS NOT json_extract(m.value,'$.ncfType') OR json_extract(NEW.data,'$.reservedStart') IS NOT json_extract(m.value,'$.start') OR json_extract(NEW.data,'$.reservedEnd') IS NOT json_extract(m.value,'$.end')));END;
`;
const row=async(sql:SQL,query:string,params:any[]=[])=> (await sql.query(query,params)).values?.[0];
/** Support trace of a quarantined grant, once per cause; never mutates fiscal storage. */
let lastQuarantineTrace='';
const traceQuarantine=(code:string)=>{if(lastQuarantineTrace===code)return;lastQuarantineTrace=code;try{recordCheckoutTrace('OFFLINE_RESERVE_QUARANTINED',`allocation ${code}`);}catch{/* best effort */}};
const document=async<T>(sql:SQL,name:string,id:string):Promise<T>=>{const value=await row(sql,'SELECT data FROM documents WHERE collection_name=? AND doc_id=?',[name,id]);if(!value)allocationFail('OFFLINE_FISCAL_ALLOCATION_REQUIRED');return JSON.parse(value.data);};

async function readAllocationDocuments(sql: SQL, keys: readonly (readonly [string, string])[]) {
 const result = await sql.query(
  `SELECT collection_name, data FROM documents WHERE ${keys.map(() => '(collection_name=? AND doc_id=?)').join(' OR ')}`,
  keys.flat(),
 );
 // Each batch requests at most one document per collection.
 return new Map<string, string>((result.values || []).map(value => [value.collection_name, value.data]));
}

function requireAllocationDocument<T>(data: string | undefined): T {
 if (data === undefined) allocationFail('OFFLINE_FISCAL_ALLOCATION_REQUIRED');
 return JSON.parse(data);
}


async function assertDirectAllocationCharge(sql:SQL,cart:any,local:OfflineFiscalLocalAuthority):Promise<void>{
 if(cart.fiscalSaleContext||cart.serviceChargeAmount===undefined||cart.serviceChargeAmount===0)return;
 const config=await document<BusinessConfig>(sql,'config','current');
 const version=cart.items?.[0]?.v3SaleAuthority?.syncVersion;
 if(!Number.isSafeInteger(version))allocationFail('OFFLINE_FISCAL_DIRECT_TIP_INVALID');
 const records=(await sql.query('SELECT record_json FROM master_v3_taxes WHERE sync_version=? AND active=1 ORDER BY tax_id',[version])).values||[];
 const taxes=records.map(row=>{const raw=JSON.parse(row.record_json);return {...raw,type:raw.type==='SALES'?'VAT':raw.type};});
 if(cart.items.some((line:any)=>(line.appliedTaxIds||[]).some((id:string)=>!taxes.some(row=>row.id===id))))allocationFail('OFFLINE_FISCAL_DIRECT_TIP_INVALID');
 if(cart.taxExempt){const customer=cart.customerId?await document<any>(sql,'customers',cart.customerId):null;if(customer?.isTaxExempt!==true)allocationFail('OFFLINE_FISCAL_DIRECT_TIP_INVALID');}
 assertDirectFiscalCharge({...cart,terminalId:local.scope.terminalId,customerSnapshot:{isTaxExempt:cart.taxExempt===true}}, {...config,taxes});
}
export async function saveAllocation(sql:SQL,value:OfflineFiscalAllocation,local:OfflineFiscalLocalAuthority,serverTime:string):Promise<void>{
 await validateOfflineFiscalAllocation(value,local);const now=Date.now(),server=Date.parse(serverTime);
 if(!Number.isFinite(server)||server<Date.parse(value.issuedAt))allocationFail('OFFLINE_FISCAL_CLOCK_INVALID');
 const previous=await row(sql,`SELECT a.*, COALESCE(c.server_offset_ms,a.server_offset_ms) AS effective_offset_ms
   FROM pos_offline_fiscal_allocations_v2 a
   LEFT JOIN pos_offline_fiscal_clock_refresh_v2 c USING (authorization_id)
   WHERE a.authorization_id=?`,[value.authorizationId]);
 if(previous){if(previous.authority_json!==JSON.stringify(value)||previous.revoked)allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
  // A grant downloaded by an older build carries a hash that mixed the rotating token; the same
  // fiscal identity keeps it valid, and the immutable row is never rewritten.
  if(previous.binding_hash!==local.bindingHash&&!offlineFiscalRecordIdentityMatches(local,value))allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
  const incomingOffset=server-now;
  if(now>=previous.max_local_ms && Math.abs(incomingOffset)<=ALLOCATION_CLOCK_SAMPLE_TOLERANCE_MS &&
     previous.effective_offset_ms>ERP_FISCAL_FUTURE_WINDOW_MS &&
     previous.effective_offset_ms-incomingOffset>ERP_FISCAL_FUTURE_WINDOW_MS){
   // Keep the time in existing payment evidence and the original grant intact.
   await sql.run(`INSERT INTO pos_offline_fiscal_clock_refresh_v2(authorization_id,local_sample_ms,server_offset_ms)
     VALUES(?,?,?) ON CONFLICT(authorization_id) DO UPDATE SET
     local_sample_ms=excluded.local_sample_ms, server_offset_ms=excluded.server_offset_ms
     WHERE excluded.local_sample_ms>=local_sample_ms`,[value.authorizationId,now,incomingOffset],false);
  }
  return;
 }
 await sql.run("UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE scope_key=? AND authorization_id<>? AND (binding_hash<>? OR json_extract(authority_json,'$.bindingFingerprint')<>? OR EXISTS(SELECT 1 FROM json_each(authority_json,'$.allocations') old WHERE NOT EXISTS(SELECT 1 FROM json_each(?) incoming WHERE json_extract(old.value,'$.allocationId') IS json_extract(incoming.value,'$.allocationId') AND json_extract(old.value,'$.fiscalRangeId') IS json_extract(incoming.value,'$.fiscalRangeId') AND json_extract(old.value,'$.ncfType') IS json_extract(incoming.value,'$.ncfType') AND json_extract(old.value,'$.prefix') IS json_extract(incoming.value,'$.prefix') AND json_extract(old.value,'$.padding') IS json_extract(incoming.value,'$.padding') AND json_extract(old.value,'$.start') IS json_extract(incoming.value,'$.start') AND json_extract(old.value,'$.end') IS json_extract(incoming.value,'$.end') AND json_extract(old.value,'$.rangeStart') IS json_extract(incoming.value,'$.rangeStart') AND json_extract(old.value,'$.rangeEnd') IS json_extract(incoming.value,'$.rangeEnd') AND json_extract(old.value,'$.expiryDate') IS json_extract(incoming.value,'$.expiryDate'))))",[fiscalWorkflowScopeKey(local.scope),value.authorizationId,local.bindingHash,value.bindingFingerprint,JSON.stringify(value.allocations)],false);
 await sql.run('INSERT INTO pos_offline_fiscal_allocations_v2(authorization_id,scope_key,authority_json,binding_hash,server_offset_ms,max_local_ms)VALUES(?,?,?,?,?,?)',[value.authorizationId,fiscalWorkflowScopeKey(local.scope),JSON.stringify(value),local.bindingHash,server-now,now],false);
}
/** Pure read by default: `advanceClock` is only set by the checkout/commit paths. A grant whose fiscal
 * identity differs from the current one is quarantined in memory instead of being revoked here. */
export async function readAllocation(sql:SQL,local:OfflineFiscalLocalAuthority,id?:string,recovery=false,advanceClock=false):Promise<{authority:OfflineFiscalAllocation;now:number;legacyBinding:boolean}|null>{
 const rows=(await sql.query(`SELECT a.*, c.local_sample_ms, COALESCE(c.server_offset_ms,a.server_offset_ms) AS effective_offset_ms
  FROM pos_offline_fiscal_allocations_v2 a
  LEFT JOIN pos_offline_fiscal_clock_refresh_v2 c USING (authorization_id)
  WHERE a.scope_key=? ORDER BY a.rowid DESC`,[fiscalWorkflowScopeKey(local.scope)])).values||[];
 let quarantined=false;
 for(const saved of rows){if(id&&saved.authorization_id!==id)continue;if(saved.revoked)allocationFail('OFFLINE_FISCAL_AUTHORITY_REVOKED');
  let value:OfflineFiscalAllocation;try{value=JSON.parse(saved.authority_json) as OfflineFiscalAllocation;}catch{quarantined=true;traceQuarantine('UNREADABLE_ROW');continue;}
  const legacyBinding=saved.binding_hash!==local.bindingHash;
  if(legacyBinding&&!offlineFiscalRecordIdentityMatches(local,value)){quarantined=true;traceQuarantine('AUTHORITY_CHANGED');continue;}
  try{await validateOfflineFiscalAllocation(value,local);}catch(error){if(legacyBinding){quarantined=true;traceQuarantine('OFFLINE_FISCAL_ALLOCATION_INVALID');continue;}throw error;}
  const now=Date.now();if(now<Math.max(saved.max_local_ms,saved.local_sample_ms ?? 0)&&!recovery)allocationFail('OFFLINE_FISCAL_CLOCK_ROLLBACK');
  if(advanceClock&&now>=saved.max_local_ms)await sql.run('UPDATE pos_offline_fiscal_allocations_v2 SET max_local_ms=? WHERE authorization_id=?',[now,value.authorizationId],false);
  return {authority:value,now:now+saved.effective_offset_ms,legacyBinding};
 }
 if(quarantined)allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
 return null;
}
/** Un buffer nuevo nunca puede arrancar por debajo de un NCF que esta caja ya emitió.
 *  El ERP puede sincronizar un nextNumber atrasado (reclamos offline V2 que no movieron
 *  su contador) y reutilizar un número emitido es ilegal: el libro nativo inmutable lo
 *  rechazaría con NATIVE_FISCAL_NUMBER_ALREADY_ISSUED al cobrar.
 *  Se acota al mismo rango fiscal: un rango nuevo no hereda numeración ajena. */
async function issuedSequenceFloor(sql:SQL,fiscalRangeId:string,issuerRnc:string,prefix:string):Promise<number>{
 const rows=(await sql.query("SELECT MAX(CAST(json_extract(data,'$.number') AS INTEGER)) AS last FROM documents WHERE collection_name='nativeFiscalReservations' AND json_extract(data,'$.fiscalRangeId')=? AND UPPER(TRIM(json_extract(data,'$.issuerRnc')))=UPPER(TRIM(?)) AND json_extract(data,'$.prefix')=?",[fiscalRangeId,issuerRnc,prefix])).values||[];
 const last=Number(rows[0]?.last);
 return Number.isSafeInteger(last)&&last>0?last+1:1;
}
/** A lagging ERP snapshot can replace only the local end+1 reservation marker.
 * Prove the current cursor from the immutable receipt before planning its restoration. */
async function canRestoreRetainedBlockMarker(
 sql:SQL,authority:OfflineFiscalAllocation,member:OfflineFiscalAllocationMember,
 allocation:FiscalAllocation,buffer:LocalFiscalBuffer,bufferDocumentId:string,config:BusinessConfig,
):Promise<boolean>{
 if(member.ncfType!=='E32'||allocation.status!=='ACTIVE'||allocation.id!==member.allocationId
  ||!Number.isSafeInteger(allocation.nextNumber)||allocation.nextNumber<member.start
  ||!Number.isSafeInteger(buffer.currentNumber)||buffer.currentNumber<=member.start
  ||allocation.nextNumber>buffer.currentNumber||buffer.currentNumber>member.end
  ||buffer.id!==bufferDocumentId||buffer.type!==member.ncfType||buffer.prefix!==member.prefix
  ||buffer.terminalId!==authority.scope.terminalId||buffer.allocationId!==member.allocationId
  ||buffer.fiscalRangeId!==member.fiscalRangeId||buffer.endNumber!==member.end
  ||(buffer.expiryDate||null)!==member.expiryDate||fiscalIssuerRnc(config)!==authority.issuerRnc)return false;

 const previousNumber=buffer.currentNumber-1;
 const previousNcf=formatFiscalNumber(buffer.type,member.prefix,previousNumber);
 const receiptId=JSON.stringify(['DOMINICAN_ECF_V1',authority.issuerRnc,previousNcf]);
 const saved=await row(sql,"SELECT data FROM documents WHERE collection_name='nativeFiscalReservations' AND doc_id=?",[receiptId]);
 if(!saved)return false;
 const receipt=JSON.parse(saved.data);
 if(receipt.id!==receiptId||receipt.ncf!==previousNcf||receipt.number!==previousNumber
  ||receipt.issuerRnc!==authority.issuerRnc||receipt.identityStatus!=='PROVEN_ISSUER_RNC'||receipt.prefix!==member.prefix
  ||typeof receipt.transactionId!=='string'||!receipt.transactionId
  ||receipt.tenantId!==authority.scope.tenantId||receipt.companyId!==authority.scope.companyId
  ||receipt.terminalId!==authority.scope.terminalId||receipt.allocationId!==member.allocationId
  ||receipt.fiscalRangeId!==member.fiscalRangeId)return false;

 return await issuedSequenceFloor(sql,member.fiscalRangeId,authority.issuerRnc,member.prefix)===buffer.currentNumber;
}
export async function readAllocationSelection(sql:SQL,authority:OfflineFiscalAllocation,type:string,time:number,selection?:OfflineFiscalAllocationSelection,allocationId?:string,checkedConfig?:BusinessConfig){
 if(selection&&selection.environment!==undefined&&selection.environment!==authority.environment)allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
 const members=authority.allocations.filter(a=>a.ncfType===type&&(!selection||a.allocationId===selection.allocationId)&&(!allocationId||a.allocationId===allocationId));
 if(!members.length)allocationFail('OFFLINE_FISCAL_ALLOCATION_REQUIRED');
 let expired=false;
 const config=checkedConfig ?? await document<BusinessConfig>(sql,'config','current');
 for(const member of members){try{assertAllocationMemberTime(member,time);}catch{expired=true;continue;}
  const documents = (await measureSettingsReturnQa('fiscal.allocationMemberRead', () => sql.query(`
    SELECT collection_name, doc_id, data FROM documents WHERE collection_name='fiscalAllocations' AND doc_id=?
    UNION ALL
    SELECT collection_name, doc_id, data FROM documents WHERE collection_name='fiscalRanges' AND doc_id=?
    UNION ALL
    SELECT collection_name, doc_id, data FROM documents WHERE collection_name='localFiscalBuffer' AND json_extract(data,'$.allocationId')=?
  `, [member.allocationId, member.fiscalRangeId, member.allocationId]))).values || [];
  const allocationRow = documents.find(document => document.collection_name === 'fiscalAllocations');
  const rangeRow = documents.find(document => document.collection_name === 'fiscalRanges');
  if (!allocationRow || !rangeRow) allocationFail('OFFLINE_FISCAL_ALLOCATION_REQUIRED');
  const allocation: FiscalAllocation = JSON.parse(allocationRow.data);
  const range: FiscalRangeDGII = JSON.parse(rangeRow.data);
  if(allocation.terminalId!==authority.scope.terminalId||!['ACTIVE','EXHAUSTED'].includes(allocation.status)||allocation.releasedAt||allocation.reservedStart!==member.start||allocation.reservedEnd!==member.end||allocation.fiscalRangeId!==member.fiscalRangeId||range.isActive!==true||range.type!==type||range.prefix!==member.prefix||range.startNumber!==member.rangeStart||range.endNumber!==member.rangeEnd||(range.expiryDate||null)!==member.expiryDate)allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
  const buffers = documents.filter(document => document.collection_name === 'localFiscalBuffer');
  if(buffers.length>1)allocationFail('OFFLINE_FISCAL_ALLOCATION_REQUIRED');
  const createBuffer=buffers.length===0;
  /** end+1 es la marca de "bloque ya reservado localmente", no un puntero real. Sin
   *  recibos locales que prueben lo emitido no se reinicia el bloque: se conserva el
   *  puntero y la caja falla cerrada en vez de reemitir números de otro equipo. */
  const freshStart=async()=>{
   const floor=await issuedSequenceFloor(sql,member.fiscalRangeId,authority.issuerRnc,member.prefix);
   const pointer=Number(allocation.nextNumber)||member.start;
   const erpPointer=pointer<=member.end?pointer:(floor>1?member.start:pointer);
   return Math.max(erpPointer,floor,member.start);
  };
  let buffer:LocalFiscalBuffer;
  if(createBuffer){const start=await freshStart();buffer={id:'V2-'+allocation.id,type:type as any,prefix:member.prefix,currentNumber:start,startNumber:start,endNumber:member.end,expiryDate:member.expiryDate||'',terminalId:authority.scope.terminalId,allocationId:allocation.id,fiscalRangeId:range.id};}
  else buffer=JSON.parse(buffers[0].data);
  const refillBuffer=!createBuffer&&buffer.currentNumber>buffer.endNumber&&allocation.nextNumber<=member.end&&allocation.nextNumber>buffer.endNumber;
  if(refillBuffer){const start=await freshStart();buffer={...buffer,currentNumber:start,startNumber:start,endNumber:member.end};}
  const restoreRetainedBlockMarker=!createBuffer&&!refillBuffer
   &&await canRestoreRetainedBlockMarker(sql,authority,member,allocation,buffer,buffers[0].doc_id,config);
  const reserveAllocation=createBuffer||refillBuffer||restoreRetainedBlockMarker;
  const reservedAllocation=reserveAllocation?{...allocation,nextNumber:member.end+1}:allocation;
  if(buffer.currentNumber>Math.min(buffer.endNumber,member.end))continue;
  const ncf=formatFiscalNumber(type as any,member.prefix,buffer.currentNumber);
  if(selection&&(selection.bufferId!==buffer.id||selection.sequence!==buffer.currentNumber||selection.ncf!==ncf))allocationFail('OFFLINE_FISCAL_NUMBER_OWNER_CONFLICT');
  const nextBuffer={...validateFiscalBufferReservation({business:config,terminalId:authority.scope.terminalId,type:type as any,buffer:{...buffer,expiryDate:''},allocation:reservedAllocation,range:{...range,expiryDate:''},ncf}),expiryDate:buffer.expiryDate};
  const issuance=snapshotFiscalIssuance(config,range,allocation,buffer,ncf);
  return {config,buffer,allocation,range,nextBuffer,issuance,createBuffer,restoreRetainedBlockMarker,reserveAllocation,reservedAllocation,remaining:buffer.endNumber-buffer.currentNumber+1+Math.max(0,member.end-Math.max(reservedAllocation.nextNumber,buffer.endNumber+1)+1),selection:{authorizationId:authority.authorizationId,authorityHash:authority.authorityHash,environment:authority.environment,allocationId:member.allocationId,fiscalRangeId:member.fiscalRangeId,ncf,ncfType:type,sequence:buffer.currentNumber,bufferId:buffer.id} as OfflineFiscalAllocationSelection};
 }
 allocationFail(expired?'OFFLINE_FISCAL_RANGE_EXPIRED':'OFFLINE_FISCAL_RANGE_EXHAUSTED');
}
async function assertRetainedBlockMarkerOwner(sql:SQL,allocationId:string,checkoutId?:string):Promise<void>{
 const otherOwner=await row(sql,`SELECT checkout_id FROM pos_fiscal_pending_numbers_v2
  WHERE allocation_id=? AND state IN('PREPARED','EFFECT_POSSIBLE')${checkoutId?' AND checkout_id<>?':''} LIMIT 1`,
  checkoutId?[allocationId,checkoutId]:[allocationId]);
 if(otherOwner)allocationFail('OFFLINE_FISCAL_NUMBER_OWNER_CONFLICT');
}
export async function prepareAllocationCheckout(sql:SQL,local:OfflineFiscalLocalAuthority,cartIdentity:string,operationId:string,context?:TableFiscalSaleContext,dispatchJoint=false):Promise<FiscalWorkflowCheckoutV2>{
 if((await sql.query("SELECT 1 FROM pos_fiscal_pending_numbers_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id WHERE p.state='ABANDONED' AND c.scope_key=? AND json_extract(c.checkout_json,'$.operationId')=?",[fiscalWorkflowScopeKey(local.scope),operationId])).values?.length)operationId=createUuid();
 const key=fiscalWorkflowScopeKey(local.scope),current=await row(sql,'SELECT c.checkout_json FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id WHERE p.scope_key=?',[key]);
 if(current){const saved=JSON.parse(current.checkout_json) as FiscalWorkflowCheckoutV2;
  if(saved.phase==='COMMITTED'||saved.phase==='ACKNOWLEDGED'&&saved.operationId===operationId)return saved;
  if(saved.phase==='ACKNOWLEDGED'){await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=?',[key],false);}
  else if(saved.cartIdentity===cartIdentity&&saved.operationId===operationId&&saved.allocation){await assertAllocationCheckout(sql,saved,saved.phase==='EFFECT_POSSIBLE',true);return saved;}
  else if(saved.allocation&&saved.phase==='PREPARED'&&!saved.paymentIds.length&&!saved.localTenderDraft){
   if(JSON.parse(saved.cartIdentity).fiscalType==='E34')allocationFail('FISCAL_RETURN_RECOVERY_REQUIRED');
   await retireOfflineAllocation(sql,saved);
   operationId=createUuid();

  }else allocationFail('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
 }
 const proof=await readAllocation(sql,local,undefined,false,true);if(!proof)allocationFail('OFFLINE_FISCAL_ALLOCATION_REQUIRED');
 let cart:any;try{cart=JSON.parse(cartIdentity);}catch{allocationFail();}if(context)validateTableFiscalSaleContext(context);
 if(!Array.isArray(cart.items)||!cart.items.length||cart.items.some((line:any)=>!line.id||!line.cartId||!Number.isFinite(line.quantity)||line.quantity<=0||!Number.isFinite(line.price)||line.price<0||line.articleFormat&&!dispatchJoint||line.recipeDetails?.length)||JSON.stringify(context)!==JSON.stringify(cart.fiscalSaleContext))allocationFail('OFFLINE_FISCAL_SOURCE_UNSUPPORTED');
 if(cart.fiscalType==='E34'||cart.documentType==='REFUND'){
  if(typeof cart.originalTransactionId!=='string'||!cart.originalTransactionId)allocationFail('OFFLINE_FISCAL_REFUND_ORIGINAL_REQUIRED');
  const retainedOriginal=await row(sql,"SELECT doc_id FROM documents WHERE collection_name IN('transactions','transactionHistory') AND doc_id=?",[cart.originalTransactionId]);
  if(!retainedOriginal)allocationFail('OFFLINE_FISCAL_REFUND_ORIGINAL_RETAINED');
 }
 await assertDirectAllocationCharge(sql,cart,local);
 await assertNoPendingAllocationTable(sql,local.scope,context);
 const planned=await readAllocationSelection(sql,proof.authority,cart.fiscalType,proof.now);
 if(planned.restoreRetainedBlockMarker)await assertRetainedBlockMarkerOwner(sql,planned.allocation.id);
 await planNativeFiscalReceipt(async<T>(query:string,params:any[])=>(await sql.query(query,params)).values as T[]||[],planned.config,planned.buffer,planned.selection.ncf,{transactionId:'pending',requireIssuer:true});
 const checkout:FiscalWorkflowCheckoutV2={checkoutId:createUuid(),operationId,transactionId:createUuid(),scopeKey:key,cartIdentity,permit:null,allocation:planned.selection,phase:'PREPARED',paymentIds:[],allocationIssuance:planned.issuance,offlineBindingHash:local.bindingHash,offlineSaleDate:new Date(proof.now).toISOString(),...(context?{fiscalSaleContext:context}:{})};
 await sql.run("INSERT INTO pos_fiscal_pending_numbers_v2(checkout_id,transaction_id,authorization_id,issuer_rnc,environment,account_key,buffer_id,allocation_id,ncf,sequence,state)VALUES(?,?,?,?,?,?,?,?,?,?,'PREPARED')",[checkout.checkoutId,checkout.transactionId,proof.authority.authorizationId,proof.authority.issuerRnc,proof.authority.environment,context?JSON.stringify([local.scope.tenantId,local.scope.companyId,local.scope.storeId,context.accountId]):null,planned.buffer.id,planned.allocation.id,planned.selection.ncf,planned.selection.sequence],false);
 await sql.run("INSERT INTO pos_fiscal_checkouts_v2(checkout_id,transaction_id,scope_key,cart_identity,permit_id,checkout_json,phase)VALUES(?,?,?,?,NULL,?,'PREPARED')",[checkout.checkoutId,checkout.transactionId,key,cartIdentity,JSON.stringify(checkout)],false);
 await sql.run('INSERT INTO pos_fiscal_checkout_current_v2(scope_key,checkout_id)VALUES(?,?)',[key,checkout.checkoutId],false);return checkout;
}
/** Pure by default: only reserving, taking a payment or committing passes `advanceClock=true`, so
 * diagnostics/readiness/COBRAR guards never advance `max_local_ms`.
 */
export async function assertAllocationCheckout(sql:SQL,checkout:FiscalWorkflowCheckoutV2,recovery=false,advanceClock=false){
 if(!checkout.allocation)allocationFail();
 const configRow=await row(sql,'SELECT data FROM documents WHERE collection_name=? AND doc_id=?',['config','current']);
 const config=requireAllocationDocument<BusinessConfig>(configRow?.data);
 const local=await offlineFiscalAuthorityFromConfig(config),proof=await readAllocation(sql,local,checkout.allocation.authorizationId,recovery,advanceClock);
 if(!recovery)await assertDirectAllocationCharge(sql,JSON.parse(checkout.cartIdentity),local);
 if(!proof||proof.authority.authorityHash!==checkout.allocation.authorityHash)allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
 // A legacy binding hash belongs to the same fiscal identity when the immutable grant/claim just validated
 // above matches; nothing else re-derives a hash that used to mix the rotating device token.
 if(checkout.offlineBindingHash!==local.bindingHash&&!proof.legacyBinding)allocationFail('OFFLINE_FISCAL_AUTHORITY_CHANGED');
 const claim=await row(sql,'SELECT * FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?',[checkout.checkoutId]);
 if(!claim||claim.transaction_id!==checkout.transactionId||claim.authorization_id!==proof.authority.authorizationId||claim.environment!==proof.authority.environment||claim.ncf!==checkout.allocation.ncf||claim.sequence!==checkout.allocation.sequence||claim.allocation_id!==checkout.allocation.allocationId||!['PREPARED','EFFECT_POSSIBLE'].includes(claim.state))allocationFail('OFFLINE_FISCAL_NUMBER_OWNER_CONFLICT');
 const at=recovery?Date.parse(checkout.offlineEffectAt||''):proof.now;
 if(!Number.isFinite(at)||at<Date.parse(proof.authority.issuedAt))allocationFail('OFFLINE_FISCAL_CLOCK_INVALID');
 // This caller holds the same native transaction through selection and validation.
 const planned=await readAllocationSelection(sql,proof.authority,checkout.allocation.ncfType,at,checkout.allocation,undefined,config);
 if(planned.restoreRetainedBlockMarker)await assertRetainedBlockMarkerOwner(sql,planned.allocation.id,checkout.checkoutId);
 return {...proof,planned,configData:configRow.data as string};
}
/** Historical identity proof only: no current availability, clock or pricing reads. */
async function dispatchBaseCatalogues(sql:SQL,checkout:FiscalWorkflowCheckoutV2,source:Transaction,eventId:string):Promise<Map<string,any>>{
 const rows=(await sql.query("SELECT p.source_json,p.pool_id,pl.quota_id,pl.quantity_minor,q.authority_json,q.authority_hash,d.witness_hash FROM pos_dispatch_precharge_v1 p JOIN pos_dispatch_precharge_lines_v1 pl ON pl.checkout_id=p.checkout_id JOIN pos_dispatch_quota_v1 q ON q.id=pl.quota_id AND q.pool_id=p.pool_id JOIN pos_dispatch_quota_delivery_v1 d ON d.quota_id=q.id WHERE p.checkout_id=? AND p.transaction_id=? AND p.event_id=? AND p.phase='COMMITTED'",[checkout.checkoutId,source.id,eventId])).values||[];
 const result=new Map<string,any>();
 if(!rows.length)return result;
 const retained=JSON.parse(rows[0].source_json),descriptor=retained.companyDispatchSource,fiscalScope=JSON.parse(checkout.scopeKey);
 for(const line of source.items){
  const matches=descriptor?.lines?.filter((entry:any)=>entry.cartId===line.cartId)||[];
  if(matches.length!==1)continue;
  const allocations=matches[0].quotaAllocations;
  if(!Array.isArray(allocations)||!allocations.length||new Set(allocations.map((a:any)=>a.quotaId)).size!==allocations.length)continue;
  let catalog:any,scope:any,valid=true;
  for(const allocation of allocations){
   const entries=rows.filter(row=>row.quota_id===allocation.quotaId);
   if(entries.length!==1){valid=false;break;}
   const entry=entries[0],authority=JSON.parse(entry.authority_json);
   if(['tenantId','companyId','storeId','terminalId','deviceId'].some(key=>authority.scope?.[key]!==fiscalScope[key])||authority.catalogSource?.commercialItem?.id!==line.id||authority.id!==allocation.quotaId||entry.authority_hash!==allocation.authorityHash||entry.witness_hash!==allocation.deliveryWitnessHash||Number(entry.quantity_minor)<allocation.quantityMinor||authority.itemId!==line.id||String(authority.dimensions?.variantId||'')!==String(line.variantId||'')||canonicalDispatchJSON(authority.dimensions)!==canonicalDispatchJSON(allocation.dimensions)||authority.scope?.bindingId!==descriptor.bindingId||authority.scope?.generation!==descriptor.generation||catalog&&canonicalDispatchJSON(catalog)!==canonicalDispatchJSON(authority.catalogSource)||scope&&canonicalDispatchJSON(scope)!==canonicalDispatchJSON(authority.scope)){valid=false;break;}
   catalog=authority.catalogSource;scope=authority.scope;
  }
  if(valid&&catalog)result.set(line.cartId,catalog);
 }
 return result;
}
function allocationLineFormatMatches(old:any,line:any,catalog:any):boolean{
 if(canonicalDispatchJSON(old.articleFormat)===canonicalDispatchJSON(line.articleFormat))return true;
 if(old.articleFormat!=null||!catalog)return false;
 const derived=issuedBaseLine(old,catalog);
 return derived!==old&&derived.articleFormat?.factor===1&&derived.baseQuantity===old.quantity&&line.baseQuantity===derived.baseQuantity&&canonicalDispatchJSON(derived.articleFormat)===canonicalDispatchJSON(line.articleFormat);
}
const allocationSelectionTuple=(line:any)=>[line.restaurantConfig,line.selected_combo_items,line.selected_modifiers,line.selected_fraction_parts,line.note,line.variantId,line.variantSku,line.trackingData];
/** Caller owns the native financial transaction. Never allocates or commits independently. */
export async function consumeAllocationNumber(sql:SQL,checkout:FiscalWorkflowCheckoutV2,source:Transaction,eventId:string):Promise<void>{
 const proof=await assertAllocationCheckout(sql,checkout,checkout.phase==='EFFECT_POSSIBLE',true),selection=checkout.allocation!;
 // Formats use the reservation writer only when this very transaction has
 // already consumed and sealed its genuine native dispatch preparation.
 let reservedDispatch=false;
 if(source.inventoryEffectsContract==='WAREHOUSE_RESERVATION_V1'){
  const capture=await row(sql,"SELECT nc.source_snapshot_json FROM pos_dispatch_native_capture_v1 nc JOIN pos_dispatch_precharge_v1 p ON p.checkout_id=nc.checkout_id WHERE nc.checkout_id=? AND nc.transaction_id=? AND nc.event_id=? AND p.phase='COMMITTED' AND p.event_id=nc.event_id",[checkout.checkoutId,source.id,eventId]);
  if(!capture||canonicalDispatchJSON(JSON.parse(capture.source_snapshot_json))!==canonicalDispatchJSON(source))allocationFail('OFFLINE_FISCAL_DISPATCH_CAPTURE_REQUIRED');
  reservedDispatch=true;
 }
 const baseCatalogues=reservedDispatch?await dispatchBaseCatalogues(sql,checkout,source,eventId):new Map<string,any>();
 const cart=JSON.parse(checkout.cartIdentity),money=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?Math.round(v*100):NaN;
 const returnProfile=source.documentType==='REFUND' && Boolean((await sql.query("SELECT 1 AS owned FROM pos_fiscal_return_attempts_v1 WHERE transaction_id=? AND phase='COMMITTED'",[source.id])).values?.length);
 const sourcePaymentIds=new Set(source.payments.map(p=>p.id)),currentPaymentIds=new Set(checkout.paymentIds),priorPartPaymentIds=new Set<string>();
 const accountId=checkout.fiscalSaleContext?.accountId||source.restaurantOrderId;
 if(accountId){const ticketRows=(await sql.query("SELECT data FROM documents WHERE collection_name='parkedTickets' AND doc_id=?",[accountId])).values||[];const ticket=ticketRows[0]&&(ticketRows[0] as {data?:unknown}).data?JSON.parse(String((ticketRows[0] as {data:unknown}).data)):null;for(const part of ticket?.paymentFraction?.parts||[])if(part.status==='PAID'&&part.receiptId)for(const paymentId of part.paymentIDs||[])priorPartPaymentIds.add(String(paymentId));}
 if(checkout.localConfirmedPayments&&!sameLocalTenderSnapshot(checkout.localConfirmedPayments,source.payments))allocationFail('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
 if(checkout.manualCashPayment&&!sameRetainedManualCash(checkout.manualCashPayment,source.payments.find(payment=>payment.id===checkout.manualCashPayment!.id)))allocationFail('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
 const paymentSetOk=sourcePaymentIds.size===source.payments.length&&source.payments.every(p=>currentPaymentIds.has(p.id)||priorPartPaymentIds.has(p.id))&&[...new Set([...currentPaymentIds,...priorPartPaymentIds])].every(id=>sourcePaymentIds.has(id));

 if(checkout.phase!=='EFFECT_POSSIBLE'||!paymentSetOk||(source.documentType!=='TICKET'&&source.documentType!=='REFUND')||(source.documentType==='REFUND'&&(!source.originalTransactionId||source.ncfType!=='E34'))||(source.documentType==='TICKET'&&source.originalTransactionId)||source.reservationId||source.v3ReservationClaimId||source.v3RestoredTicketId||!returnProfile&&source.payments.length===0||source.payments.some(p=>!['CASH','CARD','QR','WALLET','ADVANCE','OTHER','CREDIT','STORE_CREDIT','UBER_EATS',...(returnProfile?['TRANSFER']:[])].includes(p.method))||!returnProfile&&money(Number(source.pendingBalance||0))!==source.payments.filter(p=>p.method==='CREDIT').reduce((sum,p)=>sum+money(p.amount),0)||source.items.length!==cart.items.length||source.items.some(line=>line.quantity<=0||line.articleFormat&&!reservedDispatch||line.recipeDetails?.length||cart.items.filter((old:any)=>old.id===line.id&&old.cartId===line.cartId&&old.quantity===line.quantity&&old.price===line.price&&(!reservedDispatch||allocationLineFormatMatches(old,line,baseCatalogues.get(line.cartId)))&&(reservedDispatch||returnProfile?canonicalDispatchJSON(allocationSelectionTuple(old))===canonicalDispatchJSON(allocationSelectionTuple(line)):JSON.stringify(allocationSelectionTuple(old))===JSON.stringify(allocationSelectionTuple(line)))).length!==1)||(source.customerId||null)!==(cart.customerId||null)||source.ncfType!==cart.fiscalType||money(source.netAmount)+money(source.taxAmount)+money(Number(source.serviceChargeAmount||0))!==money(source.total)||source.payments.filter(p=>p.method!=='CREDIT').reduce((sum,p)=>sum+money(p.amountApplied??p.appliedAmount??p.amount),0)+money(Number(source.pendingBalance||0))+(returnProfile?money(Number(source.returnSettlementV1?.customerCreditAmount||0)):0)!==money(source.total)||!checkout.fiscalSaleContext&&Number(source.serviceChargeAmount||0)!==Number(cart.serviceChargeAmount||0))allocationFail('OFFLINE_FISCAL_SOURCE_UNSUPPORTED');
 if(!checkout.fiscalSaleContext&&Number(source.serviceChargeAmount||0)>0){
  if(JSON.stringify(source.serviceTaxPolicySnapshot)!==JSON.stringify(cart.serviceTaxPolicySnapshot)||source.serviceType!==cart.serviceType||Number(source.discountAmount||0)!==Number(cart.discountAmount||0)||Boolean(source.customerSnapshot?.isTaxExempt)!==Boolean(cart.taxExempt))allocationFail('OFFLINE_FISCAL_DIRECT_TIP_INVALID');
 }
 if(checkout.fiscalSaleContext&&Number(source.serviceChargeAmount||0)>0){
  const policy=source.serviceTaxPolicySnapshot,assignedBase=(source.taxBreakdown||[]).filter(r=>r.type==='SERVICE_CHARGE').reduce((sum,r)=>sum+money(r.taxableBase),0);
  if(policy?.legalTip?.enabled!==true||policy.legalTip.percentage!==10||money(Number(source.serviceChargeAmount))!==Math.round((money(source.netAmount)-assignedBase)*.1))allocationFail('OFFLINE_FISCAL_TABLE_TIP_UNSUPPORTED');
 }
 if(source.id!==checkout.transactionId||source.ncf!==selection.ncf||source.ncfType!==selection.ncfType||source.fiscalEnvironment!==proof.authority.environment||source.fiscalProvider!=='MSELLER'||source.fiscalMode!=='ECF'||source.fiscalAllocationAuthorizationId!==selection.authorizationId||source.date!==checkout.offlineSaleDate||JSON.stringify(source.fiscalSaleContext)!==JSON.stringify(checkout.fiscalSaleContext)||JSON.stringify(source.fiscalIssuance)!==JSON.stringify(checkout.allocationIssuance)||JSON.stringify({...source.fiscalIssuance,capturedAt:''})!==JSON.stringify({...proof.planned.issuance,capturedAt:''}))allocationFail('OFFLINE_FISCAL_SOURCE_AUTHORITY_CHANGED');
 if(!returnProfile&&(source.currency==='DOP'||source.payments.some(payment=>{const code=payment.currencyCode??payment.currency_code;return code!==undefined&&code!=='DOP';}))){if(configuredFiscalBaseCurrency(proof.planned.config)!=='DOP')allocationFail('FISCAL_WORKFLOW_BASE_CURRENCY_CHANGED');assertDopFiscalSettlement(source);}
 await assertOfflineFiscalPaymentReceipts(sql,source);
 const receipt=await planNativeFiscalReceipt(async<T>(query:string,params:any[])=>(await sql.query(query,params)).values as T[]||[],proof.planned.config,proof.planned.buffer,selection.ncf,{eventId,transactionId:source.id,requireIssuer:true,occurredAt:source.date});
 await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='CONSUMED' WHERE checkout_id=? AND state IN('PREPARED','EFFECT_POSSIBLE')",[checkout.checkoutId],false);
 await sql.run('INSERT INTO article_format_wire_write_scope VALUES(1)',[],false);
 await sql.run(receipt.statement.statement,receipt.statement.values||[],false);
 await sql.run('DELETE FROM article_format_wire_write_scope WHERE id=1',[],false);
 if(proof.planned.createBuffer){
  await sql.run("INSERT INTO documents(collection_name,doc_id,data,sort_order,updatedAt)VALUES('localFiscalBuffer',?,?,0,?)",[selection.bufferId,JSON.stringify(proof.planned.nextBuffer),source.date],false);
 }else await sql.run("UPDATE documents SET data=?,updatedAt=? WHERE collection_name='localFiscalBuffer' AND doc_id=?",[JSON.stringify(proof.planned.nextBuffer),source.date,selection.bufferId],false);
 if(proof.planned.reserveAllocation)await sql.run("UPDATE documents SET data=?,updatedAt=? WHERE collection_name='fiscalAllocations' AND doc_id=?",[JSON.stringify(proof.planned.reservedAllocation),source.date,selection.allocationId],false);
}

export async function allocationAvailability(sql:SQL,local:OfflineFiscalLocalAuthority,type?:string){
 const proof=await readAllocation(sql,local);if(!proof)return null;
 const remaining:Record<string,number>={},total:Record<string,number>={};let lastError:unknown;
 const members = proof.authority.allocations.filter(member => !type || member.ncfType === type);
 let confirmedExhausted = 0;
 // The caller holds the native transaction for the entire scan. Use the same config for each member.
 const config = members.length ? await measureSettingsReturnQa('fiscal.allocationAvailabilityConfig',
  () => document<BusinessConfig>(sql,'config','current')) : undefined;
 for(const member of members){
  try{
   const planned=await readAllocationSelection(sql,proof.authority,member.ncfType,proof.now,undefined,member.allocationId,config);
   if(planned.restoreRetainedBlockMarker){
    await planNativeFiscalReceipt(async<T>(query:string,params:any[])=>(await sql.query(query,params)).values as T[]||[],
     planned.config,planned.buffer,planned.selection.ncf,{requireIssuer:true});
   }
   remaining[member.ncfType]=(remaining[member.ncfType]||0)+planned.remaining;
   total[member.ncfType]=(total[member.ncfType]||0)+member.end-member.start+1;
  }
  catch(error){
   lastError=error;
   if (type && error instanceof Error && error.message === 'OFFLINE_FISCAL_RANGE_EXHAUSTED') {
    // An end+1 reservation marker alone does not prove consumption. Use the final
    // immutable receipt from this exact allocation before reporting it as exhausted.
    const ncf = formatFiscalNumber(member.ncfType as any, member.prefix, member.end);
    const receiptId = JSON.stringify(['DOMINICAN_ECF_V1', proof.authority.issuerRnc, ncf]);
    const receipt = await row(sql, `SELECT 1 FROM documents
     WHERE collection_name='nativeFiscalReservations' AND doc_id=?
       AND json_extract(data,'$.identityStatus')='PROVEN_ISSUER_RNC'
       AND json_extract(data,'$.number')=? AND json_extract(data,'$.allocationId')=?
       AND json_extract(data,'$.terminalId')=? AND json_extract(data,'$.fiscalRangeId')=?
       AND json_extract(data,'$.issuerRnc')=? AND json_extract(data,'$.prefix')=?
       AND json_extract(data,'$.tenantId')=? AND json_extract(data,'$.companyId')=?
       AND json_type(data,'$.transactionId')='text' AND length(json_extract(data,'$.transactionId'))>0`,
    [receiptId, member.end, member.allocationId, local.scope.terminalId, member.fiscalRangeId,
     proof.authority.issuerRnc, member.prefix, local.scope.tenantId, local.scope.companyId]);
    if (receipt) confirmedExhausted++;
   }
  }
 }
 if (members.length > 0 && confirmedExhausted === members.length) allocationFail('OFFLINE_FISCAL_RANGE_EXHAUSTED_CONFIRMED');
 if(!Object.values(remaining).some(n=>n>0)&&lastError)throw lastError;
 return {authorizationId:proof.authority.authorizationId,remaining,total};
}
export async function allocationCommitPreconditions(sql:SQL,checkout:FiscalWorkflowCheckoutV2){
 const proof=await assertAllocationCheckout(sql,checkout,checkout.phase==='EFFECT_POSSIBLE',true);
 const ids = [
  ['fiscalAllocations',proof.planned.allocation.id],
  ['fiscalRanges',proof.planned.range.id],
  ['localFiscalBuffer',proof.planned.buffer.id],
 ] as const;
 const snapshots=await measureSettingsReturnQa('fiscal.allocationCommitRead', () => readAllocationDocuments(sql,ids));
 return [
  {collection:'config',id:'current',expected:proof.configData||null},
  ...ids.map(([collection,id])=>({collection,id,expected:snapshots.get(collection)||null})),
 ];
}

/** Completed authority stays readable after withdrawal; verification uses the immutable local receipt, never new eligibility. */
export async function assertCommittedAllocationReceipt(sql:SQL,checkout:FiscalWorkflowCheckoutV2):Promise<void>{
 if(!checkout.allocation||!['COMMITTED','ACKNOWLEDGED'].includes(checkout.phase))return;
 const source=await document<Transaction>(sql,'transactionHistory',checkout.transactionId);
 if(checkout.localConfirmedPayments&&(!source||!sameLocalTenderSnapshot(checkout.localConfirmedPayments,source.payments)))allocationFail('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
 const receipts=(await sql.query("SELECT data FROM documents WHERE collection_name='nativeFiscalReservations' AND json_extract(data,'$.transactionId')=?",[checkout.transactionId])).values||[];
 if(receipts.length!==1)allocationFail('OFFLINE_FISCAL_COMMITTED_RECEIPT_REQUIRED');const receipt=JSON.parse(receipts[0].data);
 if(receipt.ncf!==checkout.allocation.ncf||receipt.allocationId!==checkout.allocation.allocationId||receipt.fiscalRangeId!==checkout.allocation.fiscalRangeId||source.fiscalWorkflowCheckoutId!==checkout.checkoutId||source.ncf!==receipt.ncf||source.fiscalAllocationAuthorizationId!==checkout.allocation.authorizationId||JSON.stringify(source.fiscalIssuance)!==JSON.stringify(checkout.allocationIssuance)||JSON.stringify(checkout.committedNumbering)!==JSON.stringify({displayId:source.displayId,globalSequence:source.globalSequence,seriesNumber:source.seriesNumber}))allocationFail('OFFLINE_FISCAL_COMMITTED_RECEIPT_REQUIRED');
}

export async function assertNoPendingAllocationTable(sql:SQL,scope:import('../fiscal/FiscalWorkflowV2Types').FiscalWorkflowScope,context?:TableFiscalSaleContext){
 if(!context)return;const key=JSON.stringify([scope.tenantId,scope.companyId,scope.storeId,context.accountId]);
 if((await sql.query("SELECT 1 FROM pos_fiscal_pending_numbers_v2 WHERE account_key=? AND state<>'ABANDONED'",[key])).values?.length)allocationFail('PAYMENT_INTENT_RECONCILIATION_REQUIRED');
}
