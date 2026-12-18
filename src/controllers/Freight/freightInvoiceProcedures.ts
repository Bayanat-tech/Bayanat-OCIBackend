import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";

type Connection = oracledb.Connection;

export const frtInvoiceList = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    let rows: any[] = [];
    try {
      const result = await runFreightInvoiceProcedure(connection, req, "LIST");
      rows = await rowsFromCursor((result.outBinds as any).p_result);
    } catch (procErr) {
      console.warn("runFreightInvoiceProcedure failed, falling back to direct SQL:", procErr);
    }

    if (!rows || rows.length === 0) {
      const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE, "BSG");
      const search = value(req.body.search ?? req.body.SEARCH);
      let sql = `
        SELECT h.company_code,
               h.invoice_no,
               h.invoice_date,
               h.from_date,
               h.to_date,
               h.job_no,
               h.prin_code,
               p.prin_name,
               h.cust_code,
               h.inv_amount,
               h.curr_code,
               NVL(h.inv_status, 'Confirmed') inv_status,
               COUNT(DISTINCT NVL(d.job_no, h.job_no)) job_count,
               COUNT(d.srno) line_count,
               MAX(h.user_dt) user_dt
          FROM tn_invoice h
          LEFT JOIN ms_principal p
            ON p.company_code = h.company_code
           AND p.prin_code = h.prin_code
          LEFT JOIN tn_invoice_det d
            ON d.company_code = h.company_code
           AND (d.invoice_no = h.invoice_no OR d.consolidated_invno = h.invoice_no)
         WHERE h.company_code = :company_code
      `;
      const binds: any = { company_code: companyCode };
      if (search) {
        sql += ` AND (UPPER(h.invoice_no || ' ' || NVL(h.invno_prefixed, '') || ' ' || NVL(h.prin_code, '') || ' ' || NVL(p.prin_name, '')) LIKE :search)`;
        binds.search = `%${search.toUpperCase()}%`;
      }
      sql += `
         GROUP BY h.company_code, h.invoice_no, h.invoice_date, h.from_date, h.to_date,
                  h.job_no, h.prin_code, p.prin_name, h.cust_code, h.inv_amount,
                  h.curr_code, h.inv_status
         ORDER BY NVL(h.invoice_date, MAX(h.user_dt)) DESC NULLS LAST, h.invoice_no DESC
      `;
      const directRes = await connection.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      rows = (directRes.rows as any[]) || [];
    }

    res.json({ success: true, data: rows, totalCount: rows.length });
  });
};

export const frtInvoiceJobSelection = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const result = await runFreightInvoiceQuery(connection, req, "JOB_SELECTION");
    const rows = await addFreightTaxAmounts(
      connection,
      await rowsFromCursor((result.outBinds as any).p_result),
      value(req.body.company_code ?? req.body.COMPANY_CODE)
    );
    const requestedInvoiceNo = value(req.body.invoice_no ?? req.body.INVOICE_NO);
    const seen = new Set<string>();
    const eligibleRows = rows.filter((row: any) => {
      const consolidatedInvoiceNo = value(row.CONSOLIDATED_INVNO ?? row.consolidated_invno);
      if (consolidatedInvoiceNo && consolidatedInvoiceNo !== requestedInvoiceNo) return false;

      const key = [
        value(row.COMPANY_CODE ?? row.company_code),
        value(row.INVOICE_NO ?? row.invoice_no),
        value(row.PRIN_CODE ?? row.prin_code),
        value(row.JOB_NO ?? row.job_no),
        value(row.SRNO ?? row.srno),
        value(row.ACT_CODE ?? row.act_code),
      ].join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    res.json({ success: true, data: eligibleRows, totalCount: eligibleRows.length });
  });
};

