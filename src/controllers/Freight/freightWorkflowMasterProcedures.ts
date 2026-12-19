import { companyDocuments, validateCompanyDocuments } from "../../services/Freight/freightDocumentMaster";
import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";
import { checkFreightSettingsAccess } from "./freightTrackerProcedures";

import { assignedJobFlow, requiredFieldsForTemplate, ensureJobWorkflowTable } from "../../services/Freight/freightWorkflowRuntime";

type Connection = oracledb.Connection;

const DEFAULT_STAGE_TEMPLATES = [
  {
    stage_code: "FFD_REVIEW",
    title: "FFD Review",
    subtitle: "B/L & ETA Verification",
    icon: "FileText",
    form_template: "FFD_REVIEW",
    sla_hours: 24,
  },
  {
    stage_code: "PRO_PERMITS",
    title: "PRO Permits",
    subtitle: "Ministry Inspection & Permits",
    icon: "ShieldCheck",
    form_template: "PRO_PERMITS",
    sla_hours: 48,
  },
  {
    stage_code: "CUSTOMS_BAYAN",
    title: "Customs Bayan",
    subtitle: "Bayan Declaration & Duty",
    icon: "Landmark",
    form_template: "CUSTOMS_BAYAN",
    sla_hours: 24,
  },
  {
    stage_code: "SHIPPING_LINE_DO",
    title: "Delivery Order (DO)",
    subtitle: "Shipping Line DO & Validity",
    icon: "Ship",
    form_template: "SHIPPING_LINE_DO",
    sla_hours: 24,
  },
  {
    stage_code: "CCRO",
    title: "CCRO / Port Police",
    subtitle: "Customs & Port Police Clearance",
    icon: "Lock",
    form_template: "CCRO",
    sla_hours: 24,
  },
  {
    stage_code: "TRANSPORT",
    title: "Transport Dispatch",
    subtitle: "Fleet & Truck Allocation",
    icon: "Truck",
    form_template: "TRANSPORT",
    sla_hours: 24,
  },
  {
    stage_code: "DC_OFFLOAD",
    title: "DC Offloading",
    subtitle: "Warehouse Gate & Offloading",
    icon: "Warehouse",
    form_template: "DC_OFFLOAD",
    sla_hours: 24,
  },
];

function val(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  const s = String(input).trim();
  return s ? s : null;
}

async function withConn(res: Response, handler: (connection: Connection) => Promise<void>) {
  let connection: Connection | undefined;
  try {
    const reqObj = (res as any).req;
    const tenantId =
      getCurrentTenantId() ||
      reqObj?.tenantId ||
      reqObj?.user?.tenantId ||
      reqObj?.tenantContext?.tenantId;
    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found" });
      return;
    }
    connection = await TenantManager.getConnection(tenantId);
    await handler(connection);
  } catch (err: any) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError:any) {
        console.warn('Freight transaction rollback could not complete', {code:rollbackError?.code});
      }
    }
    console.error("[FreightWorkflowMasters] Error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to execute workflow master operation",
      details: err?.message || "Unknown error",
    });
  } finally {
    if (connection) {
      try { await connection.close(); } catch (closeError:any) {
        console.warn('Freight connection close could not complete', {code:closeError?.code});
      }
    }
  }
}

export async function ensureDynamicWorkflowTables(connection: Connection): Promise<void> {
  const q = await connection.execute<any>(`SELECT TABLE_NAME,COLUMN_NAME FROM ALL_TAB_COLUMNS
    WHERE OWNER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND
      ((TABLE_NAME='TRK_STAGE_MASTER' AND COLUMN_NAME='FORM_TEMPLATE') OR
       (TABLE_NAME='TRK_FLOW_STAGES' AND COLUMN_NAME='REQUIRED_FIELDS'))`,{}, {outFormat:oracledb.OUT_FORMAT_OBJECT});
  if (!q.rows?.some(row=>row.TABLE_NAME==='TRK_STAGE_MASTER') || !q.rows?.some(row=>row.TABLE_NAME==='TRK_FLOW_STAGES')) {
    throw new Error('Freight workflow schema is missing. Apply 04_DYNAMIC_FREIGHT_WORKFLOW.sql to this tenant before editing workflows.');
  }
}

