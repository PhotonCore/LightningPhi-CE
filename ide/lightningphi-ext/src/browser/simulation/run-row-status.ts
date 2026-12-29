import { FlowStatus } from '../../common/sim-run-protocol';
import { StageView } from '../../common/run-stage';

export interface RowStatus {
    status: FlowStatus;
    /** 叠加生效时的 runView 判定（带 failed 原因）；没叠加为 undefined */
    overlay?: StageView;
    /** 后端 failed / 叠加 failed 的原因是磁盘配额超限（stage.json incomplete）：界面写“未完成”而不是 failed */
    incomplete?: true;
}

/**
 * Runs 行 / Run 标签页头部的状态（CTO decision ）：取后端 FlowStatus，唯一叠加是
 * 后端 running 且各环节 stage.json 的汇总 runView 判 failed（stale / unreadable / 环节 failed）时改 failed。
 * 后端 done / stopped / pending 一律不覆盖；后端 failed 且环节被配额终止（incomplete）时只附上 overlay 与 incomplete 标记，状态仍是 failed；叠加只会产生 failed，skipped 环节（runView 按 planned 处理）不会改变结果。
 */
export function rowStatus(backend: FlowStatus, summary: StageView): RowStatus {
    if (summary.state === 'failed' && (backend === 'running' || (backend === 'failed' && summary.incomplete))) {
        return summary.incomplete ? { status: 'failed', overlay: summary, incomplete: true } : { status: 'failed', overlay: summary };
    }
    return { status: backend };
}
