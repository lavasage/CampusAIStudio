import { buildApp } from './app.js';

const host = process.env.API_HOST ?? '127.0.0.1';
const port = Number.parseInt(process.env.API_PORT ?? '48150', 10);

async function main() {
  const app = await buildApp();
  await app.listen({ host, port });
  console.log(`[campus-ai-api] listening on http://${host}:${port}`);
}

main().catch((err) => {
  console.error('[campus-ai-api] fatal startup error:', err);
  process.exit(1);
});
