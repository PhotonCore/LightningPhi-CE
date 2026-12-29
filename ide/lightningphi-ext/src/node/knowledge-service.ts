import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { FolderIndexStatus, FolderSource, KnowledgeHit, KnowledgeService } from '../common/knowledge-protocol';

const MAX_FILES = 4000;
const MAX_FILE_BYTES = 2 << 20;
/** 段落太长时按空行再切，每段大约这么多字符 */
const CHUNK_CHARS = 1600;
const SNIPPET_CHARS = 900;
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'out', '__pycache__']);
/** BM25 参数 */
const K1 = 1.2;
const B = 0.75;

interface Chunk {
    file: string;
    heading: string;
    line: number;
    text: string;
    /** 词 → 次数 */
    tf: Map<string, number>;
    len: number;
}

interface FileEntry {
    mtime: number;
    chunks: Chunk[];
}

interface SourceIndex {
    files: Map<string, FileEntry>;
    /** 词 → 含它的段落数 */
    df: Map<string, number>;
    chunks: Chunk[];
    avgLen: number;
    indexedAt: string;
}

/**
 * 分词：英文 / 数字 / 下划线连成的词（小写，snake_case 另外拆开），中日韩文字按相邻两字（二元组）切，单个字也算一个词。
 * DSE 的文档大多是中文，没有分词器时二元组是 BM25 的常用做法。
 */
export function tokenize(text: string): string[] {
    const out: string[] = [];
    for (const m of text.toLowerCase().matchAll(/[a-z0-9_]+|[㐀-鿿豈-﫿]+/g)) {
        const t = m[0];
        if (/^[a-z0-9_]/.test(t)) {
            if (t.length >= 2 || /\d/.test(t)) {
                out.push(t);
            }
            if (t.includes('_')) {
                out.push(...t.split('_').filter(p => p.length >= 2));
            }
        } else {
            for (let i = 0; i < t.length; i++) {
                if (i + 1 < t.length) {
                    out.push(t.slice(i, i + 2));
                } else if (t.length === 1) {
                    out.push(t);
                }
            }
        }
    }
    return out;
}

