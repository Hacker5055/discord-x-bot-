import { MessageFlags } from 'discord.js';
import { AppError } from '../lib/errors.js';
import { idOf, stale } from './core.js';

const TTL = 10 * 60_000;
const LIMIT = 48;
const CONTROL = /^bx:x:(dash|desk|troom):([0-9]{17,20}):([a-z0-9_]{1,16})$/;
const NOTE = /^bx:x:desk-note:([0-9]{17,20}):([0-9]{17,20})$/;
export const panelControl = (id) => CONTROL.exec(id);
export const deskNoteForm = (id) => {
  const match = panelControl(id);
  return match?.[1] === 'desk' && match[3] === 'note';
};
export const deskNoteSubmit = (id) => NOTE.exec(id);
export const isPrivatePanelMessage = (i) => i.message?.flags?.has?.(MessageFlags.Ephemeral) === true;

export function privatePanels(c, kind) {
  // Only compact navigation state; always reload records and authorization on interaction.
  const panels = new Map();
  function get(i, id) {
    const by = c.assertGuild(i);
    const panel = panels.get(by);
    const message = i.message;
    const origin = message?.interactionMetadata?.id ?? message?.interaction?.id;
    if (!panel || panel.id !== id || panel.channelId !== i.channelId || panel.expires <= c.now() ||
      !isPrivatePanelMessage(i) || message.author?.id !== c.botId ||
      (panel.messageId ? message.id !== panel.messageId : origin !== panel.origin)) throw stale();
    // Bind the actual message on its first authenticated component event; edits need not repeat origin metadata.
    panel.messageId ??= idOf(message.id);
    return panel;
  }
  function put(i, by, state, previous) {
    const at = c.now();
    for (const [actor, panel] of panels) if (panel.expires <= at) panels.delete(actor);
    if (previous && panels.get(by) !== previous) throw stale();
    if (!panels.has(by) && panels.size >= LIMIT) {
      throw new AppError('ADMIN_BUSY', 'فيه لوحات كتير مفتوحة. جرّب بعد شوية.', 429);
    }
    const id = idOf(i.id);
    panels.set(by, { ...state, id, channelId: i.channelId, origin: previous?.origin ?? id, messageId: previous?.messageId,
      expires: previous?.expires ?? at + TTL });
    return (action) => `bx:x:${kind}:${id}:${action}`;
  }
  function discard(by, panel) {
    if (panels.get(by) === panel) panels.delete(by);
  }
  return { get, put, discard, run: (i, action) => c.serial(`panel:${kind}:${c.assertGuild(i)}`, action) };
}
