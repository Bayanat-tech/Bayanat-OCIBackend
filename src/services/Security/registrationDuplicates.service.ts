import oracledb from 'oracledb';
import {PlatformError} from './platformAdmin.service';
import {RegistrationFieldError} from './registrationLimits.service';

export const registrationNameKey=(name:string)=>name.trim().replace(/\s+/g,' ').toUpperCase();

// Called under the registration-config row lock when reserving an application.
export async function assertRegistrationCompanyAvailable(c:oracledb.Connection,owner:string,name:string,adminEmail:string) {
  if(!/^[A-Z][A-Z0-9_$#]*$/.test(owner))throw new PlatformError('Invalid registration tenant');
  const result=await c.execute(`SELECT 1 FROM ${owner}.MS_COMPANY WHERE UPPER(REGEXP_REPLACE(TRIM(COMPANY_NAME),'[[:space:]]+',' '))=:name
    UNION ALL SELECT 1 FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE LOWER(EMAIL)<>:email
      AND (STATE='COMPLETE' OR EXPIRES_AT>CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP))
      AND UPPER(REGEXP_REPLACE(TRIM(JSON_VALUE(PAYLOAD,'$.name' RETURNING VARCHAR2(80) NULL ON ERROR)),'[[:space:]]+',' '))=:name`,{name:registrationNameKey(name),email:adminEmail});
  if(result.rows?.length)throw new RegistrationFieldError('companyName','This company name is already registered or awaiting verification. Sign in, or use a different legal company name.',409);
}

export async function assertRegistrationIdentityAvailable(c:oracledb.Connection,loginid:string,adminEmail:string){
 const result=await c.execute<any>(`SELECT 'loginid' FIELD FROM CUSTOMERS.SEC_LOGINTEST WHERE LOWER(TRIM(LOGINID))=LOWER(:loginid)
  UNION ALL SELECT 'email' FIELD FROM CUSTOMERS.SEC_LOGINTEST WHERE LOWER(TRIM(EMAIL_ID))=:adminEmail
  UNION ALL SELECT 'loginid' FIELD FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE LOWER(EMAIL)<>:adminEmail AND (STATE='COMPLETE' OR EXPIRES_AT>CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP)) AND LOWER(JSON_VALUE(PAYLOAD,'$.loginid'))=LOWER(:loginid)`,{loginid,adminEmail},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 if(result.rows?.some(row=>row.FIELD==='email'))throw new RegistrationFieldError('email','This admin email is already registered. Sign in or use Forgot password. To register a different account, use another email.',409);
 if(result.rows?.length)throw new RegistrationFieldError('loginid','This admin login ID is already in use. Choose a different username. Administrator full names can be the same.',409);
}
