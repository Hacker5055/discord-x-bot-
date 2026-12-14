import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ChannelType as C, MessageFlags, MessageFlagsBitField, PermissionFlagsBits as P } from 'discord.js';
import { TICKET_ACCESS } from '../src/admin/channel-plan.js';
import { createInteractionHandler } from '../src/bot.js';
import { hasPermission } from '../src/discord/permissions.js';
import { DiscordApiError } from '../src/lib/errors.js';
import { adminFixture, asText, own, REVIEWER, STRANGER } from './fixtures/admin.js';
import { BOT_ID, BOT_ROLE_ID, MEMBER_ID, MOD_ID, OTHER_GUILD_ID, OWNER_ID } from './fixtures/discord.js';

const state = async (f) => (await f.store.read()).admin;
const stored = async (f, r) => (await state(f)).requests[r.id];
const staff = (f, options = {}) => f.make({ by: MOD_ID, channel: f.staffRoom, ...options });
const buttons = (card) => card.components.flatMap(({ components }) => components);
const payload = (i) => i.replies.findLast(([kind]) => kind === 'edit')?.[1];
const header = (f, r) => f.api.getMessage(r.channelId, r.cardMessageId);
const room = (f, r) => f.api.channel(r.channelId);
const requesterAcl = (f, r) => room(f, r).permission_overwrites.find(({ id }) => id === r.by);
const roomBits = (f, r, by) => f.admin.core.bits({ guild: { owner_id: f.api.ownerId }, allRoles: f.api.roles }, room(f, r), by, f.api.members.get(by));
const READ = P.ViewChannel | P.ReadMessageHistory;
const HIDDEN = P.ViewChannel | P.SendMessages;

async function setup({ bridge } = {}) {
  const f = await adminFixture({ bridgeSecret: bridge ? 'mock_site_only_secret_not_for_production' : undefined });
  const category = await f.chan(C.GuildCategory, 'tickets');
  const supportRole = await f.team('support', { users: [MOD_ID, REVIEWER] });
  await f.room('ticket_panel', f.publicRoom);
  await f.room('ticket_category', category);
  await f.enable();
  if (bridge) {
    await f.room('site_staff', f.staffRoom);
    await f.admin.config.bridge(f.make(), { enabled: true });
  }
  async function open(by = MEMBER_ID, onSite = false) {
    const i = f.make({ by });
    const result = onSite ? await f.admin.ticket.site.open({ discordId: by, type: 'site', requestId: randomUUID() }) :
      await f.admin.ticket.open(i, { type: 'site' });
    return (await state(f)).requests[onSite ? result.ticket.id : i.id];
  }
  return { ...f, open, supportRole };
}

async function roomClick(f, r, action, { message, ...options } = {}) {
  const card = await header(f, r);
  const control = buttons(card).find(({ custom_id }) => custom_id.startsWith(`bx:x:ticketroom:${action}:`));
  assert.ok(control, `button ${action} present in ${r.id}`);
  const i = f.make({ by: MOD_ID, channel: room(f, r), customId: control.custom_id, ...options });
  i.message = message ?? { id: card.id, channelId: card.channel_id, author: card.author };
  return i;
}

async function preview(f, i, invoke = f.invoke) {
  await invoke(i);
  assert.deepEqual(i.replies[0], ['defer', { flags: MessageFlags.Ephemeral }], asText(i.replies));
  const card = payload(i);
  assert.equal(buttons(card).length, 2, asText(card));
  assert.deepEqual(card.allowedMentions, { parse: [], repliedUser: false });
  return { card, by: i.user.id, channel: { id: i.channelId, type: C.GuildText },
    message: { id: f.api.nextId(), author: { id: BOT_ID }, flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
      interactionMetadata: { id: i.id, interactedMessageId: i.message.id } } };
}

function decide(f, p, action = 'confirm', { message = p.message, ...options } = {}) {
  const control = buttons(p.card).find(({ custom_id }) => custom_id.endsWith(`:${action}`));
  const i = f.make({ by: p.by, channel: p.channel, customId: control.custom_id, ...options });
  i.message = message;
  return i;
}

