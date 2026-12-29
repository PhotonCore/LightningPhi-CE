import { inject, injectable } from '@theia/core/shared/inversify';
import { ConfirmDialog } from '@theia/core/lib/browser';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { envLabel } from '../simulation/ui-labels';
import { FlowApprovalDecision, FlowApprovalPeer, FlowApprovalRequest } from '../../common/flow-tools';

/** lightningagent_flow_* 的审批人：IDE 现有的确认框。只有人点 OK 才算批准；关框 / 取消都是拒绝 */
@injectable()
export class FlowApprovalDialog implements FlowApprovalPeer {

    @inject(MessageService)
    protected readonly messages!: MessageService;

    /** 还开着的审批框，键 = run/stage（同环节同一时刻只有一个等审批的提案） */
    protected readonly open = new Map<string, { dialog: ConfirmDialog; withdrawn?: string }>();

    async approve(r: FlowApprovalRequest): Promise<FlowApprovalDecision> {
        const why = r.reason === 'slurm'
            ? nls.localize('lightningflow/agent/flowApprovalSlurm', 'It is a long-running, resource-intensive stage and needs your approval before it starts.')
            : nls.localize('lightningflow/agent/flowApprovalForce', 'It overwrites the result of a stage that is already ok.');
        const dialog = new ConfirmDialog({
            title: nls.localize('lightningflow/agent/flowApprovalTitle', 'LightningAgent wants to run stage "{0}"', r.stage),
            msg: nls.localize('lightningflow/agent/flowApprovalMsg', '{0} (run {1}, env {2}). {3}\n\nCommand: {4}', r.label, r.run, envLabel(r.env), why, r.command) + (r.config
                ? nls.localize('lightningflow/agent/flowApprovalConfig', '\n\nConfig file {0} (sha256 {1}{2}):\n{3}', r.config.path, r.config.sha256.slice(0, 12), r.config.truncated ? nls.localize('lightningflow/agent/flowApprovalConfigTruncated', ', content truncated here; the hash covers the whole file') : '', r.config.content)
                : ''),
            ok: nls.localize('lightningflow/agent/flowApprove', 'Approve'),
            cancel: nls.localize('lightningflow/agent/flowReject', 'Reject'),
        });
        const key = `${r.run}/${r.stage}`;
        const entry: { dialog: ConfirmDialog; withdrawn?: string } = { dialog };
        this.open.set(key, entry);
        let ok: boolean | undefined;
        try {
            ok = await dialog.open();
        } finally {
            if (this.open.get(key) === entry) {
                this.open.delete(key);
            }
        }
        if (entry.withdrawn !== undefined) {
            return { approved: false, reason: entry.withdrawn };
        }
        return ok ? { approved: true } : { approved: false, reason: 'rejected by the user' };
    }

    async withdraw(r: FlowApprovalRequest, reason: string): Promise<void> {
        const entry = this.open.get(`${r.run}/${r.stage}`);
        if (!entry) {
            return;
        }
        entry.withdrawn = reason;
        entry.dialog.close();
        const msg = reason.startsWith('approval_timeout')
            ? nls.localize('lightningflow/agent/flowApprovalTimedOut', 'The approval request for stage "{0}" (run {1}) timed out. It was NOT submitted.', r.stage, r.run)
            : nls.localize('lightningflow/agent/flowApprovalWithdrawn', 'The approval request for stage "{0}" (run {1}) was withdrawn. It was NOT submitted.', r.stage, r.run);
        this.messages.warn(msg);
    }
}
