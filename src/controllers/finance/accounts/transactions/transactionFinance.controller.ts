import { readGstLines } from './financeGst.controller';
import { buildLpoDetailBindings, LPO_DETAIL_INSERT_SQL } from "./financeDetailContract";
import { getCompanyTaxLabels } from "./companyTaxLabels";
import { validateSavedPosting } from './financePostingValidation';
import { Response } from 'express';
import oracledb from 'oracledb';
import constants from '../../../../helpers/constants';
import { RequestWithUser } from '../../../../interfaces/common.interface';
import { IUser } from '../../../../interfaces/user.interface';
import {
  chequePaymentSchema,
  LpoSchema,
  purchaseSchema,
  salesSchema,
  pettyCashSchema
} from '../../../../validation/finance/accounts/transaction.validation';
import TenantManager from '../../../../database/TenantManager';
import { getCurrentTenantId } from '../../../../middleware/tenantContext.middleware';

async function getConn(req: RequestWithUser): Promise<oracledb.Connection> {
  let tenantId = getCurrentTenantId();
  if (!tenantId) tenantId = await TenantManager.getTenantForUser(req.user.loginid);
  if (!tenantId) throw Object.assign(new Error('Unable to determine tenant database'), { status: 400 });
  return TenantManager.getConnection(tenantId);
}

