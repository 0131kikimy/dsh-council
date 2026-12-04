// 循环决议 · Council —— 团队能力适配层
//
// DSH 在 0.2.2-rc.2 前后把 Agent Teams 重构了：
//
//   rc.1（旧）  @deepseek-ai/dsh-experimental-agent-team
//               ctx.agentTeams = { spawnTeammate, listMembers, sendMessage, membership, ... }
//               —— "名册"由 Team 自己持有。
//
//   rc.2+（新）  @deepseek-ai/dsh-agent-team
//               ctx.agentTeams = { isEnabled, setEnabled, createTask, getTask, listTasks, updateTask }
//               —— **名册和消息接口全部删除**：teammates 就是普通 subagent，
//               用 ctx.subagents.startActivation 创建、resolveName + sendMessage 联系、
//               listDescendants 列举。Team 只保留共享任务板。
//
// 本文件把两者收敛成同一组动作（ensure / list / send / findLive），
// 让上层 tools.js 不必关心跑在哪一版上。
//
// 重要（踩过一次）：**只用 ctx.get('name') 探测服务，绝不写 `?? ctx.agentName`**。
//   Cordis 的 ctx 有代理：访问一个未在 inject 里声明的服务属性会直接抛
//   `cannot get property "xxx" without inject`，而不是返回 undefined。
//   这个异常发生在 apply 期间，会让整个插件 fiberPhase=failed（静默不注册工具）。
//   optional 服务必须走 ctx.get()。
//
// 注意：新版的 Team 任务板需要用户在根会话里打开 "Use Agent Teams" 才有 team_task_* 工具；
// 但 **创建 subagent 不需要那个开关**，所以 council 在新版下反而少一个依赖。

/** 根 Agent 名字（与 subagent 运行时一致）。 */
export const ROOT_AGENT_NAME = 'lead';

/**
 * 探测当前宿主可用的团队能力。
 * @param {object} ctx - 插件上下文。
 * @returns {'legacy'|'subagent'|'none'} 可用形态。
 */
export function detectTeamMode(ctx) {
  const teams = ctx.get?.('agentTeams');
  if (typeof teams?.spawnTeammate === 'function' && typeof teams?.listMembers === 'function') {
    return 'legacy';
  }
  const subagents = ctx.get?.('subagents');
  if (typeof subagents?.startActivation === 'function' && typeof subagents?.listDescendants === 'function') {
    return 'subagent';
  }
  return 'none';
}

/**
 * 生成可读的"为什么不可用"说明——不再把 API 改版误报成"没安装"。
 * @param {object} ctx - 插件上下文。
 * @returns {string} 面向模型的错误说明。
 */
export function unavailableReason(ctx) {
  const teams = ctx.get?.('agentTeams');
  const subagents = ctx.get?.('subagents');
  const hasSubagentApi = typeof subagents?.startActivation === 'function';

  // subagents 服务存在但形态不对：才是真正的接口版本问题
  if (subagents && !hasSubagentApi) {
    return [
      'subagent 服务接口版本不匹配：ctx.subagents 存在但没有 startActivation/listDescendants。',
      '请升级 DSH 到 0.2.2-rc.2 之后、且带 dsh-subagent 的版本，或换用适配旧接口的 dsh-council。',
    ].join('');
  }

  // agentTeams 是 rc.2+ 的任务板残留（正常），但 subagents 还没上线 —— 多半是冷启动未就绪
  if (teams && typeof teams.spawnTeammate !== 'function' && !subagents) {
    return [
      '团队能力尚未就绪：检测到 rc.2+ 的 agentTeams（任务板），但 ctx.subagents 还没上线。',
      '这通常是 DSH 冷启动时服务注册晚于插件；稍等片刻重试即可，或确认 @deepseek-ai/dsh-subagent 已挂载。',
    ].join('');
  }

  return [
    '当前 profile 没有可用的团队能力：既没有 rc.1 的 ctx.agentTeams.spawnTeammate，',
    '也没有 rc.2+ 的 ctx.subagents 服务。请确认 @deepseek-ai/dsh-subagent 已挂载，然后重开会话。',
  ].join('');
}

/**
 * 团队能力桥接：把新旧两套 API 收敛成同形动作。
 */
export class TeamBridge {
  /**
   * @param {object} options - 依赖。
   * @param {object} options.ctx - 插件上下文。
   * @param {(message: string, level?: string) => void} options.log - 日志。
   */
  constructor(options) {
    this.ctx = options.ctx;
    this.log = options.log ?? (() => {});
  }

  /**
   * 当前形态——**每次现探测，绝不缓存**。
   *
   * 为什么：DSH 冷启动时，能力型服务（subagents / agentTeams）可能比本插件晚就绪。
   * 若在构造时探测一次就缓存，启动瞬间会被记为 `none`，之后永远不可用——
   * 表现就是"重启后循环决议无法启动，禁用再启用就好了"。
   * 动态探测让服务一上线就自动恢复，不需要用户手动 reload 插件。
   */
  get mode() {
    return detectTeamMode(this.ctx);
  }

  /** 当前形态。 */
  get kind() {
    return this.mode;
  }

  /** 是否可用。 */
  get available() {
    return this.mode !== 'none';
  }

  /** 取服务引用（每次现取，避免 HMR 后拿到旧对象）。 */
  teams() {
    return this.ctx.get?.('agentTeams');
  }

  /** 取 subagent 服务引用。 */
  subagents() {
    return this.ctx.get?.('subagents');
  }

