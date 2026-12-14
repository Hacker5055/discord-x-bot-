import { AppError, errorFields } from '../lib/errors.js';
import { assistantActions } from './assistant.js';
import { calendarActions } from './calendar.js';
import { configActions } from './config.js';
import { adminOf, createAdminCore, stale } from './core.js';
import { catalogStatus } from './catalog-status.js';
import { dashboardActions } from './dashboard.js';
import { exposureReview } from './exposure.js';
import { automodMonitor, voiceRooms } from './gateway.js';
import { memberModerationActions } from './moderation.js';
import { moderationDesk } from './moderation-desk.js';
import { moderationLogActions } from './moderation-log.js';
import { moderationWorkflow } from './moderation-workflow.js';
import { overviewActions } from './overview.js';
import { ownerTools } from './owner-tools.js';
import { deskNoteForm, deskNoteSubmit, panelControl } from './private-panels.js';
import { discussionActions, guideActions } from './portal.js';
import { deliverAnnouncements, incidentActions, publicationActions } from './publication.js';
import { reminderActions } from './reminders.js';
import { reportActions } from './reports.js';
import { contentActions, ideaActions, moderationActions, ownRequests } from './requests.js';
import { diagnosticActions, restoreLeases, roomActions } from './safety.js';
import { knowledgeActions, staffActions } from './staff.js';
import { rulesActions } from './rules.js';
import { settingsActions, settingsForm, settingsSubmit } from './settings.js';
import { serverActions } from './server.js';
import { shiftActions } from './shifts.js';
import { configureSupportSla } from './support-queue.js';
import { ticketActions } from './tickets.js';
import { ticketRoomControl } from './ticket-room-ui.js';
import { trainingActions } from './training.js';
import { welcomeActions } from './welcome.js';

const KICK_BUTTON = /^bx:x:kick:([0-9]{17,20})$/;
const CASE_BUTTON = /^bx:x:case:(claim|reply|close|refresh):([0-9]{17,20})$/;
const COMPLAINT_MODAL = /^bx:x:complaint:([0-9]{17,20})$/;
const opensStaffForm = (customId) => /^(reply|close)$/.test(CASE_BUTTON.exec(customId)?.[1] ?? '');
export const opensAdminForm = (customId) => customId === 'bx:x:complaint:open' || settingsForm(customId) || deskNoteForm(customId) || opensStaffForm(customId);
export const submitsAdminForm = (customId) => COMPLAINT_MODAL.test(customId) || settingsSubmit(customId) || Boolean(deskNoteSubmit(customId)) || opensStaffForm(customId);

export const adminUnavailable = () => new AppError('ADMIN_DISABLED', 'أدوات الإدارة مش جاهزة للتشغيل دلوقتي.', 503);

