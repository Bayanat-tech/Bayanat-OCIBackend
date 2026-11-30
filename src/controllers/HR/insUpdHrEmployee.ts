import { Request, Response, RequestHandler } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";

const EMPLOYEE_TABLE = "MS_HR_EMPLOYEE";
const EMPLOYEE_TYPE = "HR_EMP_OBJ";

// INSERT -> old proc (generates nothing itself, trigger makes ID + CODE)
const PROC_INSERT = "PROC_INS_UPD_HR_EMPLOYEE";
// UPDATE -> new proc, touches ONLY master-owned columns
const PROC_UPDATE_MASTER = "PROC_UPD_HR_EMPLOYEE_MASTER";

// ---------- helpers ----------
const toDate = (v: any) => (v ? new Date(v) : null);
const toNumber = (v: any) => (v !== undefined && v !== null && v !== "" ? Number(v) : null);

// ---------- FULL OBJECT (columns the master form knows about) ----------
// NOTE: the type attribute is really spelled COMPANY_CDOE / MARRITAL_STATUS in the DB.
const buildEmployeeObject = (e: any): Record<string, any> => ({
  COMPANY_CDOE: e.company_code ?? null,
  EMPLOYER_CODE: e.employer_code ?? null,
  EMPLOYEE_ID: e.employee_id ?? null,
  EMPLOYEE_CODE: e.employee_code ?? null,
  ALTERNATE_ID: e.alternate_id ?? null,
  TITLE: e.title ?? null,
  FIRST_NAME: e.first_name ?? null,
  SECOND_NAME: e.second_name ?? null,
  THIRD_NAME: e.third_name ?? null,
  FOURTH_NAME: e.fourth_name ?? null,
  LAST_NAME: e.last_name ?? null,
  FAMILY_NAME: e.family_name ?? null,
  ALIAS_NAME: e.alias_name ?? null,
  RPT_NAME: e.rpt_name ?? null,
  PPT_NAME: e.ppt_name ?? null,
  PPT_NO: e.ppt_no ?? null,
  PPT_COUNTRY: e.ppt_country ?? null,
  PPT_VALID_FROM: toDate(e.ppt_valid_from),
  PPT_VALID_TO: toDate(e.ppt_valid_to),
  PPT_STATUS: e.ppt_status ?? null,
  DESG_CODE: e.desg_code ?? null,
  LABOUR_DESG_CODE: e.labour_desg_code ?? null,
  POSITION_ID: toNumber(e.position_id),
  SUB_POSITION_ID: toNumber(e.sub_position_id),
  GRADE_CODE: e.grade_code ?? null,
  OT_ELIGIBILITY: e.ot_eligibility ?? null,
  BIRTH_DATE: toDate(e.birth_date),
  BIRTH_PLACE: e.birth_place ?? null,
  GENDER: e.gender ?? null,
  FATHER_NAME: e.father_name ?? null,
  MOTHER_NAME: e.mother_name ?? null,
  MARRITAL_STATUS: e.marrital_status ?? null,
  SPOUSE_NAME: e.spouse_name ?? null,
  NO_OF_CHILDREN: toNumber(e.no_of_children),
  BLOOD_GROUP: e.blood_group ?? null,
  NATIONALITY: e.nationality ?? null,
  RELIGION_CODE: toNumber(e.religion_code),
  CASTE_CODE: toNumber(e.caste_code),
  COUNTRY_CODE: e.country_code ?? null,
  JOIN_DATE: toDate(e.join_date),
  PROBATION_END_DATE: toDate(e.probation_end_date),
  EMP_STATUS: e.emp_status ?? null,
  COMPANY_CODE: e.company_code ?? null,
  DIV_CODE: e.div_code ?? null,
  DEPT_CODE: e.dept_code ?? null,
  SECTION_CODE: e.section_code ?? null,
  USER_ID: e.user_id ?? null,
  USER_DT: toDate(e.user_dt),

  EMP_PHOTO: e.emp_photo ?? null,
  CATEGORY_CODE: e.category_code ?? null,
  PROBATION_CONFIRM_DATE: toDate(e.probation_confirm_date),

  INCLUDE_IN_PAYROLL: e.include_in_payroll ?? null,
  PAYROLL_START_DATE: toDate(e.payroll_start_date),
  PAYMENT_MODE: e.payment_mode ?? null,
  COMPANY_BANK_CODE: e.company_bank_code ?? null,
  SALARY_ACCT_NO: e.salary_acct_no ?? null,
  SALARY_BANK_CODE: e.salary_bank_code ?? null,
  CURRENCY_ID: e.currency_id ?? null,
  EXCH_RATE: toNumber(e.exch_rate),
  EMP_IBAN_NO: e.emp_iban_no ?? null,

  CONTRACT_TYPE: e.contract_type ?? null,
  CONTRACT_START_DATE: toDate(e.contract_start_date),
  CONTRACT_END_DATE: toDate(e.contract_end_date),
  CONTRACT_RENEWABLE: e.contract_renewable ?? null,

  SPONSOR_ID: e.sponsor_id ?? null,
  VISA_TYPE: e.visa_type ?? null,
  VISA_VALID_FROM: toDate(e.visa_valid_from),
  VISA_VALID_TO: toDate(e.visa_valid_to),

  INS_CARD_NO: e.ins_card_no ?? null,
  INS_CARD_ISSUE_DT: toDate(e.ins_card_issue_dt),
  INS_CARD_EXP_DT: toDate(e.ins_card_exp_dt),
  INS_CARD_TYPE: e.ins_card_type ?? null,

  LABOURCARD_NO: e.labourcard_no ?? null,
  PASI_NO: e.pasi_no ?? null,
  LABOURCARD_VALID_FROM: toDate(e.labourcard_valid_from),
  LABOURCARD_VALID_TO: toDate(e.labourcard_valid_to),
  LABOURCARD_STATUS: e.labourcard_status ?? null,

  AIRPORT_CODE: e.airport_code ?? null,
  TICKET_ELIGIBILITY: e.ticket_eligibility ?? null,
  TICKET_DPEND_ADULT: toNumber(e.ticket_dpend_adult),
  TA_NO: toNumber(e.ta_no),
  TC_NO: toNumber(e.tc_no),
  TI_NO: toNumber(e.ti_no),
  TICKET_ELIGIBLE_PERIOD: toNumber(e.ticket_eligible_period),

  UPDATED_AT: new Date(),
  CREATED_AT: new Date(),
});

