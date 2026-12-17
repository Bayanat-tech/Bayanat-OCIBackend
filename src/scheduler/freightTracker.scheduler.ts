import cron from "node-cron";
import oracledb from "oracledb";
import TenantManager from "../database/TenantManager";
import logger from "../utils/logger";

const nodemailer = require("nodemailer");

/**
 * FREIGHT SHIPMENT TRACKER BACKGROUND SCHEDULER
 * 1. Morning DO Expiry Radar (Checks Delivery Orders expiring within 48 hours)
 * 2. SLA Task Deadline & HOLD > 24h Watchdog (In-app bell + Email escalations)
 */

export function startFreightTrackerScheduler(): void {
  logger.info("[FreightTrackerScheduler] Initializing Shipment Tracker background schedulers...");

  // 1. SLA Task Deadline & HOLD > 24h Watchdog (Runs every 5 minutes)
  cron.schedule("*/5 * * * *", async () => {
    await runTaskDeadlineCheck();
    await runHoldSlaCheck();
  });

  // 2. DO Expiry Radar (Runs daily at 08:30 AM Muscat time = 04:30 UTC)
  cron.schedule("30 4 * * *", async () => {
    await runDoExpiryCheck();
  });

  // Run initial lightweight check on startup (after 10s delay)
  setTimeout(() => {
    void runTaskDeadlineCheck();
    void runHoldSlaCheck();
    void runDoExpiryCheck();
  }, 10000);
}

async function sendEscalationEmailAndQueue(
  connection: oracledb.Connection,
  params: {
    companyCode: string;
    teamCode: string;
    subject: string;
    htmlBody: string;
  }
): Promise<void> {
  const { companyCode, teamCode, subject, htmlBody } = params;
  const recipients: string[] = [];

  try {
    const ccRes = await connection.execute(
      `SELECT CC_EMAIL FROM TRK_ALERT_CC_CONFIGS
         WHERE COMPANY_CODE = :comp
           AND (TEAM_CODE = :team OR TEAM_CODE = 'ALL')`,
      { comp: companyCode, team: teamCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    for (const row of (ccRes.rows as any[]) || []) {
      const em = String(row.CC_EMAIL || "").trim();
      if (em && em.includes("@") && !recipients.includes(em)) {
        recipients.push(em);
      }
    }
  } catch {
    // Non-blocking
  }

  if (recipients.length === 0) return;

  const emailUser = process.env.EMAIL_USER;
  const emailPass = process.env.EMAIL_PASS;
  let sentFlag = "N";

  if (emailUser && emailPass) {
    try {
      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: { user: emailUser, pass: emailPass },
      });
      await transporter.sendMail({
        from: emailUser,
        to: recipients[0],
        cc: recipients.length > 1 ? recipients.slice(1).join(", ") : undefined,
        subject,
        html: htmlBody,
      });
      sentFlag = "Y";
    } catch (err: any) {
      logger.warn(`[FreightTrackerScheduler] Email send notice: ${err?.message || err}`);
    }
  }

  try {
    await connection.execute(
      `INSERT INTO NOTIFICATION_EMAIL_INFO (
         COMPANY_CODE, TXN_NO, EMAIL_FROM, EMAIL_TO, EMAIL_CC, MAIL_BODY, SUBJECT, EMAIL_SENT
       ) VALUES (
         :comp,
         NVL((SELECT NVL(MAX(TXN_NO), 0) + 1 FROM NOTIFICATION_EMAIL_INFO WHERE COMPANY_CODE = :comp), 1),
         :efrom,
         :eto,
         :ecc,
         :body,
         :subj,
         :sent
       )`,
      {
        comp: companyCode,
        efrom: emailUser || "freight-tracker@bayanat.om",
        eto: recipients[0],
        ecc: recipients.length > 1 ? recipients.slice(1).join(", ") : null,
        body: htmlBody,
        subj: subject,
        sent: sentFlag,
      },
      { autoCommit: true }
    );
  } catch {
    // Non-blocking audit insert
  }
}

