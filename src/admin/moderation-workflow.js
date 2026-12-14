import { timestamp } from '../community/ui.js';
import { hasPermission } from '../discord/permissions.js';
import { AppError } from '../lib/errors.js';
import { audit, denied, guildMember, idOf, memberRef, paginate, requestAt, stale, TEXT_ROOMS, within } from './core.js';
import { activeCaseFollowup, casesOf, checkModerationAccess, currentModerationCases, moderationCaseTitle, moderationSession, needsCaseReview } from './moderation.js';

export const MAX_CASE_NOTE = 200;
export const MAX_FOLLOWUP_HOURS = 168;
const NOTE_LIMIT = 8;
const FOLLOWUP_LIMIT = 60;
const HOUR = 3_600_000;
export const canManageFollowup = (s, r) => s.owner || r.followup?.assignee === s.by;
const sameFollowup = (l, r) => l.followup?.id === r.followup?.id && l.followup?.doneAt === r.followup?.doneAt;

function assigneeError() {
  return new AppError('MOD_FOLLOWUP_ASSIGNEE', 'اختار مشرف مخوّل حاليًا بقراءة القضايا في واحد من رومات الإشراف.', 403);
}

async function checkAssignee(c, s, assignee) {
  const member = assignee === s.by ? s.member : await guildMember(c, assignee);
  if (!member || member.user.bot || member.pending) throw assigneeError();
  const { a, w } = s;
  const owner = w.guild.owner_id === assignee && c.config.ownerId === assignee;
  const rooms = owner ? [s.channel] : w.channels.filter((ch) => a.teams.moderation?.rooms.includes(ch.id) &&
    (!ch.guild_id || ch.guild_id === c.guildId) && TEXT_ROOMS.includes(ch.type));
  if (!rooms.some((channel) => {
    try {
      const access = c.authorize(w, a, { by: assignee, member, team: 'moderation', channel });
      checkModerationAccess(c, { ...access, w, a, channel, by: assignee, member });
      return true;
    } catch (error) {
      if (error instanceof AppError) return false;
      throw error;
    }
  })) throw assigneeError();
}

export function privateCase(cases, id, by) {
  const r = requestAt(cases, id);
  if (r.subject === by) throw denied();
  return r;
}

export function saveCaseNote(c, s, id, interactionId, note) {
  const text = c.text(note, MAX_CASE_NOTE);
  const receipt = idOf(interactionId);
  return c.edit((a) => {
    const r = privateCase(casesOf(a), id, s.by);
    const notes = r.notes ??= [];
    if (!notes.some((n) => n.id === receipt)) {
      if (notes.length >= NOTE_LIMIT) throw new AppError('MOD_NOTE_LIMIT', `القضية وصلت للحد الأقصى: ${NOTE_LIMIT} ملاحظات.`, 409);
      const at = c.now();
      notes.push({ id: receipt, by: s.by, at, text });
      audit(a, 'moderation', 'case_note_added', s.by, r.id, at);
    }
    return r;
  }, s);
}

export function completeFollowup(c, s, id, followupId) {
  if (!followupId) throw new AppError('MOD_FOLLOWUP_MISSING', 'مفيش متابعة مسجلة للقضية دي.', 404);
  return c.edit((a) => {
    const r = privateCase(casesOf(a), id, s.by);
    if (r.followup?.id !== followupId) throw stale();
    if (!canManageFollowup(s, r)) throw denied();
    if (activeCaseFollowup(r)) {
      const at = c.now();
      Object.assign(r.followup, { doneAt: at, doneBy: s.by });
      audit(a, 'moderation', 'case_followup_done', s.by, id, at);
    }
    return r;
  }, s);
}

export const caseQueueOrder = (l, r) => Number(needsCaseReview(r)) - Number(needsCaseReview(l)) ||
  (activeCaseFollowup(l) ? l.followup.dueAt : l.at) - (activeCaseFollowup(r) ? r.followup.dueAt : r.at) || l.id.localeCompare(r.id);
export const needsFollowup = (r) => activeCaseFollowup(r) || needsCaseReview(r);
export const inMyQueue = (r, by) => needsFollowup(r) && (activeCaseFollowup(r) ? r.followup.assignee : r.by) === by;

