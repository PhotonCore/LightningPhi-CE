/**
 * 大版图护栏（设计稿 ce-physical-design-and-pdk-layout.md 2.5）：GDS 超过阈值时 Layout 视图先提示再打开，不静默卡死。
 * 纯函数，前后端共用，不依赖 Theia。
 */

/** 设置项：超过多少 MB 先提示 */
export const LARGE_LAYOUT_MB_PREF = 'lightningflow.layout.largeFileMb';
/** 缺省 200 MB（设计稿的假设值，P0 实测后定） */
export const LARGE_LAYOUT_MB_DEFAULT = 200;

/** 设置值不合格（非有限数、≤ 0）按缺省处理 */
export function largeLayoutBytes(mb: unknown): number {
    const v = typeof mb === 'number' && Number.isFinite(mb) && mb > 0 ? mb : LARGE_LAYOUT_MB_DEFAULT;
    return v * 1024 * 1024;
}

/** 大小未知（stat 失败）不拦；恰好等于阈值不算超 */
export function isLargeLayout(bytes: number | undefined, mb: unknown): boolean {
    return bytes !== undefined && bytes > largeLayoutBytes(mb);
}

export function formatMb(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}
