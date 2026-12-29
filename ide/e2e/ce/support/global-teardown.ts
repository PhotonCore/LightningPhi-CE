import * as fs from 'fs';
import { SCRATCH } from './env';

export default async function globalTeardown(): Promise<void> {
    if (!process.env.E2E_KEEP) {
        fs.rmSync(SCRATCH, { recursive: true, force: true });
    }
}
