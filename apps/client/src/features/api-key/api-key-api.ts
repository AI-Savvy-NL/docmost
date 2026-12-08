import api from "@/lib/api-client";

export type ApiKeyRecord = {
  id: string;
  name: string;
  creatorId: string;
  workspaceId: string;
  scopes: string[];
  expiresAt: string;
  createdAt: string;
  lastUsedAt: string | null;
  deletedAt: string | null;
  canRevoke: boolean;
};
export async function listApiKeys(
  options: { limit?: number; cursor?: string },
  workspace = false,
): Promise<{ items: ApiKeyRecord[]; nextCursor: string | null }> {
  return (
    await api.post(
      `/wikisavvy/api-keys${workspace ? "/workspace" : ""}`,
      options,
    )
  ).data;
}
export async function createApiKey(input: {
  name: string;
  expiresInDays: number;
  access?: "read" | "read-write";
}): Promise<{ key: ApiKeyRecord; credential: string }> {
  return (await api.post("/wikisavvy/api-keys/create", input)).data;
}
export async function revokeApiKey(keyId: string): Promise<void> {
  await api.post("/wikisavvy/api-keys/revoke", { keyId });
}
