import { handleCallback } from '../handlers/callback_query.js';
import { handleMessage } from '../handlers/message.js';
import { runFileExport } from '../lib/file-export-job.js';
import { withUpdateLog } from '../lib/update-log.js';

export default withUpdateLog('task', (input, _ctx, journal) =>
    runFileExport(input, journal, { message: handleMessage, callback: handleCallback }));
