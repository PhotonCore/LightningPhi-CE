import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';

/**
 * LightningPDS 界面的翻译辅助。后端给的求解器名 / 说明、运行状态、方法名、FOM 名都是英文数据值，
 * 在前端显示处按 id（或原文）查翻译；查不到就原样显示。
 */

/** 把译文里的 {0}、{1}… 换成 React 节点（<code>、<b> 等），整句一起翻译 */
export function fill(text: string, ...nodes: React.ReactNode[]): React.ReactNode {
    const parts = text.split(/\{(\d+)\}/);
    return <>{parts.map((p, i) => i % 2 ? <React.Fragment key={i}>{nodes[Number(p)] ?? `{${p}}`}</React.Fragment> : p)}</>;
}

export function selectDeviceHint(): string {
    return nls.localize('lightningflow/pds/selectDeviceInView', 'Select a device in the LightningPDS™ view.');
}

export function loadingText(): string {
    return nls.localize('lightningflow/pds/loading', 'Loading…');
}


export function methodLabel(method: string | undefined): string {
    switch (method) {
        case 'parametric': return nls.localize('lightningflow/pds/methodParametric', 'parametric');
        case 'circuit': return nls.localize('lightningflow/pds/methodCircuit', 'circuit');
        default: return method ?? '';
    }
}


export function solverStateLabel(state: string): string {
    switch (state) {
        case 'ready': return nls.localize('lightningflow/pds/solverAvailable', 'available');
        case 'unavailable': return nls.localize('lightningflow/pds/solverUnavailable', 'unavailable');
        case 'planned': return nls.localize('lightningflow/pds/solverPlanned', 'planned');
        case 'unsupported': return nls.localize('lightningflow/pds/solverUnsupported', 'not supported yet');
        default: return state;
    }
}

/** 求解器显示名（按 id；后端的 label 是英文缺省，扩展登记的求解器由扩展翻译） */
export function solverLabel(s: { id: string; label: string }): string {
    switch (s.id) {
        case 'gdsfactory': return nls.localize('lightningflow/pds/solverGdsfactory', 'gdsfactory parametric');
        default: return s.label;
    }
}


/** 求解器说明：后端按状态给不同的英文句子，这里按原文查翻译；扩展登记的求解器由扩展翻译 */
export function solverDetail(detail: string | undefined): string | undefined {
    switch (detail) {
        case 'Not supported in this version':
            return nls.localize('lightningflow/pds/solverDetailUnsupported', 'Not supported in this version');
        case 'Generic PDK templates → GDS':
            return nls.localize('lightningflow/pds/solverDetailGdsfactory', 'Generic PDK templates → GDS');
        case 'gdsfactory venv not found; run `npm run plugins` in the interface directory':
            return nls.localize('lightningflow/pds/solverDetailGdsfactoryMissing', 'gdsfactory venv not found; run {0} in {1}', '`npm run plugins`', nls.localize('lightningflow/pds/interfaceDirectory', 'the interface directory'));
        default: return detail;
    }
}







/** PIC spec 读不出来的原因：拓扑表缺失这一条换成界面语言，其余原样 */
export function specErrorText(error: string): string {
    const m = /^(\S+) not found in the workspace \(needed to expand /.exec(error);
    return m ? nls.localize('lightningflow/pds/topologiesMissing', '{0} not found in the workspace, so the topology shorthand cannot be expanded', m[1]) : error;
}
