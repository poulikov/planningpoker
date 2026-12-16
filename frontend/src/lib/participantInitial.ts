export function getParticipantInitial(name?: string | null): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) {
    return '?';
  }
  return trimmed[0].toUpperCase();
}
