/**
 * @fileoverview Inbound WMS Routes - Handles all inbound warehouse management system routes
 * @requires express
 * @requires passport
 */

import * as express from "express";
import { getFinanceGstSetup, getFinanceGstDocument, getFinanceGstRegister } from '../../../controllers/finance/accounts/transactions/financeGst.controller';
import passport from "passport";
// Update the import path if the middleware is located elsewhere, for example:
import { tenantMiddleware } from "../../../middleware/tenant.middleware";
import { tenantContextMiddleware } from "../../../middleware/tenantContext.middleware";
import { insUpdTrAcJVBulk } from "../../../controllers/finance/accounts/transactions/insUpdTrAcJVBulk";
import { procBulkAccountEntry } from "../../../controllers/finance/accounts/transactions/procBulkAccountEntry";
import {
  exportFinanceDocumentReportExcel,
  getFinanceDocumentReportHtml
} from "../../../controllers/finance/accounts/transactions/financeDocumentReport.controller";
import { exportBalanceSheetReportExcel, getBalanceSheetReportHtml, getBalanceSheetReportPdf } from "../../../controllers/finance/accounts/accounts-report/getBalanceSheetReport";
import {
  getChequeDetail,
  getChequePaymentDetail,
  getChequePaymentHeader,
  getChildTableName,
  getCompanyInfo,
  getCompanyFinanceSetup,
  saveCompanyFinanceSetup,
  saveFyPeriod,
  initializeCompanyFinance,
  initializeCompanyGeneralMastersHandler,
  getDefaultTransactionDetails,
  getPurchaseHeader,
  getTransactionChildren,
  createBulkTransactionDocument,
  createChequePaymentDocument,
  createChequePaymentStoreProcess,
  updateChequePaymentDocument,
  updatePurchaseDocument,
  cancelDocument,
  deleteDocument,
  deleteDetailItem,
  deleteChildrenItem,
  createPurchaseDocument,
  createLPODocument,
  createSalesDocument,
  getInvoiceOutstandingBalances,
  getDocAccounts,
  getAccountLiveBalance,
  getLpoDoc,
  getLPOHeader,
  getLPOPrint,
  getLpoDetail,
  updateLPODocument,
  cancelLPODocument
} from "../../../controllers/finance/accounts/transactions/transactionFinance.controller";
import { exportAcTrialBalanceReportExcel, exportTrialBalanceReportExcel, getAcTrialBalanceReportHtml, getTrialBalanceReportHtml } from "../../../controllers/finance/accounts/transactions/trailBalanceReport";
import { getChequeMonitoringReport } from "../../../controllers/finance/accounts/accounts-report/AccontReportCheque";
import { getLedgerWithDetailsReport } from "../../../controllers/finance/accounts/accounts-report/ledgerwithdetailsreport";
import { getLedgerWithOppositeEntryReport } from "../../../controllers/finance/accounts/accounts-report/ledgerwithoppositeentryreport";
import { getSummaryDumpReport } from "../../../controllers/finance/accounts/accounts-report/summarydumpreport";
import { getBalanceSheetDrilldownAc, getBalanceSheetDrilldownAcExcel, getBalanceSheetDrilldownDetail, getBalanceSheetDrilldownDetailExcel } from "../../../controllers/finance/accounts/accounts-report/balanceSheetDrilldown.controller";

