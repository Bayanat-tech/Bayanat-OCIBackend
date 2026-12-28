import {Router} from 'express';
import passport from 'passport';
import {LocalizationService} from '../services/localization.service';
const router=Router();
router.use(passport.authenticate('jwt',{session:false}));
const handle=(method:(req:any)=>Promise<any>)=>async(req:any,res:any)=>{
  res.set('Cache-Control','private, no-store');
  try{res.json({success:true,data:await method(req)});}catch(e:any){res.status(e.status||503).json({success:false,message:e.status?e.message:'The language service is unavailable. Please retry.'});}
};
router.get('/bundle',handle(req=>LocalizationService.bundle(req.user,req.query.language)));
router.put('/preference',handle(req=>LocalizationService.preference(req.user,req.body.language)));
router.get('/translations',handle(req=>LocalizationService.list(req.user,req.query)));
router.put('/translations',handle(req=>LocalizationService.save(req.user,req.body)));
export default router;
