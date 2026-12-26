/** True only for absolute http(s) URLs, i.e. values that are safe to use as an external link. */
export function isHttpUrl(value: string | null | undefined): boolean {
  if (!value) return false
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}
