import type {DynamicFlowStep} from "../../controllers/Freight/freightWorkflowMasterProcedures";
export function stageNotificationContext(flow:DynamicFlowStep[],stageCode:string){
 const stages=[...flow].sort((a,b)=>a.step_seq-b.step_seq);
 const current=stages.find(step=>step.stage_code===stageCode);
 const next=current?stages.find(step=>step.step_seq>current.step_seq):undefined;
 return {current,next,title:current?.title||stageCode,total:stages.length};
}
export function stageNotification(flow:DynamicFlowStep[],stageCode:string,status:string,job:string,actor:string,complete:boolean,details:{holdEntity?:string|null;holdReason?:string|null;holdRemark?:string|null;releaseRemark?:string|null}){
 const {title,next,total}=stageNotificationContext(flow,stageCode);
 if(status==='ON_HOLD')return {title:`${title} On Hold: Job ${job}`,message:`Hold placed by ${actor} (${details.holdEntity||'Operations'}): ${details.holdReason||details.holdRemark||'Pending resolution'}. Action is required before proceeding.`,category:'HOLD_APPLIED'};
 if(status==='COMPLETED' && complete)return {title:`Workflow Completed: Job ${job} (${title})`,message:`Completed by ${actor}. All ${total} assigned stages are complete for Job ${job}.`,category:'STAGE_ADVANCED'};
 if(status==='COMPLETED')return {title:`${title} Completed: Job ${job}`,message:`Completed by ${actor}. Handed over to ${next?`${next.title} (${next.assigned_role||'assigned team'})`:'the next assigned stage'}.`,category:'STAGE_ADVANCED'};
 if(details.releaseRemark)return {title:`${title} Hold Released: Job ${job}`,message:`Hold resolved by ${actor}: "${details.releaseRemark}". ${title} is active again.`,category:'HOLD_RELEASED'};
 return {title:`Milestone Update: Job ${job} (${title})`,message:`${title} updated to ${status} by ${actor}.`,category:'STAGE_ADVANCED'};
}
