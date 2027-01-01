import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import { URL } from 'node:url';
const { console, fetch, AbortSignal } = globalThis;
const env = process.env,
  root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2] ?? 'check';
const check = (value, key) => {
  if (!value) throw new Error('配置检查失败 ' + key);
};
const need = (...keys) => {
  for (const key of keys) check(env[key]?.trim(), key);
};
if (existsSync(root + '.env')) process.loadEnvFile(root + '.env');
const local = env.NODE_ENV === 'test' || env.NODE_ENV === 'development';
check(local || env.NODE_ENV === 'production', 'NODE_ENV');
check(['check', 'prepare-test', 'health', 'init-school'].includes(mode), 'command');
need(
  'CAS_TENANT_CODE',
  'DATABASE_URL',
  'REDIS_URL',
  'WORKER_QUEUE_PREFIX',
  'STORAGE_PROVIDER',
  'AI_GATEWAY_PROVIDER',
  'CAS_VERIFICATION_MODE',
  'API_PORT',
);
const db = URL.parse(env.DATABASE_URL),
  cache = URL.parse(env.REDIS_URL);
check(
  db && ['postgres:', 'postgresql:'].includes(db.protocol) && db.pathname.length > 1,
  'DATABASE_URL',
);
check(cache && ['redis:', 'rediss:'].includes(cache.protocol), 'REDIS_URL');
check(/^[A-Za-z0-9_-]+$/.test(env.WORKER_QUEUE_PREFIX), 'WORKER_QUEUE_PREFIX');
check(['local', 's3'].includes(env.STORAGE_PROVIDER), 'STORAGE_PROVIDER');
if (env.STORAGE_PROVIDER === 's3')
  need('S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY');
else need('STORAGE_LOCAL_DIR');
if (mode === 'prepare-test') {
  check(
    local &&
      env.NODE_ENV === 'test' &&
      db.hostname === '127.0.0.1' &&
      db.port === '48170' &&
      /^\/cas_(?:lead|qa|test)$/.test(db.pathname) &&
      cache.hostname === '127.0.0.1' &&
      cache.port === '48171' &&
      env.STORAGE_PROVIDER === 'local' &&
      env.AI_GATEWAY_PROVIDER === 'mock' &&
      env.CAS_VERIFICATION_MODE === 'mock',
    '仅允许隔离测试库',
  );
  const cli = env.npm_execpath;
  const scripted = cli && /(^|[\\/])pnpm\.(c?js|mjs)$/i.test(cli);
  const native = cli && /(^|[\\/])pnpm(?:-native)?(?:\.exe)?$/i.test(cli);
  check((scripted || native) && isAbsolute(cli) && existsSync(cli), 'pnpm run cas:prepare-test');
  for (const step of [
    'prisma:validate',
    'prisma:generate',
    '--filter @campus-ai/api exec prisma migrate deploy',
    '--filter @campus-ai/api exec prisma migrate status',
    'build',
  ]) {
    console.log('pnpm ' + step);
    const result = spawnSync(
      scripted ? process.execPath : cli,
      [...(scripted ? [cli] : []), ...step.split(' ')],
      {
        cwd: root,
        stdio: 'inherit',
        env: { ...env, NODE_ENV: step === 'build' ? 'production' : 'development' },
      },
    );
    check(!result.error && result.status === 0, step);
  }
}
if (!local) {
  check(
    mode !== 'init-school' &&
      env.AI_GATEWAY_PROVIDER === 'volcengine-ark' &&
      env.CAS_VERIFICATION_MODE === 'http',
    '生产禁用演示、建校与模拟发送',
  );
  for (const key of ['CAS_DEMO_ACCOUNTS', 'CAS_TEST_INBOX', 'VITE_CAS_DEMO'])
    check(!env[key] || env[key] === '0', key);
  check(
    env.CAS_SMS_ENABLED === '1' || env.CAS_EMAIL_ENABLED === '1',
    '至少启用一条已授权的验证渠道',
  );
}
const { verificationConfig } = await import('../apps/api/dist/modules/auth-edu/verification.js');
const { resolveAiGatewayProvider } = await import('../apps/api/dist/adapters/ai-gateway/index.js');
const provider = resolveAiGatewayProvider(env),
  config = verificationConfig(env);
if (mode === 'init-school') {
  check(
    env.NODE_ENV === 'test' &&
      db.hostname === '127.0.0.1' &&
      db.port === '48170' &&
      /^\/cas_(?:lead|qa|test)$/.test(db.pathname),
    '仅允许在隔离测试库首次建校',
  );
  need('CAS_SCHOOL_NAME', 'CAS_INITIAL_ADMIN', 'CAS_INITIAL_PASSWORD');
  check(
    env.CAS_INITIAL_PASSWORD.length >= 16 && env.CAS_INITIAL_PASSWORD.trim().length >= 16,
    'CAS_INITIAL_PASSWORD',
  );
  const { createRequire } = await import('node:module');
  const { PrismaClient } = createRequire(new URL('../apps/api/package.json', import.meta.url))(
    '@prisma/client',
  );
  const { hashPassword } = await import('../apps/api/dist/modules/auth-edu/password.js');
  const prisma = new PrismaClient();
  try {
    const found = await prisma.tenant.findUnique({ where: { code: env.CAS_TENANT_CODE } });
    check(!found, '目标学校已存在，不修改现有身份');
    await prisma.tenant.create({
      data: {
        code: env.CAS_TENANT_CODE,
        name: env.CAS_SCHOOL_NAME,
        users: {
          create: {
            role: 'SCHOOL_ADMIN',
            account: env.CAS_INITIAL_ADMIN,
            displayName: '校方管理员',
            passwordHash: await hashPassword(env.CAS_INITIAL_PASSWORD),
          },
        },
      },
    });
  } catch {
    throw new Error('建校未执行或失败，请检查数据库及已有学校，禁止覆盖已有账号');
  } finally {
    await prisma.$disconnect();
  }
}
if (mode === 'health') {
  const port = Number(env.API_PORT);
  check(Number.isInteger(port) && port > 0 && port <= 65535, 'API_PORT');
  // Drain every probe before exiting. Throwing on the first 503 while other
  // fetches are in flight can abort Node during Windows libuv teardown.
  const probe = async (path, valid) => {
    try {
      const response = await fetch('http://127.0.0.1:' + port + path, {
        signal: AbortSignal.timeout(6000),
        redirect: 'error',
        headers: { connection: 'close' },
      });
      const body = await response.json();
      if (response.status === 200 && valid(body)) return null;
    } catch {
      // Never print response bodies or network details.
    }
    return path;
  };
  const ready = (body) => body?.ready === true;
  const results = await Promise.all([
    probe(
      '/health',
      (health) =>
        health?.service === 'campus-ai-api' &&
        health.status === 'ok' &&
        health.storageProvider === env.STORAGE_PROVIDER &&
        health.aiGatewayProvider === provider,
    ),
    probe('/ready', ready),
    probe('/ready/worker', ready),
  ]);
  const failed = results.filter(Boolean);
  if (failed.length) {
    console.error('健康检查失败 ' + failed.join(', '));
    process.exitCode = 1;
  }
}
if (!process.exitCode)
  console.log(
    JSON.stringify({
      mode,
      profile: env.NODE_ENV,
      provider,
      storage: env.STORAGE_PROVIDER,
      simulated: config.simulated,
      sms: !!config.SMS,
      email: !!config.EMAIL,
      configuration: 'ok',
    }),
  );
