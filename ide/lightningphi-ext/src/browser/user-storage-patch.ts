import type { FileSystemProvider } from '@theia/filesystem/lib/common/files';

type Delegating = Omit<FileSystemProvider, 'updateFile'> & {
    delegate?: FileSystemProvider;
    toUnderlyingResource?(resource: unknown): unknown;
    updateFile?: (...args: any[]) => Promise<unknown>;
    __updateFilePatched?: boolean;
};

export function patchUpdateFile(provider: FileSystemProvider): void {
    const p = provider as unknown as Delegating;
    if (p.__updateFilePatched || typeof p.toUnderlyingResource !== 'function' || typeof p.delegate?.updateFile !== 'function') {
        return;
    }
    p.__updateFilePatched = true;
    p.updateFile = (resource: unknown, changes: unknown, opts: unknown) =>
        (p.delegate!.updateFile as (...a: unknown[]) => Promise<unknown>)(p.toUnderlyingResource!(resource), changes, opts);
}
