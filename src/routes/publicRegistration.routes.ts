import {Router} from 'express';
import {PublicRegistrationService as Registration} from '../services/Security/publicRegistration.service';
import {PlatformError} from '../services/Security/platformAdmin.service';
import {RegistrationFieldError} from '../services/Security/registrationLimits.service';
import {registrationClientIp,registrationConnection} from '../services/Security/registrationConnection.service';

const router=Router();
// Bounded local throttle; deploy behind the existing gateway/WAF for a shared
// IP quota across replicas. Never trust a caller-supplied X-Forwarded-For here.
const attempts=new Map<string,{count:number;until:number}>();
router.use((req,res,next)=>{
  const key=registrationClientIp(req).ip||'unknown',now=Date.now();
  for(const [ip,value] of attempts)if(value.until<now)attempts.delete(ip);
  const current=attempts.get(key)||{count:0,until:now+15*60*1000};
  if(current.count>=30 || (!attempts.has(key)&&attempts.size>=10000)){res.setHeader('Retry-After',String(Math.max(1,Math.ceil((current.until-now)/1000))));res.status(429).json({success:false,message:'Too many registration attempts. Please try again later.'});return;}
  current.count++;attempts.set(key,current);res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');next();
});
router.use((req,res,next)=>{
  if(req.method==='POST'&&(!req.body||typeof req.body!=='object'||Array.isArray(req.body))){res.status(400).json({success:false,message:'Provide valid registration details.'});return;}
  next();
});
const handle=(fn:(req:any)=>Promise<any>)=>async(req:any,res:any)=>{
  try{res.json({success:true,data:await fn(req)});}
  catch(e){
    if(!(e instanceof PlatformError)) {
      const error=e as {code?:string;errorNum?:number;name?:string};
      // Keep credentials, verification tokens and request bodies out of logs.
      console.error('[registration] Operation failed',{path:req.path,code:error?.code,errorNum:error?.errorNum,name:error?.name});
    }
    res.status(e instanceof PlatformError?e.status:503).json({success:false,message:e instanceof PlatformError?e.message:'Registration could not be completed. Please try again or contact Bayanat.',...(e instanceof RegistrationFieldError?{field:e.field}:{})});
  }
};
router.get('/catalog',handle(()=>Registration.catalog()));
router.post('/request',handle(async req=>Registration.request(req.body,await registrationConnection(req))));
router.post('/complete',handle(async req=>Registration.complete(req.body,await registrationConnection(req))));
export default router;
