import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";

type Connection = oracledb.Connection;

export const frtJobDocList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const result = await connection.execute(
      `BEGIN PROC_FRT_JOB_DOC_LIST(:p_company_code, :p_prin_code, :p_job_no, :p_result); END;`,
      {
        p_company_code: bodyValue(req, "company_code"),
        p_prin_code:    bodyValue(req, "prin_code"),
        p_job_no:       bodyValue(req, "job_no"),
        p_result:       { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const rows = await rowsFromCursor((result.outBinds as any).p_result);
    const normalized = (rows as any[]).map((r) => ({
      ...r,
      DOC_DESC: r.DOC_DESC || r.DOCUMENT_TYPE || "",
    }));
    res.json({ success: true, data: normalized, totalCount: normalized.length });
  });
};
export const frtJobDocInit = actionProc("PROC_FRT_JOB_DOC_INIT", ["p_company_code", "p_prin_code", "p_job_no", "p_user_id"], "Job documents initialized");
export const frtJobDocDelete = actionProc("PROC_FRT_JOB_DOC_DELETE", ["p_company_code", "p_prin_code", "p_job_no", "p_doc_nr"], "Job document deleted");

export const frtJobDocSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    // Accept docs from req.body.docs OR req.body.lines (common frontend naming)
    const rawDocs = req.body.docs ?? req.body.lines ?? req.body.data;
    const docs = Array.isArray(rawDocs) ? rawDocs : [];

    if (docs.length === 0) {
      res.status(400).json({ success: false, message: "No document rows provided. Send docs as an array in req.body.docs" });
      return;
    }

    await connection.execute(
      `BEGIN PROC_FRT_JOB_DOC_SAVE(:p_company_code, :p_prin_code, :p_job_no, :p_user_id, :p_docs); END;`,
      {
        p_company_code: bodyValue(req, "company_code"),
        p_prin_code:    bodyValue(req, "prin_code"),
        p_job_no:       bodyValue(req, "job_no"),
        p_user_id:      bodyValue(req, "user_id"),
        // FRT_JOB_DOC_OBJ has exactly 12 attributes — no PK fields.
        // company_code/prin_code/job_no/user_id are passed as scalar params above.
        p_docs: { type: "FRT_JOB_DOC_TAB", val: docs.map(toDocObject) },
      },
      { autoCommit: true }
    );

    // Persist DOC_DESC / DOCUMENT_TYPE and auto-upsert custom documents into MS_DOCUMENTS
    // so Init from Master on future jobs includes newly added documents + descriptions
    const comp = bodyValue(req, "company_code");
    const prin = bodyValue(req, "prin_code");
    const job = bodyValue(req, "job_no");
    const userId = bodyValue(req, "user_id") || "SYSTEM";
    let jobType = "IMP";
    let transportMode = "S";
    if (comp && prin && job) {
      try {
        const jobMeta = await connection.execute(
          `SELECT NVL(JOB_TYPE, 'IMP') AS JOB_TYPE, NVL(TRANSPORT_MODE, 'S') AS TRANSPORT_MODE
             FROM TI_JOB
            WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job AND ROWNUM = 1`,
          { comp, prin, job },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const jm = (jobMeta.rows as any[])?.[0];
        if (jm) {
          jobType = String(jm.JOB_TYPE || "IMP").trim();
          transportMode = String(jm.TRANSPORT_MODE || "S").trim();
        }
      } catch {
        // Non-blocking fallback
      }
    }

    for (const d of docs) {
      const dNr = stringValue(d.doc_nr ?? d.DOC_NR)?.slice(0, 5);
      const dDesc = stringValue(d.doc_desc ?? d.DOC_DESC ?? d.document_type ?? d.DOCUMENT_TYPE)?.slice(0, 100);
      const dMand = stringValue(d.mandatory ?? d.MANDATORY) === "Y" ? "Y" : "N";
      if (comp && prin && job && dNr && dDesc) {
        await connection.execute(
          `UPDATE TF_JOB_DOCUMENTS
              SET DOCUMENT_TYPE = NVL(DOCUMENT_TYPE, SUBSTR(:doc_desc, 1, 50))
            WHERE COMPANY_CODE = :comp AND PRIN_CODE = :prin AND JOB_NO = :job AND TRIM(DOC_NR) = TRIM(:dnr)`,
          { doc_desc: dDesc, comp, prin, job, dnr: dNr },
          { autoCommit: true }
        ).catch(() => {});

        await connection.execute(
          `MERGE INTO MS_DOCUMENTS m
           USING (SELECT TRIM(:dnr) AS DOC_NR FROM DUAL) src
              ON (TRIM(UPPER(m.DOC_NR)) = TRIM(UPPER(src.DOC_NR)))
            WHEN MATCHED THEN
              UPDATE SET m.DOC_DESC = NVL(:doc_desc, m.DOC_DESC)
            WHEN NOT MATCHED THEN
              INSERT (DOC_NR, DOC_DESC, JOB_TYPE, TRANSPORT_MODE, MANDATORY, USER_DT, USER_ID)
              VALUES (TRIM(:dnr), :doc_desc, :job_type, :t_mode, :mand, SYSDATE, :usr)`,
          {
            dnr: dNr,
            doc_desc: dDesc,
            job_type: jobType,
            t_mode: transportMode,
            mand: dMand,
            usr: userId,
          },
          { autoCommit: true }
        ).catch((err) => {
          console.warn("[frtJobDocSave] MS_DOCUMENTS merge warning:", err?.message || err);
        });
      }
    }

    res.json({ success: true, message: "Job documents saved successfully" });
  });
};

