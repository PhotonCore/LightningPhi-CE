import * as fs from 'fs';
import { SURFACE_FILE } from '../support/env';
import { expect, test } from '../support/fixtures';
import { enumerateSurface } from '../support/surface';

/** Regenerates surface.json (`npm run e2e:surface`). Skipped in normal runs. */
test.skip(!process.env.E2E_GEN_SURFACE, 'only runs with E2E_GEN_SURFACE=1');

test('generate surface.json', async ({ ide }) => {
    const surface = await enumerateSurface(ide);
    fs.writeFileSync(SURFACE_FILE, JSON.stringify(surface, null, 2) + '\n');
    expect(surface.items.length).toBeGreaterThan(20);
});
