import {queueFreightDailyReport, validFreightEmail} from "../../services/Freight/freightDailyReport";
import {readFreightTabs,freightScreenOperations} from "../../services/Freight/freightTabAccess";
import {stageNotification} from "../../services/Freight/freightStageNotification";
import {dashboardScope} from "../../services/Freight/freightDashboardScope";
import { companyDocuments, validateCompanyDocuments, jobDocumentAllowed } from "../../services/Freight/freightDocumentMaster";
import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";
import { sendTrackerStageEmail } from "../../services/Freight/freightTrackerNotificationService";
import { parseShippingDocumentPdf } from "../../services/Freight/freightDocumentAiService";
import { uploadPdfBufferToOci } from "../../services/ociUpload.service";
import { syncAttachmentToJobDocuments } from "./freightAttachmentProcedures";
import { resolveDynamicFlowForJob, freezeCompanyJobFlows } from "./freightWorkflowMasterProcedures";
import { assignedJobFlow, hasAssignedRole, formTemplate, requiredDocuments, containerValidation, refreshJobCompletion, requiredFieldsForTemplate, initializeJobTracking } from "../../services/Freight/freightWorkflowRuntime";
import { buildDocMatchClause, getDocAliases } from "./freightAttachmentProcedures";
import { PDFDocument } from "pdf-lib";

type Connection = oracledb.Connection;

// Configuration catalog for tracker levels & tabs
const TRACKER_TABS_CONFIG = [
  {
    serial_no: 539,
    flow_level: 1,
    tab_id: "FFD_REVIEW",
    task_type: "FFD_REVIEW",
    title: "FFD Review",
    subtitle: "B/L & ETA Verification",
    icon: "FileText",
    url_path: "freight/tracker/ffd",
    description: "Review Master/House B/L, Commercial Invoice, and set initial ETA & planned pull-out date.",
  },
  {
    serial_no: 540,
    flow_level: 2,
    tab_id: "PRO_PERMITS",
    task_type: "PRO_PERMITS",
    title: "PRO Permits",
    subtitle: "Ministry Inspection & Permits",
    icon: "ShieldCheck",
    url_path: "freight/tracker/permit",
    description: "Submit & track agricultural/food health inspection permits or food approvals.",
  },
  {
    serial_no: 541,
    flow_level: 3,
    tab_id: "CUSTOMS_BAYAN",
    task_type: "CUSTOMS_BAYAN",
    title: "Customs Bayan",
    subtitle: "Bayan Declaration & Duty",
    icon: "Landmark",
    url_path: "freight/tracker/bayan",
    description: "Process customs declaration, input Bayan declaration number, and record duty fees.",
  },
  {
    serial_no: 542,
    flow_level: 4,
    tab_id: "SHIPPING_LINE_DO",
    task_type: "SHIPPING_LINE_DO",
    title: "Delivery Order (DO)",
    subtitle: "Shipping Line DO & Validity",
    icon: "Ship",
    url_path: "freight/tracker/do",
    description: "Collect Delivery Order, track DO expiry date countdown, and manage revalidations.",
  },
  {
    serial_no: 543,
    flow_level: 5,
    tab_id: "CCRO",
    task_type: "CCRO",
    title: "CCRO / Port Police",
    subtitle: "Customs & Port Police Clearance",
    icon: "Lock",
    url_path: "freight/tracker/ccro",
    description: "Coordinate container seal clearance with Customs Container Release Office & Port Police.",
  },
  {
    serial_no: 544,
    flow_level: 6,
    tab_id: "TRANSPORT",
    task_type: "TRANSPORT",
    title: "Transport Dispatch",
    subtitle: "Fleet & Truck Allocation",
    icon: "Truck",
    url_path: "freight/tracker/transport",
    description: "Assign company fleet or 3rd-party trucking contractors, drivers, and schedule pickups.",
  },
  {
    serial_no: 545,
    flow_level: 7,
    tab_id: "DC_OFFLOAD",
    task_type: "DC_OFFLOAD",
    title: "DC Offloading",
    subtitle: "Warehouse Gate & Offloading",
    icon: "Warehouse",
    url_path: "freight/tracker/dc",
    description: "Record warehouse gate-in, offloading timestamps, container condition, and empty returns.",
  },
];

/**
 * Checks whether a user is allowed to manage Freight Workflow, Mail Admin, & Alerts.
 * Granted ONLY to system/freight Admins OR users explicitly assigned a Freight Admin/Settings
 * screen in the Menu Tree (SEC_MODULE_DATA + SEC_ROLE_FUNCTION_ACCESS_USER).
 */
