import * as express from "express";

import {
  createrolemaster,
  updaterolemaster,
} from "../../controllers/Security/rolemaster_security.controller";

import {
  createflowmaster,
  updateflowmaster,
} from "../../controllers/Security/flowmaster_security.controller";

import { SecmasterController } from "../../controllers/Security/secmaster_security.controller";

import {
  createsecmodulemaster,
  updatesecmodulemaster,
} from "../../controllers/Security/secmodule_security.controller";

import {
  createcompanymaster,
  updatecompanymaster,
} from "../../controllers/Security/company_security.controller";

//-------screnaccess--------------------------------------
import {
  createscreenacess,
  deleteScreenaccess,
  getUserAssignedProjects,
} from "../../controllers/Security/screenacess_security.controller";
//--------Userroleaccess--------------------------------------
import {
  createrollaccess,
  deleterollaccess,
  getUserAssignedRoll,
} from "../../controllers/Security/userrollaccess_security.controller";
import {
  createSecRollAppAccess,
  deleteSecRollAppAccess,
  getOperationalMaster,
  getSecRollAppAccess,
  updateSecRollAppAccess,
} from "../../controllers/Security/accessroll_security.controller";
import {
  createSecRollFunctionAccessUser,
  deleteSecRollFunctionAccessUser,
  getSecRollFunctionAccessUser,
  updateSecRoleFunctionAccessUser,
} from "../../controllers/Security/accessuser_security.controller";

import {
  createusertodivisionaccess,
  deletedivisonaccess,
  getUserAssigneddivision,
} from "../../controllers/Security/usertodivisionaccess_security.controller";

import {
  createreportmaster,
  modifyreportmaster,
  getReportMaster,
} from "../../controllers/Security/reportmaster_security.controller";

import {
  createquerymaster,
  updatequerymaster,
} from "../../controllers/Security/querymaster.controller";
import {
  upsertTenantMapping,
  upsertTenantRegistry,
  upsertTenantUser,
} from "../../controllers/Security/tenantadmin_security.controller";
import {insUpdMsApproverLevels} from "../../controllers/Security/insUpdMsApproverLevels.controller";
import {insSecRoleFunctionAccessUser} from "../../controllers/Security/insSecRoleFunctionAccessUser.controller";

//-------------Accessrolesecroleapp----------------------

const router = express.Router();

router.post("/rolemaster", createrolemaster);
router.put("/rolemaster", updaterolemaster);

router.post("/flowmaster", createflowmaster);
router.put("/flowmaster", updateflowmaster);

router.get("/secmaster/customer-options", SecmasterController.customerOptions);
router.post("/secmaster", SecmasterController.createsecmaster);
router.put("/secmaster", SecmasterController.updatesecmaster);

router.post("/secmoduledata", createsecmodulemaster);
router.put("/secmoduledata", updatesecmodulemaster);

router.post("/seccompany", createcompanymaster);
router.put("/seccompany", updatecompanymaster);

//screenaccess

router.post("/projectaccess", createscreenacess);
router.get("/projectaccess/:user_id", getUserAssignedProjects);
router.post("/projectaccess/delete", deleteScreenaccess);

//userroleaccess
router.post("/userroleaccess", createrollaccess);
router.get("/userroleaccess/:user_id", getUserAssignedRoll);
router.post("/userroleaccess/delete", deleterollaccess);

//Accessrolesecroleapp
router.get("/accessassignrole", getSecRollAppAccess);
router.post("/accessassignrole", createSecRollAppAccess);
router.get("/accessassignrole/:serial_no", getOperationalMaster);
router.post("/accessassignrole/delete", deleteSecRollAppAccess);
router.put("/accessassignrole", updateSecRollAppAccess);

//AccessUserto
router.post('/accessassignuser/freight-tabs',async(req:any,res)=>{
 const {CompanySecurityService}=await import('../../services/Security/companySecurity.service');const {PlatformError}=await import('../../services/Security/platformAdmin.service');
 try{res.json({success:true,data:await CompanySecurityService.freightTabSelection(req.user,req.body)});}catch(e){res.status(e instanceof PlatformError?e.status:500).json({success:false,message:e instanceof PlatformError?e.message:'Unable to load Freight tab access'});}
});
router.post('/accessassignuser/selection',async(req:any,res)=>{
  const {CompanySecurityService}=await import('../../services/Security/companySecurity.service');
  const {PlatformError}=await import('../../services/Security/platformAdmin.service');
  try{res.json({success:true,data:await CompanySecurityService.operationSelection(req.user,req.body)});}
  catch(e){res.status(e instanceof PlatformError?e.status:500).json({success:false,message:e instanceof PlatformError?e.message:'Unable to load selected screen operations'});}
});
router.post('/accessassignuser/bulk',async(req:any,res)=>{
  try {
    const {CompanySecurityService}=await import('../../services/Security/companySecurity.service');
    const {PlatformError}=await import('../../services/Security/platformAdmin.service');
    try{res.json({success:true,data:await CompanySecurityService.bulkUserAccess(req.user,req.body,req.body.remove===true)});}
    catch(e){res.status(e instanceof PlatformError?e.status:500).json({success:false,message:e instanceof PlatformError?e.message:'Unable to save screen assignments. No changes were saved.'});}
  }catch{res.status(500).json({success:false,message:'Unable to verify company permissions'});}
});
router.get("/accessassignuser", getSecRollFunctionAccessUser);
router.post("/accessassignuser", createSecRollFunctionAccessUser);
router.get("/accessassignuser/:serial_no", getOperationalMaster);
router.post("/accessassignuser/delete", deleteSecRollFunctionAccessUser);
router.put("/accessassignuser", updateSecRoleFunctionAccessUser);

//Accessusertodivision
router.post("/userdivisionaccess", createusertodivisionaccess);
router.get("/userdivisionaccess/:user_id", getUserAssigneddivision);
router.post("/userdivisionaccess/delete", deletedivisonaccess);

// MG report
router.get("/reportmaster/:report_no", getReportMaster);
router.post("/reportmaster/create", createreportmaster);
router.patch("/reportmaster/modify", modifyreportmaster);

//DYNAMIC QUERY
router.post("/query_master", createquerymaster);
router.put("/query_master", updatequerymaster);

router.post("/tenant-user", upsertTenantUser);
router.put("/tenant-user", upsertTenantUser);

router.post("/tenant-registry", upsertTenantRegistry);
router.put("/tenant-registry", upsertTenantRegistry);

router.post("/tenant-mapping", upsertTenantMapping);
router.put("/tenant-mapping", upsertTenantMapping);

router.post("/insUpdMsApproverLevels", insUpdMsApproverLevels);
router.post("/insSecRoleFunctionAccessUser", insSecRoleFunctionAccessUser);

export default router;
