import oracledb from 'oracledb';
import {PlatformError} from './platformAdmin.service';

export const registrationNameKey=(name:string)=>name.trim().replace(/\s+/g,' ').toUpperCase();

// Called under the registration-config row lock when reserving an application.
export async function assertRegistrationCompanyAvailable(c:oracledb.Connection,owner:string,name:string,adminEmail:string) {
  if(!/^[A-Z][A-Z0-9_$#]*$/.test(owner))throw new PlatformError('Invalid registration tenant');
  const result=await c.execute(`SELECT 1 FROM ${owner}.MS_COMPANY WHERE UPPER(REGEXP_REPLACE(TRIM(COMPANY_NAME),'[[:space:]]+',' '))=:name
    UNION ALL SELECT 1 FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE LOWER(EMAIL)<>:email
      AND (STATE='COMPLETE' OR EXPIRES_AT>CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP))
      AND UPPER(REGEXP_REPLACE(TRIM(JSON_VALUE(PAYLOAD,'$.name' RETURNING VARCHAR2(80) NULL ON ERROR)),'[[:space:]]+',' '))=:name`,{name:registrationNameKey(name),email:adminEmail});
  if(result.rows?.length)throw new PlatformError('This company name is already registered or awaiting verification. Sign in or contact Bayanat.',409);
}
