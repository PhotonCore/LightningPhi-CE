import { OS } from '@theia/core/lib/common/os';
import URI from '@theia/core/lib/common/uri';

/**
 * 把 file URI 转成「后端所在 OS」风格的路径，用于传给后端 RPC。
 * FileUri.fsPath 按浏览器 UA 判断 OS，Windows 浏览器连 Linux 后端会得到反斜杠路径。
 */
export function backendFsPath(uri: URI | string): string {
    const path = (typeof uri === 'string' ? new URI(uri) : uri).path.toString();
    if (!OS.backend.isWindows) {
        return path;
    }
    const win = path.replace(/^\/([a-zA-Z]:)/, '$1').replace(/\//g, '\\');
    return /^[a-zA-Z]:$/.test(win) ? `${win}\\` : win;
}
