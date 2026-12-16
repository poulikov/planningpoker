/**
 * Drop authorId from API and WebSocket payloads.
 * Dates are left intact so JSON responses keep ISO timestamps.
 */
export function omitAuthorId<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => omitAuthorId(item)) as T;
  }

  if (value instanceof Date || value === null || typeof value !== 'object') {
    return value;
  }

  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (key === 'authorId') {
      continue;
    }
    output[key] = omitAuthorId(source[key]);
  }
  return output as T;
}
