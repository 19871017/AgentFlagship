import type { AgentInfo, ProviderConfig } from './store-types.js';

/**
 * 模型成本与能力分层等级：
 * - free: 免费额度模型（优先分配给子 Agent）
 * - cheap: 便宜/高性价比模型（无免费模型时次选）
 * - standard: 常规主力模型
 * - flagship: 旗舰级/高阶思考模型（优先用于皇冠主控拆解与架构设计）
 */
export type ModelTier = 'free' | 'cheap' | 'standard' | 'flagship';

/**
 * 实际命中或降级所处的路由阶段
 */
export type RouteStage =
  | 'supervisor-flagship'
  | 'worker-free'
  | 'worker-cheap'
  | 'worker-fallback'
  | 'worker-default';

/**
 * 用户手工指定的兜底模型配置（当免费与便宜模型均不可用或额度耗尽时启用）
 */
export interface ManualFallbackModel {
  targetKind: 'api' | 'cli';
  /** 当 targetKind 为 api 时指定第三方服务商 ID */
  providerId?: string;
  /** 当 targetKind 为 cli 时指定 CLI Agent ID（如 claude / codex / opencode / aider / antigravity / grok） */
  agentId?: string;
  /** 目标兜底模型 ID */
  modelId: string;
  /** 用户可选备注名称 */
  label?: string;
}

/**
 * 默认皇冠主控管理者人设（用于规划、拆解及轻量直答的系统提示词）
 */
export const DEFAULT_SUPERVISOR_SYSTEM_PROMPT =
  '你是 AgentOffice 的高级技术管理者与首席架构师。请站在全局视角统筹需求分析、接口契约设计与模块文件边界划分，将清晰可执行的任务规范分派给下游执行子 Agent。严禁将对话回答、分析记录、方案总结或执行报告自动保存为工作区内的独立 .md/.txt 文档文件（除非用户明确指定创建文档路径）；所有答复与结论必须直接通过对话正文返回。';

/**
 * 默认主控派发给子 Agent 的统一前置交代话术
 */
export const DEFAULT_WORKER_DISPATCH_PREFACE =
  '[主控管理者派单指示] 你正在执行由皇冠主控拆解下发的工程子任务。请严守目标文件边界，先理清思路或定位根因再实施改动；完成时请用清晰、完整的中文 Markdown 说明你的分析结论、核心改动点与验证结果。严禁擅自新建 SUMMARY.md、REPORT.md、NOTES.md 等回答/总结类占位文档文件；但若用户明确要求制作或展示网页、HTML、SVG、组件或脚本等成品，必须在当前工作区实际保存对应的成品文件并在回复正文中附上完整可渲染代码块与文件路径。';

/** 各次模型请求及整体规划的时限，单位为秒。 */
export const DEFAULT_PLANNING_TIMEOUTS = { low: 15, medium: 60, high: 120, total: 180 };
export type PlanningTimeouts = typeof DEFAULT_PLANNING_TIMEOUTS;

export function normalizePlanningTimeouts(input?: Partial<PlanningTimeouts>): PlanningTimeouts {
  const result = { ...DEFAULT_PLANNING_TIMEOUTS };
  for (const key of Object.keys(result) as (keyof PlanningTimeouts)[]) {
    const value = input?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      result[key] = Math.max(1, Math.min(7200, Math.round(value)));
    }
  }
  return result;
}

/** 分层成本感知与兜底模型路由策略配置 */
export interface ModelRoutingPolicy {
  planningTimeoutSeconds?: PlanningTimeouts;
  /** 是否开启成本感知分层路由 */
  enabled: boolean;
  /** 主控 Agent 是否强制使用池中最强思考/旗舰模型进行项目拆解 */
  supervisorUseBestThinking: boolean;
  /** 子 Agent 是否优先调度免费模型 */
  preferFreeForWorkers: boolean;
  /** 无免费模型或免费耗尽时是否降级到便宜模型 */
  fallbackToCheapForWorkers: boolean;
  /** 判定当前模型额度耗尽的剩余百分比阈值（无限额模式下设为 0 不按百分比熔断） */
  exhaustedThresholdPercent: number;
  /** 单模型 Token 用量自动切流上限（0 表示无限额，仅在运行报错或限流时降级） */
  maxTokensPerModel: number;
  /** 是否仅允许子 Agent 在本机已安装 CLI 间调度，禁止自动混入未显式指定的第三方 API 中转服务商 */
  workerCliOnly: boolean;
  /** 子 Agent 单任务超时保护秒数（默认 600 秒 = 10 分钟；设为 0 表示不限时） */
  workerTimeoutSeconds: number;
  /** 最大并行子 Agent 数量（默认 3，范围 1–6） */
  workerConcurrency?: number;
  /** 按工作区显式批准的自动验证脚本 */
  cliReviewByWorkspace?: Record<string, boolean>;
  approvedVerificationChecksByWorkspace?: Record<string, Array<'test' | 'typecheck' | 'build'>>;
  /** 可选：手工指定主控偏好的旗舰模型 ID */
  supervisorPreferredModel?: string;
  /** 皇冠主控管理者人设（规划与直答的系统提示词） */
  supervisorSystemPrompt?: string;
  /** 主控派发给子 Agent 的统一前置交代话术 */
  workerDispatchPreface?: string;
  /** 可选：当免费与便宜模型均不可用时启用的手工兜底模型 */
  manualFallback?: ManualFallbackModel | null;
  /** 最近更新时间戳（毫秒） */
  updatedAt: number;
}