async function seedDefaultStagesIfEmpty(connection: Connection, companyCode: string): Promise<void> {
  await ensureDynamicWorkflowTables(connection);
  const cntRes = await connection.execute(
    `SELECT COUNT(*) AS CNT FROM TRK_STAGE_MASTER WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))`,
    { comp: companyCode },
    { outFormat: oracledb.OUT_FORMAT_OBJECT }
  );
  const cnt = Number((cntRes.rows as any[])?.[0]?.CNT || 0);
  if (cnt > 0) return;

  for (const st of DEFAULT_STAGE_TEMPLATES) {
    await connection.execute(
      `MERGE INTO TRK_STAGE_MASTER dst
       USING (SELECT :comp AS COMPANY_CODE, :sc AS STAGE_CODE FROM DUAL) src
          ON (UPPER(TRIM(dst.COMPANY_CODE)) = UPPER(TRIM(src.COMPANY_CODE)) AND UPPER(TRIM(dst.STAGE_CODE)) = UPPER(TRIM(src.STAGE_CODE)))
        WHEN NOT MATCHED THEN
          INSERT (COMPANY_CODE, STAGE_CODE, TITLE, SUBTITLE, ICON, FORM_TEMPLATE, SLA_HOURS, IS_ACTIVE, UPDATED_BY, UPDATED_DT)
          VALUES (:comp, :sc, :title, :sub, :icon, :tmpl, :sla, 'Y', 'SYSTEM', SYSDATE)`,
      {
        comp: companyCode,
        sc: st.stage_code,
        title: st.title,
        sub: st.subtitle,
        icon: st.icon,
        tmpl: st.form_template,
        sla: st.sla_hours,
      },
      { autoCommit: true }
    );
  }
}

export interface DynamicFlowStep {
  step_seq: number;
  stage_code: string;
  title: string;
  subtitle: string;
  icon: string;
  form_template: string;
  assigned_role: string | null;
  doc_codes: string[];
  document_names?: Record<string,string>;
  exact_documents?: boolean;
  required_fields?: string[];
  sla_hours: number;
}

