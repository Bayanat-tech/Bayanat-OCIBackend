import {validateLoginProfile} from "./customerLoginProfile.service";
import {freightTabColumns,isFreightMovementScreen} from "../Freight/freightTabAccess";
import { PlatformAdminService, PlatformError } from "./platformAdmin.service";
import bcrypt from "bcrypt";
import oracledb from "oracledb";
import { CompanyBillingService } from "./companyBilling.service";
import { isGeneralMaster } from "./defaultMasterAccess.service";
import { readOperationTemplates } from './operationTemplate.service';

const flags = ["SNEW", "SMODIFY", "SDELETE", "SSAVE", "SSEARCH", "SSAVEAS", "SUPLOAD", "SUNDO", "SPRINT", "SPRINTSETUP", "SHELP"];
export type CompanyActor = { loginid: string; tenantId: string; company_code: string };

// A tenant administrator may delegate only permissions they currently hold.
// Resolve from the database on every request, never from a browser-supplied list.
export class CompanySecurityService {
  static async freightTabSelection(actor:CompanyActor,input:any){
    await this.targetUser(actor,input.loginid);
    const policy=await this.capability(actor,['access_assign_user'],'SSEARCH');
    const serials=Array.isArray(input.serials)?[...new Set<number>(input.serials.map(Number))]:[];
    if(!serials.length||serials.length>5000||serials.some(n=>!Number.isSafeInteger(n)||!policy.screens.some(s=>Number(s.SERIAL_NO)===n)))throw new PlatformError('Select screens within your assigned modules',403);
    const applicable=serials.filter(serial=>isFreightMovementScreen(policy.screens.find(s=>Number(s.SERIAL_NO)===serial)));
    return PlatformAdminService.scope(actor.tenantId,async(c,owner)=>{
      const tabs:any={job:'Y',packlist:'Y',activities:'Y',tracking:'Y'};
      if(applicable.length){const rows=await c.execute<any>(`SELECT ${Object.values(freightTabColumns).join(',')} FROM ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:login)) AND SERIAL_NO_OR_ROLE_ID IN (${applicable.map((_,i)=>':s'+i).join(',')})`,{company:actor.company_code,login:input.loginid,...Object.fromEntries(applicable.map((serial,i)=>['s'+i,serial]))},{outFormat:oracledb.OUT_FORMAT_OBJECT});for(const [tab,column] of Object.entries(freightTabColumns))tabs[tab]=(rows.rows||[]).every(row=>row[column]!=='N')?'Y':'N';}
      return {applicable:applicable.length>0,tabs};
    });
  }
  static async operationSelection(actor:CompanyActor,input:any) {
    if(!Array.isArray(input.serials)||!input.serials.length||input.serials.length>5000)throw new PlatformError('Select between 1 and 5000 screens');
    const serials=[...new Set<number>(input.serials.map(Number))];
    const policy=await this.capability(actor,['access_assign_user'],'SSEARCH');
    if(serials.some(n=>!Number.isSafeInteger(n)||!policy.screens.some(s=>Number(s.SERIAL_NO)===n)))throw new PlatformError('Select screens within your assigned modules',403);
    return PlatformAdminService.scope(actor.tenantId,async(c,owner)=>{
      const templates=await readOperationTemplates(c,owner,actor.company_code);
      const bySerial=new Map<number,any>();for(const row of templates)if(!bySerial.has(Number(row.SERIAL_NO)))bySerial.set(Number(row.SERIAL_NO),row);
      return Object.fromEntries(flags.map(f=>[f.toLowerCase(),serials.every(serial=>policy.permissions.get(serial)?.[f]==='Y'&&String(bySerial.get(serial)?.[f]||'').toUpperCase()!=='NA')?'N':'NA']));
    });
  }
  static async bulkUserAccess(actor:CompanyActor,input:any,remove=false) {
    if(!Array.isArray(input.serials)||!input.serials.length||input.serials.length>5000)throw new PlatformError('Select between 1 and 5000 screens');
    const serials=[...new Set<number>(input.serials.map(Number))];
    if(serials.some(n=>!Number.isSafeInteger(n)||n<=0||n>=90001))throw new PlatformError('Select valid screens');
    await this.targetUser(actor,input.loginid);
    const policy=await this.capability(actor,['access_assign_user'],remove?'SDELETE':'SSAVE');
    if(input.preserve_operations!==undefined && typeof input.preserve_operations!=='boolean')throw new PlatformError('preserve_operations must be true or false');
    const preserveOperations=input.preserve_operations===true;
    if(preserveOperations && input.freight_tabs===undefined)throw new PlatformError('Tab-only saves require Freight tab settings');
    const requested=Object.fromEntries(flags.map(f=>[f,String(input.permissions?.[f.toLowerCase()]??'N').toUpperCase()]));
    if(Object.values(requested).some(v=>!['Y','N','NA'].includes(v)))throw new PlatformError('Choose valid operation permissions');
    for(const serial of serials) {
      if(!policy.screens.some(s=>Number(s.SERIAL_NO)===serial))throw new PlatformError('You can assign only your own available screens and modules',403);
      if(!remove && !preserveOperations)for(const f of flags)if(requested[f]==='Y'&&policy.permissions.get(serial)?.[f]!=='Y')throw new PlatformError('You cannot grant an operation you do not have',403);
    }
    return PlatformAdminService.scope(actor.tenantId,async(c,owner)=>{
      try {
        // Serialize assignments for this company user without requiring LOCK ANY TABLE.
        // A table-wide lock on another schema fails for the central backend account.
        const target=await c.execute(`SELECT LOGINID FROM ${owner}.SEC_LOGIN
          WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) FOR UPDATE WAIT 5`,
          {company:actor.company_code,loginid:input.loginid});
        if(!target.rows?.length)throw new PlatformError('Select a user in your own company',403);
        if(preserveOperations && !remove){
          const existing=await c.execute<any>(`SELECT SERIAL_NO_OR_ROLE_ID FROM ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid))`,{company:actor.company_code,loginid:input.loginid},{outFormat:oracledb.OUT_FORMAT_OBJECT});
          const assigned=new Set((existing.rows||[]).map(row=>Number(row.SERIAL_NO_OR_ROLE_ID)));
          if(serials.some(serial=>!assigned.has(serial)))throw new PlatformError('Assign the selected screens first, or choose operation permissions before saving their tabs.');
        }
        // Read every operation template before the first write; a failed batch never partially assigns.
        const templates=await readOperationTemplates(c,owner,actor.company_code);
        const bySerial=new Map<number,any>();for(const row of templates)if(!bySerial.has(Number(row.SERIAL_NO)))bySerial.set(Number(row.SERIAL_NO),row);
        for(const serial of serials){
          const template=bySerial.get(serial);
          const values=Object.fromEntries(flags.map(f=>[f.toLowerCase(),template&&String(template[f]).toUpperCase()==='NA'?'NA':requested[f]]));
          const binds={company:actor.company_code,loginid:input.loginid,serial,actor:actor.loginid};
          if(remove)await c.execute(`DELETE FROM ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND SERIAL_NO_OR_ROLE_ID=:serial`,{company:actor.company_code,loginid:input.loginid,serial});
          else if(!preserveOperations)await c.execute(`MERGE INTO ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER t USING(SELECT :company COMPANY_CODE,:loginid LOGINID,:serial SERIAL_NO_OR_ROLE_ID FROM DUAL)s ON(t.COMPANY_CODE=s.COMPANY_CODE AND UPPER(TRIM(t.LOGINID))=UPPER(TRIM(s.LOGINID)) AND t.SERIAL_NO_OR_ROLE_ID=s.SERIAL_NO_OR_ROLE_ID)
            WHEN MATCHED THEN UPDATE SET ${flags.map(f=>`t.${f}=:${f.toLowerCase()}`).join(',')},USERID=:actor,USER_DT=SYSTIMESTAMP
            WHEN NOT MATCHED THEN INSERT(COMPANY_CODE,LOGINID,SERIAL_NO_OR_ROLE_ID,${flags.join(',')},USERID) VALUES(:company,:loginid,:serial,${flags.map(f=>':'+f.toLowerCase()).join(',')},:actor)`,{...binds,...values});
        }
        if(!remove && input.freight_tabs!==undefined){
          if(!input.freight_tabs || typeof input.freight_tabs!=='object' || Object.keys(input.freight_tabs).some(key=>!Object.prototype.hasOwnProperty.call(freightTabColumns,key)) || Object.keys(freightTabColumns).some(key=>!['Y','N'].includes(input.freight_tabs[key])))throw new PlatformError('Choose Yes or No for all four Freight tabs');
          for(const serial of serials){
            const screen=policy.screens.find(s=>Number(s.SERIAL_NO)===serial);if(!isFreightMovementScreen(screen))continue;
            const own=await c.execute<any>(`SELECT ${Object.values(freightTabColumns).join(',')} FROM ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:login)) AND SERIAL_NO_OR_ROLE_ID=:serial`,{company:actor.company_code,login:actor.loginid,serial},{outFormat:oracledb.OUT_FORMAT_OBJECT});
            for(const [tab,column] of Object.entries(freightTabColumns))if(input.freight_tabs[tab]==='Y'&&(own.rows||[]).some(row=>row[column]==='N'))throw new PlatformError('You cannot grant a Freight tab you do not have',403);
            await c.execute(`UPDATE ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER SET ${Object.entries(freightTabColumns).map(([tab,column])=>column+'=:'+tab).join(',')} WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:login)) AND SERIAL_NO_OR_ROLE_ID=:serial`,{company:actor.company_code,login:input.loginid,serial,...input.freight_tabs});
          }
        }
        await PlatformAdminService.audit(actor.loginid,actor.tenantId,actor.company_code,remove?'DELETE':'UPDATE','BULK_USER_ACCESS',{loginid:input.loginid,serials,operations_preserved:preserveOperations},c);
        await c.commit();return {changed:serials.length};
      }catch(e:any){await c.rollback();if([54,30006].includes(e?.errorNum))throw new PlatformError("This user's screen access is being updated. Please retry shortly. No changes were saved.",409);throw e;}
    });
  }
  static async updateUser(actor: CompanyActor, input: any) {
    const actorPolicy = await this.capability(actor, ["sec_login"], "SMODIFY");
    await this.targetUser(actor, input.loginid);
    const targetPolicy = await this.policy({ ...actor, loginid: input.loginid }, false);
    for (const [serial, grant] of targetPolicy.permissions) for (const flag of flags)
      if (grant[flag] === "Y" && actorPolicy.permissions.get(serial)?.[flag] !== "Y" && !(flag === "SSEARCH" && isGeneralMaster(targetPolicy.screens.find(s => Number(s.SERIAL_NO) === serial) || {})))
        throw new PlatformError("This user has broader access. A platform administrator must edit their sign-in account.", 403);
    const values: Record<string, any> = {};
    for (const key of ["username", "email_id", "contact_no", "active_flag"])
      if (Object.prototype.hasOwnProperty.call(input, key)) values[key.toUpperCase()] = input[key];
    if (input.userpass) {
      if (typeof input.userpass !== "string" || (input.userpass.length < 8 || input.userpass.length > 20)) throw new PlatformError("Password must contain 8 to 20 characters");
      const hash = await bcrypt.hash(input.userpass, 12);
      for (const key of ["USERPASS", "SEC_PASSWD", "PASSWORD"]) values[key] = hash;
    }
    return PlatformAdminService.scope(actor.tenantId, async (c, owner) => {
      try {
        await c.execute("LOCK TABLE CUSTOMERS.SEC_LOGINTEST IN EXCLUSIVE MODE WAIT 5");
        const shared = await c.execute(`SELECT 1 FROM ${owner}.SEC_LOGIN WHERE LOWER(TRIM(LOGINID))=LOWER(TRIM(:loginid)) AND COMPANY_CODE<>:company`, { loginid: input.loginid, company: actor.company_code });
        if (shared.rows?.length) throw new PlatformError("Shared accounts must be edited by a platform administrator", 403);
        const record = await c.execute<any>(`SELECT l.*, ROWIDTOCHAR(l.ROWID) RID FROM ${owner}.SEC_LOGIN l WHERE ID=:id AND LOGINID=:loginid AND COMPANY_CODE=:company FOR UPDATE`,
          { id: input.id, loginid: input.loginid, company: actor.company_code }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        if (record.rows?.length !== 1) throw new PlatformError("Company user was not found", 404);
        Object.assign(values, await validateLoginProfile(c,owner,actor.company_code,input,record.rows[0]));
        const cols = await PlatformAdminService.columns(c, owner, "SEC_LOGIN");
        const keys = Object.keys(values).filter(key => cols.some(col => col.COLUMN_NAME === key));
        if (!keys.length) { await c.rollback(); return true; }
        await c.execute(`UPDATE ${owner}.SEC_LOGIN SET ${keys.map((key, i) => `${key}=:v${i}`).join(",")} WHERE ROWID=CHARTOROWID(:rid)`,
          { rid: record.rows[0].RID, ...Object.fromEntries(keys.map((key, i) => [`v${i}`, values[key]])) });
        await PlatformAdminService.syncCentralLogin(c, owner, actor.tenantId, actor.company_code, actor.loginid, record.rows[0].RID, values,
          { loginid: actor.loginid, scope: "SCOPED", tenants: [actor.tenantId] });
        await PlatformAdminService.audit(actor.loginid, actor.tenantId, actor.company_code, "UPDATE", "COMPANY_USER", { loginid: input.loginid, fields: keys }, c);
        await c.commit(); return true;
      } catch (e) { await c.rollback(); throw e; }
    });
  }
  static async policy(actor: CompanyActor, requireActive = true) {
    if (!actor.loginid || !actor.tenantId || !actor.company_code)
      throw new PlatformError("Sign in to a tenant company first", 403);
    const catalog = await PlatformAdminService.screenCatalog(actor.tenantId, actor.company_code);
    const billingBlocked = await CompanyBillingService.blockedSerials(actor.tenantId, actor.company_code);
    return PlatformAdminService.scope(actor.tenantId, async (c, owner) => {
      const binds = { loginid: actor.loginid, company: actor.company_code };
      const active = await c.execute(`SELECT 1 FROM ${owner}.SEC_LOGIN WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND COMPANY_CODE=:company ${requireActive ? "AND NVL(ACTIVE_FLAG,'Y')='Y'" : ""}`, binds);
      if (!active.rows?.length) throw new PlatformError("Your company account is unavailable", 403);
      const r = await c.execute<any>(`SELECT a.SERIAL_NO,${flags.map(f => "a." + f).join(",")} FROM ${owner}.SEC_ROLE_APP_ACCESS a
        JOIN ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER b ON a.ROLE_ID=b.SERIAL_NO_OR_ROLE_ID
        WHERE UPPER(TRIM(b.LOGINID))=UPPER(TRIM(:loginid)) AND (b.COMPANY_CODE=:company OR b.COMPANY_CODE IS NULL)
        AND (a.COMPANY_CODE=:company OR a.COMPANY_CODE IS NULL)
        UNION ALL SELECT SERIAL_NO_OR_ROLE_ID SERIAL_NO,${flags.join(",")} FROM ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER
        WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND (COMPANY_CODE=:company OR COMPANY_CODE IS NULL) AND SERIAL_NO_OR_ROLE_ID<90001`, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      const denied = await c.execute<any>(`SELECT SERIAL_NO FROM CUSTOMERS.SEC_COMPANY_SCREEN_ACCESS WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company AND IS_ENABLED='N'`, { tenant: actor.tenantId, company: actor.company_code }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      const disabled = new Set((denied.rows || []).map(r => Number(r.SERIAL_NO)));
      billingBlocked.forEach(serial => disabled.add(serial));
      const permissions = new Map<number, Record<string, string>>();
      for (const row of r.rows || []) {
        const serial = Number(row.SERIAL_NO);
        if (disabled.has(serial)) continue;
        const value = permissions.get(serial) || Object.fromEntries(flags.map(f => [f, "N"]));
        for (const f of flags) if (String(row[f]).toUpperCase() === "Y") value[f] = "Y";
        permissions.set(serial, value);
      }
      return { permissions, screens: catalog.filter(s => permissions.has(Number(s.SERIAL_NO))) };
    });
  }

  static async capability(actor: CompanyActor, routes: string[], action?: string) {
    const policy = await this.policy(actor);
    const allowed = policy.screens.some(s => routes.some(route => String(s.URL_PATH || "").toLowerCase().endsWith("/" + route)) &&
      (!action || policy.permissions.get(Number(s.SERIAL_NO))?.[action] === "Y"));
    if (!allowed) throw new PlatformError("Your assigned screens do not allow this security operation", 403);
    return policy;
  }

  static async targetUser(actor: CompanyActor, loginid: string) {
    if (!loginid) throw new PlatformError("Select a company user");
    await PlatformAdminService.scope(actor.tenantId, async (c, owner) => {
      const r = await c.execute(`SELECT 1 FROM ${owner}.SEC_LOGIN WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid))`, { company: actor.company_code, loginid });
      if (!r.rows?.length || await PlatformAdminService.isAdmin(loginid)) throw new PlatformError("Select a user in your own company", 403);
    });
  }

  static async assignment(actor: CompanyActor, row: any, roleMode = false, deleting = false, reading = false,
    checkedPolicy?: Awaited<ReturnType<typeof CompanySecurityService.policy>>, checkedUser = false) {
    const policy = checkedPolicy || await this.capability(actor, [roleMode ? "access_assign_role" : "access_assign_user"], reading ? "SSEARCH" : deleting ? "SDELETE" : "SSAVE");
    if (!roleMode && !checkedUser) await this.targetUser(actor, String(row.loginid || ""));
    const serial = Number(roleMode ? row.serial_no : row.serial_no_or_role_id);
    if (!Number.isSafeInteger(serial) || serial <= 0) throw new PlatformError("Select a valid screen");
    const serials = serial < 90001 ? [serial] : await PlatformAdminService.scope(actor.tenantId, async (c, owner) => {
      const r = await c.execute<any>(`SELECT SERIAL_NO,COMPANY_CODE,${flags.join(",")} FROM ${owner}.SEC_ROLE_APP_ACCESS WHERE ROLE_ID=:role`, { role: serial }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      if (!r.rows?.length || r.rows.some(x => x.COMPANY_CODE !== actor.company_code)) throw new PlatformError("Select a role belonging only to your company", 403);
      for (const grant of r.rows) for (const f of flags)
        if (grant[f] === "Y" && policy.permissions.get(Number(grant.SERIAL_NO))?.[f] !== "Y") throw new PlatformError("This role exceeds your assigned operations", 403);
      return r.rows.map(x => Number(x.SERIAL_NO));
    });
    for (const n of serials) {
      if (!policy.screens.some(s => Number(s.SERIAL_NO) === n)) throw new PlatformError("You can assign only your own available screens and modules", 403);
      if (!deleting && serial < 90001) for (const f of flags)
        if (String(row[f.toLowerCase()] || "N").toUpperCase() === "Y" && policy.permissions.get(n)?.[f] !== "Y") throw new PlatformError("You cannot grant an operation you do not have", 403);
    }
    if (roleMode) await PlatformAdminService.scope(actor.tenantId, async (c, owner) => {
      const role = Number(row.role_id);
      const own = await c.execute(`SELECT 1 FROM ${owner}.SEC_ROLE_MASTER WHERE ROLE_ID=:role AND COMPANY_CODE=:company`, { role, company: actor.company_code });
      const shared = await c.execute(`SELECT 1 FROM ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER WHERE SERIAL_NO_OR_ROLE_ID=:role AND (COMPANY_CODE<>:company OR COMPANY_CODE IS NULL)`, { role, company: actor.company_code });
      if (!own.rows?.length || shared.rows?.length) throw new PlatformError("Shared roles must be managed by a platform administrator", 403);
    });
  }
}
