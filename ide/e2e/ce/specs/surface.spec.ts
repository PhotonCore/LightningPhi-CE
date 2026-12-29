import * as fs from 'fs';
import { SURFACE_FILE } from '../support/env';
import { expect, test } from '../support/fixtures';
import { enumerateSurface } from '../support/surface';

/**
 * Drift check: enumerate the running application and compare with the committed surface.json.
 * A new view, command, menu entry, toolbar button, setting, stage or Home card shows up here first; the fix is to regenerate
 * (`npm run test:e2e:surface`), review the diff and add specs for the new items (coverage-guard.spec.ts then demands them).
 */
test('the live UI surface equals surface.json', async ({ ide }) => {
    const live = await enumerateSurface(ide);
    const committed = JSON.parse(fs.readFileSync(SURFACE_FILE, 'utf8')) as { items: Array<{ id: string }> };
    const liveIds = live.items.map(i => i.id);
    const committedIds = committed.items.map(i => i.id);
    expect({
        added: liveIds.filter(id => !committedIds.includes(id)),
        removed: committedIds.filter(id => !liveIds.includes(id)),
    }, 'surface items added to / removed from the UI since surface.json was generated; run `npm run test:e2e:surface`, review, add specs').toEqual({ added: [], removed: [] });
});