export async function checkFreightSettingsAccess(
  connection: oracledb.Connection,
  companyCode: string,
  loginId: string
): Promise<boolean> {
  const normLogin = String(loginId || "").toLowerCase().trim();
  if (!normLogin) return false;

  try {
    const roleRes = await connection.execute(
      `SELECT r.ROLE_DESC AS ROLE_ID
         FROM SEC_ROLE_FUNCTION_ACCESS_USER u
         JOIN SEC_ROLE_MASTER r
           ON r.ROLE_ID = u.SERIAL_NO_OR_ROLE_ID
          AND UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(u.COMPANY_CODE))
        WHERE UPPER(TRIM(u.LOGINID)) = UPPER(TRIM(:loginid))
          AND UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))`,
      { loginid: loginId, comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    for (const row of (roleRes.rows as any[]) || []) {
      if (["ADMIN", "COMPANY ADMIN", "COMPANY_ADMIN", "BT INDIAADMIN", "FREIGHT ADMIN", "FREIGHT_ADMIN"].includes(String(row?.ROLE_ID || "").trim().toUpperCase())) {
        return true;
      }
    }
  } catch {
    // Fallback to menu-tree check
  }

  try {
    const menuRes = await connection.execute(
      `SELECT 1 AS ALLOWED
         FROM SEC_MODULE_DATA m
         JOIN SEC_ROLE_FUNCTION_ACCESS_USER a
           ON a.SERIAL_NO_OR_ROLE_ID = m.SERIAL_NO
          AND UPPER(TRIM(a.COMPANY_CODE)) = UPPER(TRIM(:comp))
          AND UPPER(TRIM(a.LOGINID)) = UPPER(TRIM(:loginid))
        WHERE (
                LOWER(NVL(m.URL_PATH, '')) LIKE '%freight/tracker/admin%'
             OR LOWER(NVL(m.URL_PATH, '')) LIKE '%freight/tracker/settings%'
             OR LOWER(NVL(m.URL_PATH, '')) LIKE '%freight/settings%'
             OR LOWER(NVL(m.URL_PATH, '')) LIKE '%freight/workflow%'
             OR LOWER(NVL(m.URL_PATH, '')) LIKE '%freight/masters/workflow%'
              )
          AND (a.SSAVE = 'Y' OR a.SMODIFY = 'Y')
          AND ROWNUM = 1`,
      { comp: companyCode, loginid: loginId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    return ((menuRes.rows as any[]) || []).length > 0;
  } catch {
    return false;
  }
}

export async function checkFreightJobCreateAccess(connection: Connection, company: string, login: string, jobType: string, transportMode: string, operation: "create" | "update" = "create"): Promise<boolean> {
  if (!login) return false;
  if (await checkFreightSettingsAccess(connection,company,login)) return true;
  const mode=['A','AIR'].includes(String(transportMode).toUpperCase())?'air':['R','L','ROAD','LAND'].includes(String(transportMode).toUpperCase())?'road':'sea';
  const direction=String(jobType).toUpperCase()==='EXP'?'export':String(jobType).toUpperCase()==='IRE'?'import%reexport':'import';
  const screen=await connection.execute<any>(`SELECT a.SNEW,a.SSAVE,a.SMODIFY FROM SEC_ROLE_FUNCTION_ACCESS_USER a JOIN SEC_MODULE_DATA m ON m.SERIAL_NO=a.SERIAL_NO_OR_ROLE_ID
    WHERE a.COMPANY_CODE=:comp AND UPPER(TRIM(a.LOGINID))=UPPER(TRIM(:login))
    AND LOWER(RTRIM(REPLACE(TRIM(m.URL_PATH),' ',''),'/')) LIKE :path`,{comp:company,login,path:`%/freight_${mode}/${direction}`},{outFormat:oracledb.OUT_FORMAT_OBJECT});
  if(screen.rows?.length)return screen.rows.some(row=>row[operation==='update'?'SMODIFY':'SNEW']==='Y' && row.SSAVE==='Y');
  const flow = await resolveDynamicFlowForJob(connection,company,jobType,transportMode);
  const roles = await connection.execute<any>(`SELECT r.ROLE_DESC,TO_CHAR(r.ROLE_ID) ROLE_ID FROM SEC_ROLE_MASTER r JOIN SEC_ROLE_FUNCTION_ACCESS_USER u
    ON u.COMPANY_CODE=r.COMPANY_CODE AND u.SERIAL_NO_OR_ROLE_ID=r.ROLE_ID
    WHERE u.COMPANY_CODE=:comp AND UPPER(TRIM(u.LOGINID))=UPPER(TRIM(:login))`,{comp:company,login},{outFormat:oracledb.OUT_FORMAT_OBJECT});
  const names = (roles.rows || []).flatMap((row:any)=>[row.ROLE_DESC,row.ROLE_ID]);
  return hasAssignedRole(flow[0]?.assigned_role || 'FFD_TEAM',names);
}

export interface CustomerScope {
  isCustomer: boolean;
  prinCode: string | null;
  custCode: string | null;
  custName: string | null;
}

/**
 * Resolves whether a login belongs to an external Customer (e.g., BRF / BRF CHICKEN)
 * and maps it to their MS_CUSTOMER.CUST_CODE for strict multi-customer data isolation.
 */
export async function resolveCustomerScope(
  connection: oracledb.Connection,
  companyCode: string,
  loginId: string,
  knownRole?: string
): Promise<CustomerScope> {
  const normLogin = String(loginId || "").toLowerCase().trim();
  if (!normLogin || ["admin", "prodadmin", "qaadmin"].includes(normLogin)) {
    return { isCustomer: false, prinCode: null, custCode: null, custName: null };
  }

  let roleDesc = String(knownRole || "").toLowerCase().trim();
  if (!roleDesc) {
    try {
      const roleRes = await connection.execute(
        `SELECT r.ROLE_DESC AS ROLE_ID
           FROM SEC_ROLE_FUNCTION_ACCESS_USER u
           JOIN SEC_ROLE_MASTER r
             ON r.ROLE_ID = u.SERIAL_NO_OR_ROLE_ID
            AND UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(u.COMPANY_CODE))
          WHERE UPPER(TRIM(u.LOGINID)) = UPPER(TRIM(:loginid))
            AND UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))`,
        { loginid: loginId, comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      roleDesc = ((roleRes.rows as any[]) || [])
        .map((row) => String(row?.ROLE_ID || "").toLowerCase().trim())
        .filter(Boolean)
        .join(" ");
    } catch {
      // Ignore if role master is unmapped
    }
  }

  // Internal staff roles are never treated as external Customer logins
  if (
    roleDesc.includes("admin") ||
    roleDesc.includes("ffd") ||
    roleDesc.includes("pro") ||
    roleDesc.includes("bayan") ||
    roleDesc.includes("custom") ||
    roleDesc.includes("line") ||
    roleDesc.includes("shipping") ||
    roleDesc.includes("ccro") ||
    roleDesc.includes("rop") ||
    roleDesc.includes("police") ||
    roleDesc.includes("transport") ||
    roleDesc.includes("fleet") ||
    roleDesc.includes("dc") ||
    roleDesc.includes("warehouse") ||
    roleDesc.includes("finan") ||
    roleDesc.includes("account")
  ) {
    return { isCustomer: false, prinCode: null, custCode: null, custName: null };
  }

  const hasCustomerRole = roleDesc.includes("customer") || roleDesc.includes("client");
  const hasCustomerLoginPattern =
    normLogin.startsWith("cust_") || normLogin === "user_cust" || normLogin === "customer";

  const upperLogin = normLogin.toUpperCase();
  const strippedCust = upperLogin.startsWith("CUST_") ? upperLogin.slice(5) : null;

  let matchedCust: { CUST_CODE: string; CUST_NAME?: string; PRIN_CODE?: string } | null = null;
  let pinnedPrinCode: string | null = null;
  let secCust: string | null = null;

  // 1a. Read optional PRIN_CODE from CUSTOMERS.SEC_LOGINTEST to pin exact (PRIN_CODE, CUST_CODE)
  try {
    const prinRes = await connection.execute(
      `SELECT PRIN_CODE FROM CUSTOMERS.SEC_LOGINTEST WHERE UPPER(TRIM(LOGINID)) = UPPER(TRIM(:loginid)) FETCH FIRST 1 ROWS ONLY`,
      { loginid: loginId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const pVal = String((prinRes.rows as any[])?.[0]?.PRIN_CODE || "").trim().toUpperCase();
    if (pVal) pinnedPrinCode = pVal;
  } catch {
    // Ignore if PRIN_CODE is unavailable
  }

  // 1b. Read optional SEC_LOGINTEST.CUST_CODE if present
  try {
    const secRes = await connection.execute(
      `SELECT CUST_CODE FROM CUSTOMERS.SEC_LOGINTEST WHERE UPPER(TRIM(LOGINID)) = UPPER(TRIM(:loginid)) FETCH FIRST 1 ROWS ONLY`,
      { loginid: loginId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const cVal = String((secRes.rows as any[])?.[0]?.CUST_CODE || "").trim().toUpperCase();
    if (cVal) secCust = cVal;
  } catch {
    // SEC_LOGINTEST.CUST_CODE column may not exist in all schemas
  }

  const targetCust = secCust || strippedCust || upperLogin;

  // 2. Match against MS_CUSTOMER, pinning PRIN_CODE when SEC_LOGINTEST.PRIN_CODE is set
  if (companyCode && targetCust) {
    try {
      const custRes = await connection.execute(
        `SELECT PRIN_CODE, CUST_CODE, CUST_NAME
           FROM MS_CUSTOMER
          WHERE COMPANY_CODE = :comp
            AND (:prin IS NULL OR UPPER(TRIM(PRIN_CODE)) = :prin)
            AND (UPPER(TRIM(CUST_CODE)) = :c1 OR (:c2 IS NOT NULL AND UPPER(TRIM(CUST_CODE)) = :c2))
          FETCH FIRST 1 ROWS ONLY`,
        { comp: companyCode, prin: pinnedPrinCode, c1: secCust || upperLogin, c2: strippedCust },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      matchedCust = ((custRes.rows as any[])?.[0] as any) || null;
    } catch {
      // Ignore lookup error
    }
  }

  const resolvedCustCode =
    matchedCust?.CUST_CODE
      ? String(matchedCust.CUST_CODE).trim().toUpperCase()
      : (secCust || (hasCustomerLoginPattern && strippedCust ? strippedCust : null));

  const resolvedPrinCode =
    pinnedPrinCode ||
    (matchedCust?.PRIN_CODE ? String(matchedCust.PRIN_CODE).trim().toUpperCase() : null);

  if (hasCustomerRole || hasCustomerLoginPattern || matchedCust) {
    return {
      isCustomer: true,
      prinCode: resolvedPrinCode,
      custCode: resolvedCustCode,
      custName: matchedCust?.CUST_NAME ? String(matchedCust.CUST_NAME).trim() : null,
    };
  }

  return { isCustomer: false, prinCode: null, custCode: null, custName: null };
}

// =============================================================================
// 1. DYNAMIC NAVIGATION & TAB PERMISSIONS (Driven by MS_APPROVER_LEVELS & SEC_ROLE_FUNCTION_ACCESS_USER)
// =============================================================================
export const trkUserNav = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    const loginId = req.body.loginid ?? req.body.LOGINID ?? req.body.user_id ?? (req as any).user?.loginid;
    const flowCode = req.body.flow_code ?? req.body.FLOW_CODE ?? "NORMAL_IMPORT";
    const jobNo = req.body.job_no ?? req.body.JOB_NO ?? null;

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    // Step A: Determine flow code & job type/mode if job_no provided
    let effectiveFlowCode = (flowCode === "CFS" || flowCode === "CFS_TRANSFER") ? "CFS" : "NORM";
    let jobType = String(req.body.job_type ?? req.body.JOB_TYPE ?? "IMP").trim().toUpperCase();
    const rawMode = String(req.body.transport_mode ?? req.body.TRANSPORT_MODE ?? "S").trim().toUpperCase();
    let transportMode = ['L','LAND','ROAD'].includes(rawMode)?'R':rawMode==='AIR'?'A':rawMode==='SEA'?'S':rawMode;
    if(!['IMP','EXP','IRE'].includes(jobType)||!['S','A','R'].includes(transportMode)){res.status(400).json({success:false,message:'Select a valid job type and transport mode.'});return;}
    if (jobNo) {
      const navPrincipal=await resolvePrinCode(connection,companyCode,jobNo,req.body.prin_code ?? req.body.PRIN_CODE);
      if(!navPrincipal){res.status(404).json({success:false,message:'Freight job was not found in this company.'});return;}
      const jobCheck = await connection.execute(
        `SELECT NVL(JOB_FLAG, 'M') AS JOB_FLAG, NVL(JOB_TYPE, 'IMP') AS JOB_TYPE, NVL(TRANSPORT_MODE, 'S') AS TRANSPORT_MODE
           FROM TI_JOB
          WHERE COMPANY_CODE = :company_code AND PRIN_CODE=:principal AND JOB_NO = :job_no`,
        { company_code: companyCode, principal:navPrincipal, job_no: jobNo },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const jobRow: any = (jobCheck.rows as any[])?.[0];
      if (jobRow) {
        jobType = String(jobRow.JOB_TYPE || "IMP").toUpperCase().trim();
        transportMode = String(jobRow.TRANSPORT_MODE || "S").toUpperCase().trim();
        if (jobRow.JOB_FLAG === "C" || jobRow.JOB_TYPE === "CFS") {
          effectiveFlowCode = "CFS";
        }
      }
    }

    // Step B: Query MS_APPROVER_LEVELS for Company's configured LAST_LEVEL
    const approverLevelsResult = await connection.execute(
      `SELECT LAST_LEVEL, FLOW_CODE, LEVEL1_ROLE, LEVEL2_ROLE, LEVEL3_ROLE, LEVEL4_ROLE, LEVEL5_ROLE, LEVEL6_ROLE, LEVEL7_ROLE
         FROM MS_APPROVER_LEVELS
        WHERE COMPANY_CODE = :company_code
          AND PROCESS IN ('TRACKER', 'FREIGHT_TRACKER')
          AND FLOW_CODE = :flow_code`,
      { company_code: companyCode, flow_code: effectiveFlowCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    let lastLevel = 4; // Default fallback: 4-Level Broker
    const approverConfig: any = (approverLevelsResult.rows as any[])?.[0];
    if (approverConfig && approverConfig.LAST_LEVEL) {
      lastLevel = Number(approverConfig.LAST_LEVEL);
    } else if (effectiveFlowCode === "CFS") {
      lastLevel = 1;
    }

    // Step C: Query User's Permissions via SEC_MODULE_DATA & SEC_ROLE_FUNCTION_ACCESS_USER
    // Matches by serial numbers (FMS screens + tracker stages 539-545) or URL_PATH
    const permissionsResult = await connection.execute(
      `SELECT m.URL_PATH, m.SERIAL_NO, a.SSEARCH, a.SSAVE, a.SMODIFY, a.SDELETE, a.SUPLOAD
         FROM SEC_MODULE_DATA m
         LEFT JOIN SEC_ROLE_FUNCTION_ACCESS_USER a
           ON a.SERIAL_NO_OR_ROLE_ID = m.SERIAL_NO
          AND UPPER(TRIM(a.COMPANY_CODE)) = UPPER(TRIM(:company_code))
          AND UPPER(TRIM(a.LOGINID)) = UPPER(TRIM(:loginid))
        WHERE m.SERIAL_NO IN (270, 272, 274, 280, 282, 284, 499, 539, 540, 541, 542, 543, 544, 545, 591)
           OR LOWER(m.URL_PATH) LIKE '%freight/tracker/%'`,
      { company_code: companyCode, loginid: loginId || "" },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const userPermsMap = new Map<string | number, any>();
    for (const p of (permissionsResult.rows as any[]) || []) {
      if (p.URL_PATH) {
        userPermsMap.set(String(p.URL_PATH).toLowerCase().trim(), p);
      }
      if (p.SERIAL_NO) {
        userPermsMap.set(Number(p.SERIAL_NO), p);
      }
    }

    const isAdmin = await checkFreightSettingsAccess(connection, companyCode, String(loginId || ""));

    // Step C.1: Determine User's Role from SEC_ROLE_FUNCTION_ACCESS_USER -> SEC_ROLE_MASTER if assigned
    let userRole = "";
    let userRolesList: string[] = [];
    try {
      const userRoleRes = await connection.execute(
        `SELECT r.ROLE_DESC AS ROLE_ID, TO_CHAR(r.ROLE_ID) AS ROLE_NUM_ID
           FROM SEC_ROLE_FUNCTION_ACCESS_USER u
           JOIN SEC_ROLE_MASTER r
             ON r.ROLE_ID = u.SERIAL_NO_OR_ROLE_ID
            AND UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(u.COMPANY_CODE))
          WHERE UPPER(TRIM(u.LOGINID)) = UPPER(TRIM(:loginid))
            AND UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))`,
        { loginid: loginId || "", comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const rows = (userRoleRes.rows as any[]) || [];
      const roles = rows
        .map((r) => String(r?.ROLE_ID || "").toUpperCase().trim())
        .filter(Boolean);
      const roleIds = rows
        .map((r) => String(r?.ROLE_NUM_ID || "").toUpperCase().trim())
        .filter(Boolean);
      userRolesList = Array.from(new Set([...roles, ...roleIds]));
      if (roles.length > 0) {
        userRole = roles.join(" ");
      }
    } catch {
      // Fallback if role master mapping is not used for this user
    }

    // Step C.2: Determine User's Operational Team
    let userTeam = "FFD";
    const normLogin = String(loginId || "").toLowerCase().trim();
    const normRole = String(userRole || "").toLowerCase().trim();
    const customerScope = await resolveCustomerScope(connection, companyCode, String(loginId || ""), userRole);

    if (isAdmin) {
      userTeam = "ADMIN";
    } else if (normRole.includes("pro") || normLogin.includes("pro")) {
      userTeam = "PRO";
    } else if (normRole.includes("bayan") || normRole.includes("custom") || normLogin.includes("bayan")) {
      userTeam = "BAYAN";
    } else if (normRole.includes("line") || normRole.includes("shipping") || normLogin.includes("line") || normLogin === "user_do" || normLogin.endsWith("_do")) {
      userTeam = "LINE";
    } else if (normRole.includes("ccro") || normRole.includes("rop") || normRole.includes("police") || normLogin.includes("ccro")) {
      userTeam = "CCRO";
    } else if (normRole.includes("transport") || normRole.includes("fleet") || normRole.includes("driver") || normLogin.includes("trans")) {
      userTeam = "TRANSPORT";
    } else if (normRole.includes("dc") || normRole.includes("warehouse") || normLogin.includes("dc")) {
      userTeam = "DC";
    } else if (normRole.includes("finan") || normRole.includes("account") || normLogin.includes("fin")) {
      userTeam = "FINANCE";
    } else if (customerScope.isCustomer) {
      userTeam = "CUSTOMER";
    } else {
      // Deduce from active tracker module permissions (prefer explicit write permissions SSAVE/SMODIFY first)
      const canWriteStage = (serial: number, path: string) => {
        const p = userPermsMap.get(serial) || userPermsMap.get(path);
        return p?.SSAVE === "Y" || p?.SMODIFY === "Y";
      };
      const canViewStage = (serial: number, path: string) => {
        const p = userPermsMap.get(serial) || userPermsMap.get(path);
        return p?.SSEARCH === "Y";
      };

      const wFfd = canWriteStage(539, "freight/tracker/ffd");
      const wPro = canWriteStage(540, "freight/tracker/permit");
      const wBayan = canWriteStage(541, "freight/tracker/bayan");
      const wLine = canWriteStage(542, "freight/tracker/do");
      const wCcro = canWriteStage(543, "freight/tracker/ccro");
      const wTransport = canWriteStage(544, "freight/tracker/transport");
      const wDc = canWriteStage(545, "freight/tracker/dc");

      if (wPro && !wFfd) userTeam = "PRO";
      else if (wBayan && !wFfd) userTeam = "BAYAN";
      else if (wLine && !wFfd) userTeam = "LINE";
      else if (wCcro && !wFfd) userTeam = "CCRO";
      else if (wTransport && !wFfd) userTeam = "TRANSPORT";
      else if (wDc && !wFfd) userTeam = "DC";
      else if (wFfd) userTeam = "FFD";
      else {
        const hasFfd = canViewStage(539, "freight/tracker/ffd");
        const hasPro = canViewStage(540, "freight/tracker/permit");
        const hasBayan = canViewStage(541, "freight/tracker/bayan");
        const hasLine = canViewStage(542, "freight/tracker/do");
        const hasCcro = canViewStage(543, "freight/tracker/ccro");
        const hasTransport = canViewStage(544, "freight/tracker/transport");
        const hasDc = canViewStage(545, "freight/tracker/dc");

        if (hasPro && !hasFfd && !hasBayan && !hasTransport && !hasDc) userTeam = "PRO";
        else if (hasBayan && !hasFfd && !hasTransport && !hasDc) userTeam = "BAYAN";
        else if (hasLine && !hasFfd && !hasTransport && !hasDc) userTeam = "LINE";
        else if (hasCcro && !hasFfd && !hasTransport && !hasDc) userTeam = "CCRO";
        else if (hasTransport && !hasFfd && !hasDc) userTeam = "TRANSPORT";
        else if (hasDc && !hasFfd && !hasTransport) userTeam = "DC";
        else if (hasFfd) userTeam = "FFD";
        else userTeam = "VIEWER";
      }
    }

    let dynamicSteps = await resolveDynamicFlowForJob(connection, companyCode, jobType, transportMode);
    if (jobNo) {
      const principal = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
      if (principal) dynamicSteps = await assignedJobFlow(connection, companyCode, principal, jobNo, dynamicSteps);
    }
    if (!isAdmin && !customerScope.isCustomer) {
      let roleStages:Array<{assigned_role:string|null;form_template:string}>=dynamicSteps;
      if(!jobNo && !req.body.transport_mode && !req.body.job_type){
        const all=await connection.execute<any>(`SELECT f.ASSIGNED_ROLE,s.FORM_TEMPLATE FROM TRK_FLOW_STAGES f JOIN TRK_STAGE_MASTER s ON s.COMPANY_CODE=f.COMPANY_CODE AND s.STAGE_CODE=f.STAGE_CODE WHERE f.COMPANY_CODE=:comp AND NVL(f.IS_ACTIVE,'Y')='Y' ORDER BY f.STEP_SEQ`,{comp:companyCode},{outFormat:oracledb.OUT_FORMAT_OBJECT});
        roleStages=(all.rows||[]).map(row=>({assigned_role:row.ASSIGNED_ROLE,form_template:row.FORM_TEMPLATE}));
      }
      const assigned = roleStages.find(step=>hasAssignedRole(step.assigned_role,userRolesList));
      if(assigned) userTeam = ({FFD_REVIEW:'FFD',PRO_PERMITS:'PRO',CUSTOMS_BAYAN:'BAYAN',SHIPPING_LINE_DO:'LINE',CCRO:'CCRO',TRANSPORT:'TRANSPORT',DC_OFFLOAD:'DC'} as Record<string,string>)[formTemplate(assigned.form_template)] || 'OPERATOR';
      else if(dynamicSteps.length){
        const financial=userPermsMap.get(591)||userPermsMap.get(499);
        userTeam=financial?.SSEARCH==='Y'?'FINANCE':'VIEWER';
      }else{
        const defaults=['FFD_TEAM','PRO_TEAM','BAYAN_TEAM','SHIPPING_LINE','ROP_PORT_POLICE','TRANSPORT_FLEET','DC_WAREHOUSE'];
        const assignedIndex=defaults.findIndex((role,index)=>hasAssignedRole(approverConfig?.[`LEVEL${index+1}_ROLE`]||role,userRolesList));
        if(assignedIndex>=0)userTeam=['FFD','PRO','BAYAN','LINE','CCRO','TRANSPORT','DC'][assignedIndex];
      }
    }

    // Step C.3: Workspace Tabs, Dashboard Tabs & Stage Scoping
    // Modern Smart Freight core tabs: Job, Packlist, Documents, Activities, Tracking
    let allowedWorkspaceTabs: string[] = ["job", "packlist", "documents", "activities", "tracking"];
    let readOnlyWorkspaceTabs: string[] = [];
    let defaultWorkspaceTab = "job";
    let userAssignedStage: number | null = null;
    let allowedDashboardTabs: string[] = ["tracker", "pro-queue", "dc-station", "commercial"];
    let defaultDashboardTab = "tracker";
    let canAccessControlCenter = false;
    let canManageSettings = false;

    switch (userTeam) {
      case "PRO":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist"];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = 2;
        allowedDashboardTabs = ["pro-queue", "tracker"];
        defaultDashboardTab = "pro-queue";
        break;
      case "BAYAN":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist"];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = 3;
        allowedDashboardTabs = ["tracker"];
        defaultDashboardTab = "tracker";
        break;
      case "LINE":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist"];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = 4;
        allowedDashboardTabs = ["tracker"];
        defaultDashboardTab = "tracker";
        break;
      case "CCRO":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist"];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = 5;
        allowedDashboardTabs = ["tracker"];
        defaultDashboardTab = "tracker";
        break;
      case "TRANSPORT":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist"];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = 6;
        allowedDashboardTabs = ["tracker"];
        defaultDashboardTab = "tracker";
        break;
      case "DC":
        // DC warehouse receives cargo: can inspect job & packlist in read-only mode
        allowedWorkspaceTabs = ["job", "packlist", "documents", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist"];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = 7;
        allowedDashboardTabs = ["dc-station", "tracker"];
        defaultDashboardTab = "dc-station";
        break;
      case "FINANCE":
        // Finance audits billing rates, manages activities & job info
        allowedWorkspaceTabs = ["job", "packlist", "documents", "activities", "tracking"];
        readOnlyWorkspaceTabs = ["job", "packlist", "tracking"];
        defaultWorkspaceTab = "activities";
        allowedDashboardTabs = ["commercial", "tracker"];
        defaultDashboardTab = "commercial";
        break;
      case "CUSTOMER":
        // Customer Portal: lands on Customer Portal (create shipments, upload docs, track milestones read-only)
        allowedWorkspaceTabs = ["tracking", "documents"];
        readOnlyWorkspaceTabs = [];
        defaultWorkspaceTab = "tracking";
        userAssignedStage = null;
        allowedDashboardTabs = ["customer-portal", "tracker"];
        defaultDashboardTab = "customer-portal";
        break;
      case "FFD":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "activities", "tracking"];
        defaultWorkspaceTab = "job";
        userAssignedStage = 1;
        allowedDashboardTabs = ["tracker", "pro-queue", "dc-station", "commercial"];
        defaultDashboardTab = "tracker";
        canAccessControlCenter = true;
        break;
      case "ADMIN":
        allowedWorkspaceTabs = ["job", "packlist", "documents", "activities", "tracking"];
        defaultWorkspaceTab = "job";
        userAssignedStage = null;
        allowedDashboardTabs = ["tracker", "pro-queue", "dc-station", "commercial"];
        defaultDashboardTab = "tracker";
        canAccessControlCenter = true;
        canManageSettings = true;
        break;
      default:
        allowedWorkspaceTabs = ['job','packlist','documents','tracking'];
        readOnlyWorkspaceTabs = ['job','packlist'];
        defaultWorkspaceTab = 'tracking';
        allowedDashboardTabs = ['tracker'];
        defaultDashboardTab = 'tracker';
        break;
    }

    // Menu Tree / Admin override: only true Admins or users explicitly granted Workflow/Mail Admin in Menu Tree
    if (!canManageSettings && loginId) {
      canManageSettings = await checkFreightSettingsAccess(connection, companyCode, String(loginId));
    }

    // Dynamic Database Override from SEC_ROLE_FUNCTION_ACCESS_USER for FFD/FINANCE (operational teams stay strictly scoped)
    if (userTeam === "FINANCE") {
      const activitiesPerm = userPermsMap.get(591) || userPermsMap.get(499) || userPermsMap.get("freight/masters/activity") || userPermsMap.get("fms/freight_invoice/invoice");
      if (activitiesPerm) {
        if (activitiesPerm.SSEARCH === "N") {
          allowedWorkspaceTabs = allowedWorkspaceTabs.filter(t => t !== "activities");
        }
        if (activitiesPerm.SSAVE === "N" && activitiesPerm.SMODIFY === "N" && !readOnlyWorkspaceTabs.includes("activities")) {
          readOnlyWorkspaceTabs.push("activities");
        }
      }
    }

    if (userTeam === "FFD" || userTeam === "FINANCE") {
      const jobPerm = userPermsMap.get(280) || userPermsMap.get(282) || userPermsMap.get(284) || userPermsMap.get("freight/freight_sea/import");

      if (jobPerm) {
        if (jobPerm.SSEARCH === "N") {
          allowedWorkspaceTabs = allowedWorkspaceTabs.filter(t => t !== "job");
        }
        if (jobPerm.SSAVE === "N" && jobPerm.SMODIFY === "N" && !readOnlyWorkspaceTabs.includes("job")) {
          readOnlyWorkspaceTabs.push("job");
        }
      }
    }

    // Step D: Filter tabs based on Dynamic Flow Master (TRK_FLOW_STAGES) or fallback to MS_APPROVER_LEVELS
    const activeTabs: any[] = [];
    const hiddenTabs: any[] = [];

    if (dynamicSteps.length > 0) {
      lastLevel = dynamicSteps.length;
      for (const step of dynamicSteps) {
        const templateMeta = TRACKER_TABS_CONFIG.find((t) => t.task_type === step.form_template) || TRACKER_TABS_CONFIG[0];
        const assignedRole = step.assigned_role || templateMeta?.tab_id || null;
        const normAssigned = String(assignedRole || "").toUpperCase().trim();
        let canEdit = false;
        if (userTeam === "CUSTOMER") {
          canEdit = false;
        } else if (isAdmin || userTeam === "ADMIN") {
          canEdit = true;
        } else if (normAssigned) {
          canEdit = hasAssignedRole(normAssigned, userRolesList);
        }

        activeTabs.push({
          serial_no: templateMeta?.serial_no ?? 539,
          flow_level: step.step_seq,
          tab_id: step.stage_code,
          task_type: step.stage_code,
          form_template: step.form_template,
          required_fields: step.required_fields ?? requiredFieldsForTemplate(step.form_template),
          title: step.title,
          subtitle: step.subtitle,
          icon: step.icon || templateMeta?.icon || "FileText",
          url_path: templateMeta?.url_path || "freight/tracker/ffd",
          description: step.subtitle || templateMeta?.description || "",
          sla_hours: step.sla_hours,
          canView: true,
          canEdit,
          canUpload: isAdmin || canEdit || userTeam === "CUSTOMER",
          canDelete: isAdmin,
          isReadOnly: !canEdit,
          isMandatory: true,
          assignedRole,
        });
      }
    } else if (effectiveFlowCode === "CFS") {
      const ccroConfig = TRACKER_TABS_CONFIG.find((t) => t.tab_id === "CCRO")!;
      const perm = userPermsMap.get(ccroConfig.url_path.toLowerCase()) || userPermsMap.get(ccroConfig.serial_no);
      const canView = isAdmin || (perm?.SSEARCH === "Y");
      const canEdit = isAdmin || (perm?.SSAVE === "Y" || perm?.SMODIFY === "Y");
      const canUpload = isAdmin || (perm?.SUPLOAD === "Y");
      const canDelete = isAdmin || (perm?.SDELETE === "Y");

      const tabEntry = {
        ...ccroConfig,
        serial_no: perm?.SERIAL_NO ?? ccroConfig.serial_no,
        canView,
        canEdit,
        canUpload,
        canDelete,
        isReadOnly: !canEdit,
        isMandatory: true,
        assignedRole: approverConfig?.LEVEL1_ROLE ?? "ROP_TEAM",
      };

      if (canView) {
        activeTabs.push(tabEntry);
      } else {
        hiddenTabs.push(tabEntry);
      }
    } else {
      // Normal Flow: Check up to lastLevel
      for (const tab of TRACKER_TABS_CONFIG) {
        if (tab.flow_level > lastLevel) {
          // Beyond company's configured process boundary
          continue;
        }

        const perm = userPermsMap.get(tab.url_path.toLowerCase()) || userPermsMap.get(tab.serial_no);
        const canView = true; // All configured milestone stages are visible in timeline for end-to-end tracking
        let canEdit = isAdmin || (perm?.SSAVE === "Y" || perm?.SMODIFY === "Y");
        const canUpload = isAdmin || (perm?.SUPLOAD === "Y") || (userAssignedStage === tab.flow_level) || userTeam === "CUSTOMER";
        const canDelete = isAdmin || (perm?.SDELETE === "Y");

        // Role-based operational stage scoping:
        // Specialized operational teams can ONLY edit/complete their own assigned stage.
        // Other stages remain visible for end-to-end visibility but strictly locked.
        if (userTeam === "FINANCE" || userTeam === "CUSTOMER") {
          canEdit = false; // Finance & Customer have read-only viewing access on operational tracking
        } else if (userTeam !== "ADMIN") {
          if (userAssignedStage !== null) {
            canEdit = tab.flow_level === userAssignedStage;
          }
        }

        const roleKey = `LEVEL${tab.flow_level}_ROLE`;
        const assignedRole = approverConfig ? approverConfig[roleKey] : null;

        const tabEntry = {
          ...tab,
          serial_no: perm?.SERIAL_NO ?? tab.serial_no,
          canView,
          canEdit,
          canUpload,
          canDelete,
          isReadOnly: !canEdit,
          isMandatory: true,
          assignedRole,
        };

        if (canView) {
          activeTabs.push(tabEntry);
        } else {
          hiddenTabs.push(tabEntry);
        }
      }
    }

    // Load Admin-configured compulsory docs per stage for this (JOB_TYPE, TRANSPORT_MODE)
    if (dynamicSteps.length) userAssignedStage = activeTabs.find(tab=>tab.canEdit)?.flow_level ?? null;

    const stageDocsConfig: Record<string, string[]> = {};
    try {
      await ensureStageDocConfigTable(connection);
      const sdRes = await connection.execute(
        `SELECT TASK_TYPE, DOC_CODES, JOB_TYPE, TRANSPORT_MODE
           FROM TRK_STAGE_DOC_CONFIG
          WHERE COMPANY_CODE = :comp
            AND (JOB_TYPE = :jt OR JOB_TYPE = 'ALL')
            AND (TRANSPORT_MODE = :tm OR TRANSPORT_MODE = 'ALL')
          ORDER BY CASE WHEN JOB_TYPE = :jt AND TRANSPORT_MODE = :tm THEN 1
                        WHEN JOB_TYPE = :jt AND TRANSPORT_MODE = 'ALL' THEN 2
                        WHEN JOB_TYPE = 'ALL' AND TRANSPORT_MODE = :tm THEN 3
                        ELSE 4 END DESC`,
        { comp: companyCode, jt: jobType, tm: transportMode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      for (const r of (sdRes.rows as any[]) || []) {
        const tt = String(r.TASK_TYPE || "").toUpperCase().trim();
        const codes = String(r.DOC_CODES || "")
          .split(",")
          .map((c) => c.trim().toUpperCase())
          .filter(Boolean);
        if (tt) stageDocsConfig[tt] = codes;
      }
    } catch {
      // Non-blocking fallback to built-in defaults
    }

    if (dynamicSteps.length > 0) {
      for (const step of dynamicSteps) {
        stageDocsConfig[step.stage_code] = step.doc_codes;
      }
    }

    const canCreateJob = await checkFreightJobCreateAccess(connection,companyCode,String(loginId || ''),jobType,transportMode);
    if (dynamicSteps.length && canCreateJob) {
      readOnlyWorkspaceTabs = readOnlyWorkspaceTabs.filter(tab=>!['job','packlist'].includes(tab));
    }
    const tabAccess=await readFreightTabs(connection,companyCode,String(loginId||''),(!jobNo&&!req.body.job_type&&!req.body.transport_mode)?undefined:jobType,(!jobNo&&!req.body.job_type&&!req.body.transport_mode)?undefined:transportMode);
    const movementOps=await freightScreenOperations(connection,companyCode,String(loginId||''),(!jobNo&&!req.body.job_type&&!req.body.transport_mode)?undefined:jobType,(!jobNo&&!req.body.job_type&&!req.body.transport_mode)?undefined:transportMode);
    if(!customerScope.isCustomer && movementOps.read){allowedWorkspaceTabs=['job','packlist','activities','tracking'];if(!movementOps.write)readOnlyWorkspaceTabs=['job','packlist','activities'];}
    if(!isAdmin && !customerScope.isCustomer && userTeam==='VIEWER' && !movementOps.read){res.status(403).json({success:false,message:'No Freight screen or workflow role is assigned to this user.'});return;}
    allowedWorkspaceTabs=allowedWorkspaceTabs.filter(tab=>tab==='documents'?tabAccess.tracking:!(tab in tabAccess)||tabAccess[tab as keyof typeof tabAccess]);
    if(!allowedWorkspaceTabs.includes(defaultWorkspaceTab))defaultWorkspaceTab=allowedWorkspaceTabs[0]||'';
    if(!tabAccess.tracking)allowedDashboardTabs=allowedDashboardTabs.filter(tab=>!['tracker','pro-queue','dc-station','customer-portal'].includes(tab));
    if(!tabAccess.activities)allowedDashboardTabs=allowedDashboardTabs.filter(tab=>tab!=='commercial');
    if(!allowedDashboardTabs.includes(defaultDashboardTab))defaultDashboardTab=allowedDashboardTabs[0]||'';
    canAccessControlCenter=canAccessControlCenter && tabAccess.job;
    res.json({
      success: true,
      data: {
        company_code: companyCode,
        flow_code: effectiveFlowCode,
        job_type: jobType,
        transport_mode: transportMode,
        stage_docs_config: stageDocsConfig,
        document_catalog: await companyDocuments(connection,companyCode),
        document_names: Object.assign({},...dynamicSteps.map(step=>step.document_names||{})),
        exact_documents: dynamicSteps.length>0 && dynamicSteps.every(step=>step.exact_documents),
        last_level: lastLevel,
        totalConfiguredLevels: activeTabs.length,
        isCfs: effectiveFlowCode === "CFS_TRANSFER",
        user_team: userTeam,
        user_role: userRole || (isAdmin ? "ADMIN" : userTeam),
        user_assigned_stage: userAssignedStage,
        customer_code: customerScope.custCode,
        customer_name: customerScope.custName,
        allowed_workspace_tabs: allowedWorkspaceTabs.filter(tab=>tab!=="documents"),
        read_only_workspace_tabs: readOnlyWorkspaceTabs.filter(tab=>tab!=="documents"),
        default_workspace_tab: defaultWorkspaceTab,
        allowed_dashboard_tabs: allowedDashboardTabs,
        default_dashboard_tab: defaultDashboardTab,
        can_access_control_center: canAccessControlCenter,
        can_manage_settings: canManageSettings,
        can_create_job: canCreateJob && tabAccess.job,
        can_initialize_tracking:canCreateJob && tabAccess.tracking,
        tab_access:tabAccess,
        activeTabs,
        hiddenTabs,
      },
    });
  });
};

// =============================================================================
// 2. SHIPMENT LIST (Dashboard Query)
// =============================================================================
export const trkShipmentList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const result = await connection.execute(
      `BEGIN
         PROC_TRK_SHIPMENT_LIST(
           :p_company_code,
           :p_stage,
           :p_search,
           :p_from_date,
           :p_to_date,
           :p_result
         );
       END;`,
      {
        p_company_code: value(req.body.company_code ?? req.body.COMPANY_CODE),
        p_stage: value(req.body.stage ?? req.body.STAGE),
        p_search: value(req.body.search ?? req.body.SEARCH),
        p_from_date: toDate(req.body.from_date ?? req.body.FROM_DATE),
        p_to_date: toDate(req.body.to_date ?? req.body.TO_DATE),
        p_result: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    let rows = await rowsFromCursor((result.outBinds as any).p_result);
    const companyCode = String(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code ?? "");
    const loginId = String((req as any).user?.loginid ?? req.body.loginid ?? req.body.user_id ?? "");
    if (companyCode && loginId) {
      const custScope = await resolveCustomerScope(connection, companyCode, loginId);
      if (custScope.isCustomer) {
        rows = custScope.custCode
          ? rows.filter((r: any) => {
              const cMatch = String(r.CUST_CODE || r.cust_code || "").trim().toUpperCase() === custScope.custCode;
              const pMatch = !custScope.prinCode || String(r.PRIN_CODE || r.prin_code || "").trim().toUpperCase() === custScope.prinCode;
              return cMatch && pMatch;
            })
          : [];
      }
    }
    res.json({ success: true, data: rows, totalCount: rows.length });
  });
};

// =============================================================================
// 3. SHIPMENT GET (Full Details: Header, Tasks, Containers, Events)
// =============================================================================
export const trkShipmentGet = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);

    if (!companyCode || !jobNo || !prinCode) {
      res.status(400).json({ success: false, message: "company_code, job_no, and valid prin_code are required" });
      return;
    }

    const result = await connection.execute(
      `BEGIN
         PROC_TRK_SHIPMENT_GET(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_header,
           :p_tasks,
           :p_containers,
           :p_events
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_no: jobNo,
        p_header: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        p_tasks: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        p_containers: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        p_events: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const outBinds = result.outBinds as any;
    const headerRows = await rowsFromCursor(outBinds.p_header);
    const taskRows = await rowsFromCursor(outBinds.p_tasks);
    const containerRows = await rowsFromCursor(outBinds.p_containers);
    const eventRows = await rowsFromCursor(outBinds.p_events);

    const header = headerRows[0] ?? null;
    if (header) {
      header.DOC_REF = header.DOC_REF || header.BL_NUMBER;
      header.BL_NUMBER = header.BL_NUMBER || header.DOC_REF;
      // Ensure all stage metadata fields on TRK_SHIPMENT (PLANNED_PULL_OUT, IS_DRY, IS_IMPORTANT, etc.) are hydrated
      try {
        const metaRes = await connection.execute(
          `SELECT *
             FROM TRK_SHIPMENT
            WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job
            FETCH FIRST 1 ROWS ONLY`,
          { comp: companyCode, prin: prinCode, job: jobNo },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const meta: any = (metaRes.rows as any[])?.[0];
        if (meta) {
          for (const [k, v] of Object.entries(meta)) {
            if (header[k] === undefined || header[k] === null || header[k] === "") {
              header[k] = v;
            }
          }
          header.PLANNED_PULL_OUT = header.PLANNED_PULL_OUT ?? meta.PLANNED_PULL_OUT ?? meta.PLANNED_PULL_OUT_DATE ?? meta.PULL_OUT_DATE ?? null;
          header.BAYAN_NO = header.BAYAN_NO ?? meta.BAYAN_NO ?? meta.EXPORT_BAYAN_NO ?? null;
        }
      } catch {
        // Non-blocking fallback
      }
      // Hydrate JOB_TYPE, TRANSPORT_MODE, JOB_FLAG, CUST_NAME, PRIN_NAME from TI_JOB
      try {
        const jobMetaRes = await connection.execute(
          `SELECT j.JOB_TYPE, j.TRANSPORT_MODE, j.JOB_FLAG, j.CUST_CODE, j.PORT_CODE, j.DESTINATION_PORT,
                  COALESCE(c.CUST_NAME, (SELECT MAX(c2.CUST_NAME) FROM MS_CUSTOMER c2 WHERE c2.COMPANY_CODE = j.COMPANY_CODE AND TRIM(c2.CUST_CODE) = TRIM(j.CUST_CODE))) AS CUST_NAME,
                  p.PRIN_NAME
             FROM TI_JOB j
             LEFT JOIN MS_CUSTOMER c ON c.COMPANY_CODE = j.COMPANY_CODE AND c.PRIN_CODE = j.PRIN_CODE AND TRIM(c.CUST_CODE) = TRIM(j.CUST_CODE)
             LEFT JOIN MS_PRINCIPAL p ON p.COMPANY_CODE = j.COMPANY_CODE AND p.PRIN_CODE = j.PRIN_CODE
            WHERE j.COMPANY_CODE = :comp AND j.PRIN_CODE = :prin AND j.JOB_NO = :job
            FETCH FIRST 1 ROWS ONLY`,
          { comp: companyCode, prin: prinCode, job: jobNo },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const jm: any = (jobMetaRes.rows as any[])?.[0];
        if (jm) {
          for (const [k, v] of Object.entries(jm)) {
            if (header[k] === undefined || header[k] === null || header[k] === "") {
              header[k] = v;
            }
          }
        }
      } catch {
        // Non-blocking fallback
      }

      // Hydrate DC_REMARK from TRK_SHIPMENT_EVENTS if TRK_SHIPMENT lacks DC_REMARK column
      if (!header.DC_REMARK) {
        const dcEv = (eventRows || []).find((ev: any) => String(ev.EVENT_TYPE || "").toUpperCase() === "DC_REMARK" && ev.REMARK);
        if (dcEv) {
          header.DC_REMARK = dcEv.REMARK;
        }
      }
    }

    // Fallback: if TRK_CONTAINERS is empty, fetch from TF_CONTAINER_DET (Pack List) and sync into TRK_CONTAINERS
    let effectiveContainers = containerRows || [];
    if (effectiveContainers.length === 0) {
      try {
        const detRes = await connection.execute(
          `SELECT CONTAINER_NO, SEAL_NO, CONTN_TYPE
             FROM TF_CONTAINER_DET
            WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job`,
          { comp: companyCode, prin: prinCode, job: jobNo },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const detRows = (detRes.rows as any[]) || [];
        for (const d of detRows) {
          const cNo = String(d.CONTAINER_NO || "").trim();
          if (!cNo) continue;
          try {
            await connection.execute(
              `INSERT INTO TRK_CONTAINERS (CONTAINER_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, CONTAINER_NUMBER, SEAL_NO, STATUS, CREATED_DT)
               VALUES (RAWTOHEX(SYS_GUID()), :comp, :prin, :job, :cno, :seal, 'PENDING', SYSDATE)`,
              { comp: companyCode, prin: prinCode, job: jobNo, cno: cNo, seal: d.SEAL_NO || null },
              { autoCommit: true }
            );
          } catch { /* ignore duplicate */ }
        }
        if (detRows.length > 0) {
          const reFetch = await connection.execute(
            `SELECT * FROM TRK_CONTAINERS WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job ORDER BY CREATED_DT`,
            { comp: companyCode, prin: prinCode, job: jobNo },
            { outFormat: oracledb.OUT_FORMAT_OBJECT }
          );
          effectiveContainers = (reFetch.rows as any[]) || [];
        }
      } catch { /* non-blocking fallback */ }
    }

    const normalizedContainers = effectiveContainers.map((c: any) => {
      const trRemark = String(c.TRANSPORT_REMARK || "");
      const parsedPhone = trRemark.startsWith("Phone:") ? trRemark.replace(/^Phone:\s*/i, "").trim() : "";
      return {
        ...c,
        CONTAINER_NO: c.CONTAINER_NO || c.CONTAINER_NUMBER,
        CONTAINER_NUMBER: c.CONTAINER_NUMBER || c.CONTAINER_NO,
        TRUCK_PLATE: c.TRUCK_PLATE || c.TRUCK_PLATE_NUMBER,
        TRUCK_PLATE_NUMBER: c.TRUCK_PLATE_NUMBER || c.TRUCK_PLATE,
        DRIVER_PHONE: c.DRIVER_PHONE || parsedPhone || null,
      };
    });

    // Calculate progress statistics
    effectiveContainers = effectiveContainers.map((container:any)=>({...container,
      TRUCK_PLATE:container.TRUCK_PLATE || container.TRUCK_PLATE_NUMBER,
      DRIVER_PHONE:container.DRIVER_PHONE || String(container.TRANSPORT_REMARK || '').match(/Phone:\s*(.+)/i)?.[1] || null,
    }));

    const configuredFlow = await resolveDynamicFlowForJob(connection,companyCode,header?.JOB_TYPE || 'IMP',header?.TRANSPORT_MODE || 'S');
    const assignedFlow = await assignedJobFlow(connection,companyCode,prinCode,jobNo,configuredFlow);
    for (const task of taskRows) {
      const stage = assignedFlow.find(step=>step.stage_code===task.TASK_TYPE);
      task.TITLE=stage?.title || task.TASK_TYPE;
      task.FORM_TEMPLATE=stage?.form_template || task.TASK_TYPE;
    }
    const totalTasks = taskRows.length;
    const completedTasks = taskRows.filter((t: any) => t.STATUS === "COMPLETED").length;
    const onHoldTasks = taskRows.filter((t: any) => t.STATUS === "ON_HOLD").length;
    const progressPercent = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    if (header) {
      header.TOTAL_LEVELS = totalTasks;
      header.OVERALL_STATUS =
        ((totalTasks > 0 && completedTasks === totalTasks)
          ? "COMPLETED"
          : onHoldTasks > 0
            ? "ON_HOLD"
            : "IN_PROGRESS");
    }

    res.json({
      success: true,
      data: {
        header,
        tasks: taskRows,
        containers: normalizedContainers,
        events: eventRows,
        stats: {
          totalTasks,
          completedTasks,
          onHoldTasks,
          progressPercent,
        },
      },
    });
  });
};

// =============================================================================
// 4. SHIPMENT INIT (Spawns tracking and tasks for an existing TI_JOB)
// =============================================================================
export const trkShipmentInit = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "SYSTEM");

    if (!companyCode || !jobNo || !prinCode) {
      res.status(400).json({ success: false, message: "company_code, job_no, and valid prin_code are required" });
      return;
    }

    const metadata=await connection.execute<any>(`SELECT JOB_TYPE,TRANSPORT_MODE FROM TI_JOB WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,{comp:companyCode,prin:prinCode,job:jobNo},{outFormat:oracledb.OUT_FORMAT_OBJECT});
    const job=metadata.rows?.[0];if(!job){res.status(404).json({success:false,message:'Freight job was not found.'});return;}
    const actor=String((req as any).user?.loginid || '');
    if(!(await checkFreightJobCreateAccess(connection,companyCode,actor,job.JOB_TYPE,job.TRANSPORT_MODE))){res.status(403).json({success:false,message:'Only a user with job creation permission or the initial stage role can initialize tracking.'});return;}
    await initializeJobTracking(connection,companyCode,prinCode,jobNo,actor,await resolveDynamicFlowForJob(connection,companyCode,job.JOB_TYPE,job.TRANSPORT_MODE));
    await connection.commit();

    res.json({
      success: true,
      message: `Tracking successfully initialized for Freight Job ${jobNo}`,
      data: { job_no: jobNo },
    });
  });
};

// =============================================================================
// 5. TASK UPDATE (In Progress, On Hold, Completed + Auto-evaluate Gate)
// =============================================================================
// 5. TASK UPDATE (In Progress, On Hold, Completed + Auto-evaluate Gate)
// =============================================================================
export const trkTaskUpdate = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
    const taskType = value(req.body.task_type ?? req.body.TASK_TYPE);
    const rawStatus = value(req.body.status ?? req.body.STATUS);
    let status = String(rawStatus || 'IN_PROGRESS').trim().toUpperCase();
    if (['DONE', 'COMPLETE', 'FINISHED', 'APPROVED'].includes(status)) {
      status = 'COMPLETED';
    } else if (['HOLD', 'HELD'].includes(status)) {
      status = 'ON_HOLD';
    } else if (!['IN_PROGRESS', 'ON_HOLD', 'COMPLETED'].includes(status)) {
      status = 'IN_PROGRESS';
    }
    if (!rawStatus || !['IN_PROGRESS','ON_HOLD','COMPLETED','DONE','COMPLETE','FINISHED','APPROVED','HOLD','HELD'].includes(String(rawStatus).trim().toUpperCase())) {
      res.status(400).json({success:false,message:'Supply a valid stage status: IN_PROGRESS, ON_HOLD or COMPLETED.'}); return;
    }
    const holdEntity = value(req.body.hold_entity ?? req.body.HOLD_ENTITY);
    const holdReason = value(req.body.hold_reason ?? req.body.HOLD_REASON);
    const holdRemark = value(req.body.hold_remark ?? req.body.HOLD_REMARK);
    const releaseRemark = value(req.body.release_remark ?? req.body.RELEASE_REMARK);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "SYSTEM");

    if (!companyCode || !jobNo || !prinCode || !taskType || !status) {
      res.status(400).json({
        success: false,
        message: "company_code, job_no, prin_code, task_type, and status are required",
      });
      return;
    }

    // Resolve exact task type stored in TRK_SHIPMENT_TASKS
    let resolvedTaskType = taskType;
    try {
      const taskTypeCheck = await connection.execute(
        `SELECT TASK_TYPE
           FROM TRK_SHIPMENT_TASKS
          WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job
            AND (
                 TASK_TYPE = :tt
              OR (:tt IN ('PRO_PERMITS', 'PERMIT') AND TASK_TYPE IN ('PRO_PERMITS', 'PERMIT'))
              OR (:tt IN ('CUSTOMS_BAYAN', 'BAYAN') AND TASK_TYPE IN ('CUSTOMS_BAYAN', 'BAYAN'))
              OR (:tt IN ('SHIPPING_LINE_DO', 'DO') AND TASK_TYPE IN ('SHIPPING_LINE_DO', 'DO'))
              OR (:tt IN ('DC_OFFLOAD', 'DC') AND TASK_TYPE IN ('DC_OFFLOAD', 'DC'))
            )
            AND ROWNUM = 1`,
        { comp: companyCode, prin: prinCode, job: jobNo, tt: taskType },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const row: any = (taskTypeCheck.rows as any[])?.[0];
      if (row?.TASK_TYPE) {
        resolvedTaskType = String(row.TASK_TYPE).trim();
      }
    } catch (tErr) {
      console.warn("[trkTaskUpdate] Task type resolution fallback:", tErr);
    }

    const jobMeta = await connection.execute<any>(
      `SELECT NVL(JOB_TYPE,'IMP') JOB_TYPE, NVL(TRANSPORT_MODE,'S') TRANSPORT_MODE FROM TI_JOB
       WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,
      { comp: companyCode, prin: prinCode, job: jobNo }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    const configured = await resolveDynamicFlowForJob(connection, companyCode, jobMeta.rows?.[0]?.JOB_TYPE, jobMeta.rows?.[0]?.TRANSPORT_MODE);
    const assignedFlow = await assignedJobFlow(connection, companyCode, prinCode, jobNo, configured);
    const stage = assignedFlow.find(step => step.stage_code === resolvedTaskType);
    if (!stage) { res.status(404).json({ success: false, message: "Stage is not assigned to this job." }); return; }
    const templateType = formTemplate(stage.form_template || resolvedTaskType);

    // Stage-level RBAC enforcement: allow Admins OR any user whose SEC_ROLE_MASTER role matches this stage (supports multiple members per role)
    const actorLogin = String((req as any).user?.loginid || "").toLowerCase().trim();
    if (!actorLogin) { res.status(401).json({success:false,message:'Authentication required.'}); return; }
    const isAdminActor = await checkFreightSettingsAccess(connection, companyCode, actorLogin);
    if (!isAdminActor && actorLogin) {
      let authorizedByRole = false;
      let assignedTeam = "";
      try {
        const taskTeamRes = await connection.execute(
          `SELECT ASSIGNED_TEAM FROM TRK_SHIPMENT_TASKS
            WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job AND UPPER(TRIM(TASK_TYPE)) = UPPER(TRIM(:tt)) AND ROWNUM = 1`,
          { comp: companyCode, prin: prinCode, job: jobNo, tt: resolvedTaskType },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        assignedTeam = String((taskTeamRes.rows as any[])?.[0]?.ASSIGNED_TEAM || "").toUpperCase().trim();

        const userRolesRes = await connection.execute(
          `SELECT UPPER(TRIM(r.ROLE_DESC)) AS ROLE_DESC, TO_CHAR(r.ROLE_ID) AS ROLE_ID
             FROM SEC_ROLE_FUNCTION_ACCESS_USER u
             JOIN SEC_ROLE_MASTER r
               ON r.ROLE_ID = u.SERIAL_NO_OR_ROLE_ID
              AND UPPER(TRIM(r.COMPANY_CODE)) = UPPER(TRIM(u.COMPANY_CODE))
            WHERE UPPER(TRIM(u.LOGINID)) = UPPER(TRIM(:loginid))
              AND UPPER(TRIM(u.COMPANY_CODE)) = UPPER(TRIM(:comp))`,
          { loginid: actorLogin, comp: companyCode },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const actorRoles = ((userRolesRes.rows as any[]) || []).flatMap((r) => [
          String(r.ROLE_DESC || "").toUpperCase().trim(),
          String(r.ROLE_ID || "").toUpperCase().trim(),
        ]).filter(Boolean);

        if (assignedTeam && hasAssignedRole(assignedTeam, actorRoles)) {
          authorizedByRole = true;
        }
      } catch (error) { throw error; }

      if (!authorizedByRole) {
        res.status(403).json({ success: false, message: `Access denied: user '${actorLogin}' is not assigned to stage '${resolvedTaskType}'.` });
        return;
      }
    }

    // Serialize progression of the same job before checking previous stages.
    await connection.execute(`SELECT JOB_NO FROM TRK_SHIPMENT WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job FOR UPDATE`,
      { comp: companyCode, prin: prinCode, job: jobNo });
    const lockedTask = await connection.execute<any>(`SELECT STATUS FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND TASK_TYPE=:task`,
      {comp:companyCode,prin:prinCode,job:jobNo,task:resolvedTaskType},{outFormat:oracledb.OUT_FORMAT_OBJECT});
    if (lockedTask.rows?.[0]?.STATUS === 'COMPLETED') {
      res.status(409).json({success:false,message:'This stage is already completed. Completed stages cannot be changed.'}); return;
    }
    if (lockedTask.rows?.[0]?.STATUS === 'ON_HOLD' && status !== 'ON_HOLD' && !releaseRemark) {
      res.status(400).json({success:false,message:'A release remark is required to release a held stage.'}); return;
    }
    if (status === 'ON_HOLD' && (!holdEntity || !holdReason || !holdRemark)) {
      res.status(400).json({ success: false, message: 'Hold entity, reason and remark are required.' }); return;
    }
    if (status === 'COMPLETED') {
      const validation = await validateStageCompletion(connection, companyCode, prinCode, jobNo, stage, req.body);
      if (validation) { res.status(400).json({ success: false, message: validation }); return; }
    }

    // Sequential workflow gate: block completing a stage if any earlier stage is ON_HOLD or incomplete
    if (status === "COMPLETED") {
      try {
        const seqRes = await connection.execute(
          `SELECT FLOW_LEVEL, TASK_TYPE, STATUS
             FROM TRK_SHIPMENT_TASKS
            WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job
            ORDER BY FLOW_LEVEL ASC`,
          { comp: companyCode, prin: prinCode, job: jobNo },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const allTasks = (seqRes.rows as any[]) || [];
        const targetTask = allTasks.find((t) => String(t.TASK_TYPE || "").toUpperCase() === String(resolvedTaskType).toUpperCase());
        if (targetTask) {
          const blocking = allTasks.find(
            (t) => Number(t.FLOW_LEVEL) < Number(targetTask.FLOW_LEVEL) && String(t.STATUS || "").toUpperCase() !== "COMPLETED"
          );
          if (blocking) {
            res.status(400).json({
              success: false,
              message: `Cannot complete ${resolvedTaskType}: previous stage '${blocking.TASK_TYPE}' (Level ${blocking.FLOW_LEVEL}) is currently ${blocking.STATUS}. Complete or release the previous stage first.`,
            });
            return;
          }
        }
      } catch (seqErr) {
        throw seqErr;
      }
    }

    const updated = await connection.execute(
      `UPDATE TRK_SHIPMENT_TASKS SET STATUS=:status,
        COMPLETED_BY=CASE WHEN :status='COMPLETED' THEN :actor ELSE NULL END,
        COMPLETED_DT=CASE WHEN :status='COMPLETED' THEN SYSDATE ELSE NULL END,
        HOLD_ENTITY=:entity, HOLD_REASON=:reason, HOLD_REMARK=:remark, RELEASE_REMARK=:release
       WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND TASK_TYPE=:task`,
      { status, actor: userId, entity: holdEntity, reason: holdReason, remark: holdRemark, release: releaseRemark,
        comp: companyCode, prin: prinCode, job: jobNo, task: resolvedTaskType });
    if (updated.rowsAffected !== 1) throw new Error('Expected exactly one assigned stage task.');
    await connection.execute(`INSERT INTO TRK_SHIPMENT_EVENTS
      (EVENT_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, EVENT_TYPE, ACTOR_ID, REMARK, CREATED_DT)
      VALUES (RAWTOHEX(SYS_GUID()),:comp,:prin,:job,:event,:actor,:remark,SYSDATE)`,
      { comp: companyCode, prin: prinCode, job: jobNo, event: status === 'COMPLETED' ? 'TASK_COMPLETED' : status === 'ON_HOLD' ? 'HOLD_APPLIED' : lockedTask.rows?.[0]?.STATUS==='ON_HOLD' ? 'HOLD_RELEASED' : 'TASK_UPDATED', actor: userId, remark: `${resolvedTaskType}: ${status} ${releaseRemark || holdRemark || ''}` });

    await persistStageMetadata(connection, companyCode, prinCode, jobNo, templateType, req.body, userId || actorLogin);

    const isCompleted = await refreshJobCompletion(connection, companyCode, prinCode, jobNo, userId || actorLogin);

    // Trigger background email notification (non-blocking)
    
    // Insert Meaningful, Role-Clear In-App Notification (non-blocking)
    try {
      const notification=stageNotification(assignedFlow,resolvedTaskType,status,jobNo,userId||actorLogin,isCompleted,{holdEntity,holdReason,holdRemark,releaseRemark});
      const notifTitle=notification.title,notifMsg=notification.message,notifCat=notification.category;

      await connection.execute(
        `INSERT INTO TRK_NOTIFICATIONS (NOTIFICATION_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, RECIPIENT_ID, CHANNEL, CATEGORY, TITLE, MESSAGE, IS_READ, CREATED_DT)
          VALUES (RAWTOHEX(SYS_GUID()), :comp, :prin, :job, 'ALL', 'IN_APP', :cat, :title, :msg, 'N', SYSDATE)`,
        { comp: companyCode, prin: prinCode, job: jobNo, cat: notifCat, title: notifTitle, msg: notifMsg },
        { autoCommit: false }
      );
    } catch (notifErr) {
      throw notifErr;
    }

    await connection.commit();

    // Auto-sync milestone to TT_ALERT_DATES for PowerBuilder compatibility
    if (status === 'COMPLETED') {
      try {
        const opCodes: number[] = [];
        if (taskType === 'FFD_REVIEW') opCodes.push(13, 51);
        else if (taskType === 'PRO_PERMITS' || taskType === 'PERMIT') opCodes.push(40);
        else if (taskType === 'CUSTOMS_BAYAN' || taskType === 'BAYAN') opCodes.push(38, 39);
        else if (taskType === 'SHIPPING_LINE_DO' || taskType === 'DO') opCodes.push(37);
        else if (taskType === 'CCRO') opCodes.push(40);
        else if (taskType === 'TRANSPORT') opCodes.push(41);
        else if (taskType === 'DC_OFFLOAD' || taskType === 'DC') opCodes.push(43, 44);

        for (const opCode of opCodes) {
          await connection.execute(
            `MERGE INTO TT_ALERT_DATES d
             USING (
               SELECT :comp AS company_code,
                      :prin AS prin_code,
                      :job AS job_no,
                      :op_code AS op_code,
                      TRUNC(SYSDATE) AS op_date,
                      :usr AS user_id,
                      'Milestone completed in Live Tracking' AS remarks,
                      'IMP' AS op_type,
                      1 AS op_count,
                      'Y' AS op_yesno
                 FROM DUAL
             ) s
             ON (d.COMPANY_CODE = s.company_code AND d.PRIN_CODE = s.prin_code AND d.JOB_NO = s.job_no AND d.OP_CODE = s.op_code)
             WHEN MATCHED THEN
               UPDATE SET d.OP_DATE = s.op_date, d.OP_YESNO = 'Y', d.REMARKS = s.remarks, d.USER_ID = s.user_id
             WHEN NOT MATCHED THEN
               INSERT (COMPANY_CODE, PRIN_CODE, JOB_NO, OP_CODE, OP_DATE, USER_ID, REMARKS, OP_TYPE, OP_COUNT, OP_YESNO)
               VALUES (s.company_code, s.prin_code, s.job_no, s.op_code, s.op_date, s.user_id, s.remarks, s.op_type, s.op_count, s.op_yesno)`,
            { comp: companyCode, prin: prinCode, job: jobNo, op_code: opCode, usr: userId || 'ADMIN' },
            { autoCommit: true }
          );
        }
      } catch (alertSyncErr) {
        console.warn('[trkTaskUpdate] TT_ALERT_DATES sync warning (non-blocking):', alertSyncErr);
      }
    }

    try {
      await sendTrackerStageEmail(connection, {
        companyCode,
        prinCode,
        jobNo,
        taskType: resolvedTaskType,
        status: status as any,
        holdEntity,
        holdReason,
        holdRemark,
        releaseRemark,
        actorId: userId,
      });
    } catch (err) {
      console.warn("[trkTaskUpdate] Email notification warning:", err);
    }

    res.json({
      success: true,
      message: `Task ${taskType} updated to ${status} successfully`,
      is_completed: isCompleted,
    });
  });
};

// =============================================================================
// 6. CONTAINER OFFLOAD (DC Stamping & PowerBuilder Sync)
// =============================================================================
export const trkContainerOffload = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
    const containerNumber = value(
      req.body.container_number ?? req.body.CONTAINER_NUMBER ?? req.body.container_no ?? req.body.CONTAINER_NO
    );
    const dcRemark = value(req.body.dc_remark ?? req.body.DC_REMARK);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "SYSTEM");

    if (!companyCode || !jobNo || !prinCode || !containerNumber) {
      res.status(400).json({
        success: false,
        message: "company_code, job_no, prin_code, and container_number are required",
      });
      return;
    }

    if (!(await authorizeOperationalTemplates(req,res,connection,companyCode,prinCode,jobNo,['DC_OFFLOAD']))) return;
    await connection.execute(
      `BEGIN
         PROC_TRK_CONTAINER_OFFLOAD(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_container_number,
           :p_dc_remark,
           :p_user_id
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_no: jobNo,
        p_container_number: containerNumber,
        p_dc_remark: dcRemark,
        p_user_id: userId,
      },
      { autoCommit: true }
    );

    await refreshJobCompletion(connection,companyCode,prinCode,jobNo,userId || 'SYSTEM');
    await connection.commit();

    res.json({
      success: true,
      message: `Container ${containerNumber} offloaded successfully`,
    });
  });
};

// =============================================================================
// 7. CHECK COMPLETION GATE
// =============================================================================
export const trkCheckCompletion = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "SYSTEM");

    if (!companyCode || !jobNo || !prinCode) {
      res.status(400).json({ success: false, message: "company_code, job_no, and valid prin_code are required" });
      return;
    }

    const isCompleted = await refreshJobCompletion(connection, companyCode, prinCode, jobNo, userId || 'SYSTEM');
    await connection.commit();

    res.json({
      success: true,
      is_completed: isCompleted,
      message: isCompleted ? "Job successfully completed" : "Job has pending tasks remaining",
    });
  });
};

// =============================================================================
// 8. CFS FAST-TRACK JOB CREATION
// =============================================================================
export const trkCfsCreate = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const prinCode = value(req.body.prin_code ?? req.body.PRIN_CODE);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "SYSTEM");
    const blNumber = value(req.body.bl_number ?? req.body.BL_NUMBER ?? req.body.doc_ref ?? req.body.DOC_REF);
    const custCode = value(req.body.cust_code ?? req.body.CUST_CODE);
    const portCode = value(req.body.port_code ?? req.body.PORT_CODE ?? "PORT");
    const containers = Array.isArray(req.body.containers) ? req.body.containers : [];

    if (!companyCode || !prinCode || !custCode) {
      res.status(400).json({ success: false, message: "company_code, prin_code, and cust_code are required" });
      return;
    }

    let divCode = value(req.body.div_code ?? req.body.DIV_CODE);
    let deptCode = value(req.body.dept_code ?? req.body.DEPT_CODE);
    if (!divCode || !deptCode) {
      try {
        const pairRes = await connection.execute(
          `SELECT d.DIV_CODE, m.DEPT_CODE 
             FROM MS_HR_DIVISION d
             JOIN MS_DEPARTMENT m ON d.COMPANY_CODE = m.COMPANY_CODE AND d.DIV_CODE = m.DIV_CODE
            WHERE d.COMPANY_CODE = :comp
            ORDER BY CASE WHEN m.DEPT_CODE = 'FRT' THEN 1 ELSE 2 END`,
          { comp: companyCode }
        );
        if (pairRes.rows && pairRes.rows.length > 0) {
          const row: any = pairRes.rows[0];
          divCode = row.DIV_CODE ?? row[0];
          deptCode = row.DEPT_CODE ?? row[1];
        }
      } catch (dErr) {
        console.warn("Could not dynamically resolve division/department:", dErr);
      }
    }
    divCode = divCode || "10";
    deptCode = deptCode || "FRT";

    // Step 1: Create TI_JOB with JOB_FLAG = 'C' (CFS) via PROC_FRT_JOB_SAVE
    const saveJobResult = await connection.execute(
      `BEGIN
         PROC_FRT_JOB_SAVE(
           :p_company_code,
           :p_prin_code,
           NULL, -- p_job_no: generates new number
           SYSDATE,
           'CFS', -- p_job_type
           'S', -- p_transport_mode
           :p_dept_code,
           :p_div_code,
           'Combined services', NULL, NULL,
           'Normal', '01', NULL,
           :p_doc_ref,
           NULL, NULL,
           :p_port_code,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           SYSDATE + 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           'OMR', 1, 0, 0, 1,
           :p_cust_code,
           NULL, NULL, NULL, 'CFS Transfer Fast-Track Shipment', NULL, NULL,
           NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'N',
           'C', -- p_job_flag = CFS Transfer!
           'Y', SYSDATE, 'N', NULL, 'N', NULL, 'N', NULL,
           'CFS Fast-Track Transfer Job Created',
           NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL,
           :p_user_id,
           :p_job_no_out
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_dept_code: deptCode,
        p_div_code: divCode,
        p_doc_ref: blNumber,
        p_port_code: portCode,
        p_cust_code: custCode,
        p_user_id: userId,
        p_job_no_out: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 30 },
      },
      { autoCommit: true }
    );

    const generatedJobNo = (saveJobResult.outBinds as any)?.p_job_no_out;
    if (!generatedJobNo) {
      throw new Error("Failed to generate CFS Job Number from PROC_FRT_JOB_SAVE");
    }

    // Step 2: Insert Containers into TF_CONTAINER_DET if provided
    if (containers.length > 0) {
      for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        const containerNo = value(c.container_no ?? c.CONTAINER_NO ?? c.container_number);
        const sealNo = value(c.seal_no ?? c.SEAL_NO);
        const containerSize = value(c.size ?? c.SIZE ?? "20");

        if (containerNo) {
          await connection.execute(
            `INSERT INTO TF_CONTAINER_DET (
               COMPANY_CODE, PRIN_CODE, JOB_NO, SRNO, CONTAINER_NO, SEAL_NO, CONTAINER_TYPE, BL_NO, USER_ID, USER_DT
             ) VALUES (
               :p_comp, :p_prin, :p_job, :p_srno, :p_cntr, :p_seal, :p_type, :p_bl, :p_user, SYSDATE
             )`,
            {
              p_comp: companyCode,
              p_prin: prinCode,
              p_job: generatedJobNo,
              p_srno: i + 1,
              p_cntr: containerNo,
              p_seal: sealNo,
              p_type: containerSize,
              p_bl: blNumber || null,
              p_user: userId,
            },
            { autoCommit: true }
          );
        }
      }
    }

    // Step 3: Initialize Tracker via PROC_TRK_SHIPMENT_INIT
    // (This automatically recognizes JOB_FLAG='C', pre-completes Permit/Bayan/DO silently, and opens CCRO)
    await connection.execute(
      `BEGIN
         PROC_TRK_SHIPMENT_INIT(
           :p_company_code,
           :p_prin_code,
           :p_job_no,
           :p_user_id
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_no: generatedJobNo,
        p_user_id: userId,
      },
      { autoCommit: true }
    );

    await assignedJobFlow(connection,companyCode,prinCode,generatedJobNo,[]);

    res.json({
      success: true,
      message: `CFS Fast-Track Job ${generatedJobNo} created and CCRO stage initialized successfully`,
      data: {
        job_no: generatedJobNo,
        is_cfs: true,
        current_stage: "IN_PROGRESS",
      },
    });
  });
};

