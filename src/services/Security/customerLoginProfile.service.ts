import oracledb from "oracledb";
const options = {outFormat: oracledb.OUT_FORMAT_OBJECT};
export class CustomerProfileError extends Error { status = 400; }
export type LoginProfile = {USER_TYPE: string; PRIN_CODE: string|null; CUST_CODE: string|null};
function table(owner: string, name: string) {
  if (!/^[A-Z][A-Z0-9_$#]*$/.test(owner)) throw new CustomerProfileError("Invalid tenant schema");
  return `${owner}.${name}`;
}
// Validate the complete tuple before either central or tenant account is changed.
export async function validateLoginProfile(c: oracledb.Connection, owner: string, company: string, input: any, previous: any = {}): Promise<LoginProfile> {
  const field = (name: string) => input[name.toLowerCase()] !== undefined ? input[name.toLowerCase()] : input[name] !== undefined ? input[name] : previous[name];
  const type = String(field('USER_TYPE') || 'INTERNAL').trim().toUpperCase();
  if (!['INTERNAL','CUSTOMER'].includes(type)) throw new CustomerProfileError('Choose Internal or Customer as the user type');
  if (type === 'INTERNAL') return {USER_TYPE:type, PRIN_CODE: String(field('PRIN_CODE') || '').trim() || null, CUST_CODE:null};
  const prin = String(field('PRIN_CODE') || '').trim(), cust = String(field('CUST_CODE') || '').trim();
  if (!prin || !cust) throw new CustomerProfileError('Principal and Customer are required for a Customer login');
  const result = await c.execute<any>(`SELECT m.PRIN_CODE,m.CUST_CODE FROM ${table(owner,'MS_CUSTOMER')} m JOIN ${table(owner,'MS_PRINCIPAL')} p ON p.COMPANY_CODE=m.COMPANY_CODE AND p.PRIN_CODE=m.PRIN_CODE WHERE m.COMPANY_CODE=:company AND m.PRIN_CODE=:prin AND m.CUST_CODE=:cust`, {company,prin,cust}, options);
  if (result.rows?.length !== 1) throw new CustomerProfileError('Select a customer belonging to the selected company and principal');
  return {USER_TYPE:type, PRIN_CODE:prin, CUST_CODE:cust};
}
export async function syncCustomerProfile(c: oracledb.Connection, owner: string, tenant: string, company: string, loginid: string, profile: LoginProfile) {
  if (profile.USER_TYPE === 'CUSTOMER') {
    const shared = await c.execute(`SELECT 1 FROM CUSTOMERS.USER_TENANT_MAPPING WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND TENANT_ID<>:tenant`,{loginid,tenant});
    const companies = await c.execute(`SELECT 1 FROM ${table(owner,'SEC_LOGIN')} WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND COMPANY_CODE<>:company`,{loginid,company});
    if (shared.rows?.length || companies.rows?.length) throw new CustomerProfileError('Customer logins must belong to one tenant and company; create a separate login');
  }
  const centralBefore=(await c.execute<any>(`SELECT USER_TYPE FROM CUSTOMERS.SEC_LOGINTEST WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid))`,{loginid},options)).rows;
  if(centralBefore?.length!==1)throw new CustomerProfileError('Central login is missing or ambiguous');
  await c.execute(`UPDATE CUSTOMERS.SEC_LOGINTEST SET USER_TYPE=:USER_TYPE,PRIN_CODE=:PRIN_CODE,CUST_CODE=:CUST_CODE WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid))`, {...profile,loginid});
  if (profile.USER_TYPE !== 'CUSTOMER') {
    if(centralBefore[0].USER_TYPE==='CUSTOMER')await c.execute(`DELETE FROM ${table(owner,'SEC_ROLE_FUNCTION_ACCESS_USER')} WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND SERIAL_NO_OR_ROLE_ID IN (SELECT ROLE_ID FROM ${table(owner,'SEC_ROLE_MASTER')} WHERE COMPANY_CODE=:company AND UPPER(TRIM(ROLE_DESC))='CUSTOMER')`,{company,loginid});
    return;
  }
  // Customer access is independent of staff workflow assignments and carries no staff screen grants.
  await c.execute(`LOCK TABLE ${table(owner,'SEC_ROLE_MASTER')} IN EXCLUSIVE MODE WAIT 5`);
  let role = (await c.execute<any>(`SELECT ROLE_ID FROM ${table(owner,'SEC_ROLE_MASTER')} WHERE COMPANY_CODE=:company AND UPPER(TRIM(ROLE_DESC))='CUSTOMER' ORDER BY ROLE_ID`,{company},options)).rows?.[0]?.ROLE_ID;
  if (!role) {
    role = (await c.execute<any>(`SELECT GREATEST(NVL(MAX(ROLE_ID),90000),90000)+1 ROLE_ID FROM ${table(owner,'SEC_ROLE_MASTER')}`,{},options)).rows![0].ROLE_ID;
    await c.execute(`INSERT INTO ${table(owner,'SEC_ROLE_MASTER')}(COMPANY_CODE,ROLE_ID,ROLE_DESC) VALUES(:company,:role,'CUSTOMER')`,{company,role});
  }
  await c.execute(`DELETE FROM ${table(owner,'SEC_ROLE_FUNCTION_ACCESS_USER')} WHERE COMPANY_CODE=:company AND UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid))`,{company,loginid});
  await c.execute(`INSERT INTO ${table(owner,'SEC_ROLE_FUNCTION_ACCESS_USER')}(COMPANY_CODE,LOGINID,SERIAL_NO_OR_ROLE_ID,SSEARCH,USERID) VALUES(:company,:loginid,:role,'Y',:loginid)`,{company,loginid,role});
}
export async function readCustomerProfile(c:oracledb.Connection, company:string, loginid:string) {
  const result = await c.execute<any>(`SELECT l.USER_TYPE,l.PRIN_CODE,l.CUST_CODE,m.CUST_NAME,m.CUST_CODE RESOLVED_CUST FROM SEC_LOGIN l LEFT JOIN MS_PRINCIPAL p ON p.COMPANY_CODE=l.COMPANY_CODE AND p.PRIN_CODE=l.PRIN_CODE LEFT JOIN MS_CUSTOMER m ON p.PRIN_CODE=m.PRIN_CODE AND m.COMPANY_CODE=l.COMPANY_CODE AND m.PRIN_CODE=l.PRIN_CODE AND m.CUST_CODE=l.CUST_CODE WHERE l.COMPANY_CODE=:company AND UPPER(TRIM(l.LOGINID))=UPPER(TRIM(:loginid)) AND NVL(l.ACTIVE_FLAG,'Y')='Y'`,{company,loginid},options);
  if (result.rows?.length !== 1) throw new CustomerProfileError('Company login is unavailable or ambiguous');
  const row=result.rows[0];
  if(row.USER_TYPE==='CUSTOMER' && (!row.PRIN_CODE || !row.CUST_CODE || !row.RESOLVED_CUST)) throw new CustomerProfileError('Customer login requires a valid Principal and Customer assignment in Security Users');
  if(row.USER_TYPE!=='CUSTOMER') {
    try {
      const legacy=await c.execute(`SELECT 1 FROM SEC_ROLE_FUNCTION_ACCESS_USER u JOIN SEC_ROLE_MASTER r ON r.COMPANY_CODE=u.COMPANY_CODE AND r.ROLE_ID=u.SERIAL_NO_OR_ROLE_ID WHERE u.COMPANY_CODE=:company AND UPPER(TRIM(u.LOGINID))=UPPER(TRIM(:loginid)) AND UPPER(TRIM(r.ROLE_DESC)) IN('CUSTOMER','CLIENT')`,{company,loginid});
      if(legacy.rows?.length)throw new CustomerProfileError('Select User Type Customer, Principal and Customer in Security Users for this customer-role login');
    } catch (e: any) {
      if (e instanceof CustomerProfileError) throw e;
      // Some tenant schemas (e.g., BTSCMPRD) do not have SEC_ROLE_MASTER; ignore ORA-00942 so non-customer logins succeed.
      if (e?.errorNum !== 942 && !String(e?.message || '').includes('ORA-00942')) throw e;
    }
  }
  return row;
}