export const frtJobInstructionCodeList = codeListProc("PROC_FRT_JOB_INSTRUCTION_CODE_LIST");
export const frtJobInstructionList = listProc("PROC_FRT_JOB_INSTRUCTION_LIST", "p_result");
export const frtJobInstructionInit = actionProc("PROC_FRT_JOB_INSTRUCTION_INIT", ["p_company_code", "p_prin_code", "p_job_no", "p_user_id", "p_op_type", "p_op_mode"], "Job instructions initialized");
export const frtJobInstructionDelete = actionProc("PROC_FRT_JOB_INSTRUCTION_DELETE", ["p_company_code", "p_prin_code", "p_job_no", "p_op_code"], "Job instruction deleted");

export const frtJobInstructionSave = async (req: Request, res: Response): Promise<void> => {
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const invalidLineIndex = lines.findIndex((line: Record<string, unknown>) => numberValue(line.op_code ?? line.OP_CODE) === null);
  if (invalidLineIndex >= 0) {
    res.status(400).json({
      success: false,
      message: `Instruction code is required on line ${invalidLineIndex + 1}`,
      details: "Select an instruction from the instruction master before saving.",
    });
    return;
  }
  await saveLines(res, req, "PROC_FRT_JOB_INSTRUCTION_SAVE", "FRT_JOB_INSTRUCTION_TAB", "p_lines", lines.map(toInstructionObject), "Job instructions saved successfully");
};

export const frtJobAlertCodeList = codeListProc("PROC_FRT_JOB_ALERT_CODE_LIST");
export const frtJobAlertList = listProc("PROC_FRT_JOB_ALERT_LIST", "p_result");
export const frtJobAlertInit = actionProc("PROC_FRT_JOB_ALERT_INIT", ["p_company_code", "p_prin_code", "p_job_no", "p_user_id", "p_op_type", "p_op_mode"], "Job alerts initialized");
export const frtJobAlertDelete = actionProc("PROC_FRT_JOB_ALERT_DELETE", ["p_company_code", "p_prin_code", "p_job_no", "p_op_code"], "Job alert deleted");

