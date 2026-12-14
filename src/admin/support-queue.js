import { timestamp } from '../community/ui.js';
import { AppError } from '../lib/errors.js';
import { adminOf, audit, expectVersion, fixedChoice, memberRef, paginate, within } from './core.js';
import { priorityIndex, priorityLabels, priorityOf } from './records.js';

const VIEWS = { all: 'كل التذاكر المتاحة', mine: 'تذاكري', unassigned: 'غير المستلمة', urgent: 'العاجلة',
  waiting: 'مستنية أول رد', overdue: 'متأخرة عن هدف أول رد', followup: 'مواعيد المتابعة', waiting_member: 'مستنية رد العضو' };
export const SUPPORT_FOCUS_VIEWS = Object.keys(VIEWS);
export const TICKET_CATEGORIES = { none: 'من غير تصنيف', account: 'حساب وربط', playback: 'تشغيل الحلقات', billing: 'اشتراك ودفع',
  server: 'ديسكورد', safety: 'بلاغ أو أمان', other: 'أخرى' };
export const TICKET_WAITING = { team: 'الدور على الدعم', member: 'مستنية العضو' };
export const MAX_SUPPORT_HOURS = 168;
export const HOUR = 3_600_000;
const DEFAULT_SLA = { normalHours: 24, urgentHours: 24 };
export const supportSla = (a) => a.supportSla ?? DEFAULT_SLA;
export const ticketSince = (r) => r.reopenedAt ?? r.openedAt ?? r.at;

// Keep the lifetime firstReplyAt used by the website contract separate from this opening's first reply.
export function firstReplyThisOpening(r) {
  if (r.reopenedAt == null || r.firstReplyAt == null) return r.firstReplyAt ?? null;
  if (Object.hasOwn(r, 'cycleFirstReplyAt')) return r.cycleFirstReplyAt;
  // Older records could contain a reply after reopening but only kept the original timestamp.
  return r.firstReplyAt > r.reopenedAt ? r.firstReplyAt : undefined;
}
export function recordFirstReply(r, at) {
  if (r.reopenedAt != null) r.cycleFirstReplyAt ??= firstReplyThisOpening(r) ?? at;
  r.firstReplyAt ??= at;
}

const targetHours = (r, sla) => priorityOf(r) === 'urgent' ? sla.urgentHours : sla.normalHours;
export const waitingTooLong = (r, now, sla = DEFAULT_SLA) => firstReplyThisOpening(r) === null && ticketSince(r) + targetHours(r, sla) * HOUR <= now;
export const ticketUrgency = (l, r) => priorityIndex(r) - priorityIndex(l) || ticketSince(l) - ticketSince(r) || l.id.localeCompare(r.id);
export const ticketCategory = (r) => r.triage?.category ?? 'none';
export const ticketWaiting = (r) => r.triage?.waiting ?? 'team';
export const followupAt = (r) => r.triage?.followupAt ?? null;
export const ticketTriageLine = (r) => `التصنيف: ${TICKET_CATEGORIES[ticketCategory(r)]} · ${TICKET_WAITING[ticketWaiting(r)]}` +
  (followupAt(r) != null ? ` · متابعة ${timestamp(followupAt(r))}` : ' · من غير موعد متابعة');

export function focusLines(tickets, by, now, { view, page, category }, sla = DEFAULT_SLA) {
  const selected = fixedChoice(SUPPORT_FOCUS_VIEWS, view ?? 'all');
  if (category != null) fixedChoice(Object.keys(TICKET_CATEGORIES), category);
  const checks = { all: () => true, mine: (r) => r.assignee === by, unassigned: (r) => !r.assignee,
    urgent: (r) => priorityOf(r) === 'urgent', waiting: (r) => firstReplyThisOpening(r) === null,
    overdue: (r) => waitingTooLong(r, now, sla), followup: (r) => followupAt(r) != null, waiting_member: (r) => ticketWaiting(r) === 'member' };
  const list = tickets.filter((r) => checks[selected](r) && (category == null || ticketCategory(r) === category))
    .sort((l, r) => (selected === 'followup' ? followupAt(l) - followupAt(r) : 0) || ticketUrgency(l, r));
  const { items, number, pages } = paginate(list, page, 8);
  return [`🎯 تركيز الدعم · ${VIEWS[selected]}${category != null ? ` · ${TICKET_CATEGORIES[category]}` : ''} · ${list.length} تذكرة · ${number}/${pages}`,
    ...items.map((r) => {
      const hours = targetHours(r, sla);
      const first = firstReplyThisOpening(r);
      const wait = first === undefined ? ' · أول رد بعد الفتح مش معروف في السجل القديم' : first !== null ? '' :
        waitingTooLong(r, now, sla) ? ` · ⚠ ${hours === 24 ? 'يوم' : `${hours} ساعة`} أو أكتر من غير رد مسجّل` : ' · مستنية أول رد مسجّل';
      const due = followupAt(r);
      return `• \`${r.id}\` · ${priorityLabels[priorityOf(r)]} · ${r.assignee ? memberRef(r.assignee) : 'غير مستلمة'} · آخر فتح ${timestamp(ticketSince(r), 'R')}` + wait +
        (ticketCategory(r) === 'none' ? '' : ` · ${TICKET_CATEGORIES[ticketCategory(r)]}`) +
        (ticketWaiting(r) === 'member' ? ' · مستنية العضو' : '') + (due == null ? '' : ` · متابعة ${due <= now ? 'متأخرة من' : 'قبل'} ${timestamp(due, 'R')}`);
    }),
    ...(!items.length ? ['مفيش تذاكر متاحة في الفلتر ده.'] : []),
    `${selected === 'followup' ? 'الأقرب لموعد المتابعة أولًا.' : 'الأولوية ثم الأقدم.'} التفاصيل: \`/staff detail team:support id:…\`. الردود العادية في الشات مش محسوبة.`];
}

export function configureSupportSla(c) {
  return async (i, { normal_hours, urgent_hours } = {}) => {
    const by = await c.owner(i);
    const a = adminOf(await c.read());
    const prior = supportSla(a);
    if (normal_hours == null && urgent_hours == null) return ['⏱️ هدف أول رد للدعم (SLA)',
      `عادي: ${prior.normalHours} ساعة · عاجل: ${prior.urgentHours} ساعة.`,
      'الوقت من فتح أو إعادة فتح التذكرة. ده هدف داخلي للمتابعة؛ مفيش تنبيه أو عقوبة تلقائية.'];
    const normalHours = within(normal_hours ?? prior.normalHours, 1, MAX_SUPPORT_HOURS);
    const urgentHours = within(urgent_hours ?? prior.urgentHours, 1, MAX_SUPPORT_HOURS);
    if (urgentHours > normalHours) throw new AppError('SUPPORT_SLA_RANGE', 'وقت العاجل لازم يبقى أقل من أو يساوي وقت العادي. ظبّط الاتنين مع بعض لو محتاج.');
    await c.edit((current) => {
      expectVersion(current, a.version);
      if (prior.normalHours === normalHours && prior.urgentHours === urgentHours) return;
      current.supportSla = { normalHours, urgentHours };
      current.version += 1;
      audit(current, 'ops', 'support_sla_configured', by, 'support_sla', c.now());
    });
    return [`اتضبط هدف أول رد: ${normalHours} ساعة للعادي و${urgentHours} ساعة للعاجل.`,
      'الطابور المحدث: `/staff focus view:overdue`. الأهداف من غير رسائل أو إجراءات تلقائية.'];
  };
}
