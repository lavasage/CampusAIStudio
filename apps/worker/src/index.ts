import { startWorker } from './runtime.js';

const shutdown = await startWorker();
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    void shutdown().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
