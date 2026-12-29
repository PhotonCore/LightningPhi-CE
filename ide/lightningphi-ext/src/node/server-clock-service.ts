import { injectable } from '@theia/core/shared/inversify';
import { ServerClockService } from '../common/server-clock-protocol';

@injectable()
export class ServerClockServiceImpl implements ServerClockService {
    async getServerTime(): Promise<number> {
        return Date.now();
    }
}
