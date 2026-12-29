/**
 * LightningAgent 的需求会话核心（基础部分）：对需求文档的纯函数操作与工具参数解析。
 * 需求相关工具的定义、需求澄清的系统提示词在 requirements-agent-pro.ts（商业侧，不导出）。
 * 这里没有 Theia、没有文件 IO：入参是 RequirementsDoc，结果是文本或新的 RequirementItem，落盘 / 事件由调用方负责。
 */

import { issuesText, validateItem } from './requirement-vocab';
import {
    REQUIREMENT_GROUPS, REQUIREMENT_OPS, RequirementGroup, RequirementItem, RequirementOp, RequirementsDoc,
} from './requirements';

/** Theia 渲染 `~{id}` 的结果就是 id 本身（toolRequestToPromptText） */
export const renderPromptTemplate = (template: string): string => template.replace(/~\{(\w+)\}/g, '$1');


/** 与 Theia ToolRequestParameters 结构兼容，但不依赖 Theia（node 端 harness 也用） */
export interface ToolParameterProperty {
    type?: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null' | 'integer';
    description?: string;
    enum?: string[];
    [key: string]: unknown;
}

export interface RequirementToolDefinition {
    id: string;
    description: string;
    parameters: { type: 'object'; properties: Record<string, ToolParameterProperty>; required: string[] };
}

export function parseToolArgs(s: string): Record<string, unknown> {
    try {
        return JSON.parse(s || '{}');
    } catch {
        return {};
    }
}

/** 工具参数里的值：数字样子的字符串存成数字 */
export const toValue = (v: unknown): number | string | undefined => {
    if (typeof v === 'number') {
        return v;
    }
    if (typeof v !== 'string' || !v.trim()) {
        return undefined;
    }
    const t = v.trim();
    return /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(t) ? Number(t) : t;
};

export const getRequirementsResult = (doc: RequirementsDoc | undefined): string => JSON.stringify(doc ?? null);

export type ProposalPlan = { item: RequirementItem; result: string } | { message: string };

/** 比较用的规范化：连续空白（含换行）折成一个空格，去掉首尾空白 */
export const collapseSpace = (s: string): string => s.replace(/\s+/g, ' ').trim();

export const QUOTE_REQUIRED_MESSAGE = 'Nothing recorded: "quote" is required. Pass the user\'s own words that state this requirement — copy the exact words '
    + 'the user wrote in one of their messages in this conversation — then propose again. If the user has not stated it, ask them (or record an open question) instead of proposing a value.';
export const QUOTE_NOT_FOUND_MESSAGE = 'Nothing recorded: the quote is not part of any user message in this conversation. Copy the user\'s words exactly '
    + '(do not paraphrase, translate or join separate messages) into "quote", then propose again. If the user has not said it, ask them first.';

export const quoteValueMismatchMessage = (value: string): string => `Nothing recorded: the quote does not state the value "${value}" — a numeric value must appear in the user's `
    + 'quote (the same number; a unit prefix such as 0.26 THz = 260 GHz is fine). Quote the user\'s words that actually give this number and propose again; '
    + 'if the user has not given it, ask them instead of proposing a value.';

const NUMBER_RE = /(\d+(?:\.\d+)?|\.\d+)(?:[eE]([-+]?\d+))?/g;
const NUMBER_WORDS: Record<string, number> = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
    零: 0, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};
const NUMBER_WORD_RE = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b|[零一两二三四五六七八九十]/gi;

/** 十进制规范形：有效数字（去前后零）与十的幂；0.26 → (26, -2)，260 → (26, 1) */
interface Decimal { sig: string; exp: number }

function toDecimal(mantissa: string, exponent: number): Decimal {
    const [int, frac = ''] = mantissa.split('.');
    const digits = (int + frac).replace(/^0+/, '');
    if (!digits) {
        return { sig: '0', exp: 0 };
    }
    const sig = digits.replace(/0+$/, '');
    return { sig, exp: exponent - frac.length + digits.length - sig.length };
}

