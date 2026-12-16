function authorActionLimit(): number {
  const raw = process.env.AUTHOR_ACTION_RATE_LIMIT;
  if (raw === undefined || raw.trim() === '') {
    return 60;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return 60;
  }

  return parsed;
}

export function authorActionRateLimitOptions() {
  return {
    windowMs: 60 * 1000,
    limit: authorActionLimit(),
    standardHeaders: true as const,
    legacyHeaders: false as const,
    message: { error: 'Too many requests' },
  };
}
