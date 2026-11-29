export function inactiveCompanySql(columns:{COLUMN_NAME:string}[]) {
 const fields=['STATUS','ACTIVE_FLAG','IS_ACTIVE'].filter(name=>columns.some(column=>column.COLUMN_NAME===name));
 return fields.length?fields.map(field=>`NVL(UPPER(TRIM(${field})),'A') IN ('I','N','INACTIVE','DISABLED','0')`).join(' OR '):'1=0';
}
