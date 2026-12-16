import type { PluginRegistry } from './plugin-registry.js';
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type {
  ExecutionReceipt,
  ModelRouteDecision,
  PlanPayload,
  ProposedTask,
  SkillItem,
  ThinkingLevel,
  ThinkingMode,
  ThreadNode,
} from '@agent-office/shared';
import { getAgentHubRootDir } from '../db/database.js';
import { appendKernelLog } from '../utils/logger.js';

export interface MatchSkillToolInput {
  sessionId?: string;
  taskDescription: string;
  explicitSkillName?: string;
  workspacePath?: string;
}

export interface ProposePlanToolInput {
  sessionId: string;
  planMarkdown: string;
  proposedTasks: ProposedTask[];
  skillName?: string;
  prerequisiteSkills?: string[];
  thinkingLevel?: ThinkingLevel;
  thinkingMode?: ThinkingMode;
  complexityScore?: number;
  thinkingReason?: string;
  routingDecision?: ModelRouteDecision;
  workerRoutePreview?: ModelRouteDecision;
}

export interface DispatchWorkerToolInput {
  sessionId: string;
  agentId: string;
  taskTitle: string;
  executionSpec: string;
  targetFiles: string[];
}

export interface InspectVerifyToolInput {
  threadId: string;
}

export interface SearchHistoryToolInput {
  sessionId?: string;
  query: string;
  dateHint?: string;
  includeCrossSession?: boolean;
  limit?: number;
}

export interface ReadHistoryMessageToolInput {
  messageId: string;
  neighborRadius?: number;
}

export interface GetRepoMapToolInput {
  workspacePath?: string;
  focusDir?: string;
  query?: string;
  maxChars?: number;
}

export interface FindSymbolToolInput {
  query: string;
  workspacePath?: string;
  kind?: string;
  filePrefix?: string;
  limit?: number;
}

export interface ReadSymbolBodyToolInput {
  filePath: string;
  symbolName?: string;
  startLine?: number;
  endLine?: number;
  contextLines?: number;
  workspacePath?: string;
}

export interface FindReferencesToolInput {
  symbolName: string;
  workspacePath?: string;
  limit?: number;
}

export interface GetProjectBlueprintToolInput {
  workspacePath?: string;
  force?: boolean;
}

/**
 * 统一工具调度器契约：同时供本地 MCP Server 与内核 Orchestrator 复用
 */
export interface SupervisorToolHandlers {
  matchAndLoadSkill: (input: MatchSkillToolInput) => Promise<SkillItem | null>;
  listPrerequisiteSkills?: (role?: 'supervisor' | 'worker', workspacePath?: string, sessionId?: string) => SkillItem[];
  proposeExecutionPlan: (input: ProposePlanToolInput) => Promise<PlanPayload>;
  dispatchWorker: (input: DispatchWorkerToolInput) => Promise<ThreadNode>;
  inspectAndVerify: (input: InspectVerifyToolInput) => Promise<ExecutionReceipt>;
  searchConversationHistory?: (input: SearchHistoryToolInput) => Promise<{
    total: number;
    results: Array<{
      messageId: string;
      sessionId: string;
      sessionTitle?: string;
      type: string;
      senderName?: string;
      timestamp: number;
      timeText: string;
      excerpt: string;
      fullLength: number;
    }>;
  }>;
  readHistoryMessage?: (input: ReadHistoryMessageToolInput) => Promise<{
    found: boolean;
    sessionTitle?: string;
    targetMessageId?: string;
    messages: Array<{
      messageId: string;
      type: string;
      senderName?: string;
      timestamp: number;
      timeText: string;
      content: string;
      isTarget: boolean;
    }>;
  }>;
  getRepoMap?: (input: GetRepoMapToolInput) => Promise<{
    workspacePath: string;
    map: string;
    shownFiles: number;
    stats: {
      fileCount: number;
      symbolCount: number;
      edgeCount: number;
      lastIndexedAt: number | null;
    };
  }>;
  findSymbol?: (input: FindSymbolToolInput) => Promise<{
    workspacePath: string;
    total: number;
    symbols: Array<{
      name: string;
      qualifiedName: string;
      kind: string;
      relPath: string;
      startLine: number;
      endLine: number;
      exported: boolean;
      signature: string;
      docSummary: string;
    }>;
  }>;
  readSymbolBody?: (input: ReadSymbolBodyToolInput) => Promise<{
    found: boolean;
    workspacePath: string;
    relPath: string;
    symbolName?: string;
    startLine: number;
    endLine: number;
    totalLines: number;
    truncated: boolean;
    content: string;
    error?: string;
  }>;
  findReferences?: (input: FindReferencesToolInput) => Promise<{
    workspacePath: string;
    symbolName: string;
    definitions: Array<{
      name: string;
      qualifiedName: string;
      kind: string;
      relPath: string;
      startLine: number;
      endLine: number;
      signature: string;
    }>;
    importEdges: Array<{
      sourceRelPath: string;
      targetSpecifier: string;
      resolvedRelPath: string | null;
      importedNames: string[];
    }>;
    references: Array<{
      relPath: string;
      line: number;
      snippet: string;
      matchType: string;
    }>;
  }>;
  getProjectBlueprint?: (input: GetProjectBlueprintToolInput) => Promise<{
    workspacePath: string;
    techStack: string[];
    packageManager: string;
    scripts: Record<string, string>;
    moduleMap: Array<{ name: string; fileCount: number; entries: string[] }>;
    conventions: string[];
    blueprintMarkdown: string;
    updatedAt: number;
  }>;
}

