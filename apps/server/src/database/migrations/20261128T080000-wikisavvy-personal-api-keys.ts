import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('api_keys')
    .addColumn('credential_hash', 'text')
    .execute();
  await db.schema
    .alterTable('api_keys')
    .addCheckConstraint(
      'api_keys_personal_credential_check',
      sql`
      credential_hash IS NULL OR (
        credential_hash ~ '^[0-9a-f]{64}$'
        AND scopes = '["read"]'::jsonb
        AND expires_at IS NOT NULL
        AND expires_at > created_at
        AND expires_at <= created_at + interval '2160 hours'
      )
    `,
    )
    .execute();
  await db.schema
    .createIndex('api_keys_credential_hash_idx')
    .on('api_keys')
    .column('credential_hash')
    .unique()
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  const existing = await db
    .selectFrom('api_keys')
    .select('id')
    .where('credential_hash', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  if (existing)
    throw new Error(
      'Personal API-key records require an explicit recovery plan before removing digest storage',
    );
  await db.schema.dropIndex('api_keys_credential_hash_idx').execute();
  await db.schema
    .alterTable('api_keys')
    .dropConstraint('api_keys_personal_credential_check')
    .execute();
  await db.schema
    .alterTable('api_keys')
    .dropColumn('credential_hash')
    .execute();
}