async function runDoExpiryCheck(): Promise<void> {
  let connection: oracledb.Connection | undefined;
  try {
    const tenantId = "WMSTST_TENANT";
    connection = await TenantManager.getConnection(tenantId);

    // Find jobs where DO expires within 48 hours (<= 2 days)
    const expiringDoRes = await connection.execute(
      `SELECT s.COMPANY_CODE, s.PRIN_CODE, s.JOB_NO, s.BL_NUMBER, s.DO_VALIDITY_DATE,
              ROUND((s.DO_VALIDITY_DATE - SYSDATE) * 24, 1) AS HOURS_LEFT
         FROM TRK_SHIPMENT s
        WHERE s.CURRENT_STAGE != 'COMPLETED'
          AND s.DO_VALIDITY_DATE IS NOT NULL
          AND s.DO_VALIDITY_DATE <= SYSDATE + 2`,
      {},
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rows = (expiringDoRes.rows as any[]) || [];
    for (const r of rows) {
      const hoursLeft = Number(r.HOURS_LEFT || 0);
      const timeText = hoursLeft <= 0 ? "EXPIRED" : `in ${hoursLeft} hour(s)`;
      const title = `⚠️ DO Expiry Warning (48h SLA): Job ${r.JOB_NO}`;
      const msg = `Delivery Order for B/L ${r.BL_NUMBER || r.JOB_NO} is ${timeText} (Expiry: ${new Date(r.DO_VALIDITY_DATE).toLocaleString()}). Please verify container pull-out status.`;

      // Avoid inserting duplicate notifications on the same day
      const dupCheck = await connection.execute(
        `SELECT COUNT(*) AS CNT
           FROM TRK_NOTIFICATIONS
          WHERE COMPANY_CODE = :comp AND JOB_NO = :job AND CATEGORY = 'DO_EXPIRING'
            AND TRUNC(CREATED_DT) = TRUNC(SYSDATE)`,
        { comp: r.COMPANY_CODE, job: r.JOB_NO },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const alreadyNotified = Number((dupCheck.rows as any[])?.[0]?.CNT || 0) > 0;

      if (!alreadyNotified) {
        await connection.execute(
          `INSERT INTO TRK_NOTIFICATIONS (NOTIFICATION_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, RECIPIENT_ID, CHANNEL, CATEGORY, TITLE, MESSAGE, IS_READ, CREATED_DT)
           VALUES (RAWTOHEX(SYS_GUID()), :comp, :prin, :job, 'ALL', 'IN_APP', 'DO_EXPIRING', :title, :msg, 'N', SYSDATE)`,
          {
            comp: r.COMPANY_CODE,
            prin: r.PRIN_CODE || "00000",
            job: r.JOB_NO,
            title,
            msg,
          },
          { autoCommit: true }
        );
        await sendEscalationEmailAndQueue(connection, {
          companyCode: r.COMPANY_CODE,
          teamCode: "SHIPPING_LINE",
          subject: title,
          htmlBody: `<div style="font-family:sans-serif;padding:16px"><h3>${title}</h3><p>${msg}</p></div>`,
        });
        logger.info(`[FreightTrackerScheduler] DO Expiry alert logged & emailed for Job ${r.JOB_NO} (${hoursLeft}h left)`);
      }
    }
  } catch (err: any) {
    logger.warn(`[FreightTrackerScheduler] DO Expiry check error: ${err?.message || err}`);
  } finally {
    if (connection) await connection.close();
  }
}

async function runTaskDeadlineCheck(): Promise<void> {
  let connection: oracledb.Connection | undefined;
  try {
    const tenantId = "WMSTST_TENANT";
    connection = await TenantManager.getConnection(tenantId);

    // Find in-progress tasks approaching due date within 1 hour or overdue
    const tasksRes = await connection.execute(
      `SELECT t.COMPANY_CODE, t.PRIN_CODE, t.JOB_NO, t.TASK_TYPE, t.DUE_AT,
              ROUND((t.DUE_AT - SYSDATE) * 24, 1) AS HOURS_LEFT
         FROM TRK_SHIPMENT_TASKS t
         JOIN TRK_SHIPMENT s ON s.COMPANY_CODE = t.COMPANY_CODE AND s.PRIN_CODE = t.PRIN_CODE AND s.JOB_NO = t.JOB_NO
        WHERE t.STATUS = 'IN_PROGRESS'
          AND s.CURRENT_STAGE != 'COMPLETED'
          AND t.DUE_AT IS NOT NULL
          AND t.DUE_AT <= SYSDATE + (1 / 24)`,
      {},
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rows = (tasksRes.rows as any[]) || [];
    for (const r of rows) {
      const hoursLeft = Number(r.HOURS_LEFT || 0);
      const isOverdue = hoursLeft <= 0;
      const title = isOverdue
        ? `🚨 Milestone Overdue: Job ${r.JOB_NO} (${r.TASK_TYPE})`
        : `⏱️ Deadline Approaching: Job ${r.JOB_NO} (${r.TASK_TYPE})`;
      const msg = isOverdue
        ? `Task ${r.TASK_TYPE} on Job ${r.JOB_NO} is OVERDUE by ${Math.abs(hoursLeft)} hour(s). Immediate action required.`
        : `Task ${r.TASK_TYPE} on Job ${r.JOB_NO} is due in ${hoursLeft} hour(s). Please complete milestone.`;

      // Avoid spamming if notified in last 6 hours
      const dupCheck = await connection.execute(
        `SELECT COUNT(*) AS CNT
           FROM TRK_NOTIFICATIONS
          WHERE COMPANY_CODE = :comp AND JOB_NO = :job AND CATEGORY = 'TASK_OVERDUE'
            AND CREATED_DT >= SYSDATE - (6 / 24)`,
        { comp: r.COMPANY_CODE, job: r.JOB_NO },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const alreadyNotified = Number((dupCheck.rows as any[])?.[0]?.CNT || 0) > 0;

      if (!alreadyNotified) {
        await connection.execute(
          `INSERT INTO TRK_NOTIFICATIONS (NOTIFICATION_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, RECIPIENT_ID, CHANNEL, CATEGORY, TITLE, MESSAGE, IS_READ, CREATED_DT)
           VALUES (RAWTOHEX(SYS_GUID()), :comp, :prin, :job, 'ALL', 'IN_APP', 'TASK_OVERDUE', :title, :msg, 'N', SYSDATE)`,
          {
            comp: r.COMPANY_CODE,
            prin: r.PRIN_CODE || "00000",
            job: r.JOB_NO,
            title,
            msg,
          },
          { autoCommit: true }
        );
        if (isOverdue) {
          await sendEscalationEmailAndQueue(connection, {
            companyCode: r.COMPANY_CODE,
            teamCode: String(r.TASK_TYPE || "ALL"),
            subject: title,
            htmlBody: `<div style="font-family:sans-serif;padding:16px"><h3>${title}</h3><p>${msg}</p></div>`,
          });
        }
        logger.info(`[FreightTrackerScheduler] Task deadline notification logged for Job ${r.JOB_NO} (${r.TASK_TYPE})`);
      }
    }
  } catch (err: any) {
    logger.warn(`[FreightTrackerScheduler] Task deadline check notice: ${err?.message || err}`);
  } finally {
    if (connection) await connection.close();
  }
}

async function runHoldSlaCheck(): Promise<void> {
  let connection: oracledb.Connection | undefined;
  try {
    const tenantId = "WMSTST_TENANT";
    connection = await TenantManager.getConnection(tenantId);

    // Find stages on HOLD / ON_HOLD for more than 24 hours
    const holdRes = await connection.execute(
      `SELECT t.COMPANY_CODE, t.PRIN_CODE, t.JOB_NO, t.TASK_TYPE, t.HOLD_REASON,
              ROUND((SYSDATE - NVL(t.UPDATED_AT, t.CREATED_DT)) * 24, 1) AS HOURS_ON_HOLD
         FROM TRK_SHIPMENT_TASKS t
         JOIN TRK_SHIPMENT s ON s.COMPANY_CODE = t.COMPANY_CODE AND s.PRIN_CODE = t.PRIN_CODE AND s.JOB_NO = t.JOB_NO
        WHERE UPPER(t.STATUS) IN ('HOLD', 'ON_HOLD')
          AND s.CURRENT_STAGE != 'COMPLETED'
          AND NVL(t.UPDATED_AT, t.CREATED_DT) <= SYSDATE - 1`,
      {},
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const rows = (holdRes.rows as any[]) || [];
    for (const r of rows) {
      const hoursOnHold = Number(r.HOURS_ON_HOLD || 24);
      const title = `🚨 Hold SLA Breach (>24h): Job ${r.JOB_NO} (${r.TASK_TYPE})`;
      const msg = `Stage ${r.TASK_TYPE} on Job ${r.JOB_NO} has been ON HOLD for ${hoursOnHold} hour(s)${r.HOLD_REASON ? ` (Reason: ${r.HOLD_REASON})` : ""}. Escalation triggered.`;

      const dupCheck = await connection.execute(
        `SELECT COUNT(*) AS CNT
           FROM TRK_NOTIFICATIONS
          WHERE COMPANY_CODE = :comp AND JOB_NO = :job AND CATEGORY = 'HOLD_SLA_BREACH'
            AND CREATED_DT >= SYSDATE - 1`,
        { comp: r.COMPANY_CODE, job: r.JOB_NO },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const alreadyNotified = Number((dupCheck.rows as any[])?.[0]?.CNT || 0) > 0;

      if (!alreadyNotified) {
        await connection.execute(
          `INSERT INTO TRK_NOTIFICATIONS (NOTIFICATION_ID, COMPANY_CODE, PRIN_CODE, JOB_NO, RECIPIENT_ID, CHANNEL, CATEGORY, TITLE, MESSAGE, IS_READ, CREATED_DT)
           VALUES (RAWTOHEX(SYS_GUID()), :comp, :prin, :job, 'ALL', 'IN_APP', 'HOLD_SLA_BREACH', :title, :msg, 'N', SYSDATE)`,
          {
            comp: r.COMPANY_CODE,
            prin: r.PRIN_CODE || "00000",
            job: r.JOB_NO,
            title,
            msg,
          },
          { autoCommit: true }
        );
        await sendEscalationEmailAndQueue(connection, {
          companyCode: r.COMPANY_CODE,
          teamCode: String(r.TASK_TYPE || "ALL"),
          subject: title,
          htmlBody: `<div style="font-family:sans-serif;padding:16px"><h3>${title}</h3><p>${msg}</p></div>`,
        });
        logger.info(`[FreightTrackerScheduler] Hold >24h SLA escalation logged & emailed for Job ${r.JOB_NO} (${r.TASK_TYPE})`);
      }
    }
  } catch (err: any) {
    logger.warn(`[FreightTrackerScheduler] Hold SLA check notice: ${err?.message || err}`);
  } finally {
    if (connection) await connection.close();
  }
}

