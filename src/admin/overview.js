import { ChannelType as C, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { SITE_ORIGIN } from '../community/anime.js';
import { linkButton, row } from '../community/ui.js';
import { canManageRole, hasPermission } from '../discord/permissions.js';
import { AppError, ownerRequired } from '../lib/errors.js';
import { acl, checkAclWrite, equal, plannedAcl, TICKET_BOT } from './channel-plan.js';
import { adminOf, card, denied, roomRef, TEXT_ROOMS } from './core.js';
import { dedicatedRoom, everyoneCan, privateAudience } from './destinations.js';
import { memberPolicy, moderationEnabled, moderationRole, unresolvedModeration } from './moderation.js';
import { rulesRoom } from './rules.js';

const EDIT = P.ViewChannel | P.ManageChannels | P.ManageRoles;
const POST = P.ViewChannel | P.SendMessages | P.EmbedLinks;
const READ = P.ViewChannel | P.ReadMessageHistory;
const COMMANDS = P.ViewChannel | P.UseApplicationCommands;
const channelAt = (c, w, id, types) => id && w.channels.find((ch) => ch.id === id &&
  (!ch.guild_id || ch.guild_id === c.guildId) && types.includes(ch.type));
const missing = (bits, mask) => hasPermission(bits, mask) ? [] : new PermissionsBitField(mask & ~bits).toArray();
function permissionLocation(c, w, ch) {
  const parent = channelAt(c, w, ch.parent_id, [C.GuildCategory]);
  if (parent && equal(acl(ch), acl(parent))) {
    return `${roomRef(parent.id)} → Edit Category → Permissions (الروم متزامن؛ أو فكّ المزامنة لو التعديل للروم ده بس)`;
  }
  return `${roomRef(ch.id)} → ${ch.type === C.GuildCategory ? 'Edit Category' : 'Edit Channel'} → Permissions`;
}

const status = (flags) => flags.length ? `ناقص ${flags.join('، ')}` : 'الأذونات الأساسية موجودة';

async function savedAdmin(c) {
  if (!c.store) return { storage: 'مش متضبط' };
  try { return { a: adminOf(await c.read()), storage: 'متاح للقراءة' }; }
  catch (error) {
    if (error instanceof AppError && error.code === 'COMMUNITY_STORAGE_UNAVAILABLE') return { storage: 'مش متاح دلوقتي' };
    throw error;
  }
}

export function overviewActions(c) {
  return {
    async help(i) {
      const by = c.assertGuild(i);
      const [{ a }, w, member] = await Promise.all([savedAdmin(c), c.world(), c.api.getMember(c.guildId, by)]);
      if (member?.user?.id !== by || member.user.bot || !Array.isArray(member.roles)) throw denied();
      const canSee = (id, types) => {
        const ch = channelAt(c, w, id, types);
        return ch && !ch.nsfw && ch.id !== a?.rooms.site_staff && ch.id !== a?.moderation?.log?.channelId && (!a?.rooms.ticket_category || ch.parent_id !== a.rooms.ticket_category) &&
          !ch.topic?.startsWith('bx-ticket:') && hasPermission(c.bits(w, ch, by, member), P.ViewChannel) ? roomRef(id) : undefined;
      };
      const rules = canSee(rulesRoom(a ?? {}), TEXT_ROOMS);
      const panel = a?.enabled && !a.paused.tickets && a.rooms.ticket_panel === a.panels.ticket?.channelId &&
        canSee(a.rooms.ticket_panel, TEXT_ROOMS);
      const ideas = a?.enabled && !a.paused.suggestions && canSee(a.rooms.suggestions, TEXT_ROOMS);
      const forum = a?.enabled && !a.paused.content && canSee(a.rooms.forum, [C.GuildForum]);
      const reminders = a?.reminders?.enabled && a.reminders.ownerId === w.guild.owner_id && canSee(a.reminders.channelId, [C.GuildText]);
      const ai = c.config.ai && a?.assistant?.enabled && a.assistant.ownerId === c.config.ownerId && a.assistant.ownerId === w.guild.owner_id;
      const lines = [
        ...(rules ? [`📜 **القوانين:** ${rules}`] : []),
        ...(panel ? [`🎫 **مساعدة أو شكوى:** افتح تذكرة خاصة من ${panel}. ما تبعتش كلمة سر أو توكن.`] : []),
        ...(ideas ? [`💡 **اقتراح للسيرفر:** استخدم \`/idea add\` في ${ideas}.`] : []),
        ...(forum ? [`💬 **نقاش أنمي:** ${forum}، أو استخدم \`/discussion topic\`.`] : []),
        ...(a?.enabled ? ['🧾 **متابعتك:** `/my` لطلباتك وحجوزاتك، و`/calendar week` لأجندة الرومات اللي تقدر تشوفها.'] : []),
        '🎮 **الأنمي والفعاليات:** `/recommend` للترشيحات، و`/watchlist` لقائمة مشاهدتك الخاصة، و`/party` لحفلات المشاهدة.',
        ...(ai ? ['🧠 **BLACK Z:** استخدم `/ask` في روم نصّي عام عادي؛ الرد خاص والسؤال بيروح لـOpenAI. بلاش بيانات خاصة.'] : []),
        ...(reminders ? [`📖 **آية وحديث بالتبادل:** ${reminders}.`] : []),
        '🌙 **الركن الإسلامي:** `/adhkar` للأذكار و`/prayer` لمواقيت الصلاة.',
      ];
      return { ...card('🧭 دليل BLACK X للأعضاء', lines.join('\n')), components: [row(linkButton(SITE_ORIGIN, 'موقع BLACK X'))] };
    },
    async health(i) {
      const by = await c.owner(i);
      const [{ a, storage }, w] = await Promise.all([savedAdmin(c), c.world()]);
      if (w.guild.owner_id !== by) throw ownerRequired();
      const botBits = c.bits(w, undefined, c.botId, w.botMember);
      const lines = ['🩺 فحص إعدادات BLACK X · قراءة فقط', `التخزين: ${storage}.`,
        ...(w.botRole && w.botRole.id !== c.guildId ? [`أعلى رول للبوت: <@&${w.botRole.id}>.`] : ['مفيش رول خاص بالبـوت ظاهر في قائمة رُتبِه.']),
        ...(hasPermission(botBits, P.Administrator) ? ['⚠ البوت معاه Administrator. الميزات دي مش محتاجاه.'] : [])];
      if (!a) return [...lines, 'ربط الرومات والإشراف مش ممكن يتفحص من غير قراءة التخزين الدائم.'];
      const supportRole = w.allRoles.find(({ id }) => id === a.teams.support?.roleId);
      const modRole = moderationRole(c, w, a);
      const pending = unresolvedModeration(a);
      const botManagedRole = w.allRoles.find((r) => r.managed && r.tags?.bot_id === c.botId && w.botMember.roles.includes(r.id));
      const rolePath = `Server Settings → Roles → ${botManagedRole ? `<@&${botManagedRole.id}>` : 'رول مخصص للبوت فقط، مش @everyone'} → Permissions`;
      const onGuild = (label, need) => {
        const flags = missing(botBits, need);
        return `${label}: ${status(flags)}${flags.length ? ` · مكان المراجعة: ${rolePath}` : ''}.`;
      };
      const inspect = (label, id, types, need, { visible, privateFor, setup, commandRole } = {}) => {
        if (!id) return [`• ${label}: مش مربوط.`];
        const ch = channelAt(c, w, id, types);
        if (!ch) {
          const entry = w.channels.find((channel) => channel.id === id);
          return [entry ? `• ${label}: ${roomRef(id)} نوعه غلط؛ صحّح اختيار الروم في /admin settings.` :
            `• ${label}: ${roomRef(id)} مش موجود في قائمة رومات البوت. لو موجود، راجع ViewChannel في أذونات الروم أو الكاتيجوري؛ وإلا صحّح الربط.`];
        }
        const flags = missing(c.bits(w, ch, c.botId, w.botMember), need);
        const where = permissionLocation(c, w, ch);
        const visibility = visible === undefined || everyoneCan(c, w, ch, P.ViewChannel) === visible ? '' :
          ` · ⚠ ${visible ? 'مش ظاهر لـ@everyone' : 'ظاهر لـ@everyone'} (ViewChannel)`;
        const result = [`• ${label}: ${roomRef(id)} · ${status(flags)}${visibility}.`,
          ...(flags.length || visibility ? [`  مكان المراجعة: ${where}. الصلاحيات المعروضة هنا للروم؛ مش محتاج تدي Administrator.`] : [])];
        const audience = commandRole || privateFor;
        if (audience) {
          const audienceFlags = (commandRole ? COMMANDS : P.ViewChannel) | (privateFor ? READ : 0n);
          const absent = missing(c.bits(w, ch, c.guildId, { roles: [audience] }), audienceFlags);
          if (absent.length) result.push(`  رول الفريق <@&${audience}> لوحده ناقص ${absent.join('، ')}. راجع ${where}.`);
        }
        if (privateFor && !privateAudience(c, w, ch, privateFor)) {
          result.push(`  ⚠ خصوصية ${roomRef(id)} مش مؤكدة: امنع ViewChannel لـ@everyone وخلي استثناء الرؤية للبوت ورول الفريق بس. راجع ${where}.`);
        }
        if (setup && !flags.length) {
          const before = acl(ch);
          const after = plannedAcl(c, ch, setup);
          if (!equal(before, after)) {
            try { checkAclWrite(c, w, ch, before, after); }
            catch (error) {
              if (!(error instanceof AppError)) throw error;
              result.push(`  معاينة أذونات التجهيز: ${error.message} مكان المراجعة: ${where}.`);
            }
          }
        }
        return result;
      };
      const policy = memberPolicy(a);
      const guildSupport = EDIT | TICKET_BOT;
      const supportRooms = a.teams.support?.rooms ?? [];
      const reports = a.messageReports;
      const log = a.moderation?.log;
      const reminder = a.reminders;
      const locks = Object.values(a.leases).filter((r) => r.kind === 'lock');
      return [...lines,
        `أدوات الإدارة: ${a.enabled ? 'مفعّلة' : 'متوقفة'}. فتح التذاكر: ${!a.enabled || a.paused.tickets ? 'متوقف' : 'مش موقوف'}.`,
        `طرد وكتم الأعضاء: ${moderationEnabled(c, w, a) ? 'مفعّلين' : 'متوقفين (تفعيل منفصل للمالك)'} · الطرد ${policy.kick === 'owner' ? 'للمالك بس' : 'للمالك والمشرفين المخوّلين'} · حد الكتم ${policy.maxTimeout} دقيقة.`,
        onGuild('أذونات الإشراف الاختيارية للبوت', P.KickMembers | P.ModerateMembers),
        onGuild('القفل المؤقت: إذن قراءة سجل Discord (اختياري)', P.ViewAuditLog),
        ...locks.slice(0, 5).flatMap((r) => inspect(`قفل مؤقت${r.failed ? ' (استرجاع يحتاج مراجعة)' : ''}`, r.channelId, [C.GuildText], P.ViewChannel | P.ManageRoles)),
        ...(locks.length > 5 ? ['  باقي الرومات المقفولة في `/room leases`.'] : []),
        `رول الإشراف: ${modRole ? `<@&${modRole.id}>` : 'مفيش رول إشراف مستقل صالح'}.`,
        ...(a.teams.moderation?.rooms.length ? a.teams.moderation.rooms.flatMap((id) => inspect('أوامر الإشراف', id, TEXT_ROOMS,
          P.ViewChannel, { commandRole: modRole?.id })) : ['• أوامر الإشراف: مفيش روم مربوط للفريق.']),
        ...(pending.length ? [`إجراءات إشراف محتاجة مراجعة: ${pending.length} · ${pending.slice(0, 5).map(({ id }) => `\`${id}\``).join('، ')}.`] : []),
        ...(log ? inspect('سجل الإشراف الخاص', log.channelId, TEXT_ROOMS, POST, { privateFor: log.roleId }) : ['• سجل الإشراف: النشر متوقف.']),
        ...(log && (log.ownerId !== by || log.roleId !== modRole?.id || !dedicatedRoom(a, channelAt(c, w, log.channelId, TEXT_ROOMS) ?? {})) ?
          ['  ربط السجل قديم أو متعارض؛ راجعه في تبويب الإشراف قبل النشر.'] : []),
        onGuild('أذونات البوت على مستوى السيرفر لإنشاء التذاكر وأرشفتها', guildSupport),
        `رول الدعم: ${!supportRole ? 'مش مربوط أو مش موجود' : `<@&${supportRole.id}> · ${canManageRole(w.botRole, supportRole, c.guildId) ? 'تحت رول البوت' :
          'البوت مش قادر يدير الرول في التجهيز؛ راجع الترتيب في Server Settings → Roles'}`}.`,
        ...inspect('لوحة الأعضاء', a.rooms.ticket_panel, TEXT_ROOMS, POST, { visible: true, setup: { profile: 'ticket_panel' } }),
        ...inspect('كاتيجوري التذاكر', a.rooms.ticket_category, [C.GuildCategory], guildSupport,
          { visible: false, ...(supportRole && { setup: { profile: 'ticket_category', roleId: supportRole.id } }) }),
        ...inspect('روم فريق الدعم', a.rooms.site_staff, TEXT_ROOMS, reports ? POST : P.ViewChannel, { visible: false, commandRole: supportRole?.id,
          ...(supportRole && { setup: { profile: 'support_staff', roleId: supportRole.id } }), privateFor: reports?.roleId }),
        ...supportRooms.filter((id) => id !== a.rooms.site_staff).flatMap((id) => inspect('أوامر الدعم', id, TEXT_ROOMS, P.ViewChannel, { commandRole: supportRole?.id })),
        ...(a.rooms.site_staff && !supportRooms.includes(a.rooms.site_staff) ? [`  ${roomRef(a.rooms.site_staff)} مش في نطاق أوامر الدعم. ضيفه في تبويب الدعم لو هو صندوق الفريق.`] : []),
        ...(reports && (reports.enabledBy !== by || reports.channelId !== a.rooms.site_staff || reports.roleId !== supportRole?.id) ?
          ['  بلاغات الرسائل موقوفة بسبب ربط قديم؛ اختار روم الدعم الخاص وفعّلها من جديد بعد المراجعة.'] : []),
        ...(reminder?.channelId ? inspect(`الركن الإسلامي (${reminder.enabled && reminder.ownerId === by ? 'مفعّل' : 'متوقف'})`, reminder.channelId, [C.GuildText], POST) : []),
        'الفحص ما بيعدّلش أذونات. لو بتجهز الدعم لأول مرة، راجع كمان `/setup scope:support dry_run:true`.'];
    },
  };
}
