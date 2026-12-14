import { PermissionFlagsBits as P } from 'discord.js';
import { linkButton, row } from '../community/ui.js';
import { hasPermission } from '../discord/permissions.js';
import { isSnowflake } from '../lib/catalog.js';
import { AppError, errorFields, rejectedWrite } from '../lib/errors.js';
import { setupRole } from './channel-plan.js';
import { adminOf, audit, card, denied, expectVersion, idOf, isMissing, live, post, roomRef, stale, TEXT_ROOMS } from './core.js';
import { dedicatedRoom, everyoneCan, isTicketRoom, requirePrivateDestination } from './destinations.js';
import { detailLines, kindAt, setRecord } from './records.js';

const VIEW = P.ViewChannel | P.ReadMessageHistory;
const urlFor = (c, r) => `https://discord.com/channels/${c.guildId}/${r.sourceId}/${r.messageId}`;

export function reportActions(c) {
  function supportRole(w, a) {
    const role = setupRole(c, w, a, a.teams.support?.roleId, true, { manageable: false });
    if ((BigInt(role.permissions) & P.Administrator) || a.teams.moderation?.roleId === role.id) {
      throw new AppError('MESSAGE_REPORT_ROLE', 'اختار رول دعم مستقل عن الإشراف ومن غير Administrator للبلاغات.', 403);
    }
    return role.id;
  }

  function inbox(w, a) {
    const roleId = supportRole(w, a);
    const channel = c.findRoom(w, a.rooms.site_staff, TEXT_ROOMS);
    if (!a.teams.support.rooms.includes(channel.id) || channel.id === a.rooms.ticket_panel || isTicketRoom(a, channel) || channel.nsfw ||
      channel.id === a.moderation?.log?.channelId || channel.id === a.reminders?.channelId) {
      throw new AppError('MESSAGE_REPORT_INBOX', 'اربط روم نصّي خاص منفصل كصندوق للدعم وضيفه لرومات أوامر فريق الدعم.', 409);
    }
    requirePrivateDestination(c, w, channel, roleId);
    return { channel, roleId };
  }

  function canRead(s, r) {
    if (!r || s.member.pending) return false;
    if (s.owner) return true;
    if (s.channel?.id !== s.a.rooms.site_staff || !TEXT_ROOMS.includes(s.channel?.type)) return false;
    try { return supportRole(s.w, s.a) === r.supportRoleId; }
    catch (error) { if (error instanceof AppError) return false; throw error; }
  }

  const eligibleSource = (w, a, ch) => Boolean(ch && (!ch.guild_id || ch.guild_id === c.guildId) && TEXT_ROOMS.includes(ch.type) &&
    !ch.nsfw && ch.id !== a.moderation?.log?.channelId && dedicatedRoom(a, ch) && everyoneCan(c, w, ch, VIEW));

  async function scoped(i, id, session) {
    const s = session ?? await c.session(i, { team: 'support', types: TEXT_ROOMS });
    const r = kindAt(s.a, id, 'message_report');
    if (!canRead(s, r)) throw denied();
    return { s, r };
  }

  return {
    canRead,
    async configure(i, { enabled, version }) {
      const by = await c.owner(i);
      if (typeof enabled !== 'boolean') throw new AppError('ADMIN_CHOICE', 'اختار true أو false.');
      const a = adminOf(await c.read());
      expectVersion(a, version);
      if (enabled) {
        live(a);
        const w = await c.world();
        if (w.guild.owner_id !== by) throw stale();
        inbox(w, a);
      }
      await c.edit((current) => {
        if (current.version !== a.version) throw stale();
        if (enabled) current.messageReports = { enabledBy: by, channelId: a.rooms.site_staff, roleId: a.teams.support.roleId };
        else delete current.messageReports;
        current.version += 1;
        audit(current, 'ops', enabled ? 'message_reports_enabled' : 'message_reports_disabled', by, 'message_reports', c.now());
      });
      return [enabled ? `بلاغات الرسائل هتروح بشكل خاص لـ${roomRef(a.rooms.site_staff)}. مفيش نسخ لمحتوى الرسالة.` : 'اتوقف استقبال البلاغات الجديدة. البلاغات المسجلة تفضل موجودة.'];
    },
    async submit(i) {
      const s = await c.session(i, { types: TEXT_ROOMS, module: 'tickets' });
      const setting = s.a.messageReports;
      if (!s.channel || s.member.pending || !setting || setting.enabledBy !== c.config.ownerId || setting.enabledBy !== s.w.guild.owner_id ||
        setting.roleId !== s.a.teams.support?.roleId || setting.channelId !== s.a.rooms.site_staff) {
        throw new AppError('MESSAGE_REPORTS_DISABLED', 'بلاغات الرسائل مش متفعّلة. لو محتاج دعم استخدم لوحة التذاكر.', 403);
      }
      const message = i.targetMessage;
      const messageId = idOf(i.targetId);
      const guildId = message?.guildId ?? message?.guild_id;
      if (message?.id !== messageId || (message.channelId ?? message.channel_id) !== s.channel.id || (guildId && guildId !== c.guildId) ||
        !eligibleSource(s.w, s.a, s.channel) || !hasPermission(s.effective, VIEW)) {
        throw new AppError('MESSAGE_REPORT_SOURCE', 'البلاغ بالزر ده متاح من الرومات النصّية العامة بس. للبلاغ الخاص استخدم لوحة التذاكر.', 403);
      }
      const { channel, roleId } = inbox(s.w, s.a);
      const id = idOf(i.id);
      const saved = await c.edit((a) => {
        const reports = Object.values(a.requests).filter((r) => r.kind === 'message_report');
        const existing = reports.find((r) => r.by === s.by &&
          r.sourceId === s.channel.id && r.messageId === messageId && r.supportRoleId === roleId);
        if (existing) return { id: existing.id, duplicate: true };
        if (a.requests[id]) throw stale();
        if (reports.some((r) => r.by === s.by && c.now() - r.at < 60_000)) {
          throw new AppError('MESSAGE_REPORT_RATE', 'استنى دقيقة بين بلاغات الرسائل.', 429);
        }
        if (reports.filter((r) => !r.closedAt).length >= 40) throw new AppError('MESSAGE_REPORT_LIMIT',
          'صندوق البلاغات ممتلئ مؤقتًا. لو محتاج دعم استخدم لوحة التذاكر.', 409);
        setRecord(a, { id, kind: 'message_report', by: s.by, messageId, sourceId: s.channel.id, supportRoleId: roleId,
          at: c.now(), status: 'submitted', delivery: 'unknown' }, { maxForMember: 3 });
        return { id };
      }, s);
      if (saved.duplicate) return [`إنت بلّغت عن الرسالة دي قبل كده. رقم البلاغ: \`${saved.id}\`.`];
      let delivery = 'skipped';
      let submitted = false;
      try {
        const [w, source, staff, member] = await Promise.all([c.world(), c.api.getChannel(s.channel.id), c.api.getChannel(channel.id),
          c.api.getMember(c.guildId, s.by)]);
        if (w.guild.owner_id !== setting.enabledBy || source.id !== s.channel.id || staff.id !== channel.id || !eligibleSource(w, s.a, source) ||
          member.user?.id !== s.by || member.user.bot || member.pending || !hasPermission(c.bits(w, source, s.by, member), VIEW)) throw stale();
        inbox({ ...w, channels: [staff] }, s.a);
        await c.assertCurrent(s);
        submitted = true;
        const url = urlFor(c, { sourceId: source.id, messageId });
        const sent = await c.api.createMessage(staff.id, post({ ...card('📩 بلاغ رسالة خاص', `رقم البلاغ: \`${id}\`. افتح الرابط لو عندك صلاحية تشوف الرسالة.`),
          components: [row(linkButton(url, 'افتح الرسالة الأصلية'))] }, `message-report:${id}`), { guarded: true });
        delivery = isSnowflake(sent?.id) && (!sent.channel_id || sent.channel_id === staff.id) ? 'sent' : 'unknown';
      } catch (error) {
        delivery = submitted && !rejectedWrite(error) ? 'unknown' : 'skipped';
        c.log.warn('message_report_delivery_failed', errorFields(error));
      }
      try { await c.edit((a) => { kindAt(a, id, 'message_report').delivery = delivery; }); }
      catch (error) { c.log.warn('message_report_receipt_failed', errorFields(error)); }
      return [`اتسجّل بلاغك بشكل خاص. رقمه: \`${id}\`. فريق الدعم يقدر يتابعه من صندوقه حتى لو التنبيه ما وصلش.`];
    },
    async detail(i, { id }, session) {
      const { s, r } = await scoped(i, id, session);
      const source = await c.api.getChannel(r.sourceId).catch((error) => { if (isMissing(error)) return undefined; throw error; });
      const canRead = source?.id === r.sourceId && eligibleSource(s.w, s.a, source) && hasPermission(c.bits(s.w, source, s.by, s.member), VIEW);
      await c.assertCurrent(s);
      return [...detailLines(r), canRead ? `الرسالة الأصلية: <${urlFor(c, r)}>` : 'الرابط مش متاح بعد تغيير صلاحيات الروم أو حذفه.'];
    },
    async resolve(i, { id, reason }) {
      const { s } = await scoped(i, id);
      const note = c.text(reason, 250);
      await c.edit((a) => {
        const r = kindAt(a, id, 'message_report');
        if (r.closedAt) throw stale();
        Object.assign(r, { status: 'closed', closedAt: c.now(), resolvedBy: s.by, reason: note });
        audit(a, 'support', 'message_report_closed', s.by, id, c.now());
      }, s);
      return ['اتقفل البلاغ من غير حذف الرسالة أو إجراء تلقائي على العضو.'];
    },
  };
}
