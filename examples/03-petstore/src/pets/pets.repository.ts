import { Injectable } from '@caffeinejs/di'
import { InFlightCounted, Timed, Traced } from '@caffeinejs/o11y/aop'

import { Prisma, type PrismaClient, type Pet as PetRow } from '../../generated/prisma/client.js'
import { kPrisma } from '../util/db/prisma.js'
import type {
  CreatePetDTO,
  MedicalInfo,
  PetCollection,
  PetDTO,
  PetFilters,
  PetSearchCriteria,
  UpdatePetDTO,
} from './pets.schemas.js'

/** Maps a Prisma row to the API DTO: Decimal to string, Date to RFC 3339, Json to MedicalInfo. */
function toPetDTO(row: PetRow): PetDTO {
  return {
    id: row.id,
    species: row.species,
    name: row.name,
    breed: row.breed ?? undefined,
    ageMonths: row.ageMonths,
    size: row.size ?? undefined,
    color: row.color ?? undefined,
    gender: row.gender ?? undefined,
    goodWithKids: row.goodWithKids ?? undefined,
    price: row.price.toString(),
    currency: row.currency,
    description: row.description ?? undefined,
    status: row.status,
    photos: row.photos,
    medicalInfo: (row.medicalInfo as MedicalInfo | null) ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

// Data access for pets. Owns all Prisma queries and the row → API DTO mapping; the controller
// stays free of persistence concerns (controller → repository, no service layer).
@Injectable([kPrisma])
export class PetsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  @Traced()
  @Timed({ name: 'petstore.pet.query.duration' })
  @InFlightCounted({ name: 'petstore.pet.active_queries', unit: '{query}' })
  async list(filters: PetFilters): Promise<PetCollection> {
    const where: Prisma.PetWhereInput = {}
    if (filters.species) {
      where.species = filters.species
    }
    if (filters.status) {
      where.status = filters.status
    }
    if (filters.size) {
      where.size = filters.size
    }
    if (filters.goodWithKids !== undefined) {
      where.goodWithKids = filters.goodWithKids
    }
    if (filters.ageMin !== undefined || filters.ageMax !== undefined) {
      where.ageMonths = {}
      if (filters.ageMin !== undefined) {
        where.ageMonths.gte = filters.ageMin
      }
      if (filters.ageMax !== undefined) {
        where.ageMonths.lte = filters.ageMax
      }
    }

    const [rows, totalItems] = await Promise.all([
      this.prisma.pet.findMany({
        where,
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.pet.count({ where }),
    ])

    return {
      data: rows.map(toPetDTO),
      pagination: {
        page: filters.page,
        limit: filters.limit,
        totalItems,
        totalPages: Math.ceil(totalItems / filters.limit),
      },
    }
  }

  @Traced()
  @Timed({ name: 'petstore.pet.query.duration' })
  @InFlightCounted({ name: 'petstore.pet.active_queries', unit: '{query}' })
  async search(body: PetSearchCriteria): Promise<PetCollection> {
    const c = body.criteria ?? {}
    const where: Prisma.PetWhereInput = {}
    if (c.species?.length) {
      where.species = { in: c.species }
    }
    if (c.size?.length) {
      where.size = { in: c.size }
    }
    if (c.compatibility?.goodWithKids !== undefined) {
      where.goodWithKids = c.compatibility.goodWithKids
    }
    if (c.ageRange && (c.ageRange.min !== undefined || c.ageRange.max !== undefined)) {
      where.ageMonths = {}
      if (c.ageRange.min !== undefined) {
        where.ageMonths.gte = c.ageRange.min
      }
      if (c.ageRange.max !== undefined) {
        where.ageMonths.lte = c.ageRange.max
      }
    }

    const page = body.pagination?.page ?? 1
    const limit = body.pagination?.limit ?? 20
    const orderBy: Prisma.PetOrderByWithRelationInput = body.sort?.field
      ? { [body.sort.field]: body.sort.order === 'DESC' ? 'desc' : 'asc' }
      : { createdAt: 'desc' }

    const [rows, totalItems] = await Promise.all([
      this.prisma.pet.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy,
      }),
      this.prisma.pet.count({ where }),
    ])

    return {
      data: rows.map(toPetDTO),
      pagination: {
        page,
        limit,
        totalItems,
        totalPages: Math.ceil(totalItems / limit),
      },
    }
  }

  @Timed({ name: 'petstore.pet.query.duration' })
  async get(id: string) {
    const row = await this.prisma.pet.findUnique({ where: { id } })
    return row ? toPetDTO(row) : undefined
  }

  async create(dto: CreatePetDTO) {
    const row = await this.prisma.pet.create({
      data: {
        species: dto.species,
        name: dto.name,
        breed: dto.breed,
        ageMonths: dto.ageMonths,
        size: dto.size,
        color: dto.color,
        gender: dto.gender,
        goodWithKids: dto.goodWithKids,
        price: new Prisma.Decimal(dto.price),
        currency: dto.currency ?? 'USD',
        description: dto.description,
        status: dto.status ?? 'AVAILABLE',
        photos: dto.photos ?? [],
        medicalInfo: dto.medicalInfo ? (dto.medicalInfo as Prisma.InputJsonValue) : Prisma.JsonNull,
      },
    })
    return toPetDTO(row)
  }

  async update(id: string, dto: UpdatePetDTO) {
    if (!(await this.exists(id))) {
      return undefined
    }
    const row = await this.prisma.pet.update({
      where: { id },
      data: {
        species: dto.species,
        name: dto.name,
        breed: dto.breed,
        ageMonths: dto.ageMonths,
        size: dto.size,
        color: dto.color,
        gender: dto.gender,
        goodWithKids: dto.goodWithKids,
        price: dto.price !== undefined ? new Prisma.Decimal(dto.price) : undefined,
        currency: dto.currency,
        description: dto.description,
        status: dto.status,
        photos: dto.photos,
        medicalInfo: dto.medicalInfo as Prisma.InputJsonValue | undefined,
      },
    })
    return toPetDTO(row)
  }

  async remove(id: string): Promise<boolean> {
    if (!(await this.exists(id))) {
      return false
    }
    await this.prisma.pet.delete({ where: { id } })
    return true
  }

  @Timed({ name: 'petstore.pet.query.duration' })
  async countByStatus(): Promise<Record<string, number>> {
    const groups = await this.prisma.pet.groupBy({
      by: ['status'],
      _count: { _all: true },
    })
    const out: Record<string, number> = {}
    for (const g of groups) {
      out[g.status] = g._count._all
    }
    return out
  }

  private async exists(id: string): Promise<boolean> {
    return (await this.prisma.pet.count({ where: { id } })) > 0
  }
}
