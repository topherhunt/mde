import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEST_USER_DATA_PREFIX } from './electron-helpers';

// Every run starts from empty app state, not whatever the previous run left in its userData dirs.
export default function globalSetup(): void {
  for (const name of fs.readdirSync(os.tmpdir())) {
    if (name.startsWith(TEST_USER_DATA_PREFIX)) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
  }
}
