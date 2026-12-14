// Import required modules and controllers
import * as express from "express";
import passport from "passport";
import { tenantContextMiddleware } from "../middleware/tenantContext.middleware";
import { deleteHrMaster, getHrMaster } from "../controllers/hr.controller";
import hrGmRoutes from "./HR/gmHr.routes";
import employeeHrRoutes from "./HR/employeHr.routes";
import { checkUserAuthorization } from "../middleware/checkUserAthorization";
import { insUpdAccrualAcctSetup } from "../controllers/purchase_sales/insUpdAccrualAcctSetup";
import { saveLeaveSlap } from "../controllers/HR/leaveSlap.controller";
import { insUpdHrSalaryAdvDed } from "../controllers/HR/insUpdHrAdvanceSalaryRecovery";
import { getHrReport } from "../controllers/HR/Hr-Reports/hr_reports";
import { upsertHrEmpLeaveEntitle } from "../controllers/HR/controller_leave_entitlement";
import { getEmployeeMasterPrint } from "../controllers/HR/Hr-Reports/employeeMasterReport";
import { getMobileLeaveBucket, getLeaveWorkflowIdentity } from "../controllers/HR/mobileLeave.controller";
import { getLeaveWorkflowTargets, getLeaveWorkflowRequest, saveLeaveWorkflowAction } from "../controllers/HR/leaveWorkflowAction.controller";
import { getHrMasterReportHtml } from "../controllers/HR/Hr-Reports/Hrmasterreport";
import { getGradeMasterReportHtml } from "../controllers/HR/Hr-Reports/Grademasterreport";
import { leaveRequestFlow } from "../controllers/HR/leave_request_flow";
import {updateConsolidateCancelFlag} from "../controllers/HR/updConsolidateCancelFlag.hr.controller"
import { hrRequestFlow } from "../controllers/HR/hr_request_flow";
import { generateAbsentMemoDaily } from "../controllers/HR/absentmemo";
import { insUpdAbsentMemo } from "../controllers/HR/insUpdAbsentMemo";
import { insUpdLeaveEntitlement } from "../controllers/HR/insUpdLeaveEntitlement";
import multer from "multer";
import {
  uploadEmployeeDocument,
  getEmployeeDocuments,
  updateEmployeeDocument,
  deleteEmployeeDocument,
} from "../controllers/HR/emp_document_hr.controller";
// Initialize the Express router
const router = express.Router();

console.log("HR Routes Loaded");

// ---- Employee documents (visa, civil id, PAN, aadhaar, ...) ----
const empDocAuth = [passport.authenticate("jwt", { session: false }), tenantContextMiddleware, checkUserAuthorization];

const empDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
}).single("file");

// Turns multer errors (e.g. file too large) into a clean 400 instead of a 500
const handleEmpDocUpload = (req: any, res: any, next: any) =>
  empDocUpload(req, res, (err: any) => {
    if (!err) return next();
    const message = err.code === "LIMIT_FILE_SIZE" ? "Select a PDF, PNG or JPEG document up to 5 MB." : "Invalid file upload.";
    return res.status(400).json({ success: false, message });
  });

router.post("/employee-document", ...empDocAuth, handleEmpDocUpload, uploadEmployeeDocument);        // /api/hr/employee-document
router.get("/employee-document", ...empDocAuth, getEmployeeDocuments);                               // ?employeeId=10001&docType=VISA
router.put("/employee-document/:documentId", ...empDocAuth, handleEmpDocUpload, updateEmployeeDocument);
router.delete("/employee-document/:documentId", ...empDocAuth, deleteEmployeeDocument);

const workflowAuth = [passport.authenticate('jwt', { session: false }), tenantContextMiddleware, checkUserAuthorization];
router.post('/workflow/leaveRequestFlow', ...workflowAuth, leaveRequestFlow); // /api/hr/workflow/leaveRequestFlow
router.post('/workflow/hrRequestFlow', ...workflowAuth, hrRequestFlow); // /api/hr/workflow/leaveRequestFlow/:requestNumber
router.get('/workflow/identity', ...workflowAuth, getLeaveWorkflowIdentity);
router.get('/workflow/leave/request/:requestNumber', ...workflowAuth, getLeaveWorkflowRequest);
router.get('/workflow/leave/:requestNumber/targets', ...workflowAuth, getLeaveWorkflowTargets);
router.post('/workflow/leave/:requestNumber/action', ...workflowAuth, saveLeaveWorkflowAction);
router.get('/workflow/leave/:bucket', ...workflowAuth, getMobileLeaveBucket);

router.get('/mobile/leave/:bucket',
  passport.authenticate('jwt', { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  getMobileLeaveBucket,
);

router.put("/consolidate/cancel",
    passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
   updateConsolidateCancelFlag);

// Define a common GET API endpoint to retrieve HR master data based on the master name
router.get(
  "/:masters",
  // Authenticate the request using JWT and disable session
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  getHrMaster
);

// Define a route for GM HR-related endpoints
router.use(
  "/gm",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  hrGmRoutes
);

// Define a route for employee HR-related endpoints
router.use(
  "/employee",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  employeeHrRoutes
);


router.get(
  "/reports/grade_master",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  getGradeMasterReportHtml
);

router.get(
  "/reports/:master",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  getHrMasterReportHtml
);




// Define a DELETE API endpoint to delete HR master data
router.delete(
  "/leavetype/delete",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  // Call the deleteHrMaster controller function to handle the request
  deleteHrMaster
);

// Accrual Account Setup — must be registered before the "/:master" catch-all
// below, otherwise Express matches that generic route first and this never
// gets hit.
router.post(
  "/insUpdAccrualAcctSetup",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  insUpdAccrualAcctSetup
);

router.post(
  "/insUpdAbsentMemo",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  insUpdAbsentMemo
);

router.post(
  "/insUpdLeaveEntitlement",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  insUpdLeaveEntitlement
);

// Define a POST API endpoint to create HR master data
router.post(
  "/:master",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  deleteHrMaster
);

router.post(
  "/leaveslap/save",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  saveLeaveSlap
);

router.post(
  "/advancesalaryrecovery/insUpd",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  insUpdHrSalaryAdvDed
)

router.all("/reports/:type/:report",
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  getHrReport);

router.post("/leave-entitlement/save", upsertHrEmpLeaveEntitle);
router.post(
  "/hr-reports/employee-master/print/:type", 
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization,
  getEmployeeMasterPrint
);

router.post("/absentmemo", passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  checkUserAuthorization, generateAbsentMemoDaily);

// Export the router as the default module
export default router;