// =============================================================================

// =============================================================================
// 9. SHIPMENT TRACKER DASHBOARD AGGREGATIONS
// Powers KPI cards, Stage Funnel, Active Holds Radar, DO Expiry & Container Pipeline
// =============================================================================
export const trkDashboard = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    const loginId = String((req as any).user?.loginid ?? req.body.loginid ?? req.body.user_id ?? "");
    if(!loginId){res.status(401).json({success:false,message:"Authentication required."});return;}
    const custScope = await resolveCustomerScope(connection,String(companyCode),loginId);
    const scope = dashboardScope(String(companyCode),loginId,await checkFreightSettingsAccess(connection,String(companyCode),loginId),custScope);
    const dashboardExecute: typeof connection.execute = ((sql:string,_binds:any,options:any)=>connection.execute(scope.sql+sql.replace(/\b(TRK_SHIPMENT_TASKS|TRK_SHIPMENT_EVENTS|TRK_SHIPMENT|TRK_CONTAINERS)\b/g,name=>({TRK_SHIPMENT_TASKS:'dash_tasks',TRK_SHIPMENT_EVENTS:'dash_events',TRK_SHIPMENT:'dash_shipments',TRK_CONTAINERS:'dash_containers'}[name]!)),scope.binds,options)) as any;

    // 1. High-level Summary Counts
    const summaryRes = await dashboardExecute(
      `SELECT 
         (SELECT COUNT(*) FROM TRK_SHIPMENT WHERE COMPANY_CODE = :comp AND CURRENT_STAGE != 'COMPLETED') AS ACTIVE_SHIPMENTS,
         (SELECT COUNT(*) FROM TRK_SHIPMENT WHERE COMPANY_CODE = :comp AND CURRENT_STAGE = 'COMPLETED') AS COMPLETED_SHIPMENTS,
         (SELECT COUNT(*) FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE = :comp AND STATUS = 'ON_HOLD') AS ACTIVE_HOLDS,
         (SELECT COUNT(*) FROM TRK_CONTAINERS WHERE COMPANY_CODE = :comp) AS TOTAL_CONTAINERS,
         (SELECT COUNT(*) FROM TRK_CONTAINERS WHERE COMPANY_CODE = :comp AND STATUS = 'OFFLOADED') AS OFFLOADED_CONTAINERS,
         (SELECT COUNT(*) FROM TRK_SHIPMENT WHERE COMPANY_CODE = :comp AND DO_VALIDITY_DATE IS NOT NULL AND TRUNC(DO_VALIDITY_DATE) <= TRUNC(SYSDATE + 3) AND CURRENT_STAGE != 'COMPLETED') AS DO_EXPIRING_COUNT
       FROM DUAL`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const summaryRow: any = (summaryRes.rows as any[])?.[0] || {};

    // 2. Counts By Stage & Dynamic Workflow Level
    const stageRes = await dashboardExecute(
      `SELECT CURRENT_STAGE, COUNT(*) AS CNT
         FROM TRK_SHIPMENT
        WHERE COMPANY_CODE = :comp
        GROUP BY CURRENT_STAGE`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const stageCounts: Record<string, number> = {
      CUSTOMER: 0,
      FFD_REVIEW: 0,
      IN_PROGRESS: 0,
      TRANSPORT: 0,
      DC_TRANSPORT: 0,
      COMPLETED: 0,
    };
    for (const r of (stageRes.rows as any[]) || []) {
      if (r.CURRENT_STAGE) stageCounts[r.CURRENT_STAGE] = Number(r.CNT || 0);
    }

    const activeLevelsRes = await dashboardExecute(
      `SELECT NVL(MIN(t.FLOW_LEVEL), 1) AS CURRENT_LEVEL
         FROM TRK_SHIPMENT s
         LEFT JOIN TRK_SHIPMENT_TASKS t
           ON t.COMPANY_CODE = s.COMPANY_CODE
          AND t.PRIN_CODE = s.PRIN_CODE
          AND t.JOB_NO = s.JOB_NO
          AND t.STATUS != 'COMPLETED'
        WHERE s.COMPANY_CODE = :comp
          AND s.CURRENT_STAGE != 'COMPLETED'
        GROUP BY s.COMPANY_CODE, s.PRIN_CODE, s.JOB_NO`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const levelCounts: Record<number, number> = {};
    for (const r of (activeLevelsRes.rows as any[]) || []) {
      const lvl = Number(r.CURRENT_LEVEL || 1);
      if (lvl >= 1) levelCounts[lvl] = (levelCounts[lvl] || 0) + 1;
    }

    // 3. In-Progress Task Breakdown (supports both modern and legacy task type names)
    const taskBreakdownRes = await dashboardExecute(
      `SELECT t.TASK_TYPE, t.STATUS, COUNT(*) AS CNT
         FROM TRK_SHIPMENT_TASKS t
         JOIN TRK_SHIPMENT s ON s.COMPANY_CODE = t.COMPANY_CODE AND s.PRIN_CODE = t.PRIN_CODE AND s.JOB_NO = t.JOB_NO
        WHERE t.COMPANY_CODE = :comp AND s.CURRENT_STAGE != 'COMPLETED'
        GROUP BY t.TASK_TYPE, t.STATUS`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const taskTypeAlias: Record<string, string> = {
      PERMIT: "PRO_PERMITS",
      BAYAN: "CUSTOMS_BAYAN",
      DO: "SHIPPING_LINE_DO",
    };
    const taskPipeline: Record<string, { active: number; on_hold: number; completed: number }> = {};
    for (const r of (taskBreakdownRes.rows as any[]) || []) {
      const rawType = String(r.TASK_TYPE);
      const type = taskTypeAlias[rawType] || rawType;
      if (!taskPipeline[type]) {
        taskPipeline[type] = { active: 0, on_hold: 0, completed: 0 };
      }
      const st = String(r.STATUS);
      if (st === "COMPLETED") taskPipeline[type].completed += Number(r.CNT || 0);
      else if (st === "ON_HOLD") taskPipeline[type].on_hold += Number(r.CNT || 0);
      else taskPipeline[type].active += Number(r.CNT || 0);
    }

    // 4. Active Holds Radar
    const holdsRes = await dashboardExecute(
      `SELECT t.JOB_NO, s.PRIN_CODE, s.BL_NUMBER, j.JOB_TYPE, j.TRANSPORT_MODE, j.CUST_CODE, c.CUST_NAME,
              t.TASK_TYPE, t.HOLD_ENTITY, t.HOLD_REASON, t.HOLD_REMARK,
              NVL(t.CREATED_DT, SYSDATE) AS HELD_AT,
              ROUND((SYSDATE - NVL(t.CREATED_DT, SYSDATE)) * 24, 1) AS HELD_HOURS
         FROM TRK_SHIPMENT_TASKS t
         JOIN TRK_SHIPMENT s ON s.COMPANY_CODE = t.COMPANY_CODE AND s.PRIN_CODE = t.PRIN_CODE AND s.JOB_NO = t.JOB_NO
         JOIN TI_JOB j ON j.COMPANY_CODE = s.COMPANY_CODE AND j.PRIN_CODE = s.PRIN_CODE AND j.JOB_NO = s.JOB_NO
         LEFT JOIN MS_CUSTOMER c ON c.COMPANY_CODE = j.COMPANY_CODE AND c.PRIN_CODE = j.PRIN_CODE AND c.CUST_CODE = j.CUST_CODE
        WHERE t.COMPANY_CODE = :comp AND t.STATUS = 'ON_HOLD'
        ORDER BY t.CREATED_DT ASC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    // 5. Container Status Pipeline
    const cntrRes = await dashboardExecute(
      `SELECT STATUS, COUNT(*) AS CNT
         FROM TRK_CONTAINERS
        WHERE COMPANY_CODE = :comp
        GROUP BY STATUS`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const containerCounts: Record<string, number> = {
      PENDING: 0,
      ASSIGNED: 0,
      IN_TRANSIT: 0,
      BREAKDOWN: 0,
      AT_DC: 0,
      OFFLOADED: 0,
      RETURNED: 0,
    };
    for (const r of (cntrRes.rows as any[]) || []) {
      if (r.STATUS) containerCounts[r.STATUS] = Number(r.CNT || 0);
    }

    // 6. DO Expiry Radar List (Sea shipments)
    const doRes = await dashboardExecute(
      `SELECT s.JOB_NO, s.PRIN_CODE, s.BL_NUMBER, s.DO_VALIDITY_DATE,
              ROUND(TRUNC(s.DO_VALIDITY_DATE) - TRUNC(SYSDATE)) AS DAYS_REMAINING,
              j.VESSEL_NAME, j.PORT_CODE, j.DESTINATION_PORT, j.JOB_TYPE, j.TRANSPORT_MODE, j.CUST_CODE, c.CUST_NAME
         FROM TRK_SHIPMENT s
         JOIN TI_JOB j ON j.COMPANY_CODE = s.COMPANY_CODE AND j.PRIN_CODE = s.PRIN_CODE AND j.JOB_NO = s.JOB_NO
         LEFT JOIN MS_CUSTOMER c ON c.COMPANY_CODE = j.COMPANY_CODE AND c.PRIN_CODE = j.PRIN_CODE AND c.CUST_CODE = j.CUST_CODE
        WHERE s.COMPANY_CODE = :comp 
          AND s.DO_VALIDITY_DATE IS NOT NULL
          AND s.CURRENT_STAGE != 'COMPLETED'
        ORDER BY s.DO_VALIDITY_DATE ASC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    // 7. Recent Live Event Stream
    const eventsRes = await dashboardExecute(
      `SELECT e.EVENT_ID, e.PRIN_CODE, e.JOB_NO, j.JOB_TYPE, j.TRANSPORT_MODE, e.EVENT_TYPE, e.STAGE_FROM, e.STAGE_TO, e.ACTOR_ID, e.REMARK, e.CREATED_DT, j.CUST_CODE
         FROM TRK_SHIPMENT_EVENTS e
         LEFT JOIN TI_JOB j ON j.COMPANY_CODE = e.COMPANY_CODE AND j.PRIN_CODE = e.PRIN_CODE AND j.JOB_NO = e.JOB_NO
        WHERE e.COMPANY_CODE = :comp
        ORDER BY e.CREATED_DT DESC
        FETCH FIRST 20 ROWS ONLY`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const filterByCust = <T extends { CUST_CODE?: string | null; PRIN_CODE?: string | null }>(list: T[]) => {
      if (!custScope.isCustomer) return list;
      return custScope.custCode
        ? list.filter((item) => {
            const cMatch = String(item.CUST_CODE || "").trim().toUpperCase() === custScope.custCode;
            const pMatch = !custScope.prinCode || String(item.PRIN_CODE || "").trim().toUpperCase() === custScope.prinCode;
            return cMatch && pMatch;
          })
        : [];
    };

    const filteredHolds = filterByCust((holdsRes.rows as any[]) || []);
    const filteredDoRadar = filterByCust((doRes.rows as any[]) || []);
    const filteredEvents = filterByCust((eventsRes.rows as any[]) || []);

    const catalog = await dashboardExecute<any>(`SELECT t.TASK_TYPE, MIN(t.FLOW_LEVEL) FLOW_LEVEL,
      CASE WHEN COUNT(DISTINCT COALESCE(snapshot.TITLE,m.TITLE,t.TASK_TYPE))=1 THEN MAX(COALESCE(snapshot.TITLE,m.TITLE,t.TASK_TYPE)) ELSE t.TASK_TYPE END TITLE,
      MAX(COALESCE(snapshot.SUBTITLE,m.SUBTITLE)) SUBTITLE,MAX(t.FLOW_LEVEL) MAX_LEVEL,
      SUM(CASE WHEN t.STATUS!='COMPLETED' AND NOT EXISTS (SELECT 1 FROM TRK_SHIPMENT_TASKS p
        WHERE p.COMPANY_CODE=t.COMPANY_CODE AND p.PRIN_CODE=t.PRIN_CODE AND p.JOB_NO=t.JOB_NO AND p.FLOW_LEVEL<t.FLOW_LEVEL AND p.STATUS!='COMPLETED') THEN 1 ELSE 0 END) ACTIVE_COUNT
      FROM TRK_SHIPMENT_TASKS t LEFT JOIN TRK_STAGE_MASTER m ON m.COMPANY_CODE=t.COMPANY_CODE AND m.STAGE_CODE=t.TASK_TYPE
      LEFT JOIN TRK_JOB_WORKFLOW assigned ON assigned.COMPANY_CODE=t.COMPANY_CODE AND assigned.PRIN_CODE=t.PRIN_CODE AND assigned.JOB_NO=t.JOB_NO
      LEFT JOIN JSON_TABLE(assigned.FLOW_JSON,'$[*]' COLUMNS(STAGE_CODE VARCHAR2(40) PATH '$.stage_code',TITLE VARCHAR2(120) PATH '$.title',SUBTITLE VARCHAR2(500) PATH '$.subtitle')) snapshot ON snapshot.STAGE_CODE=t.TASK_TYPE
      WHERE t.COMPANY_CODE=:comp GROUP BY t.TASK_TYPE ORDER BY MIN(t.FLOW_LEVEL),t.TASK_TYPE`, {comp:companyCode},{outFormat:oracledb.OUT_FORMAT_OBJECT});
    const workflowStages = (catalog.rows || []).map((row:any)=>({taskType:row.TASK_TYPE,level:Number(row.FLOW_LEVEL),maxLevel:Number(row.MAX_LEVEL),label:row.TITLE || row.TASK_TYPE,subtitle:row.SUBTITLE || '',activeCount:Number(row.ACTIVE_COUNT)}));

    res.json({
      success: true,
      data: {
        summary: {
          activeShipments: Number(summaryRow.ACTIVE_SHIPMENTS || 0),
          completedShipments: Number(summaryRow.COMPLETED_SHIPMENTS || 0),
          activeHolds: custScope.isCustomer ? filteredHolds.length : Number(summaryRow.ACTIVE_HOLDS || 0),
          totalContainers: Number(summaryRow.TOTAL_CONTAINERS || 0),
          offloadedContainers: Number(summaryRow.OFFLOADED_CONTAINERS || 0),
          doExpiringCount: custScope.isCustomer
            ? filteredDoRadar.filter((r: any) => Number(r.DAYS_REMAINING ?? 99) <= 3).length
            : Number(summaryRow.DO_EXPIRING_COUNT || 0),
        },
        workflowStages,
        lastLevel: Math.max(0,...workflowStages.map(stage=>stage.maxLevel)),
        levelCounts,
        stageCounts,
        taskPipeline,
        activeHolds: filteredHolds,
        containerCounts,
        doRadar: filteredDoRadar,
        recentActivity: filteredEvents,
      },
    });
  });
};


// =============================================================================
// 10. IN-APP NOTIFICATIONS & ALERTS
// Powers the Header Notification Bell & Alert Center
// =============================================================================
export const trkNotificationList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    const userId = req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "Admin";
    const unreadOnly = req.body.unread_only === true || req.body.unread_only === "Y";

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    const custScope = await resolveCustomerScope(connection, String(companyCode), String(userId));
    const binds: any = { comp: companyCode, user_id: userId };
    let custFilter = "";
    if (custScope?.custCode) {
      custFilter = `
        AND (
          RECIPIENT_ID = :user_id
          OR EXISTS (
            SELECT 1 FROM TI_JOB j
             WHERE j.COMPANY_CODE = TRK_NOTIFICATIONS.COMPANY_CODE
               AND j.JOB_NO = TRK_NOTIFICATIONS.JOB_NO
               AND UPPER(TRIM(j.CUST_CODE)) = UPPER(TRIM(:cust_code))
               AND (:cust_prin_code IS NULL OR UPPER(TRIM(j.PRIN_CODE)) = UPPER(TRIM(:cust_prin_code)))
          )
        )`;
      binds.cust_code = custScope.custCode;
      binds.cust_prin_code = custScope.prinCode || null;
    } else {
      custFilter = ` AND (RECIPIENT_ID = :user_id OR RECIPIENT_ID = 'ALL')`;
    }

    let sql = `
      SELECT NOTIFICATION_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, RECIPIENT_ID,
             CHANNEL, CATEGORY, TITLE, MESSAGE, IS_READ, READ_AT, CREATED_DT
        FROM TRK_NOTIFICATIONS
       WHERE COMPANY_CODE = :comp
       ${custFilter}
    `;

    if (unreadOnly) {
      sql += ` AND IS_READ = 'N'`;
    }

    sql += ` ORDER BY CREATED_DT DESC FETCH FIRST 50 ROWS ONLY`;

    const listRes = await connection.execute(
      sql,
      binds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const unreadRes = await connection.execute(
      `SELECT COUNT(*) AS CNT
         FROM TRK_NOTIFICATIONS
        WHERE COMPANY_CODE = :comp
          ${custFilter}
          AND IS_READ = 'N'`,
      binds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const unreadCount = Number((unreadRes.rows as any[])?.[0]?.CNT || 0);

    res.json({
      success: true,
      data: {
        notifications: listRes.rows || [],
        unreadCount,
      },
    });
  });
};

export const trkNotificationMarkRead = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    const notificationId = req.body.notification_id ?? req.body.NOTIFICATION_ID;
    const markAll = req.body.all === true || req.body.mark_all === true;
    const userId = req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "Admin";

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    if (markAll) {
      await connection.execute(
        `UPDATE TRK_NOTIFICATIONS
            SET IS_READ = 'Y', READ_AT = SYSDATE
          WHERE COMPANY_CODE = :comp
            AND (RECIPIENT_ID = :user_id OR RECIPIENT_ID = 'ALL')
            AND IS_READ = 'N'`,
        { comp: companyCode, user_id: userId },
        { autoCommit: true }
      );
      res.json({ success: true, message: "All notifications marked as read" });
    } else if (notificationId) {
      await connection.execute(
        `UPDATE TRK_NOTIFICATIONS
            SET IS_READ = 'Y', READ_AT = SYSDATE
          WHERE COMPANY_CODE = :comp
            AND NOTIFICATION_ID = :notif_id`,
        { comp: companyCode, notif_id: notificationId },
        { autoCommit: true }
      );
      res.json({ success: true, message: "Notification marked as read" });
    } else {
      res.status(400).json({ success: false, message: "notification_id or mark_all is required" });
    }
  });
};


