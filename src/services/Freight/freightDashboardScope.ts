export function dashboardScope(company:string,login:string,admin:boolean,customer:{isCustomer:boolean;custCode:string|null;prinCode:string|null}) {
 const binds={comp:company,viewer:login,is_admin:admin?'Y':'N',is_customer:customer.isCustomer?'Y':'N',customer_code:customer.custCode,customer_principal:customer.prinCode};
 const sql=`WITH dash_jobs AS (
 SELECT j.COMPANY_CODE,j.PRIN_CODE,j.JOB_NO FROM TI_JOB j WHERE j.COMPANY_CODE=:comp
 AND NOT EXISTS(SELECT 1 FROM SEC_ROLE_FUNCTION_ACCESS_USER denied JOIN SEC_MODULE_DATA menu ON menu.SERIAL_NO=denied.SERIAL_NO_OR_ROLE_ID
 WHERE denied.COMPANY_CODE=j.COMPANY_CODE AND UPPER(TRIM(denied.LOGINID))=UPPER(TRIM(:viewer)) AND denied.FRT_TRACKER_TAB='N'
 AND LOWER(menu.URL_PATH) LIKE '%freight_'||CASE WHEN j.TRANSPORT_MODE='A' THEN 'air' WHEN j.TRANSPORT_MODE IN('R','L') THEN 'road' ELSE 'sea' END||'/'||CASE WHEN j.JOB_TYPE='EXP' THEN 'export' WHEN j.JOB_TYPE='IRE' THEN 'import%reexport' ELSE 'import' END)
 AND (
 (:is_customer='Y' AND UPPER(TRIM(j.CUST_CODE))=:customer_code AND (:customer_principal IS NULL OR UPPER(TRIM(j.PRIN_CODE))=:customer_principal)) OR
 (:is_customer='N' AND (:is_admin='Y' OR EXISTS (
  SELECT 1 FROM TRK_SHIPMENT_TASKS task JOIN SEC_ROLE_MASTER r ON r.COMPANY_CODE=task.COMPANY_CODE
  JOIN SEC_ROLE_FUNCTION_ACCESS_USER a ON a.COMPANY_CODE=r.COMPANY_CODE AND a.SERIAL_NO_OR_ROLE_ID=r.ROLE_ID
  WHERE task.COMPANY_CODE=j.COMPANY_CODE AND task.PRIN_CODE=j.PRIN_CODE AND task.JOB_NO=j.JOB_NO
   AND UPPER(TRIM(a.LOGINID))=UPPER(TRIM(:viewer))
   AND (UPPER(TRIM(task.ASSIGNED_TEAM))=UPPER(TRIM(r.ROLE_DESC)) OR task.ASSIGNED_TEAM=TO_CHAR(r.ROLE_ID))
 ) OR EXISTS (
  SELECT 1 FROM SEC_ROLE_FUNCTION_ACCESS_USER a JOIN SEC_MODULE_DATA m ON m.SERIAL_NO=a.SERIAL_NO_OR_ROLE_ID
  WHERE a.COMPANY_CODE=j.COMPANY_CODE AND UPPER(TRIM(a.LOGINID))=UPPER(TRIM(:viewer)) AND a.SSEARCH='Y'
   AND LOWER(TRIM(m.URL_PATH)) LIKE '%freight_'||CASE WHEN j.TRANSPORT_MODE IN('A','AIR') THEN 'air' WHEN j.TRANSPORT_MODE IN('R','L','ROAD','LAND') THEN 'road' ELSE 'sea' END||'/'||CASE WHEN j.JOB_TYPE='EXP' THEN 'export' WHEN j.JOB_TYPE='IRE' THEN 'import%reexport' ELSE 'import' END
 )))
 )),
 dash_shipments AS (SELECT t.* FROM TRK_SHIPMENT t JOIN dash_jobs v ON v.COMPANY_CODE=t.COMPANY_CODE AND v.PRIN_CODE=t.PRIN_CODE AND v.JOB_NO=t.JOB_NO),
 dash_tasks AS (SELECT t.* FROM TRK_SHIPMENT_TASKS t JOIN dash_jobs v ON v.COMPANY_CODE=t.COMPANY_CODE AND v.PRIN_CODE=t.PRIN_CODE AND v.JOB_NO=t.JOB_NO),
 dash_containers AS (SELECT t.* FROM TRK_CONTAINERS t JOIN dash_jobs v ON v.COMPANY_CODE=t.COMPANY_CODE AND v.PRIN_CODE=t.PRIN_CODE AND v.JOB_NO=t.JOB_NO),
 dash_events AS (SELECT t.* FROM TRK_SHIPMENT_EVENTS t JOIN dash_jobs v ON v.COMPANY_CODE=t.COMPANY_CODE AND v.PRIN_CODE=t.PRIN_CODE AND v.JOB_NO=t.JOB_NO)
 `;
 return {sql,binds};
}
