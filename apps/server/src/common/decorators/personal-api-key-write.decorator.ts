import { SetMetadata } from '@nestjs/common';

export const PERSONAL_API_KEY_WRITE = 'personalApiKeyWrite';
export const PersonalApiKeyWrite = () =>
  SetMetadata(PERSONAL_API_KEY_WRITE, true);