test('room lock requires private confirmation, edits just that requester overwrite and updates the same card', async () => {
  const f = await setup();
  const r = await f.open();
  const other = await f.open(STRANGER);
  const otherBefore = await f.api.getChannel(other.channelId);
  const original = await f.api.getChannel(r.channelId);
  const history = await f.api.createMessage(r.channelId, { content: 'ticket history stays' });
  const before = await f.store.read();
  const writes = f.api.writes.length;
  assert.deepEqual(buttons(await header(f, r)).map(({ label }) => label), ['اقفل الكتابة', 'اقفل وأرشف الروم']);
  const p = await preview(f, await roomClick(f, r, 'lock'));
  assert.match(asText(p.card), /الروم الرئيسي/);
  assert.deepEqual(await f.store.read(), before);
  assert.equal(f.api.writes.length, writes);

  const i = decide(f, p);
  await f.invoke(i);
  assert.deepEqual(i.replies[0], ['update']);
  assert.match(payload(i).content, /اتقفلت للكتابة/);
  assert.deepEqual(payload(i).components, []);
  assert.deepEqual(payload(i).embeds, []);
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, READ, P.SendMessages));
  assert.deepEqual(room(f, r).permission_overwrites.filter((o) => o.id !== r.by), original.permission_overwrites.filter((o) => o.id !== r.by));
  assert.deepEqual(await f.api.getChannel(other.channelId), otherBefore);
  assert.deepEqual(f.api.writes.slice(writes).map((op) => [op.operation, op.channelId]), [['putOverwrite', r.channelId], ['editMessage', r.channelId]]);
  assert.ok(f.api.messages.some(({ id }) => id === history.id));
  assert.equal((await stored(f, r)).status, 'closed');
  assert.equal((await stored(f, r)).resolvedBy, MOD_ID);
  assert.equal((await state(f)).audit.filter(({ action, target }) => action === 'ticket_closed' && target === r.id).length, 1);
  assert.deepEqual(buttons(await header(f, r)).map(({ label }) => label), ['افتح الروم تاني']);
  assert.equal((await header(f, r)).id, r.cardMessageId);
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'ADMIN_STALE' });
});

test('archive removes requester visibility, does not expose linked history, and reopen restores the original room', async () => {
  const f = await setup({ bridge: true });
  // A requester with the Support role still gets the member overwrite after the role override.
  f.api.members.get(MEMBER_ID).roles.push(f.supportRole.id);
  const r = await f.open(MEMBER_ID, true);
  const target = { discordId: MEMBER_ID, id: r.id };
  const sent = await f.admin.ticket.site.reply({ ...target, requestId: randomUUID(), body: 'ملحوظة مشاركة موجودة' }, false);
  const oldArchive = await roomClick(f, r, 'archive');
  const p = await preview(f, oldArchive);
  assert.match(asText(p.card), /هيختفي عن صاحب التذكرة/);
  const count = f.api.messages.length;
  await f.invoke(decide(f, p));
  assert.equal((await stored(f, r)).archiveMode, 'hidden');
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, 0n, HIDDEN));
  assert.ok(!hasPermission(roomBits(f, r, MEMBER_ID), P.ViewChannel));
  assert.ok(hasPermission(roomBits(f, r, MOD_ID), TICKET_ACCESS));
  assert.ok(hasPermission(roomBits(f, r, BOT_ID), TICKET_ACCESS));
  assert.match(asText(await f.admin.my.view(f.make({ by: MEMBER_ID }))), /الروم مؤرشف/);
  assert.ok(!asText(await f.admin.my.view(f.make({ by: MEMBER_ID }))).includes(r.channelId));
  const { ticket, messages, reason } = await f.admin.ticket.site.detail(target, false);
  assert.deepEqual([ticket.status, ticket.roomState, ticket.discordUrl, ticket.writable, messages, reason], ['closed', 'blocked', null, false, [], null]);
  const staffView = await f.admin.ticket.site.detail({ ...target, discordId: MOD_ID }, true);
  assert.equal(staffView.ticket.roomState, 'available');
  assert.deepEqual(staffView.messages, [sent.message]);

  const reopen = await preview(f, await roomClick(f, r, 'reopen', { by: OWNER_ID }));
  const i = decide(f, reopen);
  await f.invoke(i);
  assert.match(payload(i).content, /نفس التذكرة/);
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, TICKET_ACCESS));
  const after = await f.admin.ticket.site.detail(target, false);
  assert.equal(after.ticket.status, 'open');
  assert.equal(after.ticket.writable, true);
  assert.ok(after.ticket.discordUrl.endsWith(`/${r.channelId}`));
  assert.deepEqual(after.messages, [sent.message]);
  assert.equal((await stored(f, r)).cardMessageId, r.cardMessageId);
  assert.equal(f.api.messages.length, count);
  assert.ok(f.api.writes.every(({ method }) => method !== 'DELETE'));
  await assert.rejects(f.admin.button(oldArchive), { code: 'ADMIN_STALE' });
  const copy = (customId) => staff(f, { channel: room(f, r), customId });
  await assert.rejects(f.admin.button(copy(`bx:x:case:claim:${r.id}`)), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.ticket.close(copy(), { id: r.id, reason: 'still scoped' }), { code: 'ADMIN_SCOPE' });
});

