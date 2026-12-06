import { Injectable } from '@caffeinejs/di'
import { Counted } from '@caffeinejs/o11y/aop'

import type { PrismaClient, User as UserRow } from '../../generated/prisma/client.js'
import { kPrisma } from '../util/db/prisma.js'
import type { CreateUserDTO, UpdateUserDTO, UserDTO } from './users.schemas.js'

/** Maps a row to the API DTO, dropping the write-only `password`. */
function toUserDTO(row: UserRow): UserDTO {
  return {
    id: row.id,
    username: row.username,
    firstName: row.firstName ?? undefined,
    lastName: row.lastName ?? undefined,
    email: row.email,
    phone: row.phone ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

@Injectable([kPrisma])
export class UsersRepository {
  constructor(private readonly prisma: PrismaClient) {}

  @Counted({
    name: 'petstore.user.registrations',
    description: 'User registrations, failed ones included',
    unit: '{registration}',
  })
  async create(dto: CreateUserDTO) {
    // NOTE: passwords are stored in clear text here purely to keep the example small. A real
    // service must hash them (argon2/bcrypt) — never persist raw credentials.
    const row = await this.prisma.user.create({
      data: {
        username: dto.username,
        firstName: dto.firstName,
        lastName: dto.lastName,
        email: dto.email,
        phone: dto.phone,
        password: dto.password,
      },
    })
    return toUserDTO(row)
  }

  async get(id: string) {
    const row = await this.prisma.user.findUnique({ where: { id } })
    return row ? toUserDTO(row) : undefined
  }

  async update(id: string, dto: UpdateUserDTO) {
    if ((await this.prisma.user.count({ where: { id } })) === 0) {
      return undefined
    }
    const row = await this.prisma.user.update({
      where: { id },
      data: {
        firstName: dto.firstName,
        lastName: dto.lastName,
        email: dto.email,
        phone: dto.phone,
        password: dto.password,
      },
    })
    return toUserDTO(row)
  }

  async remove(id: string): Promise<boolean> {
    if ((await this.prisma.user.count({ where: { id } })) === 0) {
      return false
    }
    await this.prisma.user.delete({ where: { id } })
    return true
  }

  /** Verifies credentials for the login endpoint; returns the user id when they match. */
  async verifyCredentials(username: string, password: string): Promise<string | undefined> {
    const row = await this.prisma.user.findUnique({ where: { username } })
    return row && row.password === password ? row.id : undefined
  }
}
