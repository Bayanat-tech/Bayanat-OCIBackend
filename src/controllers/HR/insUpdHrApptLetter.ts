import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";

// "YYYY-MM-DD" -> local midnight (avoids the UTC shift); anything else -> new Date(value)
const toDbDate = (v: unknown): Date | null => {
  if (!v) return null;
  const s = String(v).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

const toNum = (v: unknown): number | null =>
  v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null;

const toStr = (v: unknown): string | null =>
  v != null && String(v).trim() !== "" ? String(v) : null;

export const insUpdHrApptLetter = async (
  req: Request,
  res: Response
): Promise<void> => {
  let connection: oracledb.Connection | undefined;

  try {
    // ================= ACCEPT SINGLE OR ARRAY =================
    let lettersIn: any[];

    if (Array.isArray(req.body?.letters)) {
      lettersIn = req.body.letters;
    } else if (req.body?.letter && typeof req.body.letter === "object") {
      lettersIn = [req.body.letter];
    } else if (req.body && typeof req.body === "object" && req.body.company_code) {
      lettersIn = [req.body];
    } else {
      res.status(400).json({
        success: false,
        message: "A letter object (or letters array) is required",
      });
      return;
    }

    if (lettersIn.length === 0) {
      res.status(400).json({
        success: false,
        message: "At least one appointment letter is required",
      });
      return;
    }

    // ================= GUARDRAILS =================
    for (let i = 0; i < lettersIn.length; i++) {
      const l = lettersIn[i];
      if (!l.company_code) {
        res.status(400).json({
          success: false,
          message: `company_code is required (row ${i + 1})`,
        });
        return;
      }
      if (!l.doc_type) {
        res.status(400).json({
          success: false,
          message: `doc_type is required (row ${i + 1})`,
        });
        return;
      }
    }

    const tenantId = getCurrentTenantId();
    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    // ================= MAP TO COLLECTION ROWS =================
    const letterRows = lettersIn.map((l: any) => ({
      EMPLOYEE_CODE: toStr(l.employee_code),
      EMPLOYEE_ID: toStr(l.employee_id),
      COMPANY_CODE: l.company_code,
      DOC_NO: toNum(l.doc_no), // NULL => auto-generate
      DOC_DATE: toDbDate(l.doc_date),
      RPT_NAME: toStr(l.rpt_name),
      DESGNATION: toStr(l.desgnation ?? l.designation),
      DEPT: toStr(l.dept),
      APPOINT_DATE: toDbDate(l.appoint_date),
      PPT_NO: toStr(l.ppt_no),
      REMARKS: toStr(l.remarks),

      EARNING_1: toStr(l.earning_1),
      EARNING_2: toStr(l.earning_2),
      EARNING_3: toStr(l.earning_3),
      EARNING_4: toStr(l.earning_4),
      EARNING_5: toStr(l.earning_5),
      EARNING_6: toStr(l.earning_6),
      EARNING_7: toStr(l.earning_7),

      EARNING_1_AMT: toNum(l.earning_1_amt),
      EARNING_2_AMT: toNum(l.earning_2_amt),
      EARNING_3_AMT: toNum(l.earning_3_amt),
      EARNING_4_AMT: toNum(l.earning_4_amt),
      EARNING_5_AMT: toNum(l.earning_5_amt),
      EARNING_6_AMT: toNum(l.earning_6_amt),
      EARNING_7_AMT: toNum(l.earning_7_amt),

      SIGNATORY_POSITION: toStr(l.signatory_position),
      SIGNATORY_NAME: toStr(l.signatory_name),
      DOC_TYPE: l.doc_type,
      USER_ID: toStr(l.user_id),
      USER_DT: toDbDate(l.user_dt) ?? new Date(),
    }));

    // ================= CALL PROCEDURE =================
    await connection.execute(
      `BEGIN
         PROC_INS_UPD_HR_APPT_LETTER(:p_letters);
       END;`,
      {
        p_letters: { type: "HR_APPT_LETTER_TAB", val: letterRows },
      },
      { autoCommit: false }
    );

    await connection.commit();

    res.json({
      success: true,
      message: `${letterRows.length} appointment letter(s) saved successfully`,
      count: letterRows.length,
    });
  } catch (err: any) {
    console.error("Oracle Error:", err);
    if (connection) await connection.rollback();
    res.status(500).json({
      success: false,
      message: "Transaction failed",
      details: err?.message || "Unknown error",
    });
  } finally {
    if (connection) await connection.close();
  }
};