export async function resolveDynamicFlowForJob(
  connection: Connection,
  companyCode: string,
  jobType: string,
  transportMode: string
): Promise<DynamicFlowStep[]> {
  try {
    await seedDefaultStagesIfEmpty(connection, companyCode);

    const jt = (jobType || "IMP").toUpperCase().trim();
    const rawMode = (transportMode || "S").toUpperCase().trim();
    const tm = ["L","LAND","ROAD"].includes(rawMode) ? "R" : rawMode === "AIR" ? "A" : rawMode === "SEA" ? "S" : rawMode;
    const candidates: Array<[string, string]> = [
      [jt, tm],
      [jt, "ALL"],
      ["ALL", tm],
      ["ALL", "ALL"],
    ];

    for (const [cJt, cTm] of candidates) {
      const q = await connection.execute(
        `SELECT f.STEP_SEQ, f.STAGE_CODE, f.ASSIGNED_ROLE, f.DOC_CODES, f.DOC_MATCH_MODE, f.REQUIRED_FIELDS, f.SLA_HOURS,
                NVL(s.TITLE, f.STAGE_CODE) AS TITLE,
                s.SUBTITLE,
                NVL(s.ICON, 'FileText') AS ICON,
                NVL(s.FORM_TEMPLATE, 'GENERIC') AS FORM_TEMPLATE
           FROM TRK_FLOW_STAGES f
           LEFT JOIN TRK_STAGE_MASTER s
             ON UPPER(TRIM(s.COMPANY_CODE)) = UPPER(TRIM(f.COMPANY_CODE))
            AND UPPER(TRIM(s.STAGE_CODE)) = UPPER(TRIM(f.STAGE_CODE))
          WHERE UPPER(TRIM(f.COMPANY_CODE)) = UPPER(TRIM(:comp))
            AND UPPER(TRIM(f.JOB_TYPE)) = UPPER(TRIM(:jt))
            AND UPPER(TRIM(f.TRANSPORT_MODE)) = UPPER(TRIM(:tm))
            AND NVL(f.IS_ACTIVE, 'Y') = 'Y'
          ORDER BY f.STEP_SEQ ASC`,
        { comp: companyCode, jt: cJt, tm: cTm },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const rows = (q.rows as any[]) || [];
      if (rows.length > 0) {
        const documents = await companyDocuments(connection, companyCode);
        const documentNames = Object.fromEntries(documents.map(d=>[d.DOC_NR,d.DOC_DESC]));
        return rows.map((r) => ({
          document_names: documentNames, exact_documents: r.DOC_MATCH_MODE === "EXACT",
          step_seq: Number(r.STEP_SEQ),
          stage_code: String(r.STAGE_CODE || "").toUpperCase().trim(),
          title: String(r.TITLE || r.STAGE_CODE || ""),
          subtitle: String(r.SUBTITLE || ""),
          icon: String(r.ICON || "FileText"),
          form_template: String(r.FORM_TEMPLATE || "GENERIC").toUpperCase().trim(),
          assigned_role: r.ASSIGNED_ROLE ? String(r.ASSIGNED_ROLE).trim() : null,
          required_fields: r.REQUIRED_FIELDS == null ? requiredFieldsForTemplate(r.FORM_TEMPLATE) : JSON.parse(r.REQUIRED_FIELDS),
          doc_codes: String(r.DOC_CODES || "")
            .split(",")
            .map((c) => c.trim().toUpperCase())
            .filter(Boolean),
          sla_hours: Number(r.SLA_HOURS || 24),
        }));
      }
    }
  } catch (e) {
    throw e;
  }
  return [];
}

async function requireSettingsAdmin(req: Request, res: Response, connection: Connection, companyCode: string): Promise<string | null> {
  const actorId = String((req as any).user?.loginid || req.body.loginid || req.body.user_id || "").trim();
  const allowed = await checkFreightSettingsAccess(connection, companyCode, actorId);
  if (!allowed) {
    res.status(403).json({
      success: false,
      message: "Access denied. Only Admin users can manage Freight Workflow Masters.",
    });
    return null;
  }
  return actorId || "ADMIN";
}

// =============================================================================
// MASTER 1: ROLES MASTER (SEC_ROLE_MASTER)
// =============================================================================
export const wfRolesList = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const q = await connection.execute(
      `SELECT r.COMPANY_CODE, r.ROLE_ID, TRIM(r.ROLE_DESC) AS ROLE_DESC,
              (SELECT COUNT(DISTINCT UPPER(TRIM(u.LOGINID)))
                 FROM SEC_ROLE_FUNCTION_ACCESS_USER u
                WHERE UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(r.COMPANY_CODE))
                  AND u.SERIAL_NO_OR_ROLE_ID = r.ROLE_ID) AS USER_COUNT
         FROM SEC_ROLE_MASTER r
        WHERE UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(:comp))
        ORDER BY r.ROLE_ID ASC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    res.json({ success: true, data: (q.rows as any[]) || [] });
  });
};

export const wfRoleSave = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const roleDesc = val(req.body.role_desc ?? req.body.ROLE_DESC);
    const inputRoleId = req.body.role_id ?? req.body.ROLE_ID;
    if (!roleDesc) {
      res.status(400).json({ success: false, message: "Role name / description is required" });
      return;
    }

    let roleId = inputRoleId ? Number(inputRoleId) : 0;
    if (!roleId) {
      const maxRes = await connection.execute(
        `SELECT NVL(MAX(ROLE_ID), 90000) + 1 AS NEXT_ID
           FROM SEC_ROLE_MASTER
          WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))
            AND ROLE_ID >= 90000`,
        { comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      roleId = Number((maxRes.rows as any[])?.[0]?.NEXT_ID || 90071);
    }

    const oldRole = await connection.execute<any>(`SELECT ROLE_DESC FROM SEC_ROLE_MASTER WHERE COMPANY_CODE=:comp AND ROLE_ID=:rid`,{comp:companyCode,rid:roleId},{outFormat:oracledb.OUT_FORMAT_OBJECT});
    if (oldRole.rows?.[0]?.ROLE_DESC && oldRole.rows[0].ROLE_DESC !== roleDesc && await workflowRoleInUse(connection,companyCode,roleId,oldRole.rows[0].ROLE_DESC)) {
      res.status(409).json({success:false,message:'This role is assigned to workflows or jobs. Create a new role instead of renaming an assigned role.'}); return;
    }

    await connection.execute(
      `MERGE INTO SEC_ROLE_MASTER dst
       USING (SELECT :comp AS COMPANY_CODE, :rid AS ROLE_ID FROM DUAL) src
          ON (UPPER(TRIM(dst.COMPANY_CODE)) = UPPER(TRIM(src.COMPANY_CODE)) AND dst.ROLE_ID = src.ROLE_ID)
        WHEN MATCHED THEN
          UPDATE SET dst.ROLE_DESC = :rdesc
        WHEN NOT MATCHED THEN
          INSERT (COMPANY_CODE, ROLE_ID, ROLE_DESC)
          VALUES (:comp, :rid, :rdesc)`,
      { comp: companyCode, rid: roleId, rdesc: roleDesc },
      { autoCommit: true }
    );

    res.json({ success: true, message: `Role '${roleDesc}' saved.`, data: { role_id: roleId, role_desc: roleDesc } });
  });
};

export const wfRoleDelete = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const roleId = Number(req.body.role_id ?? req.body.ROLE_ID);
    if (!roleId) {
      res.status(400).json({ success: false, message: "role_id is required" });
      return;
    }

    const oldRole = await connection.execute<any>(`SELECT ROLE_DESC FROM SEC_ROLE_MASTER WHERE COMPANY_CODE=:comp AND ROLE_ID=:rid`,{comp:companyCode,rid:roleId},{outFormat:oracledb.OUT_FORMAT_OBJECT});
    if (oldRole.rows?.[0] && await workflowRoleInUse(connection,companyCode,roleId,oldRole.rows[0].ROLE_DESC)) {
      res.status(409).json({success:false,message:'This role is assigned to workflows or jobs and cannot be deleted.'}); return;
    }

    await connection.execute(
      `DELETE FROM SEC_ROLE_FUNCTION_ACCESS_USER
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp)) AND SERIAL_NO_OR_ROLE_ID = :rid`,
      { comp: companyCode, rid: roleId },
      { autoCommit: false }
    );
    await connection.execute(
      `DELETE FROM SEC_ROLE_MASTER
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp)) AND ROLE_ID = :rid`,
      { comp: companyCode, rid: roleId },
      { autoCommit: true }
    );
    res.json({ success: true, message: "Role deleted." });
  });
};

// =============================================================================
// MASTER 2: USER <-> ROLE LINKING (Filtered strictly by COMPANY_CODE)
// =============================================================================
export const wfUserRolesList = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const usersRes = await connection.execute(
      `SELECT TRIM(LOGINID) AS LOGINID, TRIM(USERNAME) AS USERNAME, TRIM(EMAIL_ID) AS EMAIL_ID,
              TRIM(COMPANY_CODE) AS COMPANY_CODE, NVL(ACTIVE_FLAG, 'Y') AS ACTIVE_FLAG
         FROM CUSTOMERS.SEC_LOGINTEST
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))
          AND NVL(ACTIVE_FLAG, 'Y') = 'Y'
        ORDER BY LOGINID ASC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const linksRes = await connection.execute(
      `SELECT DISTINCT UPPER(TRIM(u.LOGINID)) AS LOGINID, u.SERIAL_NO_OR_ROLE_ID AS ROLE_ID, TRIM(r.ROLE_DESC) AS ROLE_DESC
         FROM SEC_ROLE_FUNCTION_ACCESS_USER u
         JOIN SEC_ROLE_MASTER r
           ON r.ROLE_ID = u.SERIAL_NO_OR_ROLE_ID
          AND UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(u.COMPANY_CODE))
        WHERE UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rolesByUser = new Map<string, Array<{ role_id: number; role_desc: string }>>();
    for (const row of (linksRes.rows as any[]) || []) {
      const uid = String(row.LOGINID || "").toUpperCase().trim();
      if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
      rolesByUser.get(uid)!.push({ role_id: Number(row.ROLE_ID), role_desc: String(row.ROLE_DESC || "") });
    }

    const users = ((usersRes.rows as any[]) || []).map((u) => {
      const uid = String(u.LOGINID || "").toUpperCase().trim();
      return {
        ...u,
        roles: rolesByUser.get(uid) || [],
      };
    });

    res.json({ success: true, data: users });
  });
};

export const wfUserRolesSave = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const targetLoginId = val(req.body.target_loginid ?? req.body.LOGINID);
    const roleIds: number[] = Array.isArray(req.body.role_ids)
      ? req.body.role_ids.map((r: unknown) => Number(r)).filter((n: number) => Number.isFinite(n) && n > 0)
      : [];

    if (!targetLoginId) {
      res.status(400).json({ success: false, message: "target_loginid is required" });
      return;
    }

    // Verify user belongs to this company_code
    const uCheck = await connection.execute(
      `SELECT 1 FROM CUSTOMERS.SEC_LOGINTEST
        WHERE UPPER(TRIM(LOGINID)) = UPPER(TRIM(:id))
          AND UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))`,
      { id: targetLoginId, comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    if (!uCheck.rows || uCheck.rows.length === 0) {
      res.status(404).json({ success: false, message: `User '${targetLoginId}' not found in company ${companyCode}.` });
      return;
    }

    for (const rid of roleIds) {
      const role = await connection.execute(`SELECT ROLE_ID FROM SEC_ROLE_MASTER WHERE COMPANY_CODE=:comp AND ROLE_ID=:rid`, { comp: companyCode, rid });
      if (!role.rows?.length) { res.status(400).json({ success: false, message: 'Role does not belong to this company.' }); return; }
    }

    // Remove existing role links (only IDs present in SEC_ROLE_MASTER for this company, leaving screen serials intact)
    await connection.execute(
      `DELETE FROM SEC_ROLE_FUNCTION_ACCESS_USER u
        WHERE UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))
          AND UPPER(TRIM(u.LOGINID)) = UPPER(TRIM(:id))
          AND u.SERIAL_NO_OR_ROLE_ID IN (
            SELECT r.ROLE_ID FROM SEC_ROLE_MASTER r WHERE UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(:comp))
          )`,
      { comp: companyCode, id: targetLoginId },
      { autoCommit: false }
    );

    for (const rid of roleIds) {
      await connection.execute(
        `INSERT INTO SEC_ROLE_FUNCTION_ACCESS_USER (COMPANY_CODE, LOGINID, SERIAL_NO_OR_ROLE_ID, SSEARCH, SSAVE, SMODIFY, SDELETE)
         VALUES (:comp, :id, :rid, 'Y', 'Y', 'Y', 'Y')`,
        { comp: companyCode, id: targetLoginId, rid },
        { autoCommit: false }
      );
    }
    await connection.commit();

    res.json({ success: true, message: `Roles updated for user ${targetLoginId}.` });
  });
};

// =============================================================================
// MASTER 3: PROCESS / STAGE MASTER (TRK_STAGE_MASTER)
// =============================================================================
export const wfStagesList = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    await seedDefaultStagesIfEmpty(connection, companyCode);
    const q = await connection.execute(
      `SELECT COMPANY_CODE, STAGE_CODE, TITLE, SUBTITLE, ICON, FORM_TEMPLATE, SLA_HOURS, IS_ACTIVE, UPDATED_BY, UPDATED_DT
         FROM TRK_STAGE_MASTER
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))
        ORDER BY STAGE_CODE ASC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    res.json({ success: true, data: (q.rows as any[]) || [] });
  });
};

