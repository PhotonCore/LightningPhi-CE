import { prerequisites } from './env';

/** Fail fast with one readable message when the build or an install step is missing. */
export default async function globalSetup(): Promise<void> {
    const missing = prerequisites();
    if (missing.length) {
        throw new Error(`CE e2e prerequisites missing:\n  - ${missing.join('\n  - ')}`);
    }
}
