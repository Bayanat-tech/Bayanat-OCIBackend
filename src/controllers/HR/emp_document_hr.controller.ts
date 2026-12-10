import { randomUUID } from "crypto";
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import constants from "../../helpers/constants";
import logger from "../../utils/logger";
import { AppDataSource } from "../../database/connection";

// Same OCI S3-compatible client config as ociUpload.service.ts
// (S3Client is the class; `s3Client` below is the instance that has .send())
const s3Client = new S3Client({
  region: constants.OCI_S3_COMPATIBILITY.REGION,
  endpoint: constants.OCI_S3_COMPATIBILITY.ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: constants.OCI_S3_COMPATIBILITY.ACCESS_KEY_ID,
    secretAccessKey: constants.OCI_S3_COMPATIBILITY.SECRET_ACCESS_KEY,
  },
});

const TABLE = "MS_HR_EMP_DOCUMENT";
const KEY_PREFIX = "EmployeeDocuments/";
const MAX_FILE_SIZE = 5 * 1024 * 1024; // keep in sync with multer limit in the route
const ALLOWED_DOC_TYPES = ["VISA", "CIVIL_ID", "PAN", "AADHAAR", "PASSPORT", "LABOUR_CARD", "DL", "INSURANCE", "OTHER"];
const ALLOWED_STATUS = ["A", "E", "C", "R"];
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PDF_SIG = Buffer.from("%PDF");

// Same pattern as the other controllers: make sure the datasource is up, run on a query runner, always release it
const query = async (sql: string, params: any[] = []) => {
  if (!AppDataSource.isInitialized) await AppDataSource.initialize();
  const queryRunner = AppDataSource.createQueryRunner();
  try {
    return await queryRunner.query(sql, params);
  } finally {
    await queryRunner.release();
  }
};

// ---------------------------------------------------------------- helpers

const detectFile = (buf?: Buffer): { ext: string; mime: string } | null => {
  if (!buf || buf.length < 8) return null;
  if (buf.subarray(0, 8).equals(PNG_SIG)) return { ext: "png", mime: "image/png" };
  if (buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return { ext: "jpg", mime: "image/jpeg" };
  if (buf.subarray(0, 4).equals(PDF_SIG)) return { ext: "pdf", mime: "application/pdf" };
  return null;
};

// Returns the detected type only if size, magic bytes and declared mimetype all agree
const validateFile = (file: any) => {
  if (!file || file.size > MAX_FILE_SIZE) return null;
  const detected = detectFile(file.buffer);
  if (!detected || detected.mime !== file.mimetype) return null;
  return detected;
};

const getContext = (req: any) => {
  const user = req.user || {};
  // Prefer values from the JWT; fall back to request only if the token does not carry them
  const companyCode = user.companyCode ?? user.COMPANY_CODE ?? req.body?.companyCode ?? req.query?.companyCode;
  const userId = user.userId ?? user.USER_ID ?? user.id ?? user.username ?? null;
  return { companyCode: companyCode ? String(companyCode).trim() : "", userId: userId ? String(userId).slice(0, 30) : null };
};

const clean = (v: any): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
};

const parseDate = (v: any, label: string): Date | null => {
  const s = clean(v);
  if (!s) return null;
  const d = new Date(s);
  if (isNaN(d.getTime())) throw new Error(`${label} is not a valid date.`);
  return d;
};

