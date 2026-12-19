import {jobDocumentAllowed} from "../../services/Freight/freightDocumentMaster";
import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";
import { deleteFileFromS3 } from "../../../src/services/ociUpload.service";
import { checkFreightSettingsAccess } from "./freightTrackerProcedures";

type Connection = oracledb.Connection;

const DOC_ALIAS_MAP: Record<string, string[]> = {
  CI: ["CI", "DOC-01", "00018", "00002"],
  "DOC-01": ["CI", "DOC-01", "00018", "00002"],
  "00018": ["CI", "DOC-01", "00018", "00002"],
  "00002": ["CI", "DOC-01", "00018", "00002"],
  PL: ["PL", "DOC-02", "00017", "00001"],
  "DOC-02": ["PL", "DOC-02", "00017", "00001"],
  "00017": ["PL", "DOC-02", "00017", "00001"],
  "00001": ["PL", "DOC-02", "00017", "00001"],
  BL: ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  DOC01: ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  "DOC-03": ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  "00020": ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  "00024": ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  "00004": ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  "00008": ["BL", "DOC01", "DOC-03", "00020", "00024", "00004", "00008"],
  COO: ["COO", "DOC-04", "00019", "00003"],
  "DOC-04": ["COO", "DOC-04", "00019", "00003"],
  "00019": ["COO", "DOC-04", "00019", "00003"],
  "00003": ["COO", "DOC-04", "00019", "00003"],
  PRM: ["PRM", "HC", "DOC-05"],
  HC: ["PRM", "HC", "DOC-05"],
  "DOC-05": ["PRM", "HC", "DOC-05"],
  BYN: ["BYN", "DOC-06", "00062", "00060"],
  "DOC-06": ["BYN", "DOC-06", "00062", "00060"],
  "00062": ["BYN", "DOC-06", "00062", "00060"],
  "00060": ["BYN", "DOC-06", "00062", "00060"],
  DO: ["DO", "DOC-07", "00057", "00055"],
  "DOC-07": ["DO", "DOC-07", "00057", "00055"],
  "00057": ["DO", "DOC-07", "00057", "00055"],
  "00055": ["DO", "DOC-07", "00057", "00055"],
  CCRO: ["CCRO", "DOC-08"],
  "DOC-08": ["CCRO", "DOC-08"],
  DCR: ["DCR", "DN", "DOC-09"],
  DN: ["DCR", "DN", "DOC-09"],
  "DOC-09": ["DCR", "DN", "DOC-09"],
};

export function getDocAliases(docNr: string): string[] {
  const norm = docNr.trim().toUpperCase();
  return DOC_ALIAS_MAP[norm] || [norm];
}