/** Markdown 按标题切段；没有标题的文件整篇一段；长段按空行再切 */
function chunkMarkdown(file: string, text: string): Chunk[] {
    const lines = text.split(/\r?\n/);
    const chunks: Chunk[] = [];
    const stack: string[] = [];
    let start = 0;
    let body: string[] = [];
    let inFence = false;
    const flush = () => {
        const heading = stack.filter(Boolean).join(' > ');
        let part: string[] = [];
        let partStart = start;
        const emit = () => {
            const t = part.join('\n').trim();
            if (t) {
                const tokens = tokenize(`${heading}\n${t}`);
                const tf = new Map<string, number>();
                tokens.forEach(k => tf.set(k, (tf.get(k) ?? 0) + 1));
                chunks.push({ file, heading, line: partStart + 1, text: t, tf, len: tokens.length });
            }
        };
        body.forEach((l, i) => {
            part.push(l);
            if (part.join('\n').length > CHUNK_CHARS && l.trim() === '') {
                emit();
                part = [];
                partStart = start + i + 1;
            }
        });
        emit();
    };
    lines.forEach((l, i) => {
        if (/^\s*(```|~~~)/.test(l)) {
            inFence = !inFence;
        }
        const h = !inFence && /^(#{1,6})\s+(.*)$/.exec(l);
        if (h) {
            flush();
            const level = h[1].length;
            stack.length = level - 1;
            stack[level - 1] = h[2].trim();
            start = i;
            body = [l];
        } else {
            body.push(l);
        }
    });
    flush();
    return chunks;
}

/**
 * 内置知识库（ P4）：文件夹知识源按 Markdown 标题切段，BM25 检索。
 * 索引在内存里，按文件修改时间增量更新（每次检索前核对，没变的文件不重读）。
 */
@injectable()
export class KnowledgeServiceImpl implements KnowledgeService {

    protected readonly indexes = new Map<string, SourceIndex>();

    async index(root: string, sources: FolderSource[]): Promise<FolderIndexStatus[]> {
        const out: FolderIndexStatus[] = [];
        for (const s of sources) {
            try {
                const idx = await this.build(root, s);
                out.push({ name: s.name, docs: idx.files.size, chunks: idx.chunks.length, indexedAt: idx.indexedAt });
            } catch (e) {
                out.push({ name: s.name, docs: 0, chunks: 0, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return out;
    }

    async search(root: string, sources: FolderSource[], query: string, limit = 6, source?: string): Promise<KnowledgeHit[]> {
        const terms = [...new Set(tokenize(query))];
        if (!terms.length) {
            return [];
        }
        const hits: KnowledgeHit[] = [];
        for (const s of sources.filter(x => !source || x.name === source)) {
            const idx = await this.build(root, s).catch(() => undefined);
            if (!idx || !idx.chunks.length) {
                continue;
            }
            const n = idx.chunks.length;
            for (const c of idx.chunks) {
                let score = 0;
                for (const t of terms) {
                    const f = c.tf.get(t);
                    if (!f) {
                        continue;
                    }
                    const df = idx.df.get(t) ?? 0;
                    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
                    score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * c.len / idx.avgLen));
                }
                if (score > 0) {
                    hits.push({ source: s.name, file: c.file, heading: c.heading, line: c.line, score: Math.round(score * 100) / 100,
                        text: c.text.length > SNIPPET_CHARS ? `${c.text.slice(0, SNIPPET_CHARS)}…` : c.text });
                }
            }
        }
        return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(limit, 20)));
    }

    /** 建立或增量更新一个源的索引 */
    protected async build(root: string, s: FolderSource): Promise<SourceIndex> {
        const dir = path.resolve(root, s.path);
        if (!dir.startsWith(root)) {
            throw new Error(`${s.path} is outside the workspace`);
        }
        const exts = (s.extensions?.length ? s.extensions : ['.md']).map(e => e.toLowerCase());
        const key = `${dir}\u0000${exts.join(',')}`;
        const prev = this.indexes.get(key);
        const found = new Map<string, number>();
        const walk = async (d: string) => {
            for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
                if (found.size >= MAX_FILES) {
                    return;
                }
                const p = path.join(d, e.name);
                if (e.isDirectory()) {
                    if (!e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) {
                        await walk(p);
                    }
                } else if (e.isFile() && exts.some(x => e.name.toLowerCase().endsWith(x))) {
                    const st = await fs.promises.stat(p).catch(() => undefined);
                    if (st && st.size <= MAX_FILE_BYTES) {
                        found.set(p, st.mtimeMs);
                    }
                }
            }
        };
        if (!fs.existsSync(dir)) {
            throw new Error(`${s.path} does not exist in the workspace`);
        }
        await walk(dir);
        const unchanged = prev && prev.files.size === found.size && [...found].every(([f, m]) => prev.files.get(f)?.mtime === m);
        if (prev && unchanged) {
            return prev;
        }
        const files = new Map<string, FileEntry>();
        for (const [f, mtime] of found) {
            const old = prev?.files.get(f);
            if (old && old.mtime === mtime) {
                files.set(f, old);
                continue;
            }
            const text = await fs.promises.readFile(f, 'utf8').catch(() => '');
            files.set(f, { mtime, chunks: chunkMarkdown(path.relative(root, f), text) });
        }
        const chunks = [...files.values()].flatMap(e => e.chunks);
        const df = new Map<string, number>();
        for (const c of chunks) {
            for (const t of c.tf.keys()) {
                df.set(t, (df.get(t) ?? 0) + 1);
            }
        }
        const idx: SourceIndex = {
            files, df, chunks, avgLen: chunks.reduce((a, c) => a + c.len, 0) / Math.max(1, chunks.length), indexedAt: new Date().toISOString(),
        };
        this.indexes.set(key, idx);
        return idx;
    }
}
