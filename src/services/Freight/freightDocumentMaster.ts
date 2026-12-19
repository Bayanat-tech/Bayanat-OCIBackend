import oracledb from "oracledb";

// Legacy shared rows are templates only. Every operational read/write is company scoped.
export async function companyDocuments(c: oracledb.Connection, company: string, activeOnly = false): Promise<any[]> {
  try { await c.execute(`INSERT INTO MS_DOCUMENTS (COMPANY_CODE,DOC_NR,DOC_DESC,JOB_TYPE,TRANSPORT_MODE,MANDATORY,IS_ACTIVE,USER_DT)
    SELECT :comp,m.DOC_NR,m.DOC_DESC,m.JOB_TYPE,m.TRANSPORT_MODE,m.MANDATORY,'Y',SYSDATE FROM MS_DOCUMENTS m
    WHERE m.COMPANY_CODE='*' AND m.IS_STARTER='Y' AND m.IS_ACTIVE='Y' AND NOT EXISTS (SELECT 1 FROM MS_DOCUMENTS d WHERE d.COMPANY_CODE=:comp)`, {comp:company}); } catch(error:any) { if(error.errorNum!==1)throw error; }
  const result = await c.execute<any>(`SELECT DOC_NR,DOC_DESC,JOB_TYPE,TRANSPORT_MODE,IS_ACTIVE FROM MS_DOCUMENTS
    WHERE COMPANY_CODE=:comp ${activeOnly ? "AND IS_ACTIVE='Y'" : ""} ORDER BY DOC_NR`, {comp:company}, {outFormat:oracledb.OUT_FORMAT_OBJECT});
  return result.rows || [];
}
export async function validateCompanyDocuments(c:oracledb.Connection,company:string,codes:unknown):Promise<boolean>{
  if(!Array.isArray(codes) || codes.some(code=>typeof code!=='string'||!/^[A-Z0-9_-]{1,5}$/.test(code))) return false;
  if(new Set(codes).size!==codes.length || codes.join(',').length>500)return false;
  const docs=await companyDocuments(c,company,true);
  return codes.every(code=>docs.some(doc=>doc.DOC_NR===code));
}

export async function jobDocumentAllowed(c:oracledb.Connection,company:string,principal:string,job:string,code:string):Promise<boolean>{
 const docs=await companyDocuments(c,company,true);
 if(docs.some(doc=>doc.DOC_NR===code))return true;
 const snapshot=await c.execute<any>(`SELECT FLOW_JSON FROM TRK_JOB_WORKFLOW WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job`,{comp:company,prin:principal,job},{outFormat:oracledb.OUT_FORMAT_OBJECT,fetchInfo:{FLOW_JSON:{type:oracledb.STRING}}});
 const steps=snapshot.rows?.[0]?JSON.parse(snapshot.rows[0].FLOW_JSON):[];
 if(steps.some((step:any)=>step.doc_codes?.includes(code)))return true;
 const historical=await c.execute(`SELECT DOC_NR FROM TF_JOB_DOCUMENTS WHERE COMPANY_CODE=:comp AND PRIN_CODE=:prin AND JOB_NO=:job AND DOC_NR=:code`,{comp:company,prin:principal,job,code});
 return Boolean(historical.rows?.length);
}
