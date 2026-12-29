import { ErrInvalidByteSize } from './errors.js'

/**
 * A size, as a count of bytes. Write one with the unit constants, such as `10 * MiB`; {@link parseBytes} reads one from
 * text.
 */
export type ByteSize = number

export const Byte: ByteSize = 1
export const KiB: ByteSize = 1_024
export const MiB: ByteSize = 1_048_576
export const GiB: ByteSize = 1_073_741_824
export const TiB: ByteSize = 1_099_511_627_776
export const PiB: ByteSize = 1_125_899_906_842_624

/**
 * JSON Schema `pattern` for byte text in configuration. Text over the largest size passes it, and {@link parseBytes}
 * refuses it.
 */
export const BYTES_PATTERN = '^\\d+(?:[bB]|[kKmMgGtTpP][bB]?)?$'

const re = /^(\d+)([bB]|[kKmMgGtTpP][bB]?)?$/

// Each unit by its letter, lower case. The `b` after it changes nothing.
const UNITS: ReadonlyMap<string, ByteSize> = new Map([
  ['b', Byte],
  ['k', KiB],
  ['m', MiB],
  ['g', GiB],
  ['t', TiB],
  ['p', PiB],
])

// The units text is written in, largest first.
const SPELLINGS: ReadonlyArray<readonly [unit: ByteSize, spelling: string]> = [
  [PiB, 'pb'],
  [TiB, 'tb'],
  [GiB, 'gb'],
  [MiB, 'mb'],
  [KiB, 'kb'],
]

const GRAMMAR = 'expected an integer optionally followed by b, kb, mb, gb, tb or pb'
const OUT_OF_RANGE = 'out of range: a byte size is at most 9007199254740991 bytes, one under 8pb'
const NOT_A_SIZE = 'expected a whole number of bytes from 0 to 9007199254740991'

/**
 * Reads byte text, such as `'512kb'`, `'10MB'` or `'2g'`, as a {@link ByteSize}. Every unit is binary: `'1kb'` is 1,024
 * bytes.
 *
 * @throws {@link ErrInvalidByteSize} when the text is not a byte size, or is over `Number.MAX_SAFE_INTEGER` bytes.
 */
export function parseBytes(text: string): ByteSize {
  const match = re.exec(text)

  if (match === null) {
    throw new ErrInvalidByteSize(text, GRAMMAR)
  }

  const unit = match[2] === undefined ? Byte : UNITS.get(match[2].charAt(0).toLowerCase())!
  // A power of two scales exactly, so a product that is still safe is the exact size.
  const size = Number(match[1]) * unit

  if (!Number.isSafeInteger(size)) {
    throw new ErrInvalidByteSize(text, OUT_OF_RANGE)
  }

  return size
}

/**
 * Reads a size written as text or as a number of bytes.
 *
 * @throws {@link ErrInvalidByteSize} when {@link parseBytes} refuses the text, or the number is not a whole number from
 *   0 to `Number.MAX_SAFE_INTEGER`.
 */
export function bytes(value: ByteSize | string): ByteSize {
  if (typeof value === 'string') {
    return parseBytes(value)
  }

  if (!isByteSize(value)) {
    throw new ErrInvalidByteSize(value, NOT_A_SIZE)
  }

  return value
}

/** Writes a {@link ByteSize} as text, in the largest unit that holds it exactly, such as `'512kb'` or `'1536b'`. */
export function formatBytes(size: ByteSize): string {
  if (!isByteSize(size)) {
    return String(size)
  }

  if (size !== 0) {
    for (const [unit, spelling] of SPELLINGS) {
      if (size % unit === 0) {
        return `${size / unit}${spelling}`
      }
    }
  }

  // `-0` is a size too, and prints as `0`.
  return `${size}b`
}

function isByteSize(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}
