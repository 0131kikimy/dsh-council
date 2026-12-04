// 回归测试：服务比插件晚就绪时，bridge 必须自动恢复，不能永久卡死在 none。
//
// 真实事故（2026-12-04）：用户重启 DSH 后 council_start 报
// "接口版本不匹配…没有可用的 ctx.subagents"。
// 根因不是 API 改版，而是 TeamBridge 在构造时探测一次就永久缓存：
// DSH 冷启动时 subagents 服务比本插件晚注册，探测结果是 none，
// 之后再也不会重新探测。用户手动禁用/启用插件才恢复。
import assert from 'node:assert/strict';
import { detectTeamMode, TeamBridge } from '../lib/team.js';

/** 造一个可变的服务容器：模拟服务晚到。 */
function makeCtx(initialServices) {
  const services = { ...initialServices };
  return {
    services,
    get(name) { return services[name]; },
    agents: { get: () => undefined, list: () => [] },
  };
}

const subagentSvc = {
  startActivation: async () => ({ name: 'executor', childId: 'id-1' }),
  listDescendants: async () => [],
  resolveName: async () => 'id-1',
  sendMessage: async () => 'm1',
  rootOf: () => ({ id: 'root' }),
};

// ── 场景：构造时没有 subagents，稍后服务上线 ─────────────────────────────
const ctx = makeCtx({
  agentTeams: { isEnabled: () => true }, // rc.2+ 残留的任务板服务
  // 故意没有 subagents
});

const bridge = new TeamBridge({ ctx, log: () => {} });
assert.equal(detectTeamMode(ctx), 'none', '初始应探测为 none');
assert.equal(bridge.kind, 'none');
assert.equal(bridge.available, false);

await assert.rejects(
  () => bridge.spawn({ id: 'root' }, { name: 'executor', description: 'd', prompt: 'p', context: 'fresh' }),
  (error) => String(error.message).includes('团队能力尚未就绪'),
);

// —— 服务晚到：不重建 bridge ——
ctx.services.subagents = subagentSvc;

assert.equal(bridge.kind, 'subagent', '服务上线后应自动识别，而不是仍卡在 none');
assert.equal(bridge.available, true);

const created = await bridge.spawn(
  { id: 'root' },
  { name: 'executor', description: 'd', prompt: 'p', context: 'fresh', freshProvider: 'spawn', forkProvider: 'fork' },
);
assert.equal(created.name, 'executor');

// list 也应能走新服务
assert.deepEqual(await bridge.list({ id: 'root' }), []);

// ── 反面：服务又消失，应回到 none（不残留过期对象） ──────────────────────
delete ctx.services.subagents;
assert.equal(bridge.kind, 'none');

console.log('COLD-START PASSED');
console.log('  服务晚到 → 自动恢复为 subagent，无需用户手动 reload 插件');
console.log('  服务移除 → 自动回到 none，不残留过期服务引用');