export function moderationWorkflow(c) {
  return {
    async note(i, { id, note }) {
      const s = await moderationSession(c, i, { write: true });
      await saveCaseNote(c, s, id, i.id, note);
      return [`الملاحظة الداخلية محفوظة في \`/mod case id:${id}\`. مش هتظهر للعضو أو في روم السجل.`];
    },
    async followup(i, { id, user, hours }) {
      const s = await moderationSession(c, i, { write: true });
      const r = privateCase(casesOf(s.a), id, s.by);
      const assignee = user ? idOf(user.id) : s.by;
      const duration = hours ?? 24;
      within(duration, 1, MAX_FOLLOWUP_HOURS);
      const receipt = idOf(i.id);
      if (r.followup?.id !== receipt) {
        if (activeCaseFollowup(r) && !canManageFollowup(s, r)) throw denied();
        if (assignee === r.subject) throw assigneeError();
        await checkAssignee(c, s, assignee);
      }
      const followup = await c.edit((a) => {
        const current = privateCase(casesOf(a), id, s.by);
        if (current.followup?.id === receipt) return current.followup;
        if (!sameFollowup(r, current)) throw stale();
        if (!activeCaseFollowup(current) && Object.values(casesOf(a)).filter(activeCaseFollowup).length >= FOLLOWUP_LIMIT) {
          throw new AppError('MOD_FOLLOWUP_LIMIT', 'طابور المتابعة ممتلئ. خلّص متابعة قديمة قبل إضافة واحدة جديدة.', 409);
        }
        const at = c.now();
        current.followup = { id: receipt, assignee, by: s.by, at, dueAt: at + duration * HOUR };
        audit(a, 'moderation', 'case_followup_assigned', s.by, id, at);
        return current.followup;
      }, s);
      if (followup.doneAt) return ['المتابعة دي اتقفلت بالفعل.'];
      return [`المتابعة للقضية \`${id}\` مع ${memberRef(followup.assignee)} قبل ${timestamp(followup.dueAt)}. مفيش تنبيه أو عقوبة تلقائية.`];
    },
    async done(i, { id }) {
      const s = await moderationSession(c, i, { write: true });
      const before = privateCase(casesOf(s.a), id, s.by);
      const current = await completeFollowup(c, s, id, before.followup?.id);
      return ['اتقفلت المتابعة الداخلية من غير تعديل على Discord.',
        ...(needsCaseReview(current) ? ['نتيجة الإجراء لسه محتاجة مراجعة المالك؛ إغلاق المتابعة مش تأكيد للعقوبة ولا تصريح بإعادتها.'] : [])];
    },
    async queue(i, { mine, page } = {}) {
      const s = await moderationSession(c, i);
      const cases = await currentModerationCases(c, s);
      const now = c.now();
      const rows = Object.values(cases).filter((r) => r.subject !== s.by && (mine ? inMyQueue(r, s.by) : needsFollowup(r))).sort(caseQueueOrder);
      const { items, number, pages } = paginate(rows, page);
      return [`📋 ${mine ? 'متابعاتي في الإشراف' : 'طابور الإشراف الخاص'} · ${rows.length} قضية · ${number}/${pages}`,
        ...(items.length ? items.map((r) => `• ${moderationCaseTitle(r)}${needsCaseReview(r) ? ' · مراجعة المالك' : ''}${activeCaseFollowup(r) ?
          ` · ${memberRef(r.followup.assignee)} · ${r.followup.dueAt <= now ? 'متأخرة من' : 'قبل'} ${timestamp(r.followup.dueAt)}` : ''}`) : ['مفيش قضايا محتاجة متابعة.']),
        'للتفاصيل والملاحظات استخدم `/mod case id:…`.'];
    },
    async member(i, { user }) {
      const s = await moderationSession(c, i);
      const subject = idOf(user?.id);
      const member = await guildMember(c, subject);
      const rows = Object.values(await currentModerationCases(c, s)).filter((r) => r.subject === subject).sort((l, r) => r.at - l.at);
      const until = member?.communication_disabled_until;
      const date = typeof until === 'string' ? Date.parse(until) : NaN;
      const native = !member ? 'العضو مش موجود دلوقتي في السيرفر.' : [
        member.pending ? 'العضو لسه ما كمّلش الدخول.' : 'العضو موجود في السيرفر.',
        until == null ? 'مفيش كتم نشط حاليًا.' : !Number.isFinite(date) ? 'حالة الكتم مش مؤكدة من رد Discord.' :
          date > c.now() ? `عليه كتم Discord لحد ${timestamp(date)}.` : 'مفيش كتم نشط حاليًا.',
      ].join(' ');
      return [`🔎 حالة ${memberRef(subject)} · قراءة فقط`, `Discord حاليًا: ${native}`,
        `سجل البوت: ${rows.length} إجراء محفوظ${rows.some(needsCaseReview) ? ' · فيه نتيجة تحتاج مراجعة المالك' : ''}.`,
        ...rows.slice(0, 5).map((r) => `• ${moderationCaseTitle(r)} · ${timestamp(r.at)}`),
        'الحالة الحالية جاية من Discord، مش من سجل البوت. للتفاصيل استخدم `/mod case id:…`.'];
    },
  };
}