  /**
   * 列举成员（不含根）。
   * @param {object} lead - 根 Agent。
   * @returns {Promise<Array<{name: string, id: string, status: string, description?: string}>>}
   */
  async list(lead) {
    const mode = this.mode;
    if (mode === 'legacy') {
      const teams = this.teams();
      if (typeof teams?.listMembers !== 'function') return [];
      try {
        return teams.listMembers(lead)
          .filter((row) => row.role !== 'lead')
          .map((row) => ({
            name: row.name,
            id: row.id,
            status: row.status ?? 'inactive',
            ...(row.description === undefined ? {} : { description: row.description }),
          }));
      } catch {
        return [];
      }
    }
    if (mode === 'subagent') {
      const subagents = this.subagents();
      if (typeof subagents?.listDescendants !== 'function') return [];
      let rows;
      try {
        rows = await subagents.listDescendants(lead.id, AbortSignal.timeout(15000));
      } catch {
        return [];
      }
      const out = [];
      for (const entry of rows) {
        if (entry.kind === 'diagnostic') continue;
        // 只认可续跑的成员；一次性/外部子代理不参与循环。
        if (entry.mode !== 'continuable') continue;
        const name = entry.path ?? entry.id;
        const live = this.ctx.agents?.get?.(entry.id);
        out.push({
          name,
          id: entry.id,
          status: live?.status === 'running' ? 'running' : 'inactive',
          ...(entry.label === undefined ? {} : { description: entry.label }),
        });
      }
      return out;
    }
    return [];
  }

  /**
   * 把成员名解析成 Session id。
   * @param {object} lead - 根 Agent。
   * @param {string} name - 成员名。
   * @returns {Promise<string|undefined>} id；找不到返回 undefined。
   */
  async resolveId(lead, name) {
    const mode = this.mode;
    if (name === ROOT_AGENT_NAME) return lead.id;
    if (mode === 'legacy') {
      const row = (await this.list(lead)).find((item) => item.name === name);
      return row?.id;
    }
    if (mode === 'subagent') {
      const subagents = this.subagents();
      if (typeof subagents?.resolveName !== 'function') return undefined;
      try {
        return await subagents.resolveName(lead, name, AbortSignal.timeout(15000));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * 找到成员对应的 live Agent（用于挂工具限制）。
   * @param {object} lead - 根 Agent。
   * @param {string} name - 成员名。
   * @returns {Promise<object|undefined>} live Agent。
   */
  async findLive(lead, name) {
    const id = await this.resolveId(lead, name);
    if (id === undefined) return undefined;
    return this.ctx.agents?.get?.(id);
  }

  /**
   * 创建一位成员。
   * @param {object} lead - 根 Agent。
   * @param {{name: string, description: string, prompt: string, context: 'fresh'|'fork',
   *          freshProvider: string, forkProvider: string}} spec - 成员定义。
   * @returns {Promise<{name: string, id: string}>} 创建结果。
   */
  async spawn(lead, spec) {
    const mode = this.mode;
    const provider = spec.context === 'fork' ? spec.forkProvider : spec.freshProvider;
    const prompt = [{ type: 'text', text: spec.prompt }];

    if (mode === 'legacy') {
      const teams = this.teams();
      const result = await teams.spawnTeammate(lead, {
        name: spec.name,
        description: spec.description,
        prompt,
        context: spec.context,
        provider,
        signal: AbortSignal.timeout(120000),
      });
      return { name: result?.member?.name ?? spec.name, id: result?.member?.id ?? '' };
    }

    if (mode === 'subagent') {
      const subagents = this.subagents();
      const activation = await subagents.startActivation({
        provider,
        label: spec.description,
        name: spec.name,
        prompt,
        parent: lead,
        signal: AbortSignal.timeout(120000),
        delivery: 'parent',
      });
      return { name: activation?.name ?? spec.name, id: activation?.childId ?? '' };
    }

    throw new Error(unavailableReason(this.ctx));
  }

  /**
   * 给成员发一条消息。
   * @param {object} lead - 根 Agent。
   * @param {string} name - 成员名。
   * @param {string} text - 正文。
   * @returns {Promise<void>} 送达即返回。
   */
  async send(lead, name, text) {
    const mode = this.mode;
    const content = [{ type: 'text', text }];

    if (mode === 'legacy') {
      const teams = this.teams();
      await teams.sendMessage(lead, { target: name, content, signal: AbortSignal.timeout(30000) });
      return;
    }

    if (mode === 'subagent') {
      const subagents = this.subagents();
      const id = await this.resolveId(lead, name);
      if (id === undefined) {
        throw new Error(`找不到名为 ${name} 的成员；先确认它已创建（council_start 之后用 council_status 查看名册）。`);
      }
      await subagents.sendMessage(lead, id, content, { signal: AbortSignal.timeout(30000) });
      return;
    }

    throw new Error(unavailableReason(this.ctx));
  }

  /**
   * 打断某位成员当前回合（尽力而为，失败不抛）。
   * @param {object} lead - 根 Agent。
   * @param {string} name - 成员名。
   * @returns {Promise<boolean>} 是否已发出打断。
   */
  async interrupt(lead, name) {
    const mode = this.mode;
    try {
      if (mode === 'legacy') {
        const teams = this.teams();
        if (typeof teams?.interrupt !== 'function') return false;
        teams.interrupt(lead, name);
        return true;
      }
      if (mode === 'subagent') {
        const subagents = this.subagents();
        if (typeof subagents?.interrupt !== 'function') return false;
        const id = await this.resolveId(lead, name);
        if (id === undefined) return false;
        subagents.interrupt(id, { kind: 'ancestor', agent: lead });
        return true;
      }
    } catch {
      // 打断是可选能力，失败不影响主流程。
    }
    return false;
  }
}
