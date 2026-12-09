import type { ParameterPicker, ParameterPickOptions } from '@caffeinejs/application/framework'

import type { IContext } from '../../context.js'
import { multipartBody } from './multipart.js'

/** The picks that read a request's multipart body, on a route `multipart()` covers. */
export interface MultipartPickers {
  /** `multipartBody(ctx).parts()`: every part not yet read, a file as a stream. */
  parts<R = unknown>(): ParameterPickOptions<R>
  /** `multipartBody(ctx).formData()`: the whole body buffered. */
  formData<R = unknown>(): ParameterPickOptions<R>
  /** `multipartBody(ctx).file(name)`: the first file, or the first under the field `name`; `undefined` when none came. */
  file<R = unknown>(name?: string): ParameterPickOptions<R>
  /** `multipartBody(ctx).files()`: every file, in the order sent. */
  files<R = unknown>(): ParameterPickOptions<R>
  /**
   * `multipartBody(ctx).stream(name)`: the first file, or the first under the field `name`, as a stream; `undefined`
   * when none came. It reads up to its file before the handler runs, so `parts()` or `streams()` beside it get only
   * the parts after. On a route `multipart()` covers, start-up fails when it sits beside `file()`, `files()`,
   * `formData()` or another `stream()`.
   */
  stream<R = unknown>(name?: string): ParameterPickOptions<R>
  /**
   * `multipartBody(ctx).streams()`: every file, each as a stream. On a route `multipart()` covers, start-up fails when
   * it sits beside `file()`, `files()` or `formData()`.
   */
  streams<R = unknown>(): ParameterPickOptions<R>
}

function parts<R = unknown>(): ParameterPickOptions<R> {
  return { type: 'multipart:parts', picker: ((ctx: IContext) => multipartBody(ctx).parts()) as ParameterPicker<R> }
}

function formData<R = unknown>(): ParameterPickOptions<R> {
  return {
    type: 'multipart:formdata',
    async: true,
    picker: ((ctx: IContext) => multipartBody(ctx).formData()) as ParameterPicker<R>,
  }
}

function file<R = unknown>(name?: string): ParameterPickOptions<R> {
  return {
    type: 'multipart:file',
    name,
    async: true,
    picker: ((ctx: IContext) => multipartBody(ctx).file(name)) as ParameterPicker<R>,
  }
}

function files<R = unknown>(): ParameterPickOptions<R> {
  return {
    type: 'multipart:files',
    async: true,
    picker: ((ctx: IContext) => multipartBody(ctx).files()) as ParameterPicker<R>,
  }
}

function stream<R = unknown>(name?: string): ParameterPickOptions<R> {
  return {
    type: 'multipart:stream',
    name,
    async: true,
    picker: ((ctx: IContext) => multipartBody(ctx).stream(name)) as ParameterPicker<R>,
  }
}

function streams<R = unknown>(): ParameterPickOptions<R> {
  return { type: 'multipart:streams', picker: ((ctx: IContext) => multipartBody(ctx).streams()) as ParameterPicker<R> }
}

export const $multipart: MultipartPickers = { parts, formData, file, files, stream, streams }
