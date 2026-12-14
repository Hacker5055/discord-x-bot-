import { ChannelType as C, MessageFlags, MessageType, PermissionFlagsBits as P } from 'discord.js';
import { assistantReferences } from '../community/anime.js';
import { AI_TONES, assistantClient, assistantQuestion, scrubAssistantText } from '../community/assistant.js';
import { isSnowflake, ROOM_KEYS, roomMarker } from '../lib/catalog.js';
import { AppError, errorFields } from '../lib/errors.js';
import { adminOf, audit, expectVersion, fixedChoice, guildMember, idOf, nonce, post, roomRef, stale } from './core.js';
import { dedicatedRoom, everyoneCan } from './destinations.js';

const COOLDOWN = 20_000;
const MAX_CONCURRENT = 3;
const MAX_RECENT = 512;
const MENTION_MAX_AGE = 120_000;
const CHAT = P.ViewChannel | P.ReadMessageHistory | P.SendMessages;
const day = (now) => new Date(now).toISOString().slice(0, 10);
const usage = (a, today) => a.assistantUsage?.day === today ? a.assistantUsage.requests : [];
const disabled = () => new AppError('AI_DISABLED', 'مساعد BLACK Z مش مفعّل في السيرفر دلوقتي.', 403);
const unconfigured = () => new AppError('AI_NOT_CONFIGURED', 'المالك محتاج يضبط BX_AI_API_KEY لمساعد BLACK Z في بيئة البوت.', 503);
const locked = () => new AppError('AI_ROOM', 'استخدم روم نصّي عام عادي، بعيد عن التذاكر ورومات الفرق واللوحات.', 403);
const dailyLimit = () => new AppError('AI_DAILY_LIMIT', 'BLACK Z وصل لحد أسئلة السيرفر النهارده. جرّب بعد 00:00 UTC.', 429);

function publicRoom(c, w, a, id) {
  const ch = c.findRoom(w, id, [C.GuildText]);
  const parent = ch.parent_id && w.channels.find((room) => room.id === ch.parent_id && room.type === C.GuildCategory);
  const profile = a.server?.profiles?.[ch.id]?.profile;
  if (!dedicatedRoom(a, ch) || ch.nsfw || (ch.parent_id && (!parent || parent.nsfw)) ||
    Object.values(a.rooms).includes(ch.id) || Object.values(a.panels).some((panel) => panel?.channelId === ch.id) ||
    Object.values(a.teams).some((team) => team.rooms.includes(ch.id)) || (profile && profile !== 'open') ||
    [a.moderation?.log?.channelId, a.reminders?.channelId, a.welcome?.channelId].includes(ch.id) ||
    Object.values(c.config.channelIds).includes(ch.id) || ROOM_KEYS.some((key) => ch.topic?.includes(roomMarker(key))) ||
    !everyoneCan(c, w, ch, P.ViewChannel)) throw locked();
  return ch;
}

