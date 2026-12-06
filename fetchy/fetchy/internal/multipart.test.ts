import { describe, expect, it } from 'vitest'

import { ErrFetchyInvalidMultipartBody } from '../errors.js'
import { OtherFile, OtherFormData } from '../formdata.testkit.js'
import { encodeMultipart } from './multipart.js'

// The boundary a whole content-type names. RFC 2046 limits one to 70 characters from a small set, and some of those, such
// as ":", need quotes in the header, which the encoder does not write.
function boundaryOf(contentType: string): string {
  const match = /^multipart\/form-data; boundary=([0-9A-Za-z'+_.-]{1,70})$/.exec(contentType)

  expect(match).not.toBe(null)
  return match![1]
}

describe('encodeMultipart', () => {
  it('writes every part under its escaped name, and a File named "" without a filename', async () => {
    const form = new FormData()
    form.append('a"b\r\nc', 'x\ny')
    form.append('file', new File(['1'], 'q"x.csv', { type: 'text/csv' }))
    form.append('unnamed', new File(['t'], ''))

    const { contentType, parts } = encodeMultipart(form)
    const text = await new Blob(parts).text()

    expect(text.replaceAll(boundaryOf(contentType), 'B')).toBe(
      [
        '--B',
        'Content-Disposition: form-data; name="a%22b%0D%0Ac"',
        '',
        'x',
        'y',
        '--B',
        'Content-Disposition: form-data; name="file"; filename="q%22x.csv"',
        'Content-Type: text/csv',
        '',
        '1',
        '--B',
        'Content-Disposition: form-data; name="unnamed"',
        'Content-Type: application/octet-stream',
        '',
        't',
        '--B--',
        '',
      ].join('\r\n'),
    )
  })

  // It would go into the body as the text "[object File]".
  it('refuses a File of another implementation', () => {
    const form = new OtherFormData()
    form.append('file', new OtherFile('report.pdf'))

    expect(() => encodeMultipart(form as unknown as FormData)).toThrow(ErrFetchyInvalidMultipartBody)
  })

  // A boundary a part could guess would let its content forge another part.
  it('makes a new boundary RFC 2046 allows for each call', () => {
    const boundaries = [1, 2].map(() => boundaryOf(encodeMultipart(new FormData()).contentType))

    expect(boundaries[0]).not.toBe(boundaries[1])
  })
})
