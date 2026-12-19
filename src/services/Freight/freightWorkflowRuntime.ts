import { createHash } from 'crypto';
import oracledb from 'oracledb';
import type { DynamicFlowStep } from '../../controllers/Freight/freightWorkflowMasterProcedures';

export const normalizeRole = (role: unknown): string => String(role ?? '').trim().toUpperCase();
export const hasAssignedRole = (assigned: unknown, roles: unknown[]): boolean =>
  !!normalizeRole(assigned) && roles.some(role => normalizeRole(role) === normalizeRole(assigned));
export const formTemplate = (code: string): string => ({ PERMIT: 'PRO_PERMITS', BAYAN: 'CUSTOMS_BAYAN', DO: 'SHIPPING_LINE_DO', DC: 'DC_OFFLOAD' }[code] || code);
export const defaultDocuments = (template: string): string[] => ({
  FFD_REVIEW: ['CI', 'PL', 'BL'], PRO_PERMITS: ['PRM'], CUSTOMS_BAYAN: ['BYN'],
  SHIPPING_LINE_DO: ['DO'], CCRO: ['CCRO'], DC_OFFLOAD: ['DCR'],
} as Record<string, string[]>)[formTemplate(template)] || [];
export const templateRequiredFields: Record<string, string[]> = {
  FFD_REVIEW:['planned_pull_out'], PRO_PERMITS:['permit_ref'], CUSTOMS_BAYAN:['bayan_no','bayan_date','customs_release_status'],
  SHIPPING_LINE_DO:['do_validity_date'], DC_OFFLOAD:['dc_remark'], TRANSPORT:[], CCRO:[], GENERIC:[],
};
export function requiredFieldsForTemplate(template: string): string[] { return templateRequiredFields[formTemplate(template)] || []; }
export function requiredDocuments(codes: string[], dry: boolean, exempt: boolean, containers: number): string[] {
  return codes.filter(code => !(code === 'PRM' && (dry || exempt)) && !(code === 'CCRO' && containers === 0));
}
export function containerValidation(template: string, containers: any[]): string | null {
  if (template === 'TRANSPORT' && containers.some(c =>
    !(c.TRUCK_PLATE_NUMBER || c.TRUCK_PLATE) || !c.DRIVER_NAME ||
    !(c.DRIVER_PHONE || /Phone:\s*\S+/i.test(c.TRANSPORT_REMARK || '')) ||
    !['PULLED_OUT', 'IN_TRANSIT', 'AT_DC', 'ARRIVED', 'OFFLOADED', 'RETURNED'].includes(c.STATUS))) {
    return 'Every container requires a truck, driver, phone and pulled-out status before transport completion.';
  }
  if (template === 'DC_OFFLOAD' && containers.some(c => !['OFFLOADED', 'RETURNED'].includes(c.STATUS) || !c.OFFLOADED_AT)) {
    return 'Every container must be offloaded with an offload timestamp before DC completion.';
  }
  return null;
}