async function assignedDocumentFlow(c:Connection,comp:string,prin:string,job:string):Promise<any[]>{
 const result=await c.execute<any>(`SELECT FLOW_JSON FROM TRK_JOB_WORKFLOW WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,{comp,prin,job},{outFormat:oracledb.OUT_FORMAT_OBJECT,fetchInfo:{FLOW_JSON:{type:oracledb.STRING}}});
 return result.rows?.[0] ? JSON.parse(result.rows[0].FLOW_JSON) : [];
}
async function exactJobDocuments(c:Connection,comp:string,prin:string,job:string):Promise<boolean>{
 const steps=await assignedDocumentFlow(c,comp,prin,job);
 if(steps.length)return steps.every(step=>step.exact_documents);
 // Before initialization, use the same company/movement precedence as the flow resolver.
 const configured=await c.execute<any>(`SELECT f.DOC_MATCH_MODE FROM TRK_FLOW_STAGES f JOIN TI_JOB j ON j.COMPANY_CODE=f.COMPANY_CODE
  WHERE j.COMPANY_CODE=:comp AND j.PRIN_CODE=:prin AND j.JOB_NO=:job AND NVL(f.IS_ACTIVE,'Y')='Y'
  AND f.JOB_TYPE IN(j.JOB_TYPE,'ALL') AND f.TRANSPORT_MODE IN(CASE WHEN j.TRANSPORT_MODE='L' THEN 'R' ELSE j.TRANSPORT_MODE END,'ALL')
  ORDER BY CASE WHEN f.JOB_TYPE=j.JOB_TYPE THEN 0 ELSE 2 END + CASE WHEN f.TRANSPORT_MODE='ALL' THEN 1 ELSE 0 END,f.STEP_SEQ FETCH FIRST 1 ROWS ONLY`,{comp,prin,job},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 return configured.rows?.[0]?.DOC_MATCH_MODE==='EXACT';
}
export const frtAttachmentList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = bodyValue(req, "company_code");
    const prinCode = bodyValue(req, "prin_code");
    const jobNo = bodyValue(req, "job_no");
    const context = bodyValue(req, "context");
    const docNr = bodyValue(req, "doc_nr");

    // Job-wide attachment list (used by Tracking checklist & delete-all-for-doc)
    if (!context && !docNr) {
      const q = await connection.execute(
        `SELECT COMPANY_CODE, PRIN_CODE, JOB_NO, CONTEXT, DOC_NR, SR_NO,
                FILE_NAME, ORG_FILE_NAME, AWS_FILE_LOCN, EXTENSIONS,
                USER_FILE_NAME, MODULES, FILE_TYPE, FLOW_LEVEL,
                CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT
           FROM FRT_ATTACHMENTS
          WHERE COMPANY_CODE = :comp
            AND PRIN_CODE = :prin
            AND JOB_NO = :job
            AND NVL(ACTIVE_FLAG, 'Y') = 'Y'
          ORDER BY SR_NO DESC`,
        { comp: companyCode, prin: prinCode, job: jobNo },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const rows = (q.rows as any[]) || [];
      res.json({ success: true, data: rows, totalCount: rows.length });
      return;
    }

    // Document-scoped list across aliases (e.g. 'PL' <-> '00001' / '00017')
    if (String(context || "").toUpperCase() === "DOC" && docNr) {
      const aliases = await exactJobDocuments(connection,String(companyCode),String(prinCode),String(jobNo)) ? [String(docNr).trim().toUpperCase()] : getDocAliases(String(docNr));
      const inSql = aliases.map((_, idx) => `:a${idx}`).join(", ");
      const binds: Record<string, any> = { comp: companyCode, prin: prinCode, job: jobNo };
      aliases.forEach((a, idx) => { binds[`a${idx}`] = a; });
      const q = await connection.execute(
        `SELECT COMPANY_CODE, PRIN_CODE, JOB_NO, CONTEXT, DOC_NR, SR_NO,
                FILE_NAME, ORG_FILE_NAME, AWS_FILE_LOCN, EXTENSIONS,
                USER_FILE_NAME, MODULES, FILE_TYPE, FLOW_LEVEL,
                CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT
           FROM FRT_ATTACHMENTS
          WHERE COMPANY_CODE = :comp
            AND PRIN_CODE = :prin
            AND JOB_NO = :job
            AND CONTEXT = 'DOC'
            AND UPPER(TRIM(DOC_NR)) IN (${inSql})
            AND NVL(ACTIVE_FLAG, 'Y') = 'Y'
          ORDER BY SR_NO DESC`,
        binds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const rows = (q.rows as any[]) || [];
      res.json({ success: true, data: rows, totalCount: rows.length });
      return;
    }

    const result = await connection.execute(
      `BEGIN
         PROC_FRT_ATTACHMENT_LIST(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_context,
           :p_doc_nr,
           :p_result
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_no: jobNo,
        p_context: context,
        p_doc_nr: docNr,
        p_result: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const rows = await rowsFromCursor((result.outBinds as any).p_result);
    res.json({ success: true, data: rows, totalCount: rows.length });
  });
};

