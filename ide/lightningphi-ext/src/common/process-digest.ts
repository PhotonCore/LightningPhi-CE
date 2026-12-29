/**
 * chips.json schema 2 的 process 块摘要（设计稿 pdk-selection-and-siepic.md §3）。
 * digest = sha256( 规范化 JSON( process 块去掉 "digest" 键 ) )，小写十六进制。
 * 规范化 = Python json.dumps(sort_keys=True, ensure_ascii=False, separators=(",", ":"))；
 * process 块只允许字符串 / 整数 / 布尔 / null / 数组 / 对象（不含小数，免得两侧浮点写法不一致）。
 * 纯 TS 实现（common 目录前后端共用，不依赖 node:crypto）；Python 侧（dse scripts/common/chips.py）对拍 chips-schema2.snapshot.json 里的向量。
 */

function cmpCodePoints(a: string, b: string): number {
    // Python 按码点排序字符串；JS 默认按 UTF-16 码元，代理对与 U+E000–U+FFFF 的相对顺序不同
    const ia = a[Symbol.iterator](), ib = b[Symbol.iterator]();
    for (;;) {
        const x = ia.next(), y = ib.next();
        if (x.done || y.done) {
            return x.done && y.done ? 0 : x.done ? -1 : 1;
        }
        const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
        if (d) {
            return d;
        }
    }
}

function quote(s: string): string {
    // Python ensure_ascii=False：只转义 " \ 和控制字符（\b \f \n \r \t 用短写，其余 \u00xx 小写十六进制）
    let out = '"';
    for (const ch of s) {
        const c = ch.codePointAt(0)!;
        if (ch === '"') { out += '\\"'; }
        else if (ch === '\\') { out += '\\\\'; }
        else if (ch === '\n') { out += '\\n'; }
        else if (ch === '\r') { out += '\\r'; }
        else if (ch === '\t') { out += '\\t'; }
        else if (ch === '\b') { out += '\\b'; }
        else if (ch === '\f') { out += '\\f'; }
        else if (c < 0x20) { out += '\\u' + c.toString(16).padStart(4, '0'); }
        else { out += ch; }
    }
    return out + '"';
}

/** 规范化 JSON；遇到小数 / 非有限数 / undefined 抛错 */
export function canonicalJson(v: unknown): string {
    if (v === null) { return 'null'; }
    if (typeof v === 'boolean') { return v ? 'true' : 'false'; }
    if (typeof v === 'number') {
        if (!Number.isSafeInteger(v)) {
            throw new Error(`non-integer number ${v} is not allowed in a process block`);
        }
        return String(v === 0 ? 0 : v);
    }
    if (typeof v === 'string') { return quote(v); }
    if (Array.isArray(v)) { return `[${v.map(canonicalJson).join(',')}]`; }
    if (typeof v === 'object') {
        const o = v as Record<string, unknown>;
        return `{${Object.keys(o).sort(cmpCodePoints).map(k => `${quote(k)}:${canonicalJson(o[k])}`).join(',')}}`;
    }
    throw new Error(`unsupported value of type ${typeof v}`);
}

const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8(s: string): number[] {
    const out: number[] = [];
    for (const ch of s) {
        const c = ch.codePointAt(0)!;
        if (c < 0x80) { out.push(c); }
        else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 63)); }
        else if (c < 0x10000) { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
        else { out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
    }
    return out;
}

/** sha256（UTF-8 编码后），小写十六进制 */
export function sha256Hex(text: string): string {
    const bytes = utf8(text);
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) { bytes.push(0); }
    const hi = Math.floor(bitLen / 0x100000000), lo = bitLen >>> 0;
    for (const w of [hi, lo]) { bytes.push((w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255); }
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < bytes.length; off += 64) {
        for (let i = 0; i < 16; i++) {
            const j = off + i * 4;
            w[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 64; i++) {
            const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
            const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
            hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }
    return Array.from(h, x => x.toString(16).padStart(8, '0')).join('');
}

/** process 块的摘要：去掉 "digest" 键后规范化再 sha256 */
export function processDigest(block: Record<string, unknown>): string {
    const { digest: _digest, ...rest } = block;
    return sha256Hex(canonicalJson(rest));
}
