import { Router } from "express";
import passport from "passport";
import { tenantContextMiddleware } from "../../middleware/tenantContext.middleware";
import { tenantMiddleware } from "../../middleware/tenant.middleware";
import {
  getDrivers,
  saveDriver,
  deleteDriver,
  getVehicles,
  saveVehicle,
  deleteVehicle,
  getVehicleTypes,
  saveVehicleType,
  deleteVehicleType,
  getLocations,
  savePoint,
  deletePoint,
  getTransporters,
  getTrailers,
  getCustomers,
  getJobs,
  getRequests,
  saveRequest,
  deleteRequest,
  getTripTickets,
  getTripTicketById,
  saveTripTicket,
  confirmTripTicket,
  cancelTripTicket,
  getFuelFilling,
  saveFuelFilling,
  deleteFuelFilling,
  getMaintenance,
  saveMaintenance,
  deleteMaintenance,
  getAccidentsFines,
  saveAccidentFine,
  deleteAccidentFine,
  getTMSDashboardStats,
  getTMSReport,
  getFuelTypes,
  saveFuelType,
  deleteFuelType,
  getRoutes,
  saveRoute,
  deleteRoute,
  getPolicyTypes,
  savePolicyType,
  deletePolicyType,
  getFineTypes,
  saveFineType,
  deleteFineType,
  getActivities,
  getAssets,
  registerVehicleAsset
} from "../../controllers/tms/tms.controller";

const router = Router();

// Middleware chain
const authChain = [
  passport.authenticate("jwt", { session: false }),
  tenantContextMiddleware,
  tenantMiddleware
];

// Dashboard
router.get("/dashboard/stats", ...authChain, getTMSDashboardStats);

// Drivers
router.get("/drivers", ...authChain, getDrivers);
router.post("/drivers", ...authChain, saveDriver);
router.delete("/drivers/:emp_id", ...authChain, deleteDriver);

// Vehicles & Lookups
router.get("/vehicles", ...authChain, getVehicles);
router.post("/vehicles", ...authChain, saveVehicle);
router.delete("/vehicles/:vehicle_no", ...authChain, deleteVehicle);
router.post("/vehicles/:vehicle_no/register-asset", ...authChain, registerVehicleAsset);
router.get("/vehicle-types", ...authChain, getVehicleTypes);
router.post("/vehicle-types", ...authChain, saveVehicleType);
router.delete("/vehicle-types/:vtype_code", ...authChain, deleteVehicleType);
router.get("/locations", ...authChain, getLocations);
router.post("/locations", ...authChain, savePoint);
router.delete("/locations/:point_code", ...authChain, deletePoint);

// PowerBuilder Masters
router.get("/fuel-types", ...authChain, getFuelTypes);
router.post("/fuel-types", ...authChain, saveFuelType);
router.delete("/fuel-types/:code", ...authChain, deleteFuelType);

router.get("/routes", ...authChain, getRoutes);
router.post("/routes", ...authChain, saveRoute);
router.delete("/routes/:route_no/:seq_no", ...authChain, deleteRoute);

router.get("/policy-types", ...authChain, getPolicyTypes);
router.post("/policy-types", ...authChain, savePolicyType);
router.delete("/policy-types/:code", ...authChain, deletePolicyType);

router.get("/fine-types", ...authChain, getFineTypes);
router.post("/fine-types", ...authChain, saveFineType);
router.delete("/fine-types/:code", ...authChain, deleteFineType);

router.get("/activities", ...authChain, getActivities);
router.get("/assets", ...authChain, getAssets);
router.get("/transporters", ...authChain, getTransporters);
router.get("/trailers", ...authChain, getTrailers);
router.get("/customers", ...authChain, getCustomers);
router.get("/jobs", ...authChain, getJobs);

// Transport Requests
router.get("/requests", ...authChain, getRequests);
router.post("/requests", ...authChain, saveRequest);
router.delete("/requests/:doc_no", ...authChain, deleteRequest);

// Trip Tickets
router.get("/trip-tickets", ...authChain, getTripTickets);
router.get("/trip-tickets/:doc_no", ...authChain, getTripTicketById);
router.post("/trip-tickets", ...authChain, saveTripTicket);
router.put("/trip-tickets/:doc_no/confirm", ...authChain, confirmTripTicket);
router.put("/trip-tickets/:doc_no/cancel", ...authChain, cancelTripTicket);

// Fuel Filling
router.get("/fuel-filling", ...authChain, getFuelFilling);
router.post("/fuel-filling", ...authChain, saveFuelFilling);
router.delete("/fuel-filling/:doc_no", ...authChain, deleteFuelFilling);

// Maintenance
router.get("/maintenance", ...authChain, getMaintenance);
router.post("/maintenance", ...authChain, saveMaintenance);
router.delete("/maintenance/:doc_no", ...authChain, deleteMaintenance);

// Accidents & Fines
router.get("/accidents-fines", ...authChain, getAccidentsFines);
router.post("/accidents-fines", ...authChain, saveAccidentFine);
router.delete("/accidents-fines/:doc_no", ...authChain, deleteAccidentFine);

// Reports
router.get("/reports/:reportType", ...authChain, getTMSReport);

export default router;