export const wfStageSave = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    const actor = await requireSettingsAdmin(req, res, connection, companyCode);
    if (!actor) return;

    await ensureDynamicWorkflowTables(connection);

    const stageCode = (val(req.body.stage_code ?? req.body.STAGE_CODE) || "").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    const title = val(req.body.title ?? req.body.TITLE);
    const subtitle = val(req.body.subtitle ?? req.body.SUBTITLE) || "";
    const icon = val(req.body.icon ?? req.body.ICON) || "FileText";
    const formTemplate = (val(req.body.form_template ?? req.body.FORM_TEMPLATE) || "GENERIC").toUpperCase();
    const slaHours = Number(req.body.sla_hours ?? req.body.SLA_HOURS ?? 24) || 24;
    const isActive = (val(req.body.is_active ?? req.body.IS_ACTIVE) || "Y").toUpperCase() === "N" ? "N" : "Y";

    if (!stageCode || stageCode.length > 30 || !title || title.length > 120 || !["GENERIC","FFD_REVIEW","PRO_PERMITS","CUSTOMS_BAYAN","SHIPPING_LINE_DO","CCRO","TRANSPORT","DC_OFFLOAD"].includes(formTemplate)) {
      res.status(400).json({ success: false, message: "Use a stage code of at most 30 characters, a title of at most 120 characters and a supported form template." });
      return;
    }

    await freezeCompanyJobFlows(connection, companyCode);

    await connection.execute(
      `MERGE INTO TRK_STAGE_MASTER dst
       USING (SELECT :comp AS COMPANY_CODE, :sc AS STAGE_CODE FROM DUAL) src
          ON (UPPER(TRIM(dst.COMPANY_CODE)) = UPPER(TRIM(src.COMPANY_CODE)) AND UPPER(TRIM(dst.STAGE_CODE)) = UPPER(TRIM(src.STAGE_CODE)))
        WHEN MATCHED THEN
          UPDATE SET dst.TITLE = :title, dst.SUBTITLE = :sub, dst.ICON = :icon, dst.FORM_TEMPLATE = :tmpl,
                     dst.SLA_HOURS = :sla, dst.IS_ACTIVE = :act, dst.UPDATED_BY = :usr, dst.UPDATED_DT = SYSDATE
        WHEN NOT MATCHED THEN
          INSERT (COMPANY_CODE, STAGE_CODE, TITLE, SUBTITLE, ICON, FORM_TEMPLATE, SLA_HOURS, IS_ACTIVE, UPDATED_BY, UPDATED_DT)
          VALUES (:comp, :sc, :title, :sub, :icon, :tmpl, :sla, :act, :usr, SYSDATE)`,
      { comp: companyCode, sc: stageCode, title, sub: subtitle, icon, tmpl: formTemplate, sla: slaHours, act: isActive, usr: actor },
      { autoCommit: true }
    );

    res.json({ success: true, message: `Stage '${title}' saved.` });
  });
};