test('a member, requester with Support, and Administrator without delegated Support cannot operate the header', async () => {
  const f = await setup();
  const r = await f.open();
  const writes = f.api.writes.length;
  await assert.rejects(f.admin.button(await roomClick(f, r, 'archive', { by: MEMBER_ID })), { code: 'ADMIN_NOT_FOUND' });
  f.api.members.get(MEMBER_ID).roles.push(f.supportRole.id);
  await assert.rejects(f.admin.button(await roomClick(f, r, 'archive', { by: MEMBER_ID })), { code: 'ADMIN_SCOPE' });
  await f.role('unrelated admin', P.Administrator, [STRANGER]);
  await assert.rejects(f.admin.button(await roomClick(f, r, 'lock', { by: STRANGER })), { code: 'ADMIN_NOT_FOUND' });
  const afterRole = f.api.writes.length;
  f.api.members.get(MOD_ID).pending = true;
  await assert.rejects(f.admin.button(await roomClick(f, r, 'lock')), { code: 'ADMIN_SCOPE' });
  f.api.members.get(MOD_ID).pending = false;
  f.api.members.get(MOD_ID).communication_disabled_until = new Date(f.now() + 60_000).toISOString();
  await assert.rejects(f.admin.button(await roomClick(f, r, 'lock')), { code: 'ADMIN_SCOPE' });
  delete f.api.members.get(MOD_ID).communication_disabled_until;
  await f.admin.config.unteam(f.make(), { team: 'support' });
  await assert.rejects(f.admin.button(await roomClick(f, r, 'lock')), { code: 'ADMIN_SCOPE' });
  assert.equal(afterRole, writes + 1);
  assert.equal(f.api.writes.length, afterRole);
  assert.equal((await stored(f, r)).status, 'open');
  // Removing delegated scope does not stop the actual configured owner from using the ticket button.
  await preview(f, await roomClick(f, r, 'lock', { by: OWNER_ID }));
});

test('the source has to be the tracked bot card in the exact ticket room and configured guild', async () => {
  const f = await setup();
  const r = await f.open();
  const second = await f.open(STRANGER);
  const i = await roomClick(f, r, 'archive');
  const writes = f.api.writes.length;
  await assert.rejects(f.admin.button({ ...i, guildId: OTHER_GUILD_ID }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.button({ ...i, message: { ...i.message, id: f.api.nextId() } }), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.button({ ...i, message: { ...i.message, author: { id: STRANGER } } }), { code: 'ADMIN_STALE' });
  const copied = await roomClick(f, r, 'archive', { channel: room(f, second) });
  copied.message.channelId = second.channelId;
  await assert.rejects(f.admin.button(copied), { code: 'ADMIN_STALE' });
  await f.chan(C.GuildText, 'duplicate-marker', { topic: room(f, r).topic });
  await assert.rejects(f.admin.button(i), { code: 'ADMIN_STALE' });
  assert.equal(f.api.writes.length, writes + 1);
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, TICKET_ACCESS));
});