/** 文本里出现的所有数字（含 2.4e-4、1,000、PRBS7 里的 7、英文 / 中文数字词、百分数的小数形式）；符号忽略 */
function numbersIn(text: string): Decimal[] {
    const out: Decimal[] = [];
    const t = text.replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
    for (const m of t.matchAll(NUMBER_RE)) {
        const d = toDecimal(m[1], m[2] ? Number(m[2]) : 0);
        out.push(d);
        if (/^\s*%/.test(t.slice(m.index! + m[0].length))) {
            out.push({ sig: d.sig, exp: d.exp - 2 });
        }
    }
    for (const m of t.matchAll(NUMBER_WORD_RE)) {
        out.push(toDecimal(String(NUMBER_WORDS[m[0].toLowerCase()]), 0));
    }
    return out;
}

/** 同一个数：有效数字相同，且十的幂只差 3 的整数倍（单位前缀 k / M / G / T、m / µ / n：260 GHz = 0.26 THz，53 mW = 0.053 W） */
const sameNumber = (a: Decimal, b: Decimal): boolean => a.sig === b.sig && (a.sig === '0' || (a.exp - b.exp) % 3 === 0);

export type QuoteVerdict = 'verified' | 'mismatch' | 'unverifiable';

/** 数值项：值是数，或「数 + 单位」的字符串（`200 Gb/s`、`-8 dBm`、`4 channels`）；`PAM4`、`sky130`、`70B inference` 这类带数字的标识 / 短语算枚举 / 自由文本 */
const NUMERIC_STRING_RE = /^[-+]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?\s*[^\s\d]{0,12}$/;

/**
 * 护栏的语义一层：数值项的 quote 必须含同一个数（单位前缀归一化）——'mismatch' 走 quote 失败路径；
 * 其余（枚举 / 自由文本 / 布尔 / 没有值）无法确定性核对，'unverifiable'：放行，入库标 quote_unverified，由用户确认。
 */
export function quoteStatesValue(value: unknown, quote: string): QuoteVerdict {
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' && NUMERIC_STRING_RE.test(value.trim()) ? value.trim() : undefined;
    const wanted = text === undefined ? undefined : numbersIn(text)[0];
    if (!wanted) {
        return 'unverifiable';
    }
    return numbersIn(quote).some(h => sameNumber(h, wanted)) ? 'verified' : 'mismatch';
}

/**
 * 护栏：提议必须带用户原话，且原话是这次对话某条用户消息的子串（空白规范化后比较，区分大小写）。
 * 只校验出处；是否陈述了该值由 quoteStatesValue 管（planProposal 里调用）。返回规范化后的原话，或给 agent 的错误信息。
 */
export function checkQuote(quote: unknown, userMessages: readonly string[]): { quote: string } | { message: string } {
    const q = typeof quote === 'string' ? collapseSpace(quote) : '';
    if (!q) {
        return { message: QUOTE_REQUIRED_MESSAGE };
    }
    return userMessages.some(m => collapseSpace(m).includes(q)) ? { quote: q } : { message: QUOTE_NOT_FOUND_MESSAGE };
}

/**
 * agent 提议一项需求：算出要写入的 proposed 项（改的是已有项时带上 previous）。不改文档，写入由调用方做（upsertItem）。
 * `request.id` 是这次提议所属的用户消息；`request.userMessages` 是这次对话里用户说过的全部话（护栏的依据，取不到就传空数组 = 一律拒绝）。
 * 来源记下 agent 引用的那句原话（前 200 字）。
 */
