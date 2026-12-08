export function isPersonalApiKeyScopes(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value[0] === 'read' &&
    (value.length === 1 || (value.length === 2 && value[1] === 'write'))
  );
}
