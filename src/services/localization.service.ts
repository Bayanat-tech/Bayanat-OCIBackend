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
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/u.test(text)||/[\ud800-\udfff]/u.test(text))throw new PlatformError('Translation contains invalid Unicode or control characters');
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
      return this.readBundle(c,actor,language);
    });
  }
  static async publicBundle(requested:unknown) {
    const language=languageCode(requested||'en');
    return Platform.root(c=>this.readBundle(c,{loginid:'',tenantId:'*',company_code:'*'},language));
  }
  private static async readBundle(c:oracledb.Connection,actor:Actor,language:Language) {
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
      if(this.cache.size>32)this.cache.clear();
      this.cache.set(JSON.stringify([actor.tenantId,actor.company_code,language,actualVersion]),{expires:Date.now()+60000,value});
      return value;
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
        t.TEXT_VALUE,t.REVIEW_STATUS,t.REVIEWED_BY,t.REVIEWED_AT,g.TEXT_VALUE SHARED_TEXT,g.REVIEW_STATUS SHARED_REVIEW_STATUS,g.REVIEWED_BY SHARED_REVIEWED_BY,
        (SELECT COUNT(*) FROM CUSTOMERS.SEC_I18N_SOURCE z WHERE z.KEY_CODE=k.KEY_CODE) SOURCE_COUNT,COALESCE(g.TEXT_VALUE,k.DEFAULT_EN) FALLBACK_TEXT,v.VERSION_NO
        FROM CUSTOMERS.SEC_I18N_KEYS k CROSS JOIN CUSTOMERS.SEC_I18N_VERSION v
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT t ON t.KEY_CODE=k.KEY_CODE AND t.LANG_CODE=:language AND t.TENANT_ID=:tenant AND t.COMPANY_CODE=:company
        LEFT JOIN CUSTOMERS.SEC_I18N_TEXT g ON g.KEY_CODE=k.KEY_CODE AND g.LANG_CODE=:language AND g.TENANT_ID='*' AND g.COMPANY_CODE='*'
        WHERE v.VERSION_ID=1 ORDER BY k.MODULE_CODE,k.KEY_CODE`,{language,tenant:scope.tenantId,company:scope.companyCode},options);
      return {...scope,language,rows:rows.rows||[]};
    });
  }
  static async exportCatalogue(actor:Actor,input:any) {
    const data=await this.list(actor,input);
    return {formatVersion:1,tenantId:data.tenantId,companyCode:data.companyCode,language:data.language,version:Number(data.rows[0]?.VERSION_NO||0),canEdit:data.canEdit,
      entries:data.rows.map(row=>({key:row.KEY_CODE,module:row.MODULE_CODE,en:row.DEFAULT_EN,text:row.TEXT_VALUE,reviewed:row.REVIEW_STATUS==='REVIEWED',inherited:data.tenantId!=='*'&&!row.TEXT_VALUE,fallbackText:row.SHARED_TEXT||null,fallbackReviewed:row.SHARED_REVIEW_STATUS==='REVIEWED'}))};
  }
  static async save(actor:Actor,input:any) {
    return this.saveMany(actor,{...input,entries:[{key:input.key,text:input.text,reviewed:input.reviewed,reset:input.reset}]});
  }
  static async saveMany(actor:Actor,input:any) {
    const scope=await this.managementScope(actor,input.tenantId,input.companyCode);
    if(!scope.canEdit)throw new PlatformError('Only an unrestricted platform administrator can change shared translations',403);
    const language=languageCode(input.language);
    if(!Number.isSafeInteger(input.version)||input.version<1)throw new PlatformError('Reload translations before saving');
    if(!Array.isArray(input.entries)||!input.entries.length||input.entries.length>500)throw new PlatformError('Import between 1 and 500 translations per request');
    const seen=new Set<string>();
    for(const entry of input.entries){
      if(!entry||typeof entry.key!=='string'||!/^[a-z][a-z0-9_.-]{0,159}$/.test(entry.key)||seen.has(entry.key))throw new PlatformError('Translation keys must be valid and unique');
      if(entry.reviewed!==undefined&&typeof entry.reviewed!=='boolean')throw new PlatformError('Review status must be true or false');
      if(entry.reset!==undefined&&typeof entry.reset!=='boolean')throw new PlatformError('Reset must be true or false');
      if(entry.reset&&scope.tenantId==='*')throw new PlatformError('Shared translations cannot be reset here');
      seen.add(entry.key);
    }
    return Platform.root(async c=>{
      try {
        const keyBinds=Object.fromEntries([...seen].map((key,i)=>['k'+i,key]));
        const source=await c.execute<any>('SELECT KEY_CODE,DEFAULT_EN FROM CUSTOMERS.SEC_I18N_KEYS WHERE KEY_CODE IN ('+Object.keys(keyBinds).map(key=>':'+key).join(',')+')',keyBinds,options);
        const sources=new Map((source.rows||[]).map(row=>[row.KEY_CODE,row.DEFAULT_EN]));
        const entries=input.entries.map((entry:any)=>{
          if(!sources.has(entry.key))throw new PlatformError('Translation key was not found: '+entry.key,404);
          const english=sources.get(entry.key)!;
          if(entry.en!==undefined&&entry.en!==english)throw new PlatformError('English source changed. Export a fresh catalogue before importing.',409);
          return {...entry,text:entry.reset?null:validateTranslation(english,entry.text)};
        });
        const revision=await c.execute('UPDATE CUSTOMERS.SEC_I18N_VERSION SET VERSION_NO=VERSION_NO+1 WHERE VERSION_ID=1 AND VERSION_NO=:version',{version:input.version});
        if(revision.rowsAffected!==1)throw new PlatformError('Translations changed. Reload before saving.',409);
        const upsertSql=`MERGE INTO CUSTOMERS.SEC_I18N_TEXT t USING(SELECT :tenant TENANT_ID,:company COMPANY_CODE,:language LANG_CODE,:key KEY_CODE FROM DUAL)s
            ON(t.TENANT_ID=s.TENANT_ID AND t.COMPANY_CODE=s.COMPANY_CODE AND t.LANG_CODE=s.LANG_CODE AND t.KEY_CODE=s.KEY_CODE)
            WHEN MATCHED THEN UPDATE SET TEXT_VALUE=:text,UPDATED_BY=:actor,UPDATED_AT=SYSTIMESTAMP,REVIEW_STATUS=:reviewStatus,REVIEWED_BY=CASE WHEN :reviewStatus='REVIEWED' THEN :actor ELSE NULL END,REVIEWED_AT=CASE WHEN :reviewStatus='REVIEWED' THEN SYSTIMESTAMP ELSE NULL END
            WHEN NOT MATCHED THEN INSERT(TENANT_ID,COMPANY_CODE,LANG_CODE,KEY_CODE,TEXT_VALUE,UPDATED_BY,REVIEW_STATUS,REVIEWED_BY,REVIEWED_AT) VALUES(:tenant,:company,:language,:key,:text,:actor,:reviewStatus,CASE WHEN :reviewStatus='REVIEWED' THEN :actor END,CASE WHEN :reviewStatus='REVIEWED' THEN SYSTIMESTAMP END)`;
        const writes=entries.filter((entry:any)=>!entry.reset).map((entry:any)=>({tenant:scope.tenantId,company:scope.companyCode,language,key:entry.key,text:entry.text,actor:actor.loginid,reviewStatus:entry.reviewed?'REVIEWED':'DRAFT'}));
        if(writes.length)await c.executeMany(upsertSql,writes,{autoCommit:false,bindDefs:{tenant:{type:oracledb.STRING,maxSize:256},company:{type:oracledb.STRING,maxSize:120},language:{type:oracledb.STRING,maxSize:2},key:{type:oracledb.STRING,maxSize:160},text:{type:oracledb.STRING,maxSize:4000},actor:{type:oracledb.STRING,maxSize:200},reviewStatus:{type:oracledb.STRING,maxSize:10}}});
        for(const entry of entries.filter((entry:any)=>entry.reset))await c.execute('DELETE FROM CUSTOMERS.SEC_I18N_TEXT WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company AND LANG_CODE=:language AND KEY_CODE=:key',{tenant:scope.tenantId,company:scope.companyCode,language,key:entry.key});
        await Platform.audit(actor.loginid,scope.tenantId,scope.companyCode,'UPDATE','TRANSLATIONS',{language,keys:entries.slice(0,10).map((entry:any)=>entry.key),remainingKeys:Math.max(0,entries.length-10),count:entries.length},c);
        await c.commit();this.cache.clear();return {version:input.version+1,count:entries.length};
      }catch(error){await c.rollback();throw error;}
    });
  }
}