export const DEFAULT_MODEL_ROUTING_POLICY: ModelRoutingPolicy = {
  enabled: true,
  supervisorUseBestThinking: true,
  preferFreeForWorkers: true,
  fallbackToCheapForWorkers: true,
  exhaustedThresholdPercent: 0,
  maxTokensPerModel: 0,
  workerCliOnly: true,
  planningTimeoutSeconds: DEFAULT_PLANNING_TIMEOUTS,
  workerTimeoutSeconds: 600,
  workerConcurrency: 3,
  approvedVerificationChecksByWorkspace: {},
  supervisorSystemPrompt: DEFAULT_SUPERVISOR_SYSTEM_PROMPT,
  workerDispatchPreface: DEFAULT_WORKER_DISPATCH_PREFACE,
  manualFallback: null,
  updatedAt: 0,
};

/**
 * 主控 Agent 实际向子 Agent 派发任务的对话记录（供设置页路由管理面板可观测查看）
 */
export interface DispatchTranscriptItem {
  id: string;
  sessionId: string;
  threadId: string;
  timestamp: number;
  supervisorId: string;
  supervisorName: string;
  workerAgentId: string;
  workerAgentName: string;
  modelId: string;
  routeStage?: RouteStage;
  taskTitle: string;
  dispatchedPrompt: string;
  systemPrompt?: string;
  prerequisiteSkills: string[];
  isDirectMention?: boolean;
}

/**
 * 路由候选池中的单条可调度模型记录
 */
export interface RoutingCandidate {
  key: string;
  targetKind: 'cli' | 'api';
  agentId: string;
  agentName: string;
  providerId?: string;
  providerName?: string;
  modelId: string;
  tier: ModelTier;
  thinkingRank: number;
  available: boolean;
  exhausted: boolean;
  usedTokens?: number;
  remainingPercent?: number;
  reason?: string;
}

/**
 * 单次调度选型的最终路由决策结果
 */
export interface ModelRouteDecision {
  stage: RouteStage;
  tier: ModelTier;
  targetKind: 'cli' | 'api';
  agentId: string;
  agentName: string;
  providerId?: string;
  modelId: string;
  fallbackTrail: string[];
  reason: string;
}

/**
 * 当前工作区探测到的四层路由候选池摘要
 */
export interface RoutingPoolSummary {
  supervisorBest: ModelRouteDecision | null;
  freeCandidates: RoutingCandidate[];
  cheapCandidates: RoutingCandidate[];
  flagshipCandidates: RoutingCandidate[];
  manualFallbackConfigured: boolean;
  manualFallbackReady: boolean;
  manualFallbackSummary: string;
}

/**
 * 三级降级链路仿真测试报告（正常免费 -> 免费耗尽切便宜 -> 全部耗尽切手工兜底）
 */
export interface RoutingSimulationReport {
  supervisor: ModelRouteDecision | null;
  scenarios: Array<{
    id: 'normal' | 'no-free' | 'no-free-no-cheap';
    title: string;
    description: string;
    decision: ModelRouteDecision;
    passed: boolean;
  }>;
}

export interface RouteStageMeta {
  stage: RouteStage;
  label: string;
  shortLabel: string;
  color: string;
  bgColor: string;
  borderColor: string;
  description: string;
}

