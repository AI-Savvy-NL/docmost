import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { RequireSessionAuth } from '../../common/decorators/require-session-auth.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ApiKeyService } from './api-key.service';
import {
  CreateApiKeyDto,
  ListApiKeysDto,
  RevokeApiKeyDto,
} from './api-key.dto';

@Controller('wikisavvy/api-keys')
@UseGuards(JwtAuthGuard)
@RequireSessionAuth()
export class ApiKeyController {
  constructor(private readonly keys: ApiKeyService) {}

  private actor(user: User, workspace: Workspace, request: FastifyRequest) {
    if (user.workspaceId !== workspace.id || !request.raw['sessionId'])
      throw new ForbiddenException();
    return { id: user.id, workspaceId: workspace.id };
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  list(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Req() request: FastifyRequest,
    @Body() options: ListApiKeysDto,
  ) {
    return this.keys.list(this.actor(user, workspace, request), options);
  }

  @Post('workspace')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  workspace(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Req() request: FastifyRequest,
    @Body() options: ListApiKeysDto,
  ) {
    return this.keys.list(this.actor(user, workspace, request), options, true);
  }

  @Post('create')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  create(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Req() request: FastifyRequest,
    @Body() input: CreateApiKeyDto,
  ) {
    return this.keys.create(this.actor(user, workspace, request), input);
  }

  @Post('revoke')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revoke(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Req() request: FastifyRequest,
    @Body() input: RevokeApiKeyDto,
  ) {
    return this.keys.revoke(this.actor(user, workspace, request), input.keyId);
  }
}