test('private confirmation is actor/room/message-bound, cancellable and expires after restart or ten minutes', async () => {
  const f = await setup();
  const r = await f.open();
  const before = await f.store.read();
  const writes = f.api.writes.length;
  const p = await preview(f, await roomClick(f, r, 'archive'));
  for (const attempt of [{ by: REVIEWER }, { channel: f.staffRoom }, { message: { ...p.message, flags: new MessageFlagsBitField() } },
    { message: { ...p.message, interactionMetadata: { id: f.api.nextId() } } }]) {
    await assert.rejects(f.admin.button(decide(f, p, 'confirm', attempt)), { code: 'ADMIN_STALE' });
  }
  const cancel = decide(f, p, 'cancel');
  await f.invoke(cancel);
  assert.match(payload(cancel).content, /اتلغت/);
  assert.deepEqual(payload(cancel).components, []);
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'ADMIN_STALE' });

  const other = await preview(f, await roomClick(f, r, 'archive'));
  await assert.rejects(f.restart().button(decide(f, other)), { code: 'ADMIN_STALE' });
  f.clock.at += 10 * 60_000;
  await assert.rejects(f.admin.button(decide(f, other)), { code: 'ADMIN_STALE' });
  assert.deepEqual(await f.store.read(), before);
  assert.equal(f.api.writes.length, writes);
});

test('confirm re-checks delegated permissions, room privacy and the still-present card before any write', async () => {
  const f = await setup();
  const r = await f.open();
  const card = () => roomClick(f, r, 'archive');
  const approve = async () => f.admin.button(decide(f, await preview(f, await card())));
  const before = await f.store.read();
  const writes = f.api.writes.length;
  let p = await preview(f, await card());
  f.api.members.get(MOD_ID).roles = [];
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'ADMIN_SCOPE' });
  f.api.members.get(MOD_ID).roles = [f.supportRole.id];

  p = await preview(f, await card());
  f.api.channel(f.staffRoom.id).permission_overwrites.push(own(MOD_ID, 0n, P.UseApplicationCommands));
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'ADMIN_SCOPE' });
  f.api.channel(f.staffRoom.id).permission_overwrites.pop();

  p = await preview(f, await card());
  room(f, r).permission_overwrites.push(own(STRANGER, P.ViewChannel));
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'ADMIN_TICKET_PRIVACY' });
  room(f, r).permission_overwrites.pop();

  p = await preview(f, await card());
  f.api.ownerId = STRANGER;
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'ADMIN_SCOPE' });
  f.api.ownerId = OWNER_ID;

  const botRole = f.api.roles.find(({ id }) => id === BOT_ROLE_ID);
  const previous = botRole.permissions;
  botRole.permissions = String(BigInt(previous) & ~P.ManageRoles);
  await assert.rejects(approve(), { code: 'ADMIN_BOT_PERMISSION' });
  botRole.permissions = previous;

  p = await preview(f, await card());
  f.api.messages = f.api.messages.filter(({ id }) => id !== r.cardMessageId);
  await assert.rejects(f.admin.button(decide(f, p)), { status: 404, discordCode: 10008 });
  assert.deepEqual(await f.store.read(), before);
  assert.equal(f.api.writes.length, writes);
});

test('a stale prompt cannot close a later opening, and concurrent staff confirmations write only once', async () => {
  const f = await setup();
  const r = await f.open();
  const old = await preview(f, await roomClick(f, r, 'archive', { by: OWNER_ID }));
  const a = await preview(f, await roomClick(f, r, 'archive'));
  const b = await preview(f, await roomClick(f, r, 'lock', { by: REVIEWER }));
  const writes = f.api.writes.length;
  const results = await Promise.allSettled([f.admin.button(decide(f, a)), f.admin.button(decide(f, b))]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'ADMIN_STALE');
  assert.equal(f.api.writes.slice(writes).filter(({ operation }) => operation === 'putOverwrite').length, 1);
  await f.admin.ticket.reopen(staff(f), { id: r.id });
  const after = await f.store.read();
  const end = f.api.writes.length;
  await assert.rejects(f.admin.button(decide(f, old)), { code: 'ADMIN_STALE' });
  assert.deepEqual(await f.store.read(), after);
  assert.equal(f.api.writes.length, end);
});

