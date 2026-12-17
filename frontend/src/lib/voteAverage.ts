const HALF_VOTE = '½';

export function parseNumericVote(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === HALF_VOTE) {
    return 0.5;
  }

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function calculateAverageVote(values: readonly string[]): string | null {
  const numericPoints = values
    .map((value) => parseNumericVote(value))
    .filter((value): value is number => value !== null);

  if (numericPoints.length === 0) {
    return null;
  }

  const sum = numericPoints.reduce((total, value) => total + value, 0);
  return (sum / numericPoints.length).toFixed(1);
}