export const frtAccountAttachmentList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const requestNumber = bodyValue(req, "request_number");
    const companyCode = bodyValue(req, "company_code");

    if (!requestNumber || !companyCode) {
      res.status(400).json({
        success: false,
        message: "Company code and request number are required",
      });
      return;
    }

    const result = await connection.execute(
      `SELECT COMPANY_CODE,
              REQUEST_NUMBER,
              SR_NO,
              FILE_NAME,
              ORG_FILE_NAME,
              AWS_FILE_LOCN,
              FLOW_LEVEL,
              MODULES,
              UPDATED_BY,
              CREATED_BY,
              EXTENSIONS,
              USER_FILE_NAME,
              CREATED_AT,
              UPDATED_AT,
              TYPE
         FROM ACCOUNTS_FILES
        WHERE COMPANY_CODE = :p_company_code
          AND REQUEST_NUMBER = :p_request_number
        ORDER BY SR_NO DESC`,
      {
        p_company_code: companyCode,
        p_request_number: requestNumber,
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rows = (result.rows || []) as Record<string, unknown>[];
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, data: rows, totalCount: rows.length });
  });
};

export const frtAccountAttachmentRename = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const result = await connection.execute(
      `UPDATE ACCOUNTS_FILES
          SET USER_FILE_NAME = :p_user_file_name,
              UPDATED_BY = :p_user_id,
              UPDATED_AT = SYSDATE
        WHERE COMPANY_CODE = :p_company_code
          AND REQUEST_NUMBER = :p_request_number
          AND SR_NO = :p_sr_no`,
      {
        p_user_file_name: bodyValue(req, "user_file_name"),
        p_user_id: bodyValue(req, "user_id"),
        p_company_code: bodyValue(req, "company_code"),
        p_request_number: bodyValue(req, "request_number"),
        p_sr_no: numberValue(bodyValue(req, "sr_no")),
      },
      { autoCommit: true }
    );

    if (!result.rowsAffected) {
      res.status(404).json({ success: false, message: "Attachment not found" });
      return;
    }
    res.json({ success: true, message: "Attachment renamed successfully" });
  });
};

export const frtAccountAttachmentDelete = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const binds = {
      p_company_code: bodyValue(req, "company_code"),
      p_request_number: bodyValue(req, "request_number"),
      p_sr_no: numberValue(bodyValue(req, "sr_no")),
    };
    const selected = await connection.execute(
      `SELECT AWS_FILE_LOCN
         FROM ACCOUNTS_FILES
        WHERE COMPANY_CODE = :p_company_code
          AND REQUEST_NUMBER = :p_request_number
          AND SR_NO = :p_sr_no`,
      binds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row = (selected.rows?.[0] || null) as { AWS_FILE_LOCN?: string } | null;
    if (!row) {
      res.status(404).json({ success: false, message: "Attachment not found" });
      return;
    }

    try {
      const deleted = await connection.execute(
        `DELETE FROM ACCOUNTS_FILES
          WHERE COMPANY_CODE = :p_company_code
            AND REQUEST_NUMBER = :p_request_number
            AND SR_NO = :p_sr_no`,
        binds,
        { autoCommit: false }
      );
      if (!deleted.rowsAffected) throw new Error("Attachment database row was not deleted");
      if (row.AWS_FILE_LOCN) await deleteFileFromS3(row.AWS_FILE_LOCN);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    }

    res.json({ success: true, message: "Attachment and OCI object deleted successfully" });
  });
};

