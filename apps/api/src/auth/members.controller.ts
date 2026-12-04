import {
  type InvitationView,
  invitationCreateSchema,
  type MemberListView,
  roleChangeSchema,
} from '@gitaudience/shared';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { MembersService } from './members.service.js';
import { currentMember } from './session.guard.js';

const idSchema = z.coerce.number().int().positive().max(2_147_483_647);

/**
 * Members of the instance (fiche 10; screen Réglages › Membres, fiche 22):
 * every member reads the list (`read`: the emails are visible to all
 * members); invite, revoke an invitation, change a role, remove a member are
 * owner only (model §2.1: "inviter").
 */
@Controller('api/members')
export class MembersController {
  constructor(@Inject(MembersService) private readonly members: MembersService) {}

  @Get()
  @RouteAction('read', 'read')
  async list(): Promise<MemberListView> {
    return this.members.list();
  }

  @Post('invitations')
  @RouteAction('administer', 'write')
  @HttpCode(201)
  async invite(@Body() body: unknown, @Req() request: Request): Promise<InvitationView> {
    return this.members.invite(currentMember(request), parseInput(invitationCreateSchema, body));
  }

  @Delete('invitations/:id')
  @RouteAction('administer', 'write')
  @HttpCode(204)
  async revoke(@Param('id') id: string): Promise<void> {
    await this.members.revokeInvitation(parseInput(idSchema, id));
  }

  @Patch(':id')
  @RouteAction('administer', 'write')
  @HttpCode(204)
  async changeRole(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    const { role } = parseInput(roleChangeSchema, body);
    await this.members.changeRole(parseInput(idSchema, id), role);
  }

  @Delete(':id')
  @RouteAction('administer', 'write')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.members.remove(parseInput(idSchema, id));
  }
}