export const frtInvoiceGet = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const result = await runFreightInvoiceQuery(connection, req, "GET");
    const outBinds = result.outBinds as any;
    const headerRows = await rowsFromCursor(outBinds.p_header);
    const details = await rowsFromCursor(outBinds.p_details);
    const jobSelection = await addFreightTaxAmounts(
      connection,
      await rowsFromCursor(outBinds.p_jobs),
      value(req.body.company_code ?? req.body.COMPANY_CODE)
    );
    res.json({
      success: true,
      data: {
        header: headerRows[0] || null,
        details,
        jobSelection,
      },
    });
  });
};

async function addFreightTaxAmounts(connection: Connection, rows: any[], companyCode: string | null) {
  if (!rows.length || !companyCode) return rows;

  const taxResult = await connection.execute(
    `SELECT d.invoice_no, d.prin_code, d.job_no, d.srno, d.act_code,
            NVL(d.tx_compnt_amt_1, 0) tx_compnt_amt_1,
            NVL(d.tx_compnt_amt_2, 0) tx_compnt_amt_2,
            NVL(d.tx_compnt_amt_3, 0) tx_compnt_amt_3,
            NVL(d.tx_compnt_amt_4, 0) tx_compnt_amt_4
       FROM TN_INVOICE_DET d
      WHERE d.company_code = :company_code
        AND NVL(d.flag_freight, 'N') = 'Y'`,
    { company_code: companyCode },
    { outFormat: oracledb.OUT_FORMAT_OBJECT }
  );

  const taxes = new Map<string, any>();
  for (const taxRow of (taxResult.rows || []) as any[]) {
    taxes.set(invoiceLineKey(taxRow), taxRow);
  }

  return rows.map((row) => {
    const tax = taxes.get(invoiceLineKey(row)) || {};
    const taxAmount = [1, 2, 3, 4].reduce(
      (sum, component) => sum + numberValue(tax[`TX_COMPNT_AMT_${component}`]),
      0
    );
    const bill = numberValue(row.BILL ?? row.bill);
    return { ...row, ...tax, TAX_AMOUNT: taxAmount, TOTAL_WITH_TAX: bill + taxAmount };
  });
}

function invoiceLineKey(row: any) {
  return [
    value(row.INVOICE_NO ?? row.invoice_no),
    value(row.PRIN_CODE ?? row.prin_code),
    value(row.JOB_NO ?? row.job_no),
    numberValue(row.SRNO ?? row.srno),
    value(row.ACT_CODE ?? row.act_code),
  ].join("|");
}