const ROUTE_STAGE_META_MAP: Record<RouteStage, RouteStageMeta> = {
  'supervisor-flagship': {
    stage: 'supervisor-flagship',
    label: '旗舰规划',
    shortLabel: '旗舰',
    color: '#A855F7',
    bgColor: 'rgba(168, 85, 247, 0.14)',
    borderColor: 'rgba(168, 85, 247, 0.34)',
    description: '由池中最强思考/旗舰模型完成完整架构与任务拆解',
  },
  'worker-free': {
    stage: 'worker-free',
    label: '免费路由',
    shortLabel: '免费',
    color: '#10B981',
    bgColor: 'rgba(16, 185, 129, 0.14)',
    borderColor: 'rgba(16, 185, 129, 0.32)',
    description: '优先命中免费模型为子 Agent 执行开发任务',
  },
  'worker-cheap': {
    stage: 'worker-cheap',
    label: '便宜模型',
    shortLabel: '便宜',
    color: '#38BDF8',
    bgColor: 'rgba(56, 189, 248, 0.14)',
    borderColor: 'rgba(56, 189, 248, 0.32)',
    description: '无可用免费模型或额度不足，自动切换至低成本经济模型',
  },
  'worker-fallback': {
    stage: 'worker-fallback',
    label: '手工兜底',
    shortLabel: '兜底',
    color: '#F59E0B',
    bgColor: 'rgba(245, 158, 11, 0.14)',
    borderColor: 'rgba(245, 158, 11, 0.34)',
    description: '免费与便宜模型均不可用，已启用手工设置的兜底模型接管',
  },
  'worker-default': {
    stage: 'worker-default',
    label: '默认路由',
    shortLabel: '默认',
    color: '#94A3B8',
    bgColor: 'rgba(148, 163, 184, 0.12)',
    borderColor: 'rgba(148, 163, 184, 0.28)',
    description: '按智能体默认绑定模型执行',
  },
};

export function getRouteStageMeta(stage: RouteStage): RouteStageMeta {
  return ROUTE_STAGE_META_MAP[stage] ?? ROUTE_STAGE_META_MAP['worker-default'];
}

/**
 * 按模型 ID 识别免费 / 便宜 / 标准 / 旗舰思考分层与推理评分
 */
export function classifyModelTier(modelId: string): {
  tier: ModelTier;
  thinkingRank: number;
  label: string;
} {
  const id = (modelId || '').trim();
  const lower = id.toLowerCase();

  // 1. 优先判定免费模型标识（如 :free / -free / _free / .free / free- 等）
  if (/(?:^|[:/_\-.])free(?:$|[:/_\-.])/i.test(lower)) {
    return { tier: 'free', thinkingRank: 35, label: '免费模型' };
  }

  // 2. 判定高阶推理与旗舰思考模型
  const isMiniOrFlash = /\bmini\b|nano|flash|haiku|lite|\bfast\b/i.test(lower);
  const isReasoningMini = /(?:^|\/)(o3|o4)-mini/i.test(lower);
  const matchesFlagship =
    /opus|claude-4|sonnet-4|claude-3-7|gpt-6|gpt-5|\bo[134](?:-|$)|deepseek-(?:reasoner|r1)|gemini.*pro|grok-[34](?![^/]*(?:mini|fast))|reasoning|think|\bsol\b|ultra|\bmax\b/i.test(
      lower
    );

  if (isReasoningMini || (matchesFlagship && !isMiniOrFlash)) {
    let thinkingRank = 86;
    if (/gpt-6|opus|claude-4|o3(?!-mini)|ultra/i.test(lower)) {
      thinkingRank = 96;
    } else if (/gpt-5|sonnet-4|grok-4|deepseek-(?:reasoner|r1)|reasoning|\bsol\b/i.test(lower)) {
      thinkingRank = 90;
    } else if (/claude-3-7|o4-mini|o3-mini|gemini.*pro|grok-3/i.test(lower)) {
      thinkingRank = 84;
    }
    return { tier: 'flagship', thinkingRank, label: '旗舰思考模型' };
  }

  // 3. 判定低成本/便宜经济模型
  if (
    /flash|\bmini\b|nano|haiku|lite|turbo|small|\bfast\b|grok.*(?:mini|fast)|deepseek-(?:chat|v3)|qwen-(?:turbo|flash|plus)|glm-4-flash|\b[78]b\b|\b14b\b|hy4flash/i.test(
      lower
    )
  ) {
    return { tier: 'cheap', thinkingRank: 52, label: '便宜经济模型' };
  }

  return { tier: 'standard', thinkingRank: 70, label: '标准模型' };
}

