import { AuditLogEvent as A, ChannelType as C, PermissionFlagsBits as P } from 'discord.js';
import { button, row, timestamp } from '../community/ui.js';
import { AppError, rejectedWrite } from '../lib/errors.js';
import { acl, checkAclWrite, equal, roomShape } from './channel-plan.js';
import { adminOf, audit, card, denied, idOf, limits, nonce, roomRef, stale, within } from './core.js';

import { moderationRole } from './moderation.js';

const mask = P.SendMessages;
const FLAGS = [P.ManageRoles];
const lockKey = (id) => `lock:${id}`;
const lockReason = (id) => `BLACK X room lock ${id}`;
const lockRestoreReason = (id) => `BLACK X room lock expiry ${id}`;
const stamp = (channel) => nonce(JSON.stringify([roomShape(channel), acl(channel)]));
const MINUTE = 60_000;
const EPOCH = 1420070400000;
const auditCursorAt = (ms) => BigInt(Math.max(0, ms - EPOCH)) << 22n;
const editingEvents = [A.ChannelUpdate, A.ChannelOverwriteCreate, A.ChannelOverwriteUpdate, A.ChannelOverwriteDelete];
const leaseError = () => new AppError('ADMIN_ACTIVE_LEASE', 'فيه إعداد مؤقت أو طلب أذونات على الروم. راجعه قبل القفل.', 409);
const blockedRoom = () => new AppError('ROOM_LOCK_PROTECTED', 'القفل المؤقت لروم شات نصّي عادي؛ مش للتذاكر أو الرومات المربوطة بإعداد أو لوحة.', 409);

function parentOf(w, ch) {
  if (!ch.parent_id) return undefined;
  const parent = w.channels.find((other) => other.id === ch.parent_id && other.type === C.GuildCategory);
  if (!parent) throw stale();
  return parent;
}

function conflicts(a, id, except) {
  return Object.values(a.leases).some((r) => r.channelId === id && (except === undefined || r.applyId !== except)) || Object.values(a.proposals)
    .some((r) => r.channelId === id && ['pending', 'applying', 'review'].includes(r.status));
}

function snapshot(c, ctx, channel, parent, except) {
  const { a, w } = ctx;
  c.protect(w, a, channel);
  if (Object.values(a.rooms).includes(channel.id) || Object.values(a.panels).some((p) => p?.channelId === channel.id) ||
    a.server?.profiles?.[channel.id] || channel.id === a.welcome?.channelId || channel.id === a.reminders?.channelId || channel.id === a.moderation?.log?.channelId) throw blockedRoom();
  if (conflicts(a, channel.id, except)) throw leaseError();
  const entries = acl(channel);
  const before = entries.find((r) => r.type === 0 && r.id === c.guildId) ?? null;
  if (entries.some((r) => !(r.type === 0 && r.id === c.guildId) && (BigInt(r.allow) & mask) &&
    !(r.type === 1 && r.id === c.botId))) {
    throw new AppError('ROOM_LOCK_OVERRIDE', 'فيه رول أو عضو عنده سماح كتابة صريح في الروم. القفل مش هيشيل صلاحياته؛ راجع الأذونات الأول.', 409);
  }
  const after = { id: c.guildId, type: 0, allow: String(BigInt(before?.allow ?? 0) & ~mask), deny: String(BigInt(before?.deny ?? 0) | mask) };
  const locked = { ...channel, permission_overwrites: [...entries.filter((r) => r !== before), after] };
  c.botNeeds(w, undefined, P.ViewAuditLog);
  checkAclWrite(c, w, channel, entries, acl(locked), P.ViewChannel | P.ManageRoles);
  c.botNeeds(w, locked, P.ViewChannel, ...FLAGS);
  return { before, after, beforeStamp: stamp(channel), afterStamp: stamp(locked), parentId: parent?.id ?? null, parentStamp: parent ? stamp(parent) : null };
}

