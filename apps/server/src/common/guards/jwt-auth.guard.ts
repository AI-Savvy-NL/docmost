import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import {
  OAUTH_SCOPE_KEY,
  OAuthRouteScope,
} from '../decorators/oauth-scope.decorator';
import {
  API_KEY_SCOPE_KEY,
  ApiKeyRouteScope,
} from '../decorators/api-key-scope.decorator';
import { REQUIRE_SESSION_AUTH_KEY } from '../decorators/require-session-auth.decorator';
import { JwtType } from '../../core/auth/dto/jwt-payload';
import { Reflector } from '@nestjs/core';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { addDays } from 'date-fns';
import { ApiKeyService } from '../../core/api-key/api-key.service';
import { PERSONAL_API_KEY_READ } from '../decorators/personal-api-key-read.decorator';
import { PERSONAL_API_KEY_WRITE } from '../decorators/personal-api-key-write.decorator';
import { isPersonalApiKeyScopes } from '../helpers/personal-api-key-scopes';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  private logger = new Logger('JwtAuthGuard');

  constructor(
    private reflector: Reflector,
    private environmentService: EnvironmentService,
    private readonly apiKeys: ApiKeyService,
  ) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const header = request.headers?.authorization;
    if (typeof header === 'string' && /^Bearer wsk_/i.test(header)) {
      if (request.cookies?.authToken || !/^Bearer wsk_[^\s]+$/i.test(header)) {
        throw new UnauthorizedException();
      }
      return this.authenticatePersonalKey(header.slice(7), request, context);
    }
    return super.canActivate(context);
  }

  private async authenticatePersonalKey(
    credential: string,
    request: any,
    context: ExecutionContext,
  ) {
    const user = await this.apiKeys.authenticate(
      credential,
      request.raw?.workspaceId,
    );
    request.user = this.handleRequest(null, user, null, context);
    return true;
  }

  handleRequest(err: any, user: any, info: any, ctx: ExecutionContext) {
    if (err || !user) {
      throw err || new UnauthorizedException();
    }

    const requiresSession = this.reflector.getAllAndOverride<boolean>(
      REQUIRE_SESSION_AUTH_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (requiresSession && user.authType !== JwtType.ACCESS) {
      this.logger.debug(
        `session-only endpoint ${ctx.getClass()?.name}.${ctx.getHandler()?.name} refused authType ${user.authType}`,
      );
      throw new ForbiddenException(
        'This action requires an interactive user session',
      );
    }

    if (user.authType === JwtType.API_KEY && user.apiKey?.personal === true) {
      const read = !!this.reflector.get<boolean>(
        PERSONAL_API_KEY_READ,
        ctx.getHandler(),
      );
      const write = !!this.reflector.get<boolean>(
        PERSONAL_API_KEY_WRITE,
        ctx.getHandler(),
      );
      const scopes = user.apiKey.scopes;
      if (
        !isPersonalApiKeyScopes(scopes) ||
        read === write ||
        (write && !scopes.includes('write'))
      ) {
        throw new ForbiddenException(
          'Personal API keys cannot access this endpoint',
        );
      }
      return user;
    }

    if (user.oauth) {
      const required = this.reflector.getAllAndOverride<
        OAuthRouteScope | undefined
      >(OAUTH_SCOPE_KEY, [ctx.getHandler(), ctx.getClass()]);
      if (!required) {
        this.logger.warn(
          `oauth scope check: no @OAuthScope metadata on ${ctx.getClass()?.name}.${ctx.getHandler()?.name}`,
        );
        throw new ForbiddenException(
          'OAuth tokens cannot access this endpoint',
        );
      }
      const scopes: string[] = user.oauth.scopes ?? [];
      const satisfied =
        required === 'read'
          ? scopes.includes('read') || scopes.includes('write')
          : scopes.includes('write');
      if (!satisfied) {
        throw new ForbiddenException('insufficient_scope');
      }
    }

    if (user.authType === JwtType.API_KEY) {
      const scopes: string[] = user.apiKey?.scopes ?? [];
      if (!scopes.includes('write')) {
        const routeScope =
          this.reflector.get<ApiKeyRouteScope | undefined>(
            API_KEY_SCOPE_KEY,
            ctx.getHandler(),
          ) ??
          this.reflector.getAllAndOverride<OAuthRouteScope | undefined>(
            OAUTH_SCOPE_KEY,
            [ctx.getHandler(), ctx.getClass()],
          );
        if (routeScope !== 'read' || !scopes.includes('read')) {
          throw new ForbiddenException(
            'Read-only API keys cannot access this endpoint',
          );
        }
      }
    }

    this.setJoinedWorkspacesCookie(user, ctx);
    return user;
  }

  setJoinedWorkspacesCookie(user: any, ctx: ExecutionContext) {
    if (this.environmentService.isCloud()) {
      const req = ctx.switchToHttp().getRequest();
      const res = ctx.switchToHttp().getResponse();

      const workspaceId = user?.workspace?.id;
      let workspaceIds = [];
      try {
        workspaceIds = req.cookies.joinedWorkspaces
          ? JSON.parse(req.cookies.joinedWorkspaces)
          : [];
      } catch (err) {
        /* empty */
      }

      if (!workspaceIds.includes(workspaceId)) {
        workspaceIds.push(workspaceId);
      }

      res.setCookie('joinedWorkspaces', JSON.stringify(workspaceIds), {
        httpOnly: false,
        sameSite: 'lax',
        domain: '.' + this.environmentService.getSubdomainHost(),
        path: '/',
        expires: addDays(new Date(), 365),
        secure: this.environmentService.isHttps(),
      });
    }
  }
}