export function buildDocMatchClause(docNr: string, docType?: string, exact=false) {
  if(exact)return {whereClause:"UPPER(TRIM(DOC_NR))=:exactDoc",extraBinds:{exactDoc:docNr.trim().toUpperCase()}};
  const semanticMap: Record<string, string[]> = {
    CI: ["COMMERCIAL INVOICE"],
    "DOC-01": ["COMMERCIAL INVOICE"],
    "00018": ["COMMERCIAL INVOICE"],
    "00002": ["COMMERCIAL INVOICE"],
    PL: ["PACKING"],
    "DOC-02": ["PACKING"],
    "00017": ["PACKING"],
    "00001": ["PACKING"],
    BL: ["BILL OF LADING", "AWB", "WAYBILL"],
    DOC01: ["BILL OF LADING", "AWB", "WAYBILL"],
    "DOC-03": ["BILL OF LADING", "AWB", "WAYBILL"],
    "00020": ["BILL OF LADING", "AWB", "WAYBILL"],
    "00024": ["BILL OF LADING", "AWB", "WAYBILL"],
    "00004": ["BILL OF LADING", "AWB", "WAYBILL"],
    "00008": ["BILL OF LADING", "AWB", "WAYBILL"],
    COO: ["ORIGIN"],
    "DOC-04": ["ORIGIN"],
    "00019": ["ORIGIN"],
    "00003": ["ORIGIN"],
    PRM: ["PERMIT", "MINISTRY", "HEALTH"],
    HC: ["PERMIT", "MINISTRY", "HEALTH"],
    "DOC-05": ["PERMIT", "MINISTRY", "HEALTH"],
    BYN: ["BAYAN", "CUSTOM"],
    "DOC-06": ["BAYAN", "CUSTOM"],
    "00062": ["BAYAN", "CUSTOM"],
    "00060": ["BAYAN", "CUSTOM"],
    DO: ["DELIVERY ORDER"],
    "DOC-07": ["DELIVERY ORDER"],
    "00057": ["DELIVERY ORDER"],
    "00055": ["DELIVERY ORDER"],
    CCRO: ["CCRO", "PORT POLICE"],
    "DOC-08": ["CCRO", "PORT POLICE"],
    DCR: ["DC RECEIV", "DELIVERY NOTE", "INSPECTION"],
    DN: ["DC RECEIV", "DELIVERY NOTE", "INSPECTION"],
    "DOC-09": ["DC RECEIV", "DELIVERY NOTE", "INSPECTION"],
  };

  const normDnr = docNr.trim().toUpperCase();
  const codes = getDocAliases(normDnr);
  const keywords = semanticMap[normDnr] || (docType ? [docType.trim().toUpperCase()] : [normDnr]);

  const codeListSql = codes.map((_, idx) => `:c${idx}`).join(", ");
  const typeLikeSql = keywords.map((_, idx) => `UPPER(NVL(TF_JOB_DOCUMENTS.DOCUMENT_TYPE, '')) LIKE '%' || :k${idx} || '%'`).join(" OR ");
  const masterLikeSql = keywords.map((_, idx) => `UPPER(NVL(m.DOC_DESC, '')) LIKE '%' || :k${idx} || '%'`).join(" OR ");

  const extraBinds: Record<string, string> = {};
  codes.forEach((c, idx) => { extraBinds[`c${idx}`] = c; });
  keywords.forEach((k, idx) => { extraBinds[`k${idx}`] = k; });

  const whereClause = `(
    UPPER(TRIM(DOC_NR)) IN (${codeListSql})
    OR ${typeLikeSql}
    OR EXISTS (
      SELECT 1 FROM MS_DOCUMENTS m
       WHERE m.COMPANY_CODE=TF_JOB_DOCUMENTS.COMPANY_CODE AND TRIM(UPPER(m.DOC_NR)) = TRIM(UPPER(TF_JOB_DOCUMENTS.DOC_NR))
         AND (${masterLikeSql})
    )
  )`;

  return { whereClause, extraBinds };
}

export async function syncAttachmentToJobDocuments(
  connection: Connection,
  params: {
    companyCode: string;
    prinCode: string;
    jobNo: string;
    docNr: string;
    docType?: string;
    fileUrl: string;
    userId?: string | null;
    mode?: string;
  }
): Promise<void> {
  const { companyCode, prinCode, jobNo, docNr, docType, fileUrl, userId, mode = "UPLOAD" } = params;
  if (!companyCode || !prinCode || !jobNo || !fileUrl || !docNr) return;

  const exact=await exactJobDocuments(connection,companyCode,prinCode,jobNo);
  if(exact){
    await connection.execute(`MERGE INTO TF_JOB_DOCUMENTS d USING(SELECT :comp COMPANY_CODE,:prin PRIN_CODE,:job JOB_NO,:code DOC_NR FROM DUAL)s
    ON(d.COMPANY_CODE=s.COMPANY_CODE AND d.PRIN_CODE=s.PRIN_CODE AND d.JOB_NO=s.JOB_NO AND d.DOC_NR=s.DOC_NR)
    WHEN NOT MATCHED THEN INSERT(COMPANY_CODE,PRIN_CODE,JOB_NO,DOC_NR,COLLECTED,DOCUMENT_TYPE)
    VALUES(:comp,:prin,:job,:code,'N',SUBSTR(:description,1,50))`,{comp:companyCode,prin:prinCode,job:jobNo,code:docNr,description:docType||docNr});
  }
  const { whereClause, extraBinds } = buildDocMatchClause(docNr, docType,exact);

  await connection.execute(
    `UPDATE TF_JOB_DOCUMENTS
        SET COLLECTED = 'Y',
            DOC_PATH = :locn,
            DOC_RECEIVED_DT = NVL(DOC_RECEIVED_DT, SYSDATE),
            DOC_RECEIVED_BY = NVL(DOC_RECEIVED_BY, :usr),
            DOC_RECEIVED_MODE = :rmode,
            USER_ID = :usr,
            USER_DT = SYSDATE
      WHERE COMPANY_CODE = :comp
        AND PRIN_CODE = :prin
        AND JOB_NO = :job
        AND ${whereClause}`,
    {
      locn: fileUrl,
      usr: userId || "ADMIN",
      rmode: mode,
      comp: companyCode,
      prin: prinCode,
      job: jobNo,
      ...extraBinds,
    },
    { autoCommit: true }
  );
}

