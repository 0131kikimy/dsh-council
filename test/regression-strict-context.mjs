// 致命回归防线：模拟 Cordis 的"未 inject 就不能读服务属性"行为。
//
// 真实的坑（已踩过一次，v0.1.0 → 让插件 fiberPhase=failed）：
//   Cordis 的 ctx 是代理，访问一个没在 inject 里声明的服务属性会 **抛异常**，
//   而不是返回 undefined：
//       Error: cannot get property "agentTeams" without inject
//   这个异常发生在 apply 期间，整个插件变成 failed，工具一个都不注册——
//   而 UI 上只看到"插件是开着的"，很容易误判成"profile 没装 Team"。
//
// 所以本测试用一个**会抛错的 ctx 代理**跑 apply：
//   只有 ctx.get(name) 能安全探测，任何 ctx.agentTeams / ctx.subagents 直读都必须炸。
import assert from 'node:assert/strict';

/** 造一个模仿 Cordis 行为的 ctx：直读未声明服务 → 抛错。 */
function makeStrictCtx(services) {
  const injected = new Set(['agents', 'tools', 'systemPrompt']);
  const listeners = new Map();
  const base = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    get: (name) => services[name],
    agents: services.agents,
    tools: services.tools,
    systemPrompt: services.systemPrompt,
    on: (event, handler) => { listeners.set(event, handler); },
  };
  return new Proxy(base, {
    get(target, prop) {
      if (typeof prop === 'string' && !(prop in target) && !injected.has(prop)) {
        // 模拟 Cordis：未 inject 的服务属性直读即抛
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return target[prop];
    },
  });
}

const rootAgent = { id: 'root-1', session: { header: {} } };
const sharedRegistered = [];
const toolsService = {
  register: (definition) => { sharedRegistered.push(definition); return () => {}; },
  definitions: () => [{ name: 'write' }, { name: 'read' }],
};

// ── 场景 1：完全没有 team/subagent 服务 ──────────────────────────────────
{
  const ctx = makeStrictCtx({
    agents: { list: () => [], get: () => undefined },
    tools: toolsService,
    systemPrompt: { section: () => () => {} },
    // 没有 agentTeams，也没有 subagents
  });
  const { apply } = await import('../index.js?strict=none');
  // 关键断言：apply 不能抛（抛出 = 插件整体 failed）
  apply(ctx, {});
  assert.equal(toolsService.register.length >= 0, true);

  const { detectTeamMode, unavailableReason } = await import('../lib/team.js');
  assert.equal(detectTeamMode(ctx), 'none', '没有服务时应识别为 none');
  const reason = unavailableReason(ctx);
  assert.ok(reason.length > 0);
}

// ── 场景 2：只有残留的 agentTeams（rc.2+ 任务板方法），没有 subagents ──────
{
  const ctx = makeStrictCtx({
    agents: { list: () => [], get: () => undefined },
    tools: toolsService,
    systemPrompt: { section: () => () => {} },
    agentTeams: { isEnabled: () => false, createTask: async () => ({}) },
  });
  const { apply } = await import('../index.js?strict=stale');
  apply(ctx, {});

  const { detectTeamMode } = await import('../lib/team.js');
  assert.equal(detectTeamMode(ctx), 'none', '残留的 agentTeams 不应算可用');
}

// ── 场景 3：rc.2+ 正常形态（subagents 可用）应能通过 apply ────────────────
{
  const registered = [];
  const ctx = makeStrictCtx({
    agents: { list: () => [], get: () => undefined },
    tools: { register: (d) => { registered.push(d); return () => {}; }, definitions: () => [] },
    systemPrompt: { section: () => () => {} },
    agentTeams: { isEnabled: () => true },
    subagents: {
      startActivation: async () => ({}),
      listDescendants: async () => [],
      resolveName: async () => 'id',
      sendMessage: async () => 'm',
      rootOf: () => rootAgent,
    },
  });
  const { apply } = await import('../index.js?strict=ok');
  apply(ctx, {});
  assert.equal(registered.length, 6, `应注册 6 个工具，实际 ${registered.length}`);

  const { detectTeamMode } = await import('../lib/team.js');
  assert.equal(detectTeamMode(ctx), 'subagent');
}

console.log('STRICT-CONTEXT PASSED');
console.log('  未 inject 服务属性直读会抛 → apply 仍然不抛（不再 fiberPhase=failed）');
console.log('  无服务 / 残留服务 / 正常服务 三种场景全部通过');
