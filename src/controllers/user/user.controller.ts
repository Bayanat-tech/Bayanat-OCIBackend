import {Response} from 'express';
import {RequestWithUser} from '../../interfaces/common.interface';
import {LocalizationService} from '../../services/localization.service';
// Compatibility endpoint: one central source of truth, authenticated self only.
export async function updateLanguagePreference(req:RequestWithUser,res:Response) {
 try {const data=await LocalizationService.preference(req.user as any,req.body.lang_pref);res.json({success:true,message:'Language preference updated.',data});}
 catch(e:any){res.status(e.status||503).json({success:false,message:e.status?e.message:'Unable to save language preference.'});}
}
