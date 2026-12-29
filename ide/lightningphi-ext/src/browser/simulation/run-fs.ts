import { FileUri } from '@theia/core/lib/common/file-uri';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { RunFs } from './run-stage-load';

/** 用 Theia FileService 实现读运行目录的最小接口；目录 / 文件不存在按没有处理 */
export function fileServiceRunFs(fileService: FileService): RunFs {
    return {
        listDirs: async dir => {
            try {
                const stat = await fileService.resolve(FileUri.create(dir));
                return (stat.children ?? []).filter(c => c.isDirectory).map(c => c.name);
            } catch {
                return [];
            }
        },
        mtimeMs: async path => {
            try {
                return (await fileService.resolve(FileUri.create(path), { resolveMetadata: true })).mtime;
            } catch {
                return undefined;
            }
        },
        readText: async path => {
            const uri: URI = FileUri.create(path);
            return await fileService.exists(uri) ? (await fileService.read(uri)).value.toString() : undefined;
        },
    };
}