const checkLen = (value: string | null, max: number, label: string) => {
  if (value && value.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
};

// Collects + validates the text fields shared by upload and update. Only keys present in `body` are returned.
const readFields = (body: any) => {
  const out: Record<string, any> = {};
  const has = (k: string) => body[k] !== undefined;

  if (has("docType")) {
    const t = (clean(body.docType) || "").toUpperCase();
    if (!ALLOWED_DOC_TYPES.includes(t)) throw new Error(`docType must be one of: ${ALLOWED_DOC_TYPES.join(", ")}.`);
    out.DOC_TYPE = t;
  }
  if (has("docNo")) { out.DOC_NO = clean(body.docNo); checkLen(out.DOC_NO, 50, "docNo"); }
  if (has("docName")) { out.DOC_NAME = clean(body.docName); checkLen(out.DOC_NAME, 100, "docName"); }
  if (has("issueAuthority")) { out.ISSUE_AUTHORITY = clean(body.issueAuthority); checkLen(out.ISSUE_AUTHORITY, 100, "issueAuthority"); }
  if (has("issuePlace")) { out.ISSUE_PLACE = clean(body.issuePlace); checkLen(out.ISSUE_PLACE, 50, "issuePlace"); }
  if (has("issueCountry")) { out.ISSUE_COUNTRY = clean(body.issueCountry); checkLen(out.ISSUE_COUNTRY, 5, "issueCountry"); }
  if (has("issueDate")) out.ISSUE_DATE = parseDate(body.issueDate, "issueDate");
  if (has("expiryDate")) out.EXPIRY_DATE = parseDate(body.expiryDate, "expiryDate");
  if (has("docStatus")) {
    const s = (clean(body.docStatus) || "").toUpperCase();
    if (!ALLOWED_STATUS.includes(s)) throw new Error("docStatus must be A, E, C or R.");
    out.DOC_STATUS = s;
  }
  if (has("isPrimary")) {
    const p = (clean(body.isPrimary) || "").toUpperCase();
    if (p !== "Y" && p !== "N") throw new Error("isPrimary must be Y or N.");
    out.IS_PRIMARY = p;
  }
  if (has("reminderDays")) {
    const n = Number(body.reminderDays);
    if (!Number.isInteger(n) || n < 0 || n > 9999) throw new Error("reminderDays must be a whole number between 0 and 9999.");
    out.REMINDER_DAYS = n;
  }
  if (has("remarks")) { out.REMARKS = clean(body.remarks); checkLen(out.REMARKS, 500, "remarks"); }

  if (out.ISSUE_DATE && out.EXPIRY_DATE && out.EXPIRY_DATE < out.ISSUE_DATE) {
    throw new Error("expiryDate cannot be earlier than issueDate.");
  }
  return out;
};

const keyFromUrl = (url?: string | null): string | null => {
  if (!url) return null;
  const i = url.indexOf(KEY_PREFIX);
  return i >= 0 ? decodeURIComponent(url.substring(i)) : null;
};

const deleteObject = async (key: string | null) => {
  if (!key) return;
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: constants.OCI_S3_COMPATIBILITY.BUCKET_NAME, Key: key }));
  } catch (error) {
    logger.error("Employee document object delete failed", error);
  }
};

// Uploads the file to object storage and returns the stored file details
const putFile = async (file: any, detected: { ext: string; mime: string }, companyCode: string, employeeId: string) => {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const key = `${KEY_PREFIX}${safe(companyCode)}/${safe(employeeId)}/${randomUUID()}.${detected.ext}`;
  const url = constants.OCI_S3_COMPATIBILITY.getObjectUrl(key);
  if (Buffer.byteLength(url, "utf8") > 300) throw new Error("Configured document URL exceeds the FILE_PATH column limit.");
  await s3Client.send(
    new PutObjectCommand({ Bucket: constants.OCI_S3_COMPATIBILITY.BUCKET_NAME, Key: key, Body: file.buffer, ContentType: detected.mime })
  );
  const originalName = String(file.originalname || `document.${detected.ext}`).slice(-200);
  return { key, url, fileName: originalName, fileType: detected.ext, fileSize: file.size };
};

const isUniqueViolation = (e: any) => e?.errorNum === 1 || /ORA-00001/.test(String(e?.message));
const isParentMissing = (e: any) => e?.errorNum === 2291 || /ORA-02291/.test(String(e?.message));

// DOCUMENT_ID is app-generated (no sequence). Concurrent inserts are handled by retrying on PK violation.
const nextDocumentId = async (): Promise<number> => {
  const rows = await query(`SELECT NVL(MAX(DOCUMENT_ID), 0) + 1 AS NEXT_ID FROM ${TABLE}`);
  return Number(rows[0].NEXT_ID);
};

// Only one primary document per employee + type
const clearOtherPrimary = async (companyCode: string, employeeId: string, docType: string, keepId: number) => {
  await query(
    `UPDATE ${TABLE} SET IS_PRIMARY = 'N' WHERE COMPANY_CODE = :1 AND EMPLOYEE_ID = :2 AND DOC_TYPE = :3 AND DOCUMENT_ID <> :4 AND IS_PRIMARY = 'Y'`,
    [companyCode, employeeId, docType, keepId]
  );
};

// ---------------------------------------------------------------- controllers