test('an unverified archive is not recorded as success and recovery after restart does not unhide the room', async () => {
  const f = await setup();
  const r = await f.open();
  const put = f.api.putOverwrite.bind(f.api);
  f.api.putOverwrite = async () => {}; // Acknowledged, but no matching ACL was observed.
  let p = await preview(f, await roomClick(f, r, 'archive'));
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'TICKET_CLOSE_UNCONFIRMED' });
  assert.equal((await stored(f, r)).status, 'open');
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, TICKET_ACCESS));

  f.api.putOverwrite = async (...args) => { await put(...args); throw new DiscordApiError(502); };
  p = await preview(f, await roomClick(f, r, 'archive'));
  await assert.rejects(f.admin.button(decide(f, p)), { code: 'TICKET_CLOSE_UNCONFIRMED' });
  assert.equal((await stored(f, r)).status, 'open');
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, 0n, HIDDEN));
  await assert.rejects(f.admin.ticket.reply(staff(f), { id: r.id, body: 'not in an archived room' }), { code: 'ADMIN_STALE' });
  assert.match(asText(await f.admin.config.exposure(f.make(), { area: 'rooms' })), /مؤرشف لصاحبها/);
  f.api.putOverwrite = put;
  const restart = f.restart();
  const invoke = createInteractionHandler({ ...f, admin: restart });
  p = await preview(f, await roomClick(f, r, 'lock'), invoke);
  assert.match(asText(p.card), /من غير ما يرجّع الرؤية/);
  const writes = f.api.writes.length;
  const i = decide(f, p);
  await invoke(i);
  assert.match(payload(i).content, /الروم اتأرشف/);
  assert.equal((await stored(f, r)).archiveMode, 'hidden');
  assert.deepEqual(f.api.writes.slice(writes).map(({ operation }) => operation), ['editMessage']);
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, 0n, HIDDEN));
});

test('closing a ticket again after an unconfirmed reopen preserves its original hidden access', async () => {
  const f = await setup();
  const r = await f.open();
  const p = await preview(f, await roomClick(f, r, 'archive'));
  await f.admin.button(decide(f, p));
  const put = f.api.putOverwrite.bind(f.api);
  f.api.putOverwrite = async (...args) => { await put(...args); throw new DiscordApiError(502); };
  await assert.rejects(f.admin.ticket.reopen(staff(f), { id: r.id }), { code: 'TICKET_REOPEN_UNCONFIRMED' });
  assert.equal((await stored(f, r)).reopenPending.uncertain, true);
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, TICKET_ACCESS));
  f.api.putOverwrite = put;
  await f.restart().ticket.close(staff(f), { id: r.id, reason: 'بعد المراجعة' });
  assert.equal((await stored(f, r)).reopenPending, undefined);
  assert.equal((await stored(f, r)).archiveMode, 'hidden');
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, 0n, HIDDEN));
});

test('existing cards can be refreshed in place, and legacy read-only tickets can still reopen', async () => {
  const f = await setup();
  const r = await f.open();
  f.api.messages.find(({ id }) => id === r.cardMessageId).data.components = [];
  const details = await f.admin.ticket.staffDetail(staff(f), { id: r.id });
  const refresh = buttons(details).find(({ label }) => label === 'حدّث بطاقة الروم');
  const writes = f.api.writes.length;
  const i = staff(f, { customId: refresh.custom_id });
  await f.invoke(i);
  assert.match(payload(i).content, /اتحدّثت بطاقة/);
  assert.equal(buttons(await header(f, r)).length, 2);
  assert.deepEqual(f.api.writes.slice(writes).map((op) => [op.operation, op.messageId]), [['editMessage', r.cardMessageId]]);
  await f.admin.ticket.close(staff(f), { id: r.id, reason: 'legacy read-only' });
  await f.admin.core.edit((a) => { delete a.requests[r.id].archiveMode; });
  await f.restart().ticket.reopen(staff(f), { id: r.id });
  assert.equal((await stored(f, r)).status, 'open');
  assert.deepEqual(requesterAcl(f, r), own(MEMBER_ID, TICKET_ACCESS));
});

test('staff close verifies the actual room even if its creation receipt was lost', async () => {
  const f = await setup();
  const create = f.api.createChannel.bind(f.api);
  f.api.createChannel = async (...args) => { await create(...args); throw new DiscordApiError(502); };
  const i = f.make({ by: MEMBER_ID });
  await assert.rejects(f.admin.ticket.open(i, { type: 'site' }), { status: 502 });
  assert.equal((await state(f)).requests[i.id].channelId, undefined);
  const found = f.api.channels.find(({ topic }) => topic === `bx-ticket:${i.id}`);
  assert.ok(found);
  const result = await f.admin.ticket.close(staff(f), { id: i.id, reason: 'checked after timeout' });
  assert.match(asText(result), /اتقفلت للكتابة/);
  assert.equal((await state(f)).requests[i.id].status, 'closed');
  assert.deepEqual(requesterAcl(f, { channelId: found.id, by: MEMBER_ID }), own(MEMBER_ID, READ, P.SendMessages));
});
