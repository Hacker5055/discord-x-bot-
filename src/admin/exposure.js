import { ChannelType as C, PermissionFlagsBits as P } from 'discord.js';
import { hasPermission } from '../discord/permissions.js';
import { isSnowflake } from '../lib/catalog.js';
import { AppError, DiscordApiError, ownerRequired } from '../lib/errors.js';
import { adminOf, fixedChoice, paginate, roomRef, TEAMS, TEXT_ROOMS } from './core.js';
import { everyoneCan, privateAudience } from './destinations.js';
import { ticketRoomFinding } from './tickets.js';

const AREAS = { all: 'الكل', roles: 'الرولات', rooms: 'خصوصية الرومات', onboarding: 'اختيارات الدخول' };
export const EXPOSURE_AREAS = Object.keys(AREAS);
const RISK = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'KickMembers', 'BanMembers',
  'ModerateMembers', 'ManageMessages', 'ViewAuditLog', 'MentionEveryone'];
const granted = (role) => role ? RISK.filter((name) => (BigInt(role.permissions) & P[name]) !== 0n) : [];
const roleRef = (id) => `<@&${id}>`;
const ticketReason = { missing: 'روم التذكرة مش ظاهر للبوت', identity: 'معرّف الروم أو علامة التذكرة أو الكاتيجوري مش مطابقة',
  permissions: 'أذونات الرؤية أو الكتابة مش مطابقة للتذكرة الخاصة', hidden: 'مفتوحة في السجل لكن الروم مؤرشف لصاحبها', readonly: 'مفتوحة في السجل لكن الروم للقراءة بالنسبة لصاحبها' };
const ROOM_REVIEW = 'المراجعة: Edit Channel → Permissions (أو Edit Category لو متزامن).';

function roleReview(c, w, a, add) {
  for (const role of w.allRoles) {
    const flags = granted(role);
    if (!flags.length) continue;
    const everyone = role.id === c.guildId;
    const actual = everyone ? '`@everyone`' : roleRef(role.id);
    const partOfBot = w.botMember.roles.includes(role.id);
    add(everyone ? 0 : flags.includes('Administrator') ? 1 : 3,
      `${actual} عنده ${flags.map((flag) => `\`${flag}\``).join('، ')}${partOfBot ? ' (من رولات البوت)' : ''}. راجع Server Settings → Roles.`);
  }
  for (const [team, binding] of Object.entries(a.teams)) {
    if (!w.allRoles.some((r) => r.id === binding.roleId)) add(2, `رول فريق \`${team}\` المحفوظ مش ظاهر. راجع /admin team.`);
    else if (a.teams.support?.roleId === binding.roleId && team === 'moderation') {
      add(1, `الدعم والإشراف مربوطين بنفس الرول ${roleRef(binding.roleId)}. راجع فصل التفويض قبل تشغيل الإشراف أو بلاغات الرسائل.`);
    }
  }
}

function roomReview(c, w, a, add) {
  const channels = new Map(w.channels.filter((ch) => !ch.guild_id || ch.guild_id === c.guildId).map((ch) => [ch.id, ch]));
  const privateRooms = new Map();
  for (const [id, spec] of Object.entries(a.server?.profiles ?? {})) if (['staff', 'staff_log', 'support_staff', 'owner_only'].includes(spec.profile)) {
    if (channels.has(id) && !TEXT_ROOMS.includes(channels.get(id).type)) continue;
    privateRooms.set(id, { label: 'روم خاص في خطة السيرفر', roleId: spec.roleId, needsRole: spec.profile !== 'owner_only' });
  }
  if (a.rooms.site_staff) privateRooms.set(a.rooms.site_staff, { label: 'صندوق الدعم الخاص', roleId: a.teams.support?.roleId, needsRole: true });
  const log = a.moderation?.log;
  if (log?.channelId) privateRooms.set(log.channelId, { label: 'سجل الإشراف الخاص', roleId: log.roleId, needsRole: true });
  for (const [id, { label, roleId, needsRole }] of privateRooms) {
    const ch = channels.get(id);
    if (!ch || !TEXT_ROOMS.includes(ch.type)) add(2, `${label}: ${roomRef(id)} مش ظاهر كروم نصّي للبوت. راجع الربط وView Channel.`);
    else if (!privateAudience(c, w, ch, roleId)) {
      const why = everyoneCan(c, w, ch, P.ViewChannel) ? 'ظاهر لـ`@everyone`' : 'المنع أو استثناءات الرؤية مش مطابقة للجمهور الخاص';
      add(0, `${label} ${roomRef(id)}: ${why}. ${ROOM_REVIEW}`);
    } else if ((needsRole && !roleId) || (roleId && (!w.allRoles.some((role) => role.id === roleId) ||
      !hasPermission(c.bits(w, ch, c.guildId, { roles: [roleId] }), P.ViewChannel | P.ReadMessageHistory)))) {
      add(2, `${label} ${roomRef(id)}: رول الفريق مش مربوط أو ناقصه الرؤية وقراءة التاريخ. ${ROOM_REVIEW}`);
    }
  }
  const category = a.rooms.ticket_category;
  if (category) {
    const ch = channels.get(category);
    if (!ch || ch.type !== C.GuildCategory) add(2, `كاتيجوري التذاكر ${roomRef(category)} مش ظاهرة للبوت. راجع الربط.`);
    else if (everyoneCan(c, w, ch, P.ViewChannel)) add(0, `كاتيجوري التذاكر ${roomRef(category)} ظاهرة لـ\`@everyone\`. ده مش دليل إن كل روم جواها ظاهر؛ راجع الأذونات.`);
  }
  for (const r of Object.values(a.requests)) {
    if (r.kind !== 'ticket' || !r.channelId || (r.closedAt && !r.reopenPending && !channels.has(r.channelId))) continue;
    const finding = ticketRoomFinding(c, w, r);
    if (finding) add(['permissions', 'identity'].includes(finding) ? 0 : 2,
      `تذكرة \`${r.id}\` ${roomRef(r.channelId)}: ${ticketReason[finding]}. ${ROOM_REVIEW}`);
  }
  const checked = new Set(privateRooms.keys());
  for (const team of ['moderation', 'support', 'ops']) for (const id of a.teams[team]?.rooms ?? []) {
    if (checked.has(id)) continue;
    checked.add(id);
    const ch = channels.get(id);
    if (!ch || !TEXT_ROOMS.includes(ch.type)) add(2, `روم أوامر \`${team}\` ${roomRef(id)} مش ظاهر كروم نصّي للبوت. راجع الربط.`);
    else if (everyoneCan(c, w, ch, P.ViewChannel)) add(3, `روم أوامر \`${team}\` ${roomRef(id)} ظاهر لـ\`@everyone\`. ممكن يكون مقصود؛ ده مش إلغاء لتفويض الأوامر.`);
  }
}

