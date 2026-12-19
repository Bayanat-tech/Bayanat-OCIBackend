import oracledb from "oracledb";
import TenantManager from "../../database/TenantManager";
import { getCurrentTenantId } from "../../middleware/tenantContext.middleware";

export type GlAccountRole = "CUSTOMER" | "PRINCIPAL" | "SUPPLIER" | "INCOME" | "EXPENSE";

interface Level4Spec {
  l4Code: string;
  l3Code: string;
  description: string;
  l4Type: "B" | "D" | "C" | "N";
  l4Job?: string;
}

const DEFAULT_LEVEL4_SPECS: Level4Spec[] = [
  { l4Code: "10201", l3Code: "102", description: "Bank - Regular", l4Type: "B", l4Job: "N" },
  { l4Code: "10301", l3Code: "103", description: "Customers / Trade Debtors", l4Type: "D", l4Job: "N" },
  { l4Code: "20103", l3Code: "201", description: "Duties & Taxes (VAT)", l4Type: "N", l4Job: "N" },
  { l4Code: "20201", l3Code: "202", description: "Suppliers / Brokers / Creditors", l4Type: "C", l4Job: "N" },
  { l4Code: "40101", l3Code: "401", description: "Freight & Service Revenue", l4Type: "N", l4Job: "Y" },
  { l4Code: "50201", l3Code: "502", description: "Freight Direct Cost", l4Type: "N", l4Job: "Y" },
];

const ROLE_TO_SPEC: Record<GlAccountRole, Level4Spec> = {
  CUSTOMER: DEFAULT_LEVEL4_SPECS[1],
  PRINCIPAL: DEFAULT_LEVEL4_SPECS[1],
  SUPPLIER: DEFAULT_LEVEL4_SPECS[3],
  INCOME: DEFAULT_LEVEL4_SPECS[4],
  EXPENSE: DEFAULT_LEVEL4_SPECS[5],
};

function tbl(owner: string | undefined, name: string): string {
  return owner ? `${owner}.${name}` : name;
}

function shortUser(actor?: string): string {
  const clean = String(actor || "SYSTEM").trim() || "SYSTEM";
  return clean.substring(0, 10);
}

/**
 * Ensures standard Level 4 Account Tree groups (and VAT L5 accounts) exist for a newly
 * registered Finance company right after L1-L3 setup.
 */
