/**
 * Console errors the suite tolerates in every test. Each entry needs a reason; add test-specific
 * exceptions with `allowConsole(testInfo, pattern, reason)` instead of widening this list.
 */
export const GLOBAL_CONSOLE_ALLOW: Array<{ pattern: RegExp; reason: string }> = [];
