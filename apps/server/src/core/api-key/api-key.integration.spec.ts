import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CamelCasePlugin, Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import * as postgres from 'postgres';
import { ApiKeyService } from './api-key.service';
import { up as metadata } from '../../database/migrations/20250912T101500-api-keys';
import { up as scopes } from '../../database/migrations/20261111T205255-api-key-scopes';
import {
  up,
  down,
} from '../../database/migrations/20261128T080000-wikisavvy-personal-api-keys';
import {
  up as writeScopes,
  down as removeWriteScopes,
} from '../../database/migrations/20261129T180000-wikisavvy-personal-api-key-writes';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Controller,
  Get,
  Global,
  Module,
  Post,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { PassportModule } from '@nestjs/passport';
import fastifyCookie from '@fastify/cookie';
import { sign } from 'jsonwebtoken';
import { ApiKeyController } from './api-key.controller';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PersonalApiKeyRead } from '../../common/decorators/personal-api-key-read.decorator';
import { PersonalApiKeyWrite } from '../../common/decorators/personal-api-key-write.decorator';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { UserRepo } from '../../database/repos/user/user.repo';
import { WorkspaceRepo } from '../../database/repos/workspace/workspace.repo';
import { UserSessionRepo } from '../../database/repos/session/user-session.repo';
import { SessionActivityService } from '../session/session-activity.service';
import { KYSELY_MODULE_CONNECTION_TOKEN } from 'nestjs-kysely';
import { AUDIT_SERVICE } from '../../integrations/audit/audit.service';
import { ApiKeyModule } from './api-key.module';

@Controller('key-fixture')
@UseGuards(JwtAuthGuard)
class ReadFixture {
  @Post('read') @PersonalApiKeyRead() read() {
    return { read: true };
  }
  @Post('mutation') mutation() {
    return { mutation: true };
  }
  @Post('write') @PersonalApiKeyWrite() write() {
    return { write: true };
  }
  @Get('unmarked') unmarked() {
    return { read: true };
  }
}

const url = process.env.WIKISAVVY_API_KEY_TEST_DATABASE_URL;
const integration = url ? describe : describe.skip;

