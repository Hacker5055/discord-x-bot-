import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelType as C, MessageFlags, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { adminFixture, asText, group, own, REVIEWER } from './fixtures/admin.js';
import { BOT_ID, GUILD_ID, MOD_ID, OWNER_ID } from './fixtures/discord.js';

const state = async (f) => (await f.store.read()).admin;
const buttons = (panel, row) => panel.components[row].components;
const formId = (panel, action) => buttons(panel, 1).find(({ custom_id }) => custom_id.endsWith(`:form:${action}`)).custom_id;
const tabId = (panel, tab) => buttons(panel, 0).find(({ custom_id }) => custom_id.endsWith(`:tab:${tab}`)).custom_id;

async function open(f) {
  const i = f.make({ command: 'admin', action: 'settings' });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(i.replies.at(-1)[1].allowedMentions.parse, []);
  return i.replies.at(-1)[1];
}

async function changeTab(f, panel, tab) {
  const i = f.make({ customId: tabId(panel, tab) });
  await f.invoke(i);
  assert.equal(i.replies[0][0], 'update');
  return i.replies.at(-1)[1];
}

async function dialog(f, panel, action) {
  const i = f.make({ customId: formId(panel, action) });
  await f.invoke(i);
  assert.equal(i.replies[0][0], 'modal');
  return i.replies[0][1];
}

async function submit(f, modal, fields) {
  const i = f.make({ customId: modal.custom_id, modal: true, messageId: f.api.nextId(), fields });
  await f.invoke(i);
  assert.equal(i.replies[0][0], 'update');
  assert.equal(i.replies.at(-1)[0], 'edit');
  return i.replies.at(-1)[1];
}

test('owner settings has private tabs, native selectors and persisted bindings without Discord mutations', async () => {
  const f = await adminFixture();
  const log = await f.chan(C.GuildText, 'mod-log');
  const reminder = await f.chan(C.GuildText, 'islamic-corner');
  const role = await f.role('Independent moderators', P.ModerateMembers, [MOD_ID]);
  f.api.channel(log.id).permission_overwrites = [group(GUILD_ID, 0n, P.ViewChannel), group(role.id, P.ViewChannel), own(BOT_ID, P.ViewChannel)];
  const before = f.api.writes.length;
  const initial = await open(f);
  assert.deepEqual(buttons(initial, 0).map(({ label }) => label), ['الدعم', 'الإشراف', 'الأعضاء']);
  let modal = await dialog(f, initial, 'panel');
  assert.deepEqual(modal.components[0].component.channel_types, [C.GuildText, C.GuildAnnouncement]);
  const support = await submit(f, modal, { channel: f.publicRoom });
  let moderation = await changeTab(f, support, 'moderation');
  modal = await dialog(f, moderation, 'team');
  assert.deepEqual(modal.components.map(({ component }) => component.custom_id), ['role', 'channel']);
  moderation = await submit(f, modal, { role, channel: f.staffRoom });
  modal = await dialog(f, moderation, 'policy');
  assert.equal(modal.components[1].component.value, '40320');
  moderation = await submit(f, modal, { kick: 'owner', max_timeout: '35' });
  modal = await dialog(f, moderation, 'log');
  assert.equal(modal.components[0].component.required, false);
  moderation = await submit(f, modal, { channel: log });
  assert.match(asText(moderation), new RegExp(log.id));
  const members = await changeTab(f, moderation, 'members');
  modal = await dialog(f, members, 'reminders');
  assert.equal(modal.components[1].component.channel_types.join(','), String(C.GuildText));
  await submit(f, modal, { enabled: 'off', channel: reminder });
  const a = await state(f);
  assert.equal(a.enabled, false);
  assert.equal(a.rooms.ticket_panel, f.publicRoom.id);
  assert.deepEqual(a.teams.moderation, { roleId: role.id, rooms: [f.staffRoom.id] });
  assert.deepEqual(a.moderation.policy, { kick: 'owner', maxTimeout: 35 });
  assert.equal(a.moderation.log.channelId, log.id);
  assert.equal(a.reminders.enabled, false);
  assert.equal(a.reminders.channelId, reminder.id);
  assert.equal(f.api.writes.length, before);
});