// POST  multipart/form-data  (file + fields)
export const uploadEmployeeDocument = async (req: any, res: any) => {
  const { companyCode, userId } = getContext(req);
  const employeeId = clean(req.body?.employeeId);
  const file = req.file;

  if (!companyCode || !employeeId) {
    return res.status(400).json({ success: false, message: "companyCode and employeeId are required." });
  }
  if (!clean(req.body?.docType)) {
    return res.status(400).json({ success: false, message: "docType is required." });
  }
  const detected = validateFile(file);
  if (!detected) {
    return res.status(400).json({ success: false, message: "Select a PDF, PNG or JPEG document up to 5 MB." });
  }

  let fields: Record<string, any>;
  try {
    fields = readFields(req.body);
  } catch (e: any) {
    return res.status(400).json({ success: false, message: e.message });
  }

  let stored: Awaited<ReturnType<typeof putFile>>;
  try {
    stored = await putFile(file, detected, companyCode, employeeId);
  } catch (error: any) {
    if (/column limit/.test(error?.message)) return res.status(400).json({ success: false, message: error.message });
    logger.error("Employee document upload failed", error);
    return res.status(500).json({ success: false, message: "Unable to upload employee document. Please retry." });
  }

  try {
    let documentId = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      documentId = await nextDocumentId();
      try {
        await query(
          `INSERT INTO ${TABLE}
             (DOCUMENT_ID, COMPANY_CODE, EMPLOYEE_ID, DOC_TYPE, DOC_NO, DOC_NAME, ISSUE_AUTHORITY, ISSUE_PLACE, ISSUE_COUNTRY,
              ISSUE_DATE, EXPIRY_DATE, DOC_STATUS, IS_PRIMARY, REMINDER_DAYS,
              FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE, REMARKS, CREATED_BY, CREATED_AT, IP_INFO)
           VALUES
             (:1, :2, :3, :4, :5, :6, :7, :8, :9,
              :10, :11, :12, :13, :14,
              :15, :16, :17, :18, :19, :20, SYSDATE, :21)`,
          [
            documentId, companyCode, employeeId, fields.DOC_TYPE, fields.DOC_NO ?? null, fields.DOC_NAME ?? null,
            fields.ISSUE_AUTHORITY ?? null, fields.ISSUE_PLACE ?? null, fields.ISSUE_COUNTRY ?? null,
            fields.ISSUE_DATE ?? null, fields.EXPIRY_DATE ?? null, fields.DOC_STATUS ?? "A", fields.IS_PRIMARY ?? "N",
            fields.REMINDER_DAYS ?? 30,
            stored.fileName, stored.url, stored.fileType, stored.fileSize, fields.REMARKS ?? null, userId,
            String(req.ip || "").slice(0, 20) || null,
          ]
        );
        break;
      } catch (e: any) {
        if (isUniqueViolation(e) && attempt < 3) continue; // someone else took this ID, try the next one
        throw e;
      }
    }

    if ((fields.IS_PRIMARY ?? "N") === "Y") await clearOtherPrimary(companyCode, employeeId, fields.DOC_TYPE, documentId);

    return res.json({ success: true, data: { documentId, filePath: stored.url, fileName: stored.fileName } });
  } catch (error: any) {
    await deleteObject(stored.key); // don't leave an orphan file behind
    if (isParentMissing(error)) {
      return res.status(400).json({ success: false, message: "Employee not found for the given company." });
    }
    logger.error("Employee document save failed", error);
    return res.status(500).json({ success: false, message: "Unable to save employee document. Please retry." });
  }
};

// GET  ?employeeId=10001[&docType=VISA][&docStatus=A]
export const getEmployeeDocuments = async (req: any, res: any) => {
  const { companyCode } = getContext(req);
  const employeeId = clean(req.query?.employeeId);
  if (!companyCode || !employeeId) {
    return res.status(400).json({ success: false, message: "companyCode and employeeId are required." });
  }

  const params: any[] = [companyCode, employeeId];
  let sql = `SELECT DOCUMENT_ID, COMPANY_CODE, EMPLOYEE_ID, DOC_TYPE, DOC_NO, DOC_NAME, ISSUE_AUTHORITY, ISSUE_PLACE, ISSUE_COUNTRY,
                    ISSUE_DATE, EXPIRY_DATE, DOC_STATUS, IS_PRIMARY, REMINDER_DAYS,
                    FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE, REMARKS, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT
               FROM ${TABLE}
              WHERE COMPANY_CODE = :1 AND EMPLOYEE_ID = :2`;
  const docType = clean(req.query?.docType);
  if (docType) { params.push(docType.toUpperCase()); sql += ` AND DOC_TYPE = :${params.length}`; }
  const docStatus = clean(req.query?.docStatus);
  if (docStatus) { params.push(docStatus.toUpperCase()); sql += ` AND DOC_STATUS = :${params.length}`; }
  sql += ` ORDER BY DOC_TYPE, EXPIRY_DATE DESC NULLS LAST, DOCUMENT_ID DESC`;

  try {
    const rows = await query(sql, params);
    return res.json({ success: true, data: rows });
  } catch (error) {
    logger.error("Employee document fetch failed", error);
    return res.status(500).json({ success: false, message: "Unable to load employee documents. Please retry." });
  }
};