export function planProposal(doc: RequirementsDoc, args: Record<string, unknown>, request: { id?: string; userMessages: readonly string[] } | undefined, now: Date): ProposalPlan {
    const id = String(args.id ?? '').trim();
    if (!id) {
        return { message: 'Missing id.' };
    }
    const quoted = checkQuote(args.quote, request?.userMessages ?? []);
    if ('message' in quoted) {
        return quoted;
    }
    const groups = REQUIREMENT_GROUPS.map(g => g.id) as string[];
    const old = doc.items.find(x => x.id === id);
    const value = toValue(args.value) ?? old?.value;
    const verdict = quoteStatesValue(value, quoted.quote);
    if (verdict === 'mismatch') {
        return { message: quoteValueMismatchMessage(String(value)) };
    }
    const item: RequirementItem = {
        id,
        group: (groups.includes(String(args.group)) ? args.group : old?.group ?? 'other') as RequirementGroup,
        label: typeof args.label === 'string' && args.label ? args.label : old?.label,
        op: (REQUIREMENT_OPS as string[]).includes(String(args.op)) ? args.op as RequirementOp : old?.op ?? '=',
        value,
        unit: typeof args.unit === 'string' && args.unit ? args.unit : old?.unit,
        note: typeof args.note === 'string' && args.note ? args.note : old?.note,
        status: 'proposed',
        source: { kind: 'chat', request: request?.id, message: quoted.quote.slice(0, 200), at: now.toISOString() },
        ...verdict === 'unverifiable' ? { quote_unverified: true } : {},
    };
    // 与界面手工录入同一个校验（类型 / 范围 / 枚举 / 比较符 / 单位）：不合格的不入表，把原因还给模型去问用户
    const issues = validateItem(item);
    if (issues.length) {
        return { message: `Nothing recorded: "${id}" is not valid. ${issuesText(issues)} Tell the user what is wrong and ask them for a valid value, or record an open question; do not retry with the same value.` };
    }
    if (old && old.status === 'confirmed' && old.value === item.value && old.op === item.op && old.unit === item.unit) {
        return { message: `"${id}" is already confirmed with the same value; nothing changed.` };
    }
    // 改的是已有项：留着改之前的样子（已经是 proposed 的就留最早那份）
    if (old) {
        item.previous = old.previous ?? (({ previous: _p, ...rest }) => rest)(old);
    }
    return { item, result: JSON.stringify({ recorded: id, status: 'proposed', waitingFor: 'user to accept, edit or reject in the Requirements table' }) };
}

/** 把提议写进文档：同 id 的项被替换，否则追加 */
export function upsertRequirement(doc: RequirementsDoc, item: RequirementItem, previousId?: string): void {
    const i = doc.items.findIndex(x => x.id === (previousId ?? item.id));
    if (i >= 0) {
        doc.items[i] = item;
    } else {
        doc.items.push(item);
    }
}

/** 开放问题：返回 false = 空问题，没记 */
export function addOpenQuestion(doc: RequirementsDoc, args: Record<string, unknown>): boolean {
    const q = String(args.question ?? '').trim();
    if (!q) {
        return false;
    }
    if (!doc.open.some(x => x.question === q)) {
        doc.open.push({ question: q, blocking: !!args.blocking });
    }
    return true;
}

/** 用户接受 agent 的提议 */
export function acceptRequirement(doc: RequirementsDoc, id: string): void {
    const i = doc.items.find(x => x.id === id);
    if (i) {
        i.status = 'confirmed';
        delete i.previous;
        delete i.quote_unverified;
        // workload 这一项确认了，就是这份规格的 workload
        if (i.id === 'workload' && i.value !== undefined && i.value !== null && i.value !== '') {
            doc.workload = String(i.value);
        }
    }
}

/** 用户拒绝 agent 的提议：新提的项删掉，改过的项恢复原样 */
export function rejectRequirement(doc: RequirementsDoc, id: string): void {
    const n = doc.items.findIndex(x => x.id === id);
    if (n < 0) {
        return;
    }
    const prev = doc.items[n].previous;
    if (prev) {
        doc.items[n] = prev;
    } else {
        doc.items.splice(n, 1);
    }
}

/** suggestFollowups 的入参：返回要显示的建议，或不显示的原因 */
export function parseFollowups(args: Record<string, unknown>): { list: string[] } | { message: string } {
    const raw = args.suggestions;
    if (raw !== undefined && !Array.isArray(raw)) {
        return { message: 'Nothing shown: "suggestions" must be an array of strings.' };
    }
    return { list: (raw ?? []).map(String).map(s => s.trim()).filter(Boolean).slice(0, 4) };
}