test('settings controls are bound to the configured actual owner, to their room and to a fresh one-use version', async () => {
  const f = await adminFixture();
  const initial = await open(f);
  const impostor = f.make({ by: MOD_ID, customId: tabId(initial, 'members') });
  impostor.memberPermissions = new PermissionsBitField(P.Administrator);
  await assert.rejects(f.admin.button(impostor), { code: 'OWNER_REQUIRED' });
  const id = formId(initial, 'category');
  assert.throws(() => f.admin.form(f.make({ customId: id, channel: f.staffRoom })), { code: 'ADMIN_STALE' });
  const modal = await dialog(f, initial, 'category');
  const channel = await f.chan(C.GuildCategory, 'ticket-category');
  const submit = () => f.make({ customId: modal.custom_id, modal: true, fields: { channel } });
  const before = f.api.writes.length;
  await f.enable();
  await assert.rejects(f.admin.modal(submit()), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.modal(submit()), { code: 'ADMIN_STALE' });
  assert.equal((await state(f)).rooms.ticket_category, undefined);
  await assert.rejects(f.restart().button(f.make({ customId: tabId(initial, 'members') })), { code: 'ADMIN_STALE' });
  f.api.ownerId = REVIEWER;
  await assert.rejects(f.admin.button(f.make({ ownerId: OWNER_ID, customId: tabId(initial, 'members') })), { code: 'OWNER_REQUIRED' });
  assert.equal(f.api.writes.length, before);
});

test('health names missing channel and guild permissions with the relevant Discord settings path', async () => {
  const f = await adminFixture();
  const role = await f.team('support');
  const acl = [group(GUILD_ID, 0n, P.ViewChannel), group(role.id, P.ViewChannel), own(BOT_ID, P.ViewChannel)];
  const parent = await f.chan(C.GuildCategory, 'staff-category', { permission_overwrites: acl });
  Object.assign(f.api.channel(f.staffRoom.id), { parent_id: parent.id, permission_overwrites: structuredClone(acl) });
  await f.room('site_staff', f.staffRoom);
  await f.enable();
  await f.admin.config.message_reports(f.make(), { enabled: true });
  for (const id of [parent.id, f.staffRoom.id]) {
    f.api.channel(id).permission_overwrites.find((o) => o.id === BOT_ID).deny = String(P.SendMessages);
  }
  const before = await f.store.read();
  const writes = f.api.writes.length;
  let lines = await f.admin.config.health(f.make());
  assert.ok(lines.some((line) => line.includes(f.staffRoom.id) && line.includes('ناقص SendMessages')));
  assert.ok(lines.some((line) => line.includes(parent.id) && line.includes('Edit Category → Permissions') && line.includes('متزامن')));
  assert.ok(lines.some((line) => line.includes('ناقص KickMembers، ModerateMembers') && line.includes('Server Settings → Roles')));
  f.api.channel(f.staffRoom.id).permission_overwrites.find((o) => o.id === BOT_ID).deny = String(P.EmbedLinks);
  lines = await f.admin.config.health(f.make());
  assert.ok(lines.some((line) => line.includes(f.staffRoom.id) && line.includes('ناقص EmbedLinks')));
  assert.ok(lines.some((line) => line.includes(f.staffRoom.id) && line.includes('Edit Channel → Permissions')));
  assert.deepEqual(await f.store.read(), before);
  assert.equal(f.api.writes.length, writes);
});

test('health never recommends putting guild moderation permissions on @everyone', async () => {
  const f = await adminFixture();
  await f.enable();
  f.api.members.get(BOT_ID).roles = [];
  const lines = await f.admin.config.health(f.make());
  const moderation = lines.find((line) => line.includes('ناقص KickMembers، ModerateMembers'));
  assert.ok(moderation.includes('رول مخصص للبوت فقط، مش @everyone'));
  assert.ok(!moderation.includes(`<@&${GUILD_ID}>`));
});
