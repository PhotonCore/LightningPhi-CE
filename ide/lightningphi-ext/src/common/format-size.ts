/** 十进制单位（与 GB = 1e9 一致）；三位有效数字 */
export function formatBytes(n: number): string {
    const units = ['B', 'kB', 'MB', 'GB', 'TB'];
    let v = n;
    let i = 0;
    while (v >= 1000 && i < units.length - 1) {
        v /= 1000;
        i++;
    }
    return `${i === 0 ? v : Number(v.toPrecision(3))} ${units[i]}`;
}

export function formatGb(gb: number): string {
    return `${Number(gb.toPrecision(4))} GB`;
}
