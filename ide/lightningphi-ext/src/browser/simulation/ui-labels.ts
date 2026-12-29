import { nls } from '@theia/core/lib/common/nls';

/** 注册表 / 校验层给出的标识与英文报错 → 界面文字。只用于显示；给 agent 看的原文仍在 common 层 */

/**
 * 环节运行环境（flow-stages 的 env）：container / local / slurm（别名 cluster）；其他值原样显示。
 * env=slurm / cluster 只表示“该环节可用批处理后端”，不是实际位置：选了远程目标时显示目标的显示名，否则显示 batch（ 第 5 条）
 */
export function envLabel(env: string, target?: string): string {
    switch (env) {
        case 'container': return nls.localize('lightningflow/simulation/envContainer', 'container');
        case 'local': return nls.localize('lightningflow/simulation/envLocal', 'local');
        case 'slurm':
        case 'cluster': return target ?? nls.localize('lightningflow/simulation/envBatch', 'batch');
        default: return env;
    }
}

/** 需求核对环节的结论；写入方给了别的字符串时原样显示 */
export function verdictLabel(verdict: string): string {
    switch (verdict) {
        case 'feasible': return nls.localize('lightningflow/simulation/verdictFeasible', 'feasible');
        case 'infeasible': return nls.localize('lightningflow/simulation/verdictInfeasible', 'infeasible');
        case 'conflict': return nls.localize('lightningflow/simulation/verdictConflict', 'conflict');
        default: return verdict;
    }
}

/** 文本框参数的格式提示 */
export const patternHint = (pattern: string, maxLength: number): string =>
    nls.localize('lightningflow/simulation/paramsPattern', 'pattern {0}, up to {1} characters', pattern, String(maxLength));

const kindLabel = (kind: string): string => {
    switch (kind) {
        case 'boolean': return nls.localize('lightningflow/simulation/kindBoolean', 'boolean');
        case 'integer': return nls.localize('lightningflow/simulation/kindInteger', 'integer');
        case 'number': return nls.localize('lightningflow/simulation/kindNumber', 'number');
        case 'string':
        case 'text': return nls.localize('lightningflow/simulation/kindText', kind);
        case 'array': return nls.localize('lightningflow/simulation/kindArray', 'array');
        case 'object': return nls.localize('lightningflow/simulation/kindObject', 'object');
        default: return kind;
    }
};

/** 表单里的列表提示：`number 1 – 5 nm, comma separated, 1–3 items` */
export const listHint = (itemType: string, detail: string, min: number, max: number): string =>
    nls.localize('lightningflow/simulation/paramsList', '{0}{1}, comma separated, {2}–{3} items', kindLabel(itemType), detail, String(min), String(max));

/** common/flow-params.ts 的报错（`<路径> <原因>`，表单已摘掉路径时只有原因）→ 界面文字；认不出的原样返回 */
export function paramErrorText(error: string): string {
    const rules: Array<[RegExp, (m: RegExpExecArray) => string]> = [
        [/^is required$/, () => nls.localize('lightningflow/simulation/errRequired', 'is required')],
        [/^is required when (\S+) is (.*)$/, m => nls.localize('lightningflow/simulation/errRequiredWhen', 'is required when {0} is {1}', m[1], m[2])],
        [/^must be a boolean, got (\w+)$/, m => nls.localize('lightningflow/simulation/errBoolean', 'must be a boolean, got {0}', kindLabel(m[1]))],
        [/^must be an integer, got (.*)$/, m => nls.localize('lightningflow/simulation/errInteger', 'must be an integer, got {0}', kindLabel(m[1]))],
        [/^must be a finite number, got (.*)$/, m => nls.localize('lightningflow/simulation/errNumber', 'must be a finite number, got {0}', kindLabel(m[1]))],
        [/^must be a string, got (\w+)$/, m => nls.localize('lightningflow/simulation/errString', 'must be a string, got {0}', kindLabel(m[1]))],
        [/^must be between (\S+) and (\S+?), got (.*)$/, m => nls.localize('lightningflow/simulation/errRange', 'must be between {0} and {1}, got {2}', m[1], m[2], m[3])],
        [/^must be one of (.*)$/, m => nls.localize('lightningflow/simulation/errEnum', 'must be one of {0}', m[1])],
        [/^does not match pattern (\S+) \(1-(\d+) printable characters, not starting with "-"\)$/, m => nls.localize('lightningflow/simulation/errPattern', 'does not match pattern {0} (1-{1} printable characters, not starting with "-")', m[1], m[2])],
        [/^must have (\d+)-(\d+) items, got (\d+)$/, m => nls.localize('lightningflow/simulation/errItems', 'must have {0}-{1} items, got {2}', m[1], m[2], m[3])],
        [/^(.+) cannot be given together$/, m => nls.localize('lightningflow/simulation/errExclusive', '{0} cannot be given together', m[1])],
    ];
    for (const [re, text] of rules) {
        const m = re.exec(error);
        if (m) {
            return text(m);
        }
    }
    return error;
}

/** LightningDSE 需求预检的运行状态（还没有结论时显示在分区标题上） */
export function precheckStateLabel(state: 'running' | 'done' | 'failed'): string {
    switch (state) {
        case 'running': return nls.localize('lightningflow/simulation/precheckStateRunning', 'running');
        case 'done': return nls.localize('lightningflow/simulation/precheckStateDone', 'done');
        case 'failed': return nls.localize('lightningflow/simulation/precheckStateFailed', 'failed');
    }
}