export function roomLockActions(c, scopeTarget) {
  const offers = new Map();
  const observe = async (i, id) => {
    const ctx = await scopeTarget(c, i, id, 'moderation', FLAGS);
    if (ctx.member.pending || (!ctx.owner && !moderationRole(c, ctx.w, ctx.a))) throw denied();
    return ctx;
  };
  async function livePlan(ctx, id, except) {
    const parent = parentOf(ctx.w, ctx.channel);
    const [ch, freshParent] = await Promise.all([c.api.getChannel(id), parent && c.api.getChannel(parent.id)]);
    if (ch.id !== id || ch.guild_id !== c.guildId || ch.type !== C.GuildText || (ch.parent_id ?? null) !== (parent?.id ?? null) ||
      (freshParent && (freshParent.id !== parent.id || freshParent.guild_id !== c.guildId || freshParent.type !== C.GuildCategory))) throw stale();
    c.authorize(ctx.w, ctx.a, { by: ctx.by, member: ctx.member, team: 'moderation', channel: ch, flags: FLAGS });
    return snapshot(c, ctx, ch, freshParent, except);
  }
  return {
    async lock(i, { channel, minutes }) {
      within(minutes, 1, 120);
      const id = idOf(channel?.id ?? i.channelId);
      const ctx = await observe(i, id);
      const plan = snapshot(c, ctx, ctx.channel, parentOf(ctx.w, ctx.channel));
      if (equal(plan.before, plan.after)) return ['الروم مقفول بالفعل بالأذونات دي. مش هنغيّرها أو نحدد لها ميعاد فك.'];
      const now = c.now();
      for (const [key, offer] of offers) if (offer.expires <= now || offer.by === ctx.by) offers.delete(key);
      if (offers.size >= 32) throw new AppError('ADMIN_BUSY', 'فيه معاينات كتير شغّالة. جرّب بعد لحظة.', 429);
      const key = idOf(i.id);
      offers.set(key, { id, minutes, by: ctx.by, sourceId: i.channelId, version: ctx.a.version, plan, expires: now + 3 * MINUTE });
      return { ...card('معاينة قفل الروم', `${roomRef(id)}: الكتابة جوّه الروم هتتقفل لـ@everyone لمدة ${minutes} دقيقة من التأكيد. الرؤية والرسائل الموجودة والثريدات المفتوحة مش هتتغيّر.\n` +
        'الاسترجاع هيتم فقط لو الأذونات وسجل Discord أكدوا إن مفيش تعديل أحدث. Administrator بيتجاوز المنع.'),
        components: [row(button(`bx:x:lock:${key}`, 'أكد القفل المؤقت', 4))] };
    },
    confirmLock(i, key) {
      const by = c.assertGuild(i);
      const offer = offers.get(key);
      if (!offer || offer.by !== by || offer.sourceId !== i.channelId || offer.expires <= c.now()) throw stale();
      offers.delete(key);
      const id = offer.id;
      return c.serial(`room:${id}`, async () => {
        const ctx = await observe(i, id);
        if (ctx.a.version !== offer.version || offer.expires <= c.now()) throw stale();
        const plan = await livePlan(ctx, id);
        if (!equal(plan, offer.plan)) throw stale();
        const at = c.now();
        const record = { ...plan, kind: 'lock', team: 'moderation', key: lockKey(id), channelId: id, by, at,
          dueAt: at + offer.minutes * MINUTE, applyId: key, tries: 0 };
        await c.edit((a) => {
          if (conflicts(a, id)) throw leaseError();
          limits(a.leases, 60);
          a.leases[record.key] = record;
          audit(a, 'moderation', 'lock_reserved', by, id, at);
        }, ctx);
        let attempting = false;
        try {
          const fresh = await observe(i, id);
          if (fresh.a.version !== offer.version || fresh.a.leases[record.key]?.applyId !== key ||
            !equal(await livePlan(fresh, id, key), plan) || offer.expires <= c.now() || record.dueAt <= c.now()) throw stale();
          const current = adminOf(await c.read());
          if (current.version !== ctx.a.version || !current.enabled || current.leases[record.key]?.applyId !== key) throw stale();
          const { id: everyone, ...overwrite } = plan.after;
          attempting = true;
          await c.api.putOverwrite(id, everyone, overwrite, { reason: lockReason(key) });
        } catch (error) {
          if (!attempting || rejectedWrite(error)) await c.edit((a) => {
            if (a.leases[record.key]?.applyId === key) delete a.leases[record.key];
          });
          else throw new AppError('ROOM_LOCK_UNCONFIRMED', 'نتيجة القفل مش مؤكدة. راجع الروم و /room leases قبل أي محاولة تانية.', 409);
          throw error;
        }
        return [`${roomRef(id)} اتقفل مؤقتًا لحد ${timestamp(record.dueAt)}. راجع /room leases لمتابعة فك القفل.`];
      });
    },
  };
}