export const wfStageDelete = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const stageCode = (val(req.body.stage_code ?? req.body.STAGE_CODE) || "").toUpperCase();
    if (!stageCode) {
      res.status(400).json({ success: false, message: "stage_code is required" });
      return;
    }

    await freezeCompanyJobFlows(connection, companyCode);

    await connection.execute(
      `DELETE FROM TRK_FLOW_STAGES
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp)) AND UPPER(TRIM(STAGE_CODE)) = UPPER(TRIM(:sc))`,
      { comp: companyCode, sc: stageCode },
      { autoCommit: false }
    );
    await connection.execute(
      `DELETE FROM TRK_STAGE_MASTER
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp)) AND UPPER(TRIM(STAGE_CODE)) = UPPER(TRIM(:sc))`,
      { comp: companyCode, sc: stageCode },
      { autoCommit: true }
    );
    res.json({ success: true, message: `Stage '${stageCode}' deleted.` });
  });
};

// =============================================================================
// MASTER 4: FLOW & STAGE-ROLE-DOC LINKING (TRK_FLOW_STAGES)
// =============================================================================
export const wfFlowGet = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const jobType = (val(req.body.job_type ?? req.body.JOB_TYPE) || "IMP").toUpperCase();
    const transportMode = (val(req.body.transport_mode ?? req.body.TRANSPORT_MODE) || "S").toUpperCase();

    await seedDefaultStagesIfEmpty(connection, companyCode);

    const q = await connection.execute(
      `SELECT f.STEP_SEQ, f.STAGE_CODE, f.ASSIGNED_ROLE, f.DOC_CODES, f.DOC_MATCH_MODE, f.REQUIRED_FIELDS, f.SLA_HOURS,
              NVL(s.TITLE, f.STAGE_CODE) AS TITLE, s.SUBTITLE, NVL(s.FORM_TEMPLATE, 'GENERIC') AS FORM_TEMPLATE
         FROM TRK_FLOW_STAGES f
         LEFT JOIN TRK_STAGE_MASTER s
           ON UPPER(TRIM(s.COMPANY_CODE)) = UPPER(TRIM(f.COMPANY_CODE))
          AND UPPER(TRIM(s.STAGE_CODE)) = UPPER(TRIM(f.STAGE_CODE))
        WHERE UPPER(TRIM(f.COMPANY_CODE)) = UPPER(TRIM(:comp))
          AND UPPER(TRIM(f.JOB_TYPE)) = UPPER(TRIM(:jt))
          AND UPPER(TRIM(f.TRANSPORT_MODE)) = UPPER(TRIM(:tm))
        ORDER BY f.STEP_SEQ ASC`,
      { comp: companyCode, jt: jobType, tm: transportMode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const steps = ((q.rows as any[]) || []).map((r) => ({
      step_seq: Number(r.STEP_SEQ),
      stage_code: String(r.STAGE_CODE || "").toUpperCase().trim(),
      title: String(r.TITLE || r.STAGE_CODE || ""),
      subtitle: String(r.SUBTITLE || ""),
      form_template: String(r.FORM_TEMPLATE || "GENERIC"),
      assigned_role: r.ASSIGNED_ROLE ? String(r.ASSIGNED_ROLE).trim() : "",
      required_fields: r.REQUIRED_FIELDS == null ? requiredFieldsForTemplate(r.FORM_TEMPLATE) : JSON.parse(r.REQUIRED_FIELDS),
      doc_codes: String(r.DOC_CODES || "")
        .split(",")
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean),
      sla_hours: Number(r.SLA_HOURS || 24),
    }));

    res.json({
      success: true,
      data: {
        company_code: companyCode,
        job_type: jobType,
        transport_mode: transportMode,
        is_configured: steps.length > 0,
        steps,
      },
    });
  });
};

