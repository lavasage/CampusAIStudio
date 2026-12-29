import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = new URL('../../../.env', import.meta.url);
if (existsSync(file)) process.loadEnvFile(fileURLToPath(file));