async function untouched(c, record) {
  // Discord's `after` cursor returns entries oldest first. The padding is for clock skew only.
  let after = auditCursorAt(record.at - 10_000);
  const edits = [];
  for (let page = 0; page < 3; page += 1) {
    const { audit_log_entries: entries } = await c.api.getRoomAudits(c.guildId, String(after));
    if (!Array.isArray(entries) || entries.length > 100) throw stale();
    for (const entry of entries) {
      const id = BigInt(idOf(entry.id));
      if (id <= after) throw stale();
      after = id;
      if (editingEvents.includes(entry.action_type) && (entry.target_id === record.channelId ||
        (record.parentId && entry.target_id === record.parentId))) edits.push(entry);
    }
    if (entries.length < 100) {
      const ours = edits.filter((e) => e.target_id === record.channelId && e.user_id === c.botId && e.reason === lockReason(record.applyId) &&
        e.options?.id === c.guildId && String(e.options?.type) === '0' && e.action_type === (record.before ? A.ChannelOverwriteUpdate : A.ChannelOverwriteCreate));
      if (ours.length !== 1) break;
      const applied = BigInt(ours[0].id);
      const reserved = auditCursorAt(record.at);
      return !edits.some((entry) => entry.id !== ours[0].id && (BigInt(entry.id) > applied || BigInt(entry.id) >= reserved));
    }
  }
  throw new AppError('ROOM_LOCK_AUDIT', 'سجل Discord مش كفاية عشان نأكد استرجاع الأذونات.', 409);
}

export async function restoreLock(c, w, ch, record) {
  const restoreStatus = (lease) => {
    if (lease?.applyId !== record.applyId || lease.failed || lease.dueAt > c.now()) return 'defer';
    // If a worker died with a restore request in flight, don't send the old overwrite again.
    if (lease.restoringAt) return c.now() - lease.restoringAt >= 2 * MINUTE ? 'manual_review' : 'defer';
    return undefined;
  };
  const prior = restoreStatus(adminOf(await c.read()).leases[record.key]);
  if (prior) return prior;
  const parent = parentOf(w, ch);
  const matches = (target, category) => target.guild_id === c.guildId && stamp(target) === record.afterStamp &&
    (category ? category.guild_id === c.guildId && stamp(category) === record.parentStamp : record.parentStamp === null);
  if (!matches(ch, parent)) return 'manual_review';
  c.botNeeds(w, undefined, P.ViewAuditLog);
  if (!await untouched(c, record)) return 'manual_review';
  const claim = await c.edit((a) => {
    const lease = a.leases[record.key];
    const outcome = restoreStatus(lease);
    if (outcome) return outcome;
    lease.restoringAt = c.now();
  });
  if (claim) return claim;
  let submitted = false;
  try {
    const [fresh, freshParent] = await Promise.all([c.api.getChannel(ch.id), parent && c.api.getChannel(parent.id)]);
    if (!matches(fresh, freshParent)) return 'manual_review';
    c.botNeeds(w, fresh, P.ViewChannel, ...FLAGS);
    const options = { reason: lockRestoreReason(record.applyId) };
    submitted = true;
    if (record.before) {
      const { id, ...overwrite } = record.before;
      await c.api.putOverwrite(ch.id, id, overwrite, options);
    } else await c.api.deleteOverwrite(ch.id, c.guildId, options);
    return 'restored';
  } catch (error) {
    if (submitted && !rejectedWrite(error)) return 'manual_review';
    await c.edit((a) => {
      const lease = a.leases[record.key];
      if (lease?.applyId === record.applyId) delete lease.restoringAt;
    });
    throw error;
  }
}
