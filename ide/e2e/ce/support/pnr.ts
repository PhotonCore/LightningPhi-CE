import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { CORE_DIR, FIXTURES } from './env';
import { gdsWithRects, lypFor } from './gds';
import { accept, expectStageState, field, stageRun } from './sim';

/** Shared by the pnr specs: the registry with the real pnr entry (command = stub), the stub's fixture files, and the sequencer step that precedes pnr */
export const LAYERS = [
    { name: 'met1.drawing', layer: 68, datatype: 20, color: '#ff8000' },
    { name: 'li1.drawing', layer: 67, datatype: 20, color: '#00c0ff' },
];
export const rects = [
    { layer: 68, datatype: 20, x0: 0, y0: 0, x1: 40000, y1: 20000 },
    { layer: 67, datatype: 20, x0: 5000, y0: 5000, x1: 30000, y1: 15000 },
];

/** The core registry plus the pnr entry of the real registry (command replaced by the stub; its `export` predecessor is not in the CE registry, `sequencer` is) */
export function registryWithPnr(env = 'container'): string {
    const reg = JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'scripts', 'common', 'flow-stages.json'), 'utf8'));
    const pnr = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'pnr', 'pnr-stage.json'), 'utf8'));
    reg.artifacts.pnr_result ??= { label: 'Physical implementation result', origin: 'stage' };
    reg.artifacts.sta_result ??= { label: 'Static timing result', origin: 'stage' };
    reg.artifacts.layout_gds ??= { label: 'Layout (GDS)', origin: 'stage' };
    const entry = { ...pnr, after: pnr.after.filter((id: string) => id === 'sequencer'), env };
    // A tree whose registry already carries the real pnr entry (with the artifacts only it references): replace that entry
    const at = reg.stages.findIndex((s: { id: string }) => s.id === 'pnr');
    if (at >= 0) {
        const kinds = (st: { inputs?: Array<{ kind: string }>; outputs?: Array<{ kind: string }> }) => [...(st.inputs ?? []), ...(st.outputs ?? [])].map(x => x.kind);
        const replaced = reg.stages[at];
        reg.stages[at] = entry;
        // Artifacts that only the replaced entry used would be unreferenced (the registry refuses that)
        const used = new Set(reg.stages.flatMap(kinds));
        for (const k of kinds(replaced).filter(k => !used.has(k))) {
            delete reg.artifacts[k];
        }
    } else {
        reg.stages.push(entry);
    }
    return JSON.stringify(reg, null, 1);
}

export const workspaceFiles = (backend: string, staCase?: string, env?: string): Record<string, string | Buffer> => ({
    'scripts/common/flow-stages.json': registryWithPnr(env),
    'scripts/e2e_pnr_stub.py': fs.readFileSync(path.join(FIXTURES, 'pnr', 'e2e_pnr_stub.py')),
    'scripts/e2e_pnr_backend.txt': backend,
    'scripts/e2e_pnr_fixture/small/gds.bin': gdsWithRects('seq_top', rects),
    'scripts/e2e_pnr_fixture/small/6_final.lyp': lypFor(LAYERS),
    // About 1.3 MB: above the 1 MB threshold this workspace sets
    'scripts/e2e_pnr_fixture/big/gds.bin': gdsWithRects('big_top', rects, 20_000),
    'scripts/e2e_pnr_fixture/big/6_final.lyp': lypFor(LAYERS),
    ...(staCase ? { 'scripts/e2e_sta_case.txt': staCase } : {}),
    '.ide/settings.json': JSON.stringify({ 'lightningflow.layout.largeFileMb': 1 }),
});

/** The first step of the example: the sequencer stage of the run (real tools); pnr follows it in the list and needs its RTL */
export async function runSequencer(page: Page): Promise<void> {
    await stageRun(page, 'sequencer').click();
    await field(page, 'channels').locator('input').fill('2');
    await accept(page).click();
    await expectStageState(page, 'sequencer', 'ready');
}
