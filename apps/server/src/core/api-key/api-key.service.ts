import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { WorkspaceRepo } from '@docmost/db/repos/workspace/workspace.repo';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../integrations/audit/audit.service';
import { AuditEvent, AuditResource } from '../../common/events/audit-events';
import { JwtType } from '../auth/dto/jwt-payload';
import { isPersonalApiKeyScopes } from '../../common/helpers/personal-api-key-scopes';

type Actor = { id: string; workspaceId: string };
type ListOptions = { limit?: number; cursor?: string };
const metadataFields = [
  'id',
  'name',
  'creatorId',
  'workspaceId',
  'scopes',
  'expiresAt',
  'createdAt',
  'lastUsedAt',
  'deletedAt',
] as const;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const credentialPattern =
  /^wsk_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const isAdmin = (role: string) => role === 'owner' || role === 'admin';

@Injectable()
export class ApiKeyService {
  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly users: UserRepo,
    private readonly workspaces: WorkspaceRepo,
    @Inject(AUDIT_SERVICE) private readonly audit: IAuditService,
  ) {}

  private async actor(
    actor: Actor,
    db: KyselyDB | KyselyTransaction = this.db,
    lock = false,
  ) {
    const query = db
      .selectFrom('users')
      .innerJoin('workspaces', 'workspaces.id', 'users.workspaceId')
      .select(['users.id', 'users.role'])
      .where('users.id', '=', actor.id)
      .where('users.workspaceId', '=', actor.workspaceId)
      .where('users.deletedAt', 'is', null)
      .where('users.deactivatedAt', 'is', null)
      .where('workspaces.deletedAt', 'is', null);
    const user = await (
      lock ? query.forUpdate('users') : query
    ).executeTakeFirst();
    if (!user || !['owner', 'admin', 'member'].includes(user.role))
      throw new ForbiddenException();
    return user;
  }

  async create(
    actor: Actor,
    input: {
      name: string;
      expiresInDays?: number;
      access?: 'read' | 'read-write';
    },
  ) {
    if (
      input.access !== undefined &&
      input.access !== 'read' &&
      input.access !== 'read-write'
    )
      throw new BadRequestException('Invalid API-key access mode');
    const scopes = input.access === 'read-write' ? ['read', 'write'] : ['read'];
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const days = input.expiresInDays === undefined ? 30 : input.expiresInDays;
    if (
      !name ||
      name.length > 100 ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > 90
    )
      throw new BadRequestException(
        'Use a name of 1–100 characters and an expiry of 1–90 days',
      );
    const id = randomUUID();
    const credential = `wsk_${id}_${randomBytes(32).toString('base64url')}`;
    const issued = new Date();
    const key = await this.db.transaction().execute(async (trx) => {
      await this.actor(actor, trx, true);
      return trx
        .insertInto('apiKeys')
        .values({
          id,
          name,
          creatorId: actor.id,
          workspaceId: actor.workspaceId,
          credentialHash: digest(credential),
          scopes:
            input.access === 'read-write'
              ? sql`'["read","write"]'::jsonb`
              : sql`'["read"]'::jsonb`,
          createdAt: issued,
          expiresAt: new Date(+issued + days * 86400000),
        })
        .returning(metadataFields)
        .executeTakeFirstOrThrow();
    });
    await this.audit.log({
      event: AuditEvent.API_KEY_CREATED,
      resourceType: AuditResource.API_KEY,
      resourceId: id,
      metadata: { scopes, expiresAt: key.expiresAt.toISOString() },
    });
    return { key: { ...key, canRevoke: true }, credential };
  }

  async list(actor: Actor, options: ListOptions, workspace = false) {
    const user = await this.actor(actor);
    if (workspace && !isAdmin(user.role)) throw new ForbiddenException();
    const limit = options.limit ?? 25;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (options.cursor !== undefined && !uuidPattern.test(options.cursor))
    )
      throw new BadRequestException();
    let query = this.db
      .selectFrom('apiKeys')
      .select(metadataFields)
      .where('workspaceId', '=', actor.workspaceId)
      .where('credentialHash', 'is not', null);
    if (!workspace) query = query.where('creatorId', '=', actor.id);
    if (options.cursor) query = query.where('id', '>', options.cursor);
    const rows = await query
      .orderBy('id', 'asc')
      .limit(limit + 1)
      .execute();
    const items = rows.slice(0, limit).map((row) => ({
      ...row,
      canRevoke:
        !row.deletedAt && (row.creatorId === actor.id || isAdmin(user.role)),
    }));
    return {
      items,
      nextCursor: rows.length > limit ? items[items.length - 1].id : null,
    };
  }

  async revoke(actor: Actor, keyId: string) {
    if (!uuidPattern.test(keyId)) throw new NotFoundException();
    await this.db.transaction().execute(async (trx) => {
      const user = await this.actor(actor, trx, true);
      let update = trx
        .updateTable('apiKeys')
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where('id', '=', keyId)
        .where('workspaceId', '=', actor.workspaceId)
        .where('credentialHash', 'is not', null)
        .where('deletedAt', 'is', null);
      if (!isAdmin(user.role))
        update = update.where('creatorId', '=', actor.id);
      if (!(await update.returning('id').executeTakeFirst()))
        throw new NotFoundException();
    });
    await this.audit.log({
      event: AuditEvent.API_KEY_DELETED,
      resourceType: AuditResource.API_KEY,
      resourceId: keyId,
      metadata: { reason: 'revoked' },
    });
    return { revoked: true };
  }

  async authenticate(credential: string, workspaceId: string | undefined) {
    const match =
      typeof credential === 'string' && credentialPattern.exec(credential);
    if (!match || !workspaceId) throw new UnauthorizedException();
    const hash = digest(credential);
    const key = await this.db
      .selectFrom('apiKeys')
      .select(['id', 'creatorId', 'workspaceId', 'scopes'])
      .where('id', '=', match[1])
      .where('credentialHash', '=', hash)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .where('expiresAt', '>', new Date())
      .executeTakeFirst();
    if (!key || !isPersonalApiKeyScopes(key.scopes))
      throw new UnauthorizedException();
    const [user, workspace] = await Promise.all([
      this.users.findById(key.creatorId, workspaceId),
      this.workspaces.findById(workspaceId),
    ]);
    if (
      !user ||
      user.deletedAt ||
      user.deactivatedAt ||
      !['member', 'admin', 'owner'].includes(user.role) ||
      !workspace ||
      workspace.deletedAt
    )
      throw new UnauthorizedException();
    const active = await this.db
      .updateTable('apiKeys')
      .set({ lastUsedAt: new Date() })
      .where('id', '=', key.id)
      .where('credentialHash', '=', hash)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .where('expiresAt', '>', new Date())
      .returning(['id', 'expiresAt', 'scopes'])
      .executeTakeFirst();
    if (
      !active ||
      +active.expiresAt <= Date.now() ||
      !isPersonalApiKeyScopes(active.scopes)
    )
      throw new UnauthorizedException();
    return {
      user,
      workspace,
      authType: JwtType.API_KEY,
      apiKey: { id: key.id, scopes: active.scopes, personal: true },
    };
  }
}
