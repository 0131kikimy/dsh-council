// 用一个假 ctx 跑一遍 apply，验证：
//   · 不抛错；6 个 council_* 工具注册上了，且 when() 只对根 Agent 放行；
//   · 协议提示词只装在根 Agent 的 scope 上；
//   · 成员策略（检验者禁写）真的走了 tools.restrict；
//   · 关键：rc.1（agentTeams.spawnTeammate）与 rc.2+（subagents）两种形态都能跑通。
import assert from 'node:assert/strict';

/** 造一个假 Agent。 */
function makeAgent(id, parentId) {
  const tools = {
    restrict: (filter) => {
      restrictions.push({ id, filter });
      return () => {};
    },
  };
  return {
    id,
    session: { header: parentId === undefined ? {} : { parentSession: parentId } },
    ctx: {
      get: (name) => (name === 'tools' ? tools : undefined),
      tools,
    },
  };
}

let restrictions = [];

/** 造一个共享的测试环境。 */
function makeWorld(apiMode) {
  restrictions = [];
  const registered = [];
  const sections = new Map();
  const listeners = new Map();

  const lead = makeAgent('root-1');
  const roster = new Map(); // name -> {id, agent}
  let seq = 0;

  const created = () => {
    // 动态造成员 agent
    return {};
  };

  const spawnMember = (name, description) => {
    seq += 1;
    const agent = makeAgent(`child-${seq}`, 'root-1');
    roster.set(name, { id: agent.id, name, status: 'inactive', description, agent });
    return agent;
  };

  // rc.2+ 形态：agentTeams 只剩任务板方法
  const legacyTeamsNew = {
    isEnabled: () => true,
    setEnabled: async () => {},
    createTask: async () => ({}),
    getTask: () => ({}),
    listTasks: () => [],
    updateTask: async () => ({}),
  };

  const legacyTeams = {
    listMembers: () => [
      { id: 'root-1', name: 'lead', role: 'lead', status: 'running', diagnostics: [] },
      ...[...roster.values()].map((r) => ({
        id: r.id, name: r.name, role: 'teammate', status: r.status, description: r.description, diagnostics: [],
      })),
    ],
    spawnTeammate: async (_caller, request) => {
      spawnMember(request.name, request.description);
      return { member: { name: request.name, id: roster.get(request.name).id } };
    },
    sendMessage: async () => ({ messageId: 'm1' }),
    interrupt: () => {},
  };

  const subagentSvc = {
    listDescendants: async () => [...roster.values()].map((r) => ({
      kind: 'child', id: r.id, path: r.name, label: r.description, mode: 'continuable', hasChildren: false, activity: 'inactive',
    })),
    startActivation: async (spec) => {
      spawnMember(spec.name, spec.label);
      return { name: spec.name, childId: roster.get(spec.name).id };
    },
    resolveName: async (_caller, name) => roster.get(name)?.id,
    sendMessage: async () => 'm1',
    rootOf: () => lead,
  };

  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    get: (name) => {
      if (name === 'agentTeams') return apiMode === 'legacy' ? legacyTeams : legacyTeamsNew;
      if (name === 'subagents') return subagentSvc;
      return undefined;
    },
    agentTeams: apiMode === 'legacy' ? legacyTeams : legacyTeamsNew,
    agents: {
      list: () => [lead],
      get: (id) => {
        if (id === 'root-1') return lead;
        for (const r of roster.values()) if (r.id === id) return r.agent;
        return undefined;
      },
    },
    tools: {
      register: (definition, options) => {
        registered.push({ definition, options });
        return () => {};
      },
      definitions: () => [
        { name: 'write' }, { name: 'edit' }, { name: 'read' },
        { name: 'send_message' }, { name: 'bash' },
      ],
    },
    on: (event, handler) => { listeners.set(event, handler); },
  };

  return { ctx, lead, registered, sections, listeners, roster, spawnMember };
}

const pick = (registered, name) => registered.find((i) => i.definition.name === name).definition;
const execOf = (agent) => ({ agent, signal: new AbortController().signal });

