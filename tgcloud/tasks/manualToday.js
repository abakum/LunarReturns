import { runManualToday } from '../lib/manual-today.js';
import { withUpdateLog } from '../lib/update-log.js';

export default withUpdateLog('task', (input, _ctx, journal) => runManualToday(input, journal));