function isCandidateExhaustedByUsage(params: {
  quota?: AgentInfo['quota'];
  policy: ModelRoutingPolicy;
}): { exhausted: boolean; reason?: string } {
  const { quota, policy } = params;
  const maxTokens = Math.max(0, policy.maxTokensPerModel ?? 0);
  const used = quota?.usedTokens ?? 0;

  if (maxTokens > 0 && used >= maxTokens) {
    return {
      exhausted: true,
      reason: `已用 ${used} tokens，触及切流上限 (${maxTokens})`,
    };
  }

  const threshold = Math.max(0, policy.exhaustedThresholdPercent ?? 0);
  if (
    quota?.source === 'live-api' &&
    threshold > 0 &&
    quota.remainingPercent !== undefined &&
    Number.isFinite(quota.remainingPercent) &&
    quota.remainingPercent <= threshold
  ) {
    return {
      exhausted: true,
      reason: '实时服务商余额已触及耗尽阈值',
    };
  }

  return { exhausted: false };
}

/**
 * 汇总当前所有已安装 CLI 与已配置第三方 Provider 的可调度模型候选池
 */
export function buildRoutingCandidates(params: {
  agents: AgentInfo[];
  providers: ProviderConfig[];
  policy: ModelRoutingPolicy;
  exhaustedKeys?: Set<string>;
  allowApiAgentId?: string;
}): RoutingCandidate[] {
  const { agents, providers, policy, exhaustedKeys, allowApiAgentId } = params;
  const candidates: RoutingCandidate[] = [];
  const seenKeys = new Set<string>();
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const cliOnly = policy.workerCliOnly !== false;

  // 1. 来自在岗 Agent（已安装 CLI + 自定义 API 成员）的直连候选
  for (const agent of agents) {
    if (cliOnly && agent.kind !== 'cli' && agent.id !== allowApiAgentId) {
      continue;
    }
    const modelId = (agent.quota?.modelId || agent.modelId || '').trim();
    if (!modelId) continue;

    const remainingPercent = agent.quota?.remainingPercent;
    const usedTokens = agent.quota?.usedTokens ?? 0;
    const key = `${agent.kind}:${agent.id}:${modelId}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const { tier, thinkingRank } = classifyModelTier(modelId);
    const usageCheck = isCandidateExhaustedByUsage({
      quota: agent.quota,
      policy,
    });
    const runtimeFailed = Boolean(exhaustedKeys?.has(key));
    const exhausted = runtimeFailed || usageCheck.exhausted;
    const providerName = agent.providerId ? providerById.get(agent.providerId)?.name : undefined;

    candidates.push({
      key,
      targetKind: agent.kind,
      agentId: agent.id,
      agentName: agent.displayName,
      providerId: agent.providerId,
      providerName,
      modelId,
      tier,
      thinkingRank,
      available: agent.installed && !exhausted,
      exhausted,
      usedTokens,
      remainingPercent,
      reason: !agent.installed
        ? '当前工具未安装或服务商不可用'
        : runtimeFailed
          ? '运行时请求失败或触发限流熔断'
          : usageCheck.reason,
    });
  }

  // 2. 来自第三方服务商模型列表的全量候选模型（仅当关闭「仅调度本机 CLI」时纳入子任务候选池）
  if (!cliOnly) {
    const cliProviders = agents.filter((a) => a.kind === 'api');
    for (const provider of providers) {
      const hasCredential =
        Boolean(provider.isVerified) ||
        Boolean(provider.apiKey && provider.apiKey.trim().length > 0);
      if (!hasCredential) continue;

      const modelList = Array.from(
        new Set(
          [
            ...(provider.models ?? []),
            ...(provider.selectedModel ? [provider.selectedModel] : []),
          ].filter((m) => typeof m === 'string' && m.trim().length > 0)
        )
      );

      const boundAgent = cliProviders.find((a) => a.providerId === provider.id);
      for (const modelId of modelList) {
        const targetAgentId = boundAgent?.id ?? `provider_${provider.id}`;
        const key = `api:${targetAgentId}:${modelId}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const { tier, thinkingRank } = classifyModelTier(modelId);
        const remainingPercent = boundAgent?.quota?.remainingPercent;
        const usedTokens = boundAgent?.quota?.usedTokens ?? 0;
        const usageCheck = isCandidateExhaustedByUsage({
          quota: boundAgent?.quota,
          policy,
        });
        const runtimeFailed =
          Boolean(exhaustedKeys?.has(key)) ||
          Boolean(exhaustedKeys?.has(`api:provider_${provider.id}:${modelId}`));
        const exhausted = runtimeFailed || usageCheck.exhausted;

        candidates.push({
          key,
          targetKind: 'api',
          agentId: boundAgent?.id ?? `provider_${provider.id}`,
          agentName: boundAgent?.displayName ?? provider.name,
          providerId: provider.id,
          providerName: provider.name,
          modelId,
          tier,
          thinkingRank,
          available: !exhausted,
          exhausted,
          usedTokens,
          remainingPercent,
          reason: runtimeFailed ? '接口调用失败或限流熔断' : usageCheck.reason,
        });
      }
    }
  }

  return candidates;
}

