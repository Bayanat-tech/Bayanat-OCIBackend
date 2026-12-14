// Human-readable names are labels, never authentication identifiers.
export class AccountIdentityError extends Error {
 readonly status=409;
 constructor(){super('Your account identity could not be resolved safely. Please contact your administrator.');}
}
export function singleRootIdentity(rows:any[]|undefined,includeInactive:boolean){
 if(!rows?.length)return null;
 // Do not choose the first account or use a password to break an identity tie.
 if(rows.length!==1)throw new AccountIdentityError();
 return includeInactive||String(rows[0].ACTIVE_FLAG||'').trim()==='Y'?rows[0]:null;
}