export const frtAttachmentSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const file = req.body.file ?? req.body;
    if(String(file.context ?? file.CONTEXT ?? req.body.context).toUpperCase()==='DOC'){
      const comp=String(file.company_code ?? file.COMPANY_CODE ?? req.body.company_code ?? '');
      const prin=String(file.prin_code ?? file.PRIN_CODE ?? req.body.prin_code ?? '');
      const job=String(file.job_no ?? file.JOB_NO ?? req.body.job_no ?? '');
      const code=String(file.doc_nr ?? file.DOC_NR ?? req.body.doc_nr ?? '').trim().toUpperCase();
      if(!(await jobDocumentAllowed(connection,comp,prin,job,code))){res.status(400).json({success:false,message:'Select an active company document or a document assigned to this job.'});return;}
    }
    const result = await connection.execute(
      `BEGIN
         PROC_FRT_ATTACHMENT_SAVE(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_context,
           :p_doc_nr,
           :p_file_name,
           :p_org_file_name,
           :p_aws_file_locn,
           :p_extensions,
           :p_user_file_name,
           :p_modules,
           :p_file_type,
           :p_flow_level,
           :p_user_id,
           :p_sr_no_out
         );
       END;`,
      {
        p_company_code: value(file.company_code ?? file.COMPANY_CODE ?? req.body.company_code),
        p_prin_code: value(file.prin_code ?? file.PRIN_CODE ?? req.body.prin_code),
        p_job_no: value(file.job_no ?? file.JOB_NO ?? req.body.job_no),
        p_context: value(file.context ?? file.CONTEXT ?? req.body.context),
        p_doc_nr: value(file.doc_nr ?? file.DOC_NR ?? req.body.doc_nr),
        p_file_name: value(file.file_name ?? file.FILE_NAME),
        p_org_file_name: value(file.org_file_name ?? file.ORG_FILE_NAME),
        p_aws_file_locn: value(file.aws_file_locn ?? file.AWS_FILE_LOCN),
        p_extensions: value(file.extensions ?? file.EXTENSIONS),
        p_user_file_name: value(file.user_file_name ?? file.USER_FILE_NAME),
        p_modules: value(file.modules ?? file.MODULES ?? "FREIGHT"),
        p_file_type: value(file.file_type ?? file.FILE_TYPE ?? file.type ?? file.TYPE),
        p_flow_level: numberValue(file.flow_level ?? file.FLOW_LEVEL),
        p_user_id: value(file.user_id ?? file.USER_ID ?? req.body.user_id),
        p_sr_no_out: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: true }
    );

    // Automatically synchronize to TF_JOB_DOCUMENTS
    try {
      const companyCode = value(file.company_code ?? file.COMPANY_CODE ?? req.body.company_code);
      const prinCode = value(file.prin_code ?? file.PRIN_CODE ?? req.body.prin_code);
      const jobNo = value(file.job_no ?? file.JOB_NO ?? req.body.job_no);
      const docNr = value(file.doc_nr ?? file.DOC_NR ?? req.body.doc_nr);
      const fileLocn = value(file.aws_file_locn ?? file.AWS_FILE_LOCN);
      const userId = value(file.user_id ?? file.USER_ID ?? req.body.user_id);

      if (companyCode && prinCode && jobNo && fileLocn && docNr) {
        await syncAttachmentToJobDocuments(connection, {
          companyCode,
          prinCode,
          jobNo,
          docNr,
          docType: value(file.user_file_name ?? file.USER_FILE_NAME) || undefined,
          fileUrl: fileLocn,
          userId,
          mode: "UPLOAD",
        });
      }
    } catch (syncErr) {
      console.warn("[frtAttachmentSave] TF_JOB_DOCUMENTS sync warning (non-blocking):", syncErr);
    }

    res.json({ success: true, message: "Freight attachment saved successfully", data: { sr_no: (result.outBinds as any).p_sr_no_out } });
  });
};

