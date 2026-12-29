import {Router} from 'express';
import passport from 'passport';
import {LocalizationService} from '../services/localization.service';
const router=Router();

const handle=(method:(req:any)=>Promise<any>)=>async(req:any,res:any)=>{
  res.set('Cache-Control','private, no-store');
  try{res.json({success:true,data:await method(req)});}catch(e:any){res.status(e.status||503).json({success:false,message:e.status?e.message:'The language service is unavailable. Please retry.'});}
};
// Public endpoint returns shared UI labels only; no company overrides or account details.
router.get('/public-bundle',handle(req=>LocalizationService.publicBundle(req.query.language)));
router.use(passport.authenticate('jwt',{session:false}));
router.get('/bundle',handle(req=>LocalizationService.bundle(req.user,req.query.language)));
router.put('/preference',handle(req=>LocalizationService.preference(req.user,req.body.language)));
router.get('/translations',handle(req=>LocalizationService.list(req.user,req.query)));
router.put('/translations',handle(req=>LocalizationService.save(req.user,req.body)));
router.get('/export',handle(req=>LocalizationService.exportCatalogue(req.user,req.query)));
router.put('/import',handle(req=>LocalizationService.saveMany(req.user,req.body)));
export default router;
