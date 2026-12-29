import { covers, expect, test, useSharedIde } from '../support/fixtures';

/**
 * Pixel baselines are limited to what does not depend on the machine's fonts: the icon-only navigation bar (codicon icons ship with the
 * application). Text-heavy screens (Home cards, view empty states) were tried and dropped: the same build renders with different fallback fonts
 * and line breaks on different Linux images (confirmed between the development machine and a clean ubuntu:24.04 container with the Playwright
 * dependencies), so their baselines fail without any UI change. Their content is asserted structurally in the other specs instead.
 * Fixed viewport and dark theme; tolerance (maxDiffPixelRatio 2 %) is set in playwright.config.ts for icon anti-aliasing differences between CPUs.
 * Regenerate on Linux x86_64 (the CI platform) with `npm run test:e2e -- --update-snapshots visual`.
 */
test.describe('Visual baselines', () => {
    const getIde = useSharedIde();
    const shot = { animations: 'disabled' as const, caret: 'hide' as const };

    for (const [key, name] of [['home', 'nav-home.png'], ['simulation', 'nav-simulation.png']] as const) {
        test(`navigation bar with ${key} selected`, { annotation: covers(`view:${key}`) }, async () => {
            const ide = getIde();
            await ide.openView(key);
            // Move the pointer away: no hover highlight on a tab
            await ide.page.mouse.move(900, 600);
            await ide.page.waitForTimeout(400);
            await expect(ide.page.locator('.theia-app-left').first()).toHaveScreenshot(name, shot);
        });
    }
});
