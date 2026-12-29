/**
 * 参数对话框的预填：params 是表单取值，unmapped 是原参数里表单放不下的部分。
 * 预填来自别处（别的环节交接、需求表、参照条目 / 参照运行）时由 SimRunExtension 给出；基础侧只认这个形状。
 */
export interface StagePrefill {
    from: string;
    params: Record<string, unknown>;
    unmapped?: string[];
    /** 来源里有、表单也有对应字段，但没法照抄的项（没确认、单位 / 比较符 / 值对不上）：每项带原因 */
    unusable?: string[];
    /** 预填取自一份参照（条目或运行）时给：label 是它的名字；matches 判断表单此刻的取值是否仍与参照一致（取值不合格时 undefined） */
    reference?: {
        label: string;
        /** 取值与参照不一致时，接在 “These parameters differ from <label>” 后面的文字（含句号；缺省 “.”） */
        differNote?: string;
        matches(params: Record<string, unknown> | undefined): boolean | undefined;
    };
}

export interface PrefillResult {
    /** 环节该用的预填；来源没有它的参数（或来源不管这个环节）时没有 */
    prefill?: StagePrefill;
    /** 来源里这个环节用过、但没法照抄的原因（要手工填） */
    gap?: string;
}
