import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import ApiKeysPage from "./api-keys-page";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  revoke: vi.fn(),
  user: { id: "member", workspaceId: "workspace", role: "member" },
}));
vi.mock("./api-key-api", () => ({
  listApiKeys: mocks.list,
  createApiKey: mocks.create,
  revokeApiKey: mocks.revoke,
}));
vi.mock("jotai", () => ({ useAtomValue: () => mocks.user }));
vi.mock("@/features/user/atoms/current-user-atom", () => ({
  userAtom: "user",
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (text: string) => text }),
}));
const record = {
  id: "key-one",
  name: "Reader",
  creatorId: "member",
  workspaceId: "workspace",
  scopes: ["read"],
  expiresAt: "2099-01-01T00:00:00Z",
  createdAt: "2026-11-28T00:00:00Z",
  lastUsedAt: null,
  deletedAt: null,
  canRevoke: true,
};
const fixtureSecret = "fixture-secret-not-a-real-credential";
function show(workspace = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <MantineProvider env="test">
      <QueryClientProvider client={client}>
        <ApiKeysPage workspace={workspace} />
      </QueryClientProvider>
    </MantineProvider>,
  );
  return { client, ...view };
}
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
beforeEach(() => {
  mocks.user = { id: "member", workspaceId: "workspace", role: "member" };
  mocks.list
    .mockReset()
    .mockResolvedValue({ items: [record], nextCursor: null });
  mocks.create
    .mockReset()
    .mockResolvedValue({ key: record, credential: fixtureSecret });
  mocks.revoke.mockReset().mockResolvedValue({ revoked: true });
});
afterEach(cleanup);

it("shows read-only scope, expiry and the narrow browser SSO boundary", async () => {
  show();
  expect(await screen.findByText("Reader")).toBeTruthy();
  expect(
    screen.getByText(/explicitly supported personal-key API routes/i),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "New API key" })).toBeTruthy();
});
it("requires explicit read/write selection and warns before issuing a writer", async () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: "New API key" }));
  fireEvent.change(await screen.findByLabelText(/^Name/), {
    target: { value: "Writer" },
  });
  fireEvent.click(screen.getByRole("combobox", { name: "Access" }));
  fireEvent.click(await screen.findByRole("option", { name: "Read + write" }));
  expect(
    screen.getByText(/can create and update pages and upload new attachments/i),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  await screen.findByLabelText("API key");
  expect(mocks.create.mock.calls[0][0]).toEqual({
    name: "Writer",
    expiresInDays: 30,
    access: "read-write",
  });
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByLabelText("API key")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "New API key" }));
  expect(
    (
      (await screen.findByRole("combobox", {
        name: "Access",
      })) as HTMLInputElement
    ).value,
  ).toBe("Read-only");
});
it("displays persisted writer scopes accurately without allowing upgrades", async () => {
  mocks.list.mockResolvedValue({
    items: [{ ...record, scopes: ["read", "write"] }],
    nextCursor: null,
  });
  show();
  expect(await screen.findByText("Read + write")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /edit|upgrade/i })).toBeNull();
});
it("creates with bounded expiry and removes the one-time secret after dismissal", async () => {
  const { client } = show();
  fireEvent.click(screen.getByRole("button", { name: "New API key" }));
  fireEvent.change(await screen.findByLabelText(/^Name/), {
    target: { value: "Automation" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  const input = await screen.findByLabelText("API key");
  expect((input as HTMLInputElement).value === fixtureSecret).toBe(true);
  expect(mocks.create.mock.calls[0][0]).toEqual({
    name: "Automation",
    expiresInDays: 30,
  });
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
    ).includes(fixtureSecret),
  ).toBe(false);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(input.getAttribute("type")).toBe("password");
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByLabelText("API key")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "New API key" }));
  expect(screen.queryByLabelText("API key")).toBeNull();
});
it("keeps the create form usable after failure without exposing raw errors", async () => {
  mocks.create.mockRejectedValue(new Error(fixtureSecret));
  show();
  fireEvent.click(screen.getByRole("button", { name: "New API key" }));
  fireEvent.change(await screen.findByLabelText(/^Name/), {
    target: { value: "Retry" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  expect(await screen.findByText("Could not create API key")).toBeTruthy();
  expect(screen.queryByText(fixtureSecret)).toBeNull();
  expect((screen.getByLabelText(/^Name/) as HTMLInputElement).value).toBe(
    "Retry",
  );
});
it("confirms revocation and reports failures without losing the selected key", async () => {
  mocks.revoke.mockRejectedValueOnce(new Error(fixtureSecret));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Revoke Reader" }));
  expect(mocks.revoke).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
  expect(await screen.findByText("Could not revoke API key")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Revoke key" }));
  await waitFor(() => expect(mocks.revoke).toHaveBeenCalledTimes(2));
  expect(mocks.revoke.mock.calls[0][0]).toBe(record.id);
});
it("hides workspace administration from members without requesting metadata", () => {
  show(true);
  expect(
    screen.getByText("Workspace API-key administration requires an admin"),
  ).toBeTruthy();
  expect(mocks.list).not.toHaveBeenCalled();
});
it("lets admins inspect and revoke workspace keys but never mint for others", async () => {
  mocks.user.role = "admin";
  show(true);
  expect(await screen.findByText("Reader")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New API key" })).toBeNull();
  expect(screen.getByRole("button", { name: "Revoke Reader" })).toBeTruthy();
  expect(mocks.list.mock.calls[0][1]).toBe(true);
});
it("renders loading, empty and error states with retry", async () => {
  mocks.list
    .mockRejectedValueOnce(new Error(fixtureSecret))
    .mockResolvedValue({ items: [], nextCursor: null });
  show();
  expect(screen.getByRole("status")).toBeTruthy();
  expect(await screen.findByText("Could not load API keys")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No API keys")).toBeTruthy();
});
it("paginates and can return to the first page", async () => {
  mocks.list
    .mockResolvedValueOnce({ items: [record], nextCursor: "cursor" })
    .mockResolvedValue({
      items: [{ ...record, id: "two", name: "Second" }],
      nextCursor: null,
    });
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
  expect(await screen.findByText("Second")).toBeTruthy();
  expect(mocks.list.mock.calls[1][0].cursor).toBe("cursor");
  expect(screen.getByRole("button", { name: "First page" })).toBeTruthy();
});
it("labels revoked and expired keys and disables unavailable revocation", async () => {
  mocks.list.mockResolvedValue({
    items: [
      { ...record, deletedAt: "2026-11-28T01:00:00Z", canRevoke: false },
      {
        ...record,
        id: "expired",
        name: "Old",
        expiresAt: "2000-01-01T00:00:00Z",
      },
    ],
    nextCursor: null,
  });
  show();
  expect(await screen.findByText("Revoked")).toBeTruthy();
  expect(screen.getByText("Expired")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Revoke Reader" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
it("replaces only the original API-key routes and keeps authorized applications separate", () => {
  const app = readFileSync(resolve("src/App.tsx"), "utf8");
  expect(app).toContain("@/features/api-key/api-keys-page");
  expect(app).not.toContain("@/ee/api-key/");
  expect(app).toMatch(
    /path=\{"account\/api-keys"\}[\s\S]*?element=\{<ApiKeysPage/,
  );
  expect(app).toMatch(
    /path=\{"api-keys"\}[\s\S]*?element=\{<ApiKeysPage workspace/,
  );
  expect(app).toMatch(
    /path=\{"account\/api-keys\/authorized-apps"\}[\s\S]*?FeatureUnavailable/,
  );
});
