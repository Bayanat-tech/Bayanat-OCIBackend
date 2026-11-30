import oracledb from 'oracledb';
import {PlatformError} from './platformAdmin.service';
const options={outFormat:oracledb.OUT_FORMAT_OBJECT};
const read=async(c:oracledb.Connection,sql:string,b:any={})=>(await c.execute<any>(sql,b,options)).rows||[];
export function companyInitials(name:string) {
 const words=name.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toUpperCase().match(/[A-Z0-9]+/g)||[];
 if(!words.length)throw new PlatformError('Include the company’s English name to generate its registration code');
 const first=words[0]||'X',second=words[1]||'X';
 return words.length>1?first.charAt(0)+second.charAt(0):(first+'X').slice(0,2);
}
export function publicCompanyCode(country:string,initials:string,serial:number) {
 if(!/^[A-Z]{2}$/.test(country)||! /^[A-Z0-9]{2}$/.test(initials)||!Number.isSafeInteger(serial)||serial<1||serial>99999)throw new PlatformError('Company registration code capacity has been reached. Contact Bayanat.',503);
 return country+initials+String(serial).padStart(5,'0');
}
export class PublicCompanyCodeService {
 static async ready(c:oracledb.Connection) {
  const [row]=await read(c,"SELECT COUNT(*) CNT FROM ALL_TABLES WHERE OWNER='CUSTOMERS' AND TABLE_NAME IN ('SEC_REG_COUNTRY_COUNTER','SEC_REG_KEY_COUNTER','SEC_REG_COMPANY_CODE')");
  if(Number(row?.CNT)!==3)throw new PlatformError('Company-code allocation storage must be installed by the administrator',503);
 }
 // The caller must hold the registration-config row lock through signup + mapping commit.
 static async allocate(c:oracledb.Connection,owner:string,tenant:string,email:string,country:string,name:string) {
  if(!/^[A-Z][A-Z0-9_$#]*$/.test(owner)||! /^[A-Z]{2}$/.test(country))throw new PlatformError('Choose a supported company country');
  await this.ready(c);const initials=companyInitials(name);
  const [old]=await read(c,`SELECT m.* FROM CUSTOMERS.SEC_REG_COMPANY_CODE m JOIN CUSTOMERS.SEC_PUBLIC_SIGNUP r ON r.SIGNUP_ID=m.SIGNUP_ID WHERE r.EMAIL=:email AND r.STATE='PENDING' AND m.TENANT_ID=:tenant`,{email,tenant});
  if(old&&old.COUNTRY_ISO2===country&&old.COMPANY_INITIALS===initials)return {company:old.COMPANY_CODE as string,publicCompanyCode:old.PUBLIC_CODE as string,countryIso2:country,initials,serial:Number(old.SERIAL_NO)};
  let company=old?.COMPANY_CODE as string|undefined;
  if(!company){
   const [counter]=await read(c,'SELECT LAST_NO FROM CUSTOMERS.SEC_REG_KEY_COUNTER WHERE COUNTER_ID=1 FOR UPDATE WAIT 5');
   if(!counter)throw new PlatformError('Company-code counter is not initialized',503);
   let next=Number(counter.LAST_NO);
   for(let attempt=0;attempt<1000;attempt++){
    next++;if(next>1679615)throw new PlatformError('Internal company-code capacity reached. Contact Bayanat.',503);
    const candidate='R'+next.toString(36).toUpperCase().padStart(4,'0');
    const used=await read(c,`SELECT 1 FROM ${owner}.MS_COMPANY WHERE UPPER(TRIM(COMPANY_CODE))=:company
      UNION ALL SELECT 1 FROM CUSTOMERS.SEC_LOGINTEST WHERE UPPER(TRIM(COMPANY_CODE))=:company
      UNION ALL SELECT 1 FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE UPPER(TRIM(COMPANY_CODE))=:company
      UNION ALL SELECT 1 FROM CUSTOMERS.SEC_REG_COMPANY_CODE WHERE COMPANY_CODE=:company`,{company:candidate});
    if(!used.length){company=candidate;break;}
   }
   if(!company)throw new PlatformError('Could not allocate a company key. Contact Bayanat.',503);
   await c.execute('UPDATE CUSTOMERS.SEC_REG_KEY_COUNTER SET LAST_NO=:next WHERE COUNTER_ID=1',{next});
  }
  await c.execute(`MERGE INTO CUSTOMERS.SEC_REG_COUNTRY_COUNTER d USING(SELECT :country COUNTRY_ISO2 FROM DUAL)s ON(d.COUNTRY_ISO2=s.COUNTRY_ISO2) WHEN NOT MATCHED THEN INSERT(COUNTRY_ISO2,LAST_NO) VALUES(:country,0)`,{country});
  const [counter]=await read(c,'SELECT LAST_NO FROM CUSTOMERS.SEC_REG_COUNTRY_COUNTER WHERE COUNTRY_ISO2=:country FOR UPDATE WAIT 5',{country});
  const serial=Number(counter.LAST_NO)+1,code=publicCompanyCode(country,initials,serial);
  await c.execute('UPDATE CUSTOMERS.SEC_REG_COUNTRY_COUNTER SET LAST_NO=:serial WHERE COUNTRY_ISO2=:country',{serial,country});
  return {company,publicCompanyCode:code,countryIso2:country,initials,serial};
 }
 static async save(c:oracledb.Connection,email:string,tenant:string,allocation:{company:string;publicCompanyCode:string;countryIso2:string;initials:string;serial:number}) {
  await c.execute(`MERGE INTO CUSTOMERS.SEC_REG_COMPANY_CODE d USING(SELECT SIGNUP_ID FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE EMAIL=:email)s ON(d.SIGNUP_ID=s.SIGNUP_ID)
   WHEN MATCHED THEN UPDATE SET TENANT_ID=:tenant,COMPANY_CODE=:company,PUBLIC_CODE=:code,COUNTRY_ISO2=:country,COMPANY_INITIALS=:initials,SERIAL_NO=:serial
   WHEN NOT MATCHED THEN INSERT(SIGNUP_ID,TENANT_ID,COMPANY_CODE,PUBLIC_CODE,COUNTRY_ISO2,COMPANY_INITIALS,SERIAL_NO) VALUES(s.SIGNUP_ID,:tenant,:company,:code,:country,:initials,:serial)`,{email,tenant,company:allocation.company,code:allocation.publicCompanyCode,country:allocation.countryIso2,initials:allocation.initials,serial:allocation.serial});
 }
}
