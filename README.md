# CampusAIStudio

校内教学、作品提交和算力账务服务。前端使用 `apps/web/prototype.html` 作为构建模板。API 负责身份、课程和账本，Worker 负责生成、转存和巡检。契约与计价实现在 `packages/shared`。

## 本地开发

准备 Node.js 22.13 或更高版本、pnpm 12.21.0、PostgreSQL 16 和 Redis 7。在项目根目录操作，仅使用独立开发库及合成数据。

1. 需要本地依赖时运行 `docker compose -f infra/docker-compose.yml up -d postgres redis`。默认仅监听本机的 48170 与 48171。
2. 首次启动时复制 [.env.example](.env.example) 为 `.env`，已有配置请保留。设置独立的会话密钥，保持生成和验证码为 `mock`。API 和 Worker 必须共用数据库与 schema、Redis、队列前缀和存储。建议为 `STORAGE_LOCAL_DIR` 设置同一个绝对路径。默认相对路径按 `apps/api` 解析。
3. 在隔离开发库首次安装并初始化。Prisma 迁移会写库，先核实终端环境变量没有覆盖目标地址。

```sh
pnpm install --frozen-lockfile
pnpm prisma:validate
pnpm prisma:generate
pnpm --filter @campus-ai/api exec prisma migrate deploy
pnpm --filter @campus-ai/api exec prisma migrate status
pnpm build
pnpm cas:preflight
```

如需本地样例，可在空开发库运行 `pnpm --filter @campus-ai/api run seed:pilot`。账户见[开发种子](apps/api/prisma/seed.ts)。演示学生登录仅限隔离测试环境，需在执行种子和启动 API 前同时设置 `NODE_ENV=test`、`CAS_DEMO_ACCOUNTS=1`、`CAS_TENANT_CODE=BFA` 及模拟验证。常规构建保持演示开关关闭。

## 启动与排障

在三个终端按顺序启动。自定义端口时，向 Web 进程显式传入 `API_PORT` 和 `WEB_PORT`。

1. 运行 `pnpm dev:api`，等待 [API 就绪检查](http://127.0.0.1:48150/ready) 返回 200。
2. 运行 `pnpm dev:worker`。API 需要能读回 Worker 写入的探测对象及待交付的每份原件。启动失败时检查共享路径、读写权限和队列配置，修复后重启 Worker。
3. 运行 `pnpm dev:web`，通过[校内入口](http://127.0.0.1:48130/)或[运维入口](http://127.0.0.1:48130/ops/login)登录。

在另一个终端运行 `pnpm cas:health`，同时检查 `/health`、`/ready` 和 `/ready/worker`。整批投递失败后，Worker 每 3 秒尝试用同一生成队列投递内部任务 `RELAY_PROBE`。消费端确认当前故障编号后解除投递告警。空轮询、进程重启和旧回执均不能解除告警。探针不创建订单或调用模型。就绪恢复后，仍应单独核查死信和费用不明的订单，不要重复提交生成、手改账本或直接退款。

更新时 API、Worker 和 Web 应使用同一版本。新 Web 需要 API 的 `GET /api/v1/spaces/:spaceId/deliveries`，按空间读取同一事务中的生成和提交记录。原 `/runs` 和 `/submissions` 仍可单独查询。避免不同版本的 Worker 共享同一队列。

## 回归测试

使用独立的本机 PostgreSQL 和 Redis，允许创建临时 schema。先完成构建，停止占用测试端口的开发实例。清除仅用于演示的环境变量及 `PLAYWRIGHT_BASE_URL`。浏览器测试自行启动模拟服务，默认使用 48132 和 48152。

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm exec playwright install chromium
pnpm test:e2e
```

浏览器项目覆盖桌面和手机尺寸的 Chromium 视口。线上部署还需独立验证真实模型、验证服务、存储权限与容量、备份恢复及安全配置。
