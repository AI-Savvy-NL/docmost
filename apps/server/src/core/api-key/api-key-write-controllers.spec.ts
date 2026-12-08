import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PageController } from '../page/page.controller';
import { AttachmentController } from '../attachment/attachment.controller';

const user = { id: 'writer', workspaceId: 'workspace' } as any;
const workspace = { id: 'workspace', hostname: 'fixture' } as any;
const page = { id: 'page', spaceId: 'space', workspaceId: 'workspace' };
const personal = { user: { apiKey: { personal: true } } };

function pages() {
  const service = {
    create: jest.fn().mockResolvedValue(page),
    update: jest.fn().mockResolvedValue(page),
    validateContentInput: jest.fn().mockResolvedValue(undefined),
  };
  const repo = { findById: jest.fn().mockResolvedValue(page) };
  const access = {
    validateCanEdit: jest.fn().mockResolvedValue({ hasRestriction: false }),
    validateCanViewWithPermissions: jest
      .fn()
      .mockResolvedValue({ canEdit: true, hasRestriction: false }),
  };
  const ability = {
    createForUser: jest.fn().mockResolvedValue({ cannot: () => false }),
  };
  const controller = new (PageController as any)(
    service,
    repo,
    {},
    ability,
    access,
    {},
    {},
    { log: jest.fn() },
  );
  return { controller, service, repo, access, ability };
}
function uploads(fields: Record<string, any> = {}, deleted = false) {
  const file = { fields: { pageId: { value: 'page' }, ...fields } };
  const req = { ...personal, file: jest.fn().mockResolvedValue(file) };
  const service = {
    uploadFile: jest
      .fn()
      .mockResolvedValue({ id: 'attachment', fileName: 'test.txt' }),
  };
  const repo = {
    findById: jest
      .fn()
      .mockResolvedValue({ ...page, deletedAt: deleted ? new Date() : null }),
  };
  const access = {
    validateCanEdit: jest.fn().mockResolvedValue({ hasRestriction: false }),
  };
  const res = { send: jest.fn((value) => value) };
  const controller = new (AttachmentController as any)(
    service,
    {},
    {},
    {},
    repo,
    {},
    { getFileUploadSizeLimit: () => '20mb' },
    {},
    access,
    { getUrl: () => 'https://fixture.invalid' },
    { log: jest.fn() },
  );
  return { controller, req, res, service, access };
}

describe('Personal-key write controller boundaries', () => {
  it('checks root creation and restricted parent edit permissions before writing', async () => {
    const root = pages();
    root.ability.createForUser.mockResolvedValue({ cannot: () => true });
    await expect(
      root.controller.create({ spaceId: 'space' }, user, workspace),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(root.service.create).not.toHaveBeenCalled();
    const child = pages();
    child.access.validateCanEdit.mockRejectedValue(new ForbiddenException());
    await expect(
      child.controller.create(
        { spaceId: 'space', parentPageId: 'page' },
        user,
        workspace,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(child.service.create).not.toHaveBeenCalled();
  });
  it('retains content operations and current edit permission checks', async () => {
    const { controller, service, access } = pages();
    const dto = {
      pageId: 'page',
      content: 'More',
      operation: 'append',
      format: 'markdown',
    };
    await controller.update(dto, user, personal);
    expect(access.validateCanEdit).toHaveBeenCalledWith(page, user);
    expect(service.update).toHaveBeenCalledWith(page, dto, user);
    access.validateCanEdit.mockRejectedValue(new ForbiddenException());
    await expect(controller.update(dto, user, personal)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(service.update).toHaveBeenCalledTimes(1);
  });
  it.each([
    { coverPhoto: null },
    { coverPhoto: '/api/files/example' },
    { coverPosition: 0 },
  ])(
    'refuses personal cover mutations before service side effects',
    async (fields) => {
      const { controller, service } = pages();
      await expect(
        controller.update({ pageId: 'page', ...fields }, user, personal),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(service.update).not.toHaveBeenCalled();
    },
  );
  it('preserves interactive-user cover behavior', async () => {
    const { controller, service } = pages();
    await controller.update({ pageId: 'page', coverPhoto: null }, user, {
      user: { authType: 'access' },
    });
    expect(service.update).toHaveBeenCalledTimes(1);
  });
  it('validates personal-key content before any metadata mutation', async () => {
    const { controller, service } = pages();
    service.validateContentInput.mockRejectedValue(
      new BadRequestException('Invalid content'),
    );
    await expect(
      controller.update(
        {
          pageId: 'page',
          title: 'Must not change',
          content: { type: 'unknown' },
          format: 'json',
          operation: 'replace',
        },
        user,
        personal,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.update).not.toHaveBeenCalled();
  });
  it('refuses updating deleted pages with a personal credential', async () => {
    const { controller, service, repo } = pages();
    repo.findById.mockResolvedValue({ ...page, deletedAt: new Date() });
    await expect(
      controller.update({ pageId: 'page', title: 'Changed' }, user, personal),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(service.update).not.toHaveBeenCalled();
  });
  it.each([
    { attachmentId: { value: '00000000-0000-4000-8000-000000000000' } },
    { type: { value: 'page-cover' } },
  ])('refuses personal file overwrites or cover uploads', async (fields) => {
    const { controller, req, res, service } = uploads(fields);
    await expect(
      controller.uploadFile(req, res, user, workspace),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.uploadFile).not.toHaveBeenCalled();
  });
  it('uploads new regular files only after checking edit permission and size bounds', async () => {
    const { controller, req, res, service, access } = uploads();
    await controller.uploadFile(req, res, user, workspace);
    expect(req.file).toHaveBeenCalledWith({
      limits: { fileSize: 20 * 1024 * 1024, fields: 3, files: 1 },
    });
    expect(access.validateCanEdit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'page' }),
      user,
    );
    expect(service.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: undefined,
        type: 'file',
        pageId: 'page',
      }),
    );
    access.validateCanEdit.mockRejectedValue(new ForbiddenException());
    await expect(
      controller.uploadFile(req, res, user, workspace),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.uploadFile).toHaveBeenCalledTimes(1);
  });
  it('refuses uploads into a deleted page', async () => {
    const { controller, req, res, service } = uploads({}, true);
    await expect(
      controller.uploadFile(req, res, user, workspace),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(service.uploadFile).not.toHaveBeenCalled();
  });
});
