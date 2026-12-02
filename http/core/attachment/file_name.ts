// A name is one file, never a place: its last `/` or `\` segment, without the control characters that could cut it
// short or the marks that reorder how it reads (RFC 6266 §4.3). Empty when no file could be called what is left.
export function fileName(name: string): string {
  const last = name
    .toWellFormed()
    .split(/[/\\]/)
    .at(-1)!
    .replaceAll(/[\p{Cc}\p{Bidi_Control}\uFEFF]/gu, '')

  return last === '.' || last === '..' ? '' : last
}
