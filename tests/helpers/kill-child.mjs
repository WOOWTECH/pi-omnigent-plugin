// Run by tests/replace.test.mjs and killed there: an installation whose uv (a stand-in) stops in the middle
// of the install. It says HANGING when the old copy is set aside and the new one half written, and then
// waits for the SIGKILL that stands in for a crash, a restart of the machine or an out-of-memory kill.
import { installDependencies } from '../../src/installer.mjs';
import { standInUv, worldOptions } from './fake-world.mjs';

const [state, update = 'boot'] = process.argv.slice(2);
const uv = standInUv(state, { tool: 'hang', onHang: () => process.stdout.write('HANGING\n') });
await installDependencies({ ...worldOptions(state, uv), update: update === 'update' });
process.stdout.write('FINISHED\n');