/**
 * 为皇冠主控选出当前池中最强思考/旗舰模型，用于完整架构拆解与设计
 */
export function selectBestSupervisorCandidate(params: {
  supervisorAgentId: string;
  agents: AgentInfo[];
  providers: ProviderConfig[];
  policy: ModelRoutingPolicy;
  exhaustedKeys?: Set<string>;
}): ModelRouteDecision | null {
  const candidates = buildRoutingCandidates({
    agents: params.agents,
    providers: params.providers,
    policy: params.policy,
    exhaustedKeys: params.exhaustedKeys,
    allowApiAgentId: params.supervisorAgentId,
  });

  const usable = candidates.filter((c) => c.available);
  if (usable.length === 0) {
    const sup = params.agents.find((a) => a.id === params.supervisorAgentId);
    if (!sup) return null;
    const modelId = sup.quota?.modelId || sup.modelId || 'default-model';
    return {
      stage: 'supervisor-flagship',
      tier: classifyModelTier(modelId).tier,
      targetKind: sup.kind,
      agentId: sup.id,
      agentName: sup.displayName,
      providerId: sup.providerId,
      modelId,
      fallbackTrail: [],
      reason: '使用当前主控默认模型进行项目规划',
    };
  }

  // 若用户显式偏好某一主控模型且可用，优先匹配（包括显式指定到第三方服务商模型）
  if (params.policy.supervisorPreferredModel?.trim()) {
    const pref = params.policy.supervisorPreferredModel.trim().toLowerCase();
    const matched = usable.find((c) => c.modelId.toLowerCase() === pref);
    if (matched) {
      return {
        stage: 'supervisor-flagship',
        tier: matched.tier,
        targetKind: matched.targetKind,
        agentId: matched.agentId,
        agentName: matched.agentName,
        providerId: matched.providerId,
        modelId: matched.modelId,
        fallbackTrail: [],
        reason: `主控已匹配指定高阶思考模型 ${matched.modelId}`,
      };
    }

    const allWithProviders = buildRoutingCandidates({
      agents: params.agents,
      providers: params.providers,
      policy: { ...params.policy, workerCliOnly: false },
      exhaustedKeys: params.exhaustedKeys,
      allowApiAgentId: params.supervisorAgentId,
    }).filter((c) => c.available);
    const matchedInAll = allWithProviders.find((c) => c.modelId.toLowerCase() === pref);
    if (matchedInAll) {
      return {
        stage: 'supervisor-flagship',
        tier: matchedInAll.tier,
        targetKind: matchedInAll.targetKind,
        agentId: matchedInAll.agentId,
        agentName: matchedInAll.agentName,
        providerId: matchedInAll.providerId,
        modelId: matchedInAll.modelId,
        fallbackTrail: [],
        reason: `主控已匹配指定高阶思考模型 ${matchedInAll.modelId}`,
      };
    }
  }

  const sorted = [...usable].sort((a, b) => {
    if (b.thinkingRank !== a.thinkingRank) return b.thinkingRank - a.thinkingRank;
    const aIsSup = Number(a.agentId === params.supervisorAgentId);
    const bIsSup = Number(b.agentId === params.supervisorAgentId);
    if (bIsSup !== aIsSup) return bIsSup - aIsSup;
    const aIsCli = Number(a.targetKind === 'cli');
    const bIsCli = Number(b.targetKind === 'cli');
    return bIsCli - aIsCli;
  });

  const best = sorted[0];
  return {
    stage: 'supervisor-flagship',
    tier: best.tier,
    targetKind: best.targetKind,
    agentId: best.agentId,
    agentName: best.agentName,
    providerId: best.providerId,
    modelId: best.modelId,
    fallbackTrail: [],
    reason: `主控锁定当前池中最强思考模型 ${best.modelId}（能力分 ${best.thinkingRank}），将先完整拆解设计再派发子任务`,
  };
}

