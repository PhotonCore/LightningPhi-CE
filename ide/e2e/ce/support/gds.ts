/**
 * A tiny GDSII writer for fixtures: one top cell with axis-aligned rectangles on named layers, no tools needed.
 * Used where a test needs a real, loadable layout file but not the tool that would normally make it.
 */

export interface Rect { layer: number; datatype: number; x0: number; y0: number; x1: number; y1: number }

const rec = (type: number, dtype: number, data: Buffer = Buffer.alloc(0)): Buffer => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(4 + data.length, 0);
    head.writeUInt8(type, 2);
    head.writeUInt8(dtype, 3);
    return Buffer.concat([head, data]);
};
const i16 = (...v: number[]) => { const b = Buffer.alloc(2 * v.length); v.forEach((x, i) => b.writeInt16BE(x, 2 * i)); return b; };
const i32 = (...v: number[]) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeInt32BE(x, 4 * i)); return b; };
const str = (s: string) => Buffer.from(s.length % 2 ? `${s}\0` : s, 'latin1');
/** GDSII 8-byte real: sign + excess-64 base-16 exponent + 56-bit mantissa */
const real8 = (v: number): Buffer => {
    const b = Buffer.alloc(8);
    if (v === 0) {
        return b;
    }
    let exp = 0;
    let m = Math.abs(v);
    while (m >= 1) { m /= 16; exp++; }
    while (m < 1 / 16) { m *= 16; exp--; }
    b.writeUInt8((v < 0 ? 0x80 : 0) | (exp + 64), 0);
    let frac = BigInt(Math.round(m * 2 ** 56));
    for (let i = 7; i >= 1; i--) { b.writeUInt8(Number(frac & 0xffn), i); frac >>= 8n; }
    return b;
};

/** Rectangles in database units of 1 nm (1 user unit = 1 µm) inside the cell `top` */
export function gdsWithRects(top: string, rects: Rect[], padRects = 0): Buffer {
    const date = i16(2026, 12, 29, 0, 0, 0, 2026, 12, 29, 0, 0, 0);
    const parts: Buffer[] = [
        rec(0x00, 0x02, i16(600)), rec(0x01, 0x02, date), rec(0x02, 0x06, str('FIXTURE')),
        rec(0x03, 0x05, Buffer.concat([real8(0.001), real8(1e-9)])),
        rec(0x05, 0x02, date), rec(0x06, 0x06, str(top)),
    ];
    const boundary = (r: Rect) => [
        rec(0x08, 0x00), rec(0x0d, 0x02, i16(r.layer)), rec(0x0e, 0x02, i16(r.datatype)),
        rec(0x10, 0x03, i32(r.x0, r.y0, r.x1, r.y0, r.x1, r.y1, r.x0, r.y1, r.x0, r.y0)), rec(0x11, 0x00),
    ];
    for (const r of rects) { parts.push(...boundary(r)); }
    // Many small shapes on the first layer make the file as large as a test needs (a size guard has no other way to be reached)
    const base = rects[0];
    for (let i = 0; i < padRects; i++) {
        const x = (i % 1000) * 40;
        const y = Math.floor(i / 1000) * 40;
        parts.push(...boundary({ layer: base.layer, datatype: base.datatype, x0: x, y0: y, x1: x + 20, y1: y + 20 }));
    }
    parts.push(rec(0x07, 0x00), rec(0x04, 0x00));
    return Buffer.concat(parts);
}

/** KLayout layer-properties file: one named, coloured entry per layer */
export function lypFor(layers: Array<{ name: string; layer: number; datatype: number; color: string }>): string {
    return `<?xml version="1.0" encoding="utf-8"?>\n<layer-properties>\n${layers.map(l => ` <properties>
  <frame-color>${l.color}</frame-color>
  <fill-color>${l.color}</fill-color>
  <frame-brightness>0</frame-brightness>
  <fill-brightness>0</fill-brightness>
  <dither-pattern>I1</dither-pattern>
  <valid>true</valid>
  <visible>true</visible>
  <transparent>false</transparent>
  <width>1</width>
  <marked>false</marked>
  <animation>0</animation>
  <name>${l.name} - ${l.layer}/${l.datatype}</name>
  <source>${l.layer}/${l.datatype}@1</source>
 </properties>`).join('\n')}\n</layer-properties>\n`;
}

export interface GdsSummary { cells: string[]; top: string[]; layers: Array<[number, number]> }

/** Cells, top cells (never instantiated by another cell) and drawn layer/datatype pairs of a GDSII file */
export function summarizeGds(buf: Buffer): GdsSummary {
    const cells: string[] = [];
    const used = new Set<string>();
    const layers = new Map<string, [number, number]>();
    let layer = -1;
    let inShape = false;
    for (let o = 0; o + 4 <= buf.length;) {
        const len = buf.readUInt16BE(o);
        if (len < 4) {
            break;
        }
        const type = buf.readUInt8(o + 2);
        const data = buf.subarray(o + 4, o + len);
        const text = () => data.toString('latin1').replace(/\0+$/, '');
        switch (type) {
            case 0x06: cells.push(text()); break;                      // STRNAME
            case 0x12: used.add(text()); break;                        // SNAME (SREF / AREF)
            case 0x08: case 0x09: case 0x2d: inShape = true; layer = -1; break; // BOUNDARY / PATH / BOX
            case 0x0d: layer = data.readInt16BE(0); break;             // LAYER
            case 0x0e:                                                 // DATATYPE
                if (inShape && layer >= 0) {
                    layers.set(`${layer}/${data.readInt16BE(0)}`, [layer, data.readInt16BE(0)]);
                }
                break;
            case 0x11: inShape = false; break;                         // ENDEL
        }
        o += len;
    }
    return { cells, top: cells.filter(c => !used.has(c)), layers: [...layers.values()] };
}

/**
 * Layer name and `layer/datatype` of every entry of a .lyp file. The name is the `<name>` element, or, when that is empty,
 * the leading word of `<source>` (`Metal1 34/0@1`, the form of the gf180mcuD platform file). A `- 68/20` suffix on a name is dropped.
 */
export function readLyp(xml: string): Array<{ name: string; layer: number; datatype: number }> {
    const out: Array<{ name: string; layer: number; datatype: number }> = [];
    for (const block of xml.split('<properties>').slice(1)) {
        const src = /<source>\s*(?:(\S+)\s+)?(\d+)\/(\d+)/.exec(block);
        const name = (/<name>([^<]*)<\/name>/.exec(block)?.[1] || src?.[1] || '').replace(/\s+-\s+\d+\/\d+$/, '').trim();
        if (name && src) {
            out.push({ name, layer: Number(src[2]), datatype: Number(src[3]) });
        }
    }
    return out;
}