// ---------- HR_EMP_OBJ attribute list (cached per tenant) ----------
const typeAttrCache = new Map<string, string[]>();
const getTypeAttrs = async (conn: oracledb.Connection, tenantId: string): Promise<string[]> => {
  const hit = typeAttrCache.get(tenantId);
  if (hit) return hit;
  const cls: any = await conn.getDbObjectClass(EMPLOYEE_TYPE);
  const attrs = Object.keys(cls.prototype.attributes);
  typeAttrCache.set(tenantId, attrs);
  return attrs;
};

/** Every attribute of HR_EMP_OBJ must be present; anything we don't have is null. */
const toFullObject = (attrs: string[], built: Record<string, any>): Record<string, any> => {
  const out: Record<string, any> = {};
  for (const attr of attrs) out[attr] = attr in built ? built[attr] : null;
  return out;
};

// ---------- CONTROLLER ----------
export const insUpdHrEmployee: RequestHandler = async (req: Request, res: Response) => {
  let connection: oracledb.Connection | null = null;

  try {
    const { employee } = req.body;

    if (!employee) {
      res.status(400).json({ success: false, message: "Employee object required" });
      return;
    }

    const tenantId = getCurrentTenantId();
    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    const attrs = await getTypeAttrs(connection, tenantId);
    const empObj = toFullObject(attrs, buildEmployeeObject(employee));

    const isUpdate = !!(employee.employee_code || employee.employee_id);

    if (isUpdate) {
      // Only verify the row exists and pick up its real key. The columns themselves are
      // NOT read back any more: the update proc simply never touches the Details-tab columns.
      const existing = await connection.execute(
        `SELECT EMPLOYEE_ID, EMPLOYEE_CODE
           FROM ${EMPLOYEE_TABLE}
          WHERE COMPANY_CODE = :company_code
            AND (EMPLOYEE_CODE = :employee_code OR EMPLOYEE_ID = :employee_id)`,
        {
          company_code: employee.company_code ?? null,
          employee_code: employee.employee_code ?? null,
          employee_id: employee.employee_id ? Number(employee.employee_id) : null,
        },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      const dbRow = (existing.rows as Record<string, any>[] | undefined)?.[0];
      if (!dbRow) {
        throw new Error(`Employee ${employee.employee_code} not found in ${EMPLOYEE_TABLE}`);
      }

      empObj.EMPLOYEE_ID = dbRow.EMPLOYEE_ID;
      empObj.EMPLOYEE_CODE = dbRow.EMPLOYEE_CODE;
      empObj.COMPANY_CODE = employee.company_code ?? empObj.COMPANY_CODE;

      console.log(`[insUpdHrEmployee v2] UPDATE ${empObj.EMPLOYEE_CODE} via ${PROC_UPDATE_MASTER}`);
      await connection.execute(
        `BEGIN ${PROC_UPDATE_MASTER}(:p_emp); END;`,
        { p_emp: { type: EMPLOYEE_TYPE, val: empObj } },
        { autoCommit: false },
      );
    } else {
      console.log(`[insUpdHrEmployee v2] INSERT via ${PROC_INSERT}`);
      await connection.execute(
        `BEGIN ${PROC_INSERT}(:p_emp); END;`,
        { p_emp: { type: EMPLOYEE_TYPE, val: empObj } },
        { autoCommit: false },
      );
    }

    await connection.commit();

    res.json({ success: true, message: "Employee saved successfully" });
  } catch (err: any) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {
        console.error("Rollback error:", e);
      }
    }
    res.status(500).json({ success: false, message: err.message });
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {
        console.error("Close error:", e);
      }
    }
  }
};