export const frtInvoiceSave = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const result = await runFreightInvoiceSave(connection, req);
    const invoiceNo = String((result.outBinds as any).p_invoice_no || "");
    const requestedStatus = value(req.body.invoiceHeader?.[0]?.inv_status ?? req.body.invoiceHeader?.[0]?.INV_STATUS);
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE ?? req.body.invoiceHeader?.[0]?.company_code ?? req.body.invoiceHeader?.[0]?.COMPANY_CODE);
    const hdr = req.body.invoiceHeader?.[0] || {};
    const currCode = value(hdr.curr_code ?? hdr.CURR_CODE, "OMR");
    let exRate = numberValue(hdr.ex_rate ?? hdr.EX_RATE);

    if (invoiceNo && companyCode) {
      if (!exRate || exRate <= 0) {
        if (currCode === "OMR") {
          exRate = 1;
        } else {
          try {
            const curRes = await connection.execute(
              `SELECT ex_rate FROM MS_CURRENCY WHERE curr_code = :curr AND (company_code = :comp OR :comp IS NULL) AND ROWNUM = 1`,
              { curr: currCode, comp: companyCode },
              { outFormat: (await import("oracledb")).OUT_FORMAT_OBJECT }
            );
            if (curRes.rows && curRes.rows.length > 0) {
              exRate = Number((curRes.rows[0] as any).EX_RATE || (curRes.rows[0] as any).ex_rate || 0);
            }
          } catch (_) {}
        }
      }
      if (!exRate || exRate <= 0) exRate = currCode === "OMR" ? 1 : 1;

      const remarks = value(req.body.invoiceHeader?.[0]?.remarks ?? req.body.invoiceHeader?.[0]?.REMARKS);
      try {
        await connection.execute(
          `UPDATE TN_INVOICE 
              SET curr_code = :curr_code, 
                  ex_rate = :ex_rate,
                  remarks = COALESCE(:remarks, remarks),
                  onl_remrks = COALESCE(:remarks, onl_remrks)
            WHERE company_code = :company_code 
              AND (invoice_no = :invoice_no OR invno_prefixed = :invoice_no)`,
          { curr_code: currCode, ex_rate: exRate, remarks, company_code: companyCode, invoice_no: invoiceNo },
          { autoCommit: true }
        );
      } catch (updErr) {
        console.warn("Could not sync curr_code / ex_rate to TN_INVOICE:", updErr);
      }

      try {
        await connection.execute(
          `UPDATE TN_INVOICE_CONSOLE 
              SET curr_code = :curr_code, 
                  ex_rate = :ex_rate,
                  remarks = COALESCE(:remarks, remarks)
            WHERE company_code = :company_code 
              AND invoice_no = :invoice_no`,
          { curr_code: currCode, ex_rate: exRate, remarks, company_code: companyCode, invoice_no: invoiceNo },
          { autoCommit: true }
        );
        await connection.execute(
          `UPDATE TN_INVOICE_DET_CONSOLE 
              SET curr_code = :curr_code, 
                  ex_rate = :ex_rate,
                  bill_curr_code = :curr_code,
                  bill_ex_rate = :ex_rate 
            WHERE company_code = :company_code 
              AND invoice_no = :invoice_no`,
          { curr_code: currCode, ex_rate: exRate, company_code: companyCode, invoice_no: invoiceNo },
          { autoCommit: true }
        );
      } catch (updConsoleErr) {
        console.warn("Could not sync curr_code / ex_rate to TN_INVOICE_CONSOLE:", updConsoleErr);
      }

      if (requestedStatus === "C") {
        await connection.execute(
          `UPDATE TN_INVOICE_CONSOLE SET INV_STATUS = 'C' WHERE COMPANY_CODE = :company_code AND INVOICE_NO = :invoice_no`,
          { company_code: companyCode, invoice_no: invoiceNo },
          { autoCommit: true }
        );
      }
    }
    res.json({
      success: true,
      message: requestedStatus === "C" ? `Freight invoice ${invoiceNo} confirmed successfully` : "Freight invoice saved successfully",
      data: { invoice_no: invoiceNo, inv_status: requestedStatus === "C" ? "C" : "N" },
    });
  });
};

export const frtInvoiceConfirm = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = value(req.body.company_code ?? req.body.COMPANY_CODE);
    const invoiceNo = value(req.body.invoice_no ?? req.body.INVOICE_NO);

    if (!companyCode || !invoiceNo) {
      res.status(400).json({ success: false, message: "Company code and Invoice number are required" });
      return;
    }

    const checkResult = await connection.execute(
      `SELECT INV_STATUS 
         FROM TN_INVOICE_CONSOLE 
        WHERE COMPANY_CODE = :company_code 
          AND INVOICE_NO = :invoice_no`,
      { company_code: companyCode, invoice_no: invoiceNo },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    let invoiceRow = (checkResult.rows as any[])?.[0];
    if (!invoiceRow) {
      const fallbackResult = await connection.execute(
        `SELECT INV_STATUS 
           FROM TN_INVOICE 
          WHERE COMPANY_CODE = :company_code 
            AND INVOICE_NO = :invoice_no`,
        { company_code: companyCode, invoice_no: invoiceNo },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      invoiceRow = (fallbackResult.rows as any[])?.[0];
    }
    if (!invoiceRow) {
      res.status(404).json({ success: false, message: `Invoice ${invoiceNo} not found.` });
      return;
    }

    if (invoiceRow.INV_STATUS === 'C' || invoiceRow.INV_STATUS === 'CONFIRMED') {
      res.status(400).json({ success: false, message: `Invoice ${invoiceNo} is already confirmed.` });
      return;
    }

    await connection.execute(
      `UPDATE TN_INVOICE_CONSOLE
          SET INV_STATUS = 'C'
        WHERE COMPANY_CODE = :company_code
          AND INVOICE_NO = :invoice_no`,
      { company_code: companyCode, invoice_no: invoiceNo },
      { autoCommit: true }
    );

    // Also update TN_INVOICE if a corresponding record exists
    try {
      await connection.execute(
        `UPDATE TN_INVOICE
            SET INV_STATUS = 'C'
          WHERE COMPANY_CODE = :company_code
            AND INVOICE_NO = :invoice_no`,
        { company_code: companyCode, invoice_no: invoiceNo },
        { autoCommit: true }
      );
    } catch {
      // Non-fatal if TN_INVOICE has no row or different structure
    }

    res.json({
      success: true,
      message: `Invoice ${invoiceNo} confirmed successfully`,
      data: { invoice_no: invoiceNo, inv_status: "C" },
    });
  });
};

