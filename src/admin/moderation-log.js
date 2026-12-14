import { timestamp } from '../community/ui.js';
import { isSnowflake } from '../lib/catalog.js';
import { AppError, errorFields, rejectedWrite } from '../lib/errors.js';
import { adminOf, audit, card, expectVersion, idOf, memberRef, post, roomRef, stale, TEXT_ROOMS } from './core.js';
import { dedicatedRoom, requirePrivateDestination } from './destinations.js';
import { moderationLabels, moderationRole } from './moderation.js';

const DELIVERY_WINDOW = 60 * 60_000;
const enabledBinding = (a, r) => a.enabled && a.moderation?.log?.binding === r.log.binding;

export function moderationLogActions(c) {
  function destination(w, a, channelId) {
    const ch = c.findRoom(w, channelId, TEXT_ROOMS);
    const role = moderationRole(c, w, a);
    if (!role || !dedicatedRoom(a, ch) || a.teams.support?.rooms.includes(ch.id) || ch.nsfw || ch.id === a.reminders?.channelId) {
      throw new AppError('MOD_LOG_ROOM', 'اضبط رول إشراف مستقل واختار روم سجل خاص منفصل عن الدعم والتذكيرات.');
    }
    requirePrivateDestination(c, w, ch, role.id);
    return { ch, roleId: role.id };
  }
  return {
    async configure(i, { channel, version }) {
      const by = await c.owner(i);
      const a = adminOf(await c.read());
      expectVersion(a, version);
      let log;
      if (channel) {
        const w = await c.world();
        if (w.guild.owner_id !== by) throw stale();
        const { ch, roleId } = destination(w, a, idOf(channel.id));
        log = { channelId: ch.id, roleId, ownerId: by, binding: idOf(i.id) };
      }
      await c.edit((current) => {
        if (a.version !== current.version) throw stale();
        if (log) (current.moderation ??= { cases: {} }).log = log;
        else if (current.moderation) delete current.moderation.log;
        current.version += 1;
        audit(current, 'ops', log ? 'moderation_log_bound' : 'moderation_log_disabled', by, log?.channelId ?? 'moderation', c.now());
      });
      return [log ? `الإجراءات المؤكدة الجديدة هتظهر في ${roomRef(log.channelId)} بمعرّفاتها ومن غير نسخ الشات أو نص السبب.` :
        'اتوقف النشر في روم السجل. السجل الخاص داخل /mod cases زي ما هو.'];
    },
    async tick(snapshot) {
      const ids = Object.values(snapshot.moderation?.cases ?? {}).filter((r) => r.log?.status === 'queued').slice(0, 5).map(({ id }) => id);
      if (!ids.length) return;
      for (const id of ids) {
        const attempt = await c.edit((a) => {
          const r = a.moderation?.cases[id];
          if (r?.log?.status !== 'queued') return;
          // Consume the attempt before POST. A restarted worker never replays an ambiguous Discord delivery.
          const binding = a.moderation.log;
          const live = r.status === 'applied' && enabledBinding(a, r) && binding.ownerId === c.config.ownerId &&
            binding.roleId === a.teams.moderation?.roleId && r.finishedAt + DELIVERY_WINDOW > c.now();
          r.log.status = live ? 'unknown' : 'skipped';
          if (live) return { r, binding };
        });
        if (!attempt) continue;
        let status = 'skipped';
        let submitted = false;
        try {
          const { r, binding } = attempt;
          const [w, fresh] = await Promise.all([c.world(), c.api.getChannel(binding.channelId)]);
          const a = adminOf(await c.read());
          const { ch, roleId } = destination({ ...w, channels: [fresh] }, a, binding.channelId);
          if (w.guild.owner_id !== binding.ownerId || roleId !== binding.roleId || !enabledBinding(a, r) ||
            r.finishedAt + DELIVERY_WINDOW <= c.now()) throw stale();
          submitted = true;
          const message = await c.api.createMessage(ch.id, post(card('🛡️ إجراء إشراف مؤكد', [
            `رقم الإجراء: \`${r.id}\` · ${moderationLabels[r.action]} · ${timestamp(r.finishedAt)}`,
            `العضو: ${memberRef(r.subject)} · المشرف: ${memberRef(r.by)}`,
            ...(r.until ? [`الكتم لحد ${timestamp(r.until)}.`] : []),
            `التفاصيل للمخوّلين: \`/mod case id:${r.id}\`.`,
          ].join('\n')), `mod-log:${r.id}`), { guarded: true });
          status = isSnowflake(message?.id) && (!message.channel_id || message.channel_id === ch.id) ? 'sent' : 'unknown';
        } catch (error) {
          status = submitted && !rejectedWrite(error) ? 'unknown' : 'skipped';
          c.log.warn('moderation_log_not_delivered', errorFields(error));
        }
        await c.edit((a) => {
          const r = a.moderation?.cases[id];
          if (r?.log?.status === 'unknown' && r.log.binding === attempt.binding.binding) r.log.status = status;
        });
      }
    },
  };
}