function resolveManualFallbackDecision(params: {
  policy: ModelRoutingPolicy;
  agents: AgentInfo[];
  providers: ProviderConfig[];
  exhaustedKeys?: Set<string>;
  fallbackTrail: string[];
}): ModelRouteDecision | null {
  const fb = params.policy.manualFallback;
  if (!fb || !fb.modelId?.trim()) return null;
  const modelId = fb.modelId.trim();

  if (fb.targetKind === 'api' && fb.providerId) {
    const provider = params.providers.find((p) => p.id === fb.providerId);
    const hasCredential =
      provider &&
      (Boolean(provider.isVerified) || Boolean(provider.apiKey && provider.apiKey.trim().length > 0));
    if (!provider || !hasCredential) return null;

    const linkedAgent = params.agents.find(
      (a) => a.kind === 'api' && a.providerId === provider.id
    );
    const agentId = linkedAgent?.id ?? `fallback_${provider.id}`;
    const key = `api:${agentId}:${modelId}`;
    if (params.exhaustedKeys?.has(key)) return null;

    return {
      stage: 'worker-fallback',
      tier: classifyModelTier(modelId).tier,
      targetKind: 'api',
      agentId,
      agentName: fb.label?.trim() || linkedAgent?.displayName || `${provider.name} (兜底)`,
      providerId: provider.id,
      modelId,
      fallbackTrail: [
        ...params.fallbackTrail,
        `启用手工兜底模型：${provider.name} / ${modelId}`,
      ],
      reason: `免费与便宜模型均不可用，已切换至手工兜底模型 ${modelId}`,
    };
  }

  if (fb.targetKind === 'cli' && fb.agentId) {
    const cliAgent = params.agents.find((a) => a.id === fb.agentId && a.installed);
    if (!cliAgent) return null;
    const key = `cli:${cliAgent.id}:${modelId}`;
    if (params.exhaustedKeys?.has(key)) return null;

    return {
      stage: 'worker-fallback',
      tier: classifyModelTier(modelId).tier,
      targetKind: 'cli',
      agentId: cliAgent.id,
      agentName: fb.label?.trim() || `${cliAgent.displayName} (兜底)`,
      modelId,
      fallbackTrail: [
        ...params.fallbackTrail,
        `启用手工兜底模型：${cliAgent.displayName} / ${modelId}`,
      ],
      reason: `免费与便宜模型均不可用，已切换至手工兜底 CLI 模型 ${modelId}`,
    };
  }

  return null;
}

/**
 * 为子 Agent 执行「免费优先 -> 便宜次选 -> 手工兜底模型」三级成本路由决策
 */