// =============================================================================
// 11. ROLE-BASED SPECIALIZED WORKBENCHES (PRO Queue & DC Offloading Station)
// =============================================================================
export const trkProQueueList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    const taskTypeFilter = req.body.task_type ?? req.body.TASK_TYPE; // 'ALL', 'PERMIT', 'BAYAN'
    const statusFilter = req.body.status ?? req.body.STATUS; // 'ALL', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED'

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    const filterBinds: Record<string,any> = {comp:companyCode};
    let sql = `
      SELECT t.TASK_ID, t.JOB_NO, s.PRIN_CODE, s.BL_NUMBER, j.CUST_CODE, c.CUST_NAME,
             t.FLOW_LEVEL, t.TASK_TYPE, t.STATUS, t.ASSIGNED_TEAM, t.ASSIGNED_TO,
             t.HOLD_ENTITY, t.HOLD_REASON, t.HOLD_REMARK, t.RELEASE_REMARK,
             t.DUE_AT, t.CREATED_DT,
             ROUND((SYSDATE - t.CREATED_DT) * 24, 1) AS HOURS_OPEN,
             s.PERMIT_REF, s.PERMIT_NOT_REQUIRED, s.EXPORT_BAYAN_NO,
             s.CURRENT_STAGE, s.SHIPMENT_TYPE, s.IS_DRY
        FROM TRK_SHIPMENT_TASKS t
        JOIN TRK_SHIPMENT s ON s.COMPANY_CODE = t.COMPANY_CODE AND s.PRIN_CODE = t.PRIN_CODE AND s.JOB_NO = t.JOB_NO
        JOIN TI_JOB j ON j.COMPANY_CODE = s.COMPANY_CODE AND j.PRIN_CODE = s.PRIN_CODE AND j.JOB_NO = s.JOB_NO
        LEFT JOIN MS_CUSTOMER c ON c.COMPANY_CODE = j.COMPANY_CODE AND c.PRIN_CODE = j.PRIN_CODE AND c.CUST_CODE = j.CUST_CODE
       WHERE t.COMPANY_CODE = :comp
         AND (t.TASK_TYPE IN ('PERMIT', 'PRO_PERMITS', 'BAYAN', 'CUSTOMS_BAYAN', 'CCRO') OR EXISTS (SELECT 1 FROM TRK_STAGE_MASTER m WHERE m.COMPANY_CODE=t.COMPANY_CODE AND m.STAGE_CODE=t.TASK_TYPE AND m.FORM_TEMPLATE IN ('PRO_PERMITS','CUSTOMS_BAYAN','CCRO')))
         AND s.CURRENT_STAGE != 'COMPLETED'
    `;

    if (taskTypeFilter && taskTypeFilter !== "ALL") {
      sql += ` AND (t.TASK_TYPE = :typeFilter OR t.TASK_TYPE LIKE '%' || :typeFilter || '%')`;
      filterBinds.typeFilter=taskTypeFilter;
    }

    if (statusFilter && statusFilter !== "ALL") {
      sql += ` AND t.STATUS = :statusFilter`;
      filterBinds.statusFilter=statusFilter;
    }

    sql += ` ORDER BY CASE WHEN t.STATUS = 'ON_HOLD' THEN 1 WHEN t.STATUS = 'IN_PROGRESS' THEN 2 ELSE 3 END, t.DUE_AT ASC NULLS LAST`;

    const result = await connection.execute(
      sql,
      filterBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    res.json({
      success: true,
      data: result.rows || [],
    });
  });
};