export const wfFlowSave = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    const actor = await requireSettingsAdmin(req, res, connection, companyCode);
    if (!actor) return;

    const jobType = (val(req.body.job_type ?? req.body.JOB_TYPE) || "IMP").toUpperCase();
    const transportMode = (val(req.body.transport_mode ?? req.body.TRANSPORT_MODE) || "S").toUpperCase();
    const steps: Array<Record<string, any>> = Array.isArray(req.body.steps) ? req.body.steps : [];

    if (steps.length === 0 || steps.length > 99) {
      res.status(400).json({ success: false, message: "Configure between 1 and 99 stages (or use Reset to Default)." });
      return;
    }

    await ensureDynamicWorkflowTables(connection);

    const codes = steps.map(step => String(step.stage_code || '').trim().toUpperCase());
    if (codes.some(code => code.length > 30 || !/^[A-Z0-9_]+$/.test(code)) || new Set(codes).size !== codes.length ||
        steps.some(step => !val(step.assigned_role) || String(step.assigned_role).length > 50 || !Number.isFinite(Number(step.sla_hours ?? 24)) || Number(step.sla_hours ?? 24) <= 0)) {
      res.status(400).json({ success: false, message: 'Use unique stage codes, assign a role to every stage and supply a positive SLA.' }); return;
    }
    for (const step of steps) {
      if (!(await validateCompanyDocuments(connection,companyCode,step.doc_codes || []))) {
        res.status(400).json({success:false,message:'Select unique active documents belonging to this company (document numbers up to 5 characters).'}); return;
      }
      const known = await connection.execute(`SELECT STAGE_CODE, FORM_TEMPLATE FROM TRK_STAGE_MASTER WHERE COMPANY_CODE=:comp AND STAGE_CODE=:stage AND NVL(IS_ACTIVE,'Y')='Y'`,
        { comp: companyCode, stage: String(step.stage_code).trim().toUpperCase() }, {outFormat:oracledb.OUT_FORMAT_OBJECT});
      const role = await connection.execute(`SELECT ROLE_ID FROM SEC_ROLE_MASTER WHERE COMPANY_CODE=:comp AND (UPPER(TRIM(ROLE_DESC))=UPPER(TRIM(:role)) OR TO_CHAR(ROLE_ID)=:role)`,
        { comp: companyCode, role: String(step.assigned_role).trim() });
      if (!known.rows?.length || !role.rows?.length) { res.status(400).json({ success: false, message: 'Every stage and assigned role must belong to this company and be active.' }); return; }
      const template = (known.rows?.[0] as any)?.FORM_TEMPLATE || 'GENERIC';
      const allowedFields = requiredFieldsForTemplate(template);
      if (step.required_fields !== undefined && (!Array.isArray(step.required_fields) || step.required_fields.some((field:any)=>!allowedFields.includes(field)))) {
        res.status(400).json({success:false,message:'Required fields must be supported by the selected form template.'}); return;
      }

    }
    // Preserve assignments before replacing a master, including broad ALL defaults.
    await freezeCompanyJobFlows(connection, companyCode);

    await connection.execute(
      `DELETE FROM TRK_FLOW_STAGES
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))
          AND UPPER(TRIM(JOB_TYPE)) = UPPER(TRIM(:jt))
          AND UPPER(TRIM(TRANSPORT_MODE)) = UPPER(TRIM(:tm))`,
      { comp: companyCode, jt: jobType, tm: transportMode },
      { autoCommit: false }
    );

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const stepSeq = i + 1;
      const stageCode = String(s.stage_code || "").toUpperCase().trim();
      const assignedRole = val(s.assigned_role) || "";
      const docCodesArr = Array.isArray(s.doc_codes)
        ? s.doc_codes.map((c: unknown) => String(c || "").toUpperCase().trim()).filter(Boolean)
        : [];
      const docCodes = docCodesArr.join(",");
      const slaHours = Number(s.sla_hours || 24) || 24;

      if (!stageCode) continue;

      await connection.execute(
        `INSERT INTO TRK_FLOW_STAGES (COMPANY_CODE, JOB_TYPE, TRANSPORT_MODE, STEP_SEQ, STAGE_CODE, ASSIGNED_ROLE, DOC_CODES, REQUIRED_FIELDS, DOC_MATCH_MODE, SLA_HOURS, IS_ACTIVE, UPDATED_BY, UPDATED_DT)
         VALUES (:comp, :jt, :tm, :seq, :sc, :role, :docs, :fields, 'EXACT', :sla, 'Y', :usr, SYSDATE)`,
        {
          comp: companyCode,
          jt: jobType,
          tm: transportMode,
          seq: stepSeq,
          sc: stageCode,
          role: assignedRole,
          docs: docCodes,
          fields: s.required_fields === undefined ? null : JSON.stringify(s.required_fields),
          sla: slaHours,
          usr: actor,
        },
        { autoCommit: false }
      );

      // Keep TRK_STAGE_DOC_CONFIG in sync
      await connection.execute(
        `MERGE INTO TRK_STAGE_DOC_CONFIG dst
         USING (SELECT :comp AS COMPANY_CODE, :jt AS JOB_TYPE, :tm AS TRANSPORT_MODE, :tt AS TASK_TYPE FROM DUAL) src
            ON (dst.COMPANY_CODE = src.COMPANY_CODE
                AND UPPER(dst.JOB_TYPE) = UPPER(src.JOB_TYPE)
                AND UPPER(dst.TRANSPORT_MODE) = UPPER(src.TRANSPORT_MODE)
                AND UPPER(dst.TASK_TYPE) = UPPER(src.TASK_TYPE))
          WHEN MATCHED THEN
            UPDATE SET dst.DOC_CODES = :docs, dst.UPDATED_BY = :usr, dst.UPDATED_DT = SYSDATE
          WHEN NOT MATCHED THEN
            INSERT (COMPANY_CODE, JOB_TYPE, TRANSPORT_MODE, TASK_TYPE, DOC_CODES, UPDATED_BY, UPDATED_DT)
            VALUES (:comp, :jt, :tm, :tt, :docs, :usr, SYSDATE)`,
        { comp: companyCode, jt: jobType, tm: transportMode, tt: stageCode, docs: docCodes, usr: actor },
        { autoCommit: false }
      ).catch(() => {});
    }

    await connection.commit();
    res.json({ success: true, message: `Dynamic flow saved (${steps.length} stages) for new ${jobType} / ${transportMode} jobs. Existing jobs retain their assigned workflow.` });
  });
};

