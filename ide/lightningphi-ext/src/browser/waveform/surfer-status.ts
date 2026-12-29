import { SURFER_BASE_PATH } from '../../common/waveform-protocol';

let available: Promise<boolean> | undefined;

/**
 * 后端有没有 Surfer 的 web 版（plugins/ 下，`npm run plugins` 装）。问后端的 status 接口：
 * 没装时直接去加载 Surfer 页面会 404，在控制台留一条错误。查到的结果缓存到页面重新加载。
 */
export function surferAvailable(): Promise<boolean> {
    available ??= fetch(`${SURFER_BASE_PATH}status`, { credentials: 'same-origin', cache: 'no-store' })
        .then(r => r.ok ? r.json() as Promise<{ available?: boolean }> : { available: false })
        .then(s => s.available === true, () => false);
    return available;
}