// Each job keeps an immutable copy of its assigned stages. Master edits affect future jobs.
export async function ensureJobWorkflowTable(connection: oracledb.Connection): Promise<void> {
  const q = await connection.execute(`SELECT TABLE_NAME FROM ALL_TABLES
    WHERE OWNER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND TABLE_NAME = 'TRK_JOB_WORKFLOW'`);
  if (!q.rows?.length) throw new Error('Freight workflow schema is missing. Apply 04_DYNAMIC_FREIGHT_WORKFLOW.sql to this tenant before using freight workflows.');
}
export async function assignedJobFlow(connection: oracledb.Connection, company: string, principal: string, job: string,
  configured: DynamicFlowStep[], autoCommit = true): Promise<DynamicFlowStep[]> {
  await ensureJobWorkflowTable(connection);
  const binds = { comp: company, prin: principal, job };
  const existing = await connection.execute<any>(`SELECT FLOW_JSON FROM TRK_JOB_WORKFLOW WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, binds,
    { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchInfo: { FLOW_JSON: { type: oracledb.STRING } } });
  if (existing.rows?.[0]) return JSON.parse(existing.rows[0].FLOW_JSON);
  await connection.execute(`SELECT JOB_NO FROM TRK_SHIPMENT WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job FOR UPDATE`, binds);
  // Another initializer may have saved the assignment while this request waited.
  const afterLock = await connection.execute<any>(`SELECT FLOW_JSON FROM TRK_JOB_WORKFLOW WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, binds,
    {outFormat:oracledb.OUT_FORMAT_OBJECT,fetchInfo:{FLOW_JSON:{type:oracledb.STRING}}});
  if (afterLock.rows?.[0]) return JSON.parse(afterLock.rows[0].FLOW_JSON);
  const tasks = await connection.execute<any>(`SELECT TASK_TYPE, FLOW_LEVEL, ASSIGNED_TEAM FROM TRK_SHIPMENT_TASKS
    WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job ORDER BY FLOW_LEVEL`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  if (!tasks.rows?.length) return configured;
  const steps: DynamicFlowStep[] = tasks.rows.map((task: any, index: number) => {
    const match = configured.find(step => formTemplate(step.stage_code) === formTemplate(task.TASK_TYPE));
    return { step_seq: index + 1, stage_code: task.TASK_TYPE, title: match?.title || task.TASK_TYPE,
      subtitle: match?.subtitle || '', icon: match?.icon || 'FileText', form_template: match?.form_template || formTemplate(task.TASK_TYPE),
      document_names: match?.document_names, exact_documents: match?.exact_documents,
      assigned_role: task.ASSIGNED_TEAM, required_fields: match?.required_fields ?? requiredFieldsForTemplate(match?.form_template || task.TASK_TYPE), doc_codes: match?.doc_codes || defaultDocuments(task.TASK_TYPE), sla_hours: match?.sla_hours || 24 };
  });
  const json = JSON.stringify(steps);
  try {
    await connection.execute(`INSERT INTO TRK_JOB_WORKFLOW (COMPANY_CODE, PRIN_CODE, JOB_NO, VERSION_ID, FLOW_JSON)
      VALUES (:comp,:prin,:job,:version,:json)`, { ...binds, version: createHash('sha256').update(json).digest('hex'), json }, { autoCommit });
  } catch (error: any) {
    if (error.errorNum !== 1) throw error;
    return assignedJobFlow(connection, company, principal, job, configured,autoCommit);
  }
  return steps;
}

export async function refreshJobCompletion(connection: oracledb.Connection, company: string, principal: string, job: string, actor: string): Promise<boolean> {
  const binds = { comp: company, prin: principal, job };
  const result = await connection.execute<any>(`SELECT TASK_TYPE, FLOW_LEVEL, STATUS FROM TRK_SHIPMENT_TASKS
    WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job ORDER BY FLOW_LEVEL`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  const tasks = result.rows || [];
  const next = tasks.find((task: any) => task.STATUS !== 'COMPLETED');
  const complete = tasks.length > 0 && !next;
  await connection.execute(`UPDATE TRK_SHIPMENT SET TOTAL_LEVELS=:total, CURRENT_LEVEL=:lvl, CURRENT_STAGE=:stage,
    COMPLETED_AT=CASE WHEN :done='Y' THEN NVL(COMPLETED_AT,SYSDATE) ELSE NULL END, UPDATED_BY=:actor, UPDATED_DT=SYSDATE
    WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,
    { ...binds, total: tasks.length, lvl: next?.FLOW_LEVEL || tasks.length, stage: complete ? 'COMPLETED' : next?.TASK_TYPE || 'PENDING', done: complete ? 'Y' : 'N', actor });
  await connection.execute(`UPDATE TI_JOB SET COMPLETED=:done, COMPLETE_DATE=CASE WHEN :done='Y' THEN NVL(COMPLETE_DATE,SYSDATE) ELSE NULL END
    WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, { ...binds, done: complete ? 'Y' : 'N' });
  return complete;
}

export async function initializeConfiguredTasks(connection: oracledb.Connection, company: string, principal: string, job: string, actor: string, steps: DynamicFlowStep[]): Promise<void> {
  await ensureJobWorkflowTable(connection);
  const binds = {comp:company,prin:principal,job};
  await connection.execute(`SELECT JOB_NO FROM TRK_SHIPMENT WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job FOR UPDATE`,binds);
  const existing = await connection.execute(`SELECT VERSION_ID FROM TRK_JOB_WORKFLOW WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,binds);
  if (existing.rows?.length) return;
  const done = await connection.execute<any>(`SELECT COUNT(*) CNT FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND STATUS IN ('COMPLETED','ON_HOLD')`, binds, {outFormat:oracledb.OUT_FORMAT_OBJECT});
  if (!Number(done.rows?.[0]?.CNT) && steps.length) {
    await connection.execute(`DELETE FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,binds);
    for (const step of steps) await connection.execute(`INSERT INTO TRK_SHIPMENT_TASKS
      (TASK_ID,COMPANY_CODE,PRIN_CODE,JOB_NO,FLOW_LEVEL,TASK_TYPE,ASSIGNED_TEAM,STATUS,DUE_AT,CREATED_BY,CREATED_DT)
      VALUES (RAWTOHEX(SYS_GUID()),:comp,:prin,:job,:lvl,:task,:team,:status,SYSDATE+(:sla/24),:actor,SYSDATE)`,
      {...binds,lvl:step.step_seq,task:step.stage_code,team:step.assigned_role,status:'IN_PROGRESS',sla:step.sla_hours,actor});
    await refreshJobCompletion(connection,company,principal,job,actor);
  }
  await assignedJobFlow(connection,company,principal,job,steps,false);
}

// Header, configured tasks, containers and assignment are persisted by the caller in one transaction.
export async function initializeJobTracking(connection:oracledb.Connection,company:string,principal:string,job:string,actor:string,steps:DynamicFlowStep[]):Promise<void>{
 const binds={comp:company,prin:principal,job};
 const source=await connection.execute<any>(`SELECT DOC_REF,DOC_REF2,ETA,JOB_TYPE,JOB_FLAG,TRANSPORT_MODE FROM TI_JOB WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job FOR UPDATE`,binds,{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const header=source.rows?.[0];if(!header)throw new Error('Freight job was not found.');
 if(!steps.length){
  await connection.execute(`BEGIN PROC_TRK_SHIPMENT_INIT(:comp,:prin,:job,:actor);END;`,{...binds,actor});
  await initializeConfiguredTasks(connection,company,principal,job,actor,steps);return;
 }
 const existing=await connection.execute(`SELECT VERSION_ID FROM TRK_JOB_WORKFLOW WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,binds);
 await connection.execute(`MERGE INTO TRK_SHIPMENT t USING(SELECT :comp COMPANY_CODE,:prin PRIN_CODE,:job JOB_NO FROM DUAL)s
 ON(t.COMPANY_CODE=s.COMPANY_CODE AND t.PRIN_CODE=s.PRIN_CODE AND t.JOB_NO=s.JOB_NO)
 WHEN MATCHED THEN UPDATE SET BL_NUMBER=NVL(:bl,BL_NUMBER),INVOICE_NUMBER=NVL(:invoice,INVOICE_NUMBER),ETA_AT_PORT=NVL(:eta,ETA_AT_PORT),UPDATED_BY=:actor,UPDATED_DT=SYSDATE
 WHEN NOT MATCHED THEN INSERT(COMPANY_CODE,PRIN_CODE,JOB_NO,BL_NUMBER,INVOICE_NUMBER,SHIPMENT_TYPE,CURRENT_STAGE,ETA_AT_PORT,CREATED_BY,CREATED_DT,UPDATED_BY,UPDATED_DT)
 VALUES(:comp,:prin,:job,:bl,:invoice,:type,:stage,:eta,:actor,SYSDATE,:actor,SYSDATE)`,{...binds,bl:header.DOC_REF,invoice:header.DOC_REF2,eta:header.ETA,type:header.JOB_TYPE==='EXP'?'EXPORT':'IMPORT',stage:steps[0].stage_code,actor});
 await initializeConfiguredTasks(connection,company,principal,job,actor,steps);
 await connection.execute(`MERGE INTO TRK_CONTAINERS t USING(SELECT COMPANY_CODE,PRIN_CODE,JOB_NO,CONTAINER_NO,MAX(SEAL_NO) SEAL_NO FROM TF_CONTAINER_DET
 WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND CONTAINER_NO IS NOT NULL GROUP BY COMPANY_CODE,PRIN_CODE,JOB_NO,CONTAINER_NO)s
 ON(t.COMPANY_CODE=s.COMPANY_CODE AND t.PRIN_CODE=s.PRIN_CODE AND t.JOB_NO=s.JOB_NO AND t.CONTAINER_NUMBER=s.CONTAINER_NO)
 WHEN NOT MATCHED THEN INSERT(CONTAINER_ID,COMPANY_CODE,PRIN_CODE,JOB_NO,CONTAINER_NUMBER,SEAL_NO,STATUS,CREATED_DT,UPDATED_DT)
 VALUES(RAWTOHEX(SYS_GUID()),s.COMPANY_CODE,s.PRIN_CODE,s.JOB_NO,s.CONTAINER_NO,s.SEAL_NO,'PENDING',SYSDATE,SYSDATE)`,binds);
 if(!existing.rows?.length)await connection.execute(`INSERT INTO TRK_SHIPMENT_EVENTS(EVENT_ID,COMPANY_CODE,PRIN_CODE,JOB_NO,EVENT_TYPE,STAGE_TO,ACTOR_ID,REMARK,CREATED_DT)
 VALUES(RAWTOHEX(SYS_GUID()),:comp,:prin,:job,'SHIPMENT_INIT',:stage,:actor,:remark,SYSDATE)`,{...binds,stage:steps[0].stage_code,actor,remark:`Assigned ${steps.length} company workflow stages.`});
}
