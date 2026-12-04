// 针对性回归测试：确保错误信息说的是"接口版本不匹配"，而不是"没装 Team"。
//
// 背景：DSH 0.2.2-rc.5 里 ctx.agentTeams 仍然存在，但 spawnTeammate 已被删除。
// 旧代码用 `if (!teams?.spawnTeammate) throw '没装 Agent Teams'`，
// 把"API 改版"误报成"没安装"，误导用户去翻插件市场。
import assert from 'node:assert/strict';
import { detectTeamMode, unavailableReason, TeamBridge } from '../lib/team.js';

/** 造一个只有旧版残留、没有 subagents 的 ctx。 */
const staleCtx = {
  get: (name) => (name === 'agentTeams' ? { isEnabled: () => false, createTask: async () => ({}) } : undefined),
  agentTeams: { isEnabled: () => false, createTask: async () => ({}) },
  agents: { get: () => undefined, list: () => [] },
};

/** 完全空的环境。 */
const emptyCtx = { get: () => undefined, agents: { get: () => undefined, list: () => [] } };

assert.equal(detectTeamMode(staleCtx), 'none', '残留的 agentTeams 不应被识别为可用');
assert.equal(detectTeamMode(emptyCtx), 'none');

const stale = unavailableReason(staleCtx);
assert.ok(stale.includes('团队能力尚未就绪'), `应说明冷启动未就绪，实际：${stale}`);
assert.ok(stale.includes('ctx.subagents') || stale.includes('dsh-subagent'), `应指出缺失的服务，实际：${stale}`);
assert.ok(!stale.includes('没装'), `不应再说"没装"，实际：${stale}`);
assert.ok(stale.includes('spawnTeammate') || stale.includes('agentTeams'), `应点出具体服务，实际：${stale}`);

const empty = unavailableReason(emptyCtx);
assert.ok(empty.includes('没有可用的团队能力'), `实际：${empty}`);
assert.ok(!empty.includes('没装'), `实际：${empty}`);

// 桥接层在不可用时：available=false，spawn/send 都抛带说明的错
const bridge = new TeamBridge({ ctx: emptyCtx, log: () => {} });
assert.equal(bridge.available, false);
await assert.rejects(() => bridge.spawn({ id: 'x' }, { name: 'a', description: 'b', prompt: 'c', context: 'fresh' }),
  (error) => String(error.message).includes('没有可用的团队能力'));
await assert.rejects(() => bridge.send({ id: 'x' }, 'a', 'hi'),
  (error) => String(error.message).includes('没有可用的团队能力'));
// list 在不可用时安全返回空数组，不抛
assert.deepEqual(await bridge.list({ id: 'x' }), []);

// 旧接口形态应识别为 legacy
const legacyCtx = {
  get: (name) => (name === 'agentTeams'
    ? { spawnTeammate: async () => ({}), listMembers: () => [] }
    : undefined),
  agents: { get: () => undefined, list: () => [] },
};
assert.equal(detectTeamMode(legacyCtx), 'legacy');

// 新接口形态应识别为 subagent
const newCtx = {
  get: (name) => (name === 'subagents'
    ? { startActivation: async () => ({}), listDescendants: async () => [], resolveName: async () => 'id' }
    : undefined),
  agents: { get: () => undefined, list: () => [] },
};
assert.equal(detectTeamMode(newCtx), 'subagent');

console.log('REGRESSION PASSED');
console.log('  残留 agentTeams + 无 subagents → 报"团队能力尚未就绪"，不再误报"没装"');
console.log('  旧接口 → legacy；新接口 → subagent');
