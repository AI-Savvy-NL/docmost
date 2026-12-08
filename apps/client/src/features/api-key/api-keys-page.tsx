import { useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Container,
  Group,
  Modal,
  NumberInput,
  PasswordInput,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { userAtom } from "@/features/user/atoms/current-user-atom";
import {
  ApiKeyRecord,
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from "./api-key-api";

export default function ApiKeysPage({
  workspace = false,
}: {
  workspace?: boolean;
}) {
  const user = useAtomValue(userAtom);
  const { t } = useTranslation();
  if (!user) return <Text role="status">{t("Loading account")}</Text>;
  if (workspace && user.role !== "owner" && user.role !== "admin")
    return (
      <Alert role="alert">
        {t("Workspace API-key administration requires an admin")}
      </Alert>
    );
  return (
    <ApiKeysPanel
      key={`${user.id}:${user.workspaceId}:${workspace}`}
      user={user}
      workspace={workspace}
    />
  );
}

function ApiKeysPanel({
  user,
  workspace,
}: {
  user: { id: string; workspaceId: string };
  workspace: boolean;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [cursor, setCursor] = useState<string>();
  const queryRoot = ["personal-api-keys", user.workspaceId, user.id, workspace];
  const query = useQuery({
    queryKey: [...queryRoot, cursor],
    queryFn: () => listApiKeys({ limit: 25, cursor }, workspace),
    staleTime: 0,
  });
  const [opened, setOpened] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState<string | number>(30);
  const [access, setAccess] = useState<"read" | "read-write">("read");
  const [credential, setCredential] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [copyState, setCopyState] = useState("");
  const [selected, setSelected] = useState<ApiKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState("");
  function closeCreate() {
    if (creating) return;
    setOpened(false);
    setCredential(null);
    setCopyState("");
  }
  async function create() {
    const expiry = Number(days);
    if (
      creating ||
      !name.trim() ||
      !Number.isInteger(expiry) ||
      expiry < 1 ||
      expiry > 90
    )
      return;
    setCreating(true);
    setCreateError("");
    try {
      const result = await createApiKey({
        name: name.trim(),
        expiresInDays: expiry,
        ...(access === "read-write" ? { access } : {}),
      });
      setCredential(result.credential);
      setCursor(undefined);
      void client.invalidateQueries({ queryKey: queryRoot });
    } catch {
      setCreateError(t("Could not create API key"));
    } finally {
      setCreating(false);
    }
  }
  async function revoke() {
    if (!selected || revoking) return;
    setRevoking(true);
    setRevokeError("");
    try {
      await revokeApiKey(selected.id);
      setSelected(null);
      void client.invalidateQueries({ queryKey: queryRoot });
    } catch {
      setRevokeError(t("Could not revoke API key"));
    } finally {
      setRevoking(false);
    }
  }
  const date = (value: string | null) =>
    value ? new Date(value).toLocaleString() : t("Never");
  return (
    <Container size="lg" py="xl">
      <Stack>
        <Group justify="space-between">
          <Title order={2}>
            {t(workspace ? "Workspace API keys" : "API keys")}
          </Title>
          {!workspace && (
            <Button
              onClick={() => {
                setOpened(true);
                setCredential(null);
                setName("");
                setDays(30);
                setAccess("read");
                setCreateError("");
                setCopyState("");
              }}
            >
              {t("New API key")}
            </Button>
          )}
        </Group>
        <Text>
          {t(
            "Personal keys use the owner's current page and workspace permissions. Access is read-only by default. Default expiry is 30 days, maximum 90 days.",
          )}
        </Text>
        <Alert>
          {t(
            "Only explicitly supported personal-key API routes bypass browser SSO. Key and security management still require an interactive browser session. External access depends on the approved proxy allowlist.",
          )}
        </Alert>
        {workspace && (
          <Text>
            {t(
              "Admins may inspect key metadata and revoke access. Create your own keys in account settings; credentials cannot be retrieved.",
            )}
          </Text>
        )}
        {query.isPending && <Text role="status">{t("Loading API keys")}</Text>}
        {query.isError && (
          <Alert role="alert" color="red">
            {t("Could not load API keys")}
            <Button variant="subtle" onClick={() => void query.refetch()}>
              {t("Retry")}
            </Button>
          </Alert>
        )}
        {query.data && (
          <>
            {!query.data.items.length ? (
              <Text>{t("No API keys")}</Text>
            ) : (
              <Table.ScrollContainer minWidth={700}>
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      {[
                        "Name",
                        "Owner ID",
                        "Scope",
                        "Expires",
                        "Last used",
                        "Status",
                        "Actions",
                      ].map((label) => (
                        <Table.Th key={label}>{t(label)}</Table.Th>
                      ))}
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {query.data.items.map((key) => {
                      const status = key.deletedAt
                        ? "Revoked"
                        : +new Date(key.expiresAt) <= Date.now()
                          ? "Expired"
                          : "Active";
                      return (
                        <Table.Tr key={key.id}>
                          <Table.Td>{key.name}</Table.Td>
                          <Table.Td>{key.creatorId}</Table.Td>
                          <Table.Td>
                            {t(
                              key.scopes.includes("write")
                                ? "Read + write"
                                : "Read-only",
                            )}
                          </Table.Td>
                          <Table.Td>{date(key.expiresAt)}</Table.Td>
                          <Table.Td>{date(key.lastUsedAt)}</Table.Td>
                          <Table.Td>
                            <Badge>{t(status)}</Badge>
                          </Table.Td>
                          <Table.Td>
                            <Button
                              color="red"
                              variant="subtle"
                              disabled={!key.canRevoke}
                              aria-label={`${t("Revoke")} ${key.name}`}
                              onClick={() => {
                                setSelected(key);
                                setRevokeError("");
                              }}
                            >
                              {t("Revoke")}
                            </Button>
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            )}
            <Group>
              {cursor && (
                <Button variant="default" onClick={() => setCursor(undefined)}>
                  {t("First page")}
                </Button>
              )}
              {query.data.nextCursor && (
                <Button
                  disabled={query.isFetching}
                  onClick={() => setCursor(query.data.nextCursor!)}
                >
                  {t("Next page")}
                </Button>
              )}
            </Group>
          </>
        )}
        <Modal
          opened={opened}
          onClose={closeCreate}
          title={t(credential ? "Save your API key" : "New API key")}
          closeOnClickOutside={!creating}
          closeOnEscape={!creating}
        >
          {credential ? (
            <Stack className="ph-no-capture" data-private>
              <Alert>
                {t(
                  "This credential is shown once. Store it securely before closing; it cannot be retrieved later.",
                )}
              </Alert>
              <PasswordInput
                label={t("API key")}
                value={credential}
                readOnly
                autoComplete="off"
                className="ph-no-capture"
                data-private
                data-1p-ignore
                visibilityToggleButtonProps={{
                  "aria-label": t("Show or hide API key"),
                }}
              />
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(credential);
                    setCopyState(t("Copied"));
                  } catch {
                    setCopyState(
                      t("Could not copy; select and copy the key manually"),
                    );
                  }
                }}
              >
                {t("Copy key")}
              </Button>
              {copyState && <Text role="status">{copyState}</Text>}
              <Button onClick={closeCreate}>{t("Done")}</Button>
            </Stack>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void create();
              }}
            >
              <Stack>
                <Select
                  label={t("Access")}
                  value={access}
                  data={[
                    { value: "read", label: t("Read-only") },
                    { value: "read-write", label: t("Read + write") },
                  ]}
                  allowDeselect={false}
                  disabled={creating}
                  onChange={(value) =>
                    setAccess(value === "read-write" ? "read-write" : "read")
                  }
                />
                {access === "read-write" && (
                  <Alert color="orange">
                    {t(
                      "This key can create and update pages and upload new attachments wherever you can edit. It cannot delete, overwrite attachments, manage covers or change security settings. Existing keys are not upgraded.",
                    )}
                  </Alert>
                )}
                <TextInput
                  label={t("Name")}
                  value={name}
                  required
                  maxLength={100}
                  disabled={creating}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
                <NumberInput<number>
                  label={t("Expires in days")}
                  min={1}
                  max={90}
                  allowDecimal={false}
                  value={days}
                  onChange={setDays}
                  disabled={creating}
                  required
                />
                {createError && (
                  <Alert role="alert" color="red">
                    {createError}
                  </Alert>
                )}
                <Button
                  type="submit"
                  loading={creating}
                  disabled={
                    !name.trim() ||
                    !Number.isInteger(Number(days)) ||
                    Number(days) < 1 ||
                    Number(days) > 90
                  }
                >
                  {t("Create key")}
                </Button>
              </Stack>
            </form>
          )}
        </Modal>
        <Modal
          opened={!!selected}
          onClose={() => {
            if (!revoking) setSelected(null);
          }}
          title={t("Revoke API key")}
          closeOnClickOutside={!revoking}
          closeOnEscape={!revoking}
        >
          <Stack>
            <Text>{selected?.name}</Text>
            <Text>
              {t(
                "Requests authenticated after revocation will be rejected. In-flight requests may finish.",
              )}
            </Text>
            {revokeError && (
              <Alert role="alert" color="red">
                {revokeError}
              </Alert>
            )}
            <Button
              color="red"
              loading={revoking}
              onClick={() => void revoke()}
            >
              {t("Revoke key")}
            </Button>
          </Stack>
        </Modal>
      </Stack>
    </Container>
  );
}
