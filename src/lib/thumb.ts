export function validThumbBase64(value: unknown): string | null {
  return typeof value === "string" &&
    value.length <= 4096 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : null;
}

export function thumbDataUrl(
  value: string | null | undefined,
): string | null {
  const valid = validThumbBase64(value);
  return valid ? `data:image/jpeg;base64,${valid}` : null;
}