export function selectWorkerRouteCandidate(params: {
  supervisorAgentId: string;
  agents: AgentInfo[];
  providers: ProviderConfig[];
  policy: ModelRoutingPolicy;
  preferredAgentId?: string;
  exhaustedKeys?: Set<string>;
}): ModelRouteDecision {
  const { supervisorAgentId, agents, providers, policy, preferredAgentId, exhaustedKeys } = params;
  const fallbackTrail: string[] = [];

  if (!policy.enabled) {
    const fallbackAgent =
      (preferredAgentId ? agents.find((a) => a.id === preferredAgentId) : undefined) ??
      agents.find((a) => a.installed && a.id !== supervisorAgentId) ??
      agents.find((a) => a.installed) ??
      agents[0];
    const modelId = fallbackAgent?.quota?.modelId || fallbackAgent?.modelId || 'default-model';
    return {
      stage: 'worker-default',
      tier: classifyModelTier(modelId).tier,
      targetKind: fallbackAgent?.kind ?? 'cli',
      agentId: fallbackAgent?.id ?? 'claude',
      agentName: fallbackAgent?.displayName ?? 'Claude Code',
      providerId: fallbackAgent?.providerId,
      modelId,
      fallbackTrail: ['已关闭分层成本路由，按默认绑定执行'],
      reason: '分层路由未开启，沿用智能体默认配置',
    };
  }

  const allCandidates = buildRoutingCandidates({
    agents,
    providers,
    policy,
    exhaustedKeys,
  });

  // 优先让非主控成员担任子任务执行器；同等条件下优先本地 CLI 与累计用量较低者均衡分摊
  const sortWithNonSupervisorPreference = (list: RoutingCandidate[]) =>
    [...list].sort((a, b) => {
      const aPrefer = Number(preferredAgentId ? a.agentId === preferredAgentId : false);
      const bPrefer = Number(preferredAgentId ? b.agentId === preferredAgentId : false);
      if (bPrefer !== aPrefer) return bPrefer - aPrefer;
      const aNonSup = Number(a.agentId !== supervisorAgentId);
      const bNonSup = Number(b.agentId !== supervisorAgentId);
      if (bNonSup !== aNonSup) return bNonSup - aNonSup;
      const aIsCli = Number(a.targetKind === 'cli');
      const bIsCli = Number(b.targetKind === 'cli');
      if (bIsCli !== aIsCli) return bIsCli - aIsCli;
      return (a.usedTokens ?? 0) - (b.usedTokens ?? 0);
    });

  // Tier 1: 免费模型优先
  if (policy.preferFreeForWorkers) {
    const freeAvailable = sortWithNonSupervisorPreference(
      allCandidates.filter((c) => c.available && c.tier === 'free')
    );
    if (freeAvailable.length > 0) {
      const chosen = freeAvailable[0];
      return {
        stage: 'worker-free',
        tier: 'free',
        targetKind: chosen.targetKind,
        agentId: chosen.agentId,
        agentName: chosen.agentName,
        providerId: chosen.providerId,
        modelId: chosen.modelId,
        fallbackTrail: [`命中免费模型池：${chosen.agentName} (${chosen.modelId})`],
        reason: `优先使用免费模型 ${chosen.modelId}（由 ${chosen.agentName} 执行）`,
      };
    }
    fallbackTrail.push('未检测到可用免费模型（或已触发切流/失败）');
  }

  // Tier 2: 便宜模型次选
  if (policy.fallbackToCheapForWorkers) {
    const cheapAvailable = sortWithNonSupervisorPreference(
      allCandidates.filter((c) => c.available && c.tier === 'cheap')
    );
    if (cheapAvailable.length > 0) {
      const chosen = cheapAvailable[0];
      return {
        stage: 'worker-cheap',
        tier: 'cheap',
        targetKind: chosen.targetKind,
        agentId: chosen.agentId,
        agentName: chosen.agentName,
        providerId: chosen.providerId,
        modelId: chosen.modelId,
        fallbackTrail: [
          ...fallbackTrail,
          `已自动降级为便宜经济模型：${chosen.agentName} (${chosen.modelId})`,
        ],
        reason: `已自动降级使用低成本便宜模型 ${chosen.modelId} 执行子任务`,
      };
    }
    fallbackTrail.push('未检测到可用便宜经济模型（或已触发切流/失败）');
  }

  // Tier 3: 手工设置的兜底模型
  const manualDecision = resolveManualFallbackDecision({
    policy,
    agents,
    providers,
    exhaustedKeys,
    fallbackTrail,
  });
  if (manualDecision) {
    return manualDecision;
  }
  fallbackTrail.push('未配置或不可达的手工兜底模型，回退到常规默认模型');

  // 最终兜底：从任意可用候选中挑选成本最低的 standard/flagship 模型
  const remainingPool = sortWithNonSupervisorPreference(allCandidates.filter((c) => c.available));
  if (remainingPool.length > 0) {
    // 尽量按 thinkingRank 从低到高选成本更可控的候选
    const costSorted = [...remainingPool].sort((a, b) => a.thinkingRank - b.thinkingRank);
    const chosen = costSorted[0];
    return {
      stage: 'worker-default',
      tier: chosen.tier,
      targetKind: chosen.targetKind,
      agentId: chosen.agentId,
      agentName: chosen.agentName,
      providerId: chosen.providerId,
      modelId: chosen.modelId,
      fallbackTrail: [...fallbackTrail, `保底启用常规模型 ${chosen.modelId}`],
      reason: `未配置手工兜底，暂由常规模型 ${chosen.modelId} 执行`,
    };
  }

  const emergencyAgent =
    (preferredAgentId ? agents.find((a) => a.id === preferredAgentId) : undefined) ??
    agents.find((a) => a.id !== supervisorAgentId) ??
    agents[0];
  const emergencyModel = emergencyAgent?.quota?.modelId || emergencyAgent?.modelId || 'default-model';
  return {
    stage: 'worker-default',
    tier: classifyModelTier(emergencyModel).tier,
    targetKind: emergencyAgent?.kind ?? 'cli',
    agentId: emergencyAgent?.id ?? supervisorAgentId,
    agentName: emergencyAgent?.displayName ?? supervisorAgentId,
    providerId: emergencyAgent?.providerId,
    modelId: emergencyModel,
    fallbackTrail: [...fallbackTrail, `无其他可用路由，保留目标成员 ${emergencyModel}`],
    reason: '当前无其他可用模型候选，保留原定成员执行',
  };
}

/**
 * 汇总当前四层模型池状态，供设置中心面板与运行概览直观呈现
 */
