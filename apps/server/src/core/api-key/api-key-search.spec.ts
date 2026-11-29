import { SearchController } from '../search/search.controller';

describe('Personal API-key suggestion scope', () => {
  function fixture() {
    const service = {
      searchSuggestions: jest
        .fn()
        .mockResolvedValue({ users: [], groups: [], pages: [] }),
    };
    const controller = new SearchController(
      service as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { controller, service };
  }
  it('does not expose the user or group directory to personal content keys', async () => {
    const { controller, service } = fixture();
    await (controller.searchSuggestions as any)(
      {
        query: '',
        includeUsers: true,
        includeGroups: true,
        includePages: true,
      },
      { id: 'user' },
      { id: 'workspace' },
      { user: { apiKey: { personal: true } } },
    );
    expect(service.searchSuggestions.mock.calls[0][0]).toEqual({
      query: '',
      includeUsers: false,
      includeGroups: false,
      includePages: true,
    });
  });
  it('preserves browser-session suggestion flags', async () => {
    const { controller, service } = fixture();
    await controller.searchSuggestions(
      {
        query: '',
        includeUsers: true,
        includeGroups: true,
        includePages: true,
      },
      { id: 'user' } as any,
      { id: 'workspace' } as any,
    );
    expect(service.searchSuggestions.mock.calls[0][0].includeUsers).toBe(true);
    expect(service.searchSuggestions.mock.calls[0][0].includeGroups).toBe(true);
  });
});