const ProposedTaskSchema = z.object({
  id: z.string().optional(),
  agentId: z.string().describe('目标执行智能体 ID，如 claude / codex / opencode / aider / antigravity / grok / cursor / codebuddy / gemini / qwen / kimi / copilot / api_xxx'),
  agentName: z.string().optional().describe('智能体展示名称'),
  title: z.string().describe('子任务标题'),
  executionSpec: z.string().describe('详细执行规范与验收要求'),
  targetFiles: z.array(z.string()).default([]).describe('预期改动的文件路径列表'),
  estimatedOrder: z.number().optional(),
});

/**
 * AgentOffice 本地 MCP Server（仅向当前皇冠主控暴露指挥棒工具）
 */
export class AgentOfficeMcpServer {
  readonly mcp: McpServer;

  constructor(private readonly handlers: SupervisorToolHandlers, private readonly plugins: PluginRegistry) {
    this.mcp = new McpServer({
      name: 'agent-office-supervisor',
      version: '0.4.0',
    });
    this.registerCoreTools();
  }

  private registerCoreTools(): void {
    this.mcp.registerTool(
      'match_and_load_skill',
      {
        description:
          '检索 ~/.agenthub/skills/*.md 及当前工作区 .agenthub/skills/*.md 技能库，返回最匹配的 SOP 思考框架与生效中的前置技能。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          task_description: z.string().describe('用户原始任务描述或文档摘要'),
          explicit_skill_name: z.string().optional().describe('用户通过 /skill: 指定加载的技能名称'),
        },
      },
      async (args) => this.plugins.invoke('match_and_load_skill',args,async (workspace) => {
        const skill = await this.handlers.matchAndLoadSkill({
          sessionId:args.session_id,workspacePath:workspace,
          taskDescription: args.task_description,
          explicitSkillName: args.explicit_skill_name,
        });
        const prerequisites = (this.handlers.listPrerequisiteSkills?.('supervisor',workspace,args.session_id) ?? []).map(
          (p) => ({
            id: p.id,
            name: p.name,
            scope: p.prerequisiteScope ?? 'both',
            content: p.content,
          })
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                skill
                  ? {
                      matched: true,
                      id: skill.id,
                      name: skill.name,
                      description: skill.description,
                      content: skill.content,
                      prerequisites,
                    }
                  : {
                      matched: false,
                      prerequisites,
                    },
                null,
                2
              ),
            },
          ],
        };
      })
    );

    this.mcp.registerTool(
      'propose_execution_plan',
      {
        description:
          '在方案确认模式下向指挥舱提交完善后的《技术执行方案书》与子任务拆解清单，等待用户确认拍板。',
        inputSchema: {
          session_id: z.string().describe('当前会话 ID'),
          plan_markdown: z.string().describe('完整 Markdown 技术执行方案书'),
          proposed_tasks: z.array(ProposedTaskSchema).describe('拆解后的拟派发子任务列表'),
          skill_name: z.string().optional().describe('挂载的 Skill 名称'),
        },
      },
      async (args) => this.plugins.invoke('propose_execution_plan',args,async () => {
        const normalizedTasks: ProposedTask[] = args.proposed_tasks.map((t, idx) => ({
          id: t.id || `task_${idx + 1}`,
          agentId: t.agentId,
          agentName: t.agentName,
          title: t.title,
          executionSpec: t.executionSpec,
          targetFiles: t.targetFiles,
          estimatedOrder: t.estimatedOrder ?? idx + 1,
        }));
        const plan = await this.handlers.proposeExecutionPlan({
          sessionId: args.session_id,
          planMarkdown: args.plan_markdown,
          proposedTasks: normalizedTasks,
          skillName: args.skill_name,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ok: true, planId: plan.planId, status: plan.status }),
            },
          ],
        };
      })
    );

    this.mcp.registerTool(
      'dispatch_worker',
      {
        description:
          '为子 Agent 分配独立工作区与 Git Worktree，以纯净无 MCP 模式启动并执行子任务。',
        inputSchema: {
          session_id: z.string().describe('当前会话 ID'),
          agent_id: z.string().describe('目标执行智能体 ID'),
          task_title: z.string().describe('子任务标题'),
          execution_spec: z.string().describe('详细执行规范'),
          target_files: z.array(z.string()).default([]).describe('目标改动文件路径清单'),
        },
      },
      async (args) => this.plugins.invoke('dispatch_worker',args,async () => {
        const thread = await this.handlers.dispatchWorker({
          sessionId: args.session_id,
          agentId: args.agent_id,
          taskTitle: args.task_title,
          executionSpec: args.execution_spec,
          targetFiles: args.target_files,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                threadId: thread.id,
                status: thread.status,
                worktreePath: thread.worktreePath,
              }),
            },
          ],
        };
      })
    );

    this.mcp.registerTool(
      'inspect_and_verify',
      {
        description:
          '子 Agent 执行完成后抓取工作区 git diff 与校验输出；若未达标可触发最多 3 次自动返工，达标则生成验收回执。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          thread_id: z.string().describe('子任务线程 ID'),
        },
      },
      async (args) => this.plugins.invoke('inspect_and_verify',args,async () => {
        const receipt = await this.handlers.inspectAndVerify({
          threadId: args.thread_id,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(receipt, null, 2),
            },
          ],
        };
      })
    );

    this.mcp.registerTool(
      'search_conversation_history',
      {
        description:
          '从 ~/.agenthub/history.db 全量历史归档中检索早期对话原文（支持 FTS5 全文检索、时间提示如“昨天”“12月6日”及同工作区跨会话检索），用于精确找回被压缩摘要省略的历史记录。',
        inputSchema: {
          query: z.string().describe('检索关键词或核心问题短语，如“a股走势预测”'),
          session_id: z.string().min(1).describe('当前会话 ID'),
          date_hint: z.string().optional().describe('可选日期线索，如“昨天”“昨晚”“前天”“12月6日”'),
          include_cross_session: z
            .boolean()
            .optional()
            .default(true)
            .describe('是否同时检索同一工作区的其他历史会话，默认 true'),
          limit: z.number().int().min(1).max(20).optional().default(8).describe('最多返回条数'),
        },
      },
      async (args) => this.plugins.invoke('search_conversation_history',args,async () => {
        if (!this.handlers.searchConversationHistory) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '历史检索处理器未挂载' }) }],
          };
        }
        const res = await this.handlers.searchConversationHistory({
          query: args.query,
          sessionId: args.session_id,
          dateHint: args.date_hint,
          includeCrossSession: args.include_cross_session,
          limit: args.limit,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );

    this.mcp.registerTool(
      'read_history_message',
      {
        description:
          '根据 search_conversation_history 返回的 messageId 读取历史对话的完整未截断原文及其前后邻近问答上下文。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          message_id: z.string().describe('目标历史消息 ID'),
          neighbor_radius: z
            .number()
            .int()
            .min(0)
            .max(5)
            .optional()
            .default(1)
            .describe('前后附带的邻近对话条数，默认 1'),
        },
      },
      async (args) => this.plugins.invoke('read_history_message',args,async () => {
        if (!this.handlers.readHistoryMessage) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '历史原文读取器未挂载' }) }],
          };
        }
        const res = await this.handlers.readHistoryMessage({
          messageId: args.message_id,
          neighborRadius: args.neighbor_radius,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );

    this.mcp.registerTool(
      'get_repo_map',
      {
        description:
          '获取工作区增量 AST 代码骨架图（文件路径、核心函数/类/接口签名与精准行号），用于以极低 Token 快速把握项目全貌而不必整文件读取。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          workspace_path: z.string().optional().describe('可选工作区目录，默认当前活跃会话工作区'),
          focus_dir: z.string().optional().describe('聚焦相对子目录，例如 packages/kernel/src/supervisor'),
          query: z.string().optional().describe('按相关性加权的关键词或任务描述'),
          max_chars: z.number().int().min(800).max(20000).optional().default(6000).describe('最大返回字符数'),
        },
      },
      async (args) => this.plugins.invoke('get_repo_map',args,async (workspace) => {
        if (!this.handlers.getRepoMap) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '代码骨架索引器未挂载' }) }],
          };
        }
        const res = await this.handlers.getRepoMap({
          workspacePath: workspace,
          focusDir: args.focus_dir,
          query: args.query,
          maxChars: args.max_chars,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );

    this.mcp.registerTool(
      'find_symbol',
      {
        description:
          '按符号名称、类方法（如 Orchestrator.buildWorkerPrompt）或关键词检索定义所在文件路径、精确起止行号与签名。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          query: z.string().describe('符号名称或检索关键词'),
          workspace_path: z.string().optional().describe('可选工作区目录'),
          kind: z.string().optional().describe('可选符号类型过滤，如 function / class / method / interface / type'),
          file_prefix: z.string().optional().describe('可选相对路径前缀过滤，如 packages/kernel/'),
          limit: z.number().int().min(1).max(50).optional().default(15).describe('最多返回条数'),
        },
      },
      async (args) => this.plugins.invoke('find_symbol',args,async (workspace) => {
        if (!this.handlers.findSymbol) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '符号检索引擎未挂载' }) }],
          };
        }
        const res = await this.handlers.findSymbol({
          query: args.query,
          workspacePath: workspace,
          kind: args.kind,
          filePrefix: args.file_prefix,
          limit: args.limit,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );

    this.mcp.registerTool(
      'read_symbol_body',
      {
        description:
          '精准读取指定文件中目标函数/类/接口本身或起止行号范围内的带行号源码切片（避免读取整文件浪费 Token）。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          file_path: z.string().describe('相对工作区的文件路径'),
          symbol_name: z.string().optional().describe('目标符号名称（如 buildWorkerPrompt 或 Orchestrator.buildWorkerPrompt）'),
          start_line: z.number().int().min(1).optional().describe('若不按符号名定位，可指定起始行号（1-based）'),
          end_line: z.number().int().min(1).optional().describe('可选结束行号'),
          context_lines: z.number().int().min(0).max(30).optional().default(2).describe('上下附带上下文行数，默认 2'),
          workspace_path: z.string().optional().describe('可选工作区目录'),
        },
      },
      async (args) => this.plugins.invoke('read_symbol_body',args,async (workspace) => {
        if (!this.handlers.readSymbolBody) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '源码切片读取器未挂载' }) }],
          };
        }
        const res = await this.handlers.readSymbolBody({
          filePath: args.file_path,
          symbolName: args.symbol_name,
          startLine: args.start_line,
          endLine: args.end_line,
          contextLines: args.context_lines,
          workspacePath: workspace,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );

    this.mcp.registerTool(
      'find_references',
      {
        description:
          '查找某个符号在工作区中的全部定义位置、模块 import 依赖边及各处引用行号与代码片段。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          symbol_name: z.string().describe('精确符号名，例如 initDatabase 或 buildWorkerPrompt'),
          workspace_path: z.string().optional().describe('可选工作区目录'),
          limit: z.number().int().min(1).max(80).optional().default(30).describe('最多返回引用条数'),
        },
      },
      async (args) => this.plugins.invoke('find_references',args,async (workspace) => {
        if (!this.handlers.findReferences) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '引用分析器未挂载' }) }],
          };
        }
        const res = await this.handlers.findReferences({
          symbolName: args.symbol_name,
          workspacePath: workspace,
          limit: args.limit,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );

    this.mcp.registerTool(
      'get_project_blueprint',
      {
        description:
          '获取工作区持久化项目架构蓝图（技术栈、包管理器、标准 build/typecheck/test/dev 脚本、模块目录入口及已置顶工程避坑规范）。',
        inputSchema: {
          session_id: z.string().min(1).describe('调用所归属的当前会话 ID'),
          workspace_path: z.string().optional().describe('可选工作区目录，默认当前活跃会话工作区'),
          force: z.boolean().optional().default(false).describe('是否强制刷新重构蓝图'),
        },
      },
      async (args) => this.plugins.invoke('get_project_blueprint',args,async (workspace) => {
        if (!this.handlers.getProjectBlueprint) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: '项目蓝图服务未挂载' }) }],
          };
        }
        const res = await this.handlers.getProjectBlueprint({
          workspacePath: workspace,
          force: args.force,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      })
    );
  }

  /**
   * 供外部主控进程通过 stdio 挂载 MCP Server
   */
  async connectStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.mcp.connect(transport);
  }

  /**
   * 统一 Dispatcher：供内核 Orchestrator 直接复用 4 个核心工具
   */
  getDispatcher(): SupervisorToolHandlers {
    return this.handlers;
  }

  /**
   * 仅为当前皇冠主控生成 MCP 挂载描述文件（子 Agent 严禁挂载）
   */
  ensureSupervisorMcpConfigFile(kernelEntryPath: string): string {
    const mcpDir = path.join(getAgentHubRootDir(), 'mcp');
    if (!fs.existsSync(mcpDir)) {
      fs.mkdirSync(mcpDir, { recursive: true });
    }
    const configPath = path.join(mcpDir, 'supervisor-mcp.json');

    let command = process.execPath;
    let args: string[] = [kernelEntryPath, '--mcp-stdio'];

    if (kernelEntryPath.endsWith('.ts')) {
      const compiledDistEntry = path.resolve(
        path.dirname(kernelEntryPath),
        '..',
        'dist',
        'index.js'
      );
      if (fs.existsSync(compiledDistEntry)) {
        args = [compiledDistEntry, '--mcp-stdio'];
      } else {
        // 若尚未构建 dist/index.js，优先保留既有且指向有效 .js 入口的配置文件（例如桌面打包版写入的配置）
        if (fs.existsSync(configPath)) {
          try {
            const existingRaw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
              mcpServers?: {
                'agent-office-supervisor'?: {
                  command?: string;
                  args?: string[];
                };
              };
            };
            const existingEntry =
              existingRaw?.mcpServers?.['agent-office-supervisor']?.args?.[0];
            if (
              typeof existingEntry === 'string' &&
              existingEntry.endsWith('.js') &&
              fs.existsSync(existingEntry)
            ) {
              appendKernelLog(
                'INFO',
                'MCP',
                `跳过以 .ts 覆写有效的 .js supervisor-mcp.json 入口: ${existingEntry}`
              );
              return configPath;
            }
          } catch {
            // 忽略解析失败，继续走回退策略
          }
        }

        const localTsxBin = path.resolve(
          path.dirname(kernelEntryPath),
          '..',
          'node_modules',
          '.bin',
          process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
        );
        if (fs.existsSync(localTsxBin)) {
          command = localTsxBin;
          args = [kernelEntryPath, '--mcp-stdio'];
        }
        appendKernelLog(
          'WARN',
          'MCP',
          `内核以 .ts 源码启动且缺少 dist/index.js，MCP 配置使用 ${command} -> ${args[0]}`
        );
      }
    }

    const config = {
      mcpServers: {
        'agent-office-supervisor': {
          command,
          args,
          env: {
            AGENT_OFFICE_ROLE: 'supervisor',
          },
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    return configPath;
  }
}
