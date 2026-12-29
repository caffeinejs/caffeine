/** What a representation is validated by: its entity tag and when it last changed. */
export interface Validators {
  /** The entity tag, quoted, weak with a `W/` prefix: `'"v42"'`, `'W/"v42"'`. */
  etag?: string
  /** When the representation last changed, compared to the second. */
  lastModified?: Date
  /**
   * Whether the content cannot change twice within the second `lastModified` names; without it, a date in `If-Range`
   * never holds. Never set it for a file's modification time: a resumed download could join bytes of two versions.
   */
  lastModifiedStrong?: boolean
}

// RFC 9110 §8.8.3: an entity tag. Its quoted part holds no quote or space, so a comma inside one does not split it.
const ENTITY_TAG = String.raw`(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"`
const LISTED_TAG = new RegExp(ENTITY_TAG, 'g')
// RFC 9110 §5.6.1: a list of entity tags, with whitespace around its commas and empty elements. Each element owns the
// whitespace after it, so no run of whitespace can be split two ways and a malformed value fails in linear time.
// `*`, padded with HTTP's whitespace alone (RFC 9110 §5.6.3): a no-break space is part of the value.
const WILDCARD = /^[ \t]*\*[ \t]*$/
const TAG_LIST = new RegExp(String.raw`^[ \t]*(?:${ENTITY_TAG}[ \t]*)?(?:,[ \t]*(?:${ENTITY_TAG}[ \t]*)?)*$`)

// RFC 9110 §5.6.7: the three forms of an HTTP-date, each in GMT and case-sensitive. IMF-fixdate is the one sent; a
// recipient reads the obsolete rfc850-date and asctime-date too.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MONTH = `(${MONTHS.join('|')})`
// In `getUTCDay()` order. An RFC 850 date spells the day out, and each name opens with its short form.
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEKDAY = `(${WEEKDAYS.join('|')})`
const TIME = String.raw`(\d{2}):(\d{2}):(\d{2})`
const IMF_FIXDATE = new RegExp(String.raw`^${WEEKDAY}, (\d{2}) ${MONTH} (\d{4}) ${TIME} GMT$`)
const RFC850_DATE = new RegExp(
  String.raw`^((?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day), (\d{2})-${MONTH}-(\d{2}) ${TIME} GMT$`,
)
const ASCTIME_DATE = new RegExp(String.raw`^${WEEKDAY} ${MONTH} ( \d|\d{2}) ${TIME} (\d{4})$`)

/** Whether the request's `If-Match` or `If-Unmodified-Since` fails for the current content, so it is answered 412. */
export function preconditionFailed(
  ifMatch: string | undefined,
  ifUnmodifiedSince: string | undefined,
  { etag, lastModified }: Validators,
): boolean {
  if (ifMatch !== undefined) {
    return !WILDCARD.test(ifMatch) && !listedTags(ifMatch).some(tag => strongMatch(tag, etag))
  }

  const date = ifUnmodifiedSince === undefined ? undefined : httpDate(ifUnmodifiedSince)

  return date !== undefined && lastModified !== undefined && toSecond(lastModified) > date
}

/** Whether the client already holds the current content, by its `If-None-Match` or `If-Modified-Since`. */
export function notModified(
  ifNoneMatch: string | undefined,
  ifModifiedSince: string | undefined,
  { etag, lastModified }: Validators,
): boolean {
  if (ifNoneMatch !== undefined) {
    return WILDCARD.test(ifNoneMatch) || listedTags(ifNoneMatch).some(tag => weakMatch(tag, etag))
  }

  const date = ifModifiedSince === undefined ? undefined : httpDate(ifModifiedSince)

  return date !== undefined && lastModified !== undefined && toSecond(lastModified) <= date
}

/** Whether the content is still the one the client holds part of, by its `If-Range`. No `If-Range` at all holds. */
export function rangeHolds(
  ifRange: string | undefined,
  { etag, lastModified, lastModifiedStrong }: Validators,
): boolean {
  if (ifRange === undefined) {
    return true
  }

  if (ifRange.startsWith('"') || ifRange.startsWith('W/')) {
    return strongMatch(ifRange, etag)
  }

  const date = httpDate(ifRange)

  return (
    lastModifiedStrong === true && date !== undefined && lastModified !== undefined && toSecond(lastModified) === date
  )
}

// The tags a list of entity tags names, or none when the value is not one: a tag written inside junk is not listed.
function listedTags(value: string): string[] {
  return TAG_LIST.test(value) ? (value.match(LISTED_TAG) ?? []) : []
}

// RFC 9110 §8.8.3.2: both tags strong, and the same.
function strongMatch(tag: string, etag: string | undefined): boolean {
  return etag !== undefined && !etag.startsWith('W/') && tag === etag
}

// RFC 9110 §8.8.3.2: the same opaque tag, whatever either says of its strength.
function weakMatch(tag: string, etag: string | undefined): boolean {
  return etag !== undefined && withoutWeak(tag) === withoutWeak(etag)
}

function withoutWeak(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag
}

// A time as an HTTP-date carries it: to the second.
function toSecond(date: Date): number {
  return Math.floor(date.getTime() / 1000) * 1000
}

/** The time an HTTP-date names, in milliseconds since the epoch, or `undefined` for a value that is not one. */
export function httpDate(value: string): number | undefined {
  const fields = dateFields(value)
  if (fields === undefined) {
    return undefined
  }

  const [, day, , year, hour, minute, second] = fields.map(Number)
  const month = MONTHS.indexOf(fields[2])
  const time =
    fields[3].length === 2
      ? rfc850Time(year, month, day, hour, minute, second)
      : Date.UTC(year, month, day, hour, minute, second)
  const date = new Date(time)

  // A day the month does not have, a time past the day's, or a day of the week the date does not fall on, names no
  // time at all (RFC 5322 §3.3).
  const named =
    date.getUTCDay() === WEEKDAYS.indexOf(fields[0].slice(0, 3)) &&
    date.getUTCDate() === day &&
    date.getUTCMonth() === month &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second

  return named ? time : undefined
}

// Day of the week, day, month, year, hour, minute and second, in whichever of the three forms `value` is written. The
// year is as written: two digits in the RFC 850 form alone.
function dateFields(value: string): string[] | undefined {
  const imf = IMF_FIXDATE.exec(value)
  if (imf !== null) {
    return imf.slice(1)
  }

  const rfc850 = RFC850_DATE.exec(value)
  if (rfc850 !== null) {
    return rfc850.slice(1)
  }

  const asctime = ASCTIME_DATE.exec(value)

  return asctime === null
    ? undefined
    : [asctime[1], asctime[3], asctime[2], asctime[7], asctime[4], asctime[5], asctime[6]]
}

// RFC 9110 §5.6.7: a two-digit year is read in this century, unless that puts the whole date more than 50 years
// ahead, when it is the most recent past year with those digits.
function rfc850Time(
  twoDigits: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number {
  const now = new Date()
  const year = now.getUTCFullYear() - (now.getUTCFullYear() % 100) + twoDigits
  const time = Date.UTC(year, month, day, hour, minute, second)
  const cutoff = new Date(now)
  cutoff.setUTCFullYear(now.getUTCFullYear() + 50)

  return time > cutoff.getTime() ? Date.UTC(year - 100, month, day, hour, minute, second) : time
}