// PUT  /:documentId   multipart/form-data  (file optional - send it only to replace the scan)
export const updateEmployeeDocument = async (req: any, res: any) => {
  const { companyCode, userId } = getContext(req);
  const documentId = Number(req.params?.documentId);
  if (!companyCode || !Number.isInteger(documentId)) {
    return res.status(400).json({ success: false, message: "companyCode and a valid documentId are required." });
  }

  let fields: Record<string, any>;
  try {
    fields = readFields(req.body || {});
  } catch (e: any) {
    return res.status(400).json({ success: false, message: e.message });
  }

  let detected: { ext: string; mime: string } | null = null;
  if (req.file) {
    detected = validateFile(req.file);
    if (!detected) return res.status(400).json({ success: false, message: "Select a PDF, PNG or JPEG document up to 5 MB." });
  }

  let newKey: string | null = null;
  try {
    const existing = await query(
      `SELECT EMPLOYEE_ID, DOC_TYPE, ISSUE_DATE, EXPIRY_DATE, FILE_PATH FROM ${TABLE} WHERE COMPANY_CODE = :1 AND DOCUMENT_ID = :2`,
      [companyCode, documentId]
    );
    if (!existing.length) return res.status(404).json({ success: false, message: "Document not found." });
    const row = existing[0];

    // Date rule must also hold when only one of the two dates is being changed
    const issue = "ISSUE_DATE" in fields ? fields.ISSUE_DATE : row.ISSUE_DATE;
    const expiry = "EXPIRY_DATE" in fields ? fields.EXPIRY_DATE : row.EXPIRY_DATE;
    if (issue && expiry && new Date(expiry) < new Date(issue)) {
      return res.status(400).json({ success: false, message: "expiryDate cannot be earlier than issueDate." });
    }

    const sets: string[] = [];
    const params: any[] = [];
    const add = (col: string, val: any) => { params.push(val); sets.push(`${col} = :${params.length}`); };

    Object.entries(fields).forEach(([col, val]) => add(col, val));

    if (req.file && detected) {
      const stored = await putFile(req.file, detected, companyCode, String(row.EMPLOYEE_ID));
      newKey = stored.key;
      add("FILE_NAME", stored.fileName);
      add("FILE_PATH", stored.url);
      add("FILE_TYPE", stored.fileType);
      add("FILE_SIZE", stored.fileSize);
    }

    if (!sets.length) return res.status(400).json({ success: false, message: "Nothing to update." });

    add("UPDATED_BY", userId);
    sets.push("UPDATED_AT = SYSDATE");
    params.push(companyCode, documentId);

    await query(
      `UPDATE ${TABLE} SET ${sets.join(", ")} WHERE COMPANY_CODE = :${params.length - 1} AND DOCUMENT_ID = :${params.length}`,
      params
    );

    if (fields.IS_PRIMARY === "Y") {
      await clearOtherPrimary(companyCode, String(row.EMPLOYEE_ID), fields.DOC_TYPE ?? row.DOC_TYPE, documentId);
    }

    if (newKey) await deleteObject(keyFromUrl(row.FILE_PATH)); // old scan is no longer referenced
    return res.json({ success: true, data: { documentId } });
  } catch (error: any) {
    await deleteObject(newKey);
    if (/column limit/.test(error?.message)) return res.status(400).json({ success: false, message: error.message });
    logger.error("Employee document update failed", error);
    return res.status(500).json({ success: false, message: "Unable to update employee document. Please retry." });
  }
};

// DELETE  /:documentId
export const deleteEmployeeDocument = async (req: any, res: any) => {
  const { companyCode } = getContext(req);
  const documentId = Number(req.params?.documentId);
  if (!companyCode || !Number.isInteger(documentId)) {
    return res.status(400).json({ success: false, message: "companyCode and a valid documentId are required." });
  }

  try {
    const existing = await query(`SELECT FILE_PATH FROM ${TABLE} WHERE COMPANY_CODE = :1 AND DOCUMENT_ID = :2`, [companyCode, documentId]);
    if (!existing.length) return res.status(404).json({ success: false, message: "Document not found." });

    await query(`DELETE FROM ${TABLE} WHERE COMPANY_CODE = :1 AND DOCUMENT_ID = :2`, [companyCode, documentId]);
    await deleteObject(keyFromUrl(existing[0].FILE_PATH));
    return res.json({ success: true });
  } catch (error) {
    logger.error("Employee document delete failed", error);
    return res.status(500).json({ success: false, message: "Unable to delete employee document. Please retry." });
  }
};