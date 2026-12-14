import { DAY } from '../community/time.js';
import { button, row, timestamp } from '../community/ui.js';
import { adminOf, card, fixedChoice } from './core.js';
import { activeCaseFollowup, casesOf, needsCaseReview } from './moderation.js';
import { panelControl, privatePanels } from './private-panels.js';
import { hasOpenTicket, priorityOf } from './records.js';
import { firstReplyThisOpening, followupAt, supportSla, ticketSince, ticketUrgency, waitingTooLong } from './support-queue.js';

const TABS = { overview: 'الموجز', support: 'الدعم', moderation: 'الإشراف', operations: 'التشغيل' };
const ticketId = (r) => `\`${r.id}\``;
const on = (enabled) => enabled ? 'شغّال' : 'متوقف';

function dashboardLines(a, tab, now) {
  const requests = Object.values(a.requests);
  const backlog = requests.filter(hasOpenTicket);
  const tickets = backlog.filter((r) => r.openedAt && !r.closedAt).sort(ticketUrgency);
  const urgent = tickets.filter((r) => priorityOf(r) === 'urgent');
  const sla = supportSla(a);
  const unanswered = tickets.filter((r) => firstReplyThisOpening(r) === null);
  const unknownReplies = tickets.filter((r) => firstReplyThisOpening(r) === undefined).length;
  const old = unanswered.filter((r) => waitingTooLong(r, now, sla));
  const ticketFollowups = tickets.filter((r) => followupAt(r) != null);
  const lateTickets = ticketFollowups.filter((r) => followupAt(r) <= now);
  const reports = requests.filter((r) => r.kind === 'message_report' && !r.closedAt);
  const cases = Object.values(casesOf(a));
  const review = cases.filter(needsCaseReview).sort((l, r) => l.at - r.at);
  const followups = cases.filter(activeCaseFollowup);
  const late = followups.filter((r) => r.followup.dueAt <= now).sort((l, r) => l.followup.dueAt - r.followup.dueAt);
  const leases = Object.values(a.leases);
  const failed = leases.filter((r) => r.failed);
  const permits = Object.values(a.proposals);
  const announcements = Object.values(a.announcements);
  const incidents = Object.values(a.incidents).filter((r) => r.status !== 'resolved');
  if (tab === 'support') return [
    `**التذاكر المفتوحة:** ${tickets.length} · من غير مسؤول: ${tickets.filter((r) => !r.assignee).length} · قيد الفتح/إعادة الفتح: ${backlog.length - tickets.length}.`,
    `**عاجلة:** ${urgent.length} · **مستنية أول رد مسجّل:** ${unanswered.length} (${old.length} ${sla.normalHours === 24 && sla.urgentHours === 24 ? 'بقالها يوم أو أكتر' : 'عدّت هدف أول رد'}).`,
    `**هدف الرد (عادي / عاجل):** ${sla.normalHours} / ${sla.urgentHours} ساعة · **مواعيد متابعة:** ${ticketFollowups.length} · متأخرة: ${lateTickets.length}.`,
    ...(unknownReplies ? [`**أول رد بعد الفتح مش معروف في السجل القديم:** ${unknownReplies} تذكرة.`] : []),
    ...(urgent.length ? [`أول العاجلة: ${urgent.slice(0, 5).map(ticketId).join('، ')}.`] : []),
    `**بلاغات رسالة مفتوحة:** ${reports.length}.`,
    'اللي عدى هدف أول رد: `/staff focus view:overdue`؛ والمواعيد: `/staff focus view:followup`. البلاغات في `/staff inbox team:support`.',
  ];
  if (tab === 'moderation') return [
    `**نتائج محتاجة مراجعة المالك:** ${review.length}.`,
    ...(review.length ? [`أقدم حالة محتاجة مراجعة: ${ticketId(review[0])} · ${timestamp(review[0].at, 'R')}.`] : []),
    `**متابعات مفتوحة:** ${followups.length} · متأخرة: ${late.length} · موعدها خلال ٢٤ ساعة: ${followups.filter((r) => r.followup.dueAt > now && r.followup.dueAt <= now + DAY).length}.`,
    ...(late.length ? [`أقدم موعد متأخر: ${ticketId(late[0])} · ${timestamp(late[0].followup.dueAt, 'R')}.`] : []),
    `**استئنافات تنبيهات مفتوحة:** ${requests.filter((r) => r.kind === 'appeal' && !r.closedAt).length}.`,
    'افتح `/mod desk` لمراجعة القضايا. إكمال المتابعة مش تأكيد لعقوبة غير مؤكدة.',
  ];
  if (tab === 'operations') return [
    `**الأعطال المفتوحة:** ${incidents.length} · **الإعلانات المجدولة:** ${announcements.filter((r) => r.status === 'scheduled').length}.`,
    `**إعدادات رومات مؤقتة:** ${leases.length} · موعد استرجاعها وصل: ${leases.filter((r) => !r.failed && r.dueAt <= now).length} · تعذّر الاسترجاع: ${failed.length}.`,
    `**موافقات وصول منتظرة:** ${permits.filter((r) => r.status === 'pending' && r.until > now).length} · تنفيذ وصول يحتاج مراجعة: ${permits.filter((r) => r.status === 'review' || r.status === 'applying').length}.`,
    '`/room leases` للاسترجاع، `/room pending` لموافقات الوصول، `/admin exposure` لمراجعة الانكشاف، و`/admin health` لفحص الأذونات.',
  ];
  return [
    `أدوات الإدارة: **${on(a.enabled)}** · فتح تذاكر جديدة: **${on(a.enabled && !a.paused.tickets)}**.`,
    `🎫 **الدعم:** ${tickets.length} مفتوحة · ${urgent.length} عاجلة · ${reports.length} بلاغ مفتوح.`,
    `🛡️ **الإشراف:** ${review.length} نتيجة غير محسومة · ${late.length} متابعة متأخرة.`,
    `⚙️ **التشغيل:** ${incidents.length} عطل مفتوح · ${failed.length} استرجاع أذونات محتاج تدخل.`,
    ...(tickets.length ? [`أقدم تذكرة اتفتحت ${timestamp(Math.min(...tickets.map(ticketSince)), 'R')}.`] : []),
    'دي لقطة من سجلات البوت، مش مراقبة live للشات أو فحص أذونات الرومات.',
  ];
}

export function dashboardActions(c) {
  const panels = privatePanels(c, 'dash');
  async function render(i, tab, previous) {
    const by = await c.owner(i);
    const a = adminOf(await c.read());
    const now = c.now();
    const id = panels.put(i, by, { tab }, previous);
    return { ...card(`📊 مركز قيادة BLACK X · ${TABS[tab]}`, [...dashboardLines(a, tab, now), `آخر تحديث: ${timestamp(now)}.`].join('\n')),
      components: [row(...Object.entries(TABS).map(([key, label]) => button(id(key), label, key === tab ? 1 : 2, key === tab)),
        button(id('refresh'), 'تحديث'))] };
  }
  return {
    dashboard: (i) => panels.run(i, () => render(i, 'overview')),
    button: (i) => panels.run(i, async () => {
      const [, , id, action] = panelControl(i.customId) ?? [];
      const panel = panels.get(i, id);
      return render(i, action === 'refresh' ? panel.tab : fixedChoice(Object.keys(TABS), action), panel);
    }),
  };
}