import { getDetailDumpReport } from "../../../controllers/finance/accounts/accounts-report/detaildumpreport";
import { getAccountPayeeWiseReport } from "../../../controllers/finance/accounts/accounts-report/accountpayeewisereport";
import { getChequeDateWiseReport } from "../../../controllers/finance/accounts/accounts-report/chequedatewisereport";
import {
  getSalesRegisterReport,
  exportSalesRegisterExcel,
  getPurchaseRegisterReport,
  exportPurchaseRegisterExcel,
  getDebitNoteRegisterReport,
  exportDebitNoteRegisterExcel,
  getCreditNoteRegisterReport,
  exportCreditNoteRegisterExcel,
  getDayBookReport,
  exportDayBookExcel,
  getTransactionListingReport,
  exportTransactionListingExcel,
  getLedgerBasicReport,
  exportLedgerBasicExcel,
} from "../../../controllers/finance/accounts/accounts-report/accountTransactionReports.controller";
// import { getProfitLossReport } from "../../../controllers/finance/accounts/accounts-report/ProfitLossReport";
// Initialize Express router
import { InvdatewiseDetail } from "../../../controllers/finance/accounts/accounts-report/InvdatewiseDetail";
import { InvdatewiseSummary } from "../../../controllers/finance/accounts/accounts-report/Invdatewisesummary";
import { DuedatewiseDetail } from "../../../controllers/finance/accounts/accounts-report/Duedatewisedetail";
import { DuedatewiseSummary } from "../../../controllers/finance/accounts/accounts-report/Duedatewisesummary";
import { OutstandingList } from "../../../controllers/finance/accounts/accounts-report/Outstandinglist";
import { AcStatementReport } from "../../../controllers/finance/accounts/accounts-report/AC_StatementReport";
import { OutstandingDetailReport } from "../../../controllers/finance/accounts/accounts-report/OutstandingDetailReport";
import { OutstandingSummaryReport } from "../../../controllers/finance/accounts/accounts-report/OutstandingSummaryReport";
import { getTaxInvoiceSummaryReport } from "../../../controllers/finance/accounts/accounts-report/tax-report/taxoutsummaryledger";
import { getTransactionProductReport } from "../../wms/reports/TransactionProductReport";
import { getJobListingReport } from "../../../controllers/wms/reports/stockCriteria/joblistingreport";
import { exportJobListingExcel } from "../../../controllers/wms/reports/stockCriteria/joblistingexcel";
import { getDnSummaryReportExcel, getDnSummaryReportHtml } from "../../../controllers/wms/reports/Dnsummaryreport";
import { getDrilldownAc, getDrilldownAcExcel, getDrilldownDetail, getDrilldownDetailExcel, getDrilldownL2, getDrilldownL2Excel, getDrilldownL3, getDrilldownL3Excel, getDrilldownL4, getDrilldownL4Excel } from "../../../controllers/finance/accounts/transactions/trailBalanceSubLevel";
import { getProfitLossReportExcel, getProfitLossReportHtml } from "../../../controllers/finance/accounts/accounts-report/Profitlossreport";
import { getPnlDrilldownL2, getPnlDrilldownL2Excel, getPnlDrilldownL3, getPnlDrilldownL3Excel } from "../../../controllers/finance/accounts/accounts-report/ProfitlossSublevel";
import { exportTaxInvoiceExcel } from "../../../controllers/finance/accounts/accounts-report/tax-report/taxoutledgerexcel";
import { exportTaxInvoiceSummaryExcel } from "../../../controllers/finance/accounts/accounts-report/tax-report/taxoutsummaryledgerexcel";
import { exportChequeDateWiseExcel } from "../../../controllers/finance/accounts/accounts-report/chequedatewiseexcel";
import { exportAccountPayeeWiseExcel } from "../../../controllers/finance/accounts/accounts-report/aaccountpayeewiseexcel";
import { getTaxInvoiceReport } from "../../../controllers/finance/accounts/accounts-report/tax-report/taxoutledger";
import { exportTransactionProductExcel } from "../../wms/reports/TransactionProductExcel";
import { exportDueDetailExcel, exportDueSummaryExcel, exportInvDetailExcel, exportInvSummaryExcel, exportOutstandingListExcel } from "../../../controllers/finance/accounts/accounts-report/PeriodwiseExcel";
import { exportAcStatementExcel } from "../../../controllers/finance/accounts/accounts-report/Acstatementexcel";
import { exportOutstandingDetailExcel, exportOutstandingSummaryExcel } from "../../../controllers/finance/accounts/accounts-report/Outstandingexcel";
import { exportLedgerWithDetailsExcel } from "../../../controllers/finance/accounts/accounts-report/ledgerwithdetailsexcels";
import { getTransactionWithoutTransfersReport } from "../../wms/reports/Transactionwithouttransfersreport";
import { exportTransactionWithoutTransfersExcel } from "../../wms/reports/WithoutTrasactionExcel";
import { getGrnSummaryReportExcel, getGrnSummaryReportHtml } from "../../../controllers/wms/reports/GrnSummaryreport.controller";
import { CapexApprovalReport } from "../../../controllers/ALMS/CapexApprovalReport";
import { exportCapexApprovalExcel } from "../../../controllers/ALMS/Capexapprovalexcel";
import { PRPurchaseReport } from "../../../controllers/ALMS/Prpurchasereport";
import { getPLSummaryReportExcel, getPLSummaryReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/Plsummaryreportpage.controller";
import { exportPRRegisterReportExcel, getPRRegisterReportHtml } from "../../../controllers/ALMS/PrRegisterReport";
import { getPoOrderRegisterReportExcel, getPoOrderRegisterReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PoOrderRegisterReport";

// import { getPurchaseOrderReportExcel, getPurchaseOrderReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseOrderReport";

import { getPurchaseOrderReportCopyExcel, getPurchaseOrderReportCopyHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseOrderReportCopy";




import { getSalesOrderReportExcel, getSalesOrderReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/SalesOrderReport";
import { getPrRegisterOldDetailReportExcel, getPrRegisterOldDetailReportHtml, getPrRegisterOldSummaryReportExcel, getPrRegisterOldSummaryReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PR_RegisterOld_report";
import { getPurchaseInvoiceAccountDetailsReportExcel, getPurchaseInvoiceAccountDetailsReportHtml, getPurchaseInvoiceReportExcel, getPurchaseInvoiceReportHtml, getPurchaseInvoiceTaxReportExcel, getPurchaseInvoiceTaxReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseInvoicereports";
//import { getPrRegisterOldSummaryReportExcel, getPrRegisterOldSummaryReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PR_RegisteOld_Summary";
//import { getPrRegisterOldDetailReportExcel, getPrRegisterOldDetailReportExcel } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PR_RegisterOld_Details";
//import { getPrRegisterOldDetailReportExcel, getPrRegisterOldDetailReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PR_RegisterOld_Details";
// import { getGrnPrintReport, getGrnPrintReportExcel } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/getGrnPrintReport";
import { getSalesAccountDetailsReportExcel, getSalesAccountDetailsReportHtml, getSalesInvoiceReportExcel, getSalesInvoiceReportHtml, getSalesInvoiceTaxReportExcel, getSalesInvoiceTaxReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/SalesInvoiceReports";
import { getPurchaseQuotationCompareReportExcel, getPurchaseQuotationCompareReportHtml, getPurchaseQuotationReportExcel, getPurchaseQuotationReportHtml, getPurchaseQuotationWithRatesReportExcel, getPurchaseQuotationWithRatesReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseQuotationReports";
import { exportVisaExpiryReportExcel, getVisaExpiryReport } from "../../../controllers/HR/Hr-Reports/Visaexpiryreport";
import { getGrnPrintReport, getGrnPrintReportExcel } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseGRNReport";
import { getSalesDNReportExcel, getSalesDNReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/SalesDNReport";
import { getStockSummaryReportExcel, getStockSummaryReportHtml, getStockTransactionReportExcel, getStockTransactionReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/StockReportPS";
import { exportEmployeeAssessmentReportExcel, getEmployeeAssessmentReport } from "../../../controllers/HR/Hr-Reports/Employeeassessmentreport";
import { exportEmployeeTicketEligibilityReportExcel, getEmployeeTicketEligibilityReport } from "../../../controllers/HR/Hr-Reports/Employeeticketeligibility";
import { exportEmployeeAddressListRepotExcel, getEmployeeAddressListReport } from "../../../controllers/HR/Hr-Reports/Employeeaddresslist";
import { exportVacationSeparationReportExcel, getVacationSeparationReport } from "../../../controllers/HR/Hr-Reports/Vacationseparationreport";
import { exportMonthlySalarySummaryReportExcel, getMonthlySalarySummaryReport } from "../../../controllers/HR/Hr-Reports/Monthlysalarysummary";
import { exportEmployeeSalaryNotProcessedReportExcel, getEmployeeSalaryNotProcessedReport } from "../../../controllers/HR/Hr-Reports/Employeesalarynotprocessed";
import { exportYearlyLeaveBalanceReportExcel, getYearlyLeaveBalanceReport } from "../../../controllers/HR/Hr-Reports/Yearlyleavebalance";
import { exportLeaveResumptionReportExcel, getLeaveResumptionReport } from "../../../controllers/HR/Hr-Reports/leaveResumptionReport";
import { getPrRegisterDetailReportExcel, getPrRegisterDetailReportHtml, getPrRegisterSummaryReportExcel, getPrRegisterSummaryReportHtml } from "../../../controllers/ALMS/PurchaseRequestReports";
import { getPrRegisterFormReportExcel, getPrRegisterFormReportHtml } from "../../../controllers/ALMS/PRFormReport";
import { getCreditRequestHistoryApi, getCreditRequestReportExcel, getCreditRequestReportHtml } from "../../../controllers/ALMS/Creditrequestreports";
import { getCRListingReportExcel, getCRListingReportHtml } from "../../../controllers/ALMS/CRListingReport";
import { getPurchaseQuotationRegisterReportExcel, getPurchaseQuotationRegisterReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseQuotationListing";
import { getPurchaseInvoiceListingReportExcel, getPurchaseInvoiceListingReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseInvoiceListingReport";
import { getPurchaseGrnListingReportExcel,  } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseGRNListingreport";
import { getPurchaseGrnListingReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseGRNListingreport";
import { getSalesDnListingReportExcel, getSalesDnListingReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/SalesDNListing";
import { getSalesOrderListingReportExcel } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/SalesOrderListingReport";
import { getSalesOrderListingReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/SalesOrderListingReport";
import { getPurchaseOrderReportExcel, getPurchaseOrderReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/PurchaseOrderReport";
import { getApplicantInfoReport } from "../../../controllers/HR/Hr-Reports/applicantInfoReport";
import { getPurchaseReturnReportExcel, getPurchaseReturnReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/purchase_return_report";
import { getSalesReturnReportExcel, getSalesReturnReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/sales_return_report";
import { getInterviewEvalReport } from "../../../controllers/HR/Hr-Reports/interviewEvalReport";
import { getJoiningReport } from "../../../controllers/HR/Hr-Reports/joiningReport";
import { getManpowerRequisitionReport } from "../../../controllers/HR/Hr-Reports/manpowerRequisitionReport";
import { getConfReviewReport } from "../../../controllers/HR/Hr-Reports/confReviewReport";
import { getPurchaseReturnListingReportExcel, getPurchaseReturnListingReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/purchase_return_listing_report";
import { getSalesReturnListingReportExcel, getSalesReturnListingReportHtml } from "../../../interfaces/Purchaseflow_Al/Purchase_sale_Reports/sales_return_listing_report";
import { getFuelUsageReportExcel, getFuelUsageReportHtml } from "../../../interfaces/tms/tms_reports/FuelUsageReport";




const router = express.Router();

// Apply tenant middleware to ensure database switching
router.use(tenantMiddleware);
router.use(tenantContextMiddleware);



router.post("/insUpdTrAcJVBulk", insUpdTrAcJVBulk );
router.post("/account-entry/bulk", procBulkAccountEntry);
router.get('/gst/setup', getFinanceGstSetup);
router.get('/gst/document', getFinanceGstDocument);
router.post('/reports/gst-register/:format', getFinanceGstRegister);
router.get("/report/:doc_type/:doc_no", getFinanceDocumentReportHtml);
router.get("/report/:doc_type/:doc_no/excel", exportFinanceDocumentReportExcel);

router.post("/report/trialbalance/html/ac",getAcTrialBalanceReportHtml);
router.post("/report/trialbalance/excel/ac",exportAcTrialBalanceReportExcel);
router.post("/report/trialbalance/html/:level", getTrialBalanceReportHtml);
router.post("/report/trialbalance/excel/:level", exportTrialBalanceReportExcel); 

router.post("/report/trialbalance/drilldown/l2",     getDrilldownL2);
router.post("/report/trialbalance/drilldown/l3",     getDrilldownL3);
router.post("/report/trialbalance/drilldown/l4",     getDrilldownL4);
router.post("/report/trialbalance/drilldown/ac",     getDrilldownAc);
router.post("/report/trialbalance/drilldown/detail", getDrilldownDetail);
router.post("/report/trialbalance/drilldown/l2/excel",     getDrilldownL2Excel);
router.post("/report/trialbalance/drilldown/l3/excel",     getDrilldownL3Excel);
router.post("/report/trialbalance/drilldown/l4/excel",     getDrilldownL4Excel);
router.post("/report/trialbalance/drilldown/ac/excel",     getDrilldownAcExcel);
router.post("/report/trialbalance/drilldown/detail/excel", getDrilldownDetailExcel);

router.post('/reports/cheque-monitoring/html', getChequeMonitoringReport);
router.post('/reports/ledger-with-details/html', getLedgerWithDetailsReport);
router.post('/reports/ledger-with-details/excel', exportLedgerWithDetailsExcel);
router.post('/reports/ledger-opposite-entry/html', getLedgerWithOppositeEntryReport);
router.post('/reports/balance-sheet/html', getBalanceSheetReportHtml);
router.post('/reports/balance-sheet/pdf', getBalanceSheetReportPdf);
router.post('/reports/getBalanceSheetReport/html', getBalanceSheetReportHtml);
router.post('/reports/getBalanceSheetReport/pdf', getBalanceSheetReportPdf);
router.post('/reports/getBalanceSheetReport/excel', exportBalanceSheetReportExcel);
router.post('/report/balancesheet/html', getBalanceSheetReportHtml);
router.post('/report/balancesheet/pdf', getBalanceSheetReportPdf);
router.post('/report/balancesheet/excel', exportBalanceSheetReportExcel);
router.post('/report/balancesheet/drilldown/ac', getBalanceSheetDrilldownAc);
router.post('/report/balancesheet/drilldown/ac/excel', getBalanceSheetDrilldownAcExcel);
router.post('/report/balancesheet/drilldown/detail', getBalanceSheetDrilldownDetail);
router.post('/report/balancesheet/drilldown/detail/excel', getBalanceSheetDrilldownDetailExcel);




router.post('/reports/summary-dump/html', getSummaryDumpReport);
router.post('/reports/detail-dump/html', getDetailDumpReport);
router.post('/reports/account-payee-wise/html', getAccountPayeeWiseReport);
router.post('/reports/cheque-date-wise/html', getChequeDateWiseReport);

// ── Accounts Transaction Reports (Sales Register, Purchase Register, Day Book, Transaction Listing, Ledger Basic) ──
router.post('/reports/sales-register/html', getSalesRegisterReport);
router.post('/reports/sales-register/excel', exportSalesRegisterExcel);

router.post('/reports/purchase-register/html', getPurchaseRegisterReport);
router.post('/reports/purchase-register/excel', exportPurchaseRegisterExcel);

router.post('/reports/debit-note-register/html', getDebitNoteRegisterReport);
router.post('/reports/debit-note-register/excel', exportDebitNoteRegisterExcel);

router.post('/reports/credit-note-register/html', getCreditNoteRegisterReport);
router.post('/reports/credit-note-register/excel', exportCreditNoteRegisterExcel);

router.post('/reports/day-book/html', getDayBookReport);
router.post('/reports/day-book/excel', exportDayBookExcel);

router.post('/reports/transaction-listing/html', getTransactionListingReport);
router.post('/reports/transaction-listing/excel', exportTransactionListingExcel);

router.post('/reports/ledger-basic/html', getLedgerBasicReport);
router.post('/reports/ledger-basic/excel', exportLedgerBasicExcel);


// ── Profit & Loss ─────────────────────────────────────────────────────────────
router.post("/reports/profitloss/html",  getProfitLossReportHtml);
router.post("/reports/profitloss/excel", getProfitLossReportExcel);  
 
// P&L drilldowns (own endpoints — separate from Trial Balance drilldowns)
router.post("/reports/profitloss/drilldown/l2",         getPnlDrilldownL2);
router.post("/reports/profitloss/drilldown/l2/excel",   getPnlDrilldownL2Excel);
router.post("/reports/profitloss/drilldown/l3",         getPnlDrilldownL3);
router.post("/reports/profitloss/drilldown/l3/excel",   getPnlDrilldownL3Excel);
 
router.post('/reports/account-payee-wise/excel', exportAccountPayeeWiseExcel);
router.post('/reports/cheque-date-wise/html', getChequeDateWiseReport);
router.post('/reports/cheque-date-wise/excel', exportChequeDateWiseExcel);

router.post('/reports/getProfitLossReport/html', getProfitLossReportHtml);
router.post('/reports/getProfitLossReport/excel', getProfitLossReportExcel);



//--------PL(PROFIT AND LOSS) ANALYSIS REPORTS ROUTES------
router.post('/reports/getPLSummaryReport/html', getPLSummaryReportHtml);
router.post('/reports/getPLSummaryReport/excel', getPLSummaryReportExcel);





// Purchase GRN Print Report Routes
router.post('/reports/getPurchaseGrnListingReport/html', getPurchaseGrnListingReportHtml);
router.post('/reports/getPurchaseGrnListingReport/excel', getPurchaseGrnListingReportExcel);

// -----PO and Sales Order Register Report Routes------
router.post('/reports/PoOrderRegisterReport/html', getPoOrderRegisterReportHtml);
router.post('/reports/PoOrderRegisterReport/excel', getPoOrderRegisterReportExcel);

router.post('/reports/PurchaseOrderReport/html', getPurchaseOrderReportHtml);
router.post('/reports/PurchaseOrderReport/excel', getPurchaseOrderReportExcel);

router.post('/reports/PurchaseOrderReportCopy/html', getPurchaseOrderReportCopyHtml);
router.post('/reports/PurchaseOrderReportCopy/excel', getPurchaseOrderReportCopyExcel);


router.post('/reports/PR_RegisterOld_Summary/html', getPrRegisterOldSummaryReportHtml);
router.post('/reports/PR_RegisterOld_Summary/excel', getPrRegisterOldSummaryReportExcel);


router.post('/reports/PR_RegisterOld_Details/html', getPrRegisterOldDetailReportHtml);
router.post('/reports/PR_RegisterOld_Details/excel', getPrRegisterOldDetailReportExcel);


//Purchase Request Register Summary and Details Report Routes
router.post('/reports/PR_Register_Summary/html', getPrRegisterSummaryReportHtml);
router.post('/reports/PR_Register_Summary/excel', getPrRegisterSummaryReportExcel);

router.post('/reports/PR_Register_Details/html', getPrRegisterDetailReportHtml);
router.post('/reports/PR_Register_Details/excel', getPrRegisterDetailReportExcel);

//Purchase request form Report Routes
router.post('/reports/PR_FormReport/html', getPrRegisterFormReportHtml);
router.post('/reports/PR_FormReport/excel', getPrRegisterFormReportExcel);


//Credit Request Report Routes
router.post('/reports/CreditRequestReport/html', getCreditRequestReportHtml);
  router.post('/reports/CreditRequestReport/excel', getCreditRequestReportExcel);  

  // Credit Request Listing Report Routes
router.post('/reports/CRListingReport/html', getCRListingReportHtml);
  router.post('/reports/CRListingReport/excel', getCRListingReportExcel);  

  router.post("/reports/CreditRequestHistory",getCreditRequestHistoryApi);




// Purchase Sales Stock Summary/Transaction Report Routes

router.post('/reports/PSStockSummary/html', getStockSummaryReportHtml);
router.post('/reports/PSStockSummary/excel', getStockSummaryReportExcel);



router.post('/reports/PSStockTransaction/html', getStockTransactionReportHtml);
router.post('/reports/PSStockTransaction/excel', getStockTransactionReportExcel);

// ---------------Purchase Invoice 3 reports Routes----------------------


router.post('/reports/PurchaseInvoice/html', getPurchaseInvoiceReportHtml);
router.post('/reports/PurchaseInvoiceTax/html', getPurchaseInvoiceTaxReportHtml);
router.post('/reports/PurchaseInvoiceAccountDetails/html', getPurchaseInvoiceAccountDetailsReportHtml);

router.post('/reports/PurchaseInvoice/excel', getPurchaseInvoiceReportExcel);
router.post('/reports/PurchaseInvoiceTax/excel', getPurchaseInvoiceTaxReportExcel);
router.post('/reports/PurchaseInvoiceAccountDetails/excel', getPurchaseInvoiceAccountDetailsReportExcel);

//purchase Quotation report routes

router.post('/reports/PurchaseQuotation/html', getPurchaseQuotationReportHtml);
router.post('/reports/PurchaseQuotation/excel', getPurchaseQuotationReportExcel);

router.post('/reports/PurchaseQuotationWithRates/html',getPurchaseQuotationWithRatesReportHtml);
router.post('/reports/PurchaseQuotationWithRates/excel',getPurchaseQuotationWithRatesReportExcel);

router.post('/reports/PurchaseQuotationCompare/html',getPurchaseQuotationCompareReportHtml);
router.post('/reports/PurchaseQuotationCompare/excel',getPurchaseQuotationCompareReportExcel);

//PQ Listing
router.post('/reports/PurchaseQuotationRegister/html',getPurchaseQuotationRegisterReportHtml);
router.post('/reports/PurchaseQuotationRegister/excel',getPurchaseQuotationRegisterReportExcel);



// Purchase Invoice Listing Report Routes
router.post('/reports/PurchaseInvoiceListingReport/html',getPurchaseInvoiceListingReportHtml);
router.post('/reports/PurchaseInvoiceListingReport/excel',getPurchaseInvoiceListingReportExcel);



// sales invoice report routes-------
router.post('/reports/SalesInvoiceReport/html', getSalesInvoiceReportHtml);
router.post('/reports/SalesInvoiceReport/excel', getSalesInvoiceReportExcel);

router.post('/reports/SalesInvoiceTaxReport/Html',getSalesInvoiceTaxReportHtml);
router.post('/reports/SalesInvoiceTaxReport/excel',getSalesInvoiceTaxReportExcel);

router.post('/reports/SalesAccountDetailsReport/html',getSalesAccountDetailsReportHtml);
router.post('/reports/SalesAccountDetailsReport/excel',getSalesAccountDetailsReportExcel);

// Sales DN report routes

router.post('/reports/SalesDNListingReport/html', getSalesDnListingReportHtml);
router.post('/reports/SalesDNListingReport/excel', getSalesDnListingReportExcel);


// sales order report routes

router.post('/reports/SalesOrderReport/html', getSalesOrderReportHtml);
router.post('/reports/SalesOrderReport/excel', getSalesOrderReportExcel);



// purchase return report routes

router.post('/reports/PurchaseReturnReport/html', getPurchaseReturnReportHtml);
router.post('/reports/PurchaseReturnReport/excel', getPurchaseReturnReportExcel);

     //Purchase Return Listing Report Routes
router.post('/reports/PurchaseReturnListingReport/html', getPurchaseReturnListingReportHtml);
router.post('/reports/PurchaseReturnListingReport/excel', getPurchaseReturnListingReportExcel);     

//sales return report routes

router.post('/reports/SalesReturnReport/html', getSalesReturnReportHtml);
router.post('/reports/SalesReturnReport/excel', getSalesReturnReportExcel);

//Sales Return Listing Report Routes
router.post("/reports/SalesReturnListingReport/html", getSalesReturnListingReportHtml);
router.post("/reports/SalesReturnListingReport/excel", getSalesReturnListingReportExcel);



// Sales Order Register Report Routes
router.post('/reports/SalesOrderRegisterReport/html', getSalesOrderListingReportHtml);
router.post('/reports/SalesOrderRegisterReport/excel', getSalesOrderListingReportExcel);

//--------------GrnPrintReport----------------
router.post('/reports/getGrnPrintReport/html', getGrnPrintReport);
router.post('/reports/getGrnPrintReport/excel', getGrnPrintReportExcel);


// sales delivery note report routes
router.post('/reports/SalesDNReport/html', getSalesDNReportHtml);
router.post('/reports/SalesDNReport/excel', getSalesDNReportExcel);


// ---------HR Reports Routes------
router.post('/reports/getVisaExpiryReport/html', getVisaExpiryReport);
router.post('/reports/getVisaExpiryReport/excel', exportVisaExpiryReportExcel);   





// ------------------TMS Reports Routes----------------------

router.post('/reports/getFuelUsageReport/html', getFuelUsageReportHtml);
router.post('/reports/getFuelUsageReport/excel', getFuelUsageReportExcel);





router.post('/reports/getApplicantInfoReport/html',getApplicantInfoReport);

router.post('/reports/getJoiningReport/html',getJoiningReport);

router.post('/reports/getManpowerRequisitionReport/html',getManpowerRequisitionReport)

router.post('/reports/getConfReviewReport/html',getConfReviewReport)

router.post('/reports/getInterviewEvalReport/html',getInterviewEvalReport)
router.post('/reports/getEmployeeAssessmentReport/html',  getEmployeeAssessmentReport);
router.post('/reports/getEmployeeAssessmentReport/excel', exportEmployeeAssessmentReportExcel);
// WMS REPORTS ROUTES
router.post('/reports/getDnSummaryReport/html', getDnSummaryReportHtml);
router.post('/reports/getDnSummaryReport/excel', getDnSummaryReportExcel);

//inbound Grn Summary report
router.post('/reports/GrnSummaryReport/html', getGrnSummaryReportHtml);
router.post('/reports/GrnSummaryReport/excel', getGrnSummaryReportExcel);

router.post('/reports/getEmployeeTicketEligibilityReport/html',  getEmployeeTicketEligibilityReport);
router.post('/reports/getEmployeeTicketEligibilityReport/excel', exportEmployeeTicketEligibilityReportExcel);


router.post('/reports/getVacationSeparationReportHtml/html',  getVacationSeparationReport);
router.post('/reports/getVacationSeparationReportExcel/excel', exportVacationSeparationReportExcel);



router.post('/reports/getYearlyLeaveBalanceReportHtml/html',   getYearlyLeaveBalanceReport);
router.post('/reports/exportYearlyLeaveBalanceReportExcel/excel', exportYearlyLeaveBalanceReportExcel);


// router.post('/reports/getMonthlySalarySummaryReportHtml/html',  getMonthlySalarySummaryReport);
// router.post('/reports/exportMonthlySalarySummaryReportExcel/excel', exportMonthlySalarySummaryReportExcel);

router.post("/reports/getMonthlySalarySummaryReportHtml/html", getMonthlySalarySummaryReport);
router.post("/reports/getMonthlySalarySummaryReportExcel/excel", exportMonthlySalarySummaryReportExcel);


router.post('/reports/getEmployeeSalaryNotProcessedReportHtml/html',   getEmployeeSalaryNotProcessedReport);
router.post('/reports/getEmployeeSalaryNotProcessedReportExcel/excel', exportEmployeeSalaryNotProcessedReportExcel);

router.post('/reports/getEmployeeAddressListReportHtml/html', getEmployeeAddressListReport);
router.post('/reports/getEmployeeAddressListReportExcel/excel', exportEmployeeAddressListRepotExcel); 





router.post('/reports/getLeaveResumptionReportHtml/html', getLeaveResumptionReport);
router.post('/reports/exportLeaveResumptionReportExcel/excel', exportLeaveResumptionReportExcel); 

router.post('/reports/tax-vat-out-ledger/html', getTaxInvoiceReport);
router.post('/reports/tax-vat-out-ledger/excel', exportTaxInvoiceExcel);
router.post('/reports/tax-vat-out-ledger-summary/html', getTaxInvoiceSummaryReport);
router.post('/reports/tax-vat-out-ledger-summary/excel', exportTaxInvoiceSummaryExcel);



// -----------------------------WMS Reports Routes----------------------
router.post('/reports/wms-joblisting/html', getJobListingReport);
router.post('/reports/wms-TransactionProductReport/html', getTransactionProductReport);
router.post('/reports/wms-TransactionProductWithoutTransfersReport/html', getTransactionWithoutTransfersReport);

router.post('/reports/wms-exportTransactionProductExcel/excel', exportTransactionProductExcel);
router.post('/reports/wms-exportTransactionWithoutTransfersExcel/excel', exportTransactionWithoutTransfersExcel);

router.post('/reports/wms-joblisting', exportJobListingExcel);

// ------Ageing Reports Routes------
 router.post('/reports/InvdatewiseDetail/html', InvdatewiseDetail);
 router.post('/reports/InvdatewiseSummary/html', InvdatewiseSummary);
router.post('/reports/DuedatewiseDetail/html', DuedatewiseDetail);
router.post('/reports/DuedatewiseSummary/html', DuedatewiseSummary);
router.post('/reports/OutstandingList/html', OutstandingList);
// -----excel For Ageing-----
router.post("/reports/InvdatewiseDetail/excel",   exportInvDetailExcel);
router.post("/reports/InvdatewiseSummary/excel",  exportInvSummaryExcel);
router.post("/reports/DuedatewiseDetail/excel",   exportDueDetailExcel);
router.post("/reports/DuedatewiseSummary/excel",  exportDueSummaryExcel);
router.post("/reports/OutstandingList/excel",     exportOutstandingListExcel);
// -------Account Statement Report Route------
router.post('/reports/AcStatementReport/html', AcStatementReport);  
router.post('/reports/OutstandingDetailReport/html',OutstandingDetailReport);
router.post('/reports/OutstandingSummaryReport/html',OutstandingSummaryReport);
// ------excel For Account Statement Report------
router.post("/reports/AcStatement/excel", exportAcStatementExcel);
router.post("/reports/OutstandingDetail/excel",  exportOutstandingDetailExcel);
router.post("/reports/OutstandingSummary/excel", exportOutstandingSummaryExcel);



// ALMS report 1) Capex Approval Report and Excel 2) PR Purchase report and excel
router.post('/reports/CapexApprovalReport/html', CapexApprovalReport);
router.post('/reports/CapexApprovalReport/excel', exportCapexApprovalExcel);
router.post('/reports/PRPurchaseReport/html',PRPurchaseReport);
router.post('/reports/PrRegisterReport/html', getPRRegisterReportHtml);
router.post('/reports/PrRegisterReport/excel', exportPRRegisterReportExcel);






// GET Routes - Information Retrieval
router.get("/company_info", getCompanyInfo);
router.get("/company-setup", getCompanyFinanceSetup);
router.post("/company-setup", saveCompanyFinanceSetup);
router.post("/company-setup/fy-period", saveFyPeriod);             
router.post("/initialize_company_finance", initializeCompanyFinance);
router.post("/initialize_company_general_masters", initializeCompanyGeneralMastersHandler);
router.get("/default_details", getDefaultTransactionDetails);  
router.get("/cheque_detail", getChequeDetail);                 
router.get("/header/:doc_no", getChequePaymentHeader);   
router.get("/purchaseheader/:doc_no", getPurchaseHeader);  
router.get("/detail/:doc_no", getChequePaymentDetail);          // Get payment details by document number
router.get("/children/:doc_no", getTransactionChildren);        // Get invoice/job/expense children by document number
router.get("/table_name/:ac_code", getChildTableName);          // Get related table name by account code
router.get("/doc_accounts", getDocAccounts);
router.get("/account_balance", getAccountLiveBalance);                    // Get doc accounts
router.get("/invoice_outstanding", getInvoiceOutstandingBalances); // Get outstanding balances for invoices
// router.get("/document_report", getChequePaymentReport);         // Generate payment report
// router.get("/export", exportTransactionDocument);               // Export transaction data

// POST Routes - Document Creation
router.post("/document/bulk", createBulkTransactionDocument);   // Create multiple transactions
router.post("/document", createChequePaymentDocument);          // Create single cheque payment
router.post("/document/storeProcess", createChequePaymentStoreProcess);

// PUT Routes - Document Updates
router.put("/document", updateChequePaymentDocument);           // Update payment document
router.put("/cancel_cheque", cancelDocument);                   // Cancel existing document

// DELETE Routes - Record Removal
router.delete("/document/:doc_type", deleteDocument);           // Delete document by type
router.delete("/detail_item/delete", deleteDetailItem);         // Delete detail record
router.delete("/children_item/delete", deleteChildrenItem);     // Delete child records

router.post("/purchase-document",createPurchaseDocument)
// PUT route for updating existing purchase documents
router.put("/purchase-document", updatePurchaseDocument);

router.post("/sales-document",createSalesDocument)

//LPO Routes
router.get("/lpo", getLpoDoc);
router.get("/lpo/:doc_no", getLPOHeader);
router.get("/lpo/:doc_no/print", getLPOPrint);
router.get("/lpo/:doc_no/detail", getLpoDetail);     
router.post("/lpo-document", createLPODocument);
router.put("/lpo-update", updateLPODocument);
router.put("/cancel_LPO", cancelLPODocument);

// Export the configured router
export default router;

// /* Router Purpose:
// This router manages financial transaction endpoints with:
// - Comprehensive cheque payment operations
// - Transaction document management
// - Information retrieval endpoints
// - Report generation capabilities
// - Export functionality

// Endpoint Groups:
// 1. Information Retrieval (GET):
//    - Company and default information
//    - Cheque and payment details
//    - Document reports and exports

// 2. Document Creation (POST):
//    - Single cheque payment creation
//    - Bulk transaction processing

// 3. Document Modification (PUT):
//    - Payment document updates
//    - Cheque cancellation

// 4. Record Deletion (DELETE):
//    - Document removal
//    - Detail record deletion
//    - Child record removal

// Security Considerations:
// - Ensure proper authentication for all routes
// - Validate document ownership before modifications
// - Implement proper authorization checks
// - Maintain audit trail for all operations

// Error Handling:
// - All routes should include proper error handling
// - Validate input parameters
// - Check for document existence before operations
// - Maintain transaction integrity
// */
