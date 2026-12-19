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
  configured: DynamicFlowStep[]): Promise<DynamicFlowStep[]> {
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
      VALUES (:comp,:prin,:job,:version,:json)`, { ...binds, version: createHash('sha256').update(json).digest('hex'), json }, { autoCommit: true });
  } catch (error: any) {
    if (error.errorNum !== 1) throw error;
    return assignedJobFlow(connection, company, principal, job, configured);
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
  await assignedJobFlow(connection,company,principal,job,steps);
}