export async function seedDefaultLevel4AndAccounts(
  conn: oracledb.Connection,
  companyCode: string,
  actor?: string,
  owner?: string,
): Promise<void> {
  const user = shortUser(actor);
  const l4Table = tbl(owner, "MS_AC_L4");
  const acTable = tbl(owner, "MS_ACCODES");

  for (const spec of DEFAULT_LEVEL4_SPECS) {
    const exists = await conn.execute<any>(
      `SELECT 1 FROM ${l4Table} WHERE COMPANY_CODE = :cc AND L4_CODE = :l4`,
      { cc: companyCode, l4: spec.l4Code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    if (!exists.rows?.length) {
      await conn.execute(
        `INSERT INTO ${l4Table} (COMPANY_CODE, L4_CODE, L4_DESCRIPTION, L4_TYPE, L4_JOB, L3_CODE, CREATED_BY, UPDATED_BY)
         VALUES (:cc, :l4, :desc1, :l4Type, :l4Job, :l3, :usr, :usr)`,
        {
          cc: companyCode,
          l4: spec.l4Code,
          desc1: spec.description,
          l4Type: spec.l4Type,
          l4Job: spec.l4Job || "N",
          l3: spec.l3Code,
          usr: user,
        },
      );
    }
  }

  // Ensure default VAT Output & Input Level 5 accounts exist under 20103
  const vatDefaults = [
    { acCode: "2010300001", acName: "VAT OUTPUT 5%" },
    { acCode: "2010300002", acName: "VAT INPUT 5%" },
  ];
  for (const vat of vatDefaults) {
    const acExists = await conn.execute<any>(
      `SELECT 1 FROM ${acTable} WHERE COMPANY_CODE = :cc AND AC_CODE = :ac`,
      { cc: companyCode, ac: vat.acCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    if (!acExists.rows?.length) {
      await conn.execute(
        `INSERT INTO ${acTable} (COMPANY_CODE, AC_CODE, AC_NAME, L4_CODE, AC_TYPE, AC_ACTIVE, AC_STATUS, CREATE_USER, CREATE_DATE, EDIT_USER, EDIT_DATE, CREATED_BY, UPDATED_BY)
         VALUES (:cc, :ac, :name, '20103', 'N', 'Y', 'A', :usr, SYSDATE, :usr, SYSDATE, :usr, :usr)`,
        { cc: companyCode, ac: vat.acCode, name: vat.acName, usr: user },
      );
    }
  }
}

/**
 * Resolves an explicit GL account if valid, or dynamically finds the company's Level 4 parent
 * group for the given role (creating the default Level 4 group if missing) and auto-creates
 * the next sequential Level 5 account in MS_ACCODES.
 */
export async function ensureGlAccount(params: {
  companyCode: string;
  role: GlAccountRole;
  name: string;
  preferredAcCode?: string | null;
  actor?: string;
  connection?: oracledb.Connection;
  owner?: string;
}): Promise<string> {
  const preferred = String(params.preferredAcCode || "").trim();
  const companyCode = String(params.companyCode || "").trim();
  if (!companyCode) return preferred;

  let ownConn: oracledb.Connection | undefined;
  let conn = params.connection;
  if (!conn) {
    const tenantId = getCurrentTenantId();
    if (!tenantId) return preferred;
    ownConn = await TenantManager.getConnection(tenantId);
    conn = ownConn;
  }

  try {
    const acTable = tbl(params.owner, "MS_ACCODES");
    const l4Table = tbl(params.owner, "MS_AC_L4");
    const user = shortUser(params.actor);

    if (preferred) {
      const existingPref = await conn.execute<any>(
        `SELECT AC_CODE FROM ${acTable} WHERE COMPANY_CODE = :cc AND TRIM(AC_CODE) = :ac`,
        { cc: companyCode, ac: preferred },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      if (existingPref.rows?.length) return String(existingPref.rows[0].AC_CODE).trim();
    }

    // 1. Dynamically find the company's Level 4 group for this role
    const spec = ROLE_TO_SPEC[params.role];
    let l4Query = `SELECT L4_CODE, L4_TYPE FROM ${l4Table} WHERE COMPANY_CODE = :cc AND L4_TYPE = :l4Type ORDER BY L4_CODE FETCH FIRST 1 ROWS ONLY`;
    let l4Binds: Record<string, any> = { cc: companyCode, l4Type: spec.l4Type };

    if (params.role === "INCOME") {
      l4Query = `SELECT L4_CODE, L4_TYPE FROM ${l4Table} WHERE COMPANY_CODE = :cc AND (L4_CODE LIKE '401%' OR L3_CODE = '401') ORDER BY L4_CODE FETCH FIRST 1 ROWS ONLY`;
      l4Binds = { cc: companyCode };
    } else if (params.role === "EXPENSE") {
      l4Query = `SELECT L4_CODE, L4_TYPE FROM ${l4Table} WHERE COMPANY_CODE = :cc AND (L4_CODE LIKE '502%' OR L3_CODE = '502' OR L4_CODE LIKE '50%') ORDER BY L4_CODE FETCH FIRST 1 ROWS ONLY`;
      l4Binds = { cc: companyCode };
    }

    const l4Res = await conn.execute<any>(l4Query, l4Binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    let l4Code = l4Res.rows?.[0]?.L4_CODE ? String(l4Res.rows[0].L4_CODE).trim() : "";
    let l4Type = l4Res.rows?.[0]?.L4_TYPE ? String(l4Res.rows[0].L4_TYPE).trim() : spec.l4Type;

    if (!l4Code) {
      l4Code = spec.l4Code;
      l4Type = spec.l4Type;
      await conn.execute(
        `INSERT INTO ${l4Table} (COMPANY_CODE, L4_CODE, L4_DESCRIPTION, L4_TYPE, L4_JOB, L3_CODE, CREATED_BY, UPDATED_BY)
         VALUES (:cc, :l4, :desc1, :l4Type, :l4Job, :l3, :usr, :usr)`,
        {
          cc: companyCode,
          l4: l4Code,
          desc1: spec.description,
          l4Type,
          l4Job: spec.l4Job || "N",
          l3: spec.l3Code,
          usr: user,
        },
      );
    }

    // 2. Generate next sequential Level 5 AC_CODE under this Level 4 group (e.g. 1030100001)
    const maxRes = await conn.execute<any>(
      `SELECT NVL(MAX(TO_NUMBER(SUBSTR(AC_CODE, LENGTH(:l4) + 1))), 0) AS MAX_SEQ
       FROM ${acTable}
       WHERE COMPANY_CODE = :cc
         AND L4_CODE = :l4
         AND REGEXP_LIKE(SUBSTR(AC_CODE, LENGTH(:l4) + 1), '^[0-9]+$')`,
      { cc: companyCode, l4: l4Code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const nextSeq = Number(maxRes.rows?.[0]?.MAX_SEQ || 0) + 1;
    const newAcCode = `${l4Code}${String(nextSeq).padStart(5, "0")}`;
    const cleanName = (String(params.name || "").trim() || `${params.role} ${newAcCode}`).substring(0, 50);

    await conn.execute(
      `INSERT INTO ${acTable} (COMPANY_CODE, AC_CODE, AC_NAME, L4_CODE, AC_TYPE, AC_ACTIVE, AC_STATUS, CREATE_USER, CREATE_DATE, EDIT_USER, EDIT_DATE, CREATED_BY, UPDATED_BY)
       VALUES (:cc, :ac, :name, :l4, :acType, 'Y', 'A', :usr, SYSDATE, :usr, SYSDATE, :usr, :usr)`,
      { cc: companyCode, ac: newAcCode, name: cleanName, l4: l4Code, acType: l4Type, usr: user },
    );

    if (ownConn) await ownConn.commit();
    return newAcCode;
  } finally {
    if (ownConn) await ownConn.close();
  }
}
