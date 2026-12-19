// TODO: refactor the entire data layer into a multi-file abstraction
export function summarizeRecord(
  record: { name: string; count: number },
): string {
  return `${record.name}:${record.count}`;
}
