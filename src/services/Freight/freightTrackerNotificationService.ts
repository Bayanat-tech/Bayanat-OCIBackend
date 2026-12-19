import {stageNotificationContext} from "./freightStageNotification";
import { assignedJobFlow } from "./freightWorkflowRuntime";
import oracledb from "oracledb";
const nodemailer = require("nodemailer");

type Connection = oracledb.Connection;

interface TrackerNotificationPayload {
  companyCode: string;
  prinCode: string;
  jobNo: string;
  taskType: string;
  status: "IN_PROGRESS" | "ON_HOLD" | "COMPLETED";
  holdEntity?: string | null;
  holdReason?: string | null;
  holdRemark?: string | null;
  releaseRemark?: string | null;
  actorId?: string | null;
}

export async function sendTrackerStageEmail(
  connection: Connection,
  payload: TrackerNotificationPayload
): Promise<void> {
  const emailUser = process.env.EMAIL_USER;
  const emailPass = process.env.EMAIL_PASS;

  if (!emailUser || !emailPass) {
    console.log("[TrackerNotification] Email credentials not configured, skipping email dispatch.");
    return;
  }

  try {
    // 1. Fetch Job & Principal details for contextual email
    const jobRes = await connection.execute(
      `SELECT j.DOC_REF, j.PORT_CODE, j.DESTINATION_PORT, p.PRIN_NAME
         FROM TI_JOB j
         LEFT JOIN MS_PRINCIPAL p
           ON p.COMPANY_CODE = j.COMPANY_CODE AND p.PRIN_CODE = j.PRIN_CODE
        WHERE j.COMPANY_CODE = :comp AND j.PRIN_CODE=:prin AND j.JOB_NO = :job`,
      { comp: payload.companyCode, prin:payload.prinCode, job: payload.jobNo },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const jobRow: any = (jobRes.rows as any[])?.[0] || {};
    const docRef = jobRow.DOC_REF || "—";
    const prinName = jobRow.PRIN_NAME || "Valued Principal";
    const prinEmail: string | null = null;

    const flow = await assignedJobFlow(connection,payload.companyCode,payload.prinCode,payload.jobNo,[]);
    const {current,next,title:stageTitle,total}=stageNotificationContext(flow,payload.taskType);
    const finalStage=payload.status==='COMPLETED' && !!current && !next;
    const nextConfig = {nextRole:next?.assigned_role || '',nextTitle:next?.title || 'Workflow complete',actionDescription:next?.subtitle || `All ${total} assigned stages are complete.`};
    const targetRole = payload.status === 'COMPLETED' ? next?.assigned_role || current?.assigned_role : current?.assigned_role;

    // 3. Query all active users who have access to this stage from SEC_LOGINTEST & SEC_ROLE_FUNCTION_ACCESS_USER
    const userEmails: string[] = [];
    try {
      const userRes = await connection.execute(
        `SELECT DISTINCT NVL(u.EMAIL_ID, u.CONTACT_EMAIL) AS USER_EMAIL
           FROM CUSTOMERS.SEC_LOGINTEST u
           JOIN SEC_ROLE_FUNCTION_ACCESS_USER a
             ON UPPER(TRIM(a.LOGINID)) = UPPER(TRIM(u.LOGINID)) AND a.COMPANY_CODE = :comp
          JOIN SEC_ROLE_MASTER r ON r.COMPANY_CODE=a.COMPANY_CODE AND r.ROLE_ID=a.SERIAL_NO_OR_ROLE_ID
          WHERE (UPPER(TRIM(r.ROLE_DESC))=UPPER(TRIM(:role)) OR TO_CHAR(r.ROLE_ID)=:role)
            AND u.COMPANY_CODE=:comp
            AND u.ACTIVE_FLAG = 'Y'
            AND (u.EMAIL_ID IS NOT NULL OR u.CONTACT_EMAIL IS NOT NULL)`,
        { comp: payload.companyCode, role: targetRole || "" },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );

      for (const r of (userRes.rows as any[]) || []) {
        const em = String(r.USER_EMAIL || "").trim();
        if (em && em.includes("@") && !userEmails.includes(em)) {
          userEmails.push(em);
        }
      }
    } catch (uErr: any) {
      console.warn("[TrackerNotification] User email lookup notice:", uErr?.message || uErr);
    }

    // 4. Setup Transporter
    const transporter = nodemailer.createTransport({
      service: "Outlook365",
      auth: {
        user: emailUser,
        pass: emailPass,
      },
    });

    let subject = "";
    let htmlContent = "";
    const recipients = userEmails.length > 0 ? userEmails : [prinEmail || emailUser];
    const targetEmail = recipients.join(", ");

    if (payload.status === "ON_HOLD") {
      // ── HOLD ALERT ──
      subject = `[HOLD ALERT] Freight Job ${payload.jobNo} - Stage: ${stageTitle}`;
      htmlContent = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #fed7aa; border-radius: 12px; overflow: hidden;">
          <div style="background-color: #f97316; padding: 18px 24px; color: white;">
            <h2 style="margin: 0; font-size: 20px;">Freight Milestone On Hold</h2>
            <p style="margin: 4px 0 0; font-size: 13px; opacity: 0.9;">Action Required for Job: ${payload.jobNo}</p>
          </div>
          <div style="padding: 24px; background-color: #fffaf5; color: #334155; line-height: 1.6;">
            <p><strong>Job Number:</strong> ${payload.jobNo}</p>
            <p><strong>B/L / Document Reference:</strong> ${docRef}</p>
            <p><strong>Principal / Customer:</strong> ${prinName}</p>
            <p><strong>Held Stage:</strong> <span style="color: #c2410c; font-weight: bold;">${stageTitle}</span></p>
            <p><strong>Held By External Entity:</strong> ${payload.holdEntity || "Operational Review"}</p>
            <p><strong>Hold Reason:</strong> ${payload.holdReason || "Pending clearance"}</p>
            <div style="background-color: #ffedd5; padding: 12px 16px; border-left: 4px solid #f97316; border-radius: 4px; margin: 16px 0;">
              <strong>Remarks:</strong> <em>"${payload.holdRemark || "Operational review requested."}"</em>
            </div>
            <p style="font-size: 12px; color: #64748b; margin-top: 24px;">Logged by user <strong>${payload.actorId}</strong> in Bayanat Freight Tracking System.</p>
          </div>
        </div>
      `;
    } else if (payload.status === "COMPLETED") {
      // ── STAGE ADVANCED NOTIFICATION ──

      subject = finalStage ? `[WORKFLOW COMPLETED] Freight Job ${payload.jobNo} (${stageTitle})` : `[STAGE COMPLETED] Freight Job ${payload.jobNo} - Next: ${nextConfig.nextTitle}`;
      htmlContent = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #cbd5e1; border-radius: 12px; overflow: hidden;">
          <div style="background-color: #00378C; padding: 18px 24px; color: white;">
            <h2 style="margin: 0; font-size: 20px;">${finalStage ? "Freight Workflow Completed" : "Freight Milestone Completed"}</h2>
            <p style="margin: 4px 0 0; font-size: 13px; opacity: 0.9;">Job: ${payload.jobNo} &bull; Ref: ${docRef}</p>
          </div>
          <div style="padding: 24px; background-color: #ffffff; color: #334155; line-height: 1.6;">
            <p><strong>Completed Stage:</strong> <span style="color: #15803d; font-weight: bold;">✓ ${stageTitle}</span></p>
            <p><strong>Completed By:</strong> ${payload.actorId}</p>
            <p><strong>Principal:</strong> ${prinName}</p>
            
            <div style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 16px; margin: 18px 0;">
              <h4 style="margin: 0 0 6px; color: #1e40af; font-size: 15px;">${finalStage ? "Workflow status" : "Next assigned step"}: ${nextConfig.nextTitle}${nextConfig.nextRole ? ` (${nextConfig.nextRole})` : ""}</h4>
              <p style="margin: 0; font-size: 13px; color: #1e3a8a;">${nextConfig.actionDescription}</p>
            </div>

            <p style="font-size: 12px; color: #64748b; margin-top: 24px;">This notification was auto-generated by the Bayan Freight Management System.</p>
          </div>
        </div>
      `;
    } else if (payload.releaseRemark) {
      // ── HOLD RELEASED NOTIFICATION ──
      subject = `[HOLD RELEASED] Freight Job ${payload.jobNo} - Stage: ${stageTitle}`;
      htmlContent = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #bbf7d0; border-radius: 12px; overflow: hidden;">
          <div style="background-color: #16a34a; padding: 18px 24px; color: white;">
            <h2 style="margin: 0; font-size: 20px;">Hold Released — Stage Resumed</h2>
            <p style="margin: 4px 0 0; font-size: 13px; opacity: 0.9;">Job: ${payload.jobNo}</p>
          </div>
          <div style="padding: 24px; background-color: #f0fdf4; color: #334155; line-height: 1.6;">
            <p><strong>Stage:</strong> ${stageTitle}</p>
            <p><strong>Resolution:</strong> <em>"${payload.releaseRemark}"</em></p>
            <p><strong>Released By:</strong> ${payload.actorId}</p>
            <p style="font-size: 12px; color: #64748b; margin-top: 20px;">The operational hold has been resolved and this stage is now actively in progress.</p>
          </div>
        </div>
      `;
    }

    // Query Team CC Configs configured by Admin
    const ccEmails: string[] = [];
    try {
      const ccRes = await connection.execute(
        `SELECT CC_EMAIL FROM TRK_ALERT_CC_CONFIGS
           WHERE COMPANY_CODE = :comp
             AND (TEAM_CODE = :team OR TEAM_CODE = :role OR TEAM_CODE = 'ALL')`,
        { comp: payload.companyCode, team: payload.taskType, role: targetRole || "" },
        { outFormat: (oracledb as any).OUT_FORMAT_OBJECT }
      );
      for (const r of (ccRes.rows as any[]) || []) {
        const em = String(r.CC_EMAIL || "").trim();
        if (em && em.includes("@") && !ccEmails.includes(em)) {
          ccEmails.push(em);
        }
      }
    } catch (ccErr) {
      console.warn("[TrackerNotification] Alert CC lookup notice:", ccErr);
    }

    let directSent = false;
    if (subject && htmlContent && emailUser && emailPass) {
      try {
        await transporter.sendMail({
          from: emailUser,
          to: targetEmail,
          cc: ccEmails.length > 0 ? ccEmails.join(", ") : undefined,
          subject,
          html: htmlContent,
        });
        directSent = true;
        console.log(`[TrackerNotification] Direct email dispatched for Job ${payload.jobNo} (${payload.status}) to ${targetEmail}`);
      } catch (directErr) {
        console.warn(`[TrackerNotification] Direct SMTP send notice:`, directErr);
      }
    }

    // 5. Queue into Bayanat ERP NOTIFICATION_EMAIL_INFO for scheduler audit & delivery
    if (subject && htmlContent) {
      try {
        const ccStr = ccEmails.length > 0 ? ccEmails.join(", ") : null;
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
            comp: payload.companyCode,
            efrom: emailUser || "freight-tracker@bayanat.om",
            eto: targetEmail,
            ecc: ccStr,
            body: htmlContent,
            subj: subject,
            sent: directSent ? "Y" : "N",
          },
          { autoCommit: true }
        );
        console.log(`[TrackerNotification] Queued into NOTIFICATION_EMAIL_INFO for Job ${payload.jobNo} (sent=${directSent ? 'Y' : 'N'})`);
      } catch (queueErr: any) {
        console.warn("[TrackerNotification] NOTIFICATION_EMAIL_INFO queue warning:", queueErr?.message || queueErr);
      }

      // The controller records the in-app notification in the stage transaction.

    }
  } catch (emailErr: any) {
    console.warn(`[TrackerNotification] Failed to process notification for Job ${payload.jobNo}:`, emailErr?.message || emailErr);
  }
}
