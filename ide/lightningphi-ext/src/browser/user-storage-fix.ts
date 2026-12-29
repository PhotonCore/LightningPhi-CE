import { injectable } from '@theia/core/shared/inversify';
import { FileService, FileServiceContribution } from '@theia/filesystem/lib/browser/file-service';
import { patchUpdateFile } from './user-storage-patch';

/**
 * Theia 的 user-storage 提供者在 updateFile 上漏了地址转换（其余方法都转成配置目录下的 file: 地址）：
 * 改用户设置时 `user-storage:/user/settings.json` 原样送到后端，装机版的文件范围检查按越界拒绝（EACCES），
 * 控制台报错后 Theia 退回整文件写入才保存成功。这里补上转换，让增量写入走正确的 file: 地址；范围检查不放宽。
 */
@injectable()
export class UserStorageUpdateFix implements FileServiceContribution {

    registerFileSystemProviders(service: FileService): void {
        service.onDidChangeFileSystemProviderRegistrations(e => {
            if (e.added && e.scheme === 'user-storage' && e.provider) {
                patchUpdateFile(e.provider);
            }
        });
    }
}
