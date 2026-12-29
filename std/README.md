# @caffeinejs/std

Dependency-free utilities every CaffeineJS package shares: durations, byte sizes and error messages. It has no root
import: import from `@caffeinejs/std/duration`, `@caffeinejs/std/bytes` or `@caffeinejs/std/err`.

```sh
npm install -E @caffeinejs/std
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Durations

A `Duration` is a number of milliseconds. Write one with the unit constants, and read or print text:

```ts
import { duration, formatDuration, Minute, parseDuration, seconds } from '@caffeinejs/std/duration'

const timeout = 1.5 * Minute // 90_000
parseDuration('1h30m') // 5_400_000
duration(timeout) // takes a number or text
formatDuration(timeout) // '1m30s'
seconds(duration('30s')) // 30, for an API that takes seconds
```

Duration text is `0`, or one or more numbers, each followed by its unit, with no space: `300ms`, `1.5h`, `2h45m`.

| Part   | Rule                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------- |
| Unit   | `ns`, `us` or `µs`, `ms`, `s`, `m`, `h` or `d`, in lower case. A `d` is exactly 24 hours        |
| Number | Decimal, such as `1.5` or `.5`. Each one is cut to whole nanoseconds: `1.5ns` is one nanosecond |
| Sign   | One `-` or `+` in front of the whole text. `DURATION_PATTERN` admits none                       |
| Range  | About 292 years each way                                                                        |
| Zero   | `0` needs no unit. Text that is not zero but reads as 0, such as `0.1ns`, is refused            |

`parseDuration` and `duration` refuse other text with `ErrInvalidDuration`. `DURATION_PATTERN` checks neither the range
nor text that reads as 0, so parse a value that passed it.

`formatDuration` leaves out leading zero units (`3d0h3m0.5s`), writes a span under a second in one unit (`1.5µs`) and
writes zero as `0s`. It never throws: a number that is not finite is written as JavaScript writes it.

Whole milliseconds are exact over the whole range. Past about 99 days a `Duration` no longer holds single nanoseconds:
`365 * Day + Nanosecond` is `365 * Day`. `truncate(d, m)` and `round(d, m)` return `d` unchanged when `m` is not positive.

## Byte sizes

A `ByteSize` is a number of bytes, at most `Number.MAX_SAFE_INTEGER`, a little under 8 PiB:

```ts
import { bytes, formatBytes, MiB, parseBytes } from '@caffeinejs/std/bytes'

const limit = 10 * MiB
parseBytes('512kb') // 524_288
bytes(limit) // takes a number or text
formatBytes(limit) // '10mb'
```

Byte text is a whole number, optionally followed by one unit in any case, with no sign, fraction or space. A number with
no unit is bytes. Every unit is binary.

| Unit        | Bytes          |
| ----------- | -------------- |
| `b`         | 1              |
| `k` or `kb` | 1,024          |
| `m` or `mb` | 1,024 × 1,024  |
| `g` or `gb` | 1,024 × 1 `mb` |
| `t` or `tb` | 1,024 × 1 `gb` |
| `p` or `pb` | 1,024 × 1 `tb` |

`1Ki` and `1KiB` are refused. `parseBytes` and `bytes` refuse other text with `ErrInvalidByteSize`. `BYTES_PATTERN` does
not check the largest size, so parse a value that passed it.

`formatBytes` never throws: a number that is not a valid size is written as JavaScript writes it.

## License

[MIT](LICENSE)