export function createAdministration(dependencies) {
  const c = createAdminCore(dependencies);
  const ticket = ticketActions(c);
  const guide = guideActions(c);
  const rules = rulesActions(c);
  const server = serverActions(c, { ticket, rules });
  const voice = voiceRooms(c);
  const auto = automodMonitor(c);
  const report = catalogStatus(c);
  const training = trainingActions(c);
  const memberModeration = memberModerationActions(c);
  const overview = overviewActions(c);
  const modLog = moderationLogActions(c);
  const dash = dashboardActions(c);
  const desk = moderationDesk(c);
  const reminders = reminderActions(c);
  const reports = reportActions(c);
  const assistant = assistantActions(c, { fetchImpl: dependencies.aiFetch });
  const room = roomActions(c);
  const config = { ...configActions(c), ...ownerTools(c), dashboard: dash.dashboard, health: overview.health, moderation: memberModeration.enable,
    moderation_policy: memberModeration.policy, moderation_review: memberModeration.review, moderation_log: modLog.configure,
    reminders: reminders.configure, message_reports: reports.configure, ai: assistant.configure,
    support_sla: configureSupportSla(c), exposure: exposureReview(c) };
  const settings = settingsActions(c, config);
  let running;
  async function maintain(guild) {
    if (!c.store) return;
    const snapshot = adminOf(await c.read());
    // A failure in an independent task must not prevent the next lease/maintenance run.
    for (const [task, execute] of [
      ['restore', () => restoreLeases(c, snapshot)], ['reminders', () => reminders.tick(snapshot)],
      ['announcements', () => deliverAnnouncements(c, snapshot)], ['voice', () => voice.cleanup(guild, snapshot)],
      ['automod', () => auto.flush(snapshot)], ['complaints', () => ticket.complaints.tick(snapshot)], ['moderation_log', () => modLog.tick(snapshot)],
    ]) {
      try { await execute(); }
      catch (error) { c.log.warn('admin_maintenance_failed', { task, ...errorFields(error) }); }
    }
  }
  return {
    core: c,
    config: { ...config, panel: settings.panel }, reports, assistant,
    overview, memberModeration, ticket: { ...ticket, alerts: ticket.complaints.status }, guide, rules, server, welcome: welcomeActions(c),
    staff: { ...staffActions(c, ticket, reports), ...shiftActions(c), focus: ticket.focus, practice: training.practice, resolve_report: reports.resolve }, kb: knowledgeActions(c),
    mod: { ...moderationActions(c), ...moderationWorkflow(c), desk: desk.desk, cases: memberModeration.cases, case: memberModeration.detail },
    content: contentActions(c), idea: ideaActions(c), diagnostics: diagnosticActions(c),
    room, discussion: discussionActions(c), calendar: calendarActions(c), incident: incidentActions(c),
    publication: publicationActions(c), my: { view: ownRequests(c) }, auto, voice, report,
    form(i) {
      if (deskNoteForm(i.customId)) return desk.form(i);
      if (settingsForm(i.customId)) return settings.form(i);
      if (i.customId === 'bx:x:complaint:open') return ticket.complaintForm(i);
      const control = opensStaffForm(i.customId) && CASE_BUTTON.exec(i.customId);
      if (!control) throw stale();
      return ticket.staffForm(i, control[1], control[2]);
    },
    async modal(i) {
      if (deskNoteSubmit(i.customId)) return desk.save(i);
      if (settingsSubmit(i.customId)) return settings.save(i);
      const match = COMPLAINT_MODAL.exec(i.customId);
      if (match) return ticket.complain(i, match[1], i.fields.getTextInputValue('details'));
      const control = opensStaffForm(i.customId) && CASE_BUTTON.exec(i.customId);
      if (!control) throw stale();
      const [, action, id] = control;
      const field = action === 'close' ? 'reason' : 'body';
      return ticket[action](i, { id, [field]: i.fields.getTextInputValue(field) });
    },
    async button(i) {
      const [, kind, panelId, step] = panelControl(i.customId) ?? [];
      if (kind === 'troom') return ticket.confirmRoomControl(i, panelId, step);
      const roomControl = ticketRoomControl(i.customId);
      if (roomControl) return ticket.previewRoomControl(i, roomControl[1], roomControl[2], roomControl[3]);
      if (kind === 'dash') return dash.button(i);
      if (kind === 'desk') return desk.button(i);
      if (i.customId.startsWith('bx:x:prefs:')) return settings.tab(i);
      const lock = /^bx:x:lock:([0-9]{17,20})$/.exec(i.customId);
      if (lock) return room.confirmLock(i, lock[1]);
      const approve = /^bx:x:server:([0-9]{17,20})$/.exec(i.customId);
      if (approve) return server.confirm(i, approve[1]);
      const kick = KICK_BUTTON.exec(i.customId);
      if (kick) return memberModeration.confirmKick(i, kick[1]);
      const control = CASE_BUTTON.exec(i.customId);
      if (control?.[1] === 'claim') return ticket.claim(i, { id: control[2] });
      if (control?.[1] === 'refresh') return ticket.refresh(i, { id: control[2] });
      if (i.customId.startsWith('bx:x:train:')) return training.button(i);
      const match = /^bx:x:(ticket|interest):([a-z]+)$/.exec(i.customId);
      if (!match) throw stale();
      return match[1] === 'ticket' ? ticket.fromCard(i, match[2]) : guide.interest(i, match[2]);
    },
    tick(guild) {
      running ??= maintain(guild).finally(() => { running = undefined; });
      return running;
    },
  };
}
