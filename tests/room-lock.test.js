import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditLogEvent as A, ChannelType as C, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { hasPermission } from '../src/discord/permissions.js';
import { DiscordApiError } from '../src/lib/errors.js';
import { adminFixture, asText, group, own, REVIEWER, STRANGER } from './fixtures/admin.js';
import { BOT_ROLE_ID, GUILD_ID, MEMBER_ID, MOD_ID, OWNER_ID } from './fixtures/discord.js';

const TEN_MIN = 600_000;
const ready = async () => {
  const f = await adminFixture();
  await f.enable();
  return f;
};
const actions = (f) => f.api.writes.filter(({ operation }) => ['putOverwrite', 'deleteOverwrite', 'updateChannel'].includes(operation));
const leases = async (f) => Object.values((await f.store.read()).admin.leases);
const buttonId = (result) => result.components[0].components[0].custom_id;

async function apply(f, opts = {}) {
  const { channel = f.publicRoom, by = OWNER_ID } = opts;
  const preview = await f.admin.room.lock(f.make({ channel, by }), { minutes: 10 });
  const customId = buttonId(preview);
  return f.admin.button(f.make({ channel, by, customId }));
}

test('private lock confirmation changes only SendMessages on @everyone, preserving other bits and restores exactly on restart', async () => {
  const f = await ready();
  const ch = f.api.channel(f.publicRoom.id);
  const before = [group(GUILD_ID, P.SendMessages | P.EmbedLinks, P.AttachFiles), own(STRANGER, 0n, P.ViewChannel)];
  ch.permission_overwrites = structuredClone(before);
  const invoke = f.make({ command: 'room', action: 'lock', fields: { minutes: 10 } });
  await f.invoke(invoke);
  assert.equal(invoke.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(actions(f), []);
  const customId = buttonId(invoke.replies.at(-1)[1]);
  await assert.rejects(f.admin.button(f.make({ by: MOD_ID, customId })), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.button(f.make({ channel: f.staffRoom, customId })), { code: 'ADMIN_STALE' });
  await f.invoke(f.make({ customId }));
  await assert.rejects(f.admin.button(f.make({ customId })), { code: 'ADMIN_STALE' });
  assert.deepEqual(ch.permission_overwrites, [group(GUILD_ID, P.EmbedLinks, P.SendMessages | P.AttachFiles), before[1]]);
  const [lease] = await leases(f);
  assert.equal(lease.kind, 'lock');
  const w = await f.admin.core.world();
  const member = await f.api.getMember(GUILD_ID, MEMBER_ID);
  const bits = f.admin.core.bits(w, ch, MEMBER_ID, member);
  assert.equal(hasPermission(bits, P.SendMessages), false);
  assert.equal(hasPermission(bits, P.ViewChannel), true);
  f.clock.at += TEN_MIN - 1;
  await f.restart().tick();
  assert.equal(actions(f).length, 1);
  f.clock.at += 1;
  await f.restart().tick();
  assert.equal(actions(f).length, 2);
  assert.ok(actions(f).every(({ userId, channelId, operation }) => channelId === ch.id && userId === GUILD_ID && operation === 'putOverwrite'));
  assert.deepEqual(ch.permission_overwrites, before);
  assert.deepEqual(await leases(f), []);
});

test('a moderator needs native Manage Permissions and both scopes; support and explicit writers cannot be locked through', async () => {
  const f = await ready();
  const role = await f.team('moderation', { flags: P.ManageRoles });
  await f.team('support', { channel: f.publicRoom, flags: P.ManageRoles, users: [REVIEWER] });
  const lock = (by, channel, target = f.publicRoom) => f.admin.room.lock(f.make({ by, channel }), { minutes: 10, channel: target });
  await assert.rejects(lock(REVIEWER, f.publicRoom), { code: 'ADMIN_SCOPE' });
  await assert.rejects(lock(MOD_ID, f.staffRoom), { code: 'ADMIN_SCOPE' });
  await f.team('moderation', { channel: f.publicRoom, withRole: role });
  f.api.channel(f.publicRoom.id).permission_overwrites = [own(MOD_ID, 0n, P.ManageRoles)];
  await assert.rejects(lock(MOD_ID, f.staffRoom), { code: 'ADMIN_SCOPE' });
  f.api.channel(f.publicRoom.id).permission_overwrites = [group(role.id, P.SendMessages)];
  await assert.rejects(lock(MOD_ID, f.staffRoom), { code: 'ROOM_LOCK_OVERRIDE' });
  f.api.channel(f.publicRoom.id).permission_overwrites = [];
  const bot = f.api.roles.find(({ id }) => id === BOT_ROLE_ID);
  bot.permissions = String(BigInt(bot.permissions) & ~P.ViewAuditLog);
  await assert.rejects(lock(MOD_ID, f.staffRoom), { code: 'ADMIN_BOT_PERMISSION' });
  bot.permissions = String(BigInt(bot.permissions) | P.ViewAuditLog);
  const offer = buttonId(await lock(MOD_ID, f.staffRoom));
  f.api.members.get(MOD_ID).roles = [];
  await assert.rejects(f.admin.button(f.make({ by: MOD_ID, channel: f.staffRoom, customId: offer })), { code: 'ADMIN_SCOPE' });
  assert.equal(actions(f).length, 0);
  f.api.members.get(MOD_ID).roles = [role.id];
  const token = buttonId(await lock(MOD_ID, f.staffRoom));
  await f.admin.button(f.make({ by: MOD_ID, channel: f.staffRoom, customId: token }));
  assert.match(asText(await f.admin.room.leases(f.make({ by: MOD_ID, channel: f.staffRoom }))), /lock/);
  await assert.rejects(f.admin.room.leases(f.make({ by: REVIEWER })), { code: 'ADMIN_SCOPE' });
  f.clock.at += TEN_MIN;
  await f.admin.tick();
  assert.equal(actions(f).at(-1).operation, 'deleteOverwrite');
});

test('manual ACL edits including edit-and-revert, and parent edits, both block auto-restore', async () => {
  for (const change of ['current-acl', 'edit-and-revert', 'parent']) {
    const f = await ready();
    const parent = await f.chan(C.GuildCategory, 'chats');
    f.api.channel(f.publicRoom.id).parent_id = parent.id;
    await apply(f);
    f.clock.at += TEN_MIN;
    const ch = f.api.channel(f.publicRoom.id);
    if (change === 'edit-and-revert') {
      const lock = ch.permission_overwrites.find((o) => o.id === GUILD_ID);
      const { id, ...keeping } = lock;
      await f.api.putOverwrite(ch.id, id, { ...keeping, deny: '0' }, { actor: OWNER_ID });
      await f.api.putOverwrite(ch.id, id, keeping, { actor: OWNER_ID });
    } else if (change === 'parent') {
      f.api.recordChannelAudit({ channelId: parent.id, action: A.ChannelUpdate, actor: OWNER_ID, changes: [{ key: 'name' }] });
    } else ch.permission_overwrites.push(own(STRANGER, 0n, P.ViewChannel));
    const before = actions(f).length;
    await f.restart().tick();
    assert.equal(actions(f).length, before);
    assert.equal((await leases(f))[0].failed, true);
    assert.match(asText(await f.admin.room.leases(f.make())), /تعذّر الاسترجاع/);
  }
});

test('no second attempt after an ambiguous automatic unlock; no unlock at all without proof of the lock write', async () => {
  const f = await ready();
  await apply(f);
  f.api.channelAudits.length = 0;
  f.clock.at += TEN_MIN;
  await f.restart().tick();
  assert.equal(actions(f).length, 1);
  assert.equal((await leases(f))[0].tries, 1);
  const g = await ready();
  await apply(g);
  g.clock.at += TEN_MIN;
  const del = g.api.deleteOverwrite.bind(g.api);
  g.api.deleteOverwrite = async (...args) => { await del(...args); throw new DiscordApiError(502); };
  await g.restart().tick();
  assert.equal((await leases(g))[0].failed, true);
  assert.equal(actions(g).length, 2);
  g.clock.at += TEN_MIN;
  await g.restart().tick();
  assert.equal(actions(g).length, 2);
  assert.deepEqual(g.api.channel(g.publicRoom.id).permission_overwrites, []);
});

test('expired or stale lock previews and operational rooms never write an overwrite', async () => {
  const f = await ready();
  const preview = () => f.admin.room.lock(f.make(), { minutes: 10 });
  let customId = buttonId(await preview());
  f.clock.at += 180_000;
  await assert.rejects(f.admin.button(f.make({ customId })), { code: 'ADMIN_STALE' });
  customId = buttonId(await preview());
  f.api.channel(f.publicRoom.id).permission_overwrites.push(own(STRANGER, 0n, P.ViewChannel));
  await assert.rejects(f.admin.button(f.make({ customId })), { code: 'ADMIN_STALE' });
  await f.room('ticket_panel', f.publicRoom);
  await assert.rejects(preview(), { code: 'ROOM_LOCK_PROTECTED' });
  assert.deepEqual(actions(f), []);
});
