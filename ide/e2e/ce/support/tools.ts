import * as fs from 'fs';
import * as path from 'path';
import { SCRATCH } from './env';

/**
 * A PATH that lacks the given executables: a directory of symlinks to every executable found on the current PATH
 * except those names. Used to simulate a missing ngspice / iverilog / klayout without touching the system.
 */
export function pathWithout(...names: string[]): string {
    const dir = path.join(SCRATCH, `path-without-${names.join('-')}`);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        const skip = new Set(names);
        for (const d of (process.env.PATH ?? '').split(path.delimiter)) {
            let entries: string[] = [];
            try { entries = fs.readdirSync(d); } catch { continue; }
            for (const e of entries) {
                const link = path.join(dir, e);
                if (skip.has(e) || fs.existsSync(link)) {
                    continue;
                }
                try { fs.symlinkSync(path.join(d, e), link); } catch { /* raced or unreadable */ }
            }
        }
    }
    return dir;
}

/**
 * A PATH with a fake `klayout` in front: `klayout -b -v` prints `KLayout <version>`; any other call (a DRC deck run) writes a partial report to the
 * `report=` variable, prints `message` on stderr and exits 1. Calls are appended to `<dir>/calls.log`. Everything else on the PATH stays usable.
 */
export function pathWithFakeKlayout(name: string, version: string, message: string): { path: string; calls: () => string[] } {
    const dir = path.join(SCRATCH, `fake-klayout-${name}`);
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    const script = path.join(dir, 'bin', 'klayout');
    fs.writeFileSync(script, [
        '#!/bin/bash',
        `echo "$@" >> ${path.join(dir, 'calls.log')}`,
        `if [ "$1 $2" = "-b -v" ]; then echo "KLayout ${version}"; exit 0; fi`,
        'for a in "$@"; do case "$a" in report=*) printf \'<partial/>\' > "${a#report=}";; esac; done',
        `cat ${path.join(dir, 'message.txt')} >&2`,
        'exit 1',
    ].join('\n') + '\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'message.txt'), message + '\n');
    const rest = pathWithout('klayout');
    return { path: `${path.join(dir, 'bin')}${path.delimiter}${rest}`, calls: () => fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [] };
}

/** A minimal valid GDSII stream (one cell "TOP" with one 1 µm square on layer 8/0): the suite keeps no binary fixtures. */
export function minimalGds(): Buffer {
    const rec = (type: number, dtype: number, data: Buffer = Buffer.alloc(0)): Buffer => {
        const head = Buffer.alloc(4);
        head.writeUInt16BE(4 + data.length, 0);
        head[2] = type;
        head[3] = dtype;
        return Buffer.concat([head, data]);
    };
    const i16 = (...v: number[]) => { const b = Buffer.alloc(v.length * 2); v.forEach((x, i) => b.writeInt16BE(x, i * 2)); return b; };
    const i32 = (...v: number[]) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeInt32BE(x, i * 4)); return b; };
    const dates = i16(2026, 12, 26, 10, 0, 0, 2026, 12, 26, 10, 0, 0);
    const ascii = (s: string) => Buffer.from(s.length % 2 ? s + '\0' : s, 'latin1');
    return Buffer.concat([
        rec(0x00, 0x02, i16(600)), rec(0x01, 0x02, dates), rec(0x02, 0x06, ascii('LIB')),
        // UNITS: 0.001 user units per database unit, 1e-9 m per database unit (GDS excess-64 reals)
        rec(0x03, 0x05, Buffer.from('3e4189374bc6a7ef3944b82fa09b5a54', 'hex')),
        rec(0x05, 0x02, dates), rec(0x06, 0x06, ascii('TOP')),
        rec(0x08, 0x00), rec(0x0d, 0x02, i16(8)), rec(0x0e, 0x02, i16(0)), rec(0x10, 0x03, i32(0, 0, 1000, 0, 1000, 1000, 0, 1000, 0, 0)), rec(0x11, 0x00),
        rec(0x07, 0x00), rec(0x04, 0x00),
    ]);
}