export function assistantActions(c, { fetchImpl } = {}) {
  const provider = c.config.ai && assistantClient({ ...c.config.ai, fetchImpl, redact: c.redact });
  const running = new Set();
  const cooldowns = new Map();
  function enter(by) {
    const now = c.now();
    for (const [id, until] of cooldowns) if (until <= now) cooldowns.delete(id);
    if (running.has(by)) throw new AppError('AI_COOLDOWN', 'BLACK Z لسه بيرد على سؤالك الأول.', 429);
    if (cooldowns.has(by)) throw new AppError('AI_COOLDOWN', 'استنى ٢٠ ثانية بين كل سؤال والتاني لـBLACK Z.', 429);
    if (running.size >= MAX_CONCURRENT || cooldowns.size >= MAX_RECENT) throw new AppError('AI_BUSY', 'BLACK Z بيرد على أسئلة تانية. جرّب بعد شوية.', 429);
    running.add(by);
    return () => running.delete(by);
  }

  function checkBinding(a, { mode, channelId }, snapshot) {
    const cfg = a.assistant;
    if (!cfg?.enabled || cfg.ownerId !== c.config.ownerId || (mode === 'mention' && cfg.channelId !== channelId)) throw disabled();
    if (snapshot) expectVersion(a, snapshot.version);
  }

  async function observe(by) {
    const [world, member] = await Promise.all([c.world(), guildMember(c, by)]);
    if (world.guild.owner_id !== c.config.ownerId) throw disabled();
    if (!member || member.user.bot || member.pending) throw new AppError('AI_MEMBER', 'الأسئلة متاحة للأعضاء الحاليين في السيرفر.', 403);
    return { world, member };
  }

  function checkScope(a, { world, member }, { by, channelId, mode }) {
    const channel = publicRoom(c, world, a, channelId);
    c.authorize(world, a, { by, channel, member, flags: [mode === 'mention' ? P.SendMessages : P.UseApplicationCommands] });
    c.botNeeds(world, channel, mode === 'mention' ? CHAT : P.ViewChannel);
  }

  async function answer(request) {
    if (!provider) throw disabled();
    const { by, mode, id, channelId, tone, spoilers } = request;
    const question = assistantQuestion(request.question, c.redact);
    // Bound the entire request, including storage and Discord reads. Bad scope doesn't start a cooldown.
    const release = enter(by);
    try {
      const a = adminOf(await c.read());
      checkBinding(a, request);
      if (usage(a, day(c.now())).length >= c.config.ai.dailyLimit) throw dailyLimit();
      const observed = await observe(by);
      const key = nonce(`ai:${mode}:${id}`);
      const catalog = await c.edit((current, state) => {
        checkBinding(current, request, a);
        checkScope(current, observed, request);
        const today = day(c.now());
        const requests = usage(current, today);
        if (requests.includes(key)) throw new AppError('AI_DUPLICATE', 'السؤال ده اتسجل قبل كده. لو لسه محتاج رد اعمل سؤال جديد.', 409);
        if (requests.length >= c.config.ai.dailyLimit) throw dailyLimit();
        // Reserve before contacting the provider. Only a day and bounded event hashes survive a restart.
        current.assistantUsage = { day: today, requests: [...requests, key] };
        return assistantReferences(state.catalog, question, (text) => scrubAssistantText(c.redact(text)));
      });
      cooldowns.set(by, c.now() + COOLDOWN);
      const text = await provider({ question, catalog, tone, spoilers });
      // Fresh channel/owner/member checks before delivery, especially if the AI room became private mid-request.
      checkBinding(adminOf(await c.read()), request, a);
      const fresh = await observe(by);
      const current = adminOf(await c.read());
      checkBinding(current, request, a);
      checkScope(current, fresh, request);
      const content = `🧠 **BLACK Z · رد ذكاء اصطناعي**${spoilers ? ' · ⚠️ ممكن يكون فيه حرق' : ''}\n${text}\n` +
        '-# السؤال بيروح لـOpenAI. بلاش أسرار أو بيانات خاصة.';
      if (mode === 'slash') return { content, flags: MessageFlags.SuppressEmbeds };
      const payload = post({ content, flags: MessageFlags.SuppressEmbeds,
        message_reference: { message_id: id, fail_if_not_exists: true } }, `ai-reply:${key}`);
      payload.allowed_mentions.replied_user = false;
      await c.api.createMessage(channelId, payload, { guarded: true });
    } finally { release(); }
  }

  return {
    available: Boolean(provider && c.store),
    async configure(i, { enabled, channel } = {}) {
      const by = await c.owner(i);
      const a = adminOf(await c.read());
      if (enabled == null && !channel) {
        const cfg = a.assistant?.ownerId === by ? a.assistant : undefined;
        return ['🧠 BLACK Z · إعداد المساعد', `المساعد: ${provider && cfg?.enabled ? 'مفعّل' : 'متوقف'} · مزوّد الذكاء: ${provider ? 'مضبوط في البيئة' : 'مش متضبط'}.`,
          `رد المنشن: ${provider && cfg?.enabled && cfg.channelId ? roomRef(cfg.channelId) : 'متوقف'}.`,
          ...(provider ? [`محاولات اليوم (UTC): ${usage(a, day(c.now())).length}/${c.config.ai.dailyLimit} · النموذج: \`${c.config.ai.model}\`.`] : []),
          '`/admin ai enabled:true` لأسئلة /ask الخاصة؛ أضف `channel` لو عايز ردود منشن في روم عام واحد بعد ما توضّح للأعضاء إن أسئلتهم بتروح لـOpenAI.'];
      }
      if (typeof enabled !== 'boolean' || (!enabled && channel)) throw new AppError('AI_SETTING', 'اختار enabled:true أو false. اختيار روم المنشن مع التفعيل بس.');
      if (enabled && !provider) throw unconfigured();
      const channelId = enabled && channel ? idOf(channel.id) : null;
      const world = channelId ? await c.world() : null;
      if (world && world.guild.owner_id !== by) throw stale();
      await c.edit((current) => {
        expectVersion(current, a.version);
        if (world) c.botNeeds(world, publicRoom(c, world, current, channelId), CHAT);
        const prior = current.assistant;
        if ((!enabled && !prior) || (prior?.enabled === enabled && prior.ownerId === by && prior.channelId === channelId)) return;
        current.assistant = { enabled, channelId, ownerId: by };
        current.version += 1;
        audit(current, 'ops', enabled ? 'ai_assistant_enabled' : 'ai_assistant_disabled', by, channelId ?? 'ai_assistant', c.now());
      });
      return enabled ? ['BLACK Z اشتغل بـ`/ask` في الرومات النصية العامة العادية، والرد خاص.',
        channelId ? `هيرد لما السؤال يبدأ بمنشن البوت في ${roomRef(channelId)} بس. وضّح للأعضاء إن أسئلتهم بتروح لـOpenAI.` : 'ردود المنشن في الرومات مقفولة.'] :
        ['BLACK Z اتوقف: مفيش /ask أو ردود منشن جديدة.'];
    },
    ask(i, { question, tone, spoilers }) {
      const by = c.assertGuild(i);
      return answer({ id: idOf(i.id), by, channelId: idOf(i.channelId), mode: 'slash', question,
        tone: fixedChoice(AI_TONES, tone ?? 'auto'), spoilers: spoilers === true });
    },
    async mention(message) {
      const { guildId, channelId, id, author, type, createdTimestamp } = message;
      const now = c.now();
      if (!provider || !c.store || guildId !== c.guildId || author?.bot || author?.id === c.botId || message.webhookId || message.system ||
        ![MessageType.Default, MessageType.Reply].includes(type) || ![channelId, id, author?.id].every(isSnowflake) ||
        !Number.isFinite(createdTimestamp) || Math.abs(now - createdTimestamp) > MENTION_MAX_AGE || day(createdTimestamp) !== day(now) ||
        !message.mentions?.users?.has(c.botId) || typeof message.content !== 'string') return;
      const text = message.content.trimStart();
      const prefix = [`<@${c.botId}>`, `<@!${c.botId}>`].find((value) => text.startsWith(value));
      const question = prefix && text.slice(prefix.length).replace(/^[\s:،,]+/u, '').trim();
      if (!question) return;
      try { await answer({ id, by: author.id, channelId, mode: 'mention', question, tone: 'auto', spoilers: false }); }
      catch (error) {
        // The caller can use /ask for a private explanation; never spam errors into the AI room.
        if (!(error instanceof AppError && [400, 403, 404, 409, 429].includes(error.status))) c.log.warn('ai_mention_failed', errorFields(error));
      }
    },
  };
}
