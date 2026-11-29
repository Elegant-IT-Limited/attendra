// SPDX-License-Identifier: AGPL-3.0-only
import type { FrontDeskRepository } from '@attendra/db';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { ApiBody, ApiCookieAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { AuditList, AuditPage, AuditSearch } from '../contracts';
import { schemaOf } from '../http/openapi';
import { Requires } from '../http/staff.guard';
import { FRONT_DESK } from '../http/tokens';
import { ZodPipe } from '../http/zod.pipe';

@ApiTags('audit')
@ApiCookieAuth()
@ApiParam({ name: 'clinicId', example: 'clinic_maple' })
@Controller('clinics/:clinicId/audit')
export class AuditController {
  constructor(@Inject(FRONT_DESK) private readonly desk: FrontDeskRepository) {}

  @Get()
  @Requires('audit:read')
  @ApiOperation({ summary: 'Every PHI view and every write, newest first' })
  @ApiOkResponse({ schema: schemaOf(AuditList) })
  async list(@Param('clinicId') clinicId: string, @Query(new ZodPipe(AuditPage)) page: z.infer<typeof AuditPage>): Promise<AuditList> {
    const entries = await this.desk.auditTrail(clinicId, { beforeId: page.before, limit: page.limit });
    const last = entries.at(-1);
    return {
      entries: entries.map((e) => ({ ...e, at: e.at.toISOString() })),
      next: entries.length === page.limit && last ? last.id : null,
    };
  }

  /** The log searched (D4): a POST, so what was typed (a name, a request number) never sits in a URL. */
  @Post('search')
  @HttpCode(200)
  @Requires('audit:read')
  @ApiOperation({ summary: 'The audit log narrowed to rows with one of these actions, actors or kinds of record, or with the typed text in its action, kind of record or request number; newest first' })
  @ApiBody({ schema: schemaOf(AuditSearch) })
  @ApiOkResponse({ schema: schemaOf(AuditList) })
  async search(@Param('clinicId') clinicId: string, @Body(new ZodPipe(AuditSearch)) q: z.infer<typeof AuditSearch>): Promise<AuditList> {
    const entries = await this.desk.auditTrail(clinicId, { beforeId: q.before, limit: q.limit, any: { actions: q.actions, actors: q.actors, entities: q.entities, text: q.q } });
    const last = entries.at(-1);
    return {
      entries: entries.map((e) => ({ ...e, at: e.at.toISOString() })),
      next: entries.length === q.limit && last ? last.id : null,
    };
  }
}
