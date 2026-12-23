import {registrationMailError} from './registrationMailError';
import oracledb from 'oracledb';
import {PlatformAdminService as Platform,PlatformError} from './platformAdmin.service';
import {sendRegistrationMail} from '../../scheduler/billingEmail';
import {registrationAppUrl} from './registrationRuntime.service';
import {registrationCountries} from './registrationCountries.service';
import {registrationSecurityView} from './registrationConnection.service';

const options={outFormat:oracledb.OUT_FORMAT_OBJECT,fetchInfo:{PAYLOAD:{type:oracledb.STRING},CONFIG_JSON:{type:oracledb.STRING}}};
const read=async(c:oracledb.Connection,sql:string,b:any={})=>(await c.execute<any>(sql,b,options)).rows||[];
export const validReviewEmail=(value:string)=>value.length<=254&&/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value);

export class RegistrationReviewService {
 private static readyUntil=0;
 static async access(actor:string) {
  const access=await Platform.getAccess(actor),login=actor.trim().toLowerCase();
  if(!access||!((login==='prodadmin'&&access.scope==='ALL')||(login==='qaadmin'&&access.scope==='SCOPED')))
   throw new PlatformError('Registration review is restricted to PRODADMIN and QAADMIN',403);
  return access;
 }
 static async ready(c?:oracledb.Connection) {
  if(Date.now()<this.readyUntil)return;
  const check=async(conn:oracledb.Connection)=>{
   if(!(await read(conn,"SELECT 1 FROM ALL_TABLES WHERE OWNER='CUSTOMERS' AND TABLE_NAME='SEC_REGISTRATION_REVIEW'")).length)
    throw new PlatformError('Registration approval storage needs to be installed by the administrator',503);
   this.readyUntil=Date.now()+30000;
  };
  if(c)await check(c);else await Platform.root(check);
 }
 static async create(c:oracledb.Connection,email:string,notificationEmail:string) {
  await this.ready(c);
  const result=await c.execute(`INSERT INTO CUSTOMERS.SEC_REGISTRATION_REVIEW(SIGNUP_ID,NOTIFY_EMAIL)
    SELECT SIGNUP_ID,:notificationEmail FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE EMAIL=:email`,{email,notificationEmail:validReviewEmail(notificationEmail)?notificationEmail:null});
  if(result.rowsAffected!==1)throw new PlatformError('Registration approval request could not be recorded',503);
 }
 static async updateRecipient(c:oracledb.Connection,tenant:string,address:string) {
  await this.ready(c);
  await c.execute(`UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET NOTIFY_EMAIL=:address,ADMIN_MAIL_STATUS='PENDING',ADMIN_MAIL_ATTEMPTS=0,ADMIN_MAIL_ERROR=NULL,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)
   WHERE STATUS='PENDING' AND ADMIN_MAIL_STATUS IN ('PENDING','FAILED') AND SIGNUP_ID IN(SELECT SIGNUP_ID FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE TENANT_ID=:tenant)`,{address,tenant});
 }
 static async assertApproved(tenant:string,company:string) {
  await this.ready();
  const row=await Platform.root(async c=>(await read(c,`SELECT v.STATUS FROM CUSTOMERS.SEC_REGISTRATION_REVIEW v
   JOIN CUSTOMERS.SEC_PUBLIC_SIGNUP r ON r.SIGNUP_ID=v.SIGNUP_ID WHERE r.TENANT_ID=:tenant AND r.COMPANY_CODE=:company AND r.STATE='COMPLETE'`,{tenant,company}))[0]);
  if(row?.STATUS==='PENDING')throw new PlatformError('Your registration is awaiting administrator approval. We will email you when your company is ready.',403);
  if(row?.STATUS==='REJECTED')throw new PlatformError('Your registration was not approved. Check your email or contact Bayanat.',403);
 }
 static async overview(actor:string,input:any={}) {
  const access=await this.access(actor);await this.ready();
  const page=Math.max(1,Math.min(100000,Number.isFinite(Number(input.page))?Math.floor(Number(input.page))||1:1)),status=String(input.status||'PENDING').toUpperCase();
  if(!['ALL','UNVERIFIED','PENDING','APPROVED','REJECTED'].includes(status))throw new PlatformError('Choose a valid registration status');
  const binds:any={},scope=access.scope==='ALL'?'1=1':access.tenants.filter(t=>t!=='root').map((t,i)=>{binds['tenant'+i]=t;return `r.TENANT_ID=:tenant${i}`;}).join(' OR ')||'1=0';
  return Platform.root(async c=>{
   const metrics=(await read(c,`SELECT COUNT(*) TOTAL,SUM(CASE WHEN r.STATE='PENDING' THEN 1 ELSE 0 END) UNVERIFIED,
    SUM(CASE WHEN r.STATE='COMPLETE' AND v.STATUS='PENDING' THEN 1 ELSE 0 END) PENDING,
    SUM(CASE WHEN r.STATE='COMPLETE' AND v.STATUS='REJECTED' THEN 1 ELSE 0 END) REJECTED,SUM(CASE WHEN r.STATE='COMPLETE' AND (v.STATUS='APPROVED' OR v.STATUS IS NULL) THEN 1 ELSE 0 END) APPROVED
    FROM CUSTOMERS.SEC_PUBLIC_SIGNUP r LEFT JOIN CUSTOMERS.SEC_REGISTRATION_REVIEW v ON v.SIGNUP_ID=r.SIGNUP_ID WHERE r.STATE IN ('PENDING','COMPLETE') AND (${scope})`,binds))[0];
   const search=String(input.search||'').trim().slice(0,100);
   const state=status==='ALL'?"r.STATE IN ('PENDING','COMPLETE')":status==='UNVERIFIED'?"r.STATE='PENDING'":"r.STATE='COMPLETE'";
   const decision=['ALL','UNVERIFIED'].includes(status)?'':status==='APPROVED'?" AND (v.STATUS='APPROVED' OR v.STATUS IS NULL)":' AND v.STATUS=:status';
   const filter=`${state} AND (${scope})${decision}${search?" AND (LOWER(r.COMPANY_CODE) LIKE :search OR LOWER(JSON_VALUE(r.PAYLOAD,'$.publicCompanyCode')) LIKE :search OR LOWER(r.EMAIL) LIKE :search OR LOWER(JSON_VALUE(r.PAYLOAD,'$.name')) LIKE :search)":''}`;
   const listBinds={...binds,...(['PENDING','REJECTED'].includes(status)?{status}:{}),...(search?{search:'%'+search.toLowerCase()+'%'}:{})};
   const count=Number((await read(c,`SELECT COUNT(*) CNT FROM CUSTOMERS.SEC_PUBLIC_SIGNUP r LEFT JOIN CUSTOMERS.SEC_REGISTRATION_REVIEW v ON v.SIGNUP_ID=r.SIGNUP_ID WHERE ${filter}`,listBinds))[0].CNT);
   const rows=await read(c,`SELECT r.SIGNUP_ID,r.EMAIL,r.PAYLOAD,r.TENANT_ID,r.COMPANY_CODE,r.STATE REGISTRATION_STATE,r.SETUP_STATUS,r.WELCOME_STATUS,
    TO_CHAR(r.CREATED_AT,'YYYY-MM-DD HH24:MI') CREATED_AT,TO_CHAR(v.REQUESTED_AT,'YYYY-MM-DD HH24:MI') SUBMITTED_AT,TO_CHAR(r.TRIAL_END_AT,'YYYY-MM-DD HH24:MI') TRIAL_END_AT,
    CASE WHEN r.STATE='COMPLETE' AND r.SETUP_STATUS='READY' AND (v.STATUS='APPROVED' OR v.STATUS IS NULL) AND r.TRIAL_END_AT IS NOT NULL
      THEN GREATEST(0,CEIL(CAST(r.TRIAL_END_AT AS DATE)-CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE))) END TRIAL_DAYS_REMAINING,
    CASE WHEN r.EXPIRES_AT<=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) THEN 'Y' ELSE 'N' END VERIFICATION_EXPIRED,
    CASE WHEN r.STATE='PENDING' THEN 'UNVERIFIED' ELSE NVL(v.STATUS,'EXISTING') END REVIEW_STATUS,v.REVIEWED_BY,TO_CHAR(v.REVIEWED_AT,'YYYY-MM-DD HH24:MI') REVIEWED_AT,v.REASON,v.ADMIN_MAIL_STATUS,v.ADMIN_MAIL_ERROR,v.NOTIFY_EMAIL
    FROM CUSTOMERS.SEC_PUBLIC_SIGNUP r LEFT JOIN CUSTOMERS.SEC_REGISTRATION_REVIEW v ON v.SIGNUP_ID=r.SIGNUP_ID WHERE ${filter}
    ORDER BY r.CREATED_AT DESC,r.SIGNUP_ID DESC OFFSET :offset ROWS FETCH NEXT 20 ROWS ONLY`,{...listBinds,offset:(page-1)*20});
   const countries=new Map<string,Awaited<ReturnType<typeof registrationCountries>>>();
   for(const tenant of new Set<string>(rows.map(row=>row.TENANT_ID)))countries.set(tenant,await registrationCountries(tenant));
   return {metrics:metrics||{},count,page,rows:rows.map(row=>{const p=JSON.parse(row.PAYLOAD);const {PAYLOAD,...safe}=row;const country=countries.get(row.TENANT_ID)?.find(value=>value.code.toUpperCase()===String(p.country||'').trim().toUpperCase());return {...safe,publicCompanyCode:p.publicCompanyCode||row.COMPANY_CODE,companyName:p.name,adminName:p.username,loginid:p.loginid,address:p.address,address2:p.address2||'',phone:p.phone,country:p.country,countryName:country?.name||p.country,countryIso2:country?.iso2||null,security:registrationSecurityView(p.registrationSecurity,country?.iso2),modules:p.quote.modules,contacts:p.copyEmails||[]};})};
  });
 }
 static async decide(actor:string,id:number,input:any) {
  input=input||{};
  const access=await this.access(actor);await this.ready();
  if(!Number.isSafeInteger(id)||id<=0||!['APPROVED','REJECTED'].includes(input.decision))throw new PlatformError('Choose approve or reject');
  const reason=String(input.reason||'').trim();
  if(reason.length>1000||input.decision==='REJECTED'&&!reason)throw new PlatformError('Enter a rejection reason of 1 to 1000 characters');
  const result=await Platform.root(async c=>{
   try{
    const [row]=await read(c,`SELECT r.TENANT_ID,r.COMPANY_CODE,r.PAYLOAD,v.STATUS FROM CUSTOMERS.SEC_PUBLIC_SIGNUP r
      JOIN CUSTOMERS.SEC_REGISTRATION_REVIEW v ON v.SIGNUP_ID=r.SIGNUP_ID WHERE r.SIGNUP_ID=:id AND r.STATE='COMPLETE' FOR UPDATE OF v.STATUS WAIT 5`,{id});
    if(!row||access.scope!=='ALL'&&!access.tenants.includes(row.TENANT_ID))throw new PlatformError('Registration request not found in your allowed tenants',404);
    if(row.STATUS!=='PENDING')throw new PlatformError('This request was already reviewed. Refresh the list.',409);
    await c.execute(`UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET STATUS=:decision,REVIEWED_BY=:actor,REVIEWED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP),REASON=:reason,
     REJECT_MAIL_STATUS=CASE WHEN :decision='REJECTED' THEN 'PENDING' ELSE 'NOT_REQUIRED' END,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE SIGNUP_ID=:id`,{decision:input.decision,actor,reason:reason||null,id});
    await Platform.audit(actor,row.TENANT_ID,row.COMPANY_CODE,input.decision,'PUBLIC_REGISTRATION_REVIEW',{signupId:id,reason:reason||null},c);
    await c.commit();return {payload:JSON.parse(row.PAYLOAD),decision:input.decision};
   }catch(e){await c.rollback();throw e;}
  });
  if(result.decision==='APPROVED'){
   const {PublicRegistrationService}=await import('./publicRegistration.service');
   try{await PublicRegistrationService.finishSetup(result.payload);return {decision:result.decision,setupReady:true,message:'Approved. The company is ready; the approval email is queued.'};}
   catch{return {decision:result.decision,setupReady:false,message:'Approved. Company setup will retry automatically; sign-in stays blocked until setup is ready.'};}
  }
  return {decision:result.decision,message:'Registration rejected. The applicant notification is queued.'};
 }
 static async extendTrial(actor:string,id:number,input:any={}) {
  const access=await this.access(actor);await this.ready();
  if(!Number.isSafeInteger(id)||id<1)throw new PlatformError('Choose a registration request');
  const days=Number(input?.days??30);
  if(!Number.isSafeInteger(days)||days<1||days>3650)throw new PlatformError('Enter trial extension between 1 and 3650 days');
  const row=await Platform.root(async c=>{
   try{
    const [item]=await read(c,`SELECT r.TENANT_ID,r.COMPANY_CODE,r.STATE,r.SETUP_STATUS,NVL(v.STATUS,'EXISTING') REVIEW_STATUS FROM CUSTOMERS.SEC_PUBLIC_SIGNUP r LEFT JOIN CUSTOMERS.SEC_REGISTRATION_REVIEW v ON v.SIGNUP_ID=r.SIGNUP_ID WHERE r.SIGNUP_ID=:id FOR UPDATE OF r.TRIAL_END_AT WAIT 5`,{id});
    if(!item||access.scope!=='ALL'&&!access.tenants.includes(item.TENANT_ID))throw new PlatformError('Registration request not found in your allowed tenants',404);
    if(item.STATE!=='COMPLETE'||item.SETUP_STATUS!=='READY'||!['APPROVED','EXISTING'].includes(item.REVIEW_STATUS))throw new PlatformError('Only approved and active registrations can be extended');
    await c.execute(`UPDATE CUSTOMERS.SEC_PUBLIC_SIGNUP SET TRIAL_END_AT=GREATEST(NVL(TRIAL_END_AT,CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)),CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP))+NUMTODSINTERVAL(:days,'DAY'),UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE SIGNUP_ID=:id`,{days,id});
    await Platform.audit(actor,item.TENANT_ID,item.COMPANY_CODE,'TRIAL_EXTENDED','PUBLIC_REGISTRATION_REVIEW',{signupId:id,days},c);
    await c.commit();
    const [updated]=await read(c,`SELECT TO_CHAR(TRIAL_END_AT,'YYYY-MM-DD HH24:MI') TRIAL_END_AT FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE SIGNUP_ID=:id`,{id});
    return {companyCode:item.COMPANY_CODE,trialEndAt:updated?.TRIAL_END_AT};
   }catch(e){await c.rollback();throw e;}
  });
  return {days,trialEndAt:row.trialEndAt,message:`Access allowed for +${days} day(s). Company can now sign in and use the system.`};
 }
 static async retryAdminMail(actor:string,id:number,send=sendRegistrationMail) {
  const access=await this.access(actor);await this.ready();
  if(!Number.isSafeInteger(id)||id<1)throw new PlatformError('Choose a registration request');
  const item=await Platform.root(async c=>{try{
   const [row]=await read(c,`SELECT r.TENANT_ID,r.COMPANY_CODE,r.PAYLOAD,v.STATUS,v.NOTIFY_EMAIL,v.ADMIN_MAIL_STATUS,
    CASE WHEN v.ADMIN_MAIL_LAST_ATTEMPT>CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)-INTERVAL '2' MINUTE THEN 1 ELSE 0 END RECENT
    FROM CUSTOMERS.SEC_REGISTRATION_REVIEW v JOIN CUSTOMERS.SEC_PUBLIC_SIGNUP r ON r.SIGNUP_ID=v.SIGNUP_ID
    WHERE r.SIGNUP_ID=:id AND r.STATE='COMPLETE' FOR UPDATE OF v.ADMIN_MAIL_STATUS WAIT 5`,{id});
   if(!row||access.scope!=='ALL'&&!access.tenants.includes(row.TENANT_ID))throw new PlatformError('Verified registration request not found in your allowed tenants',404);
   if(!['PENDING','FAILED'].includes(row.ADMIN_MAIL_STATUS))throw new PlatformError(row.ADMIN_MAIL_STATUS==='SENT'?'This admin notification was already sent.':'An admin notification is already being sent.',409);
   if(Number(row.RECENT))throw new PlatformError('Wait two minutes before retrying this email.',429);
   const [saved]=await read(c,'SELECT CONFIG_JSON FROM CUSTOMERS.SEC_REGISTRATION_CONFIG WHERE CONFIG_ID=1');
   const config=saved?JSON.parse(saved.CONFIG_JSON):{},recipient=String(config.tenant===row.TENANT_ID?config.reviewEmail||'':row.NOTIFY_EMAIL||'').trim().toLowerCase();
   if(!validReviewEmail(recipient))throw new PlatformError('Set a valid system-admin notification email in registration settings');
   const appUrl=registrationAppUrl(config).toString();
   await c.execute(`UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET NOTIFY_EMAIL=:recipient,ADMIN_MAIL_STATUS='SENDING',ADMIN_MAIL_ERROR=NULL,ADMIN_MAIL_ATTEMPTS=ADMIN_MAIL_ATTEMPTS+1,
    ADMIN_MAIL_LAST_ATTEMPT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP),UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE SIGNUP_ID=:id`,{recipient,id});
   await Platform.audit(actor,row.TENANT_ID,row.COMPANY_CODE,'EMAIL_RETRY','PUBLIC_REGISTRATION_REVIEW',{signupId:id,recipient},c);await c.commit();return {...row,recipient,appUrl};
  }catch(error){await c.rollback();throw error;}});
  let error:string|null=null;
  try{const p=JSON.parse(item.PAYLOAD);const state=item.STATUS==='PENDING'?'Awaiting administrator review':item.STATUS==='APPROVED'?'Approved':'Rejected';
   await send(item.recipient,'Bayanat registration update',`A verified company registration has an update.\n\nCompany: ${p.name} (${p.publicCompanyCode||p.company})\nAdministrator: ${p.username}\nEmail: ${p.adminEmail}\nStatus when this notice was queued: ${state}\n\nSign in to view the current status:\n${new URL('/workspace/security/platform-admin',item.appUrl)}\n\nNo password or verification token is included.`);
  }catch(failure){error=registrationMailError(failure);console.error('Registration admin notification retry failed',{signupId:id,error});}
  await Platform.root(async c=>{await c.execute("UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET ADMIN_MAIL_STATUS=:status,ADMIN_MAIL_ERROR=:error,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE SIGNUP_ID=:id AND ADMIN_MAIL_STATUS='SENDING'",{id,status:error?'FAILED':'SENT',error});await c.commit();});
  return {sent:!error,message:error||'Registration update email sent to the system-admin mailbox.'};
 }
 static async processNotifications(send=sendRegistrationMail) {
  await this.ready();
  await Platform.root(async c=>{await c.execute(`UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET
   ADMIN_MAIL_STATUS=CASE WHEN ADMIN_MAIL_STATUS='SENDING' THEN 'FAILED' ELSE ADMIN_MAIL_STATUS END,
   REJECT_MAIL_STATUS=CASE WHEN REJECT_MAIL_STATUS='SENDING' THEN 'FAILED' ELSE REJECT_MAIL_STATUS END
   WHERE UPDATED_AT<CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)-INTERVAL '30' MINUTE AND (ADMIN_MAIL_STATUS='SENDING' OR REJECT_MAIL_STATUS='SENDING')`);await c.commit();});
  const config=await Platform.root(async c=>{const [row]=await read(c,'SELECT CONFIG_JSON FROM CUSTOMERS.SEC_REGISTRATION_CONFIG WHERE CONFIG_ID=1');return row?JSON.parse(row.CONFIG_JSON):{};});
  const appUrl=registrationAppUrl(config);
  const rows=await Platform.root(c=>read(c,`SELECT v.SIGNUP_ID,v.STATUS,v.NOTIFY_EMAIL,v.REASON,v.ADMIN_MAIL_STATUS,v.REJECT_MAIL_STATUS,r.PAYLOAD FROM CUSTOMERS.SEC_REGISTRATION_REVIEW v
   JOIN CUSTOMERS.SEC_PUBLIC_SIGNUP r ON r.SIGNUP_ID=v.SIGNUP_ID WHERE r.STATE='COMPLETE' AND
   ((v.STATUS='PENDING' AND v.NOTIFY_EMAIL IS NOT NULL AND v.ADMIN_MAIL_STATUS IN ('PENDING','FAILED') AND v.ADMIN_MAIL_ATTEMPTS<5) OR
    (v.STATUS='REJECTED' AND v.REJECT_MAIL_STATUS IN ('PENDING','FAILED') AND v.REJECT_MAIL_ATTEMPTS<5)) ORDER BY v.REQUESTED_AT FETCH FIRST 10 ROWS ONLY`));
  for(const row of rows){
   const admin=row.STATUS==='PENDING',column=admin?'ADMIN_MAIL_STATUS':'REJECT_MAIL_STATUS',attempts=admin?'ADMIN_MAIL_ATTEMPTS':'REJECT_MAIL_ATTEMPTS';
   const claimed=await Platform.root(async c=>{const r=await c.execute(`UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET ${column}='SENDING',${attempts}=${attempts}+1,${admin?'ADMIN_MAIL_ERROR':'REJECT_MAIL_ERROR'}=NULL${admin?',ADMIN_MAIL_LAST_ATTEMPT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)':''},UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE SIGNUP_ID=:id AND STATUS=:status AND ${column} IN ('PENDING','FAILED')`,{id:row.SIGNUP_ID,status:row.STATUS});await c.commit();return r.rowsAffected;});
   if(!claimed)continue;
   let status='SENT',mailError:string|null=null;try{const p=JSON.parse(row.PAYLOAD);await send(admin?row.NOTIFY_EMAIL:p.adminEmail,admin?'New Bayanat registration awaiting approval':'Your Bayanat registration request',admin?
    `A verified registration is awaiting review.\n\nCompany: ${p.name} (${p.publicCompanyCode||p.company})\nAdministrator: ${p.username}\nEmail: ${p.adminEmail}\nLogin ID: ${p.loginid}\nModules: ${p.quote.modules.join(', ')}\n\nReview securely in the administration console:\n${new URL('/workspace/security/platform-admin',appUrl)}\n\nSign-in remains blocked until approval. No password or approval token is included in this email.`:
    `Your registration for ${p.name} (${p.publicCompanyCode||p.company}) was not approved.\n\nReason: ${row.REASON}\n\nContact Bayanat if you need help. Your company cannot sign in.`);
   }catch(error){status='FAILED';mailError=registrationMailError(error);console.error('Registration notification delivery failed',{signupId:row.SIGNUP_ID,kind:admin?'ADMIN':'REJECT',error:mailError});}
   await Platform.root(async c=>{await c.execute(`UPDATE CUSTOMERS.SEC_REGISTRATION_REVIEW SET ${column}=:status,${admin?'ADMIN_MAIL_ERROR':'REJECT_MAIL_ERROR'}=:mailError,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE SIGNUP_ID=:id AND ${column}='SENDING'`,{id:row.SIGNUP_ID,status,mailError});await c.commit();});
  }
 }
}
