/**
 * chips.json 的 process.confirmed.by 记谁：基础侧（公开版）固定记中性值 DEFAULT_PROCESS_SIGNER，不读 git 署名——
 * chips.json 通常会进版本库、随项目分享，git 用户名是个人信息，不该被界面选 PDK 这个动作悄悄写进去。
 * 商业侧（带审计）绑定 ProcessSigner，返回有效的 git 署名。
 */
export const ProcessSigner = Symbol('ProcessSigner');
export interface ProcessSigner {
    /** 工作区（后端路径）里当前的署名；没有就 undefined（调用方记缺省值） */
    name(root: string): Promise<string | undefined>;
}
export const DEFAULT_PROCESS_SIGNER = 'user';

/** 没绑定签名者（公开版）或取不到名字时一律记中性值 */
export async function resolveProcessSigner(signer: ProcessSigner | undefined, root: string): Promise<string> {
    try {
        return (await signer?.name(root))?.trim() || DEFAULT_PROCESS_SIGNER;
    } catch {
        return DEFAULT_PROCESS_SIGNER;
    }
}
