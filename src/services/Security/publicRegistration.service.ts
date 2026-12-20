import {PublicCompanyCodeService as CompanyCodes} from './publicCompanyCode.service';
import {assertRegistrationCompanyAvailable} from './registrationDuplicates.service';
import {assertRegistrationIdentityAvailable} from './registrationDuplicates.service';
import {readRegistrationLimits,validateRegistrationText} from './registrationLimits.service';
import {RegistrationReviewService as Review,validReviewEmail} from './registrationReview.service';
import {registrationCountries,registrationContact} from './registrationCountries.service';
import {countryBaseCurrency,currencyDecimals} from './registrationCurrency';
import crypto from 'crypto';
import oracledb from 'oracledb';
import { PlatformAdminService as Platform, PlatformError } from './platformAdmin.service';
import { seedCompanyAdminAccess, seedDefaultMasterAccess, seedRegisteredFreightAdminAccess, isDefaultCompanyMaster } from './defaultMasterAccess.service';
import { registrationSelection, hiddenRegistrationModule, cleanRegistrationLabel, reservedPublicModule, validRegistrationPassword, publicModuleKey } from './registrationPolicy';
import { billingMailConfigured, sendRegistrationMail } from '../../scheduler/billingEmail';
import { addDays, billingToday, periodStart } from './billingCalendar';
import {registrationAppUrl, registrationStorageAvailable} from './registrationRuntime.service';
import { seedDefaultLevel4AndAccounts } from '../finance/autoAccountTree.service';
import type {RegistrationConnection,RegistrationSecurity} from './registrationConnection.service';

const options = {outFormat:oracledb.OUT_FORMAT_OBJECT, fetchInfo:{CONFIG_JSON:{type:oracledb.STRING},PAYLOAD:{type:oracledb.STRING}}};
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const email = (value: unknown) => String(value || '').trim().toLowerCase();
const validEmail = (value: string) => value.length <= 254 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value);
const unavailable = () => new PlatformError('Online registration is not open yet. Please contact Bayanat to create your company.',503);
const installed = async () => { if (!await registrationStorageAvailable()) throw unavailable(); };

