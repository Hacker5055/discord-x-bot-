import { PermissionFlagsBits as P } from 'discord.js';
import { timestamp } from '../community/ui.js';
import { AppError } from '../lib/errors.js';
import { audit, denied, fixedChoice, guildMember, idOf, memberRef, onboardingRoleName, stale, TEAMS, TEXT_ROOMS, within } from './core.js';

const MINUTE = 60_000;
export const MIN_SHIFT_MINUTES = 15;
export const MAX_SHIFT_MINUTES = 720;
const MAX_PER_TEAM = 12;
const slot = (team, by) => `${team}:${by}`;
const teamLabel = { support: 'الدعم', moderation: 'الإشراف', events: 'الفعاليات', content: 'المحتوى', ops: 'التشغيل' };

export const savedShifts = (a, team, now) => Object.values(a.shifts ?? {}).filter((r) => r.team === team && r.until > now);

export function shiftActions(c) {
  function roomFor(s, id) {
    return s.w.channels.find((room) => room.id === id && (!room.guild_id || room.guild_id === c.guildId) && TEXT_ROOMS.includes(room.type));
  }
  function teamRole(s, team) {
    const role = s.w.allRoles.find((r) => r.id === s.a.teams[team]?.roleId);
    return role && !role.managed && role.id !== c.guildId && !onboardingRoleName(role.name) && !c.productRole(s.w, role.id) ? role.id : null;
  }
  function boundRoom(s, r) {
    if (r.ownerId !== s.w.guild.owner_id) return undefined;
    if (r.by !== r.ownerId && (!r.roleId || r.roleId !== teamRole(s, r.team) || !s.a.teams[r.team]?.rooms.includes(r.roomId))) return undefined;
    return roomFor(s, r.roomId);
  }
  async function scope(i, team) {
    const s = await c.session(i, { team: fixedChoice(TEAMS, team), types: TEXT_ROOMS, flags: [P.UseApplicationCommands] });
    if (!s.channel || s.w.guild.owner_id !== c.config.ownerId || s.member?.user?.id !== s.by || s.member.user.bot || s.member.pending ||
      (!s.owner && !teamRole(s, team))) throw denied();
    return s;
  }
  const endLine = (r) => `لحد ${timestamp(r.until)} (${timestamp(r.until, 'R')})`;

  return {
    async clock_in(i, { team, minutes }) {
      const s = await scope(i, team);
      const duration = within(minutes ?? 120, MIN_SHIFT_MINUTES, MAX_SHIFT_MINUTES);
      const key = slot(team, s.by);
      const id = idOf(i.id);
      const { active, existed } = await c.edit((a) => {
        const shifts = a.shifts ??= {};
        const now = c.now();
        for (const [key, record] of Object.entries(shifts)) if (record.until <= now || !boundRoom({ ...s, a }, record)) delete shifts[key];
        const active = shifts[key];
        if (active) return { active, existed: true };
        if (savedShifts(a, team, now).length >= MAX_PER_TEAM) throw new AppError('STAFF_SHIFT_LIMIT', 'عدد الورديات المفتوحة للفريق وصل للحد. اقفل وردية خلصت أو استنى انتهائها.', 409);
        shifts[key] = { id, team, by: s.by, ownerId: s.w.guild.owner_id, roleId: s.owner ? null : teamRole(s, team),
          roomId: s.channel.id, at: now, until: now + duration * MINUTE };
        audit(a, team, 'shift_started', s.by, id, now);
        return { active: shifts[key], existed: false };
      }, s);
      return [`${existed ? 'أنت مسجّل وردية بالفعل' : `اتسجّلت وردية ${teamLabel[team]}`} ${endLine(active)}.`,
        'الوردية إعلان تواجد بس. مفيش رول أو تنبيه، وتنتهي تلقائيًا في معادها.'];
    },
    async clock_out(i, { team, user }) {
      const s = await scope(i, team);
      const target = user ? idOf(user.id) : s.by;
      if (target !== s.by && !s.owner) throw denied();
      const key = slot(team, target);
      const prior = s.a.shifts?.[key];
      if (!prior || prior.until <= c.now()) return ['مفيش وردية سارية للحساب ده في الفريق.'];
      await c.edit((a) => {
        const current = a.shifts?.[key];
        if (current?.id !== prior.id) throw stale();
        delete a.shifts[key];
        audit(a, team, 'shift_ended', s.by, prior.id, c.now());
      }, s);
      return ['الوردية اتقفلت. المهام والتذاكر اللي باسمك فضلوا زي ما هم.'];
    },
    async roster(i, { team }) {
      const s = await scope(i, team);
      const candidates = savedShifts(s.a, team, c.now()).flatMap((r) => {
        const channel = boundRoom(s, r);
        return channel ? [{ r, channel }] : [];
      });
      const live = [];
      for (let offset = 0; offset < candidates.length; offset += 4) {
        const batch = await Promise.all(candidates.slice(offset, offset + 4).map(async ({ r, channel }) => {
          const member = r.by === s.by ? s.member : await guildMember(c, r.by);
          if (!member || member.user.bot || member.pending) return null;
          try { c.authorize(s.w, s.a, { by: r.by, member, team, channel, flags: [P.UseApplicationCommands] }); }
          catch (error) { if (error instanceof AppError) return null; throw error; }
          return r;
        }));
        live.push(...batch.filter(Boolean));
      }
      const current = (await c.read()).admin;
      if (!current?.enabled || current.version !== s.a.version) throw stale();
      const rows = live.filter((r) => r.until > c.now() && current.shifts?.[slot(team, r.by)]?.id === r.id)
        .sort((l, r) => l.until - r.until || l.by.localeCompare(r.by));
      return [`🕒 ورديات ${teamLabel[team]} · ${rows.length} متاحة`,
        ...rows.map((r) => `• ${memberRef(r.by)} · ${endLine(r)}.`),
        ...(!rows.length ? ['مفيش وردية سارية لفرد مخوّل حاليًا.'] : []),
        'التواجد مسجّل يدويًا؛ مش حالة Online من Discord.'];
    },
  };
}