async function onboardingReview(c, w, a, add) {
  if (!Array.isArray(w.guild.features)) return 'حالة Community مش مؤكدة؛ اختيارات الدخول ما اتفحصتش.';
  if (!w.guild.features.includes('COMMUNITY')) return 'Community مش شغّال؛ فحص اختيارات الدخول مش مطلوب.';
  let data;
  try { data = await c.api.getOnboarding(c.guildId); }
  catch (error) {
    if (error instanceof DiscordApiError) return 'اختيارات الدخول ما اتفحصتش: Discord ما أتاحش إعدادات Onboarding.';
    throw error;
  }
  if (data?.guild_id !== c.guildId || typeof data.enabled !== 'boolean' || !Array.isArray(data.prompts) ||
    !data.prompts.every((p) => Array.isArray(p?.options) && p.options.every((o) => Array.isArray(o?.role_ids) && o.role_ids.every(isSnowflake)))) {
    return 'اختيارات الدخول ما اتفحصتش: بيانات Onboarding ناقصة.';
  }
  const choices = new Set(data.prompts.flatMap(({ options }) => options.flatMap(({ role_ids }) => role_ids)));
  for (const id of choices) {
    const teams = TEAMS.filter((team) => a.teams[team]?.roleId === id);
    const flags = granted(w.allRoles.find((r) => r.id === id));
    if (!teams.length && !flags.length) continue;
    add(data.enabled ? 0 : 2, `${roleRef(id)} في ${data.enabled ? 'اختيارات الدخول المفعّلة' : 'مسودة اختيارات الدخول'} · ` +
      [...teams.map((team) => `تفويض \`${team}\``), ...flags.map((flag) => `\`${flag}\``)].join('، ') + '. راجع Server Settings → Onboarding.');
  }
  return `Onboarding ${data.enabled ? 'مفعّل' : 'متوقف؛ اتفحصت المسودة'} · ${choices.size} رول مذكور في الاختيارات.`;
}

export function exposureReview(c) {
  return async (i, { area, page } = {}) => {
    const by = await c.owner(i);
    const selected = fixedChoice(EXPOSURE_AREAS, area ?? 'all');
    const [w, state] = await Promise.all([c.world(), c.store ? c.read().catch((error) => {
      if (error instanceof AppError && error.code === 'COMMUNITY_STORAGE_UNAVAILABLE') return null;
      throw error;
    }) : null]);
    if (w.guild.owner_id !== by) throw ownerRequired();
    const a = adminOf(state ?? {});
    const findings = [];
    const add = (rank, text) => findings.push({ rank, text });
    const check = (key) => selected === 'all' || selected === key;
    if (check('roles')) roleReview(c, w, a, add);
    if (check('rooms') && state) roomReview(c, w, a, add);
    const onboarding = check('onboarding') ? await onboardingReview(c, w, a, add) : undefined;
    if (onboarding) await c.owner(i); // Don't deliver a long-running inspection after an observed ownership transfer.
    findings.sort((l, r) => l.rank - r.rank);
    const { items, number, pages } = paginate(findings, page, 8);
    return [`🛡️ مراجعة الانكشاف · ${AREAS[selected]} · ${findings.length} نقطة للمراجعة · ${number}/${pages}`,
      ...(!state ? ['⚠ ما اتقريتش إعدادات البوت؛ التفويض والرومات المسجلة ما اتفحصوش.'] : []),
      ...(onboarding ? [onboarding] : []), ...items.map(({ text }) => `• ${text}`),
      ...(!items.length ? ['مفيش نقاط في الفحص المتاح للجزء ده. ده مش ضمان إن كل الأذونات سليمة.'] : []),
      'قراءة فقط: لا يغيّر رول أو إذن، ولا يقرأ رسائل أو أعضاء الرولات. أذونات Administrator تتجاوز قفل الرومات.'];
  };
}
