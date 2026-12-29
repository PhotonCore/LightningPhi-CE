/** 后端托管的 Surfer web 版入口（与 IDE 同源，不依赖 webview 子域名） */
export const SURFER_BASE_PATH = '/lightningflow/surfer/';
/** 读取波形文件：`?path=<绝对路径>`，只允许下面的扩展名 */
export const WAVEFORM_FILE_ROUTE = '/lightningflow/waveform';
export const WAVEFORM_EXTENSIONS = ['.vcd', '.fst', '.ghw'];
/** Surfer iframe 初始化完成后发给宿主页面的消息 */
export const SURFER_READY_COMMAND = 'lf-surfer-ready';

export function isWaveformPath(path: string): boolean {
    const lower = path.toLowerCase();
    return WAVEFORM_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/**
 * 打开波形时让 Surfer 先做的设置（ P2）：commands 是 Surfer 的命令（每行一条，同 .sucl 命令文件），
 * timeUnit 是 Surfer 的 TimeUnit（NanoSeconds……）。通过 OpenerOptions 的 surfer 字段传给打开处理器
 */
export interface SurferSetup {
    commands?: string[];
    timeUnit?: 'FemtoSeconds' | 'PicoSeconds' | 'NanoSeconds' | 'MicroSeconds' | 'MilliSeconds' | 'Seconds';
}

/** 模拟波形（scope 下都是实数信号）：按顺序加进来，前 26 个画成模拟曲线（item_focus 用字母编号），缩放到全程 */
export function analogSetup(scope: string, signals: string[], span?: number): SurferSetup {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const shown = signals.slice(0, letters.length);
    const commands = [
        ...signals.map(s => `variable_add ${scope}.${s}`),
        ...shown.flatMap((_, i) => [`item_focus ${letters[i]}`, 'item_set_analog interpolated', 'item_set_height 3']),
        'item_unfocus', 'zoom_fit',
    ];
    const timeUnit: SurferSetup['timeUnit'] = span === undefined ? undefined : span < 1e-9 ? 'PicoSeconds' : span < 1e-6 ? 'NanoSeconds'
        : span < 1e-3 ? 'MicroSeconds' : span < 1 ? 'MilliSeconds' : 'Seconds';
    return { commands, timeUnit };
}
