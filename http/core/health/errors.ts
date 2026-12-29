import { ErrCaffeineWebApplication } from '../error/common.js'

/** A health setting that cannot work, such as a probe path another route owns or a budget of 0. */
export class ErrHealthConfiguration extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_HEALTH_CONFIGURATION')
    this.name = 'ErrHealthConfiguration'
  }
}