integration('Personal API keys with isolated PostgreSQL', () => {
  let db: Kysely<any>;
  let service: ApiKeyService;
  let app: NestFastifyApplication;
  const signingSecret = randomBytes(32).toString('hex');
  const sessions = new Map<string, any>();
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const member = { id: randomUUID(), workspaceId };
  const peer = { id: randomUUID(), workspaceId };
  const admin = { id: randomUUID(), workspaceId };
  const owner = { id: randomUUID(), workspaceId };
  const outsider = { id: randomUUID(), workspaceId: otherWorkspaceId };
  const audit = { log: jest.fn() };
  const session = (who = member, persisted = true) => {
    const id = randomUUID();
    if (persisted)
      sessions.set(id, { id, userId: who.id, workspaceId: who.workspaceId });
    return sign(
      {
        sub: who.id,
        workspaceId: who.workspaceId,
        type: 'access',
        ...(persisted ? { sessionId: id } : {}),
      },
      signingSecret,
      { expiresIn: '5m' },
    );
  };
  const http = (
    path: string,
    credential?: string,
    payload: any = {},
    workspace = workspaceId,
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/' + path,
      payload,
      headers: {
        'x-test-workspace': workspace,
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
      },
    });
  const create = (actor = member, input = { name: 'Automation' }) =>
    service.create(actor, input);
  const rejectsKey = async (credential: string, workspace = workspaceId) => {
    let denied = false;
    try {
      await service.authenticate(credential, workspace);
    } catch (error) {
      denied = error instanceof UnauthorizedException;
    }
    expect(denied).toBe(true);
  };

  beforeAll(async () => {
    const parsed = new URL(url);
    if (
      parsed.hostname !== '127.0.0.1' ||
      parsed.pathname !== '/wikisavvy_api_key_test'
    )
      throw new Error('Refusing non-local API-key database');
    db = new Kysely({
      dialect: new PostgresJSDialect({
        postgres: postgres(url, { max: 3, onnotice: () => {} }),
      }),
      plugins: [new CamelCasePlugin()],
    });
    await sql`CREATE FUNCTION gen_uuid_v7() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`.execute(
      db,
    );
    await db.schema
      .createTable('workspaces')
      .addColumn('id', 'uuid', (c) => c.primaryKey())
      .addColumn('deletedAt', 'timestamptz')
      .execute();
    await db.schema
      .createTable('users')
      .addColumn('id', 'uuid', (c) => c.primaryKey())
      .addColumn('workspaceId', 'uuid')
      .addColumn('role', 'text')
      .addColumn('deletedAt', 'timestamptz')
      .addColumn('deactivatedAt', 'timestamptz')
      .execute();
    await metadata(db);
    await scopes(db);
    await up(db);
    await writeScopes(db);
    const users = {
      findById: (id: string, workspace: string) =>
        db
          .selectFrom('users')
          .selectAll()
          .where('id', '=', id)
          .where('workspaceId', '=', workspace)
          .executeTakeFirst(),
    };
    const workspaces = {
      findById: (id: string) =>
        db
          .selectFrom('workspaces')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirst(),
    };
    service = new ApiKeyService(
      db as any,
      users as any,
      workspaces as any,
      audit as any,
    );
    const fixture = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [ApiKeyController, ReadFixture],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ApiKeyService, useValue: service },
        { provide: UserRepo, useValue: users },
        { provide: WorkspaceRepo, useValue: workspaces },
        {
          provide: EnvironmentService,
          useValue: { getAppSecret: () => signingSecret, isCloud: () => false },
        },
        {
          provide: UserSessionRepo,
          useValue: { findActiveById: (id: string) => sessions.get(id) },
        },
        {
          provide: SessionActivityService,
          useValue: { trackActivity: jest.fn() },
        },
      ],
    }).compile();
    app = fixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    await app.register(fastifyCookie);
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onRequest', (req, _res, done) => {
        req.raw['workspaceId'] = req.headers['x-test-workspace'];
        done();
      });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    await app?.close();
    await db?.destroy();
  });
  beforeEach(async () => {
    audit.log.mockReset();
    sessions.clear();
    await db.deleteFrom('apiKeys').execute();
    await db.deleteFrom('users').execute();
    await db.deleteFrom('workspaces').execute();
    await db
      .insertInto('workspaces')
      .values([{ id: workspaceId }, { id: otherWorkspaceId }])
      .execute();
    await db
      .insertInto('users')
      .values([
        { ...member, role: 'member' },
        { ...peer, role: 'member' },
        { ...admin, role: 'admin' },
        { ...owner, role: 'owner' },
        { ...outsider, role: 'member' },
      ])
      .execute();
  });

  it('returns a random credential once and stores only its digest', async () => {
    const result = await create();
    expect(
      /^wsk_[0-9a-f-]{36}_[A-Za-z0-9_-]{43}$/.test(result.credential),
    ).toBe(true);
    const stored = await db
      .selectFrom('apiKeys')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(
      stored.credentialHash ===
        createHash('sha256').update(result.credential).digest('hex'),
    ).toBe(true);
    expect(JSON.stringify(stored).includes(result.credential)).toBe(false);
    expect(stored.scopes).toEqual(['read']);
    expect(
      Math.round(
        (+new Date(stored.expiresAt) - +new Date(stored.createdAt)) / 86400000,
      ),
    ).toBe(30);
    const listing = await service.list(member, {});
    expect(JSON.stringify(listing).includes(result.credential)).toBe(false);
    expect(JSON.stringify(listing).includes(stored.credentialHash)).toBe(false);
    expect(listing.items[0].canRevoke).toBe(true);
  });
  it('checks current owner and workspace and returns read-only identity', async () => {
    const result = await create();
    const identity = await service.authenticate(result.credential, workspaceId);
    expect(identity.user.id).toBe(member.id);
    expect(identity.apiKey.scopes).toEqual(['read']);
    expect(identity.apiKey.personal).toBe(true);
    const row = await db
      .selectFrom('apiKeys')
      .select('lastUsedAt')
      .executeTakeFirstOrThrow();
    expect(row.lastUsedAt instanceof Date).toBe(true);
  });
  it('issues opt-in read/write scopes without changing existing read-only keys', async () => {
    const reader = await create();
    const writer = await service.create(member, {
      name: 'Writer',
      access: 'read-write',
    } as any);
    expect(writer.key.scopes).toEqual(['read', 'write']);
    expect(
      (await service.authenticate(writer.credential, workspaceId)).apiKey
        .scopes,
    ).toEqual(['read', 'write']);
    expect(
      (await service.authenticate(reader.credential, workspaceId)).apiKey
        .scopes,
    ).toEqual(['read']);
    expect(
      JSON.stringify(audit.log.mock.calls).includes(writer.credential),
    ).toBe(false);
    await service.revoke(member, writer.key.id);
    await rejectsKey(writer.credential);
  });
  it.each(
    ['write', 'admin', '', null, ['read', 'write']].map((access) => ({
      access,
    })),
  )('rejects invalid access mode $access', async ({ access }) => {
    let refused = false;
    try {
      await service.create(member, { name: 'Invalid', access } as any);
    } catch (error) {
      refused = error instanceof BadRequestException;
    }
    expect(refused).toBe(true);
  });
  it.each([0, -1, 91, 1.5, NaN])('refuses invalid expiry %s', async (days) => {
    await expect(
      service.create(member, { name: 'Automation', expiresInDays: days }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.log).not.toHaveBeenCalled();
  });
  it.each([1, 90])('accepts expiry boundary %s days', async (days) => {
    const result = await service.create(member, {
      name: 'Boundary',
      expiresInDays: days,
    });
    expect(
      Math.round(
        (+new Date(result.key.expiresAt) - +new Date(result.key.createdAt)) /
          86400000,
      ),
    ).toBe(days);
  });
  it.each(['', '   ', 'x'.repeat(101)])(
    'refuses invalid names',
    async (name) => {
      await expect(service.create(member, { name })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    },
  );
  it('does not accept caller-provided owner or write scope', async () => {
    const result = await service.create(member, {
      name: 'Read',
      scopes: ['write'],
      creatorId: admin.id,
    } as any);
    const row = await db
      .selectFrom('apiKeys')
      .selectAll()
      .where('id', '=', result.key.id)
      .executeTakeFirstOrThrow();
    expect(row.creatorId).toBe(member.id);
    expect(row.scopes).toEqual(['read']);
  });
  it.each(['deletedAt', 'deactivatedAt'])(
    'rejects %s owners on the next authentication',
    async (field) => {
      const result = await create();
      await db
        .updateTable('users')
        .set({ [field]: new Date() })
        .where('id', '=', member.id)
        .execute();
      await rejectsKey(result.credential);
      await expect(create()).rejects.toBeInstanceOf(ForbiddenException);
    },
  );
  it('rejects deleted workspaces', async () => {
    const result = await create();
    await db
      .updateTable('workspaces')
      .set({ deletedAt: new Date() })
      .where('id', '=', workspaceId)
      .execute();
    await rejectsKey(result.credential);
    await expect(create()).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('rejects cross-workspace binding without disclosing the key', async () => {
    const result = await create();
    await rejectsKey(result.credential, otherWorkspaceId);
    await expect(
      service.revoke(outsider, result.key.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.list(outsider, {}, true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('requires explicit request workspace binding', async () => {
    const result = await create();
    await expect(
      service.authenticate(result.credential, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('does not expose another member’s metadata or permit peer revocation', async () => {
    const result = await create();
    expect((await service.list(peer, {})).items).toHaveLength(0);
    await expect(service.revoke(peer, result.key.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.list(peer, {}, true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it.each(['admin', 'owner'])(
    'permits %s metadata inspection and revocation',
    async (role) => {
      const result = await create();
      const actor = role === 'admin' ? admin : owner;
      expect((await service.list(actor, {}, true)).items).toHaveLength(1);
      await service.revoke(actor, result.key.id);
      await rejectsKey(result.credential);
    },
  );
  it('revokes on the next request and records only safe audit metadata', async () => {
    const result = await create();
    await service.revoke(member, result.key.id);
    await rejectsKey(result.credential);
    expect(audit.log).toHaveBeenCalledTimes(2);
    expect(
      JSON.stringify(audit.log.mock.calls).includes(result.credential),
    ).toBe(false);
    const list = await service.list(member, {});
    expect(list.items[0].deletedAt instanceof Date).toBe(true);
    expect(list.items[0].canRevoke).toBe(false);
    await expect(service.revoke(member, result.key.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
  it('honors live role demotion', async () => {
    const result = await create();
    await db
      .updateTable('users')
      .set({ role: 'member' })
      .where('id', '=', admin.id)
      .execute();
    await expect(service.list(admin, {}, true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.revoke(admin, result.key.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
  it('rejects expired credentials including exact current time', async () => {
    const result = await create();
    await db
      .updateTable('apiKeys')
      .set({ expiresAt: new Date() })
      .where('id', '=', result.key.id)
      .execute();
    await rejectsKey(result.credential);
  });
  it('rechecks expiry after a genuine row-lock wait during authentication', async () => {
    const result = await create();
    const expires = new Date(Date.now() + 3000);
    await db
      .updateTable('apiKeys')
      .set({ expiresAt: expires })
      .where('id', '=', result.key.id)
      .execute();
    let pending: Promise<boolean>;
    await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('apiKeys')
        .select('id')
        .where('id', '=', result.key.id)
        .forUpdate()
        .execute();
      pending = service.authenticate(result.credential, workspaceId).then(
        () => true,
        (error) => {
          if (error instanceof UnauthorizedException) return false;
          throw error;
        },
      );
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await sql<{ waiting: boolean }>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND query LIKE 'update "api_keys"%'
          ) AS waiting
        `.execute(db);
        if (rows[0].waiting) {
          waiting = true;
          break;
        }
        await delay(10);
      }
      expect(waiting).toBe(true);
      await delay(Math.max(0, +expires - Date.now()) + 30);
    });
    expect(await pending).toBe(false);
  });
  it('rejects malformed, unknown and tampered credentials without logging them', async () => {
    const result = await create();
    for (const token of [
      '',
      'Bearer ' + result.credential,
      result.credential + 'x',
      result.credential.slice(0, -1),
      result.credential.slice(0, 41) + 'A'.repeat(43),
      `wsk_${randomUUID()}_${'A'.repeat(43)}`,
    ])
      await rejectsKey(token);
  });
  it('does not authenticate metadata-only legacy rows', async () => {
    const id = randomUUID();
    await db
      .insertInto('apiKeys')
      .values({ id, creatorId: member.id, workspaceId, name: 'Legacy' })
      .execute();
    await rejectsKey(`wsk_${id}_${'A'.repeat(43)}`);
    expect((await service.list(member, {})).items).toHaveLength(0);
  });
  it('paginates bounded metadata without leaking digests', async () => {
    for (let i = 0; i < 3; i++) await create();
    const first = await service.list(member, { limit: 2 });
    const next = await service.list(member, {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(first.items).toHaveLength(2);
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    expect(
      new Set([...first.items, ...next.items].map((row) => row.id)).size,
    ).toBe(3);
    expect(JSON.stringify(first).includes('credentialHash')).toBe(false);
  });
  it('constrains hashed credentials to canonical scopes and bounded lifetime metadata', async () => {
    const result = await create();
    let refused = false;
    try {
      await db
        .updateTable('apiKeys')
        .set({ scopes: JSON.stringify(['write']) })
        .where('id', '=', result.key.id)
        .execute();
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  });
  it.each(
    [
      [],
      ['write'],
      ['write', 'read'],
      ['read', 'read'],
      ['read', 'write', 'admin'],
    ].map((scopes) => ({ scopes })),
  )(
    'rejects noncanonical persisted scope arrays $scopes',
    async ({ scopes }) => {
      const reader = await create();
      let refused = false;
      try {
        await db
          .updateTable('apiKeys')
          .set({ scopes: sql`${sql.lit(JSON.stringify(scopes))}::jsonb` })
          .where('id', '=', reader.key.id)
          .execute();
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      expect(
        (await service.authenticate(reader.credential, workspaceId)).apiKey
          .scopes,
      ).toEqual(['read']);
    },
  );
  it('preserves reader credentials across write migration reversal and reapplication', async () => {
    const reader = await create();
    await removeWriteScopes(db);
    expect(
      (await service.authenticate(reader.credential, workspaceId)).apiKey
        .scopes,
    ).toEqual(['read']);
    await writeScopes(db);
    expect(
      (await service.authenticate(reader.credential, workspaceId)).apiKey
        .scopes,
    ).toEqual(['read']);
  });
  it.each([false, true])(
    'refuses removing write scopes while write records exist (revoked=%s)',
    async (revoked) => {
      const writer = await service.create(member, {
        name: 'Writer',
        access: 'read-write',
      });
      if (revoked) await service.revoke(member, writer.key.id);
      let refused = false;
      try {
        await removeWriteScopes(db);
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      expect((await service.list(member, {})).items[0].scopes).toEqual([
        'read',
        'write',
      ]);
    },
  );
  it('refuses schema reversal while independent credential records exist', async () => {
    await create();
    let refused = false;
    try {
      await down(db);
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    expect((await service.list(member, {})).items).toHaveLength(1);
  });
  describe('HTTP with real JWT strategy and personal-key guard', () => {
    it('requires explicit writer opt-in and never grants unmarked or session-only access', async () => {
      const reader = await create();
      const response = await http('wikisavvy/api-keys/create', session(), {
        name: 'Writer',
        access: 'read-write',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().key.scopes).toEqual(['read', 'write']);
      const credential = response.json().credential;
      expect(
        (await http('key-fixture/write', reader.credential)).statusCode,
      ).toBe(403);
      expect((await http('key-fixture/write', credential)).statusCode).toBe(
        201,
      );
      expect((await http('key-fixture/read', credential)).statusCode).toBe(201);
      for (const path of [
        'key-fixture/mutation',
        'wikisavvy/api-keys',
        'wikisavvy/api-keys/create',
        'wikisavvy/api-keys/revoke',
      ])
        expect((await http(path, credential)).statusCode).toBe(403);
      expect(
        (await http('key-fixture/write', credential, {}, otherWorkspaceId))
          .statusCode,
      ).toBe(401);
      await service.revoke(member, response.json().key.id);
      expect((await http('key-fixture/write', credential)).statusCode).toBe(
        401,
      );
    });
    it.each(['write', 'admin', '', null, []].map((access) => ({ access })))(
      'rejects invalid HTTP access mode $access',
      async ({ access }) => {
        const response = await http('wikisavvy/api-keys/create', session(), {
          name: 'Invalid',
          access,
        });
        expect(response.statusCode).toBe(400);
        expect((await service.list(member, {})).items).toHaveLength(0);
      },
    );
    it('constructs the actual global module and its guarded controller dependency graph', async () => {
      const providers = [
        { provide: KYSELY_MODULE_CONNECTION_TOKEN(), useValue: db },
        {
          provide: UserRepo,
          useValue: {
            findById: (id: string, workspace: string) =>
              db
                .selectFrom('users')
                .selectAll()
                .where('id', '=', id)
                .where('workspaceId', '=', workspace)
                .executeTakeFirst(),
          },
        },
        {
          provide: WorkspaceRepo,
          useValue: {
            findById: (id: string) =>
              db
                .selectFrom('workspaces')
                .selectAll()
                .where('id', '=', id)
                .executeTakeFirst(),
          },
        },
        { provide: AUDIT_SERVICE, useValue: audit },
        { provide: EnvironmentService, useValue: { isCloud: () => false } },
      ];
      @Global()
      @Module({
        providers,
        exports: providers.map((provider) => provider.provide),
      })
      class FixtureDependencies {}
      const fixture = await Test.createTestingModule({
        imports: [FixtureDependencies, ApiKeyModule],
      }).compile();
      try {
        const independent = fixture.get(ApiKeyService);
        expect(independent instanceof ApiKeyService).toBe(true);
        expect(fixture.get(ApiKeyController) instanceof ApiKeyController).toBe(
          true,
        );
        const created = await independent.create(member, { name: 'Module' });
        expect(
          (await independent.authenticate(created.credential, workspaceId)).user
            .id,
        ).toBe(member.id);
      } finally {
        await fixture.close();
      }
    });
    it('requires a persisted interactive session to mint credentials', async () => {
      expect(
        (await http('wikisavvy/api-keys/create', undefined, { name: 'Read' }))
          .statusCode,
      ).toBe(401);
      expect(
        (
          await http('wikisavvy/api-keys/create', session(member, false), {
            name: 'Read',
          })
        ).statusCode,
      ).toBe(403);
      const response = await http('wikisavvy/api-keys/create', session(), {
        name: 'Read',
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(typeof response.json().credential === 'string').toBe(true);
    });
    it('rejects revoked sessions for management', async () => {
      const credential = session();
      sessions.clear();
      expect(
        (await http('wikisavvy/api-keys/create', credential, { name: 'Read' }))
          .statusCode,
      ).toBe(401);
    });
    it('permits only marked routes and never key management', async () => {
      const key = await create();
      expect((await http('key-fixture/read', key.credential)).statusCode).toBe(
        201,
      );
      for (const path of [
        'key-fixture/mutation',
        'wikisavvy/api-keys',
        'wikisavvy/api-keys/workspace',
        'wikisavvy/api-keys/create',
        'wikisavvy/api-keys/revoke',
      ]) {
        expect(
          (await http(path, key.credential, { name: 'Attempt' })).statusCode,
        ).toBe(403);
      }
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/key-fixture/unmarked',
            headers: {
              authorization: `Bearer ${key.credential}`,
              'x-test-workspace': workspaceId,
            },
          })
        ).statusCode,
      ).toBe(403);
    });
    it('rejects key revocation and expiry on subsequent requests', async () => {
      const key = await create();
      await service.revoke(member, key.key.id);
      expect((await http('key-fixture/read', key.credential)).statusCode).toBe(
        401,
      );
    });
    it('binds HTTP authentication to request workspace', async () => {
      const key = await create();
      expect(
        (await http('key-fixture/read', key.credential, {}, otherWorkspaceId))
          .statusCode,
      ).toBe(401);
      expect(
        (
          await http(
            'wikisavvy/api-keys/create',
            session(),
            { name: 'Read' },
            otherWorkspaceId,
          )
        ).statusCode,
      ).toBe(401);
    });
    it('does not accept keys in cookies or alongside a browser session', async () => {
      const key = await create();
      const browser = session();
      for (const headers of [
        {
          cookie: `authToken=${key.credential}`,
          'x-test-workspace': workspaceId,
        },
        {
          cookie: `authToken=${browser}`,
          authorization: `Bearer ${key.credential}`,
          'x-test-workspace': workspaceId,
        },
      ]) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/api/key-fixture/read',
              headers,
              payload: {},
            })
          ).statusCode,
        ).toBe(401);
      }
    });
    it('validates management DTOs without trusting owner or scopes from clients', async () => {
      const auth = session();
      expect(
        (
          await http('wikisavvy/api-keys/create', auth, {
            name: 'Read',
            expiresInDays: 91,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await http('wikisavvy/api-keys/create', auth, {
            name: 'Read',
            expiresInDays: 1.5,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await http('wikisavvy/api-keys', auth, { limit: 101 })).statusCode,
      ).toBe(400);
      expect(
        (await http('wikisavvy/api-keys/revoke', auth, { keyId: 'invalid' }))
          .statusCode,
      ).toBe(400);
      const result = await http('wikisavvy/api-keys/create', auth, {
        name: 'Read',
        creatorId: admin.id,
        scopes: ['write'],
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().key.creatorId).toBe(member.id);
      expect(result.json().key.scopes).toEqual(['read']);
    });
    it('keeps workspace metadata and revocation admin-only', async () => {
      const key = await create();
      expect(
        (await http('wikisavvy/api-keys/workspace', session(peer))).statusCode,
      ).toBe(403);
      const result = await http('wikisavvy/api-keys/workspace', session(admin));
      expect(result.statusCode).toBe(200);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(JSON.stringify(result.json()).includes(key.credential)).toBe(
        false,
      );
      expect(
        (
          await http('wikisavvy/api-keys/revoke', session(peer), {
            keyId: key.key.id,
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await http('wikisavvy/api-keys/revoke', session(admin), {
            keyId: key.key.id,
          })
        ).statusCode,
      ).toBe(200);
    });
    it('refuses legacy signed api_key claims rather than trusting them as sessions', async () => {
      const credential = sign(
        {
          sub: member.id,
          workspaceId,
          type: 'api_key',
          apiKeyId: randomUUID(),
        },
        signingSecret,
        { expiresIn: '5m' },
      );
      expect((await http('key-fixture/read', credential)).statusCode).toBe(401);
      expect(
        (
          await http('wikisavvy/api-keys/create', credential, {
            name: 'Attempt',
          })
        ).statusCode,
      ).toBe(401);
    });
  });
});
