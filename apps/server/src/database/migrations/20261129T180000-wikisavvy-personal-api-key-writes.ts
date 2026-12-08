import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE api_keys
    DROP CONSTRAINT api_keys_personal_credential_check,
    ADD CONSTRAINT api_keys_personal_credential_check CHECK (
      credential_hash IS NULL OR (
        credential_hash ~ '^[0-9a-f]{64}$'
        AND scopes IN ('["read"]'::jsonb, '["read","write"]'::jsonb)
        AND expires_at IS NOT NULL
        AND expires_at > created_at
        AND expires_at <= created_at + interval '2160 hours'
      )
    )
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  const existing = await db
    .selectFrom('api_keys')
    .select('id')
    .where('credential_hash', 'is not', null)
    .where('scopes', '<>', sql`'["read"]'::jsonb`)
    .limit(1)
    .executeTakeFirst();
  if (existing)
    throw new Error(
      'Personal write-key records require retaining their scope constraint during recovery',
    );
  await sql`
    ALTER TABLE api_keys
    DROP CONSTRAINT api_keys_personal_credential_check,
    ADD CONSTRAINT api_keys_personal_credential_check CHECK (
      credential_hash IS NULL OR (
        credential_hash ~ '^[0-9a-f]{64}$'
        AND scopes = '["read"]'::jsonb
        AND expires_at IS NOT NULL
        AND expires_at > created_at
        AND expires_at <= created_at + interval '2160 hours'
      )
    )
  `.execute(db);
}
