import { PlanStep } from './flow-plan';

/** 一次计划提交：对话回合号（从 1 起、不倒退）与按计划顺序的环节。基础侧只认这个形状（FlowToolContext 的落盘回调用它）；记录、检查与快照在商业侧 */
export interface PlanSubmission {
    turn: number;
    steps: PlanStep[];
}
