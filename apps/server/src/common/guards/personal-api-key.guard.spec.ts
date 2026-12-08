import {
  Controller,
  ExecutionContext,
  ForbiddenException,
  Post,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PersonalApiKeyRead } from '../decorators/personal-api-key-read.decorator';
import { RequireSessionAuth } from '../decorators/require-session-auth.decorator';
import { OAuthScope } from '../decorators/oauth-scope.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { JwtType } from '../../core/auth/dto/jwt-payload';
import { PageController } from '../../core/page/page.controller';
import { SearchController } from '../../core/search/search.controller';
import { AttachmentController } from '../../core/attachment/attachment.controller';

@Controller('fixture')
class Routes {
  @Post('read') @PersonalApiKeyRead() read() {}
  @Post('mutation') mutation() {}
  @Post('oauth-read') @OAuthScope('read') oauthRead() {}
  @Post('session') @PersonalApiKeyRead() @RequireSessionAuth() session() {}
  @Post('write') @SetMetadata('personalApiKeyWrite', true) write() {}
  @Post('ambiguous')
  @PersonalApiKeyRead()
  @SetMetadata('personalApiKeyWrite', true)
  ambiguous() {}
}
const identity = () => ({
  user: { id: 'user' },
  workspace: { id: 'workspace' },
  authType: JwtType.API_KEY,
  apiKey: { id: 'key', personal: true, scopes: ['read'] },
});
function setup(method: keyof Routes = 'read', req: any = {}) {
  const request = { raw: { workspaceId: 'workspace' }, headers: {}, ...req };
  const service = { authenticate: jest.fn().mockResolvedValue(identity()) };
  const guard = new (JwtAuthGuard as any)(
    new Reflector(),
    { isCloud: () => false },
    service,
  ) as JwtAuthGuard;
  const context = {
    getHandler: () => Routes.prototype[method],
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard, context, request, service };
}
describe('Personal API-key authentication boundary', () => {
  it('authenticates a strict Bearer header and binds workspace', async () => {
    const credential = 'wsk_fixture';
    const { guard, context, request, service } = setup('read', {
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(await guard.canActivate(context)).toBe(true);
    expect(service.authenticate.mock.calls[0][1]).toBe('workspace');
    expect(request.user.apiKey.personal).toBe(true);
  });
  it('refuses mixed cookie and API-key credentials', async () => {
    const { guard, context, service } = setup('read', {
      headers: { authorization: 'Bearer wsk_fixture' },
      cookies: { authToken: 'session' },
    });
    let refused = false;
    try {
      await guard.canActivate(context);
    } catch (error) {
      refused = error instanceof UnauthorizedException;
    }
    expect(refused).toBe(true);
    expect(service.authenticate).not.toHaveBeenCalled();
  });
  it('refuses additional header fields instead of accepting a prefix', async () => {
    const { guard, context, service } = setup('read', {
      headers: { authorization: 'Bearer wsk_fixture trailing' },
    });
    let refused = false;
    try {
      await guard.canActivate(context);
    } catch (error) {
      refused = error instanceof UnauthorizedException;
    }
    expect(refused).toBe(true);
    expect(service.authenticate).not.toHaveBeenCalled();
  });
  it.each(['mutation', 'oauthRead', 'session'] as const)(
    'denies %s regardless of inherited read metadata',
    (method) => {
      const { guard, context } = setup(method);
      expect(() =>
        guard.handleRequest(null, identity(), null, context),
      ).toThrow(ForbiddenException);
    },
  );
  it.each(
    [
      [],
      ['write'],
      ['write', 'read'],
      ['read', 'read'],
      ['read', 'write', 'admin'],
      ['admin'],
    ].map((scopes) => ({ scopes })),
  )('refuses unexpected scopes $scopes', ({ scopes }) => {
    const { guard, context } = setup();
    const user = identity();
    user.apiKey.scopes = scopes;
    expect(() => guard.handleRequest(null, user, null, context)).toThrow(
      ForbiddenException,
    );
  });
  it.each(['read', 'write'] as const)(
    'allows canonical writer on %s marker',
    (method) => {
      const { guard, context } = setup(method);
      const writer = identity();
      writer.apiKey.scopes = ['read', 'write'];
      expect(guard.handleRequest(null, writer, null, context)).toBe(writer);
    },
  );
  it('denies read-only credentials on a write marker', () => {
    const { guard, context } = setup('write');
    expect(() => guard.handleRequest(null, identity(), null, context)).toThrow(
      ForbiddenException,
    );
  });
  it.each(['mutation', 'oauthRead', 'session', 'ambiguous'] as const)(
    'never lets a writer inherit access to %s',
    (method) => {
      const { guard, context } = setup(method);
      const writer = identity();
      writer.apiKey.scopes = ['read', 'write'];
      expect(() => guard.handleRequest(null, writer, null, context)).toThrow(
        ForbiddenException,
      );
    },
  );
  it('marks only the three reviewed personal-write handlers', () => {
    const reflector = new Reflector();
    const marked: string[] = [];
    for (const controller of [
      PageController,
      SearchController,
      AttachmentController,
    ]) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(
          controller.prototype,
          name,
        )?.value;
        if (
          typeof handler === 'function' &&
          reflector.get('personalApiKeyWrite', handler)
        )
          marked.push(`${controller.name}.${name}`);
      }
    }
    expect(marked.sort()).toEqual([
      'AttachmentController.uploadFile',
      'PageController.create',
      'PageController.update',
    ]);
  });
  it('allows only the reviewed handler markers', () => {
    const reflector = new Reflector();
    const marked: string[] = [];
    for (const controller of [
      PageController,
      SearchController,
      AttachmentController,
    ]) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(
          controller.prototype,
          name,
        )?.value;
        if (
          typeof handler === 'function' &&
          reflector.get('personalApiKeyRead', handler)
        )
          marked.push(`${controller.name}.${name}`);
      }
    }
    expect(marked.sort()).toEqual([
      'AttachmentController.getFile',
      'PageController.getPage',
      'SearchController.pageSearch',
      'SearchController.searchSuggestions',
    ]);
  });
});
