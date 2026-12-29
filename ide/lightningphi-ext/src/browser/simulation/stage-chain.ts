/** 一次「运行到此环节」：按依赖顺序依次启动，失败即停，不隐式重试。纯逻辑，启动与等结果由调用方给 */
export interface StageChain {
    target: string;
    plan: string[];
    /** 正在跑的环节；结束（成功 / 失败 / 停止）后为空 */
    current?: string;
    done: boolean;
    /** 失败 / 停止时停在的环节与原因 */
    failed?: { stage: string; message: string };
    cancelled?: boolean;
}

export interface StageOutcome {
    ok: boolean;
    message?: string;
}

/** 逐个环节执行 chain.plan：launch 启动并等到该环节结束；没 ok（或启动抛异常、被取消）就停在那里 */
export async function executeChain(chain: StageChain, launch: (id: string) => Promise<StageOutcome>, onChange: () => void): Promise<StageChain> {
    try {
        for (const id of chain.plan) {
            chain.current = id;
            onChange();
            let result: StageOutcome;
            try {
                result = await launch(id);
            } catch (e) {
                result = { ok: false, message: e instanceof Error ? e.message : String(e) };
            }
            if (!result.ok || chain.cancelled) {
                chain.failed = { stage: id, message: result.message ?? 'Stopped.' };
                break;
            }
        }
    } finally {
        chain.current = undefined;
        chain.done = true;
        onChange();
    }
    return chain;
}