async function assertAttachmentOwnerOrAdmin(
  connection: Connection,
  req: Request,
  res: Response,
  params: { companyCode: unknown; prinCode: unknown; jobNo: unknown; context: unknown; docNr: unknown; srNo: number | null }
): Promise<boolean> {
  const actorId = String((req as any).user?.loginid || bodyValue(req, "user_id") || "").trim();
  const comp = String(params.companyCode || "").trim();
  if (!actorId) return true;
  if (comp && (await checkFreightSettingsAccess(connection, comp, actorId))) {
    return true;
  }
  try {
    const ownerRes = await connection.execute(
      `SELECT CREATED_BY, DOC_NR, FLOW_LEVEL
         FROM FRT_ATTACHMENTS
        WHERE COMPANY_CODE = :comp
          AND PRIN_CODE = :prin
          AND JOB_NO = :job
          AND CONTEXT = :ctx
          AND NVL(DOC_NR, '-') = NVL(:dnr, '-')
          AND SR_NO = :sr
          AND NVL(ACTIVE_FLAG, 'Y') = 'Y'
          AND ROWNUM = 1`,
      {
        comp,
        prin: String(params.prinCode || ""),
        job: String(params.jobNo || ""),
        ctx: String(params.context || "DOC"),
        dnr: String(params.docNr || "-"),
        sr: params.srNo,
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const attRow = (ownerRes.rows as any[])?.[0];
    const createdBy = String(attRow?.CREATED_BY || "").trim();
    if (!createdBy || createdBy.toUpperCase() === actorId.toUpperCase()) {
      return true;
    }

    // Allow teammates who share the stage's assigned role (multi-user role support), block other stages/users
    const docNrUpper = String(attRow?.DOC_NR || params.docNr || "").toUpperCase().trim();
    const actorRolesRes = await connection.execute(
      `SELECT UPPER(TRIM(r.ROLE_DESC)) AS ROLE_DESC
         FROM SEC_ROLE_FUNCTION_ACCESS_USER u
         JOIN SEC_ROLE_MASTER r
           ON r.ROLE_ID = u.SERIAL_NO_OR_ROLE_ID
          AND UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(u.COMPANY_CODE))
        WHERE UPPER(TRIM(u.LOGINID)) = UPPER(TRIM(:id))
          AND UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))`,
      { id: actorId, comp },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const actorRoles = ((actorRolesRes.rows as any[]) || []).map((r) => String(r.ROLE_DESC || "").trim()).filter(Boolean);

    const tasksRes = await connection.execute(
      `SELECT ASSIGNED_TEAM, TASK_TYPE, FLOW_LEVEL
         FROM TRK_SHIPMENT_TASKS
        WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job`,
      { comp, prin: String(params.prinCode || ""), job: String(params.jobNo || "") },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const docStageMap: Record<string, string[]> = {
      CI: ["FFD_REVIEW"], "DOC-01": ["FFD_REVIEW"], "00018": ["FFD_REVIEW"], "00002": ["FFD_REVIEW"],
      PL: ["FFD_REVIEW"], "DOC-02": ["FFD_REVIEW"], "00017": ["FFD_REVIEW"], "00001": ["FFD_REVIEW"],
      BL: ["FFD_REVIEW"], DOC01: ["FFD_REVIEW"], "DOC-03": ["FFD_REVIEW"], "00020": ["FFD_REVIEW"], "00024": ["FFD_REVIEW"], "00004": ["FFD_REVIEW"], "00008": ["FFD_REVIEW"],
      COO: ["FFD_REVIEW"], HALAL: ["FFD_REVIEW"],
      PRM: ["PRO_PERMITS", "PERMIT"], HC: ["PRO_PERMITS", "PERMIT"], "DOC-05": ["PRO_PERMITS", "PERMIT"],
      BYN: ["CUSTOMS_BAYAN", "BAYAN"], "DOC-06": ["CUSTOMS_BAYAN", "BAYAN"], "00062": ["CUSTOMS_BAYAN", "BAYAN"], "00060": ["CUSTOMS_BAYAN", "BAYAN"],
      DO: ["SHIPPING_LINE_DO", "DO"], "DOC-07": ["SHIPPING_LINE_DO", "DO"], "00057": ["SHIPPING_LINE_DO", "DO"], "00055": ["SHIPPING_LINE_DO", "DO"],
      CCRO: ["CCRO"], "DOC-08": ["CCRO"],
      DCR: ["DC_OFFLOAD", "DC"], DN: ["DC_OFFLOAD", "DC"], "DOC-09": ["DC_OFFLOAD", "DC"],
    };
    const snapshot=await assignedDocumentFlow(connection,comp,String(params.prinCode||""),String(params.jobNo||""));
    const targetStages = snapshot.length ? snapshot.filter(step=>(step.doc_codes||[]).includes(docNrUpper)).map(step=>step.stage_code) : docStageMap[docNrUpper] || [];
    const matchedTask = ((tasksRes.rows as any[]) || []).find((t) =>
      targetStages.includes(String(t.TASK_TYPE || "").toUpperCase().trim()) && actorRoles.includes(String(t.ASSIGNED_TEAM || "").trim().toUpperCase())
    );
    const assignedTeam = String(matchedTask?.ASSIGNED_TEAM || "").toUpperCase().trim();
    const sharesStageRole = Boolean(
      assignedTeam && actorRoles.some((ar) => ar === assignedTeam)
    );

    if (!sharesStageRole) {
      res.status(403).json({
        success: false,
        message: `Access denied: you cannot modify or delete a document uploaded by '${createdBy}'.`,
      });
      return false;
    }
  } catch {
    res.status(503).json({success:false,message:"Could not verify attachment permissions. Try again."});return false;
  }
  return true;
}

export const frtAttachmentRename = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = bodyValue(req, "company_code");
    const prinCode = bodyValue(req, "prin_code");
    const jobNo = bodyValue(req, "job_no");
    const context = bodyValue(req, "context");
    const docNr = bodyValue(req, "doc_nr");
    const srNo = numberValue(bodyValue(req, "sr_no"));
    if (!(await assertAttachmentOwnerOrAdmin(connection, req, res, { companyCode, prinCode, jobNo, context, docNr, srNo }))) {
      return;
    }

    await connection.execute(
      `BEGIN
         PROC_FRT_ATTACHMENT_RENAME(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_context,
           :p_doc_nr,
           :p_sr_no,
           :p_user_file_name,
           :p_user_id
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_no: jobNo,
        p_context: context,
        p_doc_nr: docNr,
        p_sr_no: srNo,
        p_user_file_name: bodyValue(req, "user_file_name"),
        p_user_id: bodyValue(req, "user_id"),
      },
      { autoCommit: true }
    );
    res.json({ success: true, message: "Freight attachment renamed successfully" });
  });
};

export const frtAttachmentDelete = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = bodyValue(req, "company_code");
    const prinCode = bodyValue(req, "prin_code");
    const jobNo = bodyValue(req, "job_no");
    const context = bodyValue(req, "context");
    const docNr = bodyValue(req, "doc_nr");
    const srNo = numberValue(bodyValue(req, "sr_no"));
    const userId = bodyValue(req, "user_id");
    if (!(await assertAttachmentOwnerOrAdmin(connection, req, res, { companyCode, prinCode, jobNo, context, docNr, srNo }))) {
      return;
    }

    await connection.execute(
      `BEGIN
         PROC_FRT_ATTACHMENT_DELETE(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_context,
           :p_doc_nr,
           :p_sr_no,
           :p_user_id
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_no: jobNo,
        p_context: bodyValue(req, "context"),
        p_doc_nr: docNr,
        p_sr_no: numberValue(bodyValue(req, "sr_no")),
        p_user_id: userId,
      },
      { autoCommit: true }
    );

    // If no attachments remain across any alias of this document code, reset TF_JOB_DOCUMENTS.COLLECTED = 'N'
    if (companyCode && prinCode && jobNo && docNr) {
      try {
        const aliases = await exactJobDocuments(connection,String(companyCode),String(prinCode),String(jobNo)) ? [String(docNr).trim().toUpperCase()] : getDocAliases(String(docNr));
        const inSql = aliases.map((_, idx) => `:a${idx}`).join(", ");
        const remBinds: Record<string, any> = { comp: companyCode, prin: prinCode, job: jobNo };
        aliases.forEach((a, idx) => { remBinds[`a${idx}`] = a; });
        const remRes = await connection.execute(
          `SELECT COUNT(*) AS CNT
             FROM FRT_ATTACHMENTS
            WHERE COMPANY_CODE = :comp
              AND PRIN_CODE = :prin
              AND JOB_NO = :job
              AND CONTEXT = 'DOC'
              AND UPPER(TRIM(DOC_NR)) IN (${inSql})
              AND NVL(ACTIVE_FLAG, 'Y') = 'Y'`,
          remBinds,
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const cnt = Number((remRes.rows as any[])?.[0]?.CNT ?? 0);
        if (cnt === 0) {
          const { whereClause, extraBinds } = buildDocMatchClause(String(docNr),undefined,await exactJobDocuments(connection,String(companyCode),String(prinCode),String(jobNo)));
          await connection.execute(
            `UPDATE TF_JOB_DOCUMENTS
                SET COLLECTED = 'N',
                    DOC_PATH = NULL,
                    DOC_RECEIVED_DT = NULL,
                    DOC_RECEIVED_BY = NULL,
                    DOC_RECEIVED_MODE = NULL,
                    USER_ID = :usr,
                    USER_DT = SYSDATE
              WHERE COMPANY_CODE = :comp
                AND PRIN_CODE = :prin
                AND JOB_NO = :job
                AND ${whereClause}`,
            {
              usr: userId || "ADMIN",
              comp: String(companyCode),
              prin: String(prinCode),
              job: String(jobNo),
              ...extraBinds,
            },
            { autoCommit: true }
          );
        }
      } catch (resetErr) {
        console.warn("[frtAttachmentDelete] Non-blocking TF_JOB_DOCUMENTS reset warning:", resetErr);
      }
    }

    res.json({ success: true, message: "Freight attachment deleted successfully" });
  });
};

async function withConnection(res: Response, handler: (connection: Connection) => Promise<void>) {
  let connection: Connection | undefined;
  try {
    const tenantId = getCurrentTenantId();
    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found" });
      return;
    }
    connection = await TenantManager.getConnection(tenantId);
    await handler(connection);
  } catch (error: any) {
    console.error("Freight attachment procedure error:", error);
    res.status(500).json({ success: false, message: "Failed to execute Freight attachment procedure", details: error?.message || "Unknown error" });
  } finally {
    if (connection) await connection.close();
  }
}

async function rowsFromCursor(cursor: any) {
  if (!cursor) return [];
  try {
    return await cursor.getRows(10000);
  } finally {
    await cursor.close();
  }
}

function bodyValue(req: Request, key: string) {
  return req.body[key] ?? req.body[key.toUpperCase()] ?? null;
}

function value(input: unknown) {
  if (input === undefined || input === null) return null;
  const text = String(input).trim();
  return text ? text : null;
}

function numberValue(input: unknown) {
  const text = value(input);
  if (text === null) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}
