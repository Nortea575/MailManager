export function isWebMailLink(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\/[^/?#]/iu.test(value)
    && !/[\s\u0000-\u001f\u007f"<>\\]/u.test(value) && URL.canParse(value);
}

export function isMailAnchor(value: string): boolean {
  return value.startsWith('#') && !/[\u0000-\u001f\u007f]/u.test(value);
}