export const wfFlowDelete = async (req: Request, res: Response): Promise<void> => {
  await withConn(res, async (connection) => {
    const companyCode = val(req.body.company_code ?? (req as any).user?.company_code) || "BSG";
    if (!(await requireSettingsAdmin(req, res, connection, companyCode))) return;

    const jobType = (val(req.body.job_type ?? req.body.JOB_TYPE) || "IMP").toUpperCase();
    const transportMode = (val(req.body.transport_mode ?? req.body.TRANSPORT_MODE) || "S").toUpperCase();

    await freezeCompanyJobFlows(connection, companyCode);

    await connection.execute(
      `DELETE FROM TRK_FLOW_STAGES
        WHERE UPPER(TRIM(COMPANY_CODE)) = UPPER(TRIM(:comp))
          AND UPPER(TRIM(JOB_TYPE)) = UPPER(TRIM(:jt))
          AND UPPER(TRIM(TRANSPORT_MODE)) = UPPER(TRIM(:tm))`,
      { comp: companyCode, jt: jobType, tm: transportMode },
      { autoCommit: true }
    );

    res.json({ success: true, message: `Custom flow cleared for ${jobType} / ${transportMode}.` });
  });
};

export async function freezeCompanyJobFlows(connection: Connection, companyCode: string): Promise<void> {
  await ensureJobWorkflowTable(connection);
  const jobs = await connection.execute<any>(`SELECT s.PRIN_CODE,s.JOB_NO,j.JOB_TYPE,j.TRANSPORT_MODE FROM TRK_SHIPMENT s JOIN TI_JOB j
    ON j.COMPANY_CODE=s.COMPANY_CODE AND j.PRIN_CODE=s.PRIN_CODE AND j.JOB_NO=s.JOB_NO WHERE s.COMPANY_CODE=:comp
      AND NOT EXISTS (SELECT 1 FROM TRK_JOB_WORKFLOW w WHERE w.COMPANY_CODE=s.COMPANY_CODE AND w.PRIN_CODE=s.PRIN_CODE AND w.JOB_NO=s.JOB_NO)`, {comp:companyCode}, {outFormat:oracledb.OUT_FORMAT_OBJECT});
  const configurations = new Map<string,DynamicFlowStep[]>();
  for (const job of jobs.rows || []) {
    const key = `${job.JOB_TYPE}|${job.TRANSPORT_MODE}`;
    let configured = configurations.get(key);
    if (!configured) {
      configured = await resolveDynamicFlowForJob(connection, companyCode, job.JOB_TYPE, job.TRANSPORT_MODE);
      configurations.set(key,configured);
    }
    await assignedJobFlow(connection, companyCode, job.PRIN_CODE, job.JOB_NO, configured);
  }
}