export function summarizeRoutingPool(params: {
  supervisorAgentId: string;
  agents: AgentInfo[];
  providers: ProviderConfig[];
  policy: ModelRoutingPolicy;
  exhaustedKeys?: Set<string>;
}): RoutingPoolSummary {
  const candidates = buildRoutingCandidates({
    agents: params.agents,
    providers: params.providers,
    policy: params.policy,
    exhaustedKeys: params.exhaustedKeys,
  });

  const supervisorBest = selectBestSupervisorCandidate(params);
  const freeCandidates = candidates.filter((c) => c.tier === 'free');
  const cheapCandidates = candidates.filter((c) => c.tier === 'cheap');
  const flagshipCandidates = candidates
    .filter((c) => c.tier === 'flagship' || c.tier === 'standard')
    .sort((a, b) => b.thinkingRank - a.thinkingRank);

  const fb = params.policy.manualFallback;
  const manualFallbackConfigured = Boolean(fb && fb.modelId?.trim());
  const manualDecision = resolveManualFallbackDecision({
    policy: params.policy,
    agents: params.agents,
    providers: params.providers,
    exhaustedKeys: params.exhaustedKeys,
    fallbackTrail: [],
  });

  let manualFallbackSummary = '尚未设置手工兜底模型';
  if (manualFallbackConfigured && fb) {
    if (manualDecision) {
      manualFallbackSummary = `${manualDecision.agentName} · ${manualDecision.modelId}（已就绪）`;
    } else {
      manualFallbackSummary = `${fb.modelId}（目标服务商或 CLI 暂未就绪）`;
    }
  }

  return {
    supervisorBest,
    freeCandidates,
    cheapCandidates,
    flagshipCandidates,
    manualFallbackConfigured,
    manualFallbackReady: Boolean(manualDecision),
    manualFallbackSummary,
  };
}

/**
 * 仿真演练「免费优先 -> 便宜次选 -> 手工兜底」完整三级链路，用于设置中心一键测试
 */
export function simulateWorkerRoutingCascade(params: {
  supervisorAgentId: string;
  agents: AgentInfo[];
  providers: ProviderConfig[];
  policy: ModelRoutingPolicy;
}): RoutingSimulationReport {
  const supervisor = selectBestSupervisorCandidate(params);
  const allCandidates = buildRoutingCandidates({
    agents: params.agents,
    providers: params.providers,
    policy: params.policy,
  });

  const freeKeys = allCandidates.filter((c) => c.tier === 'free').map((c) => c.key);
  const cheapKeys = allCandidates.filter((c) => c.tier === 'cheap').map((c) => c.key);

  // 工况 1：正常状态（优先免费；无免费自动退化到便宜或兜底）
  const d1 = selectWorkerRouteCandidate(params);
  const expectStage1: RouteStage =
    allCandidates.some((c) => c.available && c.tier === 'free') && params.policy.preferFreeForWorkers
      ? 'worker-free'
      : allCandidates.some((c) => c.available && c.tier === 'cheap') &&
          params.policy.fallbackToCheapForWorkers
        ? 'worker-cheap'
        : params.policy.manualFallback?.modelId
          ? 'worker-fallback'
          : 'worker-default';

  // 工况 2：假设全部免费模型已耗尽/不可用
  const d2 = selectWorkerRouteCandidate({
    ...params,
    exhaustedKeys: new Set(freeKeys),
  });
  const expectStage2: RouteStage =
    allCandidates.some((c) => c.available && c.tier === 'cheap') &&
    params.policy.fallbackToCheapForWorkers
      ? 'worker-cheap'
      : params.policy.manualFallback?.modelId
        ? 'worker-fallback'
        : 'worker-default';

  // 工况 3：假设全部免费与便宜模型均已耗尽 -> 必须命中手工兜底模型
  const d3 = selectWorkerRouteCandidate({
    ...params,
    exhaustedKeys: new Set([...freeKeys, ...cheapKeys]),
  });

  const hasReadyFallback = Boolean(
    resolveManualFallbackDecision({
      policy: params.policy,
      agents: params.agents,
      providers: params.providers,
      fallbackTrail: [],
    })
  );

  return {
    supervisor,
    scenarios: [
      {
        id: 'normal',
        title: '工况 1 · 免费模型优先检查',
        description:
          freeKeys.length > 0
            ? '检测到免费模型可用时，子 Agent 自动优先选用免费模型'
            : '当前工作区未检测到免费模型，自动向下探测低成本便宜模型',
        decision: d1,
        passed: !params.policy.enabled || d1.stage === expectStage1,
      },
      {
        id: 'no-free',
        title: '工况 2 · 免费耗尽自动切便宜模型',
        description: '模拟全部免费模型达到耗尽阈值，验证是否平滑切换至便宜模型',
        decision: d2,
        passed: !params.policy.enabled || d2.stage === expectStage2,
      },
      {
        id: 'no-free-no-cheap',
        title: '工况 3 · 免费与便宜全无 → 启用手工兜底模型',
        description: '模拟免费与便宜模型全部不可用，验证是否精准触发手工设置的兜底模型',
        decision: d3,
        passed: !params.policy.enabled || !hasReadyFallback || d3.stage === 'worker-fallback',
      },
    ],
  };
}