export const trkProTaskSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
    const permitRef = value(req.body.permit_ref ?? req.body.PERMIT_REF);
    const permitNotRequired = req.body.permit_not_required === "Y" ? "Y" : "N";
    const exportBayanNo = value(req.body.export_bayan_no ?? req.body.EXPORT_BAYAN_NO);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "PRO_USER");

    if (!companyCode || !jobNo || !prinCode) {
      res.status(400).json({ success: false, message: "company_code, job_no, and prin_code are required" });
      return;
    }

    const templates: string[] = [];
    if (permitRef || req.body.permit_not_required !== undefined) templates.push('PRO_PERMITS');
    if (exportBayanNo) templates.push('CUSTOMS_BAYAN');
    if (!templates.length) { res.status(400).json({success:false,message:'Supply permit or Bayan details.'}); return; }
    if (!(await authorizeOperationalTemplates(req,res,connection,companyCode,prinCode,jobNo,templates))) return;
    await connection.execute(
      `UPDATE TRK_SHIPMENT
          SET PERMIT_REF = NVL(:pref, PERMIT_REF),
              PERMIT_NOT_REQUIRED = NVL(:pnr,PERMIT_NOT_REQUIRED),
              EXPORT_BAYAN_NO = NVL(:bno, EXPORT_BAYAN_NO),
              UPDATED_BY = :usr,
              UPDATED_DT = SYSDATE
        WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job`,
      { pref: permitRef, pnr: req.body.permit_not_required === undefined ? null : permitNotRequired, bno: exportBayanNo, usr: userId, comp: companyCode, prin: prinCode, job: jobNo },
      { autoCommit: true }
    );

    res.json({ success: true, message: "PRO Customs details updated successfully" });
  });
};


export const trkDcContainerUpdate = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    let containerId = value(req.body.container_id ?? req.body.CONTAINER_ID);
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code);
    const prinCode = value(req.body.prin_code ?? req.body.PRIN_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const containerNo = value(req.body.container_no ?? req.body.container_number ?? req.body.CONTAINER_NO ?? req.body.CONTAINER_NUMBER);
    const rawStatus = value(req.body.status ?? req.body.STATUS);
    let status = rawStatus;
    if (rawStatus === "IN_TRANSIT" || rawStatus === "ASSIGNED" || rawStatus === "BREAKDOWN") {
      status = "PULLED_OUT";
    } else if (rawStatus === "AT_DC" || req.body.arrived === true || req.body.arrived === "Y") {
      status = "ARRIVED";
    } else if (rawStatus === "EMPTY_RETURNED") {
      status = "RETURNED";
    } else if (rawStatus && !["PENDING", "ARRIVED", "PULLED_OUT", "OFFLOADED", "RETURNED"].includes(rawStatus)) {
      status = "PENDING";
    }
    const truckPlate = value(req.body.truck_plate_number ?? req.body.TRUCK_PLATE_NUMBER ?? req.body.truck_plate ?? req.body.TRUCK_PLATE);
    const driverName = value(req.body.driver_name ?? req.body.DRIVER_NAME);
    const driverPhone = value(req.body.driver_phone ?? req.body.DRIVER_PHONE);
    const dcRemark = value(req.body.dc_remark ?? req.body.DC_REMARK);
    const transportRemark = value(req.body.transport_remark ?? req.body.TRANSPORT_REMARK) || (driverPhone ? `Phone: ${driverPhone}` : null);
    const arrived = req.body.arrived === true || req.body.arrived === "Y";
    const offloadedAt = toDate(req.body.offloaded_at ?? req.body.OFFLOADED_AT);
    const expectedArrival = toDate(req.body.expected_arrival ?? req.body.EXPECTED_ARRIVAL);
    const actorUsr = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid) || "SYSTEM";
   
    if (!containerId && !(companyCode && prinCode && jobNo && containerNo)) {
      res.status(400).json({ success: false, message: "container_id or (company_code, prin_code, job_no, container_no) is required" });
      return;
    }

    const requestedTemplates: string[] = [];
    if (truckPlate || driverName || driverPhone || transportRemark || expectedArrival || ['PULLED_OUT','IN_TRANSIT','ASSIGNED','BREAKDOWN'].includes(status || '')) requestedTemplates.push('TRANSPORT');
    if (offloadedAt || dcRemark || arrived || ['OFFLOADED','AT_DC','ARRIVED','RETURNED'].includes(status || '')) requestedTemplates.push('DC_OFFLOAD');
    if (!requestedTemplates.length) requestedTemplates.push('TRANSPORT');
    let targetCompany = companyCode, targetPrincipal = prinCode, targetJob = jobNo;
    if (containerId) {
      const target = await connection.execute<any>(`SELECT COMPANY_CODE,PRIN_CODE,JOB_NO FROM TRK_CONTAINERS WHERE CONTAINER_ID=:cid AND COMPANY_CODE=:comp`,
        {cid:containerId,comp:companyCode},{outFormat:oracledb.OUT_FORMAT_OBJECT});
      const row = target.rows?.[0];
      if (!row) { res.status(404).json({success:false,message:'Container not found in this company.'}); return; }
      targetCompany=row.COMPANY_CODE; targetPrincipal=row.PRIN_CODE; targetJob=row.JOB_NO;
    }
    if (!targetCompany || !targetPrincipal || !targetJob || !(await authorizeOperationalTemplates(req,res,connection,targetCompany,targetPrincipal,targetJob,requestedTemplates))) return;

    if (!containerId && companyCode && prinCode && jobNo && containerNo) {
      const existing = await connection.execute(
        `SELECT CONTAINER_ID FROM TRK_CONTAINERS
          WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job AND UPPER(CONTAINER_NUMBER) = UPPER(:cno)
          FETCH FIRST 1 ROWS ONLY`,
        { comp: companyCode, prin: prinCode, job: jobNo, cno: containerNo },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      containerId = (existing.rows as any[])?.[0]?.CONTAINER_ID || null;

      if (!containerId) {
        await connection.execute(
          `INSERT INTO TRK_CONTAINERS (
             CONTAINER_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, CONTAINER_NUMBER,
             STATUS, TRUCK_PLATE_NUMBER, DRIVER_NAME, TRANSPORT_REMARK, DC_REMARK, CREATED_DT, UPDATED_DT
           ) VALUES (
             RAWTOHEX(SYS_GUID()), :comp, :prin, :job, :cno,
             :st, :tp, :dn, :trem, :rem, SYSDATE, SYSDATE
           )`,
          {
            comp: companyCode,
            prin: prinCode,
            job: jobNo,
            cno: containerNo,
            st: status || "PULLED_OUT",
            tp: truckPlate || null,
            dn: driverName || null,
            trem: transportRemark || null,
            rem: dcRemark || null,
          },
          { autoCommit: true }
        );
        res.json({ success: true, message: "Container & truck allocation created successfully" });
        return;
      }
    }

    let sql = `
      UPDATE TRK_CONTAINERS
         SET STATUS = NVL(:st, STATUS),
             TRUCK_PLATE_NUMBER = NVL(:tp, TRUCK_PLATE_NUMBER),
             DRIVER_NAME = NVL(:dn, DRIVER_NAME),
             TRANSPORT_REMARK = NVL(:trem, TRANSPORT_REMARK),
             DC_REMARK = NVL(:rem, DC_REMARK),
             EXPECTED_ARRIVAL_AT = NVL(:ea, EXPECTED_ARRIVAL_AT),
             OFFLOADED_AT = CASE WHEN :offAt IS NOT NULL THEN :offAt WHEN :st = 'OFFLOADED' THEN NVL(OFFLOADED_AT, SYSDATE) ELSE OFFLOADED_AT END,
             OFFLOADED_BY = CASE WHEN :offAt IS NOT NULL OR :st = 'OFFLOADED' THEN NVL(OFFLOADED_BY, :offUsr) ELSE OFFLOADED_BY END,
             UPDATED_DT = SYSDATE
    `;
    if (arrived) {
      sql += ", ARRIVED_AT = NVL(ARRIVED_AT, SYSDATE)";
    }
    sql += " WHERE CONTAINER_ID = :cid";

    await connection.execute(
      sql,
      { st: status, tp: truckPlate, dn: driverName, trem: transportRemark, rem: dcRemark, ea: { val: expectedArrival, type: oracledb.DATE, dir: oracledb.BIND_IN }, offAt: { val: offloadedAt, type: oracledb.DATE, dir: oracledb.BIND_IN },offUsr: actorUsr, cid: containerId },
      { autoCommit: true }
    );

    res.json({ success: true, message: "Container details updated successfully" });
  });
};

export const trkDcStationList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    const result = await connection.execute(
      `SELECT c.CONTAINER_ID, c.JOB_NO, c.PRIN_CODE, s.BL_NUMBER, cust.CUST_NAME,
              c.CONTAINER_NUMBER, c.SEAL_NO, c.STATUS, c.TRUCK_PLATE_NUMBER, c.DRIVER_NAME,
              c.EXPECTED_ARRIVAL_AT, c.ARRIVED_AT, c.ACTUAL_PULL_OUT_DATE,
              c.OFFLOADED_AT, c.OFFLOADED_BY, c.DC_REMARK, c.TRANSPORT_REMARK,
              s.CUSTOMS_RELEASE_STATUS, s.OFFLOADING_POINT_ID, s.EMPTY_RETURN_POINT_ID,
              s.CURRENT_STAGE, s.SHIPMENT_TYPE
         FROM TRK_CONTAINERS c
         JOIN TRK_SHIPMENT s ON s.COMPANY_CODE = c.COMPANY_CODE AND s.PRIN_CODE = c.PRIN_CODE AND s.JOB_NO = c.JOB_NO
         JOIN TI_JOB j ON j.COMPANY_CODE = s.COMPANY_CODE AND j.PRIN_CODE = s.PRIN_CODE AND j.JOB_NO = s.JOB_NO
         LEFT JOIN MS_CUSTOMER cust ON cust.COMPANY_CODE = j.COMPANY_CODE AND cust.PRIN_CODE = j.PRIN_CODE AND cust.CUST_CODE = j.CUST_CODE
        WHERE c.COMPANY_CODE = :comp
          AND s.CURRENT_STAGE != 'COMPLETED'
        ORDER BY CASE WHEN c.STATUS = 'BREAKDOWN' THEN 1 WHEN c.STATUS = 'AT_DC' THEN 2 WHEN c.STATUS = 'IN_TRANSIT' THEN 3 WHEN c.STATUS = 'ASSIGNED' THEN 4 ELSE 5 END, c.CREATED_DT DESC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    res.json({
      success: true,
      data: result.rows || [],
    });
  });
};


// =============================================================================
// 12. MAIL & ALERT ADMIN CONFIGURATION (Parity with Shipment Tracker Settings)
// =============================================================================
export const trkAdminCcList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    if (!(await checkFreightSettingsAccess(connection,String(companyCode),String((req as any).user?.loginid || "")))) {
      res.status(403).json({success:false,message:"Only company workflow administrators can view mail settings."});return;
    }
    const result = await connection.execute(
      `SELECT CONFIG_ID, COMPANY_CODE, TEAM_CODE, CC_EMAIL, CREATED_BY, CREATED_DT
         FROM TRK_ALERT_CC_CONFIGS
        WHERE COMPANY_CODE = :comp
        ORDER BY TEAM_CODE, CREATED_DT DESC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const allRows = (result.rows as any[]) || [];
    const alertsEnabled = !allRows.some((r) => String(r.TEAM_CODE || "").trim() === "__ALERTS_PAUSED__");
    const rows = allRows.filter((r) => String(r.TEAM_CODE || "").trim() !== "__ALERTS_PAUSED__");

    res.json({ success: true, data: rows, alerts_enabled: alertsEnabled });
  });
};

