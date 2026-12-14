import { PermissionFlagsBits as P } from 'discord.js';
import { timestamp } from '../community/ui.js';
import { hasPermission, highestRole } from '../discord/permissions.js';
import { isSnowflake } from '../lib/catalog.js';
import { AppError, ownerRequired } from '../lib/errors.js';
import { adminOf, fixedChoice, guildMember, idOf, INTERESTS, memberRef, MODULES, paginate, ROOM_TYPES, roomRef, TEAMS, TEXT_ROOMS } from './core.js';
import { checkModerationAccess, memberPolicy, moderationEnabled } from './moderation.js';

const AREAS = { all: 'الكل', access: 'التفويض والتفعيل', moderation: 'الإشراف', support: 'الدعم', members: 'الأعضاء', rooms: 'الرومات' };
export const SETTINGS_AUDIT_AREAS = Object.keys(AREAS);
const SETTINGS_EVENTS = {
  admin_enabled: ['access', 'تفعيل أدوات الإدارة'], admin_disabled: ['access', 'إيقاف أدوات الإدارة'],
  team_configured: ['access', 'تعديل تفويض فريق'], team_scope_removed: ['access', 'سحب نطاق فريق'],
  module_paused: ['access', 'إيقاف ميزة مؤقتًا'], module_resumed: ['access', 'استئناف ميزة'],
  room_configured: ['rooms', 'تغيير ربط روم'], server_profile_bound: ['rooms', 'ربط غرض روم'],
  server_profile_unbound: ['rooms', 'إزالة ربط روم'], server_prepared: ['rooms', 'تطبيق خطة تجهيز'], server_acl_restored: ['rooms', 'استرجاع أذونات تجهيز'],
  support_setup_applied: ['support', 'تطبيق تجهيز الدعم'], ticket_panel_published: ['support', 'نشر لوحة التذاكر'],
  site_bridge_enabled: ['support', 'تفعيل جسر الموقع'], site_bridge_disabled: ['support', 'إيقاف جسر الموقع'],
  message_reports_enabled: ['support', 'تفعيل بلاغات الرسائل'], message_reports_disabled: ['support', 'إيقاف بلاغات الرسائل'],
  support_sla_configured: ['support', 'تعديل هدف أول رد للدعم'],
  member_actions_enabled: ['moderation', 'تفعيل الطرد والكتم'], member_actions_disabled: ['moderation', 'إيقاف الطرد والكتم'],
  moderation_policy_saved: ['moderation', 'تعديل سياسة الطرد والكتم'], moderation_log_bound: ['moderation', 'ربط سجل الإشراف'],
  moderation_log_disabled: ['moderation', 'إيقاف سجل الإشراف'],
  welcome_configured: ['members', 'تعديل إعداد الترحيب'], welcome_social_updated: ['members', 'تعديل روابط الترحيب'],
  welcome_enabled: ['members', 'تفعيل الترحيب'], welcome_disabled: ['members', 'إيقاف الترحيب'],
  interest_configured: ['members', 'تعديل رول اهتمام'], guide_published: ['members', 'نشر لوحة ابدأ هنا'],
  rules_draft_saved: ['members', 'حفظ مسودة القوانين'], rules_published: ['members', 'نشر القوانين'],
  reminders_enabled: ['members', 'تفعيل نشر آية وحديث'], reminders_disabled: ['members', 'إيقاف نشر آية وحديث'],
  ai_assistant_enabled: ['members', 'تفعيل أو تعديل BLACK Z'], ai_assistant_disabled: ['members', 'إيقاف BLACK Z'],
};
const SETTINGS_TARGETS = new Set([...TEAMS, ...MODULES, ...Object.keys(ROOM_TYPES), ...Object.keys(INTERESTS),
  'admin', 'welcome', 'site_bridge', 'message_reports', 'rules', 'religious-reminders', 'ai_assistant', 'support_sla']);
const areaFor = (area, { action, target }) => {
  if (['team_configured', 'team_scope_removed'].includes(action) && ['support', 'moderation'].includes(target)) return target;
  if (action === 'room_configured' && ['ticket_panel', 'ticket_category', 'site_staff'].includes(target)) return 'support';
  if (['module_paused', 'module_resumed'].includes(action) && target === 'tickets') return 'support';
  return area;
};
const TEAM_LABELS = { support: 'الدعم', moderation: 'الإشراف', events: 'الفعاليات', content: 'المحتوى', ops: 'التشغيل' };
const localChecks = [[P.ViewChannel, 'View Channel'], [P.UseApplicationCommands, 'Use Application Commands'], [P.ManageRoles, 'Manage Permissions']];
const guildChecks = [[P.ManageMessages, 'Manage Messages'], [P.KickMembers, 'Kick Members'], [P.ModerateMembers, 'Timeout Members']];
const permissionsLine = (checks, bits) => checks.map(([flag, label]) => `${label}: ${hasPermission(bits, flag) ? 'موجود' : 'ناقص'}`).join(' · ');