async function runFreightInvoiceQuery(connection: Connection, req: Request, action: "GET" | "JOB_SELECTION") {
  return connection.execute(
    `BEGIN PROC_FRT_INVOICE_QUERY(
       :p_action, :p_company_code, :p_invoice_no, :p_prin_code,
       :p_job_no, :p_from_date, :p_to_date, :p_search,
       :p_result, :p_header, :p_details, :p_jobs
     ); END;`,
    {
      p_action: action,
      p_company_code: value(req.body.company_code ?? req.body.COMPANY_CODE),
      p_invoice_no: value(req.body.invoice_no ?? req.body.INVOICE_NO),
      p_prin_code: value(req.body.prin_code ?? req.body.PRIN_CODE),
      p_job_no: value(req.body.job_no ?? req.body.JOB_NO),
      p_from_date: toDate(req.body.from_date ?? req.body.FROM_DATE),
      p_to_date: toDate(req.body.to_date ?? req.body.TO_DATE),
      p_search: value(req.body.search ?? req.body.SEARCH),
      p_result: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_header: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_details: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_jobs: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
    },
    { outFormat: oracledb.OUT_FORMAT_OBJECT }
  );
}

async function runFreightInvoiceSave(connection: Connection, req: Request) {
  const headerRows = buildHeaderRows(req);
  const detailRows = buildDetailRows(req, headerRows);
  const jobRows = buildJobRows(req, headerRows);
  await validateFreightInvoiceSave(connection, headerRows, jobRows);
  return connection.execute(
    `BEGIN PROC_FRT_INVOICE_SAVE(
       :p_company_code, :p_user_id, :p_invoice_hdr,
       :p_invoice_dtl, :p_job_sel, :p_invoice_no
     ); END;`,
    {
      p_company_code: value(req.body.company_code ?? req.body.COMPANY_CODE ?? headerRows[0]?.COMPANY_CODE),
      p_user_id: value(req.body.user_id ?? req.body.USER_ID ?? headerRows[0]?.USER_ID)?.substring(0, 10) ?? null,
      p_invoice_hdr: { type: "T_INVOICE_TAB", val: headerRows },
      p_invoice_dtl: { type: "T_INVOICE_DTL_TAB", val: detailRows },
      p_job_sel: { type: "P_INVOICE_JOB_SELECTION_TAB", val: jobRows },
      p_invoice_no: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
    },
    { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: true }
  );
}