export const trkAdminAlertsToggle = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code);
    const actorId = String((req as any).user?.loginid || req.body.user_id || req.body.loginid || "");
    if (!(await checkFreightSettingsAccess(connection, String(companyCode || ""), actorId))) {
      res.status(403).json({ success: false, message: "Only Admin or Menu-Tree authorized users can modify Mail & Workflow settings." });
      return;
    }
    if (!companyCode) {
      res.status(400).json({ success: false, message: "company_code is required" });
      return;
    }
    const enabled = req.body.enabled === true || String(req.body.enabled).toLowerCase() === "true";
    await connection.execute(
      `DELETE FROM TRK_ALERT_CC_CONFIGS WHERE COMPANY_CODE = :comp AND TEAM_CODE = '__ALERTS_PAUSED__'`,
      { comp: companyCode },
      { autoCommit: false }
    );
    if (!enabled) {
      await connection.execute(
        `INSERT INTO TRK_ALERT_CC_CONFIGS (CONFIG_ID, COMPANY_CODE, TEAM_CODE, CC_EMAIL, CREATED_BY, CREATED_DT)
          VALUES (RAWTOHEX(SYS_GUID()), :comp, '__ALERTS_PAUSED__', 'PAUSED', :usr, SYSDATE)`,
        { comp: companyCode, usr: actorId.substring(0, 10) || "ADMIN" },
        { autoCommit: false }
      );
    }
    await connection.commit();
    res.json({
      success: true,
      alerts_enabled: enabled,
      message: enabled ? "Freight SLA & Overdue alerts started." : "Freight SLA & Overdue alerts stopped.",
    });
  });
};

export const trkAdminCcSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const teamCode = value(req.body.team_code ?? req.body.TEAM_CODE);
    const ccEmail = value(req.body.cc_email ?? req.body.CC_EMAIL);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "");
    const actorId = String((req as any).user?.loginid || userId || "");
    if (!(await checkFreightSettingsAccess(connection, String(companyCode || ""), actorId))) {
      res.status(403).json({ success: false, message: "Only Admin or Menu-Tree authorized users can modify Mail & Workflow settings." });
      return;
    }

    if (!companyCode || !teamCode || !ccEmail) {
      res.status(400).json({ success: false, message: "company_code, team_code, and cc_email are required" });
      return;
    }

    if (!validFreightEmail(ccEmail)) {
      res.status(400).json({ success: false, message: "Please provide a valid email address" });
      return;
    }

    const knownTeam=await connection.execute(`SELECT 1 FROM DUAL WHERE :team='ALL' OR EXISTS(SELECT 1 FROM SEC_ROLE_MASTER WHERE COMPANY_CODE=:comp AND UPPER(TRIM(ROLE_DESC))=UPPER(TRIM(:team))) OR EXISTS(SELECT 1 FROM TRK_STAGE_MASTER WHERE COMPANY_CODE=:comp AND STAGE_CODE=:team) OR EXISTS(SELECT 1 FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE=:comp AND (TASK_TYPE=:team OR ASSIGNED_TEAM=:team))`,{team:teamCode,comp:companyCode});
    if(!knownTeam.rows?.length){res.status(400).json({success:false,message:"Select a role or stage belonging to this company."});return;}
    await connection.execute('LOCK TABLE TRK_ALERT_CC_CONFIGS IN EXCLUSIVE MODE WAIT 5');
    const duplicate=await connection.execute(`SELECT 1 FROM TRK_ALERT_CC_CONFIGS WHERE COMPANY_CODE=:comp AND UPPER(TRIM(TEAM_CODE))=UPPER(TRIM(:team)) AND LOWER(TRIM(CC_EMAIL))=LOWER(TRIM(:email))`,{comp:companyCode,team:teamCode,email:ccEmail});
    if(duplicate.rows?.length){await connection.rollback();res.status(409).json({success:false,message:"This email is already configured for the selected role or stage."});return;}
    await connection.execute(
      `INSERT INTO TRK_ALERT_CC_CONFIGS (CONFIG_ID, COMPANY_CODE, TEAM_CODE, CC_EMAIL, CREATED_BY, CREATED_DT)
        VALUES (RAWTOHEX(SYS_GUID()), :comp, :team, :email, :usr, SYSDATE)`,
      { comp: companyCode, team: teamCode, email: ccEmail, usr: userId },
      { autoCommit: true }
    );

    res.json({ success: true, message: "Alert CC email added successfully" });
  });
};

export const trkAdminCcDelete = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code);
    const actorId = String((req as any).user?.loginid || req.body.loginid || "");
    if (!(await checkFreightSettingsAccess(connection, String(companyCode || ""), actorId))) {
      res.status(403).json({ success: false, message: "Only Admin or Menu-Tree authorized users can modify Mail & Workflow settings." });
      return;
    }
    const configId = value(req.body.config_id ?? req.body.CONFIG_ID);
    if (!configId) {
      res.status(400).json({ success: false, message: "config_id is required" });
      return;
    }

    const removed=await connection.execute(
      `DELETE FROM TRK_ALERT_CC_CONFIGS WHERE CONFIG_ID = :cid AND COMPANY_CODE = :comp`,
      { cid: configId, comp: companyCode },
      { autoCommit: true }
    );

    if(!removed.rowsAffected){res.status(404).json({success:false,message:"CC setting not found for this company."});return;}
    res.json({ success: true, message: "Alert CC config removed successfully" });
  });
};

export const trkAdminDailyReportGet = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    if (!(await checkFreightSettingsAccess(connection,String(companyCode),String((req as any).user?.loginid || "")))) {
      res.status(403).json({success:false,message:"Only company workflow administrators can view mail settings."});return;
    }
    const result = await connection.execute(
      `SELECT CONFIG_ID, COMPANY_CODE, SEND_TIME, RECIPIENT_EMAILS, LAST_SENT_DATE, UPDATED_BY, UPDATED_DT
         FROM TRK_DAILY_REPORT_CONFIGS
        WHERE COMPANY_CODE = :comp
          AND ROWNUM = 1`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const cfg = (result.rows as any[])?.[0] || {
      SEND_TIME: "17:30",
      RECIPIENT_EMAILS: "",
    };

    res.json({ success: true, data: cfg });
  });
};

export const trkAdminDailyReportSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const sendTime = value(req.body.send_time ?? req.body.SEND_TIME ?? "17:30");
    const recipientEmails = value(req.body.recipient_emails ?? req.body.RECIPIENT_EMAILS ?? "");
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "");
    const actorId = String((req as any).user?.loginid || userId || "");
    if (!(await checkFreightSettingsAccess(connection, String(companyCode || ""), actorId))) {
      res.status(403).json({ success: false, message: "Only Admin or Menu-Tree authorized users can modify Mail & Workflow settings." });
      return;
    }

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    const addresses=String(recipientEmails || '').split(/[,;\n]+/).map(x=>x.trim()).filter(Boolean);
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(sendTime)) || addresses.some(address=>!validFreightEmail(address)) || Buffer.byteLength(addresses.join(','),'utf8')>1000){
      res.status(400).json({success:false,message:"Use a valid 24-hour send time and valid recipient email addresses."});return;
    }
    await connection.execute(
      `MERGE INTO TRK_DAILY_REPORT_CONFIGS dst
        USING (SELECT :comp AS COMPANY_CODE, :stime AS SEND_TIME, :recips AS RECIPIENT_EMAILS, :usr AS UPDATED_BY FROM DUAL) src
        ON (dst.COMPANY_CODE = src.COMPANY_CODE)
        WHEN MATCHED THEN
          UPDATE SET dst.SEND_TIME = src.SEND_TIME,
                     dst.RECIPIENT_EMAILS = src.RECIPIENT_EMAILS,
                     dst.UPDATED_BY = src.UPDATED_BY,
                     dst.UPDATED_DT = SYSDATE
        WHEN NOT MATCHED THEN
          INSERT (CONFIG_ID, COMPANY_CODE, SEND_TIME, RECIPIENT_EMAILS, UPDATED_BY, UPDATED_DT)
          VALUES (RAWTOHEX(SYS_GUID()), src.COMPANY_CODE, src.SEND_TIME, src.RECIPIENT_EMAILS, src.UPDATED_BY, SYSDATE)`,
      { comp: companyCode, stime: sendTime, recips: recipientEmails, usr: userId },
      { autoCommit: true }
    );

    res.json({ success: true, message: "Daily Report Configuration updated successfully" });
  });
};

export const trkAdminDailyReportTrigger = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code;
    const userId = (req as any).user?.loginid ?? "";
    if (!(await checkFreightSettingsAccess(connection, String(companyCode || ""), String(userId || "")))) {
      res.status(403).json({ success: false, message: "Only Admin or Menu-Tree authorized users can trigger Mail Admin digests." });
      return;
    }

    const queued=await queueFreightDailyReport(connection,String(companyCode),false);
    await connection.commit();
    res.json({success:true,message:queued?"Daily report queued for configured recipients.":"No report queued: recipients are empty or today's report is already queued."});
  });
};

export const trkWorkflowConfigGet = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code ?? "BSG";
    const flowCode = req.body.flow_code ?? req.body.FLOW_CODE ?? "NORM";

    const result = await connection.execute(
      `SELECT COMPANY_CODE, PROCESS, FLOW_CODE, LAST_LEVEL,
              LEVEL1_ROLE, LEVEL2_ROLE, LEVEL3_ROLE, LEVEL4_ROLE, LEVEL5_ROLE, LEVEL6_ROLE, LEVEL7_ROLE
         FROM MS_APPROVER_LEVELS
        WHERE COMPANY_CODE = :comp
          AND PROCESS IN ('TRACKER', 'FREIGHT_TRACKER')
        ORDER BY FLOW_CODE ASC`,
      { comp: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rows: any[] = (result.rows as any[]) || [];

    const flowOptions = [
      { flow_code: "NORM", flow_name: "Normal Ocean Import (Customizable 3 to 7 stages)" },
      { flow_code: "AIR", flow_name: "Air Freight Fast-Track" },
      { flow_code: "EXP", flow_name: "Ocean Export" },
      { flow_code: "CFS", flow_name: "CFS Bonded Transfer" },
    ];

    const masterStages = [
      { level: 1, task_type: "FFD_REVIEW", title: "FFD Review", subtitle: "B/L & ETA Verification", defaultRole: "FFD_TEAM" },
      { level: 2, task_type: "PRO_PERMITS", title: "PRO Permits", subtitle: "Ministry Inspection & Permits", defaultRole: "PRO_TEAM" },
      { level: 3, task_type: "CUSTOMS_BAYAN", title: "Customs Bayan", subtitle: "Bayan Declaration & Duty", defaultRole: "BAYAN_TEAM" },
      { level: 4, task_type: "SHIPPING_LINE_DO", title: "Delivery Order (DO)", subtitle: "Shipping Line DO & Validity", defaultRole: "SHIPPING_LINE" },
      { level: 5, task_type: "CCRO", title: "CCRO / Port Police", subtitle: "Customs & Port Police Clearance", defaultRole: "ROP_PORT_POLICE" },
      { level: 6, task_type: "TRANSPORT", title: "Transport Dispatch", subtitle: "Fleet & Truck Allocation", defaultRole: "TRANSPORT_FLEET" },
      { level: 7, task_type: "DC_OFFLOAD", title: "DC Offloading", subtitle: "Warehouse Gate & Offloading", defaultRole: "DC_WAREHOUSE" },
    ];

    const availableRoles = [
      { role_id: "FFD_TEAM", role_name: "Freight Forwarding Team (Documentation & BL)" },
      { role_id: "PRO_TEAM", role_name: "Public Relations Officer / Permits & Ministries" },
      { role_id: "BAYAN_TEAM", role_name: "Customs Broker / Bayan Declaration" },
      { role_id: "SHIPPING_LINE", role_name: "Shipping Line Agent / Delivery Order" },
      { role_id: "ROP_PORT_POLICE", role_name: "Royal Oman Police / Port Police & CCRO" },
      { role_id: "TRANSPORT_FLEET", role_name: "Transport & Trucking Dispatch Team" },
      { role_id: "DC_WAREHOUSE", role_name: "Distribution Center / Warehouse Receiving" },
      { role_id: "FINANCE", role_name: "Finance & Accounts Clearance" },
      { role_id: "OPS_MANAGER", role_name: "Operations & Freight Management" },
      { role_id: "CUSTOMER_SERVICE", role_name: "Customer Service & Accounts" },
    ];

    res.json({
      success: true,
      data: {
        company_code: companyCode,
        selected_flow: flowCode,
        configurations: rows,
        flow_options: flowOptions,
        master_stages: masterStages,
        available_roles: availableRoles,
      },
    });
  });
};

export const trkWorkflowConfigSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const flowCode = value(req.body.flow_code ?? req.body.FLOW_CODE ?? "NORM");
    const lastLevel = Number(req.body.last_level ?? req.body.LAST_LEVEL ?? 7);
    const l1Role = value(req.body.level1_role ?? req.body.LEVEL1_ROLE ?? "FFD_TEAM");
    const l2Role = value(req.body.level2_role ?? req.body.LEVEL2_ROLE ?? "PRO_TEAM");
    const l3Role = value(req.body.level3_role ?? req.body.LEVEL3_ROLE ?? "BAYAN_TEAM");
    const l4Role = value(req.body.level4_role ?? req.body.LEVEL4_ROLE ?? "SHIPPING_LINE");
    const l5Role = value(req.body.level5_role ?? req.body.LEVEL5_ROLE ?? "ROP_PORT_POLICE");
    const l6Role = value(req.body.level6_role ?? req.body.LEVEL6_ROLE ?? "TRANSPORT_FLEET");
    const l7Role = value(req.body.level7_role ?? req.body.LEVEL7_ROLE ?? "DC_WAREHOUSE");

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    const actorId = String((req as any).user?.loginid || req.body.loginid || req.body.user_id || "");
    if (!(await checkFreightSettingsAccess(connection, companyCode, actorId))) {
      res.status(403).json({ success: false, message: "Only Admin or Menu-Tree authorized users can modify Freight Workflow configuration." });
      return;
    }

    if (lastLevel < 1 || lastLevel > 7) {
      res.status(400).json({ success: false, message: "Last level must be between 1 and 7" });
      return;
    }

    const configuredFlow = await resolveDynamicFlowForJob(connection,companyCode,flowCode === 'EXP' ? 'EXP' : 'IMP',flowCode === 'AIR' ? 'A' : 'S');
    if (configuredFlow.length) {
      res.status(409).json({success:false,message:'This flow is managed in Workflow Masters. Edit its stages, roles and documents there.'}); return;
    }
    await freezeCompanyJobFlows(connection, companyCode);

    await connection.execute(
      `MERGE INTO MS_APPROVER_LEVELS dst
       USING (
         SELECT :comp AS COMPANY_CODE, 'TRACKER' AS PROCESS, :fcode AS FLOW_CODE FROM DUAL
       ) src
       ON (dst.COMPANY_CODE = src.COMPANY_CODE AND dst.PROCESS = src.PROCESS AND dst.FLOW_CODE = src.FLOW_CODE)
       WHEN MATCHED THEN
         UPDATE SET dst.LAST_LEVEL = :llvl,
                    dst.LEVEL1_ROLE = :l1,
                    dst.LEVEL2_ROLE = :l2,
                    dst.LEVEL3_ROLE = :l3,
                    dst.LEVEL4_ROLE = :l4,
                    dst.LEVEL5_ROLE = :l5,
                    dst.LEVEL6_ROLE = :l6,
                    dst.LEVEL7_ROLE = :l7
       WHEN NOT MATCHED THEN
         INSERT (COMPANY_CODE, PROCESS, FLOW_CODE, LAST_LEVEL, LEVEL1_ROLE, LEVEL2_ROLE, LEVEL3_ROLE, LEVEL4_ROLE, LEVEL5_ROLE, LEVEL6_ROLE, LEVEL7_ROLE)
         VALUES (src.COMPANY_CODE, src.PROCESS, src.FLOW_CODE, :llvl, :l1, :l2, :l3, :l4, :l5, :l6, :l7)`,
      {
        comp: companyCode,
        fcode: flowCode,
        llvl: lastLevel,
        l1: l1Role,
        l2: l2Role,
        l3: l3Role,
        l4: l4Role,
        l5: l5Role,
        l6: l6Role,
        l7: l7Role,
      },
      { autoCommit: true }
    );

    res.json({
      success: true,
      message: `Workflow configuration for company ${companyCode} (${flowCode}) updated to ${lastLevel} dynamic levels successfully.`,
    });
  });
};

