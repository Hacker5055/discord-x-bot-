import { ChannelType as C } from 'discord.js';
import { HADITHS, VERSES } from '../community/data/islamic.js';
import { timestamp } from '../community/ui.js';
import { isSnowflake } from '../lib/catalog.js';
import { AppError, errorFields, rejectedWrite } from '../lib/errors.js';
import { adminOf, audit, expectVersion, idOf, post, roomRef, stale } from './core.js';
import { dedicatedRoom } from './destinations.js';

export const REMINDER_INTERVAL = 10 * 60_000;
const SLOT = 'religious-reminders';

function destination(c, w, a, id) {
  const ch = c.findRoom(w, id, [C.GuildText]);
  if (!dedicatedRoom(a, ch) || ch.nsfw || ch.id === a.moderation?.log?.channelId ||
    Object.values(a.panels).some((panel) => panel?.channelId === ch.id) || Object.values(a.teams).some((team) => team.rooms.includes(ch.id))) {
    throw new AppError('REMINDER_DESTINATION', 'اختار روم نصّي مخصص للركن الإسلامي، بعيد عن التذاكر واللوحات ورومات الفرق.');
  }
  return ch;
}

function reminderEmbed(index) {
  const hadith = index % 2 === 1;
  const items = hadith ? HADITHS : VERSES;
  const item = items[Math.floor(index / 2) % items.length];
  return { title: hadith ? '📚 حديث صحيح' : '📖 آية من القرآن', description: item.text, color: 0x17866D,
    fields: [{ name: 'المصدر', value: `[${item.title}](${item.source})` }],
    ...(item.grade ? { footer: { text: `الدرجة: ${item.grade}` } } : {}) };
}

export function reminderActions(c) {
  return {
    configure(i, { enabled, channel, version }) {
      return c.serial(SLOT, async () => {
        const by = await c.owner(i);
        if (typeof enabled !== 'boolean') throw new AppError('ADMIN_CHOICE', 'اختار true أو false.');
        const a = adminOf(await c.read());
        expectVersion(a, version);
        const settings = a.reminders;
        const channelId = channel ? idOf(channel.id) : settings?.ownerId === by ? settings.channelId : undefined;
        if (enabled && !channelId) throw new AppError('REMINDER_DESTINATION', 'اختار روم الركن الإسلامي قبل التفعيل.');
        if (enabled || channel) {
          const w = await c.world();
          if (w.guild.owner_id !== by) throw stale();
          const ch = destination(c, w, a, channelId);
          if (enabled) c.postNeeds(w, ch);
        }
        const result = await c.edit((current) => {
          expectVersion(current, a.version);
          if (settings?.enabled === enabled && settings.channelId === channelId && settings.ownerId === by) return current.reminders;
          if (!enabled && !settings && !channelId) return;
          const next = { enabled, channelId, ownerId: by, binding: idOf(i.id), index: current.reminders?.index ?? 0,
            nextAt: enabled ? c.now() + REMINDER_INTERVAL : null };
          current.reminders = next;
          current.version += 1;
          audit(current, 'ops', enabled ? 'reminders_enabled' : 'reminders_disabled', by, channelId ?? SLOT, c.now());
          return next;
        });
        return [enabled ? `آية وحديث صحيح بالتبادل كل ١٠ دقايق في ${roomRef(channelId)}. الموعد الجاي ${timestamp(result.nextAt)}.` :
          `النشر المتكرر متوقف.${channelId ? ` الروم المحفوظ: ${roomRef(channelId)}.` : ''} إعداد /daily ما اتغيّرش.`];
      });
    },
    async tick(snapshot) {
      if (!snapshot.reminders?.enabled || snapshot.reminders.nextAt > c.now()) return;
      return c.serial(SLOT, async () => {
        const attempt = await c.edit((a) => {
          const cfg = a.reminders;
          const now = c.now();
          if (!cfg?.enabled || cfg.nextAt > now || cfg.ownerId !== c.config.ownerId) return;
          const index = cfg.index;
          // Advance before delivery. Never replay missed slots or ambiguous sends after a restart.
          Object.assign(cfg, { index: index + 1, nextAt: now + REMINDER_INTERVAL, lastAttemptAt: now, lastResult: 'unknown' });
          return { ...cfg, index };
        });
        if (!attempt) return;
        let result = 'skipped';
        let submitted = false;
        try {
          const [w, fresh] = await Promise.all([c.world(), c.api.getChannel(attempt.channelId)]);
          const a = adminOf(await c.read());
          if (w.guild.owner_id !== attempt.ownerId || a.reminders?.binding !== attempt.binding ||
            a.reminders.lastAttemptAt !== attempt.lastAttemptAt || c.now() >= attempt.nextAt) throw stale();
          const ch = destination(c, { ...w, channels: [fresh] }, a, attempt.channelId);
          c.postNeeds(w, ch);
          const payload = post({ embeds: [reminderEmbed(attempt.index)] }, `reminder:${attempt.binding}:${attempt.lastAttemptAt}`);
          submitted = true;
          const message = await c.api.createMessage(ch.id, payload, { guarded: true });
          result = isSnowflake(message?.id) && (!message.channel_id || message.channel_id === ch.id) ? 'sent' : 'unknown';
        } catch (error) {
          result = submitted && !rejectedWrite(error) ? 'unknown' : 'skipped';
          c.log.warn('religious_reminder_not_delivered', errorFields(error));
        }
        await c.edit((a) => {
          const cfg = a.reminders;
          if (cfg?.binding !== attempt.binding || cfg.lastAttemptAt !== attempt.lastAttemptAt) return;
          cfg.lastResult = result;
          cfg.nextAt = c.now() + REMINDER_INTERVAL;
          // Keep the next item if we know nothing was sent. An uncertain send is never attempted twice.
          if (result === 'skipped') cfg.index = attempt.index;
        });
      });
    },
  };
}
