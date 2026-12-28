import oracledb from 'oracledb';
import {PlatformAdminService as Platform, PlatformError} from './Security/platformAdmin.service';

export type Language = 'en' | 'ar';
type Actor = {loginid:string;tenantId:string;company_code:string};
const options={outFormat:oracledb.OUT_FORMAT_OBJECT};
export function languageCode(value:unknown):Language {
  const code=String(value||'').trim().toLowerCase();
  if(code!=='en'&&code!=='ar')throw new PlatformError('Choose English or Arabic');
  return code;
}
function savedLanguage(value:unknown):Language {return String(value||'').trim().toLowerCase()==='ar'?'ar':'en';}
export function validateTranslation(source:string,text:unknown):string {
  if(typeof text!=='string'||!text.trim()||text.length>1000||Buffer.byteLength(text,'utf8')>4000)
    throw new PlatformError('Enter translation text up to 1000 characters and 4000 UTF-8 bytes');
  const tokens=(s:string)=>[...s.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map(m=>m[1]).sort().join(',');
  if(tokens(source)!==tokens(text))throw new PlatformError('Keep the same named placeholders as the English source');
  return text.trim();
}

export class LocalizationService {
  private static cache=new Map<string, {expires:number;value:any}>();
  static async bundle(actor:Actor,requested?:unknown) {
    return Platform.root(async c=>{
      const account=await c.execute<any>(`SELECT LANG_PREF FROM CUSTOMERS.SEC_LOGINTEST
        WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND ACTIVE_FLAG='Y'`,{loginid:actor.loginid},options);
      if(account.rows?.length!==1)throw new PlatformError('Your login account is unavailable',403);
      const language=requested===undefined?savedLanguage(account.rows[0].LANG_PREF):languageCode(requested);
      const versionRow=await c.execute<any>('SELECT VERSION_NO FROM CUSTOMERS.SEC_I18N_VERSION WHERE VERSION_ID=1',{},options);
      const version=Number(versionRow.rows?.[0]?.VERSION_NO||0);
      const cacheKey=JSON.stringify([actor.tenantId,actor.company_code,language,version]);
      const cached=this.cache.get(cacheKey);
      if(cached&&cached.expires>Date.now())return cached.value;
      const result=await c.execute<any>(`SELECT k.KEY_CODE,k.DEFAULT_EN,v.VERSION_NO,
        COALESCE(o.TEXT_VALUE,g.TEXT_VALUE,e.TEXT_VALUE,k.DEFAULT_EN) TEXT_VALUE
        FROM CUSTOMERS.SEC_I18N_KEYS k CROSS JOIN CUSTOMERS.SEC_I18N_VERSION v
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT o ON o.KEY_CODE=k.KEY_CODE AND o.LANG_CODE=:language AND o.TENANT_ID=:tenant AND o.COMPANY_CODE=:company
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT g ON g.KEY_CODE=k.KEY_CODE AND g.LANG_CODE=:language AND g.TENANT_ID='*' AND g.COMPANY_CODE='*'
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT e ON e.KEY_CODE=k.KEY_CODE AND e.LANG_CODE='en' AND e.TENANT_ID='*' AND e.COMPANY_CODE='*'
        WHERE v.VERSION_ID=1 ORDER BY k.KEY_CODE`,{language,tenant:actor.tenantId,company:actor.company_code},options);
      const rows=result.rows||[],actualVersion=Number(rows[0]?.VERSION_NO||version);
      const value={language,direction:language==='ar'?'rtl':'ltr',version:actualVersion,
        scope:{tenantId:actor.tenantId,companyCode:actor.company_code},
        messages:Object.fromEntries(rows.map(row=>[row.KEY_CODE,row.TEXT_VALUE])),
        english:Object.fromEntries(rows.map(row=>[row.KEY_CODE,row.DEFAULT_EN]))};
      if(this.cache.size>150)this.cache.clear();
      this.cache.set(JSON.stringify([actor.tenantId,actor.company_code,language,actualVersion]),{expires:Date.now()+60000,value});
      return value;
    });
  }
  static async preference(actor:Actor,value:unknown) {
    const language=languageCode(value);
    return Platform.root(async c=>{
      try {
        const result=await c.execute(`UPDATE CUSTOMERS.SEC_LOGINTEST SET LANG_PREF=:language,UPDATED_BY=:loginid,UPDATED_AT=SYSTIMESTAMP
          WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND ACTIVE_FLAG='Y'`,{language,loginid:actor.loginid});
        if(result.rowsAffected!==1)throw new PlatformError('Your login account is unavailable',403);
        await c.commit();return {language};
      }catch(error){await c.rollback();throw error;}
    });
  }
  // Only platform administrators may manage translations. A scoped admin can edit a company override, never shared defaults.
  static async managementScope(actor:Actor,tenant:unknown,company:unknown) {
    const access=await Platform.getAccess(actor.loginid);
    if(!access)throw new PlatformError('Platform administration access is required',403);
    const tenantId=String(tenant||'*'),companyCode=String(company||'*');
    if(tenantId==='*'&&companyCode==='*')return {tenantId,companyCode,canEdit:access.scope==='ALL'};
    if(tenantId==='*'||tenantId==='root'||companyCode==='*'||!companyCode)throw new PlatformError('Select a tenant and company');
    await Platform.assertTenant(actor.loginid,tenantId);
    const valid=await Platform.scope(tenantId,async(c,owner)=>c.execute(`SELECT 1 FROM ${owner}.MS_COMPANY WHERE COMPANY_CODE=:company`,{company:companyCode}));
    if(!valid.rows?.length)throw new PlatformError('Company does not belong to the selected tenant');
    return {tenantId,companyCode,canEdit:true};
  }
  static async list(actor:Actor,input:any) {
    const scope=await this.managementScope(actor,input.tenantId,input.companyCode),language=languageCode(input.language||'ar');
    return Platform.root(async c=>{
      const rows=await c.execute<any>(`SELECT k.KEY_CODE,k.MODULE_CODE,k.DEFAULT_EN,
        t.TEXT_VALUE,COALESCE(g.TEXT_VALUE,k.DEFAULT_EN) FALLBACK_TEXT,v.VERSION_NO
        FROM CUSTOMERS.SEC_I18N_KEYS k CROSS JOIN CUSTOMERS.SEC_I18N_VERSION v
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT t ON t.KEY_CODE=k.KEY_CODE AND t.LANG_CODE=:language AND t.TENANT_ID=:tenant AND t.COMPANY_CODE=:company
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT g ON g.KEY_CODE=k.KEY_CODE AND g.LANG_CODE=:language AND g.TENANT_ID='*' AND g.COMPANY_CODE='*'
        WHERE v.VERSION_ID=1 ORDER BY k.MODULE_CODE,k.KEY_CODE`,{language,tenant:scope.tenantId,company:scope.companyCode},options);
      return {...scope,language,rows:rows.rows||[]};
    });
  }
  static async save(actor:Actor,input:any) {
    const scope=await this.managementScope(actor,input.tenantId,input.companyCode);
    if(!scope.canEdit)throw new PlatformError('Only an unrestricted platform administrator can change shared translations',403);
    const language=languageCode(input.language),key=String(input.key||'');
    if(!/^[a-z][a-z0-9_.-]{0,159}$/.test(key)||!Number.isSafeInteger(input.version)||input.version<1)throw new PlatformError('Reload translations and select a valid key');
    if(input.reset&&scope.tenantId==='*')throw new PlatformError('Shared translations cannot be reset here');
    return Platform.root(async c=>{
      try {
        const source=await c.execute<any>('SELECT DEFAULT_EN FROM CUSTOMERS.SEC_I18N_KEYS WHERE KEY_CODE=:key',{key},options);
        if(source.rows?.length!==1)throw new PlatformError('Translation key was not found',404);
        const text=input.reset?null:validateTranslation(source.rows[0].DEFAULT_EN,input.text);
        const revision=await c.execute('UPDATE CUSTOMERS.SEC_I18N_VERSION SET VERSION_NO=VERSION_NO+1 WHERE VERSION_ID=1 AND VERSION_NO=:version',{version:input.version});
        if(revision.rowsAffected!==1)throw new PlatformError('Translations changed. Reload before saving.',409);
        const binds={tenant:scope.tenantId,company:scope.companyCode,language,key};
        if(input.reset)await c.execute('DELETE FROM CUSTOMERS.SEC_I18N_TEXT WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company AND LANG_CODE=:language AND KEY_CODE=:key',binds);
        else await c.execute(`MERGE INTO CUSTOMERS.SEC_I18N_TEXT t USING(SELECT :tenant TENANT_ID,:company COMPANY_CODE,:language LANG_CODE,:key KEY_CODE FROM DUAL)s
          ON(t.TENANT_ID=s.TENANT_ID AND t.COMPANY_CODE=s.COMPANY_CODE AND t.LANG_CODE=s.LANG_CODE AND t.KEY_CODE=s.KEY_CODE)
          WHEN MATCHED THEN UPDATE SET TEXT_VALUE=:text,UPDATED_BY=:actor,UPDATED_AT=SYSTIMESTAMP
          WHEN NOT MATCHED THEN INSERT(TENANT_ID,COMPANY_CODE,LANG_CODE,KEY_CODE,TEXT_VALUE,UPDATED_BY) VALUES(:tenant,:company,:language,:key,:text,:actor)`,{...binds,text,actor:actor.loginid});
        await Platform.audit(actor.loginid,scope.tenantId,scope.companyCode,'UPDATE','TRANSLATIONS',{key,language,reset:!!input.reset},c);
        await c.commit();this.cache.clear();return {version:input.version+1};
      }catch(error){await c.rollback();throw error;}
    });
  }
}
