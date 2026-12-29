/**
 * IDE 后端的时钟（契约 §11.4）：stage.json 的 updated 是写入方的时钟，
 * 写入方通常与 IDE 后端同机 / 同容器，所以过期判据拿「后端时钟」而不是浏览器时钟去比。
 */
export const SERVER_CLOCK_SERVICE_PATH = '/services/lightningflow/server-clock';
export const ServerClockService = Symbol('ServerClockService');

export interface ServerClockService {
    /** 后端当前时间，UTC 毫秒（Date.now()） */
    getServerTime(): Promise<number>;
}

/**
 * 后端时钟比浏览器时钟快多少毫秒。请求发出 t0、收到应答 t1（浏览器时钟），后端在这中间的某刻读到 serverNow；
 * 取往返的中点估计，误差不超过 (t1 - t0) / 2。浏览器时钟 + offset = 后端时钟
 */
export function clockOffset(t0: number, serverNow: number, t1: number): number {
    return serverNow - (t0 + t1) / 2;
}
