/**
 * Orders strings by UTF-16 code unit, matching the default
 * Array.prototype.sort() ordering with an explicit comparator.
 */
export function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }

  if (left > right) {
    return 1;
  }

  return 0;
}