export function ownerTools(c) {
  return {
    async settings_history(i, { area, page } = {}) {
      await c.owner(i);
      const selected = fixedChoice(SETTINGS_AUDIT_AREAS, area ?? 'all');
      const a = adminOf(await c.read());
      const rows = a.audit.slice().reverse().flatMap((entry) => {
        if (!Object.hasOwn(SETTINGS_EVENTS, entry.action)) return [];
        const [defaultArea, label] = SETTINGS_EVENTS[entry.action];
        const group = areaFor(defaultArea, entry);
        return selected === 'all' || selected === group ? [{ entry, group, label }] : [];
      });
      const { items, number, pages } = paginate(rows, page);
      return [`🧾 سجل إعدادات المالك · ${AREAS[selected]} · ${rows.length} تغيير · ${number}/${pages}`,
        ...items.map(({ entry, group, label }) => {
          const target = isSnowflake(entry.target) || SETTINGS_TARGETS.has(entry.target) ? ` · \`${entry.target}\`` : '';
          return `• ${timestamp(entry.at)} · ${AREAS[group]}: ${label}${target} · ${isSnowflake(entry.by) ? memberRef(entry.by) : 'البوت'}`;
        }),
        ...(!items.length ? ['مفيش تغييرات إعدادات محفوظة في القسم ده.'] : []),
        'الفحص بيعرض تغييرات الإعدادات المسجلة بواسطة البوت بس؛ التعديلات اليدوية راجعها في Discord Audit Log.'];
    },
    async staff_access(i, { user, channel } = {}) {
      const actor = await c.owner(i);
      const by = idOf(user?.id);
      const [w, state, member] = await Promise.all([c.world(), c.read(), guildMember(c, by)]);
      if (w.guild.owner_id !== actor) throw ownerRequired();
      if (!member) return [`${memberRef(by)} مش موجود حاليًا في السيرفر. مفيش تفويض فعّال.`];
      const a = adminOf(state);
      const room = c.findRoom(w, idOf(channel?.id ?? i.channelId), TEXT_ROOMS);
      const owner = w.guild.owner_id === by;
      const local = c.bits(w, room, by, member);
      const base = c.bits(w, undefined, by, member);
      const bot = c.bits(w, undefined, c.botId, w.botMember);
      const policy = memberPolicy(a);
      const rank = highestRole(w.allRoles, c.guildId, member.roles);
      const block = member.user.bot ? 'حساب بوت' : member.pending ? 'العضو لسه ما كمّلش الدخول' :
        Date.parse(member.communication_disabled_until) > c.now() ? 'العضو عليه كتم حاليًا' :
          !hasPermission(local, P.ViewChannel) ? 'ناقص View Channel' :
            !hasPermission(local, P.UseApplicationCommands) ? 'ناقص Use Application Commands' : undefined;
      function teamBlock(team) {
        if (owner) return undefined;
        const binding = a.teams[team];
        if (!binding) return 'الفريق مش مربوط';
        if (!w.allRoles.some(({ id }) => id === binding.roleId)) return 'رول الفريق المحفوظ مش موجود';
        if (!member.roles.includes(binding.roleId)) return `العضو مش معاه رول الفريق <@&${binding.roleId}>`;
        if (!binding.rooms.includes(room.id)) return 'الروم مش ضمن نطاق الفريق';
        return undefined;
      }
      function moderationVerdict(action) {
        const issue = block ?? teamBlock('moderation');
        if (issue) return issue;
        try {
          const scope = c.authorize(w, a, { by, member, team: 'moderation', channel: room });
          checkModerationAccess(c, { ...scope, a, w, by, member, channel: room }, action);
          return action ? 'الشروط الأولية متاحة' : 'متاح';
        } catch (error) { if (error instanceof AppError) return error.message; throw error; }
      }
      return [`🔎 تفويض ${memberRef(by)} في ${roomRef(room.id)} · قراءة فقط`,
        `أدوات الإدارة: ${a.enabled ? 'مفعّلة' : 'متوقفة'} · ${owner ? 'المالك المعتمد' : rank ? `أعلى رول: <@&${rank.id}>` : 'مفيش رول ظاهر'}.`,
        ...(block ? [`حالة العضو في الروم: ${block}.`] : []),
        `أذونات العضو في الروم: ${permissionsLine(localChecks, local)}.`,
        `أذونات العضو على السيرفر: ${permissionsLine(guildChecks, base)}.`,
        `أذونات البوت على السيرفر: ${permissionsLine(guildChecks.slice(1), bot)}.`,
        '**ربط الرول ونطاق الروم، قبل فحص الأذونات:**',
        ...TEAMS.map((team) => `• ${TEAM_LABELS[team]}: ${owner ? 'المالك مش محتاج تفويض' : teamBlock(team) ??
          `داخل نطاق التفويض <@&${a.teams[team].roleId}>`}.`),
        '**أوامر الإشراف:**',
        `الطرد والكتم ${moderationEnabled(c, w, a) ? 'مفعّلين' : 'متوقفين'} · الطرد ${policy.kick === 'owner' ? 'للمالك بس' : 'للمالك والفريق المخوّل'} · سقف الكتم ${policy.maxTimeout} دقيقة.`,
        `• قراءة القضايا: ${moderationVerdict()}`, `• الطرد: ${moderationVerdict('kick')}`, `• الكتم وفكّه: ${moderationVerdict('timeout')}`,
        'ده فحص التفويض الأولي؛ مش بيفحص قيود الأوامر من إعدادات Integrations. الإجراء نفسه بيراجع العضو المستهدف والهرمية وقت التنفيذ.'];
    },
  };
}
