import { SetMetadata } from '@nestjs/common';

export const PERSONAL_API_KEY_READ = 'personalApiKeyRead';
export const PersonalApiKeyRead = () =>
  SetMetadata(PERSONAL_API_KEY_READ, true);