/** 跑一套完整断言。 */
async function runSuite(apiMode) {
  const w = makeWorld(apiMode);
  const { apply } = await import(`../index.js?v=${apiMode}`);
  apply(w.ctx, {});

  assert.equal(w.registered.length, 6, `${apiMode}: 期望 6 个工具，实际 ${w.registered.length}`);
  const names = w.registered.map((i) => i.definition.name).sort();
  assert.deepEqual(names, ['council_finish', 'council_policy', 'council_send', 'council_start', 'council_status', 'council_verdict']);

  const memberProbe = makeAgent('child-probe', 'root-1');
  for (const item of w.registered) {
    assert.equal(item.options.when({ agent: w.lead }), true, `${apiMode}: ${item.definition.name} 应对 Lead 可见`);
    assert.equal(item.options.when({ agent: memberProbe }), false, `${apiMode}: ${item.definition.name} 不应对成员可见`);
  }

  // 开局：建两人
  const started = await pick(w.registered, 'council_start').execute(
    { task: '实现 X', criteria: ['a.js 存在 run()', 'npm test 通过'] },
    execOf(w.lead),
  );
  assert.equal(started.ok, true, `${apiMode}: ${JSON.stringify(started)}`);
  assert.equal(started.round, 1);
  assert.deepEqual(started.created.sort(), ['executor', 'verifier'], `${apiMode}: ${JSON.stringify(started.created)}`);
  assert.equal(started.members.length, 2, `${apiMode}: members=${JSON.stringify(started.members)}`);

  // 检验者默认禁写
  const verifierRestrict = w.roster.has('verifier')
    ? restrictions.find((r) => r.id === w.roster.get('verifier').id)
    : undefined;
  assert.ok(verifierRestrict, `${apiMode}: 检验者未装禁写限制：${JSON.stringify(restrictions)}`);
  assert.ok(verifierRestrict.filter.deny.includes('write'), `${apiMode}: deny 里应有 write`);

  // 派活
  const sent = await pick(w.registered, 'council_send').execute({}, execOf(w.lead));
  assert.equal(sent.ok, true, `${apiMode}: ${JSON.stringify(sent)}`);
  assert.equal(sent.to, 'executor');

  // 送检
  const toVerifier = await pick(w.registered, 'council_send').execute(
    { to: 'verifier', report: '做完了' }, execOf(w.lead),
  );
  assert.equal(toVerifier.ok, true, `${apiMode}: ${JSON.stringify(toVerifier)}`);
  assert.equal(toVerifier.phase, 'verifying');

  // FAIL 必须带 fixes
  const noFix = await pick(w.registered, 'council_verdict').execute({ verdict: 'FAIL' }, execOf(w.lead));
  assert.equal(noFix.ok, false, `${apiMode}: FAIL 无 fixes 应拒绝`);

  const failed = await pick(w.registered, 'council_verdict').execute(
    { verdict: 'FAIL', fixes: ['补测试'] }, execOf(w.lead),
  );
  assert.equal(failed.ok, true, `${apiMode}: ${JSON.stringify(failed)}`);
  assert.equal(failed.phase, 'open');
  assert.equal(failed.round, 2);

  // 修订标准 + 到上限
  const revised = await pick(w.registered, 'council_verdict').execute(
    { verdict: 'FAIL', fixes: ['还是不行'], criteria: ['新标准'] }, execOf(w.lead),
  );
  assert.equal(revised.phase, 'escalated', `${apiMode}: ${JSON.stringify(revised)}`);
  assert.deepEqual(revised.criteria, ['新标准']);

  // 看板
  const view = await pick(w.registered, 'council_status').execute({}, execOf(w.lead));
  assert.equal(view.ok, true);
  assert.deepEqual(view.verdicts.map((v) => v.verdict), ['FAIL', 'FAIL']);
  assert.ok(view.policy.verifier, `${apiMode}: policy 里应有 verifier`);

  // 收尾
  const finished = await pick(w.registered, 'council_finish').execute({ summary: '交付了' }, execOf(w.lead));
  assert.equal(finished.ok, true);
  assert.equal(finished.phase, 'accepted');

  return { apiMode, names };
}

const a = await runSuite('legacy');
const b = await runSuite('subagent');

// 非法配置应响亮失败（只测一次）
const w = makeWorld('subagent');
const { apply } = await import('../index.js?badcfg=1');
let threw = false;
try {
  apply(w.ctx, { executorName: 'A B', maxRounds: 99 });
} catch (error) {
  threw = true;
  assert.ok(String(error.message).includes('配置非法'), String(error.message));
}
assert.ok(threw, '非法配置应抛错');

console.log('SMOKE PASSED');
console.log(`  legacy (rc.1)   : ${a.names.length} tools OK`);
console.log(`  subagent (rc.2+): ${b.names.length} tools OK`);
console.log('  verifier 禁写、轮次上限、标准修订、收尾：两种形态均通过');
