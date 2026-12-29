import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { formatBytes, formatGb } from '../../common/format-size';
import { hybridBadgeTip, hybridShortMark, hybridStageMark } from '../../common/hybrid';
import { QuotaKind, StageQuota, StageHybrid, StageState, StageView } from '../../common/run-stage';

export const STAGE_STATE_LABEL: Record<StageState, string> = {
    planned: nls.localize('lightningflow/simulation/runStatePlanned', 'planned'),
    probing: nls.localize('lightningflow/simulation/runStateProbing', 'checking'),
    ready: nls.localize('lightningflow/simulation/runStateReady', 'ready'),
    failed: nls.localize('lightningflow/simulation/runStateFailed', 'failed'),
};

/** 被磁盘配额终止的环节（stage.json incomplete）：不叫“失败”，部分产物不是通过的证据 */
export const STAGE_INCOMPLETE_LABEL = nls.localize('lightningflow/simulation/runStateIncomplete', 'incomplete (disk quota exceeded)');

export const STAGE_STATE_ICON: Record<StageState, string> = {
    planned: 'codicon-circle-large-outline',
    probing: 'codicon-loading codicon-modifier-spin',
    ready: 'codicon-pass-filled',
    failed: 'codicon-error',
};

/** 状态名：incomplete 的环节用专门的文字，不显示 failed */
export function stageViewLabel(v: StageView): string {
    return v.incomplete ? STAGE_INCOMPLETE_LABEL : STAGE_STATE_LABEL[v.state];
}

/** 状态文字：状态名，有分步进度时后面跟 done/total（如 “checking 2/4”） */
export function stageViewText(v: StageView): string {
    return v.progress && v.state !== 'planned' ? `${stageViewLabel(v)} ${v.progress.done}/${v.progress.total}` : stageViewLabel(v);
}

/** failed 的原因文字（或 probing 时的附注，如 Stop 后作业仍在排队）；没有返回 undefined */
export function stageViewReason(v: StageView): string | undefined {
    switch (v.reason) {
        case 'stale': return nls.localize('lightningflow/simulation/runReasonStale', 'No heartbeat in stage.json for over 5 minutes (stale): the process was probably killed');
        case 'missing': return nls.localize('lightningflow/simulation/runReasonMissing', 'stage.json was not produced');
        case 'unreadable': return nls.localize('lightningflow/simulation/runReasonUnreadable', 'stage.json cannot be read: {0}', v.message ?? '');
        case 'error': return v.message ?? (v.incomplete ? nls.localize('lightningflow/simulation/runReasonIncomplete', 'Stopped by the disk quota; the partial outputs are kept but are not evidence of a pass') : undefined);
        default: return v.state === 'probing' ? v.message : undefined;
    }
}

const QUOTA_KIND_LABEL: Record<QuotaKind, () => string> = {
    job: () => nls.localize('lightningflow/simulation/quotaKindJob', 'Job'),
    session: () => nls.localize('lightningflow/simulation/quotaKindSession', 'Session'),
    user: () => nls.localize('lightningflow/simulation/quotaKindUser', 'User'),
};

/** 配额超限的结构化展示：种类、上限、用量，以及占用最大的目录（stage.json 的 quota 字段，不解析 error 文案） */
export function QuotaBreach(props: { quota: StageQuota }): React.ReactElement {
    const { quota } = props;
    return <span className='lf-run-quota lf-bad' data-quota-kind={quota.kind}>
        <span className='lf-run-quota-summary'>{nls.localize('lightningflow/simulation/quotaSummary', '{0} disk quota exceeded: limit {1}, used {2}',
            QUOTA_KIND_LABEL[quota.kind](), formatGb(quota.limit_gb), formatBytes(quota.used_bytes))}</span>
        {quota.top.length > 0 && <ol className='lf-run-quota-top'>
            {quota.top.map(d => <li key={d.path} title={d.path}><span className='lf-run-quota-path'>{d.path}</span> <span className='lf-run-quota-bytes'>{formatBytes(d.bytes)}</span></li>)}
        </ol>}
    </span>;
}

/** 混合结构标识：full = 完整句（运行页 / 环节结果），否则短标（报告 / 版图产物旁）；悬停列出理论模型器件 */
export function HybridMark(props: { hybrid?: StageHybrid; full?: boolean }): React.ReactElement | null {
    const { hybrid, full } = props;
    if (!hybrid) {
        return null;
    }
    return <span className='lf-run-hybrid' data-run-hybrid={full ? 'full' : 'short'} title={hybrid.theory.length ? hybridBadgeTip(hybrid.theory) : hybrid.notice ?? hybridStageMark()}>
        <span className='codicon codicon-warning' /> {full ? hybridStageMark() : hybridShortMark()}
    </span>;
}

/** 状态图标 + 文字（+ 进度）；failed 时跟原因 */
export function RunStageBadge(props: { view: StageView }): React.ReactElement {
    const { view } = props;
    const reason = stageViewReason(view);
    return <span className={`lf-run-stage-badge lf-run-stage-${view.state}${view.incomplete ? ' lf-run-stage-incomplete' : ''}`} title={reason}>
        <span className={`codicon ${STAGE_STATE_ICON[view.state]}`} /> <span className='lf-run-stage-text'>{stageViewText(view)}</span>
        {view.quota
            ? <QuotaBreach quota={view.quota} />
            : reason && <span className='lf-muted lf-run-stage-reason'> — {reason}</span>}
        {view.hybrid && <><br /><HybridMark hybrid={view.hybrid} full /></>}
    </span>;
}
