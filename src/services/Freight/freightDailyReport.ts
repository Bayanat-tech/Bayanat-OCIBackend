import {queueFreightEmail} from "./freightEmailQueue";
import oracledb from 'oracledb';
export function validFreightEmail(value:unknown):boolean{return typeof value==='string'&&value.length<=254&&/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value);}
const html=(value:unknown)=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
/** Caller commits the queue entry and daily deduplication marker together. Never sends SMTP here. */
export async function queueFreightDailyReport(c:oracledb.Connection,company:string,scheduled:boolean):Promise<boolean>{
 const query=await c.execute<any>(`SELECT CONFIG_ID,SEND_TIME,RECIPIENT_EMAILS,
 CASE WHEN TRUNC(CAST(LAST_SENT_DATE AS DATE))=TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Muscat' AS DATE)) THEN 'Y' ELSE 'N' END QUEUED_TODAY,
 TO_CHAR(SYSTIMESTAMP AT TIME ZONE 'Asia/Muscat','HH24:MI') CURRENT_TIME
 FROM TRK_DAILY_REPORT_CONFIGS WHERE COMPANY_CODE=:company FOR UPDATE WAIT 2`,{company},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const config=query.rows?.[0];if(!config||config.QUEUED_TODAY==='Y'||(scheduled&&config.SEND_TIME>config.CURRENT_TIME))return false;
 const recipients=String(config.RECIPIENT_EMAILS||'').split(/[,;\n]+/).map(x=>x.trim()).filter(Boolean);
 if(!recipients.length)return false;if(recipients.some(x=>!validFreightEmail(x)))throw Error('Invalid daily report recipients');
 const claimed=await c.execute(`UPDATE TRK_DAILY_REPORT_CONFIGS SET LAST_SENT_DATE=CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Muscat' AS DATE)
 WHERE CONFIG_ID=:id AND COMPANY_CODE=:company AND (LAST_SENT_DATE IS NULL OR TRUNC(CAST(LAST_SENT_DATE AS DATE))<>TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Muscat' AS DATE)))`,{id:config.CONFIG_ID,company});
 if(!claimed.rowsAffected)return false;
 const totals=await c.execute<any>(`SELECT CASE WHEN CURRENT_STAGE='COMPLETED' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END STATUS,COUNT(*) TOTAL FROM TRK_SHIPMENT WHERE COMPANY_CODE=:company GROUP BY CASE WHEN CURRENT_STAGE='COMPLETED' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END`,{company},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const tasks=await c.execute<any>(`SELECT TASK_TYPE,ASSIGNED_TEAM,STATUS,COUNT(*) TOTAL FROM TRK_SHIPMENT_TASKS WHERE COMPANY_CODE=:company GROUP BY TASK_TYPE,ASSIGNED_TEAM,STATUS ORDER BY TASK_TYPE,ASSIGNED_TEAM,STATUS`,{company},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const body=`<h2>Freight daily report - ${html(company)}</h2><h3>Shipments</h3><ul>${(totals.rows||[]).map(row=>`<li>${html(row.STATUS)}: ${Number(row.TOTAL)}</li>`).join('')}</ul><h3>Assigned workflow stages</h3><table><tr><th>Stage</th><th>Role</th><th>Status</th><th>Jobs</th></tr>${(tasks.rows||[]).map(row=>`<tr><td>${html(row.TASK_TYPE)}</td><td>${html(row.ASSIGNED_TEAM)}</td><td>${html(row.STATUS)}</td><td>${Number(row.TOTAL)}</td></tr>`).join('')}</table>`;
 await queueFreightEmail(c,{company,to:recipients[0],cc:recipients.slice(1).join(','),body,subject:`Freight daily operational report - ${company}`});

 return true;
}