async function validateFreightInvoiceSave(
  connection: Connection,
  headerRows: Record<string, any>[],
  jobRows: Record<string, any>[]
) {
  const header = headerRows[0];
  const selected = jobRows.filter((row) => value(row.SELECTED, "N")?.toUpperCase() === "Y");
  if (!header) throw new Error("Freight invoice header is required.");
  if (!selected.length) throw new Error("Select at least one freight activity.");

  for (const row of selected) {
    if (value(row.PRIN_CODE) !== value(header.PRIN_CODE)) {
      throw new Error("One freight invoice can contain one principal only.");
    }

    const jobResult = await connection.execute(
      `SELECT j.confirm_date,
              NVL(j.canceled, 'N') canceled,
              NVL(j.job_lock, 'N') job_lock,
              NVL(j.ind_freight, 'N') ind_freight,
              NVL((SELECT MAX(v.last_inv_date)
                     FROM VW_PRINWISE_LASTINVDATE v
                    WHERE v.company_code = j.company_code
                      AND v.prin_code = j.prin_code), DATE '1900-01-01') last_inv_date
         FROM TI_JOB j
        WHERE j.company_code = :company_code
          AND j.prin_code = :prin_code
          AND j.job_no = :job_no`,
      {
        company_code: value(row.COMPANY_CODE ?? header.COMPANY_CODE),
        prin_code: value(row.PRIN_CODE),
        job_no: value(row.JOB_NO),
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const job = (jobResult.rows as any[])?.[0];
    if (!job || job.IND_FREIGHT !== "Y") throw new Error(`Not a Freight job: ${row.JOB_NO}`);
    if (job.CANCELED === "Y") throw new Error(`Cancelled job cannot be invoiced: ${row.JOB_NO}`);
    if (job.JOB_LOCK === "Y") throw new Error(`Job is locked by Finance: ${row.JOB_NO}`);
    if (!job.CONFIRM_DATE) throw new Error(`Job must be confirmed before invoicing: ${row.JOB_NO}`);
    if (new Date(job.CONFIRM_DATE).getTime() <= new Date(job.LAST_INV_DATE).getTime()) {
      throw new Error(`Job confirmation date is in a closed invoice period: ${row.JOB_NO}`);
    }

    const activityResult = await connection.execute(
      `SELECT COUNT(*) available_count
         FROM TN_INVOICE_DET d
        WHERE d.company_code = :company_code
          AND d.prin_code = :prin_code
          AND d.invoice_no = :source_invoice_no
          AND d.job_no = :job_no
          AND d.srno = :srno
          AND d.act_code = :act_code
          AND NVL(d.flag_freight, 'N') = 'Y'
          AND (d.consolidated_invno IS NULL OR d.consolidated_invno = :consolidated_invoice_no)`,
      {
        company_code: value(row.COMPANY_CODE ?? header.COMPANY_CODE),
        prin_code: value(row.PRIN_CODE),
        source_invoice_no: value(row.INVOICE_NO),
        job_no: value(row.JOB_NO),
        srno: numberValue(row.SRNO),
        act_code: value(row.ACT_CODE),
        consolidated_invoice_no: value(header.INVOICE_NO),
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const count = Number((activityResult.rows as any[])?.[0]?.AVAILABLE_COUNT || 0);
    if (!count) throw new Error(`Freight activity is already invoiced or unavailable: ${row.JOB_NO}/${row.ACT_CODE}`);
  }
}

async function runFreightInvoiceProcedure(connection: Connection, req: Request, action: string, isSave = false) {
  const headerRows = buildHeaderRows(req);
  const detailRows = buildDetailRows(req, headerRows);
  const jobRows = buildJobRows(req, headerRows);

  return connection.execute(
    `BEGIN
       PROC_FRT_INVOICE(
         :p_action,
         :p_company_code,
         :p_invoice_no_in,
         :p_prin_code,
         :p_job_no,
         :p_from_date,
         :p_to_date,
         :p_search,
         :p_user_id,
         :p_invoice_hdr,
         :p_invoice_dtl,
         :p_job_sel,
         :p_result,
         :p_header,
         :p_details,
         :p_jobs,
         :p_invoice_no
       );
     END;`,
    {
      p_action: action,
      p_company_code: value(req.body.company_code ?? req.body.COMPANY_CODE ?? headerRows[0]?.COMPANY_CODE),
      p_invoice_no_in: value(req.body.invoice_no ?? req.body.INVOICE_NO ?? headerRows[0]?.INVOICE_NO),
      p_prin_code: value(req.body.prin_code ?? req.body.PRIN_CODE ?? headerRows[0]?.PRIN_CODE),
      p_job_no: value(req.body.job_no ?? req.body.JOB_NO ?? headerRows[0]?.JOB_NO),
      p_from_date: toDate(req.body.from_date ?? req.body.FROM_DATE ?? headerRows[0]?.FROM_DATE),
      p_to_date: toDate(req.body.to_date ?? req.body.TO_DATE ?? headerRows[0]?.TO_DATE),
      p_search: value(req.body.search ?? req.body.SEARCH),
      p_user_id: value(req.body.user_id ?? req.body.USER_ID ?? headerRows[0]?.USER_ID)?.substring(0, 10) ?? null,
      p_invoice_hdr: { type: "T_INVOICE_TAB", val: headerRows },
      p_invoice_dtl: { type: "T_INVOICE_DTL_TAB", val: detailRows },
      p_job_sel: { type: "P_INVOICE_JOB_SELECTION_TAB", val: jobRows },
      p_result: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_header: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_details: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_jobs: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      p_invoice_no: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
    },
    { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: isSave }
  );
}

function buildHeaderRows(req: Request) {
  return (Array.isArray(req.body.invoiceHeader) ? req.body.invoiceHeader : []).map((h: any) => ({
    COMPANY_CODE: value(h.COMPANY_CODE ?? h.company_code),
    INVOICE_NO: value(h.INVOICE_NO ?? h.invoice_no),
    INVOICE_DATE: toDate(h.INVOICE_DATE ?? h.invoice_date),
    FROM_DATE: toDate(h.FROM_DATE ?? h.from_date),
    TO_DATE: toDate(h.TO_DATE ?? h.to_date),
    JOB_NO: value(h.JOB_NO ?? h.job_no),
    PRIN_CODE: value(h.PRIN_CODE ?? h.prin_code),
    CUST_CODE: value(h.CUST_CODE ?? h.cust_code),
    INV_AMOUNT: numberValue(h.INV_AMOUNT ?? h.inv_amount),
    CURR_CODE: value(h.CURR_CODE ?? h.curr_code, "OMR"),
    EX_RATE: numberValue(h.EX_RATE ?? h.ex_rate ?? 1),
    INV_STATUS: value(h.INV_STATUS ?? h.inv_status, "N"),
    INV_DESC1: value(h.INV_DESC1 ?? h.inv_desc1),
    INV_DESC2: value(h.INV_DESC2 ?? h.inv_desc2),
    USER_ID: value(h.USER_ID ?? h.user_id),
  }));
}

function buildDetailRows(req: Request, headerRows: Record<string, unknown>[]) {
  return (Array.isArray(req.body.invoiceDetails) ? req.body.invoiceDetails : []).map((d: any, index: number) => ({
    COMPANY_CODE: value(d.COMPANY_CODE ?? d.company_code ?? headerRows[0]?.COMPANY_CODE),
    INVOICE_NO: value(d.INVOICE_NO ?? d.invoice_no),
    SRNO: numberValue(d.SRNO ?? d.srno, index + 1),
    ACT_CODE: value(d.ACT_CODE ?? d.act_code),
    BILL: numberValue(d.BILL ?? d.bill),
    COST: numberValue(d.COST ?? d.cost ?? d.actual_cost),
    QUANTITY: numberValue(d.QUANTITY ?? d.quantity, 1),
    BILL_RATE: numberValue(d.BILL_RATE ?? d.bill_rate),
    COST_RATE: numberValue(d.COST_RATE ?? d.cost_rate),
    INV_DESC: value(d.INV_DESC ?? d.inv_desc ?? d.activity ?? d.ACTIVITY),
    USER_ID: value(d.USER_ID ?? d.user_id ?? headerRows[0]?.USER_ID),
  }));
}

function buildJobRows(req: Request, headerRows: Record<string, unknown>[]) {
  const submittedRows = req.body.jobSelection ?? req.body.job_selection;
  return (Array.isArray(submittedRows) ? submittedRows : []).map((j: any) => ({
    INVOICE_NO: value(j.INVOICE_NO ?? j.invoice_no),
    JOB_NO: value(j.JOB_NO ?? j.job_no),
    PRIN_CODE: value(j.PRIN_CODE ?? j.prin_code),
    ACT_CODE: value(j.ACT_CODE ?? j.act_code),
    ACTIVITY: value(j.ACTIVITY ?? j.activity),
    BILL: numberValue(j.BILL ?? j.bill),
    ACTUAL_COST: numberValue(j.ACTUAL_COST ?? j.actual_cost),
    BILL_RATE: numberValue(j.BILL_RATE ?? j.bill_rate),
    COST_RATE: numberValue(j.COST_RATE ?? j.cost_rate),
    JOB_DATE: toDate(j.JOB_DATE ?? j.job_date),
    TXN_DATE: toDate(j.TXN_DATE ?? j.txn_date),
    QUANTITY: numberValue(j.QUANTITY ?? j.quantity, 1),
    COMPANY_CODE: value(j.COMPANY_CODE ?? j.company_code ?? headerRows[0]?.COMPANY_CODE),
    CONSOLIDATED_INVNO: value(j.CONSOLIDATED_INVNO ?? j.consolidated_invno),
    SELECTED: value(j.selected ?? j.SELECTED, "Y"),
    STORAGE_NO: value(j.STORAGE_NO ?? j.storage_no),
    SITE_IND: value(j.SITE_IND ?? j.site_ind),
    SEQ_NUMBER: numberValue(j.SEQ_NUMBER ?? j.seq_number),
    SRNO: numberValue(j.SRNO ?? j.srno),
  }));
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
    console.error("Freight invoice procedure error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to execute Freight invoice procedure",
      details: error?.message || "Unknown error",
    });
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

function value(input: unknown, fallback: string | null = null) {
  if (input === undefined || input === null) return fallback;
  const text = String(input).trim();
  if (!text || text.toUpperCase() === "NULL") return fallback;
  return text;
}

function numberValue(input: unknown, fallback = 0) {
  const text = value(input);
  if (text === null) return fallback;
  const number = Number(text);
  return Number.isFinite(number) ? number : fallback;
}

function toDate(input: unknown) {
  if (!input) return null;
  if (input instanceof Date) return input;
  const text = String(input).trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export const frtGetCurrencyRate = async (req: Request, res: Response): Promise<void> => {
  await withConnection(res, async (connection) => {
    const companyCode = req.body.company_code || req.body.COMPANY_CODE;
    const currCode = req.body.curr_code || req.body.CURR_CODE;
    if (!companyCode || !currCode) {
      res.json({ success: true, data: { curr_code: currCode || 'OMR', curr_name: currCode || 'OMANI RIAL', ex_rate: 1, division: 'BAISA' } });
      return;
    }
    const result = await connection.execute(
      `SELECT curr_code, curr_name, NVL(ex_rate, 1) AS ex_rate, division, subdivision
         FROM MS_CURRENCY
        WHERE company_code = :p_company_code
          AND curr_code = :p_curr_code
          AND ROWNUM = 1`,
      { p_company_code: companyCode, p_curr_code: currCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row = (result.rows as any[])?.[0] || { curr_code: currCode, curr_name: currCode, ex_rate: 1, division: null };
    res.json({ success: true, data: row });
  });
};