export const frtJobAlertSave = async (req: Request, res: Response): Promise<void> => {
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const reqOpType = stringValue(bodyValue(req, "op_type")) || "IMP";
  let maxCode = 100;
  lines.forEach((l: any) => {
    const c = numberValue(l.op_code ?? l.OP_CODE);
    if (c && c > maxCode) maxCode = c;
  });

  const alertObjects = lines.map((l: any, idx: number) => {
    let opCode = numberValue(l.op_code ?? l.OP_CODE);
    if (!opCode) {
      maxCode++;
      opCode = maxCode;
    }
    const opType = stringValue(l.op_type ?? l.OP_TYPE) || reqOpType;
    return {
      OP_CODE: opCode,
      OP_DATE: toDate(l.op_date ?? l.OP_DATE) || new Date(),
      REMARKS: stringValue(l.remarks ?? l.REMARKS ?? l.op_remarks ?? l.OP_REMARKS)?.slice(0, 40) ?? null,
      OP_TYPE: opType.slice(0, 3),
      OP_COUNT: numberValue(l.op_count ?? l.OP_COUNT) ?? 1,
      OP_YESNO: yesNoValue(l.op_yesno ?? l.OP_YESNO)?.slice(0, 5) ?? "Y",
    };
  });

  await saveLines(res, req, "PROC_FRT_JOB_ALERT_SAVE", "FRT_JOB_ALERT_TAB", "p_lines", alertObjects, "Job alerts saved successfully");
};

export const frtJobDepositList = listProc("PROC_FRT_JOB_DEPOSIT_LIST", "p_result");
export const frtJobDepositDelete = actionProc("PROC_FRT_JOB_DEPOSIT_DELETE", ["p_company_code", "p_prin_code", "p_job_no", "p_sr_no"], "Job deposit deleted");

export const frtJobDepositSave = async (req: Request, res: Response): Promise<void> => {
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  await saveLines(res, req, "PROC_FRT_JOB_DEPOSIT_SAVE", "FRT_JOB_DEPOSIT_TAB", "p_lines", lines.map(toDepositObject), "Job deposits saved successfully");
};

