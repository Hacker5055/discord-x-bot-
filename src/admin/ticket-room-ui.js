import { button, row } from '../community/ui.js';
import { card, roomRef } from './core.js';

const CONTROL = /^bx:x:ticketroom:(lock|archive|reopen):([0-9]{17,20}):([0-9]{17,20})$/;
export const ticketRoomControl = (id) => CONTROL.exec(id);
export const ticketCycle = (r) => r.roomCycleId ?? r.id;
export const roomControlId = (r, action) => `bx:x:ticketroom:${action}:${r.id}:${ticketCycle(r)}`;

export function ticketRoomButtons(r) {
  if (r.reopenPending) return [];
  if (r.closedAt) return [row(button(roomControlId(r, 'reopen'), 'افتح الروم تاني', 1))];
  return [row(button(roomControlId(r, 'lock'), 'اقفل الكتابة'), button(roomControlId(r, 'archive'), 'اقفل وأرشف الروم', 4))];
}

const previews = {
  lock: ['قفل كتابة التذكرة', 'صاحب التذكرة يفضل يقدر يقرأ، لكن إرسال الرسائل في الروم الرئيسي هيتقفل له.'],
  archive: ['قفل وأرشفة روم التذكرة', 'الروم هيختفي عن صاحب التذكرة العادي. الدعم المخوّل يفضل قادر يراجعه.'],
  reopen: ['إعادة فتح روم التذكرة', 'أذونات الرؤية والكتابة هترجع لصاحب التذكرة في نفس الروم بكل رسائله.'],
};

export function ticketRoomPreview(r, action, key, archiveMode) {
  const [title, change] = previews[action];
  const effect = action === 'lock' && archiveMode === 'hidden' ? 'الروم مؤرشف بالفعل. التأكيد هيسجّل القفل من غير ما يرجّع الرؤية.' : change;
  const description = [`التذكرة \`${r.id}\` · ${roomRef(r.channelId)}`, effect,
    ...(action === 'reopen' ? [] : ['في Discord، المالك وAdministrator بيتجاوزوا أذونات الروم.']),
    'مفيش حذف للروم أو الرسائل. التأكيد خاص بحسابك.'].join('\n');
  return { ...card(`🎫 ${title}`, description),
    components: [row(button(key('confirm'), 'تأكيد', action === 'reopen' ? 1 : 4), button(key('cancel'), 'إلغاء'))] };
}
