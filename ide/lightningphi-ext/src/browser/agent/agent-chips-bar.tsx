import * as React from '@theia/core/shared/react';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { nls } from '@theia/core/lib/common/nls';
import { noticeText } from '../../common/chip-process-view';
import { ChipContextModel } from '../pane/chip-context';

/**
 * LightningAgent 视图顶部的只读行：`Chips: <name> → <pdk> [variant] · Change…`（CE 设计稿 §4.2）。
 * 只读：数据来自 ChipContextModel（chips.json 与本机 PDK 状态，变了自动重取）；`Change…` 打开现有的 “Choose Chips and PDK…” 对话框，
 * 这里不写 chips.json。换 PDK 后 process.digest 变，依赖它的结论按既有规则判过期（对话框保存后给出提示）。
 */
export class AgentChipsBar extends ReactWidget {

    constructor(protected readonly chipContext: ChipContextModel) {
        super();
        this.addClass('lf-agent-chips-bar');
        this.toDispose.push(this.chipContext.onDidChange(() => this.update()));
        this.update();
    }

    protected render(): React.ReactNode {
        const r = this.chipContext.report;
        const chips = r?.chips ?? [];
        const notices = chips.flatMap(c => c.notices.map(n => ({ chip: c.chip, kind: n.kind, text: noticeText(n) })));
        return <div data-testid='agent-chips-bar'>
            <div className='lf-agent-chips-line'>
                <span className='lf-muted'>{nls.localize('lightningflow/agent/chipsLabel', 'Chips:')}</span>
                {chips.length === 0
                    ? <span data-agent-chips-empty>{r?.error ?? nls.localize('lightningflow/agent/chipsNone', 'no PDK chosen yet')}</span>
                    : chips.map(c => <span key={c.chip} className='lf-agent-chips-item' data-agent-chip={c.chip} data-agent-chip-pdk={c.pdk}>
                        <strong>{c.chip}</strong> → {c.pdk}{c.variant ? ` ${c.variant}` : ''}</span>)}
                <span className='lf-agent-chips-change' data-agent-chips-change role='button' tabIndex={0}
                    title={nls.localize('lightningflow/agent/chipsChangeTip', 'Choose a different PDK for the chips (installed, registered PDKs only). LightningAgent™ can suggest a change but cannot make it.')}
                    onClick={() => this.chipContext.openSelect()}
                    onKeyDown={e => { if (e.key === 'Enter') { this.chipContext.openSelect(); } }}>
                    · {nls.localize('lightningflow/agent/chipsChange', 'Change…')}
                </span>
            </div>
            {notices.map(n => <div key={`${n.chip}:${n.kind}`} className='lf-pane-hint lf-agent-chips-notice' data-agent-chips-notice={n.kind}>
                <span className='codicon codicon-warning' />{n.chip}: {n.text}</div>)}
        </div>;
    }
}