export class PublicRegistrationService {
  static async settings() {
    await installed();
    return Platform.root(async c => {
      const r=await c.execute<any>("SELECT CONFIG_JSON FROM CUSTOMERS.SEC_REGISTRATION_CONFIG WHERE CONFIG_ID=1",{},options);
      return r.rows?.[0] ? JSON.parse(r.rows[0].CONFIG_JSON) : {enabled:false,tenant:'',currency:'INR',offers:[],version:0};
    });
  }
  static async adminSettings(actor:string) {
    const access=await Review.access(actor),settings=await this.settings();
    const allowed=access.scope==='ALL'||access.tenants.includes(settings.tenant);
    const tenants=(await Platform.tenants(actor)).filter((t:any)=>t.IS_ACTIVE==='Y'&&!['CUSTOMERS','WMSDEV'].includes(String(t.SCHEMA_NAME).toUpperCase()));
    return {settings:allowed?{...settings,reviewEmail:settings.reviewEmail||'',publicAppUrl:settings.publicAppUrl||process.env.PUBLIC_APP_URL||''}:null,tenants,canManageSettings:access.scope==='ALL',canEditReviewEmail:allowed};
  }
  static async saveReviewEmail(actor:string,input:any) {
    const previous=await this.adminSettings(actor),address=email(input.email);
    if(!previous.canEditReviewEmail||!previous.settings||input.tenant!==previous.settings.tenant)throw new PlatformError('You may update notification email only for your allowed registration tenant',403);
    if(!validReviewEmail(address))throw new PlatformError('Enter one valid system-admin notification email address');
    return Platform.root(async c=>{try{
      const [row]=(await c.execute<any>('SELECT CONFIG_JSON FROM CUSTOMERS.SEC_REGISTRATION_CONFIG WHERE CONFIG_ID=1 FOR UPDATE',{},options)).rows||[];
      const config=JSON.parse(row.CONFIG_JSON);
      if(Number(config.version)!==Number(input.version)||config.tenant!==input.tenant)throw new PlatformError('Settings changed. Reload before saving.',409);
      config.reviewEmail=address;config.version=Number(config.version)+1;
      await c.execute('UPDATE CUSTOMERS.SEC_REGISTRATION_CONFIG SET CONFIG_JSON=:json,UPDATED_BY=:actor,UPDATED_AT=SYSTIMESTAMP WHERE CONFIG_ID=1',{json:JSON.stringify(config),actor});
      await Review.updateRecipient(c,config.tenant,address);
      await Platform.audit(actor,config.tenant,'','UPDATE','REGISTRATION_NOTIFICATION_EMAIL',{email:address},c);await c.commit();return config;
    }catch(e){await c.rollback();throw e;}});
  }
  static async saveSettings(actor:string,input:any) {
    const previous=await this.adminSettings(actor);
    if(!previous.canManageSettings)throw new PlatformError('Only PRODADMIN can change public registration settings',403);
    const tenant=String(input.tenant||'');
    if (!tenant || tenant==='root') throw new PlatformError('Choose the dedicated registration tenant');
    const catalog=await Platform.screenCatalog(tenant);
    const tenants=await Platform.tenants(actor);
    if (!tenants.some((t:any)=>t.TENANT_ID===tenant && t.IS_ACTIVE==='Y' && !['CUSTOMERS','WMSDEV'].includes(String(t.SCHEMA_NAME).toUpperCase()))) throw new PlatformError('Choose an active, non-central registration tenant');
    if (!/^[A-Z]{3}$/.test(String(input.currency))) throw new PlatformError('Choose a three-letter currency');
    if (!Array.isArray(input.offers) || input.offers.length>30) throw new PlatformError('Configure up to 30 modules');
    const seen=new Set<string>();
    const offers=input.offers.map((offer:any)=>{
      const code=publicModuleKey(offer.code),price=offer.price===''||offer.price==null?null:Number(offer.price);
      if (seen.has(code)||reservedPublicModule(code)||!catalog.some(s=>publicModuleKey(s.APP_CODE)===code)||(price!==null&&(!Number.isFinite(price)||price<=0||price>100000000||Math.abs(price*100-Math.round(price*100))>0.001))) throw new PlatformError('Each offer needs a unique available module and, when supplied, a positive price with two decimal places');
      seen.add(code);return {code,label:String(offer.label||code).trim().slice(0,80),price,enabled:offer.enabled===true};
    });
    const reviewEmail=email(input.reviewEmail??previous.settings.reviewEmail??'');
    if(input.enabled&&!validReviewEmail(reviewEmail))throw new PlatformError('Enter a system-admin notification email before enabling registration');
    const publicAppUrl=String(input.publicAppUrl ?? previous.settings.publicAppUrl ?? '').trim();
    if(publicAppUrl || input.enabled)registrationAppUrl({publicAppUrl});
    if (input.enabled && (!offers.some((o:any)=>o.enabled&&!hiddenRegistrationModule(o.code))||!billingMailConfigured()||process.env.SCHEDULER_ENABLED?.toLowerCase()==='false')) throw new PlatformError('Configure email delivery, scheduler and an available public module before enabling registration');
    if(input.enabled)await Platform.scope(tenant,async(c,owner)=>{
      for(const table of ['MS_COMPANY','SEC_LOGIN','SEC_MODULE_DATA','SEC_ROLE_FUNCTION_ACCESS_USER'])if(!(await Platform.columns(c,owner,table)).length)throw new PlatformError(`Prepare ${table} in the registration tenant before enabling signup`);
      const required=['sec_login','access_assign_user','company'];
      if(required.some(route=>!catalog.some(s=>String(s.URL_PATH||'').toLowerCase().replace(/^\//,'').replace(/\/$/,'')===`security/masters/gm/${route}`)))throw new PlatformError('Prepare the Company, Users and Screen Assignment security screens in the registration tenant');
      if(offers.some((o:any)=>o.enabled&&['FINANCE','ACCOUNTS','AC'].includes(o.code))&&!(await c.execute("SELECT 1 FROM ALL_PROCEDURES WHERE OWNER=:owner AND OBJECT_NAME='PROC_INITIALIZE_COMPANY_FINANCE_SETUP' AND PROCEDURE_NAME IS NULL",{owner})).rows?.length)throw new PlatformError('Install the Finance company setup procedure in the registration tenant before offering Finance');
    });
    return Platform.root(async c=>{
      try {
        const r=await c.execute<any>('SELECT CONFIG_JSON FROM CUSTOMERS.SEC_REGISTRATION_CONFIG WHERE CONFIG_ID=1 FOR UPDATE',{},options);
        const current=r.rows?.[0]?JSON.parse(r.rows[0].CONFIG_JSON):{version:0};
        if (Number(input.version)!==Number(current.version)) throw new PlatformError('Registration settings changed. Reload before saving.',409);
        const config={enabled:input.enabled===true,tenant,currency:input.currency,publicAppUrl,reviewEmail,offers,version:Number(current.version)+1};
        await c.execute('UPDATE CUSTOMERS.SEC_REGISTRATION_CONFIG SET CONFIG_JSON=:json,UPDATED_BY=:actor,UPDATED_AT=SYSTIMESTAMP WHERE CONFIG_ID=1',{json:JSON.stringify(config),actor});
        if(validReviewEmail(reviewEmail))await Review.updateRecipient(c,tenant,reviewEmail);
        await Platform.audit(actor,'root','','UPDATE','PUBLIC_REGISTRATION_SETTINGS',{tenant,enabled:config.enabled,modules:offers.map((o:any)=>o.code)},c);
        await c.commit();return config;
      } catch(e){await c.rollback();throw e;}
    });
  }
  static async catalog() {
    if (!await registrationStorageAvailable()) return {enabled:false,modules:[],reason:'SETUP_REQUIRED'};
    const config=await this.settings();
    if(!config.enabled) return {enabled:false,modules:[],reason:'PAUSED'};
    const limits=await Platform.scope(config.tenant,(c,owner)=>readRegistrationLimits(c,owner));
    return {enabled:true,trialDays:7,modules:config.offers.filter((o:any)=>o.enabled&&!hiddenRegistrationModule(o.code)).map((o:any)=>({code:o.code,label:cleanRegistrationLabel(o.label||o.code)})),countries:await registrationCountries(config.tenant),includedMasters:['Country','Currency','Ports','Harmonized codes','UOM','Division','Department'],limits};
  }
  static async request(input:any,connection?:RegistrationConnection) {
    const config=await this.settings();if(!config.enabled)throw unavailable();
    const appUrl=registrationAppUrl(config);
    const adminEmail=email(input.email),copyEmails=[...new Set([email(input.billingEmail),email(input.alternateEmail)].filter(Boolean))].filter(x=>x!==adminEmail);
    let company='';const name=String(input.companyName||'').trim(),loginid=String(input.loginid||'').trim(),username=String(input.adminName||'').trim();
    if(!validEmail(adminEmail)||copyEmails.some(x=>!validEmail(x)))throw new PlatformError('Enter valid contact email addresses');
    if(!name||name.length>80)throw new PlatformError('Enter a company name of 1 to 80 characters.');
    if(!username||username.length>50)throw new PlatformError('Enter an administrator name of 1 to 50 characters.');
    if(!/^[A-Za-z0-9_.-]{3,15}$/.test(loginid))throw new PlatformError('Admin login ID must contain 3 to 15 letters, digits, dots, underscores or hyphens. Use a username such as bitadmin; enter your email in Admin email.');
    if(input.acceptTerms!==true)throw new PlatformError('Confirm the trial and payment terms');
    const validated=await Platform.scope(config.tenant,async(c,owner)=>validateRegistrationText({...input,companyName:name,adminName:username,loginid,email:adminEmail},(await readRegistrationLimits(c,owner)).fields));
    let quote;try{quote=registrationSelection(input.modules,config.offers);}catch(e:any){throw new PlatformError(e.message);}
    const countries=await registrationCountries(config.tenant),contact=registrationContact(input,countries);
    const countryIso2=countries.find(country=>country.code===contact.country)?.iso2;
    if(!countryIso2)throw new PlatformError('Choose a country with a supported two-letter ISO code');
    const baseCurrency=countryBaseCurrency(countryIso2);
    const payload={company,publicCompanyCode:'',name,loginid,username,adminEmail,copyEmails,quote,pricingDeferred:true,currency:config.currency,baseCurrency,tenant:config.tenant,address:validated.address,address2:validated.address2,phone:contact.phone,country:contact.country,registrationSecurity:undefined as RegistrationSecurity|undefined};
    if(await Platform.isAdmin(loginid))throw new PlatformError('Choose another login ID');
    // Never accept tenant, price, permissions or trial dates from the caller.
    const token=crypto.randomBytes(32).toString('hex');
    await Platform.scope(config.tenant,async(c,owner)=>{
      try {
        const locked=await c.execute<any>('SELECT CONFIG_JSON FROM CUSTOMERS.SEC_REGISTRATION_CONFIG WHERE CONFIG_ID=1 FOR UPDATE WAIT 5',{},options);
        const current=JSON.parse(locked.rows![0].CONFIG_JSON);
        if(!current.enabled||current.tenant!==config.tenant||Number(current.version)!==Number(config.version))throw new PlatformError('Registration settings changed. Refresh the page and try again.',409);
        await assertRegistrationCompanyAvailable(c,owner,name,adminEmail);
        await assertRegistrationIdentityAvailable(c,loginid,adminEmail);
        const existing=await c.execute<any>('SELECT STATE,PAYLOAD,CASE WHEN UPDATED_AT>CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)-INTERVAL \'2\' MINUTE THEN 1 ELSE 0 END RECENT FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE EMAIL=:adminEmail FOR UPDATE',{adminEmail},options);
        if(existing.rows?.[0]?.STATE==='COMPLETE')throw new PlatformError('This email is already registered. Please sign in.',409);
        if(existing.rows?.[0]?.RECENT)throw new PlatformError('A verification email was requested recently. Check your inbox or try again in two minutes.',429);
        if(connection){
          const previous=existing.rows?.[0]?.PAYLOAD?JSON.parse(existing.rows[0].PAYLOAD).registrationSecurity:undefined;
          payload.registrationSecurity={requested:previous?.requested||connection,verificationEmails:Math.min(10000,(Number(previous?.verificationEmails)||0)+1),lastVerificationEmailAt:connection.at};
        }
        const allocation=await CompanyCodes.allocate(c,owner,config.tenant,adminEmail,countryIso2,name);
        company=allocation.company;payload.company=company;payload.publicCompanyCode=allocation.publicCompanyCode;
        await c.execute(`MERGE INTO CUSTOMERS.SEC_PUBLIC_SIGNUP r USING(SELECT :adminEmail EMAIL FROM DUAL)s ON(r.EMAIL=s.EMAIL)
          WHEN MATCHED THEN UPDATE SET TOKEN_HASH=:hash,PAYLOAD=:payload,TENANT_ID=:tenant,COMPANY_CODE=:company,EXPIRES_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)+INTERVAL '1' DAY,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)
          WHEN NOT MATCHED THEN INSERT(EMAIL,TOKEN_HASH,PAYLOAD,TENANT_ID,COMPANY_CODE,STATE,EXPIRES_AT) VALUES(:adminEmail,:hash,:payload,:tenant,:company,'PENDING',CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)+INTERVAL '1' DAY)`,{adminEmail,hash:digest(token),payload:JSON.stringify(payload),tenant:config.tenant,company});
        await CompanyCodes.save(c,adminEmail,config.tenant,allocation);
        const link=new URL('/register/verify',appUrl);link.hash=token;
        try {
          await sendRegistrationMail(adminEmail,'Verify your Bayanat company registration',`Hello ${username},\n\nVerify your email and choose your admin password:\n${link}\n\nCompany: ${name} (${payload.publicCompanyCode})\nAdmin login: ${loginid}\nModules: ${quote.modules.join(', ')}\nBilling will be configured separately by Bayanat. No invoice is created at registration.\nYour seven-day trial starts only after administrator approval and company setup. Sign-in is blocked until approval. Payment is recorded by Bayanat billing; this email does not collect payments. This link expires in 24 hours.\n\nIf you did not request this registration, ignore this email.`);
        } catch (mailError) {
          const err = mailError as {code?:string;responseCode?:number;message?:string};
          console.error('[registration] Verification email failed', {code: err?.code, responseCode: err?.responseCode, message: err?.message});
          throw new PlatformError('Verification email could not be sent right now. Please try again in a moment.', 503);
        }
        await c.commit();
      }catch(e:any){await c.rollback();if([54,30006].includes(e?.errorNum))throw new PlatformError('Registration is busy. Please try again in a moment.',429);throw e;}
    });
    return {publicCompanyCode:payload.publicCompanyCode,message:'Check your admin email to verify your company and set your password. The link expires in 24 hours.'};
  }
  static async complete(input:any,connection?:RegistrationConnection) {
    await installed();await Review.ready();if(!/^[a-f0-9]{64}$/.test(String(input.token||''))||!validRegistrationPassword(input.password))throw new PlatformError('Use a valid verification link and a password of 8 to 20 characters');
    const config=await this.settings();if(!config.enabled)throw unavailable();
    const tokenHash=digest(input.token);
    const pending=await Platform.root(async c=>(await c.execute<any>("SELECT PAYLOAD,STATE FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE TOKEN_HASH=:tokenHash",{tokenHash},options)).rows?.[0]);
    if(!pending||pending.STATE!=='PENDING')throw new PlatformError('This verification link is invalid or already used. Sign in or request a new link.',400);
    const p=JSON.parse(pending.PAYLOAD);
    if(config.tenant!==p.tenant)throw new PlatformError('Registration settings changed. Please register again.',409);
    let quote;try{quote=registrationSelection(p.quote.modules,config.offers);}catch(e:any){throw new PlatformError(e.message);}

    const catalog=await Platform.screenCatalog(p.tenant,p.company);
    const selected=catalog.filter(s=>quote.modules.includes(publicModuleKey(s.APP_CODE))&&!reservedPublicModule(s.APP_CODE));
    if(quote.modules.some(code=>!selected.some(s=>publicModuleKey(s.APP_CODE)===code)))throw new PlatformError('A selected module is not available in the registration tenant');
    const result=await Platform.scope(p.tenant,async(c,owner)=>{
      try {
        const lock=await c.execute<any>("SELECT STATE FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE TOKEN_HASH=:tokenHash AND EXPIRES_AT>CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) FOR UPDATE WAIT 5",{tokenHash},options);
        if(lock.rows?.[0]?.STATE!=='PENDING')throw new PlatformError('Verification link expired or already used. Please register again.',409);
        await c.execute(`LOCK TABLE ${owner}.MS_COMPANY IN EXCLUSIVE MODE WAIT 5`);
        if((await c.execute(`SELECT 1 FROM ${owner}.MS_COMPANY WHERE COMPANY_CODE=:company`,{company:p.company})).rows?.length)throw new PlatformError('Company code was taken. Register with a different code.',409);
        await assertRegistrationCompanyAvailable(c,owner,p.name,p.adminEmail);
        if(p.publicCompanyCode){
          const mapping=await c.execute('SELECT 1 FROM CUSTOMERS.SEC_REG_COMPANY_CODE WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company AND PUBLIC_CODE=:code AND SIGNUP_ID=(SELECT SIGNUP_ID FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE EMAIL=:email)',{tenant:p.tenant,company:p.company,code:p.publicCompanyCode,email:p.adminEmail});
          if(!mapping.rows?.length)throw new PlatformError('Company-code mapping changed. Contact Bayanat before continuing.',409);
        }
        const columns=await Platform.columns(c,owner,'MS_COMPANY');
        validateRegistrationText({companyName:p.name,adminName:p.username,loginid:p.loginid,email:p.adminEmail,address:p.address,address2:p.address2},(await readRegistrationLimits(c,owner)).fields,true);
        await assertRegistrationIdentityAvailable(c,p.loginid,p.adminEmail);
        const baseCurrency=await this.baseCurrency(p);
        const values:Record<string,any>={COMPANY_CODE:p.company,COMPANY_NAME:p.name,ADDRESS1:p.address,ADDRESS2:p.address2||null,COUNTRY:p.country,PHONE:p.phone,CONTACT_NUMBER:p.phone,EMAIL:p.adminEmail,CURR_CODE:baseCurrency,STATUS:'A',ACTIVE_FLAG:'Y',IS_ACTIVE:'Y',USERID:p.loginid,CREATE_USER:p.loginid,CREATED_BY:p.loginid,CREATE_DATE:new Date()};
        const keys=Object.keys(values).filter(k=>columns.some(col=>col.COLUMN_NAME===k));
        for(const key of keys){const column=columns.find(col=>col.COLUMN_NAME===key)!;if(typeof values[key]==='string'&&/CHAR/.test(column.DATA_TYPE)&&Buffer.byteLength(values[key],'utf8')>column.DATA_LENGTH)throw new PlatformError(`${key.replace(/_/g,' ').toLowerCase()} is too long for the registration tenant (maximum ${column.DATA_LENGTH} bytes).`);}
        await c.execute(`INSERT INTO ${owner}.MS_COMPANY (${keys.join(',')}) VALUES(${keys.map((_,i)=>':v'+i).join(',')})`,Object.fromEntries(keys.map((k,i)=>['v'+i,values[k]])));
        await Platform.provisionRegistrationUser(c,owner,p.tenant,p.company,{loginid:p.loginid,username:p.username,email:p.adminEmail,password:input.password,contact:p.phone});
        await seedCompanyAdminAccess(c,owner,p.tenant,p.company,p.loginid,catalog);
        const flags=['SNEW','SMODIFY','SDELETE','SSAVE','SSEARCH','SSAVEAS','SUPLOAD','SUNDO','SPRINT','SPRINTSETUP','SHELP'];
        // Only selected modules are enabled. Internal users cannot delegate beyond this ceiling.
        const screenAccess=catalog.map(screen=>({
          tenant:p.tenant,company:p.company,serial:Number(screen.SERIAL_NO),
          enabled:isDefaultCompanyMaster(screen)||selected.some(s=>Number(s.SERIAL_NO)===Number(screen.SERIAL_NO))||/^security\/masters\/gm\/(sec_login|access_assign_user|company)\/?$/i.test(String(screen.URL_PATH||'').replace(/^\//,''))?'Y':'N',
        }));
        if(screenAccess.length)await c.executeMany(`INSERT INTO CUSTOMERS.SEC_COMPANY_SCREEN_ACCESS(TENANT_ID,COMPANY_CODE,SERIAL_NO,IS_ENABLED,UPDATED_BY)
          VALUES(:tenant,:company,:serial,:enabled,'PUBLIC_REGISTRATION')`,screenAccess);
        await seedDefaultMasterAccess(c,owner,p.tenant,p.company,p.loginid,catalog);
        const operationalAccess=selected.filter(screen=>!isDefaultCompanyMaster(screen)).map(screen=>({company:p.company,loginid:p.loginid,serial:Number(screen.SERIAL_NO)}));
        if(operationalAccess.length)await c.executeMany(`INSERT INTO ${owner}.SEC_ROLE_FUNCTION_ACCESS_USER(COMPANY_CODE,LOGINID,SERIAL_NO_OR_ROLE_ID,${flags.join(',')},USERID)
          VALUES(:company,:loginid,:serial,${flags.map(()=>"'Y'").join(',')},:loginid)`,operationalAccess);
        await seedRegisteredFreightAdminAccess(c,owner,p.company,p.loginid,selected);
        const start=billingToday();
        await c.execute(`INSERT INTO CUSTOMERS.SEC_COMPANY_SUBSCRIPTION(TENANT_ID,COMPANY_CODE,PLAN_NAME,STATUS,BILLING_CYCLE,CURRENCY,AMOUNT,NEXT_BILL_DATE,BILLING_ENABLED,START_DATE,MODULE_CODES,BILLING_EMAIL,DUE_DAYS,GRACE_DAYS,SUSPENDED,PERIOD_NO,VERSION_NO,UPDATED_BY)
          VALUES(:tenant,:company,'Awaiting billing setup','DRAFT','MONTHLY',:currency,NULL,NULL,'N',TO_DATE(:periodStartDate,'YYYY-MM-DD'),:modules,:email,0,0,'N',0,1,'PUBLIC_REGISTRATION')`,{tenant:p.tenant,company:p.company,currency:p.currency,periodStartDate:start,modules:quote.modules.join(','),email:p.adminEmail});
        if(connection)p.registrationSecurity={...p.registrationSecurity,submitted:connection};
        await c.execute("UPDATE CUSTOMERS.SEC_PUBLIC_SIGNUP SET STATE='COMPLETE',PAYLOAD=:payload,TENANT_ID=:tenant,COMPANY_CODE=:company,TOKEN_HASH=NULL,WELCOME_STATUS='PENDING',UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE EMAIL=:email",{payload:JSON.stringify(p),email:p.adminEmail,tenant:p.tenant,company:p.company});
        await Review.create(c,p.adminEmail,email(config.reviewEmail));
        await Platform.audit(p.loginid,p.tenant,p.company,'REGISTER','PUBLIC_COMPANY',{publicCompanyCode:p.publicCompanyCode||null,modules:quote.modules,billingEnabled:false,trialDays:7},c);
        await c.commit();return {loginid:p.loginid,company:p.company,publicCompanyCode:p.publicCompanyCode||p.company,trialDays:7};
      }catch(e){await c.rollback();throw e;}
    });
    // Provisioning is complete, but approval gates sign-in and the trial clock.
    void Review.processNotifications().catch(()=>console.error('Registration review notification will retry'));
    return {...result,setupReady:false,approvalPending:true,message:'Your registration is complete and awaiting administrator approval. We will email you when your company is ready. Your seven-day trial has not started yet.'};
  }
  static async baseCurrency(p:any) {
    // Legacy pending requests have only currency (the billing currency), so resolve
    // their country too rather than treating that old field as accounting currency.
    if(p.baseCurrency)return String(p.baseCurrency).trim().toUpperCase();
    const country=(await registrationCountries(p.tenant)).find(row=>row.code===p.country);
    if(!country?.iso2)throw new PlatformError('Choose a supported company country before finance setup');
    return countryBaseCurrency(country.iso2);
  }
  static async finishSetup(p:any) {
    await Review.assertApproved(p.tenant,p.company);
    await Platform.scope(p.tenant,async(c,owner)=>{
      const state=await c.execute<any>("SELECT SETUP_STATUS FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE EMAIL=:email AND STATE='COMPLETE'",{email:p.adminEmail},options);
      if(state.rows?.[0]?.SETUP_STATUS==='READY')return;
      const baseCurrency=await this.baseCurrency(p);
      await c.execute(`UPDATE ${owner}.MS_COMPANY SET CURR_CODE=:currency WHERE COMPANY_CODE=:company`,{company:p.company,currency:baseCurrency});
      if(p.quote.modules.some((m:string)=>['FINANCE','ACCOUNTS','AC'].includes(m))) {
        const result=await c.execute<any>(`BEGIN ${owner}.PROC_INITIALIZE_COMPANY_FINANCE_SETUP(p_new_company=>:company,p_source_company=>NULL,p_currency=>:currency,p_loginid=>:actor,p_status=>:status,p_message=>:msg); END;`,{company:p.company,currency:baseCurrency,actor:p.loginid||'ADMIN',status:{dir:oracledb.BIND_OUT,type:oracledb.STRING,maxSize:100},msg:{dir:oracledb.BIND_OUT,type:oracledb.STRING,maxSize:4000}});
        const status=String(result.outBinds?.status||'').toUpperCase();
        if(['E','ERROR','FAILED','FAILURE','N','0'].includes(status))throw new Error('Finance setup failed: '+(result.outBinds?.msg||status));
        // The template procedure handles three-decimal Gulf currencies; use ISO
        // minor units here as well for zero-decimal and other country defaults.
        await c.execute(`UPDATE ${owner}.MS_AC_SETUP SET BASE_CURR_CODE=:currency,AMOUNT_DECIMAL_NOS=:decimals,LCUR_DECIMAL_NOS=:decimals,PRICE_DECIMAL_NOS=:decimals WHERE COMPANY_CODE=:company`,{company:p.company,currency:baseCurrency,decimals:currencyDecimals(baseCurrency)});
        await c.execute(`UPDATE ${owner}.MS_AC_SETUP_DOC d SET d.DEFAULT_DIV_CODE = (SELECT MIN(h.DIV_CODE) FROM ${owner}.MS_HR_DIVISION h WHERE h.COMPANY_CODE = :company) WHERE d.COMPANY_CODE = :company AND EXISTS (SELECT 1 FROM ${owner}.MS_HR_DIVISION h WHERE h.COMPANY_CODE = :company) AND NOT EXISTS (SELECT 1 FROM ${owner}.MS_HR_DIVISION h WHERE h.COMPANY_CODE = :company AND h.DIV_CODE = d.DEFAULT_DIV_CODE)`,{company:p.company});
        await seedDefaultLevel4AndAccounts(c, p.company, p.loginid || 'ADMIN', owner);
      }
      const start=billingToday(),next=periodStart(start,'MONTHLY',1),due=addDays(start,7);
      // Delayed setup must not consume the customer's trial or invoice period.
      await c.execute(`UPDATE CUSTOMERS.SEC_BILLING_INVOICE SET PERIOD_START=TO_DATE(:periodStartDate,'YYYY-MM-DD'),PERIOD_END=TO_DATE(:periodEndDate,'YYYY-MM-DD'),DUE_DATE=TO_DATE(:due,'YYYY-MM-DD'),GRACE_END=TO_DATE(:due,'YYYY-MM-DD') WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company AND STATUS='PENDING'`,{tenant:p.tenant,company:p.company,periodStartDate:start,periodEndDate:addDays(next,-1),due});
      await c.execute("UPDATE CUSTOMERS.SEC_COMPANY_SUBSCRIPTION SET STATUS=CASE WHEN BILLING_ENABLED='Y' THEN 'ACTIVE' ELSE STATUS END,START_DATE=TO_DATE(:periodStartDate,'YYYY-MM-DD'),NEXT_BILL_DATE=TO_DATE(:nextBillDate,'YYYY-MM-DD') WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company AND STATUS='DRAFT'",{tenant:p.tenant,company:p.company,periodStartDate:start,nextBillDate:next});
      await c.execute("UPDATE CUSTOMERS.SEC_PUBLIC_SIGNUP SET SETUP_STATUS='READY',TRIAL_END_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)+INTERVAL '7' DAY WHERE EMAIL=:email AND STATE='COMPLETE' AND SETUP_STATUS='PENDING'",{email:p.adminEmail});await c.commit();
    });
  }
  static async deliverWelcome(send=sendRegistrationMail) {
    if(!await registrationStorageAvailable())return;
    const appUrl=registrationAppUrl(await this.settings());
    await Platform.root(async c=>{await c.execute("UPDATE CUSTOMERS.SEC_PUBLIC_SIGNUP SET WELCOME_STATUS='FAILED' WHERE WELCOME_STATUS='SENDING' AND UPDATED_AT<CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)-INTERVAL '30' MINUTE");await c.commit();});
    const rows=await Platform.root(async c=>(await c.execute<any>("SELECT EMAIL,PAYLOAD,TO_CHAR(TRIAL_END_AT,'YYYY-MM-DD HH24:MI') TRIAL_END FROM CUSTOMERS.SEC_PUBLIC_SIGNUP r WHERE STATE='COMPLETE' AND NOT EXISTS(SELECT 1 FROM CUSTOMERS.SEC_REGISTRATION_REVIEW v WHERE v.SIGNUP_ID=r.SIGNUP_ID AND v.STATUS<>'APPROVED') AND WELCOME_STATUS IN ('PENDING','FAILED') AND MAIL_ATTEMPTS<5 AND UPDATED_AT<CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)-INTERVAL '1' MINUTE FETCH FIRST 10 ROWS ONLY",{},options)).rows||[]);
    for(const row of rows){
      try{await this.finishSetup(JSON.parse(row.PAYLOAD));}catch{continue;}
      const claimed=await Platform.root(async c=>{const r=await c.execute("UPDATE CUSTOMERS.SEC_PUBLIC_SIGNUP SET WELCOME_STATUS='SENDING',MAIL_ATTEMPTS=MAIL_ATTEMPTS+1,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE EMAIL=:email AND WELCOME_STATUS IN ('PENDING','FAILED')",{email:row.EMAIL});await c.commit();return r.rowsAffected;});
      if(!claimed)continue;
      let status='SENT';try{
        const current=await Platform.root(async c=>(await c.execute<any>("SELECT TO_CHAR(TRIAL_END_AT,'YYYY-MM-DD HH24:MI') TRIAL_END FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE EMAIL=:email",{email:row.EMAIL},options)).rows?.[0]);
        row.TRIAL_END=current?.TRIAL_END||row.TRIAL_END;
        const p=JSON.parse(row.PAYLOAD);
        await send([p.adminEmail,...p.copyEmails].join(','),'Your Bayanat company is ready to use',`Your registration is approved and company setup is complete.\n\nCompany: ${p.name} (${p.publicCompanyCode||p.company})\nAdmin login: ${p.loginid}\nSign in: ${new URL('/login',appUrl)}\nModules: ${p.quote.modules.join(', ')}\nTrial ends: ${row.TRIAL_END} UTC\nBilling is inactive until Bayanat configures and confirms your subscription.\n\nYour password was chosen securely by the admin and is never emailed. Contact Bayanat billing to pay your invoice before the trial ends. Access continues after Bayanat records payment. You can create internal users and assign only your company's enabled screens.`);
      }catch{status='FAILED';}
      await Platform.root(async c=>{await c.execute("UPDATE CUSTOMERS.SEC_PUBLIC_SIGNUP SET WELCOME_STATUS=:status,UPDATED_AT=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) WHERE EMAIL=:email",{email:row.EMAIL,status});await c.commit();});
    }
  }
}
