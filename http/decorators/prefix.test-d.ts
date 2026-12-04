import { Controller, Prefix } from '../index.js'

@Prefix('/v1')
@Controller('/orders')
class _Orders {}

// @ts-expect-error A prefix holds no parameter
@Prefix('/tenants/:id')
@Controller('/projects')
class _Projects {}