async function closeConn(conn?: oracledb.Connection) {
  if (conn) try { await conn.close(); } catch (e: any) { console.warn('Close conn error:', e); }
}
async function finalizeLegacyPosting(conn: oracledb.Connection, req: RequestWithUser, type: string, no: string) {
  let gstEnabled = false;
  try {
    const setup = await conn.execute<{ N: number }>(`SELECT COUNT(*) n FROM MS_AC_GST_SETUP WHERE company_code=:cc AND enabled='Y'`, { cc: req.user.company_code }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    gstEnabled = Number(setup.rows?.[0]?.N) === 1;
  } catch (error: any) { if (error.errorNum !== 942) throw error; }
  if (gstEnabled) await conn.execute('BEGIN PROC_APPLY_INDIA_GST(:cc,:dt,:dn,:lines); END;', {
    cc: req.user.company_code, dt: type, dn: no,
    lines: { type: oracledb.CLOB, val: JSON.stringify(req.body.gst_lines || []) },
  });
  await validateSavedPosting(conn, req.user.company_code, type, String(no));
}
function normalize(rows: any[]): any[] {
  return rows.map(row =>
    Object.keys(row).reduce((acc: any, k) => { acc[k.toLowerCase()] = row[k]; return acc; }, {})
  );
}

function sendError(res: Response, err: any) {
  console.error(err);
  const businessError = Number(err.errorNum) >= 20000 && Number(err.errorNum) <= 20999;
  res.status(err.status ?? (businessError ? 400 : constants.STATUS_CODES.INTERNAL_SERVER_ERROR))
    .json({ success: false, message: businessError
      ? String(err.message).split('\n')[0].replace(/^ORA-\d+:\s*/, '')
      : err.message ?? 'Error occurred' });
}

/** Safely trim any value to YYYY-MM-DD string or return null */
function toDate(v: any): string | null {
  if (!v) return null;
  return typeof v === 'string' ? v.substring(0, 10) : new Date(v).toISOString().substring(0, 10);
}
// date validation for lpo-fy
async function validateLpoFinancialYear(
  conn: oracledb.Connection,
  companyCode: string,
  docDate: any,
  docNo?: string,
  docType?: string
): Promise<string | null> {
  const date = toDate(docDate);

  if (!date) {
    return "Doc Date is required.";
  }

  const fyFor = async (d: string): Promise<string | null> => {
    const result = await conn.execute(
      `SELECT FY_PERIOD
         FROM MS_FY_PERIOD
        WHERE COMPANY_CODE = :cc
          AND DATE_FROM IS NOT NULL
          AND TO_DATE(:dd, 'YYYY-MM-DD')
              BETWEEN TRUNC(DATE_FROM) AND TRUNC(DATE_TO)
          AND ROWNUM = 1`,
      { cc: companyCode, dd: d },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    return (result.rows?.[0] as any)?.FY_PERIOD != null
      ? String((result.rows?.[0] as any).FY_PERIOD)
      : null;
  };

  const newFy = await fyFor(date);

  if (!newFy) {
    return `Doc Date ${date} does not fall in a configured financial year.`;
  }

  // For an existing LPO, prevent changing its financial year.
  if (docNo && docType) {
    const existing = await conn.execute(
      `SELECT TO_CHAR(DOC_DATE, 'YYYY-MM-DD') AS DOC_DATE
         FROM TR_AC_LPO_HEADER
        WHERE COMPANY_CODE = :cc
          AND DOC_NO = :dn
          AND DOC_TYPE = :dt`,
      { cc: companyCode, dn: docNo, dt: docType },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const oldDate = (existing.rows?.[0] as any)?.DOC_DATE;

    if (oldDate) {
      const oldFy = await fyFor(String(oldDate).slice(0, 10));

      if (oldFy && oldFy !== newFy) {
        return `Doc Date cannot be moved from FY ${oldFy} to FY ${newFy}. Cancel and create a new document in the correct year.`;
      }
    }
  }

  return null;
}

/** Normalize tax-exempt flags to single-character 'S'/'N' or null */
function expmtToChar(v: any): string | null {
  if (v == null) return null;
  if (typeof v === 'boolean') return v ? 'S' : 'N';
  const s = String(v).trim();
  if (s === '') return null;
  return s.substring(0, 1);
}
/**
 * Fetch round-off GL account from MS_DOCCONFIG per company+doc_type.
 */
async function getRoundOffAc(
  conn: oracledb.Connection,
  company_code: string,
  doc_type: string
): Promise<string> {
  const FALLBACK = '5030800009';
  try {
    const result: any = await conn.execute(
      `SELECT ROUND_OFF_AC
       FROM   MS_DOCCONFIG
       WHERE  company_code = :cc
         AND  doc_type     = :dt
         AND  ROWNUM       = 1`,
      { cc: company_code, dt: doc_type },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const rows: any[] = result?.rows ?? [];
    return (rows.length && rows[0].ROUND_OFF_AC)
      ? String(rows[0].ROUND_OFF_AC)
      : FALLBACK;
  } catch (e: any) {
    console.warn('getRoundOffAc fallback to static:', e?.message ?? e);
    return FALLBACK;
  }
}
/**
 * Calculate and append a round-off detail row when needed.
 */
function applyRoundOff(detail: any[], roundOffAc: string): any[] {
  if (!Array.isArray(detail) || detail.length === 0) return detail;

  // Skip if round-off row already exists
  if (detail.some(d =>
    String(d.ac_code) === roundOffAc ||
    String(d.remarks || '').toUpperCase().includes('ROUND OFF')
  )) {
    return detail;
  }

  // Sum base + tax
  const totalBase = detail.reduce((s, d) => s + Number(d.amount ?? 0), 0);
  const totalTax  = detail.reduce((s, d) => s + Number(d.tx_compnt_amt_1 ?? 0), 0);
  const grandTotal = totalBase + totalTax;

  // Round to nearest integer
  const rounded   = Math.round(grandTotal);
  const roundDiff = rounded - grandTotal;

  if (Math.abs(roundDiff) < 0.001) return detail;

  // Dynamic serial: next after max existing
  const maxSerial = detail.reduce((max, d) => Math.max(max, Number(d.serial_no ?? 0)), 0);

  const first = detail[0] ?? {};
  const roundRow: any = {
    serial_no:           maxSerial + 1,
    ac_code:             roundOffAc,
    header_ac_code:      first.header_ac_code ?? null,
    amount:              Math.abs(roundDiff),
    sign_ind:            roundDiff > 0 ? 1 : -1,
    curr_code:           first.curr_code  ?? null,
    ex_rate:             first.ex_rate    ?? 1,
    lcur_amount:         Math.abs(roundDiff),
    div_code:            first.div_code   ?? null,
    doc_date:            first.doc_date   ?? null,
    dept_code:           first.dept_code  ?? null,
    cheque_no:           first.cheque_no  ?? null,
    cheque_date:         first.cheque_date ?? null,
    cheque_desc:         first.cheque_desc ?? null,
    remarks:             'ROUND OFF',
    tx_compnt_amt_1:     0,
    tx_compnt_perc_1:    0,
    tx_compnt_lcuramt_1: 0,
    tx_compntcat_code_1: null,
    tx_cat_code:         null,
    tx_compnt_1_expmt:   'N',
  };

  console.log(
    `Round-off row: serial=${roundRow.serial_no}, ac=${roundOffAc}, diff=${roundDiff.toFixed(5)}`
  );

  return [...detail, roundRow];
}

async function spInsertDetailRows(
  conn: oracledb.Connection,
  company_code: string,
  doc_type: string,
  doc_no: string,
  detail: any[],
  login_user: string
) {
  if (!detail?.length) return;

  let headerAc: string | null = null;
  let detailHeader: any = {};
  try {
    const hdr: any = await conn.execute(
      `SELECT ac_code,curr_code,ex_rate,doc_date,div_code FROM TR_AC_HEADER
       WHERE company_code = :cc AND doc_type = :dt AND doc_no = :dn`,
      { cc: company_code, dt: doc_type, dn: doc_no },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const rows: any[] = hdr?.rows ?? [];
    if (rows.length) { detailHeader = rows[0]; headerAc = rows[0].AC_CODE ?? null; }
  } catch (e: any) {
    console.warn('Unable to fetch header ac_code:', e?.message ?? e);
  }

  const spSql = `BEGIN SP_INSERT_DETAIL_SINGLE(
      :company_code, :doc_type, :doc_no, :serial_no, :doc_date,
      :ac_code, :header_ac_code, :bank_ac_code, :remarks,
      :amount, :sign_ind, :curr_code, :ex_rate, :lcur_amount,
      :pdc_ind, :cheque_no, :cheque_date, :cheque_desc, :pdc_cleared_date,
      :cancelled, :job_no, :recon_ind, :recon_date, :dept_code,
      :qty, :price, :uom, :pdc_clear_jvno,
      :ref_doc_type, :ref_doc_no, :ref_doc_serial_no,
      :div_code, :tx_cat_code,
      :tx_compntcat_code_1, :tx_compntcat_code_2, :tx_compntcat_code_3, :tx_compntcat_code_4,
      :tx_compnt_perc_1, :tx_compnt_perc_2, :tx_compnt_perc_3, :tx_compnt_perc_4,
      :tx_compnt_amt_1, :tx_compnt_amt_2, :tx_compnt_amt_3, :tx_compnt_amt_4,
      :tx_compnt_lcuramt_1, :tx_compnt_lcuramt_2, :tx_compnt_lcuramt_3, :tx_compnt_lcuramt_4,
      :tx_compnt_1_expmt, :tx_compnt_2_expmt, :tx_compnt_3_expmt, :tx_compnt_4_expmt,
      :tx_tax_filed, :tx_tax_filed_dt, :tx_tax_filed_refno, :tx_compnt_hdisc_amt_1,
      :login_user
    ); END;`;

  const buildBind = (d: any) => ({
    company_code, doc_type, doc_no,
    serial_no: d.serial_no,
    doc_date: toDate(d.doc_date ?? detailHeader.DOC_DATE),
    ac_code: d.ac_code ?? null,
    header_ac_code: d.header_ac_code ?? headerAc ?? null,
    bank_ac_code: d.bank_ac_code ?? null,
    remarks: d.remarks ?? null,
    amount: d.amount ?? 0,
    sign_ind: d.sign_ind ?? 1,
    curr_code: d.curr_code ?? detailHeader.CURR_CODE ?? null,
    ex_rate: d.ex_rate ?? detailHeader.EX_RATE ?? 1,
    lcur_amount: d.lcur_amount ?? (Number(d.amount || 0) * Number(d.ex_rate ?? detailHeader.EX_RATE ?? 1)),
    pdc_ind: d.pdc_ind ?? null,
    cheque_no: d.cheque_no ?? null,
    cheque_date: toDate(d.cheque_date),
    cheque_desc: d.cheque_desc ?? null,
    pdc_cleared_date: toDate(d.pdc_cleared_date),
    cancelled: d.cancelled ?? 'N',
    job_no: d.job_no ?? null,
    recon_ind: d.recon_ind ?? null,
    recon_date: toDate(d.recon_date),
    dept_code: d.dept_code ?? null,
    qty: d.qty ?? null,
    price: d.price ?? null,
    uom: d.uom ?? null,
    pdc_clear_jvno: d.pdc_clear_jvno ?? null,
    ref_doc_type: d.ref_doc_type ?? null,
    ref_doc_no: d.ref_doc_no ?? null,
    ref_doc_serial_no: d.ref_doc_serial_no ?? null,
    div_code: d.div_code ?? null,
    tx_cat_code: d.tx_cat_code ?? null,
    tx_compntcat_code_1: d.tx_compntcat_code_1 ?? null,
    tx_compntcat_code_2: d.tx_compntcat_code_2 ?? null,
    tx_compntcat_code_3: d.tx_compntcat_code_3 ?? null,
    tx_compntcat_code_4: d.tx_compntcat_code_4 ?? null,
    tx_compnt_perc_1: d.tx_compnt_perc_1 ?? null,
    tx_compnt_perc_2: d.tx_compnt_perc_2 ?? null,
    tx_compnt_perc_3: d.tx_compnt_perc_3 ?? null,
    tx_compnt_perc_4: d.tx_compnt_perc_4 ?? null,
    tx_compnt_amt_1: d.tx_compnt_amt_1 ?? null,
    tx_compnt_amt_2: d.tx_compnt_amt_2 ?? null,
    tx_compnt_amt_3: d.tx_compnt_amt_3 ?? null,
    tx_compnt_amt_4: d.tx_compnt_amt_4 ?? null,
    tx_compnt_lcuramt_1: d.tx_compnt_lcuramt_1 ?? null,
    tx_compnt_lcuramt_2: d.tx_compnt_lcuramt_2 ?? null,
    tx_compnt_lcuramt_3: d.tx_compnt_lcuramt_3 ?? null,
    tx_compnt_lcuramt_4: d.tx_compnt_lcuramt_4 ?? null,
    tx_compnt_1_expmt: d.tx_compnt_1_expmt ?? null,
    tx_compnt_2_expmt: d.tx_compnt_2_expmt ?? null,
    tx_compnt_3_expmt: d.tx_compnt_3_expmt ?? null,
    tx_compnt_4_expmt: d.tx_compnt_4_expmt ?? null,
    tx_tax_filed: d.tx_tax_filed ?? null,
    tx_tax_filed_dt: toDate(d.tx_tax_filed_dt),
    tx_tax_filed_refno: d.tx_tax_filed_refno ?? null,
    tx_compnt_hdisc_amt_1: d.tx_compnt_hdisc_amt_1 ?? null,
    login_user,
  });

  // Split: never insert 9001 from client — SP_AC_TXN_CONTROL owns it
  const normalRows = detail.filter((d: any) => Number(d.serial_no) < 9000);
  const reverseRows: any[] = [];

  for (const d of reverseRows) {
    await conn.execute(spSql, buildBind(d));
  }

  if (normalRows.length > 0) {
    await conn.executeMany(spSql, normalRows.map(buildBind));
  }
}

/** Calls SP_INSERT_INVOICE_SINGLE via executeMany — owns TR_AC_INVDETAIL INSERT */
async function spInsertInvoiceRows(
  conn: oracledb.Connection,
  company_code: string,
  doc_type: string,
  doc_no: string,
  div_code: string,
  curr_code: string,
  ex_rate: number,
  is_payment: boolean,
  invoice: any[],
  login_user: string
) {
  if (!invoice?.length) return;

  const flag = is_payment ? 'Y' : 'N';
  const isPurchaseOrSales = ['PI', 'PO', 'GRN', 'SI', 'SO'].includes(doc_type.toUpperCase());

  if (isPurchaseOrSales) {
    // For PI/SI etc — AGG SP handles everything from TR_AC_DETAIL
    // This path should not be reached since purchase/sales call their own AGG SP directly
    return;
  }

  // Cheque payment (BP, BR, CR, CP, CN, DN) — insert each invoice row individually
  await conn.executeMany(
    `BEGIN SP_INSERT_INVOICE_SINGLE(
      :company_code, :doc_type, :doc_no,
      :serial_no, :dtl_sr_no, :doc_date,
      :ac_code, :inv_no, :inv_date, :due_date,
      :chq_no, :chq_date, :chq_bank,
      :amount, :lcur_amount,
      :curr_code, :ex_rate,
      :div_code, :is_payment,
      :amount_origin, :login_user
    ); END;`,
    invoice.map((inv: any, idx: number) => ({
      company_code,
      doc_type,
      doc_no,
      serial_no:      inv.serial_no      ?? (idx + 1),
      dtl_sr_no:      inv.dtl_sr_no      ?? 1,
      doc_date:       toDate(inv.doc_date)   ?? toDate(new Date().toISOString()),
      ac_code:        inv.ac_code         ?? null,
      inv_no:         inv.inv_no          ?? doc_no,
      inv_date:       toDate(inv.inv_date)   ?? null,
      due_date:       toDate(inv.due_date)   ?? null,
      chq_no:         inv.chq_no          ?? null,
      chq_date:       toDate(inv.chq_date)   ?? null,
      chq_bank:       inv.chq_bank        ?? null,
      amount:         Number(inv.amount   ?? 0),
      lcur_amount:    Math.abs(Number(inv.lcur_amount ?? inv.amount ?? 0)),
      curr_code:      inv.curr_code       ?? curr_code ?? null,
      ex_rate:        Number(inv.ex_rate  ?? ex_rate ?? 1),
      div_code:       inv.div_code        ?? div_code ?? null,
      is_payment:     flag,
      amount_origin:  inv.amount_origin   != null
                        ? Number(inv.amount_origin)
                        : Number(inv.amount ?? 0),
      login_user,
    }))
  );
}

/** Calls SP_INSERT_JOB_SINGLE via executeMany — owns TR_AC_JOBDETAIL INSERT */
async function spInsertJobRows(
  conn: oracledb.Connection,
  company_code: string,
  doc_type: string,
  doc_no: string,
  curr_code: string | undefined,
  job: any[],
  login_user: string
) {
  if (!job?.length) return;
  await conn.executeMany(
    `BEGIN SP_INSERT_JOB_SINGLE(
      :company_code, :doc_type, :doc_no,
      :serial_no, :dtl_sr_no, :doc_date,
      :ac_code, :job_no, :doc_refno, :doc_refno_2,
      :amount, :sign_ind, :lcur_amount,
      :curr_code, :ex_rate, :div_code, :login_user
    ); END;`,
    job.map((j: any) => ({
      company_code,
      doc_type: j.doc_type ?? doc_type,
      doc_no,
      serial_no: j.serial_no,
      dtl_sr_no: j.dtl_sr_no,
      doc_date: toDate(j.doc_date),
      ac_code: j.ac_code,
      job_no: j.job_no,
      doc_refno: j.doc_refno ?? null,
      doc_refno_2: j.doc_refno_2 ?? null,
      amount: j.amount,
      sign_ind: j.sign_ind,
      lcur_amount: j.lcur_amount,
      curr_code: j.curr_code ?? curr_code ?? null,
      ex_rate: j.ex_rate ?? 1,
      div_code: j.div_code,
      login_user,
    }))
  );
}

/** Calls SP_INSERT_EXPENSE_SINGLE via executeMany — owns TR_AC_EXPDETAIL INSERT */
async function spInsertExpenseRows(
  conn: oracledb.Connection,
  company_code: string,
  doc_type: string,
  doc_no: string,
  curr_code: string | undefined,
  expense: any[],
  login_user: string
) {
  if (!expense?.length) return;
  const sql = `BEGIN SP_INSERT_EXPENSE_SINGLE(
      :company_code, :doc_type, :doc_no,
      :serial_no, :dtl_sr_no, :doc_date,
      :ac_code, :exp_type_code, :exp_subtype_code, :exp_code,
      :job_no, :amount, :sign_ind, :lcur_amount,
      :curr_code, :ex_rate, :div_code, :login_user
    ); END;`;

  const binds = expense.map((e: any) => ({
    company_code,
    doc_type: e.doc_type ?? doc_type,
    // Keep full header doc_no (may include prefix like 'BP') so expense rows store the same display value
    doc_no: typeof doc_no === 'string' ? doc_no : String(doc_no),
    serial_no: e.serial_no == null || e.serial_no === '' ? null : Number(e.serial_no),
    dtl_sr_no: e.dtl_sr_no == null || e.dtl_sr_no === '' ? null : Number(e.dtl_sr_no),
    doc_date: toDate(e.doc_date),
    ac_code: e.ac_code == null || e.ac_code === '' ? null : String(e.ac_code),
    exp_type_code: e.exp_type_code == null || e.exp_type_code === '' ? null : String(e.exp_type_code),
    exp_subtype_code: e.exp_subtype_code == null || e.exp_subtype_code === '' ? null : String(e.exp_subtype_code),
    exp_code: e.exp_code == null || e.exp_code === '' ? null : String(e.exp_code),
    job_no: e.job_no == null || e.job_no === '' ? null : String(e.job_no),
    amount: e.amount == null || e.amount === '' ? 0 : Number(e.amount),
    sign_ind: e.sign_ind == null || e.sign_ind === '' ? 1 : Number(e.sign_ind),
    lcur_amount: e.lcur_amount == null || e.lcur_amount === '' ? (e.amount == null || e.amount === '' ? 0 : Number(e.amount)) : Number(e.lcur_amount),
    curr_code: e.curr_code ?? curr_code ?? null,
    ex_rate: e.ex_rate == null || e.ex_rate === '' ? 1 : Number(e.ex_rate),
    div_code: e.div_code == null || e.div_code === '' ? null : String(e.div_code),
    login_user,
  }));

  try {
    console.log('spInsertExpenseRows binds:', JSON.stringify(binds, null, 2));
    const bindDefs = {
      company_code: { type: oracledb.STRING, maxSize: 10 },
      doc_type: { type: oracledb.STRING, maxSize: 5 },
      doc_no: { type: oracledb.STRING, maxSize: 50 },
      serial_no: { type: oracledb.NUMBER },
      dtl_sr_no: { type: oracledb.NUMBER },
      doc_date: { type: oracledb.STRING, maxSize: 10 },
      ac_code: { type: oracledb.STRING, maxSize: 20 },
      exp_type_code: { type: oracledb.STRING, maxSize: 10 },
      exp_subtype_code: { type: oracledb.STRING, maxSize: 10 },
      exp_code: { type: oracledb.STRING, maxSize: 10 },
      job_no: { type: oracledb.STRING, maxSize: 20 },
      amount: { type: oracledb.NUMBER },
      sign_ind: { type: oracledb.NUMBER },
      lcur_amount: { type: oracledb.NUMBER },
      curr_code: { type: oracledb.STRING, maxSize: 10 },
      ex_rate: { type: oracledb.NUMBER },
      div_code: { type: oracledb.STRING, maxSize: 10 },
      login_user: { type: oracledb.STRING, maxSize: 50 },
    };
    await conn.executeMany(sql, binds, { bindDefs });
  } catch (err) {
    console.error('spInsertExpenseRows executeMany error, binds:', JSON.stringify(binds, null, 2));
    throw err;
  }
}

/** Calls SP_INSERT_FILE_SINGLE via executeMany — owns UPLOADED_FILES_DLTS INSERT */
async function spInsertFiles(
  conn: oracledb.Connection,
  doc_type: string,
  doc_no: string,
  files: any[]
) {
  if (!files?.length) return;
  await conn.executeMany(
    `BEGIN SP_INSERT_FILE_SINGLE(:request_number, :file_name); END;`,
    files.map((f: any) => ({
      request_number: doc_type + doc_no,
      file_name: f.file_name,
    }))
  );
}

async function spInsertAllChildren(
  conn: oracledb.Connection,
  company_code: string,
  doc_type: string,
  doc_no: string,
  div_code: string,
  curr_code: string,
  ex_rate: number,
  is_payment: boolean,
  login_user: string,
  detail: any[],
  children: { invoice?: any[]; job?: any[]; expense?: any[] },
  files: any[]
) {
  const roundOffAc = await getRoundOffAc(conn, company_code, doc_type);
  const detailWithRounding = applyRoundOff(detail, roundOffAc);
  await spInsertDetailRows(conn, company_code, doc_type, doc_no, detailWithRounding, login_user);
  await spInsertInvoiceRows(conn, company_code, doc_type, doc_no, div_code, curr_code, ex_rate, is_payment, children?.invoice ?? [], login_user);
  await spInsertJobRows(conn, company_code, doc_type, doc_no, curr_code, children?.job ?? [], login_user);
  await spInsertExpenseRows(conn, company_code, doc_type, doc_no, curr_code, children?.expense ?? [], login_user);
  await spInsertFiles(conn, doc_type, doc_no, files ?? []);
  await conn.commit();
}

export const getDefaultTransactionDetails = async (req: RequestWithUser, res: Response) => {
  let conn: oracledb.Connection | undefined;
  try {
    const docId = String(req.query.doc_id || '').trim().toUpperCase();
    const editMode = String(req.query.isEditMode || 'false').trim().toLowerCase() === 'true';
    if (!docId) {
      res.status(400).json({ success: false, message: 'doc_id is required' });
      return;
    }

    conn = await getConn(req);
    const view = editMode ? 'VW_DEFAULT_TRANSACTION_EDIT' : 'VW_DEFAULT_TRANSACTION_DETAILS';
    const result = await conn.execute(
      `SELECT * FROM ${view}
       WHERE UPPER(TRIM(company_code)) = UPPER(TRIM(:cc))
         AND UPPER(TRIM(doc_id)) = :id`,
      { cc: req.user.company_code, id: docId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    if (!result.rows?.length) {
      try {
        const fallbackResult = await conn.execute(
          `SELECT 
             asd.company_code,
             asd.doc_id,
             NVL(asd.curr_code, a.curr_code) AS curr_code,
             NVL(c.curr_name, cur_a.curr_name) AS curr_name,
             asd.default_div_code AS div_code,
             d.div_name,
             asd.default_h_ac AS ac_code,
             a.ac_name,
             acs.tax_perc,
             NVL(acs.lcur_decimal_nos, CASE WHEN NVL(asd.curr_code, a.curr_code) IN ('OMR', 'BHD', 'KWD') THEN 3 ELSE 2 END) AS lcur_decimal_nos
           FROM MS_AC_SETUP_DOC asd
           LEFT JOIN MS_ACCODES a
             ON asd.company_code = a.company_code
            AND asd.default_h_ac = a.ac_code
           LEFT JOIN MS_CURRENCY c
             ON asd.company_code = c.company_code
            AND asd.curr_code = c.curr_code
           LEFT JOIN MS_CURRENCY cur_a
             ON asd.company_code = cur_a.company_code
            AND a.curr_code = cur_a.curr_code
           LEFT JOIN MS_HR_DIVISION d
             ON asd.company_code = d.company_code
            AND asd.default_div_code = d.div_code
           LEFT JOIN MS_AC_SETUP acs
             ON asd.company_code = acs.company_code
           WHERE UPPER(TRIM(asd.company_code)) = UPPER(TRIM(:cc))
             AND UPPER(TRIM(asd.doc_id)) = :id`,
          { cc: req.user.company_code, id: docId },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        if (fallbackResult.rows?.length) {
          res.json({ success: true, data: normalize(fallbackResult.rows)[0] });
          return;
        }
      } catch (fbErr) {
        console.warn('Fallback default query non-fatal error:', fbErr);
      }

      res.json({
        success: true,
        data: {},
        message: `No default transaction setup found for document type ${docId}; using form defaults`,
      });
      return;
    }
    res.json({ success: true, data: normalize(result.rows)[0] });
  } catch (err: any) {
    console.error('Default transaction details failed:', {
      doc_id: req.query.doc_id,
      isEditMode: req.query.isEditMode,
      company_code: req.user?.company_code,
      tenant_id: getCurrentTenantId(),
      error: err,
    });
    res.status(err.status ?? constants.STATUS_CODES.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: err.message ?? 'Unable to load default transaction details',
      oracleCode: err.errorNum ?? err.code,
    });
  } finally { await closeConn(conn); }
};

export async function initializeCompanyFinanceSetup(
  conn: oracledb.Connection,
  newCompany: string,
  sourceCompany = 'BSG',
  currency?: string
): Promise<{ success: boolean; details: Record<string, any> }> {
  try {
    const result: any = await conn.execute(
      `BEGIN PROC_INITIALIZE_COMPANY_FINANCE_SETUP(:p_new_company, :p_source_company, :p_currency, 'ADMIN', :p_status, :p_message); END;`,
      {
        p_new_company: newCompany,
        p_source_company: sourceCompany,
        p_currency: currency || null,
        p_status: { dir: oracledb.BIND_OUT, type: oracledb.STRING },
        p_message: { dir: oracledb.BIND_OUT, type: oracledb.STRING }
      }
    );
    const status = result.outBinds?.p_status;
    const message = result.outBinds?.p_message;
    return {
      success: status !== 'ERROR',
      details: { message }
    };
  } catch (err: any) {
    return { success: false, details: { error: err.message } };
  }
}

export async function initializeCompanyGeneralMasters(
  conn: oracledb.Connection,
  newCompany: string,
  sourceCompany = 'BSG'
): Promise<{ success: boolean; details: Record<string, any> }> {
  try {
    const result: any = await conn.execute(
      `BEGIN PROC_INITIALIZE_COMPANY_GENERAL_MASTERS(:p_new_company, :p_source_company, 'ADMIN', :p_status, :p_message); END;`,
      {
        p_new_company: newCompany,
        p_source_company: sourceCompany,
        p_status: { dir: oracledb.BIND_OUT, type: oracledb.STRING },
        p_message: { dir: oracledb.BIND_OUT, type: oracledb.STRING }
      }
    );
    const status = result.outBinds?.p_status;
    const message = result.outBinds?.p_message;
    return {
      success: status !== 'ERROR',
      details: { message }
    };
  } catch (err: any) {
    return { success: false, details: { error: err.message } };
  }
}

export const getCompanyInfo = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const companyCode = String(req.user.company_code || '').trim();

    let result = await conn.execute(
      `SELECT * FROM VW_COMPANY_INFO WHERE company_code = :cc`,
      { cc: companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    // If company info view is missing for this company, check if auto-initialization is possible
    if (!result.rows?.length && companyCode) {
      // Find template company
      const templateRes = await conn.execute(
        `SELECT COMPANY_CODE FROM MS_COMPANYINFO 
         WHERE AC_FY_PERIOD IS NOT NULL 
         ORDER BY CASE WHEN COMPANY_CODE = 'BSG' THEN 1 WHEN COMPANY_CODE = 'AMKSA' THEN 2 ELSE 3 END`
      );
      const sourceCompany = (templateRes.rows?.[0] as any)?.[0] || 'BSG';

      // Check if this company exists in MS_COMPANY
      const compCheck = await conn.execute(
        `SELECT COMPANY_NAME FROM MS_COMPANY WHERE COMPANY_CODE = :cc`,
        { cc: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );

      if (compCheck.rows?.length) {
        console.log(`[getCompanyInfo] Auto-provisioning Finance setup for new company '${companyCode}' from template '${sourceCompany}'`);
        await initializeCompanyFinanceSetup(conn, companyCode, sourceCompany);

        // Re-query VW_COMPANY_INFO
        result = await conn.execute(
          `SELECT * FROM VW_COMPANY_INFO WHERE company_code = :cc`,
          { cc: companyCode },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
      }
    }

    if (!result.rows?.length) {
      // Return safe fallback instead of throwing 500 error
      res.json({
        success: true,
        data: {
          company_code: companyCode,
          ac_fy_period: 226,
          setup_required: true,
          message: "Finance setup required for this company",
        }
      });
      return;
    }

    // Normalize uppercase keys to lowercase
    const row = result.rows[0] as Record<string, any>;
    const normalizedData = Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key.toLowerCase(), value])
    );

    if (!normalizedData.company_logo && companyCode) {
      try {
        const logoRes: any = await conn.execute(
          `SELECT COMPANY_LOGO, COMPANY_LOGO_AWSURL FROM MS_COMPANY WHERE COMPANY_CODE = :cc`,
          { cc: companyCode },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        if (logoRes?.rows?.length) {
          const lRow = logoRes.rows[0] as any;
          normalizedData.company_logo = lRow.COMPANY_LOGO || lRow.company_logo || lRow.COMPANY_LOGO_AWSURL || lRow.company_logo_awsurl || null;
        }
      } catch (e) {
        // ignore
      }
    }

    // Query MS_COMPANYINFO and MS_AC_SETUP to guarantee currency and decimal settings
    let companyCurrency = "";
    let companyBaseCurr = "";
    let lcurDecimalNos: number | null = null;
    let amountDecimalNos: number | null = null;
    let priceDecimalNos: number | null = null;

    try {
      const compInfoRes: any = await conn.execute(
        `SELECT CURRENCY FROM MS_COMPANYINFO WHERE TRIM(UPPER(COMPANY_CODE)) = TRIM(UPPER(:cc)) AND ROWNUM = 1`,
        { cc: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (compInfoRes?.rows?.length) {
        const cRow = compInfoRes.rows[0] as any;
        if (cRow.CURRENCY) companyCurrency = String(cRow.CURRENCY).trim().toUpperCase();
      }

      const acSetupRes: any = await conn.execute(
        `SELECT BASE_CURR_CODE, AMOUNT_DECIMAL_NOS, LCUR_DECIMAL_NOS,
                FINANCIAL_YR_START, FINANCIAL_YR_END, DOC_EDIT_FROM, DOC_EDIT_TO, DOC_DATE_EDITABLE,PRICE_DECIMAL_NOS
         FROM MS_AC_SETUP
         WHERE TRIM(UPPER(COMPANY_CODE)) = TRIM(UPPER(:cc))
           AND ROWNUM = 1`,
        { cc: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (acSetupRes?.rows?.length) {
        const acRow = acSetupRes.rows[0] as any;
        if (acRow.BASE_CURR_CODE) companyBaseCurr = String(acRow.BASE_CURR_CODE).trim().toUpperCase();
        if (acRow.LCUR_DECIMAL_NOS != null) lcurDecimalNos = Number(acRow.LCUR_DECIMAL_NOS);
        if (acRow.AMOUNT_DECIMAL_NOS != null) amountDecimalNos = Number(acRow.AMOUNT_DECIMAL_NOS);
        if (acRow.PRICE_DECIMAL_NOS != null) priceDecimalNos = Number(acRow.PRICE_DECIMAL_NOS);
        normalizedData.financial_yr_start = acRow.FINANCIAL_YR_START || null;
        normalizedData.financial_yr_end = acRow.FINANCIAL_YR_END || null;
        normalizedData.doc_edit_from = acRow.DOC_EDIT_FROM || null;
        normalizedData.doc_edit_to = acRow.DOC_EDIT_TO || null;
        normalizedData.doc_date_editable = acRow.DOC_DATE_EDITABLE || 'Y';
      }

      // Query current active FY dates from MS_FY_PERIOD
      if (normalizedData.ac_fy_period) {
        try {
          const currentFyRes: any = await conn.execute(
            `SELECT DATE_FROM, DATE_TO FROM MS_FY_PERIOD
             WHERE TRIM(UPPER(COMPANY_CODE)) = TRIM(UPPER(:cc))
               AND TRIM(FY_PERIOD) = TRIM(:fy)
               AND ROWNUM = 1`,
            { cc: companyCode, fy: String(normalizedData.ac_fy_period) },
            { outFormat: oracledb.OUT_FORMAT_OBJECT }
          );
          if (currentFyRes?.rows?.length) {
            normalizedData.current_fy_start = currentFyRes.rows[0].DATE_FROM || null;
            normalizedData.current_fy_end = currentFyRes.rows[0].DATE_TO || null;
          }
        } catch (fErr) {
          console.warn("[getCompanyInfo] Active FY dates lookup error:", fErr);
        }
      }
    } catch (e) {
      console.warn("[getCompanyInfo] Currency/Decimal enrichment warning:", e);
    }

    const effectiveCurr = companyBaseCurr || companyCurrency || normalizedData.base_curr_code || normalizedData.currency || "INR";
    let effectiveDecimals = amountDecimalNos ?? lcurDecimalNos ?? normalizedData.amount_decimal_nos ?? normalizedData.lcur_decimal_nos ?? normalizedData.priceDecimalNos;
    if (effectiveDecimals == null || isNaN(effectiveDecimals)) {
      if (["OMR", "BHD", "KWD"].includes(effectiveCurr)) {
        effectiveDecimals = 3;
      } else {
        effectiveDecimals = 2; // Default for INR, USD, EUR, etc.
      }
    }

    normalizedData.currency = effectiveCurr;
    normalizedData.base_curr_code = effectiveCurr;
    normalizedData.decimals = Number(effectiveDecimals);
    normalizedData.lcur_decimal_nos = Number(effectiveDecimals);
    normalizedData.amount_decimal_nos = Number(effectiveDecimals);
    normalizedData.price_decimal_nos = Number(priceDecimalNos ?? effectiveDecimals);
    normalizedData.tax_treatment_labels = await getCompanyTaxLabels(conn, companyCode);

    res.json({ success: true, data: normalizedData });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const initializeCompanyFinance = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const targetCompany = String(req.body.company_code || req.user.company_code || '').trim();
    const sourceCompany = String(req.body.source_company || 'BSG').trim();
    const currency = req.body.currency ? String(req.body.currency).trim().toUpperCase() : undefined;

    if (!targetCompany) {
      res.status(400).json({ success: false, message: 'company_code is required' });
      return;
    }

    const initResult = await initializeCompanyFinanceSetup(conn, targetCompany, sourceCompany, currency);
    res.json({
      success: true,
      message: `Finance setup successfully initialized for company ${targetCompany}`,
      data: initResult.details,
    });
  } catch (err) {
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

export const initializeCompanyGeneralMastersHandler = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const targetCompany = String(req.body.company_code || req.user.company_code || '').trim();
    const sourceCompany = String(req.body.source_company || 'BSG').trim();

    if (!targetCompany) {
      res.status(400).json({ success: false, message: 'company_code is required' });
      return;
    }

    const initResult = await initializeCompanyGeneralMasters(conn, targetCompany, sourceCompany);
    res.json({
      success: true,
      message: `General masters successfully initialized for company ${targetCompany}`,
      data: initResult.details,
    });
  } catch (err) {
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

export const getChequePaymentHeader = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const divCode = String(req.query.div_code || '').trim();
    const rawDocNo = String(req.params.doc_no || '').trim();
    const cleanDocNo = rawDocNo.replace(/^[A-Za-z]+/, '');

    const binds: Record<string, any> = {
      cc: req.user.company_code,
      dn: rawDocNo,
      clean_dn: cleanDocNo,
      dt: req.query.doc_type,
    };
    if (divCode) binds.dc = divCode;

    const docCond = `(doc_no = :dn OR TO_CHAR(doc_no) = :dn OR TO_CHAR(doc_no) = :clean_dn)`;

    let row: any = null;
    try {
      const query = divCode
        ? `SELECT * FROM VW_CHQ_PAYMENT_HEADER
           WHERE company_code = :cc AND ${docCond} AND doc_type = :dt AND div_code = :dc`
        : `SELECT * FROM VW_CHQ_PAYMENT_HEADER
           WHERE company_code = :cc AND ${docCond} AND doc_type = :dt`;
      const result = await conn.execute(query, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      row = result.rows?.[0] || null;

      if (!row && divCode) {
        const noDivQuery = `SELECT * FROM VW_CHQ_PAYMENT_HEADER
                            WHERE company_code = :cc AND ${docCond} AND doc_type = :dt`;
        const noDivResult = await conn.execute(noDivQuery, { cc: req.user.company_code, dn: rawDocNo, clean_dn: cleanDocNo, dt: req.query.doc_type }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        row = noDivResult.rows?.[0] || null;
      }
    } catch {
      row = null;
    }

    // Fallback: If view returns empty (e.g. MS_AC_SETUP is empty in tenant causing inner join failure),
    // query TR_AC_HEADER directly with LEFT JOINs.
    if (!row) {
      const docCondH = `(th.doc_no = :dn OR TO_CHAR(th.doc_no) = :dn OR TO_CHAR(th.doc_no) = :clean_dn)`;
      const whereDiv = divCode ? 'AND th.div_code = :dc' : '';
      const fallbackQuery = `
        SELECT th.*,
               acc.ac_name,
               bank_acc.ac_name AS bank_ac_name,
               curr.curr_name,
               div.div_name,
               acs.tax_perc
        FROM TR_AC_HEADER th
        LEFT JOIN MS_AC_SETUP acs
               ON th.company_code = acs.company_code
        LEFT JOIN MS_ACCODES acc
               ON th.ac_code = acc.ac_code AND th.company_code = acc.company_code
        LEFT JOIN MS_AC_BANKCODE bank
               ON th.bank_ac_code = bank.ac_code AND th.company_code = bank.company_code
        LEFT JOIN MS_ACCODES bank_acc
               ON bank.ac_code = bank_acc.ac_code AND bank.company_code = bank_acc.company_code
        LEFT JOIN MS_CURRENCY curr
               ON th.curr_code = curr.curr_code AND th.company_code = curr.company_code
        LEFT JOIN MS_HR_DIVISION div
               ON th.div_code = div.div_code AND th.company_code = div.company_code
        WHERE th.company_code = :cc
          AND ${docCondH}
          AND th.doc_type = :dt
          ${whereDiv}
      `;
      const fbResult = await conn.execute(fallbackQuery, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      row = fbResult.rows?.[0] || null;

      if (!row && divCode) {
        const noDivFbQuery = `
          SELECT th.*,
                 acc.ac_name,
                 bank_acc.ac_name AS bank_ac_name,
                 curr.curr_name,
                 div.div_name,
                 acs.tax_perc
          FROM TR_AC_HEADER th
          LEFT JOIN MS_AC_SETUP acs
                 ON th.company_code = acs.company_code
          LEFT JOIN MS_ACCODES acc
                 ON th.ac_code = acc.ac_code AND th.company_code = acc.company_code
          LEFT JOIN MS_AC_BANKCODE bank
                 ON th.bank_ac_code = bank.ac_code AND th.company_code = bank.company_code
          LEFT JOIN MS_ACCODES bank_acc
                 ON bank.ac_code = bank_acc.ac_code AND bank.company_code = bank_acc.company_code
          LEFT JOIN MS_CURRENCY curr
                 ON th.curr_code = curr.curr_code AND th.company_code = curr.company_code
          LEFT JOIN MS_HR_DIVISION div
                 ON th.div_code = div.div_code AND th.company_code = div.company_code
          WHERE th.company_code = :cc
            AND ${docCondH}
            AND th.doc_type = :dt
        `;
        const noDivFbResult = await conn.execute(noDivFbQuery, { cc: req.user.company_code, dn: rawDocNo, clean_dn: cleanDocNo, dt: req.query.doc_type }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        row = noDivFbResult.rows?.[0] || null;
      }
    }

    res.json({ success: true, data: row ? normalize([row])[0] : null });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getPurchaseHeader = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const divCode = String(req.query.div_code || '').trim();
    const rawDocNo = String(req.params.doc_no || '').trim();
    const cleanDocNo = rawDocNo.replace(/^[A-Za-z]+/, '');

    const binds: Record<string, any> = {
      cc: req.user.company_code,
      dn: rawDocNo,
      clean_dn: cleanDocNo,
      dt: req.query.doc_type,
    };
    if (divCode) binds.dc = divCode;

    const docCond = `(doc_no = :dn OR TO_CHAR(doc_no) = :dn OR TO_CHAR(doc_no) = :clean_dn)`;

    let row: any = null;
    try {
      const query = divCode
        ? `SELECT * FROM VW_PURCHASE_HEADER
           WHERE company_code = :cc AND ${docCond} AND doc_type = :dt AND div_code = :dc`
        : `SELECT * FROM VW_PURCHASE_HEADER
           WHERE company_code = :cc AND ${docCond} AND doc_type = :dt`;
      const result = await conn.execute(query, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      row = result.rows?.[0] || null;

      if (!row && divCode) {
        const noDivQuery = `SELECT * FROM VW_PURCHASE_HEADER
                            WHERE company_code = :cc AND ${docCond} AND doc_type = :dt`;
        const noDivResult = await conn.execute(noDivQuery, { cc: req.user.company_code, dn: rawDocNo, clean_dn: cleanDocNo, dt: req.query.doc_type }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        row = noDivResult.rows?.[0] || null;
      }
    } catch {
      row = null;
    }

    // Fallback: If view returns nothing, query TR_AC_HEADER directly
    if (!row) {
      const docCondH = `(th.doc_no = :dn OR TO_CHAR(th.doc_no) = :dn OR TO_CHAR(th.doc_no) = :clean_dn)`;
      const whereDiv = divCode ? 'AND th.div_code = :dc' : '';
      const fallbackQuery = `
        SELECT th.*,
               acc.ac_name,
               curr.curr_name,
               div.div_name,
               acs.tax_perc
        FROM TR_AC_HEADER th
        LEFT JOIN MS_AC_SETUP acs
               ON th.company_code = acs.company_code
        LEFT JOIN MS_ACCODES acc
               ON th.ac_code = acc.ac_code AND th.company_code = acc.company_code
        LEFT JOIN MS_CURRENCY curr
               ON th.curr_code = curr.curr_code AND th.company_code = curr.company_code
        LEFT JOIN MS_HR_DIVISION div
               ON th.div_code = div.div_code AND th.company_code = div.company_code
        WHERE th.company_code = :cc
          AND ${docCondH}
          AND th.doc_type = :dt
          ${whereDiv}
      `;
      const fbResult = await conn.execute(fallbackQuery, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      row = fbResult.rows?.[0] || null;

      if (!row && divCode) {
        const noDivFbQuery = `
          SELECT th.*,
                 acc.ac_name,
                 curr.curr_name,
                 div.div_name,
                 acs.tax_perc
          FROM TR_AC_HEADER th
          LEFT JOIN MS_AC_SETUP acs
                 ON th.company_code = acs.company_code
          LEFT JOIN MS_ACCODES acc
                 ON th.ac_code = acc.ac_code AND th.company_code = acc.company_code
          LEFT JOIN MS_CURRENCY curr
                 ON th.curr_code = curr.curr_code AND th.company_code = curr.company_code
          LEFT JOIN MS_HR_DIVISION div
                 ON th.div_code = div.div_code AND th.company_code = div.company_code
          WHERE th.company_code = :cc
            AND ${docCondH}
            AND th.doc_type = :dt
        `;
        const noDivFbResult = await conn.execute(noDivFbQuery, { cc: req.user.company_code, dn: rawDocNo, clean_dn: cleanDocNo, dt: req.query.doc_type }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        row = noDivFbResult.rows?.[0] || null;
      }
    }

    res.json({ success: true, data: row ? normalize([row])[0] : null });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getChequePaymentDetail = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const divCode = String(req.query.div_code || '').trim();
    const rawDocNo = String(req.params.doc_no || '').trim();
    const cleanDocNo = rawDocNo.replace(/^[A-Za-z]+/, '');
    const whereDiv = divCode ? 'AND d.div_code = :dc' : '';
    const binds: Record<string, any> = {
      cc: req.user.company_code,
      dn: rawDocNo,
      clean_dn: cleanDocNo,
      dt: req.query.doc_type,
    };
    if (divCode) binds.dc = divCode;

    const docCond = `(d.doc_no = :dn OR TO_CHAR(d.doc_no) = :dn OR TO_CHAR(d.doc_no) = :clean_dn)`;

    let rows: any[] = [];
    try {
      const result = await conn.execute(
        `SELECT d.*,
                COALESCE(d.ac_name, a.ac_name, l.l4_description, '') AS ac_name_resolved
         FROM VW_TR_AC_DETAIL_DATA d
         LEFT JOIN MS_ACCODES a
                ON a.company_code = d.company_code
               AND a.ac_code = d.ac_code
         LEFT JOIN MS_AC_L4 l
                ON l.company_code = d.company_code
               AND l.l4_code = SUBSTR(d.ac_code, 1, 5)
         WHERE d.company_code = :cc AND ${docCond}
           AND d.doc_type = :dt
           ${whereDiv}
         ORDER BY d.serial_no`,
        binds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      rows = (result.rows || []).map((r: any) => ({
        ...r,
        AC_NAME: r.AC_NAME || r.AC_NAME_RESOLVED || '',
      }));
    } catch {
      rows = [];
    }

    // Fallback: If view returns no rows (e.g. view's td.ac_code <> td.HEADER_AC_CODE filter
    // wrongly suppresses user lines where detail account matches header account),
    // query TR_AC_DETAIL directly.
    if (!rows.length) {
      const fbDetailQuery = `
        SELECT d.*,
               COALESCE(a.ac_name, l.l4_description, '') AS ac_name_resolved,
               dept.dept_name,
               cur.curr_name
        FROM TR_AC_DETAIL d
        LEFT JOIN MS_ACCODES a
               ON a.company_code = d.company_code
              AND a.ac_code = d.ac_code
        LEFT JOIN MS_AC_L4 l
               ON l.company_code = d.company_code
              AND l.l4_code = SUBSTR(d.ac_code, 1, 5)
        LEFT JOIN MS_DEPARTMENT dept
               ON d.company_code = dept.company_code
              AND d.dept_code = dept.dept_code
        LEFT JOIN MS_CURRENCY cur
               ON d.company_code = cur.company_code
              AND d.curr_code = cur.curr_code
        WHERE d.company_code = :cc
          AND ${docCond}
          AND d.doc_type = :dt
          AND (d.serial_no < 9000 OR (d.header_ac_code IS NULL OR d.ac_code <> d.header_ac_code))
          ${whereDiv}
        ORDER BY d.serial_no
      `;
      const fbResult = await conn.execute(fbDetailQuery, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      rows = (fbResult.rows || []).map((r: any) => ({
        ...r,
        AC_NAME: r.AC_NAME || r.AC_NAME_RESOLVED || '',
      }));

      // If divCode was passed and still no rows, retry without divCode filter
      if (!rows.length && divCode) {
        const noDivFbQuery = `
          SELECT d.*,
                 COALESCE(a.ac_name, l.l4_description, '') AS ac_name_resolved,
                 dept.dept_name,
                 cur.curr_name
          FROM TR_AC_DETAIL d
          LEFT JOIN MS_ACCODES a
                 ON a.company_code = d.company_code
                AND a.ac_code = d.ac_code
          LEFT JOIN MS_AC_L4 l
                 ON l.company_code = d.company_code
                AND l.l4_code = SUBSTR(d.ac_code, 1, 5)
          LEFT JOIN MS_DEPARTMENT dept
                 ON d.company_code = dept.company_code
                AND d.dept_code = dept.dept_code
          LEFT JOIN MS_CURRENCY cur
                 ON d.company_code = cur.company_code
                AND d.curr_code = cur.curr_code
          WHERE d.company_code = :cc
            AND ${docCond}
            AND d.doc_type = :dt
            AND (d.serial_no < 9000 OR (d.header_ac_code IS NULL OR d.ac_code <> d.header_ac_code))
          ORDER BY d.serial_no
        `;
        const noDivFbResult = await conn.execute(noDivFbQuery, { cc: req.user.company_code, dn: rawDocNo, clean_dn: cleanDocNo, dt: req.query.doc_type }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        rows = (noDivFbResult.rows || []).map((r: any) => ({
          ...r,
          AC_NAME: r.AC_NAME || r.AC_NAME_RESOLVED || '',
        }));
      }
    }

    res.json({ success: true, data: normalize(rows) });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getTransactionChildren = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const rawDocNo = String(req.params.doc_no || '').trim();
    const cleanDocNo = rawDocNo.replace(/^[A-Za-z]+/, '');
    const divCode = String(req.query.div_code || '').trim();
    const p: Record<string, any> = {
      cc: req.user.company_code,
      dn: rawDocNo,
      clean_dn: cleanDocNo,
      dt: req.query.doc_type,
    };
    if (divCode) p.dc = divCode;

    const docCond = `(doc_no = :dn OR TO_CHAR(doc_no) = :dn OR TO_CHAR(doc_no) = :clean_dn)`;
    const whereDiv = divCode ? 'AND div_code = :dc' : '';
    const where = `WHERE company_code = :cc AND ${docCond}
                     ${whereDiv} AND doc_type = :dt ORDER BY serial_no, dtl_sr_no`;

    const invDocCond = `(v.doc_no = :dn OR TO_CHAR(v.doc_no) = :dn OR TO_CHAR(v.doc_no) = :clean_dn)`;
    const invWhereDiv = divCode ? 'AND v.div_code = :dc' : '';
    const invWhere = `WHERE v.company_code = :cc AND ${invDocCond}
                     ${invWhereDiv} AND v.doc_type = :dt ORDER BY v.serial_no, v.dtl_sr_no`;
    const invWhereNoDiv = `WHERE v.company_code = :cc AND ${invDocCond}
                          AND v.doc_type = :dt ORDER BY v.serial_no, v.dtl_sr_no`;
    const invSql = `
      SELECT v.*, NVL(h.doc_no, v.doc_no) AS voucher_doc_no, NVL(h.ref_no, v.inv_no) AS ref_no
      FROM VW_TXN_INVOICE_CHILDREN v
      LEFT JOIN TR_AC_HEADER h
        ON h.company_code = v.company_code
       AND (h.doc_no = v.inv_no OR (h.ref_no IS NOT NULL AND (h.ref_no = v.inv_no OR UPPER(TRIM(h.ref_no)) = UPPER(TRIM(v.inv_no)))))
    `;

    let [inv, job, exp]: any[] = await Promise.all([
      conn.execute(`${invSql} ${invWhere}`, p, { outFormat: oracledb.OUT_FORMAT_OBJECT }),
      conn.execute(`SELECT * FROM VW_TXN_JOB_CHILDREN     ${where}`, p, { outFormat: oracledb.OUT_FORMAT_OBJECT }),
      conn.execute(`SELECT * FROM VW_TXN_EXPENSE_CHILDREN ${where}`, p, { outFormat: oracledb.OUT_FORMAT_OBJECT }),
    ]);

    // If divCode was provided and all child results are empty, retry without divCode filter
    if (divCode && !(inv.rows?.length || job.rows?.length || exp.rows?.length)) {
      const pNoDiv = { cc: req.user.company_code, dn: rawDocNo, clean_dn: cleanDocNo, dt: req.query.doc_type };
      const whereNoDiv = `WHERE company_code = :cc AND ${docCond}
                          AND doc_type = :dt ORDER BY serial_no, dtl_sr_no`;
      [inv, job, exp] = await Promise.all([
        conn.execute(`${invSql} ${invWhereNoDiv}`, pNoDiv, { outFormat: oracledb.OUT_FORMAT_OBJECT }),
        conn.execute(`SELECT * FROM VW_TXN_JOB_CHILDREN     ${whereNoDiv}`, pNoDiv, { outFormat: oracledb.OUT_FORMAT_OBJECT }),
        conn.execute(`SELECT * FROM VW_TXN_EXPENSE_CHILDREN ${whereNoDiv}`, pNoDiv, { outFormat: oracledb.OUT_FORMAT_OBJECT }),
      ]);
    }

    const dedupeChildRows = (rows: any[], keyFn: (r: any) => string) => {
      const seen = new Set<string>();
      return rows.filter((r) => {
        const k = keyFn(r);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    };
    const invRows = dedupeChildRows(normalize(inv.rows || []), (r) => `${r.serial_no}_${r.dtl_sr_no}_${r.inv_no}`);
    const jobRows = dedupeChildRows(normalize(job.rows || []), (r) => `${r.serial_no}_${r.dtl_sr_no}_${r.job_no}`);
    const expRows = dedupeChildRows(normalize(exp.rows || []), (r) => `${r.serial_no}_${r.dtl_sr_no}_${r.exp_code}`).map((r: any) => ({
      ...r,
      // Child tables store numeric DOC_NO; provide a display field combining doc_type + doc_no
      display_doc_no: (r.doc_type ?? '') + String(r.doc_no ?? ''),
    }));

    res.json({
      success: true, data: {
        invoice: invRows,
        job: jobRows,
        expense: expRows,
      }
    });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getChildTableName = async (req: RequestWithUser, res: Response) => {
  let conn: oracledb.Connection | undefined;
  try {
    const { ac_code } = req.params;
    if (!ac_code) { res.status(400).json({ success: false, message: constants.MESSAGES.BAD_REQUEST }); return; }
    conn = await getConn(req);
    const result = await conn.execute(
      `SELECT * FROM VW_CHILD_TABLE_NAME WHERE company_code = :cc AND ac_code = :ac`,
      { cc: req.user.company_code, ac: ac_code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    if (!result.rows?.length) { res.status(404).json({ success: false, message: constants.MESSAGES.NOT_FOUND }); return; }
    const row: any = result.rows[0];
    let data: { table: string; code: string } | null = null;
    if (row.L4_BILL === 'Y') data = { table: 'invoice', code: '' };
    else if (row.L4_JOB === 'Y') data = { table: 'job', code: '' };
    else if (row.EXP_TYPE_CODE != null && row.EXP_SUBTYPE_CODE != null) data = { table: 'expense', code: row.EXP_TYPE_CODE };
    if (!data) throw new Error('Does not have a child table');
    res.json({ success: true, data });
  } catch (err: any) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getChequeDetail = async (req: RequestWithUser, res: Response) => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const result = await conn.execute(
      `SELECT * FROM VW_BANK_LAST_CHEQUE WHERE company_code = :cc AND ac_code = :ac`,
      { cc: req.user.company_code, ac: req.query.ac_code as string },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row: any = result.rows?.[0] || null;
    res.json({ success: true, data: row ? { last_cheque_no: row.LAST_CHEQUE_NO } : null });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getInvoiceOutstandingBalances = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { inv_nos, div_code, ac_code, doc_type, exclude_doc_no } = req.query as any;
    if (!inv_nos || !div_code) { res.status(400).json({ success: false, message: 'inv_nos and div_code are required' }); return; }
    const list = (inv_nos as string).split(',').map(n => n.trim()).filter(Boolean);
    if (!list.length) { res.status(400).json({ success: false, message: 'At least one invoice number is required' }); return; }
    conn = await getConn(req);

    const baseCurrResult = await conn.execute(
      `SELECT BASE_CURR_CODE
       FROM MS_AC_SETUP
       WHERE TRIM(UPPER(COMPANY_CODE)) = TRIM(UPPER(:cc))
         AND ROWNUM = 1`,
      { cc: req.user.company_code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const baseCurrRow = baseCurrResult.rows?.[0] as { BASE_CURR_CODE?: string } | undefined;
    const companyBaseCurr = String(baseCurrRow?.BASE_CURR_CODE || '').trim().toUpperCase();

    const isPayment = doc_type === 'BP' || doc_type === 'CP' || doc_type === 'PI' || doc_type === 'PO' || doc_type === 'DN';
    const isReceipt = doc_type === 'BR' || doc_type === 'CR' || doc_type === 'SI' || doc_type === 'SV' || doc_type === 'CN' || doc_type === 'IV';

    const placeholders = list.map((_, i) => `:inv${i}`).join(',');
    const binds: Record<string, any> = {
      cc: req.user.company_code,
      dc: div_code,
      has_ac: ac_code ? 1 : 0,
      ac: ac_code ? String(ac_code).trim() : '',
      is_payment: isPayment ? 1 : 0,
      is_receipt: isReceipt ? 1 : 0,
      base_curr: companyBaseCurr,
      exclude_doc_no: exclude_doc_no ? String(exclude_doc_no).trim() : null,
    };
    list.forEach((n, i) => (binds[`inv${i}`] = n.trim().toUpperCase()));

    const found: Record<string, any> = {};

    // 1. Primary: query TR_AC_HEADER for authoritative gross amount & settlements
    try {
      const hdrRes = await conn.execute(
        `SELECT 
           h.doc_no AS inv_no,
           h.ref_no,
           NVL(h.canceled, 'N') AS canceled,
           NVL(h.curr_code, :base_curr) AS curr_code,
           NVL(h.ex_rate, 1) AS ex_rate,
           CASE 
             WHEN h.curr_code IS NOT NULL AND TRIM(UPPER(h.curr_code)) <> :base_curr THEN
               NVL((
                 SELECT MAX(ABS(NVL(invd.amount_origin, invd.amount)))
                 FROM TR_AC_INVDETAIL invd
                 WHERE invd.company_code = h.company_code
                   AND invd.doc_type     = h.doc_type
                   AND invd.doc_no       = h.doc_no
                   AND invd.indicator_origin = 'Y'
               ), NVL((
                 SELECT ABS(NVL(d.amount, d.lcur_amount))
                 FROM TR_AC_DETAIL d
                 WHERE d.company_code = h.company_code
                   AND d.doc_type     = h.doc_type
                   AND d.doc_no       = h.doc_no
                   AND d.serial_no    = 9001
               ), (
                 SELECT NVL(SUM(CASE WHEN d.ac_code = h.ac_code THEN ABS(NVL(d.amount, d.lcur_amount)) END),
                            SUM(ABS(NVL(d.amount, d.lcur_amount))) / 2)
                 FROM TR_AC_DETAIL d
                 WHERE d.company_code = h.company_code
                   AND d.doc_type     = h.doc_type
                   AND d.doc_no       = h.doc_no
                   AND d.serial_no    <> 9001
               )))
             ELSE
               NVL((
                 SELECT MAX(ABS(NVL(invd.lcur_amount, invd.amount_origin)))
                 FROM TR_AC_INVDETAIL invd
                 WHERE invd.company_code = h.company_code
                   AND invd.doc_type     = h.doc_type
                   AND invd.doc_no       = h.doc_no
                   AND invd.indicator_origin = 'Y'
               ), NVL((
                 SELECT ABS(NVL(d.lcur_amount, d.amount))
                 FROM TR_AC_DETAIL d
                 WHERE d.company_code = h.company_code
                   AND d.doc_type     = h.doc_type
                   AND d.doc_no       = h.doc_no
                   AND d.serial_no    = 9001
               ), (
                 SELECT NVL(SUM(CASE WHEN d.ac_code = h.ac_code THEN ABS(NVL(d.lcur_amount, d.amount)) END),
                            SUM(ABS(NVL(d.lcur_amount, d.amount))) / 2)
                 FROM TR_AC_DETAIL d
                 WHERE d.company_code = h.company_code
                   AND d.doc_type     = h.doc_type
                   AND d.doc_no       = h.doc_no
                   AND d.serial_no    <> 9001
               )))
           END AS original_amount,
           NVL((
             SELECT MAX(ABS(NVL(invd.lcur_amount, invd.amount_origin)))
             FROM TR_AC_INVDETAIL invd
             WHERE invd.company_code = h.company_code
               AND invd.doc_type     = h.doc_type
               AND invd.doc_no       = h.doc_no
               AND invd.indicator_origin = 'Y'
           ), NVL((
             SELECT ABS(NVL(d.lcur_amount, d.amount))
             FROM TR_AC_DETAIL d
             WHERE d.company_code = h.company_code
               AND d.doc_type     = h.doc_type
               AND d.doc_no       = h.doc_no
               AND d.serial_no    = 9001
           ), 0)) AS lcur_original_amount,
           NVL((
             SELECT SUM(ABS(d.lcur_amount))
             FROM TR_AC_INVDETAIL d 
             JOIN TR_AC_HEADER pay_h
               ON pay_h.company_code = d.company_code
              AND pay_h.doc_no       = d.doc_no
              AND pay_h.doc_type     = d.doc_type
              AND NVL(pay_h.canceled, 'N') = 'N'
             WHERE d.company_code = h.company_code 
               AND d.div_code     = h.div_code 
               AND (d.ac_code = h.ac_code OR pay_h.ac_code = h.ac_code)
               AND (
                 (h.doc_type IN ('PI', 'PO') AND pay_h.doc_type IN ('BP', 'CP', 'PJV', 'DN', 'JV', 'UJV', 'CN', 'EJV'))
                 OR (h.doc_type IN ('SI', 'SV', 'IV') AND pay_h.doc_type IN ('BR', 'CR', 'RJV', 'CN', 'JV', 'UJV', 'DN', 'EJV'))
                 OR (h.doc_type NOT IN ('PI', 'PO', 'SI', 'SV', 'IV'))
               )
               AND (TRIM(d.inv_no) = TRIM(h.doc_no) OR (h.ref_no IS NOT NULL AND TRIM(d.inv_no) = TRIM(h.ref_no))) 
               AND (NVL(d.indicator_origin, 'N') = 'N' OR d.doc_type IN ('CN', 'DN'))
               AND NOT (d.doc_type = h.doc_type AND d.doc_no = h.doc_no)
               AND (:exclude_doc_no IS NULL OR d.doc_no <> :exclude_doc_no)
           ), 0) AS lcur_paid_amount
         FROM TR_AC_HEADER h
         WHERE h.company_code = :cc 
           AND (:dc IS NULL OR :dc = '' OR :dc = '*' OR UPPER(:dc) = 'ALL' OR h.div_code = :dc) 
           AND (:has_ac = 0 OR h.ac_code = :ac OR EXISTS (
             SELECT 1 FROM TR_AC_DETAIL d2 
             WHERE d2.company_code = h.company_code 
               AND d2.doc_type = h.doc_type 
               AND d2.doc_no = h.doc_no 
               AND d2.ac_code = :ac
           ))
           AND (
             (:is_receipt = 1 AND h.doc_type IN ('SI', 'SV', 'IV'))
             OR (:is_payment = 1 AND h.doc_type IN ('PI', 'PO'))
             OR (:is_receipt = 0 AND :is_payment = 0)
           )
           AND (
             UPPER(TRIM(h.doc_no)) IN (${placeholders}) 
             OR (h.ref_no IS NOT NULL AND UPPER(TRIM(h.ref_no)) IN (${placeholders}))
           )`,
        binds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      (hdrRes.rows || []).forEach((r: any) => {
        const isCanceled = String(r.CANCELED || '').trim().toUpperCase() === 'Y';
        const vendorBillNo = r.REF_NO ? String(r.REF_NO).trim() : String(r.INV_NO).trim();
        const voucherDocNo = String(r.INV_NO).trim();

        if (isCanceled) {
          const cancelObj = {
            inv_no: vendorBillNo,
            doc_no: voucherDocNo,
            ref_no: voucherDocNo,
            original_amount: 0,
            paid_amount: 0,
            outstanding_amount: 0,
            payment_percentage: 0,
            is_fully_paid: true,
            is_cancelled: true,
            error: `Invoice ${voucherDocNo}${r.REF_NO ? ' (Ref #' + r.REF_NO + ')' : ''} is CANCELLED. Cancelled invoices cannot be allocated in payments.`,
          };
          if (r.INV_NO) {
            found[r.INV_NO] = cancelObj;
            found[String(r.INV_NO).toUpperCase()] = cancelObj;
          }
          if (r.REF_NO) {
            found[r.REF_NO] = cancelObj;
            found[String(r.REF_NO).toUpperCase()] = cancelObj;
          }
          return;
        }

        const org = Number(r.ORIGINAL_AMOUNT || 0);
        const exRate = Number(r.EX_RATE || 1);
        const currCode = String(r.CURR_CODE || companyBaseCurr).trim();
        const isForeign = currCode && currCode.toUpperCase() !== companyBaseCurr;
        const lcurOrg = Number(r.LCUR_ORIGINAL_AMOUNT || (org * exRate));
        const lcurPd = Number(r.LCUR_PAID_AMOUNT || 0);
        const lcurOut = Math.max(0, lcurOrg - lcurPd);
        const pd = isForeign ? (lcurOrg > 0 ? (lcurPd / lcurOrg) * org : (exRate > 0 ? lcurPd / exRate : lcurPd)) : lcurPd;
        const out = Math.max(0, org - pd);
        const resObj = {
          inv_no: vendorBillNo,
          doc_no: voucherDocNo,
          ref_no: voucherDocNo,
          original_amount: org,
          paid_amount: pd,
          outstanding_amount: out,
          curr_code: currCode,
          base_curr_code: companyBaseCurr,
          ex_rate: exRate,
          c_curr_code_origin: currCode,
          c_ex_rate_origin: exRate,
          lcur_original_amount: lcurOrg,
          lcur_paid_amount: lcurPd,
          lcur_outstanding: lcurOut,
          payment_percentage: org > 0 ? Math.round((pd / org) * 10000) / 100 : 0,
          is_fully_paid: out <= 0.01 || lcurOut <= 0.01,
          is_cancelled: false,
        };
        const cleanDoc = String(r.INV_NO || '').trim();
        const cleanRef = String(r.REF_NO || '').trim();
        if (cleanDoc) {
          found[cleanDoc] = resObj;
          found[cleanDoc.toUpperCase()] = resObj;
        }
        if (cleanRef) {
          found[cleanRef] = resObj;
          found[cleanRef.toUpperCase()] = resObj;
        }
        if (r.INV_NO) {
          found[r.INV_NO] = resObj;
          found[String(r.INV_NO).toUpperCase()] = resObj;
        }
        if (r.REF_NO) {
          found[r.REF_NO] = resObj;
          found[String(r.REF_NO).toUpperCase()] = resObj;
        }
      });
    } catch (e) {
      console.warn('[getInvoiceOutstandingBalances] TR_AC_HEADER primary error:', e);
    }

    // 2. Secondary fallback: TR_AC_INVDETAIL for any legacy items not in TR_AC_HEADER
    const missingInvs = list.filter(inv => !found[inv] && !found[inv.toUpperCase()]);
    if (missingInvs.length > 0) {
      const missingPlaceholders = missingInvs.map((_, i) => `:m_inv${i}`).join(',');
      const missingBinds: Record<string, any> = {
        cc: req.user.company_code,
        dc: div_code,
        has_ac: ac_code ? 1 : 0,
        ac: ac_code ? String(ac_code).trim() : '',
        is_payment: isPayment ? 1 : 0,
        is_receipt: isReceipt ? 1 : 0,
      };
      missingInvs.forEach((n, i) => (missingBinds[`m_inv${i}`] = n.trim().toUpperCase()));

      try {
        const invDetailRes = await conn.execute(
          `SELECT 
             inv.inv_no,
             MAX(inv.doc_no) AS doc_no,
             MAX(NVL(h.ref_no, NVL(h.ref_doc_no, ''))) AS ref_no,
             MAX(NVL(h.canceled, 'N')) AS canceled,
             NVL(ABS(MAX(CASE WHEN inv.indicator_origin = 'Y' AND inv.doc_type NOT IN ('CN', 'DN') THEN NVL(inv.lcur_amount, inv.amount_origin) ELSE 0 END)), 0) AS original_amount,
             NVL(SUM(CASE WHEN NVL(inv.indicator_origin, 'N') = 'N' OR inv.doc_type IN ('CN', 'DN') THEN ABS(inv.lcur_amount) ELSE 0 END), 0) AS paid_amount
           FROM TR_AC_INVDETAIL inv
           LEFT JOIN TR_AC_HEADER h
             ON h.company_code = inv.company_code
            AND (h.doc_no       = inv.doc_no OR h.doc_no = inv.inv_no)
           WHERE inv.company_code = :cc 
             AND (:dc IS NULL OR :dc = '' OR :dc = '*' OR UPPER(:dc) = 'ALL' OR inv.div_code = :dc) 
             AND NVL(h.canceled, 'N') = 'N'
             AND (:has_ac = 0 OR inv.ac_code = :ac OR h.ac_code = :ac)
             AND (
               (:is_receipt = 1 AND (inv.doc_type IN ('SI', 'SV', 'IV') OR h.doc_type IN ('SI', 'SV', 'IV')))
               OR (:is_payment = 1 AND (inv.doc_type IN ('PI', 'PO') OR h.doc_type IN ('PI', 'PO')))
               OR (:is_receipt = 0 AND :is_payment = 0)
             )
             AND (
               UPPER(TRIM(inv.inv_no)) IN (${missingPlaceholders}) 
               OR (inv.doc_no IS NOT NULL AND UPPER(TRIM(inv.doc_no)) IN (${missingPlaceholders}))
               OR (h.ref_no IS NOT NULL AND UPPER(TRIM(h.ref_no)) IN (${missingPlaceholders}))
             )
           GROUP BY inv.inv_no`,
          missingBinds,
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        (invDetailRes.rows || []).forEach((r: any) => {
          const isCanceled = String(r.CANCELED || '').trim().toUpperCase() === 'Y';
          if (isCanceled) return;

          const org = Number(r.ORIGINAL_AMOUNT || 0);
          const pd = Number(r.PAID_AMOUNT || 0);
          const out = Math.max(0, org - pd);
          if (org > 0) {
            const vendorBillNo = r.REF_NO ? String(r.REF_NO).trim() : String(r.INV_NO).trim();
            const voucherDocNo = String(r.DOC_NO || r.INV_NO).trim();
            const resObj = {
              inv_no: vendorBillNo,
              doc_no: voucherDocNo,
              ref_no: voucherDocNo,
              original_amount: org,
              paid_amount: pd,
              outstanding_amount: out,
              payment_percentage: org > 0 ? Math.round((pd / org) * 10000) / 100 : 0,
              is_fully_paid: out <= 0.001,
              is_cancelled: false,
            };
            if (r.INV_NO) {
              found[r.INV_NO] = resObj;
              found[String(r.INV_NO).toUpperCase()] = resObj;
            }
            if (r.DOC_NO) {
              found[r.DOC_NO] = resObj;
              found[String(r.DOC_NO).toUpperCase()] = resObj;
            }
            if (r.REF_NO) {
              found[r.REF_NO] = resObj;
              found[String(r.REF_NO).toUpperCase()] = resObj;
            }
          }
        });
      } catch (e) {
        console.warn('[getInvoiceOutstandingBalances] TR_AC_INVDETAIL fallback error:', e);
      }
    }

    // 3. Fallback to VW_INVOICE_OUTSTANDING ONLY if no ac_code and no doc_type filter is present
    // (VW_INVOICE_OUTSTANDING lacks account and doc_type columns, so it must NEVER be used when querying for a specific vendor/customer)
    if (!ac_code && !isPayment && !isReceipt) {
      const stillMissing = list.filter(inv => !found[inv] && !found[inv.toUpperCase()]);
      if (stillMissing.length > 0) {
        try {
          const viewPlaceholders = stillMissing.map((_, i) => `:v_inv${i}`).join(',');
          const viewBinds: Record<string, any> = { cc: req.user.company_code, dc: div_code };
          stillMissing.forEach((n, i) => (viewBinds[`v_inv${i}`] = n.trim().toUpperCase()));

          const result = await conn.execute(
            `SELECT o.*, h.ref_no 
             FROM VW_INVOICE_OUTSTANDING o
             LEFT JOIN TR_AC_HEADER h
               ON h.company_code = o.company_code
              AND h.doc_no       = o.inv_no
             WHERE o.company_code = :cc AND o.div_code = :dc AND UPPER(TRIM(o.inv_no)) IN (${viewPlaceholders})`,
            viewBinds,
            { outFormat: oracledb.OUT_FORMAT_OBJECT }
          );
          (result.rows || []).forEach((r: any) => {
            const out = Math.max(0, Number(r.OUTSTANDING_AMOUNT || 0));
            const org = Number(r.ORIGINAL_AMOUNT || 0);
            const pd = Number(r.PAID_AMOUNT || 0);
            const resObj = {
              inv_no: r.INV_NO,
              ref_no: r.REF_NO ?? '',
              original_amount: org,
              paid_amount: pd,
              outstanding_amount: out,
              payment_percentage: org > 0 ? Math.round((pd / org) * 10000) / 100 : 0,
              is_fully_paid: out <= 0.01,
            };
            if (r.INV_NO) {
              found[r.INV_NO] = resObj;
              found[String(r.INV_NO).toUpperCase()] = resObj;
            }
          });
        } catch (e) {
          // ignore view error
        }
      }
    }

    const balances = list.map(inv => found[inv] ?? { inv_no: inv, ref_no: '', original_amount: 0, paid_amount: 0, outstanding_amount: 0, payment_percentage: 0, is_fully_paid: true, error: 'Invoice not found' });
    res.json({ success: true, data: { balances, count: balances.length } });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getAccountLiveBalance = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { ac_code, div_code } = req.query;
    if (!ac_code) { res.status(400).json({ success: false, message: 'ac_code is required' }); return; }
    conn = await getConn(req);
    const binds: any = {
      cc: req.user.company_code,
      ac: String(ac_code).trim(),
    };
    let divFilter = '';
    if (div_code && div_code !== 'All' && div_code !== '*') {
      divFilter = 'AND d.div_code = :dc';
      binds.dc = String(div_code).trim();
    }
    const q = `
      SELECT NVL(SUM(d.lcur_amount * d.sign_ind), 0) AS balance
      FROM TR_AC_DETAIL d
      WHERE d.company_code = :cc AND d.ac_code = :ac ${divFilter}
        AND NOT EXISTS (
          SELECT 1 FROM TR_AC_HEADER h
          WHERE h.company_code = d.company_code
            AND h.doc_type     = d.doc_type
            AND h.doc_no       = d.doc_no
            AND NVL(h.canceled, 'N') = 'Y'
        )
    `;
    const result = await conn.execute(q, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    const bal = Number((result.rows?.[0] as any)?.BALANCE ?? 0);
    res.json({
      success: true,
      data: {
        ac_code: String(ac_code).trim(),
        balance: bal,
        formatted: Math.abs(bal).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 }),
        sign: bal >= 0 ? 'Dr' : 'Cr',
      }
    });
  } catch (err) { sendError(res, err); }
  finally { await closeConn(conn); }
};

export const getDocAccounts = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_id, hdr_dtl, div_code } = req.query;
    if (!doc_id || !hdr_dtl || !div_code) { res.status(400).json({ success: false, message: 'doc_id, hdr_dtl and div_code are required' }); return; }
    conn = await getConn(req);
    const result = await conn.execute(
      `BEGIN SP_GET_DOC_ACCOUNTS(:cc, :id, :hd, :dc, :cur); END;`,
      { cc: req.user.company_code, id: doc_id, hd: hdr_dtl, dc: div_code, cur: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR } },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const cursor = (result.outBinds as any).cur;
    const rows = await cursor.getRows(10000);
    await cursor.close();
    res.json({ success: true, data: rows });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const getLpoDoc = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);

    // ── Pagination ───────────────────────────────────────────────
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, parseInt(req.query.limit as string) || 10);
    const offset = (page - 1) * limit;

    // ── Base WHERE ───────────────────────────────────────────────
    let whereClause = `WHERE company_code = :company_code`;
    const binds: any = {
      company_code: req.user.company_code,
    };

    // ── div_code filter ──────────────────────────────────────────
    if (req.query.div_code) {
      whereClause += ` AND div_code = :div_code`;
      binds.div_code = req.query.div_code;
    }

    // ── Year / FY / Date Range filter ────────────────────────────
    if (req.query.from_date && req.query.to_date) {
      whereClause += ` AND doc_date BETWEEN TO_DATE(:fd, 'YYYY-MM-DD') AND TO_DATE(:td, 'YYYY-MM-DD')`;
      binds.fd = req.query.from_date;
      binds.td = req.query.to_date;
    } else if (req.query.fy_period) {
      whereClause += ` AND fy_period = :fy_period`;
      binds.fy_period = req.query.fy_period;
    } else if (req.query.year) {
      whereClause += ` AND EXTRACT(YEAR FROM doc_date) = :yr`;
      binds.yr = Number(req.query.year);
    } else {
      // Default → current calendar year
      whereClause += ` AND EXTRACT(YEAR FROM doc_date) = :yr`;
      binds.yr = new Date().getFullYear();
    }

    // ── Search filter ────────────────────────────────────────────
    const search = req.query.search as string;
    if (search?.trim()) {
      whereClause += `
        AND (
          UPPER(doc_no)          LIKE UPPER(:search)
          OR UPPER(party_name)   LIKE UPPER(:search)
          OR UPPER(ref_no)       LIKE UPPER(:search)
          OR UPPER(div_code)     LIKE UPPER(:search)
          OR UPPER(invoice_number) LIKE UPPER(:search)
        )
      `;
      binds.search = `%${search.trim()}%`;
    }

    // ── Specific field filters ────────────────────────────────────
    const allowedFields = [
      "doc_no", "doc_type", "div_code", "ac_code",
      "ref_no", "party_name", "final_approved",
      "last_action", "invoice_number", "canceled",
    ];
    allowedFields.forEach((field) => {
      if (req.query[field]) {
        const safeParam = `f_${field}`;
        whereClause += ` AND UPPER(${field}) = UPPER(:${safeParam})`;
        binds[safeParam] = req.query[field];
      }
    });

    // ── COUNT query ───────────────────────────────────────────────
    // Listing rows represent documents, even when the view joins several details.
    // Company is part of the key, so identical numbers owned by other companies
    // remain independent.
    const documentSource = `(
      SELECT ranked.* FROM (
        SELECT source.*,
               ROW_NUMBER() OVER (
                 PARTITION BY company_code, doc_type, doc_no
                 ORDER BY doc_date DESC NULLS LAST
               ) AS document_row_rank
        FROM VW_AC_LPO_HEADER_DETAIL source
        ${whereClause}
      ) ranked
      WHERE document_row_rank = 1
    )`;

    const countResult = await conn.execute(
      `SELECT COUNT(*) AS TOTAL_COUNT
       FROM ${documentSource}`,
      binds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    console.log("LPO count result:", countResult);

    const countRow = countResult.rows?.[0] as { TOTAL_COUNT?: number };
    const totalCount = countRow?.TOTAL_COUNT ?? 0;
    const totalPages = Math.ceil(totalCount / limit);

    // ── DATA query with pagination ────────────────────────────────
    const dataResult = await conn.execute(
      `SELECT *
       FROM ${documentSource}
       ORDER BY doc_date DESC, doc_no DESC, doc_type
       OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY`,
      { ...binds, offset, limit },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    console.log("LPO data result:", dataResult.rows?.length, "rows");

    const data = (dataResult.rows || []).map((row: any) => {
      const mapped: any = {};
      Object.keys(row).forEach((k) => {
        if (k.toLowerCase() !== "document_row_rank") mapped[k.toLowerCase()] = row[k];
      });
      return mapped;
    });

    res.json({
      success: true,
      data,
      pagination: {
        total: totalCount,
        total_pages: totalPages,
        page,
        limit,
        has_next: page < totalPages,
        has_prev: page > 1,
      },
    });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

// ── GET SINGLE LPO HEADER ────────────────────────────────────────────────────
export const getLPOHeader = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_no } = req.params;
    const { doc_type } = req.query;

    if (!doc_no || !doc_type) {
      res.status(400).json({ success: false, message: 'doc_no and doc_type are required' });
      console.log('Missing required parameters:', { doc_no, doc_type });
      return;
    }

    conn = await getConn(req);

    const result = await conn.execute(
      `SELECT *
       FROM   VW_AC_LPO_HEADER_DETAIL
       WHERE  company_code = :cc
         AND  doc_no       = :dn
         AND  doc_type     = :dt
        ORDER BY doc_no DESC`,
      {
        cc: req.user.company_code,
        dn: String(doc_no),
        dt: doc_type,
        // ...(div_code && { dc: div_code }),
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    if (!result.rows?.length) {
      res.status(404).json({ success: false, message: 'LPO document not found' });
      return;
    }

    const row = normalize([result.rows[0] as any])[0];
    res.json({ success: true, data: row });

  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};


// ── GET LPO DETAIL ─────────────────────────────────────────────────────
export const getLpoDetail = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_no } = req.params;
    const { doc_type } = req.query;

    // if (!doc_no || !doc_type ) {
    //   res.status(400).json({
    //     success: false,
    //     message: 'doc_no and doc_type are required',
    //   });
    //   console.log('Detailssssssssssss:', { doc_no, doc_type });
    //   return;
    // }

    conn = await getConn(req);

    const result = await conn.execute(
      `SELECT
          d.company_code,
          d.doc_type,
          d.doc_no,
          d.serial_no,
          d.doc_date,
          d.ac_code,
          m.ac_name,
          d.header_ac_code,
          d.remarks,
          d.amount,
          d.sign_ind,
          d.curr_code,
          d.ex_rate,
          d.lcur_amount,
          d.job_no,
          d.dept_code,
          d.qty,
          d.price,
          d.uom,
          d.prod_code,
          d.cost_code,
          d.qty_rcv,
          d.amount_rcv,
          d.other_remarks,
          d.item_remark,
          d.div_code,
          d.tx_cat_code,
          d.tx_compntcat_code_1,
          d.tx_compntcat_code_2,
          d.tx_compntcat_code_3,
          d.tx_compntcat_code_4,
          d.tx_compnt_perc_1,
          d.tx_compnt_perc_2,
          d.tx_compnt_perc_3,
          d.tx_compnt_perc_4,
          d.tx_compnt_amt_1,
          d.tx_compnt_amt_2,
          d.tx_compnt_amt_3,
          d.tx_compnt_amt_4,
          d.tx_compnt_lcuramt_1,
          d.tx_compnt_lcuramt_2,
          d.tx_compnt_lcuramt_3,
          d.tx_compnt_lcuramt_4,
          d.tx_compnt_1_expmt,
          d.tx_compnt_2_expmt,
          d.tx_compnt_3_expmt,
          d.tx_compnt_4_expmt,
          d.original_qty,
          d.edit_user,
          d.create_user
       FROM   TR_AC_LPO_DETAIL  d
       LEFT JOIN MS_ACCODES m
              ON m.company_code = d.company_code
             AND m.ac_code = d.ac_code
       WHERE  d.company_code        = :cc
         AND  d.doc_type            = :dt
         AND  (
                d.doc_no = :dn
                OR EXISTS (
                  SELECT 1
                  FROM VW_AC_LPO_HEADER_DETAIL h
                  WHERE h.company_code = d.company_code
                    AND h.doc_type = d.doc_type
                    AND h.doc_no = :dn
                    AND d.doc_no = h.doc_type || h.fy_period
                                   || h.div_code || SUBSTR(h.doc_no, -5)
                )
              )
         AND  NVL(d.cancelled, 'N') = 'N'
       ORDER BY d.serial_no`,
      {
        cc: req.user.company_code,
        dn: String(doc_no),
        dt: doc_type
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    res.json({
      success: true,
      data: normalize(result.rows as any[] || []),
      count: result.rows?.length ?? 0,
    });
    console.log('Fetched LPO details:', result.rows?.length ?? 0, 'rows');

  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};


// ── GET LPO PRINT (header + details + company) ─────────────────────────────
export const getLPOPrint = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_no } = req.params;
    const { doc_type } = req.query;
    if (!doc_no || !doc_type) { res.status(400).json({ success: false, message: 'doc_no and doc_type are required' }); return; }
    conn = await getConn(req);

    // header
    const hdr = await conn.execute(
      `SELECT * FROM VW_AC_LPO_HEADER_DETAIL WHERE company_code = :cc AND doc_no = :dn AND doc_type = :dt`,
      { cc: req.user.company_code, dn: String(doc_no), dt: doc_type },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    if (!hdr.rows || hdr.rows.length === 0) { res.status(404).json({ success: false, message: 'LPO document not found' }); return; }
    const header = normalize([hdr.rows[0] as any])[0];

    // details
    const det = await conn.execute(
      `SELECT d.company_code,d.doc_type,d.doc_no,d.serial_no,d.doc_date,d.ac_code,m.ac_name,d.header_ac_code,d.remarks,d.amount,d.sign_ind,d.curr_code,d.ex_rate,d.lcur_amount,d.job_no,d.dept_code,d.qty,d.price,d.uom,d.prod_code,d.cost_code,d.qty_rcv,d.amount_rcv,d.other_remarks,d.item_remark,d.div_code,d.tx_cat_code,d.tx_compntcat_code_1,d.tx_compntcat_code_2,d.tx_compntcat_code_3,d.tx_compntcat_code_4,d.tx_compnt_perc_1,d.tx_compnt_perc_2,d.tx_compnt_perc_3,d.tx_compnt_perc_4,d.tx_compnt_amt_1,d.tx_compnt_amt_2,d.tx_compnt_amt_3,d.tx_compnt_amt_4,d.tx_compnt_lcuramt_1,d.tx_compnt_lcuramt_2,d.tx_compnt_lcuramt_3,d.tx_compnt_lcuramt_4,d.tx_compnt_1_expmt,d.tx_compnt_2_expmt,d.tx_compnt_3_expmt,d.tx_compnt_4_expmt
       FROM TR_AC_LPO_DETAIL d
       LEFT JOIN MS_ACCODES m
              ON m.company_code = d.company_code
             AND m.ac_code = d.ac_code
       WHERE d.company_code = :cc
         AND d.doc_type = :dt
         AND (d.doc_no = :dn
              OR d.doc_no = :dt || :fy || :dv || SUBSTR(:dn, -5))
         AND NVL(d.cancelled,'N') = 'N'
       ORDER BY d.serial_no`,
      { cc: req.user.company_code, dn: String(doc_no), dt: doc_type, fy: header.fy_period, dv: header.div_code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const details = normalize(det.rows as any[] || []);

    // company info
    const comp = await conn.execute(
      `SELECT * FROM MS_COMPANYINFO WHERE company_code = :cc`,
      { cc: req.user.company_code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const company = (comp.rows && comp.rows[0]) ? (comp.rows[0] as any) : null;

    res.json({ success: true, data: { header, details, company } });
  } catch (err) { sendError(res, err); } finally { await closeConn(conn); }
};

export const createBulkTransactionDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const user: IUser = req.user;
    const { error } = chequePaymentSchema(req.body, user.company_code, true);
    if (error) { res.status(400).json({ success: false, message: error.message }); return; }
    conn = await getConn(req);
    await conn.executeMany(
      `BEGIN SP_BULK_INSERT_HEADER_SINGLE(:cc, :dn, :dt, :dc, :dd, :ac, :lu); END;`,
      (req.body as any[]).map((d: any) => ({
        cc: user.company_code, dn: d.doc_no, dt: d.doc_type,
        dc: d.div_code, dd: toDate(d.doc_date), ac: d.ac_code ?? null,
        lu: user.loginid,
      }))
    );
    await conn.commit();
    res.json({ success: true, message: 'Document ' + constants.MESSAGES.IMPORTED_SUCCESSFULLY });
  } catch (err: any) {
    if (conn) try { await conn.rollback(); } catch { }
    sendError(res, err);
  } finally { await closeConn(conn); }
};

export const createChequePaymentDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    // If client incorrectly passes doc_no as 0 (merge/artifact), remove it so DB generates a new doc_no
    if (typeof req.body.doc_no === 'number') req.body.doc_no = String(req.body.doc_no);
    if (req.body.doc_no === 0 || req.body.doc_no === '0') delete req.body.doc_no;
    console.log('createChequePaymentDocument payload preview:', { doc_no: req.body.doc_no, doc_type: req.body.doc_type, div_code: req.body.div_code });
    // Remove transient UI fields that Joi schema doesn't allow
    if (req.body.div_name !== undefined) delete req.body.div_name;
    // Normalize children.invoice entries so required fields exist for validation
    if (req.body.children && Array.isArray(req.body.children.invoice)) {
      const allowedInvoiceFields = [
        'doc_date', 'ac_code', 'IsDeletable', 'serial_no', 'dtl_sr_no', 'doc_no', 'doc_type', 'div_code',
        'company_code', 'sign_ind', 'inv_no', 'inv_date', 'due_date', 'chq_date', 'chq_bank', 'chq_no',
        'inv_amt', 'indicator_origin', 'amount_origin', 'c_bal_amt_org', 'amount', 'lcur_amount',
        'curr_code', 'ex_rate', 'c_curr_amt', 'ref_no'
      ];
      req.body.children.invoice = req.body.children.invoice.map((inv: any) => {
        const out: any = {};
        for (const k of allowedInvoiceFields) {
          if (inv[k] !== undefined) out[k] = inv[k];
        }
        out.company_code = out.company_code ?? req.user.company_code;
        // coerce numeric doc_no to string if present
        if (out.doc_no == null) out.doc_no = '';
        else if (typeof out.doc_no === 'number') out.doc_no = String(out.doc_no);
        return out;
      });
    }
    // Normalize children.job entries
    if (req.body.children && Array.isArray(req.body.children.job)) {
      req.body.children.job = req.body.children.job.map((j: any) => ({
        ...j,
        company_code: j.company_code ?? req.user.company_code,
        ac_code: j.ac_code ?? req.body.ac_code ?? (Array.isArray(req.body.detail) && req.body.detail[0]?.ac_code) ?? null,
      }));
    }
    // Normalize children.expense entries
    if (req.body.children && Array.isArray(req.body.children.expense)) {
      req.body.children.expense = req.body.children.expense.map((e: any) => ({
        ...e,
        company_code: e.company_code ?? req.user.company_code,
        ac_code: e.ac_code ?? req.body.ac_code ?? (Array.isArray(req.body.detail) && req.body.detail[0]?.ac_code) ?? null,
      }));
    }
    if (req.body.div_name !== undefined) delete req.body.div_name;
    // Normalize detail entries so required fields exist for validation
    if (Array.isArray(req.body.detail)) {
      req.body.detail = req.body.detail.map((d: any) => ({
        ...d,
        company_code: d.company_code ?? req.user.company_code,
        doc_no: d.doc_no == null ? '' : (typeof d.doc_no === 'number' ? String(d.doc_no) : d.doc_no),
      }));
    }
    const { error } = chequePaymentSchema(req.body);
    if (error) { res.status(400).json({ success: false, message: error.message }); return; }

    const { detail = [], children = {}, files = [], ...h } = req.body;
    conn = await getConn(req);

    // PowerBuilder Rule (uo_ac_payment.sru): Cheque No Duplicate Check for BP (Bank Payment)
    if (h.doc_type === 'BP' && h.cheque_no && h.bank_ac_code) {
      const chqTrimmed = String(h.cheque_no).trim();
      const chqDupRes: any = await conn.execute(
        `SELECT doc_no, doc_date 
         FROM TR_AC_HEADER
         WHERE company_code = :cc
           AND doc_type = 'BP'
           AND bank_ac_code = :bk
           AND UPPER(TRIM(cheque_no)) = UPPER(:cn)
           AND NVL(canceled, 'N') <> 'Y'
           AND ROWNUM = 1`,
        {
          cc: req.user.company_code,
          bk: String(h.bank_ac_code).trim(),
          cn: chqTrimmed,
        },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (chqDupRes.rows && chqDupRes.rows.length > 0) {
        const existing = chqDupRes.rows[0];
        res.status(400).json({
          success: false,
          message: `Cheque # "${chqTrimmed}" has already been issued from this bank account in Bank Payment (${existing.DOC_NO || existing.doc_no}). Duplicate cheque numbers are not allowed.`,
        });
        return;
      }
    }

    // Step 1 — call header SP, get generated doc_no
    const hdrResult = await conn.execute(
      `BEGIN SP_CREATE_CHQ_HEADER(
        :cc, :dv, :dt, :dd, :ac, :bk, :rn, :rd, :rm,:pa , :pp,:pf,
        :cu, :er, :cn, :cd, :ap, :cb, :pt, :ln, :ld, :lu,
        :doc_no
      ); END;`,
      {
        cc: req.user.company_code, dv: h.div_code,
        dt: h.doc_type, dd: toDate(h.doc_date),
        ac: h.ac_code ?? null, bk: h.bank_ac_code ?? null,
        rn: h.ref_no ?? null, rd: toDate(h.ref_date),
        rm: h.remarks ?? null, 
        pa: h.party_address ?? null,
        pp: h.party_phone ?? null, pf: h.party_fax ?? null,
        cu: h.curr_code ?? null,
        er: h.ex_rate ?? null, cn: h.cheque_no ?? null,
        cd: toDate(h.cheque_date), ap: h.ac_payee ?? null,
        cb: h.cheque_bank ?? null, pt: h.payment_terms ?? null,
        ln: h.lpo_no ?? null, ld: toDate(h.lpo_date),
        lu: req.user.loginid,
        doc_no: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
      }
    );

    const doc_no = (hdrResult.outBinds as any).doc_no;
    if (!doc_no) throw new Error('Failed to generate document number');

    // Step 2 — insert all children via _SINGLE SPs, then commit
    const isPayment = ['BP', 'BR', 'CR', 'CP', 'CN', 'DN'].includes(h.doc_type);
    const enrichedDetail = (detail ?? []).map((d: any) => ({
      ...d,
      cheque_no: d.cheque_no ?? h.cheque_no ?? null,
      cheque_date: d.cheque_date ?? h.cheque_date ?? null,
      chq_no: d.chq_no ?? d.cheque_no ?? h.cheque_no ?? null,
      chq_date: d.chq_date ?? d.cheque_date ?? h.cheque_date ?? null,
      cheque_desc: d.cheque_desc ?? h.remarks ?? null,
    }));

    await spInsertAllChildren(conn, req.user.company_code, h.doc_type, doc_no, h.div_code, h.curr_code, h.ex_rate, isPayment, req.user.loginid, enrichedDetail, children, files);

    // Rebuild txn control row on same connection and commit
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :lu); END;`,
      { cc: req.user.company_code, dt: h.doc_type, dn: doc_no, lu: req.user.loginid }
    );
    await finalizeLegacyPosting(conn, req, h.doc_type, String(doc_no));

    // PowerBuilder SP_AUTO_CREATE_JV compliance: Mark AUTO_REVERSE = 'Y' on reversal & source provisional JV
    if (h.doc_type === 'RJV') {
      try {
        await conn.execute(
          `UPDATE TR_AC_HEADER SET AUTO_REVERSE = 'Y' WHERE COMPANY_CODE = :cc AND DOC_TYPE = 'RJV' AND (DOC_NO = :dn OR TO_CHAR(DOC_NO) = :dn)`,
          { cc: req.user.company_code, dn: String(doc_no) }
        );
        const refDoc = String(h.ref_doc_no || (req.body as any).ref_no || '').trim();
        if (refDoc) {
          await conn.execute(
            `UPDATE TR_AC_HEADER SET AUTO_REVERSE = 'Y' WHERE COMPANY_CODE = :cc AND DOC_TYPE IN ('RJV', 'PJV') AND (DOC_NO = :rn OR TO_CHAR(DOC_NO) = :rn)`,
            { cc: req.user.company_code, rn: refDoc }
          );
        }
      } catch (revErr) {
        console.warn('Failed to update AUTO_REVERSE flags on RJV creation:', revErr);
      }
    }

    await conn.commit();

    console.log(`Created document ${h.doc_type} ${doc_no} with ${detail.length} detail rows, ${children.invoice?.length ?? 0} invoice rows, ${children.job?.length ?? 0} job rows and ${children.expense?.length ?? 0} expense rows`);

    res.status(201).json({
      success: true,
      message: constants.MESSAGES.CREATED_SUCCESSFULLY,
      data: { doc_no, doc_type: h.doc_type }
    });
  } catch (err: any) {
    if (conn) try { await conn.rollback(); } catch { }
    sendError(res, err);
  } finally { await closeConn(conn); }
};

export const createChequePaymentStoreProcess = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    await callSpAcTxnControl(req.user.company_code, req.body.doc_type, req.body.doc_no, req.user.loginid);
    res.json({ success: true, data: constants.MESSAGES.STORE_PROCESS });
  } catch (err: any) { sendError(res, err); }
};

export const updateChequePaymentDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    if (typeof req.body.doc_no === 'number') req.body.doc_no = String(req.body.doc_no);
    // Remove transient UI fields that Joi schema doesn't allow
    if (req.body.div_name !== undefined) delete req.body.div_name;
    // Normalize children.invoice entries so required fields exist for validation
    if (req.body.children && Array.isArray(req.body.children.invoice)) {
      const allowedInvoiceFields = [
        'doc_date', 'ac_code', 'IsDeletable', 'serial_no', 'dtl_sr_no', 'doc_no', 'doc_type', 'div_code',
        'company_code', 'sign_ind', 'inv_no', 'inv_date', 'due_date', 'chq_date', 'chq_bank', 'chq_no',
        'inv_amt', 'indicator_origin', 'amount_origin', 'c_bal_amt_org', 'amount', 'lcur_amount',
        'curr_code', 'ex_rate', 'c_curr_amt', 'ref_no'
      ];
      req.body.children.invoice = req.body.children.invoice.map((inv: any) => {
        const out: any = {};
        for (const k of allowedInvoiceFields) {
          if (inv[k] !== undefined) out[k] = inv[k];
        }
        out.company_code = out.company_code ?? req.user.company_code;
        if (out.doc_no == null) out.doc_no = '';
        else if (typeof out.doc_no === 'number') out.doc_no = String(out.doc_no);
        return out;
      });
    }
    // Normalize children.job entries
    if (req.body.children && Array.isArray(req.body.children.job)) {
      req.body.children.job = req.body.children.job.map((j: any) => ({
        ...j,
        company_code: j.company_code ?? req.user.company_code,
        ac_code: j.ac_code ?? req.body.ac_code ?? (Array.isArray(req.body.detail) && req.body.detail[0]?.ac_code) ?? null,
      }));
    }
    // Normalize children.expense entries
    if (req.body.children && Array.isArray(req.body.children.expense)) {
      req.body.children.expense = req.body.children.expense.map((e: any) => ({
        ...e,
        company_code: e.company_code ?? req.user.company_code,
        ac_code: e.ac_code ?? req.body.ac_code ?? (Array.isArray(req.body.detail) && req.body.detail[0]?.ac_code) ?? null,
      }));
    }
    // Normalize detail entries so required fields exist for validation
    if (Array.isArray(req.body.detail)) {
      req.body.detail = req.body.detail.map((d: any) => ({
        ...d,
        company_code: d.company_code ?? req.user.company_code,
        doc_no: d.doc_no == null ? '' : (typeof d.doc_no === 'number' ? String(d.doc_no) : d.doc_no),
      }));
    }
    const { error } = chequePaymentSchema(req.body);
    if (error) { res.status(400).json({ success: false, message: error.message }); return; }

    const { detail = [], children = {}, files = [], ...h } = req.body;
    if (!h.doc_no) { res.status(400).json({ success: false, message: 'Missing doc_no in request' }); return; }

    conn = await getConn(req);

    // PowerBuilder Rule (uo_ac_payment.sru): Cheque No Duplicate Check for BP (Bank Payment)
    if (h.doc_type === 'BP' && h.cheque_no && h.bank_ac_code) {
      const chqTrimmed = String(h.cheque_no).trim();
      const chqDupRes: any = await conn.execute(
        `SELECT doc_no, doc_date 
         FROM TR_AC_HEADER
         WHERE company_code = :cc
           AND doc_type = 'BP'
           AND bank_ac_code = :bk
           AND UPPER(TRIM(cheque_no)) = UPPER(:cn)
           AND NVL(canceled, 'N') <> 'Y'
           AND TO_CHAR(doc_no) <> :dn
           AND ROWNUM = 1`,
        {
          cc: req.user.company_code,
          bk: String(h.bank_ac_code).trim(),
          cn: chqTrimmed,
          dn: String(h.doc_no).trim(),
        },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (chqDupRes.rows && chqDupRes.rows.length > 0) {
        const existing = chqDupRes.rows[0];
        res.status(400).json({
          success: false,
          message: `Cheque # "${chqTrimmed}" has already been issued from this bank account in Bank Payment (${existing.DOC_NO || existing.doc_no}). Duplicate cheque numbers are not allowed.`,
        });
        return;
      }
    }

    // Step 1 — update header + delete existing children via SP
    await conn.execute(
      `BEGIN SP_UPDATE_CHQ_PAYMENT_HEADER(
        :cc, :dn, :dt, :dv, :ac, :bk, :rn, :rd,
        :rm, :pa , :pp,:pf,:cu, :er, :cn, :cd, :ca, :pt, :ln, :ld, :lu
      ); END;`,
      {
        cc: req.user.company_code, dn: h.doc_no, dt: h.doc_type, dv: h.div_code,
        ac: h.ac_code ?? null, bk: h.bank_ac_code ?? null,
        rn: h.ref_no ?? null, rd: toDate(h.ref_date),
        rm: h.remarks ?? null, pa: h.party_address ?? null,
        pp: h.party_phone ?? null, pf: h.party_fax ?? null,
        cu: h.curr_code ?? null, er: h.ex_rate ?? null,
        cn: h.cheque_no ?? null, cd: toDate(h.cheque_date),
        ca: h.canceled ?? null, pt: h.payment_terms ?? null,
        ln: h.lpo_no ?? null, ld: toDate(h.lpo_date), lu: req.user.loginid,
      }
    );

    // Step 2 — recalculate LCUR_AMOUNT for invoices based on updated amount
    const exRate = h.ex_rate ?? 1;
    const updatedInvoices = (children.invoice ?? []).map((inv: any) => ({
      ...inv,
      lcur_amount: Math.abs(Number(inv.amount ?? inv.lcur_amount ?? 0)),
    }));
    const updatedChildren = {
      ...children,
      invoice: updatedInvoices,
    };

    const isPayment = ['BP', 'BR', 'CR', 'CP', 'CN', 'DN'].includes(h.doc_type);
    const enrichedDetail = (detail ?? []).map((d: any) => ({
      ...d,
      cheque_no: d.cheque_no ?? h.cheque_no ?? null,
      cheque_date: d.cheque_date ?? h.cheque_date ?? null,
      chq_no: d.chq_no ?? d.cheque_no ?? h.cheque_no ?? null,
      chq_date: d.chq_date ?? d.cheque_date ?? h.cheque_date ?? null,
      cheque_desc: d.cheque_desc ?? h.remarks ?? null,
    }));

    await spInsertAllChildren(conn, req.user.company_code, h.doc_type, h.doc_no, h.div_code, h.curr_code, exRate, isPayment, req.user.loginid, enrichedDetail, updatedChildren, files);

    // Step 4 — rebuild txn control row on same connection and commit
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :lu); END;`,
      { cc: req.user.company_code, dt: h.doc_type, dn: h.doc_no, lu: req.user.loginid }
    );
    await finalizeLegacyPosting(conn, req, h.doc_type, String(h.doc_no));
    await conn.commit();

    res.json({
      success: true,
      message: constants.MESSAGES.UPDATED_SUCCESSFULLY,
      data: { doc_no: h.doc_no, doc_type: h.doc_type }
    });
  } catch (err: any) {
    if (conn) try { await conn.rollback(); } catch { }
    sendError(res, err);
  } finally { await closeConn(conn); }
};

export const createPurchaseDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    if ((req.body as any).address && !(req.body as any).party_address)
      (req.body as any).party_address = (req.body as any).address;
    if ((req.body as any).phone && !(req.body as any).party_phone)
      (req.body as any).party_phone = (req.body as any).phone;

    delete (req.body as any).doc_no;

    const { error, value: v } = purchaseSchema(req.body);
    if (error) {
      res.status(400).json({ success: false, message: error.message });
      return;
    }

    conn = await getConn(req);

    // Period Lock & Current Financial Period Validation
    try {
      const activeFyRes: any = await conn.execute(
        `SELECT 
           v.ac_fy_period,
           p.date_from AS fy_date_from,
           p.date_to AS fy_date_to,
           s.financial_yr_start,
           s.financial_yr_end,
           s.doc_edit_from,
           s.doc_edit_to,
           s.doc_date_editable
         FROM VW_COMPANY_INFO v
         LEFT JOIN MS_FY_PERIOD p 
           ON p.company_code = v.company_code 
          AND p.fy_period = TO_CHAR(v.ac_fy_period)
         LEFT JOIN MS_AC_SETUP s
           ON s.company_code = v.company_code
         WHERE v.company_code = :cc`,
        { cc: req.user.company_code },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const fyInfo = activeFyRes.rows?.[0] || {};
      const currentFy = String(fyInfo.AC_FY_PERIOD || '226');
      const docDateStr = String(v.doc_date || '').slice(0, 10);
      const fyFrom = fyInfo.FY_DATE_FROM ? new Date(fyInfo.FY_DATE_FROM).toISOString().slice(0, 10) : null;
      const fyTo = fyInfo.FY_DATE_TO ? new Date(fyInfo.FY_DATE_TO).toISOString().slice(0, 10) : null;
      const editFrom = fyInfo.DOC_EDIT_FROM ? new Date(fyInfo.DOC_EDIT_FROM).toISOString().slice(0, 10) : null;

      if (fyFrom && fyTo && (docDateStr < fyFrom || docDateStr > fyTo)) {
        res.status(400).json({
          success: false,
          message: `Transaction entry is allowed only in current financial period ${currentFy} (${fyFrom} to ${fyTo}). Selected date ${docDateStr} is in an invalid financial period.`
        });
        return;
      }
      if (editFrom && docDateStr < editFrom) {
        res.status(400).json({
          success: false,
          message: `Account period is locked prior to ${editFrom}. Backdated entry is not allowed.`
        });
        return;
      }
    } catch (fyErr) {
      console.warn('[createPurchaseDocument] FY validation warning:', fyErr);
    }

    // Duplicate Freight Job Purchase Booking Validation
    if (v.doc_type === 'PI' && Array.isArray(v.detail)) {
      const jobNos = Array.from(new Set(
        v.detail.map((d: any) => String(d.job_no || '').trim()).filter(Boolean)
      ));
      for (const jNo of jobNos) {
        const checkBooked: any = await conn.execute(
          `SELECT h.doc_no, d.remarks, d.amount, d.lcur_amount
           FROM TR_AC_DETAIL d
           JOIN TR_AC_HEADER h
             ON h.company_code = d.company_code
            AND h.doc_type = d.doc_type
            AND h.doc_no = d.doc_no
            AND NVL(h.canceled, 'N') = 'N'
           WHERE h.company_code = :cc
             AND h.doc_type = 'PI'
             AND d.job_no = :job_no
             AND d.serial_no < 9000`,
          { cc: req.user.company_code, job_no: String(jNo) },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        if (checkBooked.rows && checkBooked.rows.length > 0) {
          const bookedDoc = (checkBooked.rows[0] as any).DOC_NO;
          res.status(400).json({
            success: false,
            message: `Job ${jNo} has already been booked in Purchase Invoice (${bookedDoc}). Duplicate purchase booking is completely blocked.`
          });
          return;
        }
      }
    }

    // PB Logic Validation: Check for duplicate Supplier Invoice # (ref_no) for PI
    if (v.doc_type === 'PI' && (v.ref_no?.trim() || v.inv_no?.trim())) {
      const checkRef = (v.ref_no?.trim() || v.inv_no?.trim())!;
      const checkDup: any = await conn.execute(
        `SELECT doc_no, ref_no, invoice_number FROM TR_AC_HEADER
         WHERE company_code = :cc AND doc_type = 'PI' AND ac_code = :ac
           AND (UPPER(TRIM(ref_no)) = UPPER(TRIM(:ref)) OR UPPER(TRIM(invoice_number)) = UPPER(TRIM(:ref)))
           AND NVL(canceled, 'N') <> 'Y'`,
        { cc: req.user.company_code, ac: v.ac_code, ref: checkRef },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (checkDup.rows && checkDup.rows.length > 0) {
        const existingDocNo = checkDup.rows[0].DOC_NO || checkDup.rows[0].doc_no;
        res.status(400).json({
          success: false,
          message: `Supplier Invoice # [${checkRef}] already exists for this vendor (Voucher #${existingDocNo}). Duplicate invoice numbers are not allowed.`
        });
        return;
      }
    }

    // Step 1 — create header, get generated doc_no
    const result = await conn.execute(
      `BEGIN SP_CREATE_PURCHASE_HEADER(
        :cc, :dv, :dt, :dd, :ac, :cu, :er, :rm, :pa, :pp, :rn,
        :lu, :inv_dt, :pf, :pt, :tcc, :tc, :te, :ref, :pno, :ino
      ); END;`,
      {
        cc: req.user.company_code,
        dv: v.div_code,
        dt: v.doc_type,
        dd: toDate(v.doc_date),
        ac: v.ac_code,
        cu: v.curr_code,
        er: v.ex_rate,
        rm: v.remarks ?? null,
        pa: v.party_address ?? null,
        pp: v.party_phone ?? null,
        rn: v.ref_doc_no ?? null,
        lu: req.user.loginid,
        inv_dt: toDate(v.inv_date || v.doc_date),
        pf: v.party_fax ?? null,
        pt: v.payment_terms ?? null,
        tcc: v.tx_cat_code ?? null,
        tc: v.tx_compntcat_code_1 ?? null,
        te: v.tx_compnt_1_expmt ?? null,
        ref: v.ref_no ?? null,
        pno: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
        ino: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
      }
    );

    const { pno: purchase_no, ino: invoice_no } = result.outBinds as any;
    if (!purchase_no) throw new Error('Failed to generate purchase document number');

    // Step 2 — update invoice number on header if user provided one
    try {
      const userInvNo = v.inv_no?.trim() || null;
      const invToSet = userInvNo || invoice_no || purchase_no;
      await conn.execute(
        `BEGIN PROC_UPDATE_HEADER_INVOICE_NO(:p_company_code, :p_doc_no, :p_doc_type, :p_inv_no, :p_status, :p_message); END;`,
        {
          p_company_code: req.user.company_code,
          p_doc_no: purchase_no,
          p_doc_type: v.doc_type,
          p_inv_no: invToSet,
          p_status: { dir: oracledb.BIND_OUT, type: oracledb.STRING },
          p_message: { dir: oracledb.BIND_OUT, type: oracledb.STRING }
        }
      );
    } catch (uerr) {
      console.warn('Failed to update TR_AC_HEADER.INVOICE_NUMBER:', uerr);
    }

    // Step 3 — insert detail rows (auto-generates 9010 tax row inside SP)
    const purchaseRoundOffAc = await getRoundOffAc(conn, req.user.company_code, v.doc_type);
    await spInsertDetailRows(
      conn, req.user.company_code, v.doc_type, purchase_no,
      applyRoundOff(v.detail ?? [], purchaseRoundOffAc), req.user.loginid
    );

    // Step 4 — aggregate invoice rows from detail
    if (v.detail?.length) {
      await conn.execute(
        `BEGIN SP_INSERT_PURCHASE_INVOICE_SINGLE_AGG(:cc, :dt, :dn, :lu); END;`,
        { cc: req.user.company_code, dt: v.doc_type, dn: purchase_no, lu: req.user.loginid }
      );
    }

    // Step 5 — rebuild 9001 control row (same connection, no new conn needed)
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :lu); END;`,
      { cc: req.user.company_code, dt: v.doc_type, dn: purchase_no, lu: req.user.loginid }
    );

    await finalizeLegacyPosting(conn, req, v.doc_type, String(purchase_no));
    await conn.commit();

    // *** Response always reached on success ***
    res.status(201).json({
      success: true,
      message: constants.MESSAGES.CREATED_SUCCESSFULLY,
      data: {
        purchase_doc_no: purchase_no,
        invoice_doc_no:  invoice_no,
      }
    });

  } catch (err: any) {
    if (conn) try { await conn.rollback(); } catch { }
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

export const createSalesDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { error, value: v } = salesSchema(req.body);
    if (error) {
      res.status(400).json({ success: false, message: error.message });
      return;
    }

    conn = await getConn(req);

    const rawTe    = v.tx_compnt_1_expmt;
    const teNorm   = expmtToChar(rawTe);
    const teFinal  = teNorm == null ? null : String(teNorm).charAt(0);
    const teBind   = teFinal == null ? null : String(teFinal).substring(0, 1);

    // Step 1 — create header, get generated doc_no
    const result = await conn.execute(
      `BEGIN SP_CREATE_SALES_HEADER(
        :cc, :dv, :dt, :dd, :ac, :cu, :er, :rm,
        :sc, :se, :lu, :pa, :pp, :rn, :pf, :pt,
        :tcc, :tc, :te, :inv_dt, :sno, :ino
      ); END;`,
      {
        cc:     req.user.company_code,
        dv:     v.div_code,
        dt:     v.doc_type,
        dd:     toDate(v.doc_date),
        ac:     v.ac_code,
        cu:     v.curr_code,
        er:     v.ex_rate,
        rm:     v.remarks ?? null,
        sc:     v.salesman_code ?? null,
        se:     v.sector_code   ?? null,
        lu:     req.user.loginid,
        pa:     v.party_address ?? null,
        pp:     v.party_phone   ?? null,
        rn:     v.ref_no        ?? null,
        pf:     v.party_fax     ?? null,
        pt:     v.payment_terms ?? null,
        tcc:    v.tx_cat_code          ?? null,
        tc:     v.tx_compntcat_code_1  ?? null,
        te:     teBind,
        inv_dt: toDate(v.inv_date || v.doc_date),
        sno: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
        ino: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
      }
    );

    const { sno: sales_no, ino: invoice_no } = result.outBinds as any;
    if (!sales_no) throw new Error('Failed to generate sales document number');

    // Step 2 — insert detail rows (auto-generates 9010 tax row inside SP)
    const salesRoundOffAc = await getRoundOffAc(conn, req.user.company_code, v.doc_type);
    await spInsertDetailRows(
      conn, req.user.company_code, v.doc_type, sales_no,
      applyRoundOff(v.detail ?? [], salesRoundOffAc), req.user.loginid
    );

    // Step 3 — aggregate invoice rows from detail
    if (v.detail?.length) {
      await conn.execute(
        `BEGIN SP_INSERT_SALES_INVOICE_SINGLE_AGG(:cc, :dt, :dn, :lu); END;`,
        { cc: req.user.company_code, dt: v.doc_type, dn: sales_no, lu: req.user.loginid }
      );
    }

    // Step 4 — rebuild 9001 control row (same connection)
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :lu); END;`,
      { cc: req.user.company_code, dt: v.doc_type, dn: sales_no, lu: req.user.loginid }
    );

    await finalizeLegacyPosting(conn, req, v.doc_type, String(sales_no));
    await conn.commit();

    // *** Response always reached on success ***
    res.status(201).json({
      success: true,
      message: constants.MESSAGES.CREATED_SUCCESSFULLY,
      data: {
        purchase_doc_no: sales_no,
        invoice_doc_no:  invoice_no,
      }
    });

  } catch (err: any) {
    if (conn) try { await conn.rollback(); } catch { }
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

export const createLPODocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { error, value: v } = LpoSchema(req.body);
    if (error) { res.status(400).json({ success: false, message: error.message }); return; }

    conn = await getConn(req);

const fyError = await validateLpoFinancialYear(
  conn,
  req.user.company_code,
  v.doc_date
);

if (fyError) {
  res.status(400).json({
    success: false,
    message: fyError
  });
  return;
}

const result = await conn.execute(
  `BEGIN SP_CREATE_LPO_HEADER(
    :cc,:dv,:dt,:dd,:ac,:cu,:er,:rm,:lu,
    :pa,:pn,:pp,:pf,:de,:di,:dm,:dc,
    :pt,:dtm,:cp,:rn,:rd,:ar,:tcc,:tc,:pdo,:dn
  ); END;`,
      {
        cc: req.user.company_code,
        dv: v.div_code,
        dt: v.doc_type,
        dd: toDate(v.doc_date),
        ac: v.ac_code,
        cu: v.curr_code,
        er: v.ex_rate,
        rm: v.remarks ?? null,
        lu: req.user.loginid,
        pa: v.party_address,
        pn: v.party_name,
        pp: v.party_phone,
        pf: v.party_fax,
        de: v.dlvr_email,
        di: v.delivery_to,
        dm: v.dlvr_mobile,
        dc: v.dlvr_contact,
        pt: v.payment_terms,
        dtm: v.dlvr_term,
        cp: v.credit_period,
        rn: v.ref_no,
        rd: toDate(v.ref_date),
        ar: v.app_ref_no,
        pdo: v.pdo_type,          
        tcc: v.tx_cat_code,
        tc: v.tx_compntcat_code_1 ?? null,

        dn: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 50 },
      }
    );
    console.log('SP_LPO_HEADER result:', result.outBinds);

    const doc_no = (result.outBinds as any).dn;

    if (v.detail?.length) {
      await conn.executeMany(
        LPO_DETAIL_INSERT_SQL,
        v.detail.map((d: any, i: number) =>
          buildLpoDetailBindings(d, v, req.user.company_code, v.doc_type, doc_no, i)
        )
      );
      console.log(`Inserted ${v.detail.length} LPO detail rows for document ${doc_no}`);
    }

    await conn.commit();
    res.status(201).json({ success: true, message: 'LPO created successfully', data: { purchase_doc_no: doc_no } });
  } catch (err: any) {
    if (conn) try { await conn.rollback(); } catch { }
    sendError(res, err);
  } finally { await closeConn(conn); }
};

export const updateLPODocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;

  try {
    const { doc_no, doc_type } = req.body;
    if (!doc_no || !doc_type) {
      res.status(400).json({
        success: false,
        message: 'doc_no and doc_type are required'
      });
      return;
    }

    conn = await getConn(req);

    // Fetch existing header (VERY IMPORTANT for partial update)
    const existing = await conn.execute(
      `SELECT * FROM TR_AC_LPO_HEADER
       WHERE company_code = :cc
         AND doc_no = :dn
         AND doc_type = :dt`,
      {
        cc: req.user.company_code,
        dn: doc_no,
        dt: doc_type
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    if (!existing.rows?.length) {
      res.status(404).json({
        success: false,
        message: 'LPO not found'
      });
      return;
    }

    const old: any = existing.rows[0];

    //  Merge payload + existing DB values
    const h = {
      doc_date: req.body.doc_date ?? old.DOC_DATE,
      ac_code: req.body.ac_code ?? old.AC_CODE,
      curr_code: req.body.curr_code ?? old.CURR_CODE,
      ex_rate: req.body.ex_rate ?? old.EX_RATE ?? 1,
      remarks: req.body.remarks ?? old.REMARKS,
      party_name: req.body.party_name ?? old.PARTY_NAME,
      party_address: req.body.party_address ?? old.PARTY_ADDRESS,
      party_phone: req.body.party_phone ?? old.PARTY_PHONE,
      party_fax: req.body.party_fax ?? old.PARTY_FAX,
      dlvr_email: req.body.dlvr_email ?? old.DLVR_EMAIL,
      delivery_to: req.body.delivery_to ?? old.DELIVERY_TO,
      dlvr_mobile: req.body.dlvr_mobile ?? old.DLVR_MOBILE,
      dlvr_contact: req.body.dlvr_contact ?? old.DLVR_CONTACT,
      dlvr_term: req.body.dlvr_term ?? old.DLVR_TERM,
      payment_terms: req.body.payment_terms ?? old.PAYMENT_TERMS,
      ref_no: req.body.ref_no ?? old.REF_NO,
      ref_date: req.body.ref_date ?? old.REF_DATE,
      invoice_no: req.body.invoice_no ?? old.INVOICE_NUMBER,
      invoice_date: req.body.invoice_date ?? old.INVOICE_DATE,
      div_code: req.body.div_code ?? old.DIV_CODE,
      qty: req.body.qty ?? old.QTY,
      price: req.body.price ?? old.PRICE,
      prod_code: req.body.prod_code ?? old.PROD_CODE,
      other_remarks: req.body.other_remarks ?? old.OTHER_REMARKS,
      app_ref_no: req.body.app_ref_no ?? old.APP_REF_NO,
      tx_cat_code: req.body.tx_cat_code ?? old.TX_CAT_CODE,
      tx_compntcat_code_1: req.body.tx_compntcat_code_1 ?? old.TX_COMPNTCAT_CODE_1,
      pdo_type: req.body.pdo_type ?? old.PDO_TYPE,
    };

    const fyError = await validateLpoFinancialYear(
  conn,
  req.user.company_code,
  h.doc_date,
  String(doc_no),
  String(doc_type)
);

if (fyError) {
  res.status(400).json({
    success: false,
    message: fyError
  });
  return;
}

    // PB Logic Validation: Check for duplicate Supplier Invoice # (ref_no) on update for PI
    if (doc_type === 'PI' && (h.ref_no?.trim() || h.invoice_no?.trim())) {
      const checkRef = (h.ref_no?.trim() || h.invoice_no?.trim())!;
      const checkDup: any = await conn.execute(
        `SELECT doc_no, ref_no, invoice_number FROM TR_AC_HEADER
         WHERE company_code = :cc AND doc_type = 'PI' AND ac_code = :ac
           AND (UPPER(TRIM(ref_no)) = UPPER(TRIM(:ref)) OR UPPER(TRIM(invoice_number)) = UPPER(TRIM(:ref)))
           AND doc_no <> :dn
           AND NVL(canceled, 'N') <> 'Y'`,
        { cc: req.user.company_code, ac: h.ac_code, ref: checkRef, dn: String(doc_no) },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (checkDup.rows && checkDup.rows.length > 0) {
        const existingDocNo = checkDup.rows[0].DOC_NO || checkDup.rows[0].doc_no;
        res.status(400).json({
          success: false,
          message: `Supplier Invoice # [${checkRef}] already exists for this vendor (Voucher #${existingDocNo}). Duplicate invoice numbers are not allowed.`
        });
        return;
      }
    }

    //  Call your SP safely
    await conn.execute(
      `BEGIN SP_UPDATE_LPO(
        :cc, :dt, :dn,
        :dd, :ac, :cu, :er,
        :rm,
        :pn, :pa, :pp, :pf,
        :rn, :rd,
        :ino, :idt,
        :dv, :lu,
        :ar, :dto, :dem, :dmo, :dco, :pt, :dtm, :tcc, :tc, :pdo
      ); END;`,
      {
        cc: req.user.company_code,
        dt: doc_type,
        dn: doc_no,
        dd: toDate(h.doc_date),
        ac: h.ac_code,
        cu: h.curr_code,
        er: h.ex_rate,
        rm: h.remarks,
        pn: h.party_name,
        pa: h.party_address,
        pp: h.party_phone,
        pf: h.party_fax,
        rn: h.ref_no,
        rd: toDate(h.ref_date),
        ino: h.invoice_no,
        idt: toDate(h.invoice_date),
        dv: h.div_code,
        lu: req.user.loginid,
        ar: h.app_ref_no ?? null,
        dto: h.delivery_to ?? null,
        dem: h.dlvr_email ?? null,
        dmo: h.dlvr_mobile ?? null,
        dco: h.dlvr_contact ?? null,
        pt: h.payment_terms ?? null,
        dtm: h.dlvr_term ?? null,
        tcc: h.tx_cat_code ?? null,
        tc: h.tx_compntcat_code_1 ?? null,
        pdo: h.pdo_type ?? null
      }
    );

    // Delete + reinsert details (your existing logic is fine)
    await conn.execute(
      `BEGIN PROC_DEL_LPO_DETAIL(:p_company_code, :p_doc_no, :p_doc_type, :p_status, :p_message); END;`,
      {
        p_company_code: req.user.company_code,
        p_doc_no: doc_no,
        p_doc_type: doc_type,
        p_status: { dir: oracledb.BIND_OUT, type: oracledb.STRING },
        p_message: { dir: oracledb.BIND_OUT, type: oracledb.STRING }
      }
    );

    if (req.body.detail?.length) {
      await conn.executeMany(
        LPO_DETAIL_INSERT_SQL,
        req.body.detail.map((d: any, i: number) =>
          buildLpoDetailBindings(d, h, req.user.company_code, doc_type, doc_no, i)
        )
      );
    }

    await conn.commit();

    res.json({
      success: true,
      message: 'LPO updated successfully',
      data: { doc_no }
    });


  } catch (err: any) {
    if (conn) await conn.rollback().catch(() => { });
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

// =============================================================================
// DELETE / CANCEL HANDLERS
// =============================================================================
export const cancelDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    // validate query params early to provide clearer errors
    const { doc_no, doc_type } = req.query as any;
    // Defensive logging to help debug client request issues
    console.info('cancelDocument called', { query: req.query, user: { loginid: req.user?.loginid, company_code: req.user?.company_code } });

    if (!doc_no || !doc_type) {
      res.status(400).json({ success: false, message: 'Missing required query parameters: doc_no and doc_type' });
      return;
    }

    // normalize doc_no/doc_type to strings (client may send JSON-encoded values)
    const docNo = typeof doc_no === 'string' ? doc_no : (Array.isArray(doc_no) ? doc_no[0] : String(doc_no));
    const docType = typeof doc_type === 'string' ? doc_type : (Array.isArray(doc_type) ? doc_type[0] : String(doc_type));

    conn = await getConn(req);

    // Accounting safeguard: Invoices cannot be cancelled if active settled payments exist
    if (['PI', 'PO', 'SI', 'SV'].includes(docType.toUpperCase())) {
      const paymentCheckRes = await conn.execute(
        `SELECT NVL(SUM(ABS(d.lcur_amount)), 0) AS PAID_AMOUNT
         FROM TR_AC_INVDETAIL d
         JOIN TR_AC_HEADER pay_h
           ON pay_h.company_code = d.company_code
          AND pay_h.doc_no       = d.doc_no
          AND pay_h.doc_type     = d.doc_type
          AND NVL(pay_h.canceled, 'N') = 'N'
         JOIN TR_AC_HEADER inv_h
           ON inv_h.company_code = d.company_code
          AND (TRIM(d.inv_no) = TRIM(inv_h.doc_no) OR (inv_h.ref_no IS NOT NULL AND TRIM(d.inv_no) = TRIM(inv_h.ref_no)))
         WHERE inv_h.company_code = :cc
           AND inv_h.doc_no       = :dn
           AND inv_h.doc_type     = :dt
           AND (NVL(d.indicator_origin, 'N') = 'N' OR d.doc_type IN ('CN', 'DN'))
           AND NOT (d.doc_type = inv_h.doc_type AND d.doc_no = inv_h.doc_no)
           AND NVL(d.lcur_amount, 0) <> 0`,
        { cc: req.user.company_code, dn: docNo, dt: docType },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const paid = Number((paymentCheckRes.rows?.[0] as any)?.PAID_AMOUNT || 0);
      if (paid > 0.0001) {
        res.status(400).json({
          success: false,
          message: `Cannot cancel invoice ${docNo}. Active payments totaling ${paid.toFixed(3)} have already been settled against this invoice. Please unallocate or cancel the payment vouchers first.`,
        });
        return;
      }
    }

    await conn.execute(
      `BEGIN SP_CANCEL_DOCUMENT(:cc, :dn, :dt, :lu); END;`,
      { cc: req.user.company_code, dn: docNo, dt: docType, lu: req.user.loginid }
    );
    await conn.commit();
    res.json({ success: true, message: constants.MESSAGES.UPDATED_SUCCESSFULLY });
  } catch (err: any) { sendError(res, err); } finally { await closeConn(conn); }
};

export const deleteDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const rawDocNo = req.query.doc_no;
    if (typeof rawDocNo !== 'string' || !rawDocNo.trim() || !req.params.doc_type) {
      res.status(400).json({ success: false, message: 'Document number and type are required' });
      return;
    }
    // Accept both the current plain voucher number and legacy JSON-quoted strings.
    const doc_no = rawDocNo.startsWith('"') ? JSON.parse(rawDocNo) : rawDocNo;
    const doc_type = req.params.doc_type;
    conn = await getConn(req);
    await conn.execute(
      `BEGIN SP_DELETE_DOCUMENT(:cc, :dn, :dt); END;`,
      { cc: req.user.company_code, dn: doc_no, dt: doc_type }
    );
    await conn.commit();
    res.json({ success: true, message: constants.MESSAGES.DELETED_SUCCESSFULLY });
  } catch (err: any) { sendError(res, err); } finally { await closeConn(conn); }
};

export const deleteDetailItem = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_no, doc_type, serial_no, div_code, table } = req.query as any;
    conn = await getConn(req);

    // Step 1: Delete the item
    await conn.execute(
      `BEGIN SP_DELETE_DETAIL_ITEM(:cc, :dn, :dt, :dc, :sn, :tb); END;`,
      { cc: req.user.company_code, dn: doc_no, dt: doc_type, dc: div_code, sn: Number(serial_no), tb: table }
    );

    // Step 2: use req.query values (not req.body) ✅
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :usr); END;`,
      { cc: req.user.company_code, dt: doc_type, dn: doc_no, usr: req.user.loginid }
    );

    req.body = { ...(req.body || {}), gst_lines: await readGstLines(conn, req.user.company_code, String(doc_type), String(doc_no)) };
    await finalizeLegacyPosting(conn, req, String(doc_type), String(doc_no));
    await conn.commit();
    res.json({ success: true, data: 'Detail Item ' + constants.MESSAGES.DELETED_SUCCESSFULLY });
  } catch (err: any) { sendError(res, err); } finally { await closeConn(conn); }
};

export const deleteChildrenItem = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_no, doc_type, serial_no, div_code, table, dtl_sr_no } = req.query as any;
    conn = await getConn(req);
    const result = await conn.execute(
      `BEGIN SP_DELETE_CHILD_ITEM(:cc, :dn, :dt, :dc, :sn, :ds, :tb, :rd); END;`,
      {
        cc: req.user.company_code, dn: doc_no, dt: doc_type,
        dc: div_code, sn: Number(serial_no), ds: Number(dtl_sr_no),
        tb: table,
        rd: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    await conn.commit();
    const rowsDeleted = (result.outBinds as any).rd;
    if (rowsDeleted > 0) {
      res.json({ success: true, data: `${String(table).toUpperCase()} ${constants.MESSAGES.DELETED_SUCCESSFULLY}` });
    } else {
      res.status(400).json({ success: false, message: 'No record deleted' });
    }
  } catch (err: any) { sendError(res, err); } finally { await closeConn(conn); }
};

export const cancelLPODocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { doc_no, doc_type } = req.query as any;
    conn = await getConn(req);
    await conn.execute(
      `BEGIN SP_CANCEL_LPO_DOCUMENT(:cc, :dn, :dt, :lu); END;`,
      { cc: req.user.company_code, dn: doc_no, dt: doc_type, lu: req.user.loginid }
    );
    res.json({ success: true, message: constants.MESSAGES.CANCELLED_SUCCESSFULLY });
  } catch (err: any) { sendError(res, err); } finally { await closeConn(conn); }
};

// =============================================================================
// STORE PROCESS SP CALLER
// =============================================================================
export const callSpAcTxnControl = async (
  company_code: string,
  doc_type: string | number,
  doc_no: string,
  user: string
) => {
  let conn: oracledb.Connection | undefined;
  try {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Unable to determine tenant database for SP call');
    conn = await TenantManager.getConnection(tenantId);
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :lu); END;`,
      { cc: company_code, dt: doc_type, dn: doc_no, lu: user }
    );
    await conn.commit();
  } finally { await closeConn(conn); }
};

export const updatePurchaseDocument = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    // Data cleanup
    if ((req.body as any).address && !(req.body as any).party_address)
      (req.body as any).party_address = (req.body as any).address;
    if ((req.body as any).phone && !(req.body as any).party_phone)
      (req.body as any).party_phone = (req.body as any).phone;
    if (typeof req.body.doc_no === 'number')
      req.body.doc_no = String(req.body.doc_no);

    // Validate schema
    const { error, value: v } = purchaseSchema(req.body);
    if (error) {
      res.status(400).json({ success: false, message: error.message });
      return;
    }

    const { detail = [], children = {}, files = [], ...h } = req.body;

    if (!h.doc_no) {
      res.status(400).json({ success: false, message: 'Missing doc_no in request' });
      return;
    }

    if (!h.doc_type) {
      res.status(400).json({ success: false, message: 'Missing doc_type in request' });
      return;
    }

    conn = await getConn(req);

    // PB Logic Validation: Check for duplicate Supplier Invoice # (ref_no) on update for PI
    if (h.doc_type === 'PI' && (h.ref_no?.trim() || h.invoice_no?.trim())) {
      const checkRef = (h.ref_no?.trim() || h.invoice_no?.trim())!;
      const checkDup: any = await conn.execute(
        `SELECT doc_no, ref_no, invoice_number FROM TR_AC_HEADER
         WHERE company_code = :cc AND doc_type = 'PI' AND ac_code = :ac
           AND (UPPER(TRIM(ref_no)) = UPPER(TRIM(:ref)) OR UPPER(TRIM(invoice_number)) = UPPER(TRIM(:ref)))
           AND doc_no <> :dn
           AND NVL(canceled, 'N') <> 'Y'`,
        { cc: req.user.company_code, ac: h.ac_code, ref: checkRef, dn: String(h.doc_no) },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      if (checkDup.rows && checkDup.rows.length > 0) {
        const existingDocNo = checkDup.rows[0].DOC_NO || checkDup.rows[0].doc_no;
        res.status(400).json({
          success: false,
          message: `Supplier Invoice # [${checkRef}] already exists for this vendor (Voucher #${existingDocNo}). Duplicate invoice numbers are not allowed.`
        });
        return;
      }
    }



    // Update header and delete existing child records
    await conn.execute(
      `BEGIN SP_UPDATE_PURCHASE_DOCUMENT(
        :cc, :dn, :dt, :dv, :dd, :ac, :cu, :er, :rm, :pa, :pp, :rn,:pf,:pt, :tcc, :tc, :lu, :inv_dt
      ); END;`,
      {
        cc: req.user.company_code,
        dn: h.doc_no,
        dt: h.doc_type,
        dv: h.div_code,
        dd: toDate(h.doc_date),
        ac: h.ac_code,
        cu: h.curr_code,
        er: h.ex_rate ? Number(h.ex_rate) : 1,
        rm: h.remarks || null,
        pa: h.party_address || null,
        pp: h.party_phone || null,
        rn: h.ref_doc_no || null,
        pf: h.party_fax || null,
        pt: h.payment_terms || null,
        tcc: h.tx_cat_code || null,
        tc: h.tx_compntcat_code_1 || null,
        lu: req.user.loginid,
        inv_dt: toDate(h.inv_date || h.doc_date),
      }
    );

    // Clean detail items - CRITICAL: Remove doc_no and ensure proper types
    const detailToUse = detail?.length ? detail : (v.detail || []);

    if (detailToUse.length === 0) {
      throw new Error('At least one detail row is required');
    }

    // Thoroughly clean each detail item
    const cleanDetail = detailToUse.map((d: any, index: number) => {
      const clean: any = {};

      // Copy only the fields we need, with proper types
      clean.serial_no = d.serial_no ? Number(d.serial_no) : (index + 1);
      clean.ac_code = d.ac_code || h.ac_code;
      clean.amount = d.amount ? Number(d.amount) : 0;
      clean.sign_ind = d.sign_ind ? Number(d.sign_ind) : 1;
      clean.curr_code = d.curr_code || h.curr_code;
      clean.ex_rate = d.ex_rate ? Number(d.ex_rate) : (h.ex_rate ? Number(h.ex_rate) : 1);
      clean.lcur_amount = d.lcur_amount ? Number(d.lcur_amount) : (Number(d.amount) * Number(d.ex_rate || h.ex_rate || 1));
      clean.div_code = d.div_code || h.div_code;
      clean.dept_code = d.dept_code || null;
      clean.job_no = d.job_no || null;
      clean.remarks = d.remarks || null;
      clean.qty = d.qty ? Number(d.qty) : null;
      clean.price = d.price ? Number(d.price) : null;
      clean.uom = d.uom || null;

      // Tax related fields
      clean.tx_cat_code = d.tx_cat_code || null;
      clean.tx_compntcat_code_1 = d.tx_compntcat_code_1 || null;
      clean.tx_compnt_perc_1 = d.tx_compnt_perc_1 ? Number(d.tx_compnt_perc_1) : null;
      clean.tx_compnt_amt_1 = d.tx_compnt_amt_1 ? Number(d.tx_compnt_amt_1) : null;
      clean.tx_compnt_lcuramt_1 = d.tx_compnt_lcuramt_1 ? Number(d.tx_compnt_lcuramt_1) : null;
      clean.tx_compnt_1_expmt = d.tx_compnt_1_expmt || 'S';

      // IMPORTANT: Remove any doc_no field if present
      // Do NOT include doc_no in the clean object

      return clean;
    });

    console.log('Cleaned detail items:', JSON.stringify(cleanDetail, null, 2));

    // Insert detail rows (append round-off row if needed)
    const updateRoundOffAc = await getRoundOffAc(conn, req.user.company_code, h.doc_type);
    await spInsertDetailRows(
      conn,
      req.user.company_code,
      h.doc_type,
      h.doc_no,
      applyRoundOff(cleanDetail, updateRoundOffAc),
      req.user.loginid
    );

    await conn.execute(
      `BEGIN SP_INSERT_PURCHASE_INVOICE_SINGLE_AGG(:cc,:dt,:dn,:lu); END;`,
      { cc: req.user.company_code, dt: h.doc_type, dn: h.doc_no, lu: req.user.loginid }
    );

    // *** ADD: Recalculate 9001 control row — now correctly includes 9010 tax ***
    await conn.execute(
      `BEGIN SP_AC_TXN_CONTROL(:cc, :dt, :dn, :lu); END;`,
      { cc: req.user.company_code, dt: h.doc_type, dn: h.doc_no, lu: req.user.loginid }
    );

    await finalizeLegacyPosting(conn, req, h.doc_type, String(h.doc_no));
    await conn.commit(); // no-op, kept for safety

    console.log(`Updated purchase document ${h.doc_type} ${h.doc_no} with ${cleanDetail.length} detail rows`);

    res.json({
      success: true,
      message: 'Purchase and Invoice updated successfully',
      data: {
        purchase_doc_no: h.doc_no,
        invoice_doc_no: h.doc_no
      }
    });

  } catch (err: any) {
    console.error('Update purchase error:', err);
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    const statusCode = err.status ?? constants.STATUS_CODES.INTERNAL_SERVER_ERROR;
    const message = err.message ?? 'Error updating purchase document';
    res.status(statusCode).json({ success: false, message });
  } finally {
    await closeConn(conn);
  }
};

export const getCompanyFinanceSetup = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const companyCode = String(req.query.company_code || req.user.company_code || 'BSG').trim().toUpperCase();

    const result = await conn.execute(
      `BEGIN
         PROC_GET_COMPANY_FINANCE_SETUP(
           :p_company_code,
           :p_out_company,
           :p_out_ac_setup,
           :p_out_fy_periods
         );
       END;`,
      {
        p_company_code: companyCode,
        p_out_company: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        p_out_ac_setup: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
        p_out_fy_periods: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR }
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const outBinds = result.outBinds as any;

    const compCur = outBinds?.p_out_company;
    const compRows = compCur ? await compCur.getRows(100) : [];
    if (compCur) await compCur.close();

    const setupCur = outBinds?.p_out_ac_setup;
    const setupRows = setupCur ? await setupCur.getRows(100) : [];
    if (setupCur) await setupCur.close();

    const fyCur = outBinds?.p_out_fy_periods;
    const fyRows = fyCur ? await fyCur.getRows(1000) : [];
    if (fyCur) await fyCur.close();

    const filteredFyPeriods = (fyRows || []).filter(
      (p: any) => p && p.FY_PERIOD && String(p.FY_PERIOD).trim().toLowerCase() !== "all" && p.DATE_FROM && p.DATE_TO
    );

    // Query standard tax percentages from MS_TAX_COMPNTCATEGORY
    let salesTax = 15;
    let purchTax = 15;
    try {
      const taxRes = await conn.execute(
        `SELECT TX_COMPNTCAT_CODE, TX_PERCNT FROM MS_TAX_COMPNTCATEGORY WHERE COMPANY_CODE = :cc AND TX_COMPNTCAT_CODE IN ('11100', '10100')`,
        { cc: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      (taxRes.rows as any[])?.forEach((r) => {
        if (r.TX_COMPNTCAT_CODE === '11100' && r.TX_PERCNT != null) salesTax = Number(r.TX_PERCNT);
        if (r.TX_COMPNTCAT_CODE === '10100' && r.TX_PERCNT != null) purchTax = Number(r.TX_PERCNT);
      });
      if ((setupRows[0] as any)?.TAX_PERC != null) {
        salesTax = Number((setupRows[0] as any).TAX_PERC);
      }
    } catch (taxErr) {
      console.warn("Could not fetch tax rates from MS_TAX_COMPNTCATEGORY:", taxErr);
    }

    res.json({
      success: true,
      data: {
        company_info: compRows[0] || null,
        ac_setup: setupRows[0] || null,
        fy_periods: filteredFyPeriods,
        tax_setup: {
          std_sales_tax_perc: salesTax,
          std_purchase_tax_perc: purchTax
        }
      }
    });
  } catch (err) {
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

export const saveCompanyFinanceSetup = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const body = req.body || {};
    const companyCode = String(body.company_code || req.user.company_code || 'BSG').trim().toUpperCase();
    const userId = String(req.user.loginid || req.user.user_id || 'ADMIN').trim();

    if (body.base_curr_code) {
      const currCode = String(body.base_curr_code).trim().toUpperCase();
      const currCheck = await conn.execute(
        `SELECT COUNT(*) AS CNT FROM MS_CURRENCY WHERE TRIM(UPPER(CURR_CODE)) = :curr_code AND COMPANY_CODE = :company`,
        { curr_code: currCode, company: companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const cnt = (currCheck.rows as any[])?.[0]?.CNT || 0;
      if (cnt === 0) {
        res.status(400).json({ success: false, message: `Invalid Currency Code: "${currCode}". Please select a valid currency.` });
        return;
      }
    }

    if (body.ac_fy_period) {
      const activePeriod = String(body.ac_fy_period).trim();
      const periodRes = await conn.execute(
        `SELECT TO_CHAR(DATE_FROM, 'YYYY-MM-DD') AS DF, TO_CHAR(DATE_TO, 'YYYY-MM-DD') AS DT 
           FROM MS_FY_PERIOD 
          WHERE COMPANY_CODE = :cc AND FY_PERIOD = :fp AND ROWNUM = 1`,
        { cc: companyCode, fp: activePeriod },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const pRow: any = (periodRes.rows as any[])?.[0];
      if (!pRow) {
        res.status(400).json({ success: false, message: `Active Financial Period "${activePeriod}" does not exist in master.` });
        return;
      }

      if (body.opn_fy_period) {
        const opnPeriod = String(body.opn_fy_period).trim();
        const opnRes = await conn.execute(
          `SELECT TO_CHAR(DATE_FROM, 'YYYY-MM-DD') AS DF, TO_CHAR(DATE_TO, 'YYYY-MM-DD') AS DT 
             FROM MS_FY_PERIOD 
            WHERE COMPANY_CODE = :cc AND FY_PERIOD = :fp AND ROWNUM = 1`,
          { cc: companyCode, fp: opnPeriod },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const opnRow: any = (opnRes.rows as any[])?.[0];
        if (!opnRow) {
          res.status(400).json({ success: false, message: `Opening Financial Period "${opnPeriod}" does not exist in master.` });
          return;
        }

        const activeYear = pRow.DF ? pRow.DF.slice(0, 4) : null;
        const opnYear = opnRow.DF ? opnRow.DF.slice(0, 4) : null;
        if (activeYear && opnYear && activeYear !== opnYear) {
          res.status(400).json({
            success: false,
            message: `Opening Financial Period (${opnPeriod}) belongs to year ${opnYear}, which cannot be used with Active Period (${activePeriod}) for year ${activeYear}.`
          });
          return;
        }
      }

      if (body.doc_edit_from && body.doc_edit_to) {
        if (body.doc_edit_from > body.doc_edit_to) {
          res.status(400).json({ success: false, message: "Doc Edit From (Lock Date) cannot be after Doc Edit To (Max Date)." });
          return;
        }
        if (pRow.DF && body.doc_edit_from < pRow.DF) {
          res.status(400).json({ success: false, message: `Doc Edit From (${body.doc_edit_from}) cannot be earlier than Active Period Start (${pRow.DF}).` });
          return;
        }
        if (pRow.DT && body.doc_edit_to > pRow.DT) {
          res.status(400).json({ success: false, message: `Doc Edit To (${body.doc_edit_to}) cannot exceed Active Period End (${pRow.DT}).` });
          return;
        }
      }
    }

    const result = await conn.execute(
      `BEGIN
         PROC_SAVE_COMPANY_FINANCE_SETUP(
           :p_company_code,
           :p_ac_fy_period,
           :p_opn_fy_period,
           :p_doc_edit_from,
           :p_doc_edit_to,
           :p_doc_date_editable,
           :p_base_curr_code,
           :p_amount_decimal_nos,
           :p_price_decimal_nos,
           :p_lcur_decimal_nos,
           :p_user_id,
           :p_status,
           :p_message
         );
       END;`,
      {
        p_company_code: companyCode,
        p_ac_fy_period: body.ac_fy_period ? String(body.ac_fy_period).trim() : null,
        p_opn_fy_period: body.opn_fy_period ? String(body.opn_fy_period).trim() : null,
        p_doc_edit_from: body.doc_edit_from ? new Date(body.doc_edit_from) : null,
        p_doc_edit_to: body.doc_edit_to ? new Date(body.doc_edit_to) : null,
        p_doc_date_editable: body.doc_date_editable ? String(body.doc_date_editable).trim().toUpperCase() : 'Y',
        p_base_curr_code: body.base_curr_code ? String(body.base_curr_code).trim().toUpperCase() : null,
        p_amount_decimal_nos: body.amount_decimal_nos != null ? Number(body.amount_decimal_nos) : 2,
        p_price_decimal_nos: body.price_decimal_nos != null ? Number(body.price_decimal_nos) : 2,
        p_lcur_decimal_nos: body.lcur_decimal_nos != null ? Number(body.lcur_decimal_nos) : 2,
        p_user_id: userId,
        p_status: { dir: oracledb.BIND_OUT, type: oracledb.STRING },
        p_message: { dir: oracledb.BIND_OUT, type: oracledb.STRING }
      }
    );

    const outBinds = result.outBinds as any;
    const status = outBinds?.p_status;
    const message = outBinds?.p_message;

    if (status === 'ERROR') {
      res.status(400).json({ success: false, message: message || 'Failed to save company finance setup' });
      return;
    }

    // Keep onboarding and new-document defaults aligned with Finance Setup.
    // Never rewrite currency on existing vouchers or account balances.
    if (body.base_curr_code) {
      const currency = String(body.base_curr_code).trim().toUpperCase();
      await conn.execute(`UPDATE MS_COMPANY SET CURR_CODE=:currency WHERE COMPANY_CODE=:company`, {currency, company:companyCode});
      await conn.execute(`UPDATE MS_AC_SETUP_DOC SET CURR_CODE=:currency WHERE COMPANY_CODE=:company`, {currency, company:companyCode});
    }
    // Save Standard Tax rates to MS_TAX_COMPNTCATEGORY and MS_AC_SETUP
    if (body.std_sales_tax_perc != null || body.std_purchase_tax_perc != null) {
      if (body.std_sales_tax_perc != null) {
        const salesPerc = Number(body.std_sales_tax_perc);
        await conn.execute(
          `UPDATE MS_TAX_COMPNTCATEGORY SET TX_PERCNT = :perc WHERE COMPANY_CODE = :cc AND TX_COMPNTCAT_CODE = '11100'`,
          { perc: salesPerc, cc: companyCode }
        );
        await conn.execute(
          `UPDATE MS_AC_SETUP SET TAX_PERC = :perc WHERE COMPANY_CODE = :cc`,
          { perc: salesPerc, cc: companyCode }
        );
      }
      if (body.std_purchase_tax_perc != null) {
        const purchPerc = Number(body.std_purchase_tax_perc);
        await conn.execute(
          `UPDATE MS_TAX_COMPNTCATEGORY SET TX_PERCNT = :perc WHERE COMPANY_CODE = :cc AND TX_COMPNTCAT_CODE = '10100'`,
          { perc: purchPerc, cc: companyCode }
        );
      }
      await conn.commit();
    }

    await conn.commit();
    res.json({
      success: true,
      message: message || 'Company finance setup updated successfully'
    });
  } catch (err) {
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};

export const saveFyPeriod = async (req: RequestWithUser, res: Response): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const body = req.body || {};
    const companyCode = String(body.company_code || req.user.company_code || 'BSG').trim().toUpperCase();
    const userId = String(req.user.loginid || req.user.user_id || 'ADMIN').trim();

    const result = await conn.execute(
      `BEGIN
         PROC_SAVE_MS_FY_PERIOD(
           :p_company_code,
           :p_fy_period,
           :p_date_from,
           :p_date_to,
           :p_sort_order,
           :p_action,
           :p_user_id,
           :p_status,
           :p_message
         );
       END;`,
      {
        p_company_code: companyCode,
        p_fy_period: String(body.fy_period || '').trim(),
        p_date_from: body.date_from ? new Date(body.date_from) : null,
        p_date_to: body.date_to ? new Date(body.date_to) : null,
        p_sort_order: body.sort_order != null ? Number(body.sort_order) : 99,
        p_action: String(body.action || 'UPD').trim().toUpperCase(),
        p_user_id: userId,
        p_status: { dir: oracledb.BIND_OUT, type: oracledb.STRING },
        p_message: { dir: oracledb.BIND_OUT, type: oracledb.STRING }
      }
    );

    const outBinds = result.outBinds as any;
    const status = outBinds?.p_status;
    const message = outBinds?.p_message;

    if (status === 'ERROR') {
      res.status(400).json({ success: false, message: message || 'Failed to save financial period' });
      return;
    }

    res.json({
      success: true,
      message: message || 'Financial period updated successfully'
    });
  } catch (err) {
    sendError(res, err);
  } finally {
    await closeConn(conn);
  }
};
