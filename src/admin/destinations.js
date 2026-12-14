import { PermissionFlagsBits as P } from 'discord.js';
import { hasPermission } from '../discord/permissions.js';
import { AppError } from '../lib/errors.js';
import { roomRef, TEXT_ROOMS } from './core.js';

const roleCan = (c, w, ch, roleId, flags) => hasPermission(c.bits(w, ch, c.guildId, { roles: roleId ? [roleId] : [] }), flags);
export const everyoneCan = (c, w, ch, flags) => roleCan(c, w, ch, undefined, flags);

export function privateAudience(c, w, ch, roleId) {
  if (!ch || ch.guild_id && ch.guild_id !== c.guildId || !TEXT_ROOMS.includes(ch.type)) return false;
  const acl = ch.permission_overwrites ?? [];
  const everyone = acl.find((row) => row.type === 0 && row.id === c.guildId);
  // Require a local deny even if the current guild @everyone role lacks View Channel. Other guild roles can have it.
  return Boolean(BigInt(everyone?.deny ?? 0) & P.ViewChannel) && !everyoneCan(c, w, ch, P.ViewChannel) && acl.every((row) =>
    !(BigInt(row.allow ?? 0) & P.ViewChannel) || (row.type === 0 && row.id === roleId && row.id !== c.guildId) ||
    (row.type === 1 && row.id === c.botId) || (row.type === 0 && w.botMember.roles.includes(row.id) &&
      w.allRoles.some((role) => role.id === row.id && role.managed && role.tags?.bot_id === c.botId)));
}

export function requirePrivateDestination(c, w, ch, roleId) {
  if (!privateAudience(c, w, ch, roleId)) {
    throw new AppError('ADMIN_PRIVATE_DESTINATION', `${roomRef(ch.id)}: لازم @everyone يبقى ممنوع من View Channel، والسماح للبوت والرول المخصص بس. راجع Edit Channel → Permissions.`, 409);
  }
  const read = P.ViewChannel | P.ReadMessageHistory;
  if (!roleCan(c, w, ch, roleId, read)) {
    throw new AppError('ADMIN_PRIVATE_DESTINATION', `${roomRef(ch.id)}: رول الفريق <@&${roleId}> محتاج View Channel وRead Message History. راجع Edit Channel → Permissions.`, 409);
  }
  c.postNeeds(w, ch);
}

export const isTicketRoom = (a, ch) => Boolean((ch.parent_id && ch.parent_id === a.rooms.ticket_category) ||
  ch.topic?.startsWith('bx-ticket:') || Object.values(a.requests).some((r) => r.kind === 'ticket' && r.channelId === ch.id));
export const dedicatedRoom = (a, ch) => ch.id !== a.rooms.ticket_panel && ch.id !== a.rooms.site_staff && !isTicketRoom(a, ch);
