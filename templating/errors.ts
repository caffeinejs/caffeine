import { errMessage } from '@caffeinejs/std/err'

/** Base error of `@caffeinejs/templating`. */
export class ErrTemplating extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrTemplating'
    this.code = code
  }
}

/** Thrown when a setting, an engine registration or a render option cannot work. Takes a finished `errMessage(...)`. */
export class ErrTemplatingConfiguration extends ErrTemplating {
  constructor(message: string) {
    super(message, 'ERR_TEMPLATING_CONFIGURATION')
    this.name = 'ErrTemplatingConfiguration'
  }
}

/** Thrown when no template answers the name, or the name is not one a template can have. */
export class ErrTemplateNotFound extends ErrTemplating {
  readonly template: string

  constructor(template: string, reason: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot find template "${template}": ${reason}`)
        .solutions(...solutions)
        .reference('@caffeinejs/templating', ErrTemplateNotFound)
        .build(),
      'ERR_TEMPLATE_NOT_FOUND',
    )
    this.name = 'ErrTemplateNotFound'
    this.template = template
  }
}