// =============================================================================
// SMART DOCUMENT INGESTION (PDF PARSER & 1-CLICK VERIFIED JOB CREATION)
// =============================================================================
export const trkSmartDocumentParse = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const file = req.file;
    if (!file || !file.buffer) {
      res.status(400).json({ success: false, message: "PDF Document file is required for parsing" });
      return;
    }

    const companyCode = req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code ?? "BSG";

    // Parse the PDF text layer using regex & ISO 6346 validation
    const parsedData = await parseShippingDocumentPdf(file.buffer);

    // Fetch lookups for the company (Principals, Customers, Ports)
    const [prinRes, custRes, portRes] = await Promise.all([
      connection.execute(
        `SELECT PRIN_CODE, PRIN_NAME FROM MS_PRINCIPAL WHERE COMPANY_CODE = :comp AND ROWNUM <= 100 ORDER BY PRIN_NAME ASC`,
        { comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
      connection.execute(
        `SELECT CUST_CODE, CUST_NAME FROM MS_CUSTOMER WHERE COMPANY_CODE = :comp AND ROWNUM <= 100 ORDER BY CUST_NAME ASC`,
        { comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
      connection.execute(
        `SELECT PORT_CODE, PORT_NAME FROM MS_PORT WHERE COMPANY_CODE = :comp AND ROWNUM <= 100 ORDER BY PORT_NAME ASC`,
        { comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
    ]);

    res.json({
      success: true,
      data: parsedData,
      filename: file.originalname,
      file_size: file.size,
      lookups: {
        principals: (prinRes.rows as any[]) || [],
        customers: (custRes.rows as any[]) || [],
        ports: (portRes.rows as any[]) || [],
      },
    });
  });
};

export const trkSmartJobCreate = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const body = req.body || {};
    const companyCode = value(body.company_code ?? body.COMPANY_CODE ?? (req as any).user?.company_code ?? "BSG");
    const prinCode = value(body.prin_code ?? body.PRIN_CODE);
    const custCode = value(body.cust_code ?? body.CUST_CODE);
    let rawJobType = String(body.job_type ?? body.JOB_TYPE ?? "IMP").trim().toUpperCase();
    if (rawJobType === "AIMP" || rawJobType.startsWith("AIR")) {
      rawJobType = "IMP";
    } else if (rawJobType.length > 3) {
      rawJobType = rawJobType.substring(0, 3);
    }
    const jobType = rawJobType || "IMP";
    const rawMode = String(body.transport_mode ?? body.TRANSPORT_MODE ?? "S").trim().toUpperCase();
    let transportMode = "S";
    if (rawMode.startsWith("A")) transportMode = "A";
    else if (rawMode.startsWith("R") || rawMode.startsWith("L")) transportMode = "R";
    else transportMode = "S";

    let blNumber = value(body.bl_number ?? body.BL_NUMBER ?? body.doc_ref ?? body.DOC_REF);
    let docRef2 = value(body.transfer_request_number ?? body.doc_ref2 ?? body.DOC_REF2 ?? body.invoice_no);
    const portCode = value(body.port_code ?? body.PORT_CODE ?? "SOH");
    const userId = value(body.user_id ?? body.USER_ID ?? (req as any).user?.loginid ?? "ADMIN");
    const jobFlag = jobType === "CFS" ? "C" : "M";

    let containers: any[] = [];
    if (body.containers) {
      if (typeof body.containers === "string") {
        try { containers = JSON.parse(body.containers); } catch {}
      } else if (Array.isArray(body.containers)) {
        containers = body.containers;
      }
    }

    // Smart fallback: if B/L or containers are empty and a file was provided, parse automatically
    if ((!blNumber || containers.length === 0) && req.file && req.file.buffer) {
      try {
        const parsed = await parseShippingDocumentPdf(req.file.buffer);
        if (!blNumber && parsed.bl_number) blNumber = parsed.bl_number;
        if (!docRef2 && parsed.transfer_request_number) docRef2 = parsed.transfer_request_number;
        if (containers.length === 0 && parsed.containers && parsed.containers.length > 0) {
          containers = parsed.containers;
        }
      } catch (pErr) {
        console.warn("Auto-parse fallback error in trkSmartJobCreate:", pErr);
      }
    }

    if (!companyCode || !prinCode || !custCode) {
      res.status(400).json({ success: false, message: "company_code, prin_code, and cust_code are required" });
      return;
    }

    let divCode = value(body.div_code ?? body.DIV_CODE);
    let deptCode = value(body.dept_code ?? body.DEPT_CODE);
    if (!divCode || !deptCode) {
      try {
        const pairRes = await connection.execute(
          `SELECT d.DIV_CODE, m.DEPT_CODE 
             FROM MS_HR_DIVISION d
             JOIN MS_DEPARTMENT m ON d.COMPANY_CODE = m.COMPANY_CODE AND d.DIV_CODE = m.DIV_CODE
            WHERE d.COMPANY_CODE = :comp
            ORDER BY CASE WHEN m.DEPT_CODE = 'FRT' THEN 1 ELSE 2 END`,
          { comp: companyCode }
        );
        if (pairRes.rows && pairRes.rows.length > 0) {
          const row: any = pairRes.rows[0];
          divCode = row.DIV_CODE ?? row[0];
          deptCode = row.DEPT_CODE ?? row[1];
        }
      } catch (dErr) {
        console.warn("Could not dynamically resolve division/department:", dErr);
      }
    }
    divCode = divCode || "10";
    deptCode = deptCode || "FRT";

    if (!(await checkFreightJobCreateAccess(connection,companyCode,String((req as any).user?.loginid || ''),jobType,transportMode))) {
      res.status(403).json({success:false,message:'You are not assigned to create jobs for this workflow.'}); return;
    }

    // Step 1: Execute PROC_FRT_JOB_SAVE to create the official ERP Job
    const saveResult = await connection.execute(
      `BEGIN
         PROC_FRT_JOB_SAVE(
           :p_company_code,
           :p_prin_code,
           NULL, -- new job number
           SYSDATE,
           :p_job_type,
           :p_transport_mode,
           :p_dept_code,
           :p_div_code,
           'Combined services', NULL, NULL,
           'Normal', '01', NULL,
           :p_doc_ref,
           :p_doc_ref2,
           NULL,
           :p_port_code,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           SYSDATE + 2, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           'OMR', 1, 0, 0, 1,
           :p_cust_code,
           NULL, NULL, NULL, 'Smart AI Document Ingestion Job', NULL, NULL,
           NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'N',
           :p_job_flag,
           'Y', SYSDATE, 'N', NULL, 'N', NULL, 'N', NULL,
           'Created via Smart Document PDF Ingestion',
           NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL,
           :p_user_id,
           :p_job_no_out
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_type: jobType,
        p_transport_mode: transportMode,
        p_dept_code: deptCode,
        p_div_code: divCode,
        p_doc_ref: blNumber,
        p_doc_ref2: docRef2,
        p_port_code: portCode,
        p_cust_code: custCode,
        p_job_flag: jobFlag,
        p_user_id: userId,
        p_job_no_out: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 30 },
      },
      { autoCommit: true }
    );

    const generatedJobNo = (saveResult.outBinds as any)?.p_job_no_out;
    if (!generatedJobNo) {
      throw new Error("Failed to generate Job Number from PROC_FRT_JOB_SAVE");
    }

    // Step 2: Insert Extracted Containers into TF_CONTAINER_DET
    if (containers.length > 0) {
      for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        const containerNo = value(c.container_no ?? c.CONTAINER_NO);
        const sealNo = value(c.seal_no ?? c.SEAL_NO);
        const size = value(c.size ?? c.SIZE ?? "40");

        if (containerNo) {
          await connection.execute(
            `INSERT INTO TF_CONTAINER_DET (
               COMPANY_CODE, PRIN_CODE, JOB_NO, SRNO, CONTAINER_NO, SEAL_NO, CONTAINER_TYPE, BL_NO, USER_ID, USER_DT
             ) VALUES (
               :p_comp, :p_prin, :p_job, :p_srno, :p_cntr, :p_seal, :p_type, :p_bl, :p_user, SYSDATE
             )`,
            {
              p_comp: companyCode,
              p_prin: prinCode,
              p_job: generatedJobNo,
              p_srno: i + 1,
              p_cntr: containerNo,
              p_seal: sealNo,
              p_type: size,
              p_bl: blNumber || null,
              p_user: userId,
            },
            { autoCommit: true }
          );
        }
      }
    }

    // Step 3: Automatically attach source PDF to Job Documents & Accounts Files if provided
    const file = req.file;
    if (file && file.buffer) {
      try {
        const originalName = file.originalname || "Smart_Document.pdf";
        const fileLocn = await uploadPdfBufferToOci(file.buffer,generatedJobNo,originalName);

        // Save into ACCOUNTS_FILES
        await connection.execute(
          `BEGIN
             PROC_FRT_ATTACHMENT_SAVE(
               :p_company_code,
               :p_prin_code,
               :p_job_no,
               'JOB',
               NULL,
               :p_file_name,
               :p_org_file_name,
               :p_aws_file_locn,
               'pdf',
               :p_user_file_name,
               'FREIGHT',
               'PDF',
               1,
               :p_user_id,
               :p_sr_no_out
             );
           END;`,
          {
            p_company_code: companyCode,
            p_prin_code: prinCode,
            p_job_no: generatedJobNo,
            p_file_name: originalName,
            p_org_file_name: originalName,
            p_aws_file_locn: fileLocn,
            p_user_file_name: "Source Ingestion Document",
            p_user_id: userId,
            p_sr_no_out: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          },
          { autoCommit: true }
        );

        // Source bundles stay under JOB attachments; they do not satisfy a typed stage document.
      } catch (docErr) {
        console.warn("Could not attach source document automatically:", docErr);
      }
    }

    const assignedSteps = jobFlag === 'C' ? [] : await resolveDynamicFlowForJob(connection,companyCode,jobType,transportMode);
    await initializeJobTracking(connection,companyCode,prinCode,generatedJobNo,userId || "SYSTEM",assignedSteps);
    await connection.commit();

    res.json({
      success: true,
      message: `Verified Freight Job ${generatedJobNo} created and live tracking initialized!`,
      data: {
        job_no: generatedJobNo,
        prin_code: prinCode,
        cust_code: custCode,
        bl_number: blNumber,
        containers_count: containers.length,
        containers: containers.map(c => c.container_no),
        job_type: jobType,
        is_cfs: jobFlag === "C",
      },
    });
  });
};

// =============================================================================
// 19. PDF BUNDLE SPLITTER (AI Detect Page Ranges + Split & Attach to Job)
// =============================================================================
function parsePdfPageRange(input: string, totalPages: number): number[] {
  const pages = new Set<number>();
  const parts = String(input || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    if (part.includes("-")) {
      const [rawA, rawB] = part.split("-").map((s) => parseInt(s.trim(), 10));
      if (!Number.isNaN(rawA) && !Number.isNaN(rawB) && rawA >= 1 && rawB >= rawA) {
        const end = Math.min(rawB, totalPages);
        for (let p = rawA; p <= end; p++) pages.add(p - 1);
      }
    } else {
      const n = parseInt(part, 10);
      if (!Number.isNaN(n) && n >= 1 && n <= totalPages) {
        pages.add(n - 1);
      }
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

function classifyPageText(text: string): { doc_key: string; label: string } | null {
  const upper = String(text || "").toUpperCase();
  if (!upper.trim()) return null;
  if (upper.includes("BAYAN") || upper.includes("CUSTOMS DECLARATION") || upper.includes("ROYAL OMAN POLICE CUSTOMS") || upper.includes("DECLARATION NO")) {
    return { doc_key: "BAYAN", label: "Customs Bayan Declaration" };
  }
  if (upper.includes("DELIVERY ORDER") || upper.includes("D/O NO") || upper.includes("DO VALIDITY")) {
    return { doc_key: "DO", label: "Delivery Order (DO)" };
  }
  if (upper.includes("COMMERCIAL INVOICE") || (upper.includes("INVOICE NO") && upper.includes("TOTAL AMOUNT"))) {
    return { doc_key: "COMMERCIAL_INVOICE", label: "Commercial Invoice" };
  }
  if (upper.includes("PACKING LIST") || (upper.includes("GROSS WEIGHT") && upper.includes("NET WEIGHT") && upper.includes("PACKAGES"))) {
    return { doc_key: "PACKING_LIST", label: "Packing List" };
  }
  if (upper.includes("BILL OF LADING") || upper.includes("AIR WAYBILL") || upper.includes("SHIPPER") && upper.includes("CONSIGNEE") && upper.includes("PORT OF LOADING")) {
    return { doc_key: "BILL_OF_LADING", label: "Bill of Lading / Airway Bill" };
  }
  if (upper.includes("CERTIFICATE OF ORIGIN") || upper.includes("CHAMBER OF COMMERCE")) {
    return { doc_key: "CERTIFICATE_OF_ORIGIN", label: "Certificate of Origin" };
  }
  if (upper.includes("IMPORT PERMIT") || upper.includes("HEALTH CERTIFICATE") || upper.includes("MINISTRY OF AGRICULTURE")) {
    return { doc_key: "PERMIT", label: "Ministry Import Permit" };
  }
  if (upper.includes("CCRO") || upper.includes("PORT POLICE") || upper.includes("CONTAINER RELEASE")) {
    return { doc_key: "CCRO", label: "Port Police / CCRO Pass" };
  }
  if (upper.includes("DC RECEIVING") || upper.includes("GATE IN") || upper.includes("OFFLOADED")) {
    return { doc_key: "DC_OFFLOAD", label: "DC Receiving Inspection" };
  }
  return null;
}

export const trkAiDetectPdfSplits = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = (req as any).file;
    if (!file || !file.buffer) {
      res.status(400).json({ success: false, message: "PDF file is required" });
      return;
    }

    const pdfDoc = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
    const totalPages = pdfDoc.getPageCount();

    const pageTexts: string[] = [];
    try {
      // Split each page and extract text via pdf-parse for accurate per-page classification
      const pdfParseLib = require("pdf-parse");
      const PDFParseClass = pdfParseLib.PDFParse || pdfParseLib.default?.PDFParse || pdfParseLib;
      for (let i = 0; i < totalPages; i++) {
        const singleDoc = await PDFDocument.create();
        const [copied] = await singleDoc.copyPages(pdfDoc, [i]);
        singleDoc.addPage(copied);
        const singleBuf = Buffer.from(await singleDoc.save());
        let txt = "";
        try {
          if (typeof PDFParseClass === "function" && PDFParseClass.toString().includes("class")) {
            const parser = new PDFParseClass({ data: new Uint8Array(singleBuf) });
            const out = await parser.getText();
            txt = out?.text || "";
          } else if (typeof pdfParseLib === "function") {
            const out = await pdfParseLib(singleBuf);
            txt = out?.text || "";
          }
        } catch {
          txt = "";
        }
        pageTexts.push(txt);
      }
    } catch {
      // Fallback if per-page text extraction is unavailable
    }

    // Group consecutive pages with matching document classification
    const groups: Array<{ doc_key: string; label: string; startPage: number; endPage: number }> = [];
    for (let i = 0; i < totalPages; i++) {
      const detected = classifyPageText(pageTexts[i] || "");
      const pageNum = i + 1;
      if (!detected) continue;
      const prev = groups[groups.length - 1];
      if (prev && prev.doc_key === detected.doc_key && prev.endPage === pageNum - 1) {
        prev.endPage = pageNum;
      } else {
        groups.push({ doc_key: detected.doc_key, label: detected.label, startPage: pageNum, endPage: pageNum });
      }
    }

    const suggestions = groups.map((g) => ({
      doc_key: g.doc_key,
      label: g.label,
      pages: g.startPage === g.endPage ? `${g.startPage}` : `${g.startPage}-${g.endPage}`,
    }));

    res.json({
      success: true,
      data: {
        total_pages: totalPages,
        suggestions,
      },
    });
  } catch (error: any) {
    console.error("[trkAiDetectPdfSplits] error:", error);
    res.status(500).json({ success: false, message: error?.message || "Failed to analyze PDF pages" });
  }
};

export const trkPdfBundleSplit = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const file = (req as any).file;
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const prinCode = await resolvePrinCode(connection, companyCode, jobNo, req.body.prin_code ?? req.body.PRIN_CODE);
    const userId = value(req.body.user_id ?? req.body.USER_ID ?? (req as any).user?.loginid ?? "SYSTEM") || "SYSTEM";

    if (!file || !file.buffer) {
      res.status(400).json({ success: false, message: "Bundled PDF file is required" });
      return;
    }
    if (!companyCode || !jobNo || !prinCode) {
      res.status(400).json({ success: false, message: "company_code, prin_code, and job_no are required" });
      return;
    }

    let splits: Array<{ doc_nr?: string; doc_type: string; pages: string; flow_level?: number }> = [];
    try {
      const rawSplits = typeof req.body.splits === "string" ? JSON.parse(req.body.splits) : req.body.splits;
      if (Array.isArray(rawSplits)) splits = rawSplits;
    } catch {
      res.status(400).json({ success: false, message: "Invalid splits JSON payload" });
      return;
    }

    if (splits.length === 0) {
      res.status(400).json({ success: false, message: "Specify at least one document page range to split" });
      return;
    }

    for(const item of splits){
      const code=String(item.doc_nr||'').trim().toUpperCase();
      if(!(await jobDocumentAllowed(connection,companyCode,prinCode,jobNo,code))){res.status(400).json({success:false,message:'Every split must use a document from this company or the assigned job workflow.'});return;}
      item.doc_nr=code;
    }
    const sourcePdf = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
    const totalPages = sourcePdf.getPageCount();
    const createdDocs: any[] = [];

    for (const item of splits) {
      const indices = parsePdfPageRange(item.pages, totalPages);
      if (indices.length === 0) continue;

      const subPdf = await PDFDocument.create();
      const copiedPages = await subPdf.copyPages(sourcePdf, indices);
      for (const p of copiedPages) subPdf.addPage(p);
      const splitBuffer = Buffer.from(await subPdf.save());

      const safeDocName = String(item.doc_type || item.doc_nr || "Document")
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const splitFileName = `${jobNo}_${safeDocName}_p${item.pages.replace(/[^0-9,-]/g, "")}.pdf`;
      const docNr = value(item.doc_nr) || safeDocName;
      const requestNumber = `${jobNo}-${docNr}`;
      const fileUrl = await uploadPdfBufferToOci(splitBuffer, requestNumber, splitFileName);

      const saveRes = await connection.execute(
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
          p_company_code: companyCode,
          p_prin_code: prinCode,
          p_job_no: jobNo,
          p_context: "DOC",
          p_doc_nr: docNr,
          p_file_name: splitFileName,
          p_org_file_name: file.originalname || splitFileName,
          p_aws_file_locn: fileUrl,
          p_extensions: "pdf",
          p_user_file_name: `${item.doc_type || docNr} (Pages ${item.pages})`,
          p_modules: "FREIGHT",
          p_file_type: "application/pdf",
          p_flow_level: item.flow_level ?? null,
          p_user_id: userId,
          p_sr_no_out: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        },
        { autoCommit: true }
      );

      // Sync with TF_JOB_DOCUMENTS checklist
      try {
        await syncAttachmentToJobDocuments(connection, {
          companyCode,
          prinCode,
          jobNo,
          docNr,
          docType: String(item.doc_type || docNr),
          fileUrl,
          userId,
          mode: "SPLIT_UPLOAD",
        });
      } catch (syncErr) {
        console.warn("[trkPdfBundleSplit] TF_JOB_DOCUMENTS sync warning:", syncErr);
      }

      createdDocs.push({
        doc_nr: docNr,
        doc_type: item.doc_type,
        pages: item.pages,
        page_count: indices.length,
        file_name: splitFileName,
        url: fileUrl,
        sr_no: (saveRes.outBinds as any)?.p_sr_no_out ?? null,
      });
    }

    res.json({
      success: true,
      message: `Successfully split and attached ${createdDocs.length} PDF document(s) to Job ${jobNo}.`,
      data: {
        total_pages: totalPages,
        count: createdDocs.length,
        documents: createdDocs,
      },
    });
  });
};

// DATABASE CONNECTION & HELPER UTILITIES
// =============================================================================
async function authorizeOperationalTemplates(req: Request, res: Response, connection: Connection, company: string, principal: string, job: string, templates: string[]): Promise<boolean> {
  const login = String((req as any).user?.loginid || '').trim();
  if (!login) { res.status(401).json({success:false,message:'Authentication required.'}); return false; }
  if (await checkFreightSettingsAccess(connection,company,login)) return true;
  const meta = await connection.execute<any>(`SELECT JOB_TYPE,TRANSPORT_MODE FROM TI_JOB WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,{comp:company,prin:principal,job},{outFormat:oracledb.OUT_FORMAT_OBJECT});
  const configured = await resolveDynamicFlowForJob(connection,company,meta.rows?.[0]?.JOB_TYPE,meta.rows?.[0]?.TRANSPORT_MODE);
  const steps = await assignedJobFlow(connection,company,principal,job,configured);
  const roles = await connection.execute<any>(`SELECT r.ROLE_DESC,TO_CHAR(r.ROLE_ID) ROLE_ID FROM SEC_ROLE_MASTER r JOIN SEC_ROLE_FUNCTION_ACCESS_USER u
    ON u.COMPANY_CODE=r.COMPANY_CODE AND u.SERIAL_NO_OR_ROLE_ID=r.ROLE_ID
    WHERE u.COMPANY_CODE=:comp AND UPPER(TRIM(u.LOGINID))=UPPER(TRIM(:login))`,{comp:company,login},{outFormat:oracledb.OUT_FORMAT_OBJECT});
  const roleNames = (roles.rows || []).flatMap((row:any)=>[row.ROLE_ID,row.ROLE_DESC]);
  const allowed = templates.every(template=>steps.some(step=>formTemplate(step.form_template)===template && hasAssignedRole(step.assigned_role,roleNames)));
  if (!allowed) res.status(403).json({success:false,message:'You are not assigned to the required operational stage.'});
  return allowed;
}

async function persistStageMetadata(connection: Connection, company: string, principal: string, job: string, template: string, body: Record<string, any>, actor: string): Promise<void> {
  const binds = { comp: company, prin: principal, job };
  const q = await connection.execute<any>(`SELECT * FROM TRK_SHIPMENT WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, binds, {outFormat:oracledb.OUT_FORMAT_OBJECT});
  const header = q.rows?.[0];
  if (!header) throw new Error('Shipment not found.');
  const fields: Array<[string[], any, boolean?]> = template === 'FFD_REVIEW' ? [
    [['PLANNED_PULL_OUT','PLANNED_PULL_OUT_DATE','PULL_OUT_DATE'],body.planned_pull_out,true],
    [['IS_DRY'],body.is_dry], [['IS_IMPORTANT'],body.is_important]
  ] : template === 'PRO_PERMITS' ? [[['PERMIT_REF'],body.permit_ref],[['PERMIT_NOT_REQUIRED'],body.permit_not_required]]
    : template === 'CUSTOMS_BAYAN' ? [[['BAYAN_NO','EXPORT_BAYAN_NO'],body.bayan_no],[['BAYAN_DATE'],body.bayan_date,true],[['CUSTOMS_RELEASE_STATUS'],body.customs_release_status]]
    : template === 'SHIPPING_LINE_DO' ? [[['DO_VALIDITY_DATE'],body.do_validity_date,true]]
    : template === 'DC_OFFLOAD' ? [[['DC_REMARK'],body.dc_remark]] : [];
  const sets: string[] = [];
  const params: Record<string, any> = {...binds};
  for (const [names,value,isDate] of fields) {
    if (value === undefined || value === null || value === '') continue;
    const column = names.find(name => Object.prototype.hasOwnProperty.call(header,name));
    if (!column) {
      if (names[0] === 'DC_REMARK') {
        await connection.execute(`INSERT INTO TRK_SHIPMENT_EVENTS (EVENT_ID,COMPANY_CODE,PRIN_CODE,JOB_NO,EVENT_TYPE,ACTOR_ID,REMARK,CREATED_DT)
          VALUES(RAWTOHEX(SYS_GUID()),:comp,:prin,:job,'DC_REMARK',:actor,:remark,SYSDATE)`, {...binds,actor,remark:String(value).slice(0,1000)});
        continue;
      }
      throw new Error(`Shipment schema is missing field ${names[0]}. Apply the freight schema migrations.`);
    }
    const key = `v${sets.length}`;
    sets.push(`${column}=:${key}`); params[key] = isDate ? toDate(value) : String(value).trim();
  }
  if (sets.length) await connection.execute(`UPDATE TRK_SHIPMENT SET ${sets.join(',')},UPDATED_DT=SYSDATE WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,params);
}

async function validateStageCompletion(connection: Connection, company: string, principal: string, job: string,
  stage: import('./freightWorkflowMasterProcedures').DynamicFlowStep, body: Record<string, any>): Promise<string | null> {
  const binds = { comp: company, prin: principal, job };
  const metadata = await connection.execute<any>(`SELECT * FROM TRK_SHIPMENT WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  const header = metadata.rows?.[0] || {};
  const containerResult = await connection.execute<any>(`SELECT * FROM TRK_CONTAINERS WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  const containers = containerResult.rows || [];
  // Include pack-list containers which have not been synchronized into the tracker yet.
  const packlist = await connection.execute<any>(`SELECT CONTAINER_NO FROM TF_CONTAINER_DET WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  for (const row of packlist.rows || []) {
    if (row.CONTAINER_NO && !containers.some((c: any) => String(c.CONTAINER_NUMBER).trim() === String(row.CONTAINER_NO).trim())) containers.push({ CONTAINER_NUMBER: row.CONTAINER_NO, STATUS: 'PENDING' });
  }
  const template = formTemplate(stage.form_template);
  const dry = (body.is_dry ?? header.IS_DRY ?? 'Y') === 'Y';
  const exempt = (body.permit_not_required ?? header.PERMIT_NOT_REQUIRED) === 'Y';
  const docs = stage.exact_documents ? stage.doc_codes : requiredDocuments(stage.doc_codes, dry, exempt, containers.length);
  for (const code of docs) {
    const aliases = stage.exact_documents ? [code] : getDocAliases(code);
    const aliasesBinds = Object.fromEntries(aliases.map((alias, i) => [`a${i}`, alias]));
    const attachment = await connection.execute<any>(`SELECT COUNT(*) CNT FROM FRT_ATTACHMENTS
      WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND NVL(ACTIVE_FLAG,'Y')='Y' AND UPPER(TRIM(DOC_NR)) IN (${aliases.map((_, i) => `:a${i}`).join(',')})`, { ...binds, ...aliasesBinds }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    if (Number(attachment.rows?.[0]?.CNT || 0) > 0) continue;
    if(stage.exact_documents) return `Required document missing: ${stage.document_names?.[code] || code}.`;
    const { whereClause, extraBinds } = buildDocMatchClause(code);
    const checklist = await connection.execute<any>(`SELECT COUNT(*) CNT FROM TF_JOB_DOCUMENTS WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND COLLECTED='Y' AND ${whereClause}`, { ...binds, ...extraBinds }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    if (!Number(checklist.rows?.[0]?.CNT || 0)) return `Required document missing: ${code}.`;
  }
  const filled = (v: any) => v !== null && v !== undefined && String(v).trim() !== '';
  const validDate = (v: any) => filled(v) && !Number.isNaN(new Date(v).getTime());
  const required = stage.required_fields ?? requiredFieldsForTemplate(template);
  const values: Record<string,any> = {
    planned_pull_out:body.planned_pull_out ?? header.PLANNED_PULL_OUT ?? header.PLANNED_PULL_OUT_DATE ?? header.PULL_OUT_DATE,
    permit_ref:body.permit_ref ?? header.PERMIT_REF, bayan_no:body.bayan_no ?? header.BAYAN_NO ?? header.EXPORT_BAYAN_NO,
    bayan_date:body.bayan_date ?? header.BAYAN_DATE, customs_release_status:body.customs_release_status ?? header.CUSTOMS_RELEASE_STATUS,
    do_validity_date:body.do_validity_date ?? header.DO_VALIDITY_DATE, dc_remark:body.dc_remark ?? header.DC_REMARK,
  };
  const labels: Record<string,string> = {planned_pull_out:'Planned pull-out date',permit_ref:'Permit reference',bayan_no:'Bayan number',bayan_date:'Bayan date',customs_release_status:'Confirmed customs duty status',do_validity_date:'DO validity date',dc_remark:'DC warehouse remarks'};
  for (const field of required) {
    if (field === 'permit_ref' && (dry || exempt)) continue;
    const value = values[field];
    if (field === 'customs_release_status' ? value !== 'CONFIRMED' : ['planned_pull_out','bayan_date','do_validity_date'].includes(field) ? !validDate(value) : !filled(value)) return `${labels[field] || field} is required.`;
  }
  return containerValidation(template, containers);
}

async function withConnection(res: Response, handler: (connection: Connection) => Promise<void>) {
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
  } catch (error: any) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError:any) {
        console.warn('Freight transaction rollback could not complete', {code:rollbackError?.code});
      }
    }
    console.error("Freight tracker procedure error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to execute Freight tracker procedure",
      details: error?.message || "Unknown error",
    });
  } finally {
    if (connection) {
      try { await connection.close(); } catch (closeError:any) {
        console.warn('Freight connection close could not complete', {code:closeError?.code});
      }
    }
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

function value(input: unknown) {
  if (input === undefined || input === null) return null;
  const text = String(input).trim();
  return text ? text : null;
}

function toDate(input: unknown) {
  if (!input) return null;
  if (input instanceof Date) return input;
  const str = String(input).trim();
  if (!str) return null;
  // Handle DD/MM/YYYY or DD-MM-YYYY
  const dmy = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    const parsed = new Date(year, month - 1, day);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const date = new Date(str);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function resolvePrinCode(
  connection: Connection,
  companyCode: string | null,
  jobNo: string | null,
  rawPrinCode: unknown
): Promise<string | null> {
  const explicit = value(rawPrinCode);
  if (explicit) return explicit;
  if (!companyCode || !jobNo) return null;

  try {
    const check = await connection.execute(
      `SELECT PRIN_CODE FROM TI_JOB WHERE COMPANY_CODE = :comp AND JOB_NO = :job`,
      { comp: companyCode, job: jobNo },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row: any = (check.rows as any[])?.[0];
    return row?.PRIN_CODE ? String(row.PRIN_CODE).trim() : null;
  } catch {
    return null;
  }
}

/**
 * Lists shipments scoped to the authenticated customer (or explicit cust_code for internal preview).
 */
export const trkCustomerShipments = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE) || "BSG";
    const loginId = value(req.body.loginid ?? req.body.LOGINID ?? (req as any).user?.loginid);
    const explicitCustCode = value(req.body.cust_code ?? req.body.CUST_CODE);
    const custScope = await resolveCustomerScope(connection, companyCode, loginId || "", explicitCustCode || undefined);
    const custCode = custScope?.custCode || explicitCustCode;
    const pinnedPrin = custScope?.prinCode || null;

    if (!custCode) {
      res.json({ success: true, data: [], customer: null });
      return;
    }

    const result = await connection.execute(
      `SELECT j.COMPANY_CODE,
              j.PRIN_CODE,
              j.JOB_NO,
              j.JOB_DATE,
              j.JOB_TYPE,
              j.TRANSPORT_MODE,
              j.DOC_REF,
              j.VESSEL_NAME,
              j.PORT_CODE,
              j.DESTINATION_PORT AS PORT_OF_DEST,
              j.CUST_CODE,
              c.CUST_NAME,
              j.REMARKS,
              s.CURRENT_STAGE,
              CASE
                WHEN s.CURRENT_STAGE = 'COMPLETED' THEN 'COMPLETED'
                WHEN EXISTS (SELECT 1 FROM TRK_SHIPMENT_TASKS t WHERE t.COMPANY_CODE = j.COMPANY_CODE AND t.PRIN_CODE = j.PRIN_CODE AND t.JOB_NO = j.JOB_NO AND t.STATUS = 'ON_HOLD') THEN 'ON_HOLD'
                WHEN s.JOB_NO IS NULL THEN 'NOT_INITIALIZED'
                ELSE 'IN_PROGRESS'
              END AS OVERALL_STATUS,
              (SELECT t.HOLD_REASON FROM TRK_SHIPMENT_TASKS t WHERE t.COMPANY_CODE = j.COMPANY_CODE AND t.PRIN_CODE = j.PRIN_CODE AND t.JOB_NO = j.JOB_NO AND t.STATUS = 'ON_HOLD' FETCH FIRST 1 ROWS ONLY) AS HOLD_REASON,
              s.PULL_OUT_DATE,
              CASE WHEN NVL(s.IS_DRY, 'Y') = 'N' THEN 'Y' ELSE 'N' END AS IS_REEFER,
              NVL(s.BL_NUMBER, j.DOC_REF) AS BL_NUMBER,
              (SELECT COUNT(*) FROM TF_CONTAINER_DET cd WHERE cd.COMPANY_CODE = j.COMPANY_CODE AND cd.PRIN_CODE = j.PRIN_CODE AND cd.JOB_NO = j.JOB_NO) AS CONTAINER_COUNT
         FROM TI_JOB j
         LEFT JOIN MS_CUSTOMER c
           ON c.COMPANY_CODE = j.COMPANY_CODE AND c.PRIN_CODE = j.PRIN_CODE AND TRIM(c.CUST_CODE) = TRIM(j.CUST_CODE)
         LEFT JOIN TRK_SHIPMENT s
           ON s.COMPANY_CODE = j.COMPANY_CODE AND s.PRIN_CODE = j.PRIN_CODE AND s.JOB_NO = j.JOB_NO
        WHERE j.COMPANY_CODE = :comp
          AND UPPER(TRIM(j.CUST_CODE)) = UPPER(TRIM(:cust))
          AND (:prin IS NULL OR UPPER(TRIM(j.PRIN_CODE)) = UPPER(TRIM(:prin)))
        ORDER BY j.JOB_DATE DESC, j.JOB_NO DESC`,
      { comp: companyCode, cust: custCode, prin: pinnedPrin },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    res.json({
      success: true,
      customer: custScope ? { cust_code: custScope.custCode, cust_name: custScope.custName, prin_code: custScope.prinCode } : null,
      data: result.rows || [],
    });
  });
};

/**
 * Allows an authenticated Customer to create a new shipment request and initialize Stage 1 tracking.
 */
export const trkCustomerCreateShipment = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE) || "BSG";
    const loginId = value(req.body.loginid ?? req.body.LOGINID ?? (req as any).user?.loginid) || "CUSTOMER";
    const explicitCustCode = value(req.body.cust_code ?? req.body.CUST_CODE);
    const custScope = await resolveCustomerScope(connection, companyCode, loginId || "", explicitCustCode || undefined);
    const custCode = custScope?.custCode || explicitCustCode;

    if (!custCode) {
      res.status(400).json({ success: false, message: "Customer account is not mapped to a valid CUST_CODE." });
      return;
    }

    const rawMode = (value(req.body.job_type ?? req.body.JOB_TYPE) || "SI").toUpperCase();
    const jobType = rawMode.endsWith("E") || rawMode === "EXP" ? "EXP" : "IMP";
    const transportMode = rawMode.startsWith("A") ? "A" : (rawMode.startsWith("L") || rawMode.startsWith("R")) ? "R" : "S";
    const blNumber = value(req.body.bl_number ?? req.body.BL_NUMBER ?? req.body.doc_ref ?? req.body.DOC_REF);
    const portCode = value(req.body.port_code ?? req.body.PORT_CODE) || "SOH";
    const vesselName = value(req.body.vessel_name ?? req.body.VESSEL_NAME);
    const remarks = value(req.body.remarks ?? req.body.REMARKS) || "Customer Portal Shipment Submission";
    const isReefer = String(req.body.is_reefer ?? req.body.IS_REEFER ?? "N").toUpperCase() === "Y" ? "Y" : "N";
    const pullOutDate = toDate(req.body.pull_out_date ?? req.body.PULL_OUT_DATE ?? req.body.planned_pull_out_date);
    const containerNo = value(req.body.container_no ?? req.body.CONTAINER_NO);
    const containersInput = Array.isArray(req.body.containers) ? req.body.containers : [];

    let prinCode = custScope?.prinCode || value(req.body.prin_code ?? req.body.PRIN_CODE);
    if (!prinCode) {
      const prevJob = await connection.execute<any>(
        `SELECT PRIN_CODE FROM TI_JOB WHERE COMPANY_CODE = :comp AND UPPER(TRIM(CUST_CODE)) = UPPER(TRIM(:cust)) AND PRIN_CODE IS NOT NULL ORDER BY JOB_DATE DESC FETCH FIRST 1 ROWS ONLY`,
        { comp: companyCode, cust: custCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      prinCode = prevJob.rows?.[0]?.PRIN_CODE ? String(prevJob.rows[0].PRIN_CODE).trim() : null;
    }
    if (!prinCode) {
      const prinRes = await connection.execute<any>(
        `SELECT PRIN_CODE FROM MS_PRINCIPAL WHERE COMPANY_CODE = :comp FETCH FIRST 1 ROWS ONLY`,
        { comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      prinCode = prinRes.rows?.[0]?.PRIN_CODE ? String(prinRes.rows[0].PRIN_CODE).trim() : "PR001";
    }

    let divCode = "10";
    let deptCode = "FRT";
    try {
      const pairRes = await connection.execute<any>(
        `SELECT d.DIV_CODE, m.DEPT_CODE
           FROM MS_HR_DIVISION d
           JOIN MS_DEPARTMENT m ON d.COMPANY_CODE = m.COMPANY_CODE AND d.DIV_CODE = m.DIV_CODE
          WHERE d.COMPANY_CODE = :comp
          ORDER BY CASE WHEN m.DEPT_CODE = 'FRT' THEN 1 ELSE 2 END`,
        { comp: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (pairRes.rows?.length) {
        divCode = String(pairRes.rows[0].DIV_CODE || "10");
        deptCode = String(pairRes.rows[0].DEPT_CODE || "FRT");
      }
    } catch {}

    const saveJobResult = await connection.execute(
      `BEGIN
         PROC_FRT_JOB_SAVE(
           :p_company_code,
           :p_prin_code,
           NULL,
           SYSDATE,
           :p_job_type,
           :p_transport_mode,
           :p_dept_code,
           :p_div_code,
           'Combined services', NULL, NULL,
           'Normal', '01', NULL,
           :p_doc_ref,
           NULL, NULL,
           :p_port_code,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           SYSDATE + 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           'OMR', 1, 0, 0, 1,
           :p_cust_code,
           NULL, NULL, NULL, :p_remarks, NULL, NULL,
           NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'N',
           'N',
           'Y', SYSDATE, 'N', NULL, 'N', NULL, 'N', NULL,
           'Customer Portal Shipment Created',
           NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL,
           :p_user_id,
           :p_job_no_out
         );
       END;`,
      {
        p_company_code: companyCode,
        p_prin_code: prinCode,
        p_job_type: jobType,
        p_transport_mode: transportMode,
        p_dept_code: deptCode,
        p_div_code: divCode,
        p_doc_ref: blNumber,
        p_port_code: portCode,
        p_cust_code: custCode,
        p_remarks: remarks,
        p_user_id: loginId,
        p_job_no_out: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 30 },
      },
      { autoCommit: true }
    );

    const generatedJobNo = (saveJobResult.outBinds as any)?.p_job_no_out;
    if (!generatedJobNo) {
      res.status(500).json({ success: false, message: "Failed to create shipment job number." });
      return;
    }

    if (vesselName) {
      await connection.execute(
        `UPDATE TI_JOB SET VESSEL_NAME = :v WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job`,
        { v: vesselName, comp: companyCode, prin: prinCode, job: generatedJobNo },
        { autoCommit: true }
      ).catch(() => {});
    }

    const cntrList = containersInput.length > 0
      ? containersInput
      : (containerNo ? [{ container_no: containerNo, size: "40HC", seal_no: null }] : []);

    for (let i = 0; i < cntrList.length; i++) {
      const c = cntrList[i];
      const cNo = value(c.container_no ?? c.CONTAINER_NO);
      if (!cNo) continue;
      await connection.execute(
        `INSERT INTO TF_CONTAINER_DET (COMPANY_CODE, PRIN_CODE, JOB_NO, SRNO, CONTAINER_NO, SEAL_NO, CONTAINER_TYPE, BL_NO, USER_ID, USER_DT)
         VALUES (:comp, :prin, :job, :srno, :cntr, :seal, :ctype, :bl, :usr, SYSDATE)`,
        {
          comp: companyCode,
          prin: prinCode,
          job: generatedJobNo,
          srno: i + 1,
          cntr: cNo,
          seal: value(c.seal_no ?? c.SEAL_NO) || null,
          ctype: value(c.size ?? c.SIZE ?? c.container_type) || "40HC",
          bl: blNumber || null,
          usr: loginId,
        },
        { autoCommit: true }
      );
    }

    await initializeJobTracking(connection,companyCode,prinCode,generatedJobNo,loginId,
      await resolveDynamicFlowForJob(connection,companyCode,jobType,transportMode));
    await connection.commit();

    if (isReefer === "Y" || pullOutDate) {
      await connection.execute(
        `UPDATE TRK_SHIPMENT
            SET IS_DRY = CASE WHEN :is_reefer = 'Y' THEN 'N' ELSE IS_DRY END,
                PULL_OUT_DATE = NVL(:pull_out, PULL_OUT_DATE)
          WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job`,
        { is_reefer: isReefer, pull_out: pullOutDate, comp: companyCode, prin: prinCode, job: generatedJobNo },
        { autoCommit: true }
      );
    }

    res.json({
      success: true,
      message: `Shipment ${generatedJobNo} created and submitted to FFD Review.`,
      data: { company_code: companyCode, prin_code: prinCode, job_no: generatedJobNo, cust_code: custCode },
    });
  });
};

async function ensureStageDocConfigTable(connection: Connection): Promise<void> {
  const table = await connection.execute(`SELECT TABLE_NAME FROM ALL_TABLES
    WHERE OWNER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND TABLE_NAME='TRK_STAGE_DOC_CONFIG'`);
  if (!table.rows?.length) throw new Error('Freight document rule schema is missing. Apply 04_DYNAMIC_FREIGHT_WORKFLOW.sql first.');
}

export const trkStageDocsConfigGet = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code) || "BSG";
    const jobType = value(req.body.job_type ?? req.body.JOB_TYPE) || "IMP";
    const transportMode = value(req.body.transport_mode ?? req.body.TRANSPORT_MODE) || "S";

    await ensureStageDocConfigTable(connection);

    const q = await connection.execute(
      `SELECT JOB_TYPE, TRANSPORT_MODE, TASK_TYPE, DOC_CODES, UPDATED_BY, UPDATED_DT
         FROM TRK_STAGE_DOC_CONFIG
        WHERE COMPANY_CODE = :comp
          AND UPPER(JOB_TYPE) = UPPER(:jt)
          AND UPPER(TRANSPORT_MODE) = UPPER(:tm)
        ORDER BY TASK_TYPE`,
      { comp: companyCode, jt: jobType, tm: transportMode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rules: Record<string, string[]> = {};
    for (const r of (q.rows as any[]) || []) {
      const tt = String(r.TASK_TYPE || "").toUpperCase().trim();
      rules[tt] = String(r.DOC_CODES || "")
        .split(",")
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean);
    }

    res.json({
      success: true,
      data: {
        company_code: companyCode,
        job_type: jobType.toUpperCase(),
        transport_mode: transportMode.toUpperCase(),
        rules,
      },
    });
  });
};

export const trkStageDocsConfigSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code);
    const jobType = (value(req.body.job_type ?? req.body.JOB_TYPE) || "IMP").toUpperCase();
    const transportMode = (value(req.body.transport_mode ?? req.body.TRANSPORT_MODE) || "S").toUpperCase();
    const rules = req.body.rules && typeof req.body.rules === "object" ? req.body.rules : {};
    const actorId = String((req as any).user?.loginid || req.body.loginid || req.body.user_id || "ADMIN");

    if (!companyCode) {
      res.status(400).json({ success: false, message: "Company code is required" });
      return;
    }

    if (!(await checkFreightSettingsAccess(connection, companyCode, actorId))) {
      res.status(403).json({ success: false, message: "Only Admin or authorized users can configure Stage Compulsory Documents." });
      return;
    }

    for(const codes of Object.values(rules)){
      if(!(await validateCompanyDocuments(connection,companyCode,codes))){res.status(400).json({success:false,message:"Select active company document numbers."});return;}
    }
    await ensureStageDocConfigTable(connection);

    await freezeCompanyJobFlows(connection, companyCode);

    for (const [rawTask, rawCodes] of Object.entries(rules)) {
      const taskType = String(rawTask || "").toUpperCase().trim();
      if (!taskType) continue;
      const codes = Array.isArray(rawCodes)
        ? rawCodes.map((c) => String(c || "").toUpperCase().trim()).filter(Boolean)
        : [];
      const docCodesStr = codes.join(",");
      await connection.execute(`UPDATE TRK_FLOW_STAGES SET DOC_CODES=:docs,DOC_MATCH_MODE='EXACT' WHERE COMPANY_CODE=:comp AND JOB_TYPE=:jt AND TRANSPORT_MODE=:tm AND STAGE_CODE=:task`,
        { docs: docCodesStr, comp: companyCode, jt: jobType, tm: transportMode, task: taskType });


      await connection.execute(
        `MERGE INTO TRK_STAGE_DOC_CONFIG dst
         USING (SELECT :comp AS COMPANY_CODE, :jt AS JOB_TYPE, :tm AS TRANSPORT_MODE, :tt AS TASK_TYPE FROM DUAL) src
            ON (dst.COMPANY_CODE = src.COMPANY_CODE
                AND UPPER(dst.JOB_TYPE) = UPPER(src.JOB_TYPE)
                AND UPPER(dst.TRANSPORT_MODE) = UPPER(src.TRANSPORT_MODE)
                AND UPPER(dst.TASK_TYPE) = UPPER(src.TASK_TYPE))
          WHEN MATCHED THEN
            UPDATE SET dst.DOC_CODES = :codes, dst.UPDATED_BY = :usr, dst.UPDATED_DT = SYSDATE
          WHEN NOT MATCHED THEN
            INSERT (COMPANY_CODE, JOB_TYPE, TRANSPORT_MODE, TASK_TYPE, DOC_CODES, UPDATED_BY, UPDATED_DT)
            VALUES (:comp, :jt, :tm, :tt, :codes, :usr, SYSDATE)`,
        {
          comp: companyCode,
          jt: jobType,
          tm: transportMode,
          tt: taskType,
          codes: docCodesStr,
          usr: actorId,
        },
        { autoCommit: true }
      );
    }

    res.json({
      success: true,
      message: `Compulsory documents saved for ${jobType} / ${transportMode}.`,
    });
  });
};

export const trkCustomerJobInvoices = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? (req as any).user?.company_code);
    const prinCode = value(req.body.prin_code ?? req.body.PRIN_CODE);
    const jobNo = value(req.body.job_no ?? req.body.JOB_NO);
    const loginId = String((req as any).user?.loginid || req.body.loginid || req.body.user_id || "");

    if (!companyCode || !jobNo) {
      res.status(400).json({ success: false, message: "company_code and job_no are required" });
      return;
    }

    const scope = await resolveCustomerScope(connection, companyCode, loginId);
    const effectivePrin = scope.isCustomer && scope.prinCode ? scope.prinCode : prinCode;

    const q = await connection.execute(
      `SELECT DISTINCT
              h.COMPANY_CODE,
              h.INVOICE_NO,
              h.INVOICE_DATE,
              h.JOB_NO,
              h.PRIN_CODE,
              h.CUST_CODE,
              h.INV_AMOUNT,
              h.CURR_CODE,
              NVL(h.INV_STATUS, 'Confirmed') AS INV_STATUS
         FROM TN_INVOICE h
         LEFT JOIN TN_INVOICE_DET d
           ON d.COMPANY_CODE = h.COMPANY_CODE
          AND (d.INVOICE_NO = h.INVOICE_NO OR d.CONSOLIDATED_INVNO = h.INVOICE_NO)
        WHERE h.COMPANY_CODE = :comp
          AND (:prin IS NULL OR h.PRIN_CODE = :prin)
          AND (h.JOB_NO = :job OR d.JOB_NO = :job)
        ORDER BY h.INVOICE_DATE DESC, h.INVOICE_NO DESC`,
      { comp: companyCode, prin: effectivePrin || null, job: jobNo },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    res.json({
      success: true,
      data: (q.rows as any[]) || [],
    });
  });
};

