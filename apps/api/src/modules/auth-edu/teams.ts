import { generatedMedia, retentionDates, sharedMediaFor } from './media.js';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { IdentifierSchema as id, type SessionUser, SharedAssetsSchema } from '@campus-ai/shared';
import { lockActiveMember, lockSpace, readableAsset } from './access.js';
import { change, secure, errors, bySpace, spaceParams, actorFor } from './identity.js';
import { conflict, type Tx } from '../ledger/locks.js';
import { appendAudit } from '../observability-audit/audit.js';
import { nativePolicy } from './ability.js';
import { denied } from './session.js';

const size = z.number().int().min(1).max(10000);
const config = z
  .object({
    minSize: size,
    maxSize: size,
    maxGroups: size,
    allowCreate: z.boolean(),
    allowJoin: z.boolean(),
    locked: z.boolean(),
    deadline: z.string().datetime().nullable(),
  })
  .strict()
  .refine((v) => v.minSize <= v.maxSize);
type Rules = z.infer<typeof config>;
const rulesOf = (value: unknown) =>
  config.parse(
    value ?? {
      minSize: 1,
      maxSize: 10000,
      maxGroups: 10000,
      allowCreate: false,
      allowJoin: false,
      locked: false,
      deadline: null,
    },
  );
const op = z.discriminatedUnion('action', [
  z.object({ action: z.literal('CONFIGURE'), rules: config }).strict(),
  z.object({ action: z.literal('AUTO'), size }).strict(),
  z.object({ action: z.literal('CREATE'), name: z.string().trim().min(1).max(80) }).strict(),
  z.object({ action: z.literal('JOIN'), groupId: id }).strict(),
  z.object({ action: z.literal('LEAVE') }).strict(),
  z
    .object({ action: z.literal('RENAME'), groupId: id, name: z.string().trim().min(1).max(80) })
    .strict(),
  z.object({ action: z.literal('DISSOLVE'), groupId: id }).strict(),
  z.object({ action: z.literal('LEADER'), groupId: id, userId: id }).strict(),
]);
const team = z.object({
  id,
  name: z.string(),
  size: z.number(),
  points: z.string(),
  leaderId: id.nullable(),
});
const result = z.object({ rules: config, teams: team.array(), myGroupId: id.nullable() });
const empty = { groupName: null, groupId: null, leader: false };
const enrolled = {
  status: 'ACTIVE' as const,
  user: { role: 'STUDENT' as const, status: 'ACTIVE' as const },
};
type Scope = { tenantId: string; spaceId: string };
async function rulesFor(tx: Tx, scope: Scope) {
  const space = await tx.space.findUniqueOrThrow({
    where: { tenantId: scope.tenantId, id: scope.spaceId },
    select: { teamRules: true },
  });
  return rulesOf(space.teamRules);
}
async function create(tx: Tx, scope: Scope, rules: Rules, name: string) {
  if ((await tx.studioGroup.count({ where: scope })) >= rules.maxGroups) conflict('GROUP_LIMIT');
  if (await tx.studioGroup.count({ where: { ...scope, name } })) conflict('GROUP_EXISTS');
  return tx.studioGroup.create({ data: { ...scope, name } });
}
async function move(
  tx: Tx,
  scope: Scope,
  rules: Rules,
  userId: string,
  group: { id: string; name: string } | null,
) {
  const key = { ...scope, userId },
    where = { tenantId_spaceId_userId: key };
  const old = await tx.spaceMember.findUniqueOrThrow({ where });
  if (old.status !== 'ACTIVE') denied();
  if (old.groupId === group?.id) return old;
  if (
    group &&
    (await tx.spaceMember.count({ where: { ...scope, groupId: group.id, status: 'ACTIVE' } })) >=
      rules.maxSize
  )
    conflict('GROUP_FULL');
  return tx.spaceMember.update({
    where,
    data: group ? { groupId: group.id, groupName: group.name, leader: false } : empty,
  });
}
export async function assignNamed(tx: Tx, scope: Scope, userId: string, name: string | null) {
  const rules = await rulesFor(tx, scope);
  const group = name
    ? ((await tx.studioGroup.findFirst({ where: { ...scope, name, setKey: 'default' } })) ??
      (await create(tx, scope, rules, name)))
    : null;
  return move(tx, scope, rules, userId, group);
}
export async function teamSnapshot(tx: Tx, scope: Scope, userId: string, required: boolean) {
  const member = await tx.spaceMember.findUnique({
    where: { tenantId_spaceId_userId: { ...scope, userId } },
  });
  if (!member?.groupId) {
    if (required) conflict('GROUP_REQUIRED');
    return undefined;
  }
  const members = await tx.spaceMember.findMany({
    where: { ...scope, groupId: member.groupId, ...enrolled },
    select: { userId: true, leader: true },
    orderBy: { userId: 'asc' },
  });
  const rules = await rulesFor(tx, scope);
  if (required && (members.length < rules.minSize || members.length > rules.maxSize))
    conflict('GROUP_SIZE');
  return {
    id: member.groupId,
    name: member.groupName,
    actorId: userId,
    at: new Date().toISOString(),
    members,
  };
}
async function scopeFor(tx: Tx, a: SessionUser, spaceId: string) {
  const space = await lockSpace(tx, a.tenantId, spaceId);
  if (a.role === 'STUDENT') await lockActiveMember(tx, a, spaceId, a.userId, 'STUDENT');
  else if (a.role !== 'TEACHER' || space.ownerId !== a.userId) denied();
  return { tenantId: a.tenantId, spaceId };
}
export function registerTeams(instance: FastifyInstance, db: PrismaClient) {
  const app = instance.withTypeProvider<ZodTypeProvider>(),
    who = actorFor(db),
    url = bySpace + '/teams';
  app.get(
    url,
    { schema: { ...secure, params: spaceParams, response: { 200: result, ...errors } } },
    async (req) => {
      const a = await who(req, 'STUDENT', 'TEACHER');
      return db.$transaction(async (tx) => {
        const scope = await scopeFor(tx, a, req.params.spaceId),
          rules = await rulesFor(tx, scope);
        const rows = await tx.studioGroup.findMany({
          where: scope,
          orderBy: { name: 'asc' },
          include: { members: { where: enrolled, select: { userId: true, leader: true } } },
        });
        const teacher = a.role === 'TEACHER';
        const totals = teacher
          ? await tx.$queryRaw<
              { groupId: string; points: bigint }[]
            >`SELECT "intentSnapshot"->'team'->>'id' AS "groupId",SUM("settledPoints")::bigint AS points FROM "WorkflowRun" WHERE "tenantId"=${scope.tenantId} AND "spaceId"=${scope.spaceId} GROUP BY 1`
          : [];
        const myGroupId =
          rows.find((g) => g.members.some((m) => m.userId === a.userId))?.id ?? null;
        const teams = rows
          .filter((g) => teacher || rules.allowJoin || g.id === myGroupId)
          .map((g) => ({
            id: g.id,
            name: g.name,
            size: g.members.length,
            leaderId:
              g.members.find((m) => m.leader && (teacher || m.userId === a.userId))?.userId ?? null,
            points: String(totals.find((t) => t.groupId === g.id)?.points ?? 0n),
          }));
        return { rules, teams, myGroupId };
      });
    },
  );
  app.post(url, { schema: { ...change, params: spaceParams, body: op } }, async (req) => {
    const a = await who(req, 'TEACHER', 'STUDENT'),
      { spaceId } = req.params,
      { tenantId, userId } = a,
      input = req.body;
    return db.$transaction(
      async (tx) => {
        const scope = await scopeFor(tx, a, spaceId),
          rules = await rulesFor(tx, scope),
          student = a.role === 'STUDENT';
        if (student) {
          if (!['JOIN', 'CREATE', 'LEAVE'].includes(input.action)) denied();
          if (rules.locked || (rules.deadline && Date.parse(rules.deadline) <= Date.now()))
            conflict('GROUP_LOCKED');
          if (input.action === 'CREATE' ? !rules.allowCreate : !rules.allowJoin) denied();
        }
        let resultId = spaceId;
        if (input.action === 'CONFIGURE') {
          const groups = await tx.studioGroup.findMany({
            where: scope,
            include: { _count: { select: { members: { where: { status: 'ACTIVE' } } } } },
          });
          if (
            groups.length > input.rules.maxGroups ||
            groups.some((g) => g._count.members > input.rules.maxSize)
          )
            conflict('GROUP_SIZE');
          await tx.space.update({ where: { id: spaceId }, data: { teamRules: input.rules } });
        } else if (input.action === 'AUTO') {
          const people = await tx.spaceMember.findMany({
            where: { ...scope, ...enrolled, groupId: null },
            orderBy: { userId: 'asc' },
            select: { userId: true },
          });
          const count = Math.ceil(people.length / input.size);
          if (
            !count ||
            input.size > rules.maxSize ||
            Math.floor(people.length / count) < rules.minSize
          )
            conflict('GROUP_SIZE');
          const existing = (
            await tx.studioGroup.findMany({ where: scope, select: { name: true } })
          ).map((g) => g.name);
          if (count + existing.length > rules.maxGroups) conflict('GROUP_LIMIT');
          let n = 1;
          for (let index = 0; index < count; index++) {
            while (existing.includes('G' + n)) n++;
            const group = await create(tx, scope, rules, 'G' + n++);
            await tx.spaceMember.updateMany({
              where: {
                ...scope,
                userId: { in: people.filter((_, i) => i % count === index).map((m) => m.userId) },
              },
              data: { groupId: group.id, groupName: group.name, leader: false },
            });
          }
        } else if (input.action === 'CREATE') {
          const group = await create(tx, scope, rules, input.name);
          if (student) await move(tx, scope, rules, userId, group);
          resultId = group.id;
        } else if (input.action === 'LEAVE') {
          if (!student) denied();
          await move(tx, scope, rules, userId, null);
        } else {
          const group = await tx.studioGroup.findFirst({ where: { ...scope, id: input.groupId } });
          if (!group) denied();
          resultId = group.id;
          if (input.action === 'JOIN') {
            if (!student) denied();
            await move(tx, scope, rules, userId, group);
          } else if (input.action === 'RENAME') {
            const name = input.name;
            if (
              await tx.studioGroup.count({
                where: { ...scope, name, id: { not: group.id }, setKey: group.setKey },
              })
            )
              conflict('GROUP_EXISTS');
            await tx.studioGroup.update({ where: { id: group.id }, data: { name } });
            await tx.spaceMember.updateMany({
              where: { ...scope, groupId: group.id, status: 'ACTIVE' },
              data: { groupName: name },
            });
          } else if (input.action === 'LEADER') {
            await tx.spaceMember.updateMany({
              where: { ...scope, groupId: group.id },
              data: { leader: false },
            });
            if (
              !(
                await tx.spaceMember.updateMany({
                  where: { ...scope, ...enrolled, groupId: group.id, userId: input.userId },
                  data: { leader: true },
                })
              ).count
            )
              denied();
          } else {
            // Close the current organization only. Snapshots and original ledger rows remain intact.
            await tx.spaceMember.updateMany({
              where: { ...scope, groupId: group.id },
              data: empty,
            });
            await tx.studioGroup.delete({ where: { id: group.id } });
          }
        }
        await appendAudit(tx, 'TEAM_' + input.action, req.id, tenantId, userId, resultId);
        return { id: resultId };
      },
      { timeout: 15000 },
    );
  });
  app.get(
    bySpace + '/shared-assets',
    {
      schema: { ...secure, params: spaceParams, response: { 200: SharedAssetsSchema, ...errors } },
    },
    async (req) => {
      const a = await who(req, 'STUDENT');
      return db.$transaction(async (tx) => {
        const { tenantId, spaceId } = await scopeFor(tx, a, req.params.spaceId);
        // Never expose workflow prompts, student identifiers, private drafts or nondeliverable steps.
        type SharedAsset = z.infer<typeof SharedAssetsSchema>[number];
        const rows = await tx.$queryRaw<
          (Omit<SharedAsset, 'createdAt' | 'retainUntil'> & { createdAt: Date })[]
        >`SELECT a.id,a."contentType",a."byteLength"::text AS "byteLength",a."sharedScope" AS scope,u."displayName" AS author,t.title,a."createdAt"
    FROM "AssetObject" a JOIN "NodeRun" n ON (n."tenantId",n.id)=(a."tenantId",a."nodeRunId")
    JOIN "WorkflowRun" r ON (r."tenantId",r.id)=(n."tenantId",n."workflowRunId")
    JOIN "User" u ON (u."tenantId",u.id)=(r."tenantId",r."studentId")
    JOIN "Assignment" t ON (t."tenantId",t.id)=(r."tenantId",r."assignmentId")
    JOIN "Space" s ON (s."tenantId",s.id)=(r."tenantId",r."spaceId")
    WHERE a."tenantId"=${tenantId} AND s.id=${spaceId} AND ${sharedMediaFor(a.userId)}
    ORDER BY a.id`;
        return rows.map(({ createdAt, ...asset }) => ({ ...asset, ...retentionDates(createdAt) }));
      });
    },
  );
  app.post(
    '/api/v1/assets/:assetId/share',
    {
      schema: {
        ...change,
        params: z.object({ assetId: id }),
        body: z.object({ scope: z.enum(['PRIVATE', 'PROJECT', 'GROUP']) }).strict(),
      },
    },
    async (req) => {
      const a = await who(req, 'STUDENT'),
        { tenantId, userId } = a,
        { assetId } = req.params;
      return db.$transaction(async (tx) => {
        const asset = await tx.assetObject.findFirst({
          where: {
            tenantId,
            id: assetId,
            nodeRun: {
              status: 'SUCCEEDED',
              accountingFinalized: true,
              isActiveAttempt: true,
              workflowRun: { studentId: userId, accountingFinalized: true },
            },
          },
          select: { nodeRun: { select: { workflowRun: { select: { spaceId: true } } } } },
        });
        if (!asset) denied();
        const { spaceId } = asset.nodeRun.workflowRun;
        const space = await lockSpace(tx, tenantId, spaceId);
        await lockActiveMember(tx, a, spaceId, userId, 'STUDENT');
        await readableAsset(tx, a, nativePolicy(a.role), assetId);
        const visible = req.body.scope;
        if (visible !== 'PRIVATE') {
          const [eligible] = await tx.$queryRaw<{ id: string }[]>`
            SELECT a.id FROM "AssetObject" a
            JOIN "NodeRun" n ON (n."tenantId",n.id)=(a."tenantId",a."nodeRunId")
            JOIN "WorkflowRun" r ON (r."tenantId",r.id)=(n."tenantId",n."workflowRunId")
            WHERE a."tenantId"=${tenantId} AND a.id=${assetId}
            AND r."studentId"=${userId} AND r."spaceId"=${spaceId} AND ${generatedMedia}`;
          if (!eligible) denied();
        }
        if (visible === 'PROJECT' && space.type !== 'PROJECT') denied();
        const group =
          visible === 'GROUP'
            ? (await teamSnapshot(tx, { tenantId, spaceId }, userId, true))?.id
            : null;
        await tx.assetObject.update({
          where: { id: assetId },
          data: { sharedScope: visible, sharedGroupId: group ?? null },
        });
        await appendAudit(tx, 'ASSET_VISIBILITY_' + visible, req.id, tenantId, userId, assetId);
        return { id: assetId };
      });
    },
  );
}