function listProc(procName: string, outName: string) {
  return async (req: Request, res: Response): Promise<void> => {
    await withConnection(res, async (connection) => {
      const result = await connection.execute(
        `BEGIN ${procName}(:p_company_code, :p_prin_code, :p_job_no, :${outName}); END;`,
        {
          p_company_code: bodyValue(req, "company_code"),
          p_prin_code: bodyValue(req, "prin_code"),
          p_job_no: bodyValue(req, "job_no"),
          [outName]: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const rows = await rowsFromCursor((result.outBinds as any)[outName]);
      res.json({ success: true, data: rows, totalCount: rows.length });
    });
  };
}

function codeListProc(procName: string) {
  return async (req: Request, res: Response): Promise<void> => {
    await withConnection(res, async (connection) => {
      const result = await connection.execute(
        `BEGIN ${procName}(:p_company_code, :p_op_type, :p_op_mode, :p_result); END;`,
        {
          p_company_code: bodyValue(req, "company_code"),
          p_op_type: bodyValue(req, "op_type"),
          p_op_mode: bodyValue(req, "op_mode"),
          p_result: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const rows = await rowsFromCursor((result.outBinds as any).p_result);
      res.json({ success: true, data: rows, totalCount: rows.length });
    });
  };
}

function actionProc(procName: string, bindNames: string[], message: string) {
  return async (req: Request, res: Response): Promise<void> => {
    await withConnection(res, async (connection) => {
      const placeholders = bindNames.map((name) => `:${name}`).join(", ");
      await connection.execute(
        `BEGIN ${procName}(${placeholders}); END;`,
        Object.fromEntries(bindNames.map((name) => [name, bindActionValue(req, name)])),
        { autoCommit: true }
      );
      res.json({ success: true, message });
    });
  };
}

async function saveLines(res: Response, req: Request, procName: string, typeName: string, collectionBindName: string, lines: Record<string, unknown>[], message: string) {
  await withConnection(res, async (connection) => {
    await connection.execute(
      `BEGIN ${procName}(:p_company_code, :p_prin_code, :p_job_no, :p_user_id, :${collectionBindName}); END;`,
      {
        p_company_code: bodyValue(req, "company_code"),
        p_prin_code: bodyValue(req, "prin_code"),
        p_job_no: bodyValue(req, "job_no"),
        p_user_id: bodyValue(req, "user_id"),
        [collectionBindName]: { type: typeName, val: lines },
      },
      { autoCommit: true }
    );
    res.json({ success: true, message });
  });
}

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
    console.error("Freight job follow-up procedure error:", error);
    res.status(500).json({ success: false, message: "Failed to execute Freight job follow-up procedure", details: error?.message || "Unknown error" });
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

function bindActionValue(req: Request, bindName: string) {
  const key = bindName.replace(/^p_/, "");
  if (key.includes("date")) return toDate(bodyValue(req, key));
  if (key === "op_code" || key === "sr_no") return numberValue(bodyValue(req, key));
  if (key === "doc_nr") {
    const raw = stringValue(bodyValue(req, key));
    if (!raw) return null;
    return /^\d+$/.test(raw) ? raw.padStart(5, "0") : raw;
  }
  return bodyValue(req, key);
}

function bodyValue(req: Request, key: string) {
  return req.body[key] ?? req.body[key.toUpperCase()] ?? null;
}

// Exactly matches FRT_JOB_DOC_OBJ — 12 attributes confirmed in DB.
// The SP receives company_code / prin_code / job_no / user_id as scalar params
// and uses SYSDATE internally — do NOT add those to this object type.
function toDocObject(row: Record<string, unknown>) {
  return {
    DOC_NR: stringValue(row.doc_nr ?? row.DOC_NR)?.slice(0, 5) ?? null,
    COLLECTED: stringValue(row.collected ?? row.COLLECTED, "N")?.slice(0, 1) ?? "N",
    MANDATORY: stringValue(row.mandatory ?? row.MANDATORY, "N")?.slice(0, 1) ?? "N",
    DOC_PATH: stringValue(row.doc_path ?? row.DOC_PATH)?.slice(0, 250) ?? null,
    DOC_RECEIVED_DT: toDate(row.doc_received_dt ?? row.DOC_RECEIVED_DT),
    DOC_RECEIVED_BY: stringValue(row.doc_received_by ?? row.DOC_RECEIVED_BY)?.slice(0, 50) ?? null,
    DOC_RECEIVED_MODE: stringValue(row.doc_received_mode ?? row.DOC_RECEIVED_MODE)?.slice(0, 50) ?? null,
    REMARKS: stringValue(row.remarks ?? row.REMARKS)?.slice(0, 250) ?? null,
    DOC_SEND_DT: toDate(row.doc_send_dt ?? row.DOC_SEND_DT),
    DOC_SEND_BY: stringValue(row.doc_send_by ?? row.DOC_SEND_BY)?.slice(0, 50) ?? null,
    DOC_SEND_MODE: stringValue(row.doc_send_mode ?? row.DOC_SEND_MODE)?.slice(0, 50) ?? null,
    DOCUMENT_TYPE: stringValue(row.document_type ?? row.DOCUMENT_TYPE)?.slice(0, 50) ?? null,
  };
}

function toInstructionObject(row: Record<string, unknown>) {
  return {
    OP_CODE: numberValue(row.op_code ?? row.OP_CODE),
    OP_ASSIGNED: stringValue(row.op_assigned ?? row.OP_ASSIGNED)?.slice(0, 10) ?? null,
    OP_DATE: toDate(row.op_date ?? row.OP_DATE),
    OP_REMARKS: stringValue(row.op_remarks ?? row.OP_REMARKS)?.slice(0, 100) ?? null,
    END_DATE: toDate(row.end_date ?? row.END_DATE),
    END_REMARKS: stringValue(row.end_remarks ?? row.END_REMARKS)?.slice(0, 100) ?? null,
  };
}

function toAlertObject(row: Record<string, unknown>) {
  return {
    OP_CODE: numberValue(row.op_code ?? row.OP_CODE),
    OP_DATE: toDate(row.op_date ?? row.OP_DATE),
    REMARKS: stringValue(row.remarks ?? row.REMARKS ?? row.op_remarks ?? row.OP_REMARKS)?.slice(0, 40) ?? null,
    OP_TYPE: stringValue(row.op_type ?? row.OP_TYPE)?.slice(0, 3) ?? null,
    OP_COUNT: numberValue(row.op_count ?? row.OP_COUNT),
    OP_YESNO: yesNoValue(row.op_yesno ?? row.OP_YESNO)?.slice(0, 5) ?? null,
  };
}

function yesNoValue(input: unknown) {
  const value = stringValue(input)?.toUpperCase();
  if (value === "YES" || value === "Y") return "Y";
  if (value === "NO" || value === "N") return "N";
  return value;
}

function toDepositObject(row: Record<string, unknown>) {
  return {
    SR_NO: numberValue(row.sr_no ?? row.SR_NO),
    INV_NO: numberValue(row.inv_no ?? row.INV_NO),
    JOB_TYPE: stringValue(row.job_type ?? row.JOB_TYPE)?.slice(0, 3) ?? null,
    EXIT_BILL1: stringValue(row.exit_bill1 ?? row.EXIT_BILL1)?.slice(0, 20) ?? null,
    EXIT_BILL2: stringValue(row.exit_bill2 ?? row.EXIT_BILL2)?.slice(0, 20) ?? null,
    TXN_TYPE: stringValue(row.txn_type ?? row.TXN_TYPE, "JOB")?.slice(0, 3) ?? "JOB",
    AMOUNT: numberValue(row.amount ?? row.AMOUNT),
    DEPOSIT_DATE: toDate(row.deposit_date ?? row.DEPOSIT_DATE),
    DEPOSIT_EXPIRY_DATE: toDate(row.deposit_expiry_date ?? row.DEPOSIT_EXPIRY_DATE),
    SIGN_INDICATOR: numberValue(row.sign_indicator ?? row.SIGN_INDICATOR, 1),
    CURRENCY: stringValue(row.currency ?? row.CURRENCY)?.slice(0, 3) ?? null,
    STATUS: stringValue(row.status ?? row.STATUS, "D")?.slice(0, 1) ?? "D",
    BE_NO: stringValue(row.be_no ?? row.BE_NO)?.slice(0, 25) ?? null,
    CLAIM_REF_NO: stringValue(row.claim_ref_no ?? row.CLAIM_REF_NO)?.slice(0, 25) ?? null,
    SUPP_CODE: stringValue(row.supp_code ?? row.SUPP_CODE)?.slice(0, 10) ?? null,
    CUST_CODE: stringValue(row.cust_code ?? row.CUST_CODE)?.slice(0, 10) ?? null,
    INV_REF: stringValue(row.inv_ref ?? row.INV_REF)?.slice(0, 100) ?? null,
    COLLECTED_DATE: toDate(row.collected_date ?? row.COLLECTED_DATE),
    DEPOSIT_REMARKS: stringValue(row.deposit_remarks ?? row.DEPOSIT_REMARKS)?.slice(0, 250) ?? null,
    DEMURAGE_AMOUNT: numberValue(row.demurage_amount ?? row.DEMURAGE_AMOUNT),
    DEPOSIT_TYPE: stringValue(row.deposit_type ?? row.DEPOSIT_TYPE, "CNTRLNR")?.slice(0, 10) ?? "CNTRLNR",
  };
}

function stringValue(input: unknown, fallback: string | null = null) {
  if (input === undefined || input === null) return fallback;
  const text = String(input).trim();
  return text ? text : fallback;
}

function numberValue(input: unknown, fallback: number | null = null) {
  const text = stringValue(input);
  if (text === null) return fallback;
  const number = Number(text);
  return Number.isFinite(number) ? number : fallback;
}

function toDate(input: unknown) {
  if (!input) return null;
  if (input instanceof Date) return input;
  const date = new Date(String(input));
  return Number.isNaN(date.getTime()) ? null : date;
}