async function workflowRoleInUse(connection: Connection, company: string, roleId: number, description: string): Promise<boolean> {
  await ensureDynamicWorkflowTables(connection);
  const q = await connection.execute<any>(`SELECT (
    SELECT COUNT(*) FROM TRK_FLOW_STAGES WHERE COMPANY_CODE=:comp AND (UPPER(TRIM(ASSIGNED_ROLE))=UPPER(TRIM(:description)) OR ASSIGNED_ROLE=:rid)
    ) + (SELECT COUNT(*) FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE=:comp AND (UPPER(TRIM(ASSIGNED_TEAM))=UPPER(TRIM(:description)) OR ASSIGNED_TEAM=:rid)) CNT FROM DUAL`,
    {comp:company,description,rid:String(roleId)},{outFormat:oracledb.OUT_FORMAT_OBJECT});
  return Number(q.rows?.[0]?.CNT || 0)>0;
}

// Company document master uses the same administration boundary as stages/roles.
export const wfDocumentsList = async(req:Request,res:Response):Promise<void> => {
 await withConn(res,async c=>{
  const company=val(req.body.company_code ?? (req as any).user?.company_code)||'';
  if(!company || !(await requireSettingsAdmin(req,res,c,company)))return;
  const documents=await companyDocuments(c,company);await c.commit();
  res.json({success:true,data:documents});
 });
};
export const wfDocumentSave = async(req:Request,res:Response):Promise<void> => {
 await withConn(res,async c=>{
  const company=val(req.body.company_code ?? (req as any).user?.company_code)||'';
  const actor=company && await requireSettingsAdmin(req,res,c,company);if(!actor)return;
  const creating=req.body.create===true;
  const code=String(req.body.doc_nr||'').trim().toUpperCase(),description=String(req.body.doc_desc||'').trim();
  if(!description||Buffer.byteLength(description,'utf8')>250){res.status(400).json({success:false,message:'Description is required (maximum 250 bytes).'});return;}
  if(creating && code){res.status(400).json({success:false,message:'Document numbers are generated automatically. Do not supply a document number when creating.'});return;}
  if(!creating && !/^[A-Z0-9_-]{1,5}$/.test(code)){res.status(400).json({success:false,message:'Select an existing document to update.'});return;}
  await companyDocuments(c,company);
  if(creating){
    const inserted=await c.execute(`INSERT INTO MS_DOCUMENTS(COMPANY_CODE,DOC_DESC,JOB_TYPE,TRANSPORT_MODE,IS_ACTIVE,USER_ID,USER_DT)
      VALUES(:comp,:description,'ALL','*','Y',:actor,SYSDATE) RETURNING DOC_NR INTO :generated`,
      {comp:company,description,actor,generated:{dir:oracledb.BIND_OUT,type:oracledb.STRING,maxSize:5}});
    const generated=(inserted.outBinds as any)?.generated?.[0];
    if(!generated)throw new Error('Automatic document number was not generated. Apply 08_AUTO_FREIGHT_DOCUMENT_NUMBERS.sql.');
    await c.commit();res.json({success:true,message:`Document ${generated} created.`,data:{doc_nr:generated}});return;
  }
  const exists=await c.execute(`SELECT DOC_NR FROM MS_DOCUMENTS WHERE COMPANY_CODE=:comp AND DOC_NR=:code`,{comp:company,code});
  if(!exists.rows?.length){res.status(404).json({success:false,message:'Document was not found in this company.'});return;}
  const active=req.body.is_active==='N'?'N':'Y';
  if(active==='N'){
   const used=await c.execute(`SELECT 1 FROM TRK_FLOW_STAGES WHERE COMPANY_CODE=:comp AND NVL(IS_ACTIVE,'Y')='Y' AND INSTR(','||DOC_CODES||',',','||:code||',')>0`,{comp:company,code});
   if(used.rows?.length){res.status(409).json({success:false,message:'Remove this document from saved stage flows before deactivating it. Existing jobs keep their documents.'});return;}
  }
  await freezeCompanyJobFlows(c,company);
  await c.execute(`UPDATE MS_DOCUMENTS SET DOC_DESC=:description,IS_ACTIVE=:active,USER_ID=:actor,USER_DT=SYSDATE
    WHERE COMPANY_CODE=:comp AND DOC_NR=:code`,{comp:company,code,description,active,actor});
  await c.commit();res.json({success:true,message:'Company document saved.'});
 });
};
