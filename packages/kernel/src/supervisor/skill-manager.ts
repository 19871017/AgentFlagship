import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ImportSkillRequest,
  PrerequisiteScope,
  SkillItem,
  UpsertSkillRequest,
} from '@agent-office/shared';
import { getAgentHubRootDir } from '../db/database.js';

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  triggers?: string[];
  enabled?: boolean;
  prerequisite?: boolean;
  prerequisiteScope?: PrerequisiteScope;
  body: string;
}

function normalizeScope(raw?: string): PrerequisiteScope {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'supervisor' || lower === 'worker' || lower === 'both') {
    return lower;
  }
  return 'both';
}

const LEGACY_SUPERPOWERS_HEADING = '# Superpowers 工程前置规范 (Prerequisite Workflow)';

const DEFAULT_SKILLS: Array<{
  filename: string;
  name: string;
  description: string;
  triggers: string[];
  isPrerequisite?: boolean;
  prerequisiteScope?: PrerequisiteScope;
  body: string;
}> = [
  {
    filename: 'superpowers.md',
    name: 'Superpowers 规划前置',
    description: '皇冠主控前置流程：在方案规划前强制执行需求澄清、设计先于编码、无冲突文件拆分与验收命令定义',
    triggers: ['superpowers', '前置', '规划', 'brainstorming', 'plan', '设计', '拆解'],
    isPrerequisite: true,
    prerequisiteScope: 'supervisor',
    body: `# Superpowers 规划前置规范 (Supervisor Planning Workflow)

## 主控规划铁律
1. **流程优先于实现（Using Superpowers）**：拆解任务前先确认适用的工作流与领域规范——先锁定方案边界，再套用架构/UI/QA 等专业规范。
2. **澄清与设计先于编码（Brainstorming）**：面对新功能、组件改造或行为变更，先梳理清晰真实目标、接口契约、约束条件与影响文件清单，严禁未经设计直接发散派单。
3. **小步精准拆解（Writing Plans & Parallel Dispatch）**：将复杂任务拆为边界清晰、目标文件互不冲突的小粒度子任务；每个子任务必须写明精确文件路径、关键符号改动与验证命令；仅对无共享状态冲突的任务并行派发。
4. **明确验收标准**：每个涉及代码改动的子任务都必须在 \`executionSpec\` 中写明交付前需执行的验证命令（如 \`typecheck\` / \`build\` / \`test\`）。

## 规划前检查点
- [ ] 目标范围、模块边界与共享类型契约清晰无歧义
- [ ] 并行子任务之间无核心文件写冲突
- [ ] 已为下游子 Agent 指定明确的验证命令与完成判据
- [ ] 禁止自动落盘回答/总结文档：除非用户明确要求写文档并指定路径，否则严禁将回答、分析记录或汇报写为新建的 \`.md\`/\`.txt\` 文件，直接通过响应流返回`,
  },
  {
    filename: 'superpowers-worker.md',
    name: 'Superpowers 执行验收前置',
    description: '子 Agent 执行前置纪律：强制系统化根因调试、最小精准改动、TDD 闭环与交付前实证验收',
    triggers: ['superpowers-worker', '调试', 'debug', 'tdd', 'verify', '验收', '修复'],
    isPrerequisite: true,
    prerequisiteScope: 'worker',
    body: `# Superpowers 执行与验收前置纪律 (Worker Execution Workflow)

## 执行铁律
1. **系统化根因调试（Systematic Debugging）**：遇到报错、Bug 或测试失败时，严禁拍脑袋堆补丁；必须先复现问题、读取完整报错堆栈与上下文定位根因，再实施最小精准修复。
2. **测试驱动与回归防护（TDD）**：实现新逻辑或修复缺陷时，优先明确失败复现条件或最小回归验证点，以「确认问题 → 精准实现 → 复验通过」形成闭环。
3. **严守改动边界**：只修改与当前任务相关的目标文件，不擅自重构无关代码，不残留临时调试日志或类型逃逸（\`any\`）。
4. **证据先于宣称（Verification Before Completion）**：在未实际运行 \`typecheck\` / \`build\` / \`test\` 等验证命令并确认输出通过前，严禁宣称“已完成”或“已修复”；最终回复必须附带真实命令与结果摘要。
5. **禁止自动落盘回答/总结文档**：除非用户或任务目标文件明确要求创建文档，否则严禁将对话回答、分析过程、执行汇报另存为工作区中的 \`.md\`/\`.txt\` 占用空间文档，直接输出到回复文本即可。

## 交付前自检
- [ ] 若为修复任务：已定位并消除根因，而非掩盖表象
- [ ] 若改动代码：已实际执行类型检查/构建/测试并确认通过`,
  },
  {
    filename: 'architecture-spec.md',
    name: '架构规范',
    description: '用于需求分析、系统边界划分、接口契约对齐与多文件并发开发规划',
    triggers: ['架构', '设计', '规划', '方案', 'spec', 'api', '重构', '后端', '内核', '模块'],
    body: `# 架构规范 (Architecture Spec)

## 思考框架
1. **契约优先**：先锁定共享类型与接口 DTO，再拆分前后端子任务，严禁在子任务之间出现字段歧义。
2. **职责边界**：按照领域模块拆分任务（如数据持久层、路由网关、调度引擎、界面组件），避免多个子 Agent 同时修改同一个核心文件。
3. **安全与幂等**：所有状态变更需考虑异常回滚、路径边界校验与进程资源清理。

## 验收清单
- [ ] 类型检查（TypeScript strict）零报错
- [ ] 模块边界清晰，无循环依赖
- [ ] 核心路径具备错误处理与持久化恢复能力`,
  },
  {
    filename: 'ui-precision.md',
    name: '精密UI规范',
    description: '对标 Linear 与 Teenage Engineering 的极简碳黑工业美学与交互细节规范',
    triggers: ['ui', '前端', '界面', '页面', '样式', '组件', '3d', '2d', '布局', 'css', 'react'],
    body: `# 精密工业 UI 规范 (UI Precision)

## 视觉铁律
1. **色彩阶梯**：主背景 \`#09090B\`，表面 \`#111113\`，悬浮层 \`#18181B\`；严禁使用紫蓝渐变、发光阴影与 AI 味装饰。
2. **物理分割线**：统一使用 \`1px solid rgba(255, 255, 255, 0.08)\` 发丝线构建精密网格感。
3. **字体排版**：数字、百分比、耗时、代码变更统计强制使用等宽字体与 \`tabular-nums\`，防止动态刷新时布局抖动。

## 验收清单
- [ ] 无多余圆角厚重阴影与渐变色彩
- [ ] 交互状态信号灯严格克制（绿/琥珀/红/灰）
- [ ] 响应式与滚动容器不溢出`,
  },
  {
    filename: 'qa-verification.md',
    name: '质量验收规范',
    description: '用于单测编写、代码审查、Diff 核验与回归测试的质量保障框架',
    triggers: ['测试', '单测', '验收', 'qa', 'bug', '修复', 'review', '检查', 'lint', 'verify'],
    body: `# 质量审查与验收规范 (QA Verification)

## 审查流程
1. **变更范围核对**：检查 \`git diff\` 是否严格覆盖目标文件且未引入无关改动。
2. **边界与异常**：排查空值处理、异步竞态、超时保护、进程退出清理与权限校验。
3. **可验证输出**：优先运行项目 \`typecheck\` / \`test\` 脚本，并保留客观测试输出作为回执依据。

## 验收清单
- [ ] 所有目标文件改动符合执行规范
- [ ] 无遗留调试日志或类型逃逸 (\`any\`)
- [ ] 验证命令执行通过或给出明确诊断`,
  },
];

function computeSkillId(filename: string): string {
  return `skill_${createHash('sha1').update(filename).digest('hex').slice(0, 10)}`;
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw.trim()).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '-');
  const withExt = base.toLowerCase().endsWith('.md') ? base : `${base}.md`;
  return withExt === '.md' ? `skill-${Date.now()}.md` : withExt;
}

/**
 * 本地 Skill 技能库管理器 (~/.agenthub/skills/*.md)
 */
export class SkillManager {
  private readonly skillsDir: string;
  projectAccess?: (workspace:string,skill:SkillItem)=>boolean;

  constructor(skillsDir?: string) {
    this.skillsDir = skillsDir ?? path.join(getAgentHubRootDir(), 'skills');
    this.ensureDefaultSkills();
  }

  getSkillsDir(): string {
    return this.skillsDir;
  }

  private ensureDefaultSkills(): void {
    if (!fs.existsSync(this.skillsDir)) {
      fs.mkdirSync(this.skillsDir, { recursive: true });
    }

    const seededManifestPath = path.join(this.skillsDir, '.seeded-defaults.json');
    const existingMdFiles = fs
      .readdirSync(this.skillsDir)
      .filter((f) => f.toLowerCase().endsWith('.md'));

    let seededSet: Set<string>;
    if (fs.existsSync(seededManifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(seededManifestPath, 'utf8'));
        seededSet = new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
      } catch {
        seededSet = new Set(existingMdFiles);
      }
    } else {
      seededSet = new Set(existingMdFiles);
    }

    let manifestDirty = !fs.existsSync(seededManifestPath);
    for (const item of DEFAULT_SKILLS) {
      const targetPath = path.join(this.skillsDir, item.filename);
      const existsOnDisk = fs.existsSync(targetPath);
      if (!existsOnDisk && !seededSet.has(item.filename)) {
        const markdown = this.serializeSkillMarkdown({
          name: item.name,
          description: item.description,
          triggers: item.triggers,
          enabled: true,
          isPrerequisite: Boolean(item.isPrerequisite),
          prerequisiteScope: item.prerequisiteScope ?? 'both',
          body: item.body,
        });
        fs.writeFileSync(targetPath, markdown, 'utf8');
        seededSet.add(item.filename);
        manifestDirty = true;
      } else if (existsOnDisk) {
        if (item.filename === 'superpowers.md' || item.filename === 'superpowers-worker.md') {
          try {
            const currentRaw = fs.readFileSync(targetPath, 'utf8');
            if (
              item.filename === 'superpowers.md' &&
              currentRaw.includes(LEGACY_SUPERPOWERS_HEADING) &&
              !/^scope\s*:/im.test(currentRaw)
            ) {
              const parsedLegacy = this.parseFrontmatter(currentRaw, item.name);
              const upgraded = this.serializeSkillMarkdown({
                name: item.name,
                description: item.description,
                triggers: item.triggers,
                enabled: parsedLegacy.enabled ?? true,
                isPrerequisite: parsedLegacy.prerequisite ?? true,
                prerequisiteScope: item.prerequisiteScope ?? 'supervisor',
                body: item.body,
              });
              fs.writeFileSync(targetPath, upgraded, 'utf8');
            } else if (
              !currentRaw.includes('禁止自动落盘回答') &&
              (currentRaw.includes('Superpowers') || currentRaw.includes('前置'))
            ) {
              const noDocRule =
                item.filename === 'superpowers.md'
                  ? '\n- [ ] 禁止自动落盘回答/总结文档：除非用户明确要求写文档并指定路径，否则严禁将回答、分析记录或汇报写为新建的 `.md`/`.txt` 文件，直接通过响应流返回'
                  : '\n- [ ] 禁止自动落盘回答/总结文档：除非用户或任务目标文件明确要求创建文档，否则严禁将对话回答、分析过程、执行汇报另存为工作区中的 `.md`/`.txt` 占用空间文档，直接输出到回复文本即可';
              fs.writeFileSync(targetPath, `${currentRaw.trimEnd()}${noDocRule}\n`, 'utf8');
            }
          } catch {
            // 忽略单次平滑升级读写异常
          }
        }
        if (!seededSet.has(item.filename)) {
          seededSet.add(item.filename);
          manifestDirty = true;
        }
      }
    }

    if (manifestDirty) {
      fs.writeFileSync(seededManifestPath, JSON.stringify(Array.from(seededSet), null, 2), 'utf8');
    }
  }

  private parseFrontmatter(rawContent: string, fallbackName: string): ParsedFrontmatter {
    const normalized = rawContent.replace(/\r\n/g, '\n');
    const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);

    if (!fmMatch) {
      const headingMatch = normalized.match(/^#\s+(.+)$/m);
      const name = headingMatch ? headingMatch[1].trim() : fallbackName;
      return {
        name,
        description: '',
        triggers: [],
        enabled: true,
        prerequisite: false,
        prerequisiteScope: 'both',
        body: normalized,
      };
    }

    const yamlBlock = fmMatch[1];
    const body = fmMatch[2].trimStart();
    let name: string | undefined;
    let description = '';
    const triggers: string[] = [];
    let enabled = true;
    let prerequisite = false;
    let prerequisiteScope: PrerequisiteScope = 'both';
    let readingTriggersList = false;

    for (const line of yamlBlock.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (readingTriggersList && trimmed.startsWith('- ')) {
        const val = trimmed.slice(2).trim().replace(/^['"]|['"]$/g, '');
        if (val) triggers.push(val);
        continue;
      }
      readingTriggersList = false;

      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
      const rawVal = trimmed.slice(colonIdx + 1).trim();

      if (key === 'name') {
        name = rawVal.replace(/^['"]|['"]$/g, '');
      } else if (key === 'description') {
        description = rawVal.replace(/^['"]|['"]$/g, '');
      } else if (key === 'enabled') {
        enabled = rawVal.toLowerCase() !== 'false';
      } else if (key === 'prerequisite' || key === 'isprerequisite' || key === 'alwaysapply') {
        prerequisite = rawVal.toLowerCase() === 'true';
      } else if (key === 'scope' || key === 'prerequisitescope') {
        prerequisiteScope = normalizeScope(rawVal.replace(/^['"]|['"]$/g, ''));
      } else if (key === 'triggers') {
        if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
          const inner = rawVal.slice(1, -1);
          for (const item of inner.split(',')) {
            const clean = item.trim().replace(/^['"]|['"]$/g, '');
            if (clean) triggers.push(clean);
          }
        } else if (!rawVal) {
          readingTriggersList = true;
        } else {
          for (const item of rawVal.split(',')) {
            const clean = item.trim().replace(/^['"]|['"]$/g, '');
            if (clean) triggers.push(clean);
          }
        }
      }
    }

    if (!name) {
      const headingMatch = body.match(/^#\s+(.+)$/m);
      name = headingMatch ? headingMatch[1].trim() : fallbackName;
    }

    return { name, description, triggers, enabled, prerequisite, prerequisiteScope, body };
  }

  private serializeSkillMarkdown(params: {
    name: string;
    description: string;
    triggers: string[];
    enabled: boolean;
    isPrerequisite?: boolean;
    prerequisiteScope?: PrerequisiteScope;
    body: string;
  }): string {
    const cleanBody = params.body.replace(/^---\n[\s\S]*?\n---\n?/, '').trimStart();
    const triggerList = params.triggers.map((t) => `"${t.replace(/"/g, '\\"')}"`).join(', ');
    const frontmatterLines = [
      '---',
      `name: "${params.name.replace(/"/g, '\\"')}"`,
      `description: "${params.description.replace(/"/g, '\\"')}"`,
      `triggers: [${triggerList}]`,
      `enabled: ${params.enabled ? 'true' : 'false'}`,
      ...(params.isPrerequisite
        ? [
            'prerequisite: true',
            `scope: ${normalizeScope(params.prerequisiteScope)}`,
          ]
        : []),
      '---',
    ];
    return [
      ...frontmatterLines,
      '',
      cleanBody,
      '',
    ].join('\n');
  }

  private readSkillsFromDir(dir: string, source: 'global' | 'workspace'): SkillItem[] {
    if (!fs.existsSync(dir)) {
      return [];
    }
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort();

    const items: SkillItem[] = [];
    for (const filename of files) {
      const fullPath = path.join(dir, filename);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const raw = fs.readFileSync(fullPath, 'utf8');
        const fallbackName = path.basename(filename, '.md');
        const parsed = this.parseFrontmatter(raw, fallbackName);
        const isPre = Boolean(parsed.prerequisite);
        items.push({
          id: computeSkillId(filename),
          filename,
          name: parsed.name ?? fallbackName,
          description: parsed.description ?? '',
          triggers: parsed.triggers ?? [],
          content: raw,
          enabled: parsed.enabled ?? true,
          isPrerequisite: isPre,
          prerequisiteScope: isPre ? (parsed.prerequisiteScope ?? 'both') : undefined,
          source,
          updatedAt: stat.mtimeMs,
        });
      } catch {
        // 忽略损坏的单文件
      }
    }
    return items;
  }

  listSkills(workspacePath?: string): SkillItem[] {
    const rows=this.discover(workspacePath);
    if (!workspacePath || !this.projectAccess) return rows;
    return rows.map(s=>({...s,enabled:this.projectAccess!(workspacePath,s)}));
  }

  discover(workspacePath?: string): SkillItem[] {
    const mergedByFilename = new Map<string, SkillItem>();
    for (const item of this.readSkillsFromDir(this.skillsDir, 'global')) {
      mergedByFilename.set(item.filename.toLowerCase(), item);
    }

    if (workspacePath) {
      const wsDir = path.join(workspacePath, '.agenthub', 'skills');
      if (path.resolve(wsDir) !== path.resolve(this.skillsDir) && fs.existsSync(wsDir)) {
        for (const item of this.readSkillsFromDir(wsDir, 'workspace')) {
          mergedByFilename.set(item.filename.toLowerCase(), item);
        }
      }
    }

    const items = Array.from(mergedByFilename.values());
    items.sort((a, b) => {
      const preDiff = Number(Boolean(b.isPrerequisite)) - Number(Boolean(a.isPrerequisite));
      return preDiff !== 0 ? preDiff : a.filename.localeCompare(b.filename);
    });
    return items;
  }

  listPrerequisiteSkills(role?: 'supervisor' | 'worker', workspacePath?: string): SkillItem[] {
    if (this.projectAccess && !workspacePath) return [];
    return this.listSkills(workspacePath).filter((s) => {
      if (!s.enabled || !s.isPrerequisite) return false;
      if (!role) return true;
      const scope = s.prerequisiteScope ?? 'both';
      if (role === 'supervisor') return scope !== 'worker';
      return scope !== 'supervisor';
    });
  }

  getSkillById(skillId: string): SkillItem | null {
    return this.listSkills().find((s) => s.id === skillId) ?? null;
  }

  upsertSkill(req: UpsertSkillRequest): SkillItem {
    if (!fs.existsSync(this.skillsDir)) {
      fs.mkdirSync(this.skillsDir, { recursive: true });
    }

    const existing = req.id ? this.getSkillById(req.id) : null;
    const filename = existing
      ? existing.filename
      : sanitizeFilename(req.filename || req.name || `skill-${Date.now()}`);

    if (!existing && fs.existsSync(path.join(this.skillsDir,filename))) throw new Error('同名技能已存在，请编辑原有技能');
    const parsedIncoming = this.parseFrontmatter(req.content, req.name);
    const mergedName = req.name.trim() || parsedIncoming.name || path.basename(filename, '.md');
    const mergedDesc = req.description !== undefined ? req.description : parsedIncoming.description ?? '';
    const mergedTriggers =
      req.triggers !== undefined
        ? req.triggers
        : parsedIncoming.triggers && parsedIncoming.triggers.length > 0
          ? parsedIncoming.triggers
          : existing?.triggers ?? [];
    const mergedEnabled = req.enabled !== undefined ? req.enabled : existing?.enabled ?? true;
    const mergedPrerequisite =
      req.isPrerequisite !== undefined
        ? req.isPrerequisite
        : parsedIncoming.prerequisite || Boolean(existing?.isPrerequisite);
    const mergedScope =
      req.prerequisiteScope ??
      (parsedIncoming.prerequisiteScope && parsedIncoming.prerequisiteScope !== 'both'
        ? parsedIncoming.prerequisiteScope
        : existing?.prerequisiteScope ?? 'both');

    const fullMarkdown = this.serializeSkillMarkdown({
      name: mergedName,
      description: mergedDesc,
      triggers: mergedTriggers,
      enabled: mergedEnabled,
      isPrerequisite: mergedPrerequisite,
      prerequisiteScope: mergedScope,
      body: parsedIncoming.body || req.content,
    });

    const targetPath = path.join(this.skillsDir, filename);
    fs.writeFileSync(targetPath, fullMarkdown, 'utf8');

    const saved = this.getSkillById(computeSkillId(filename));
    if (!saved) {
      throw new Error('Failed to load saved skill');
    }
    return saved;
  }

  importSkill(req: ImportSkillRequest): SkillItem {
    if (!fs.existsSync(this.skillsDir)) {
      fs.mkdirSync(this.skillsDir, { recursive: true });
    }
    const filename = sanitizeFilename(req.filename);
    const fallbackName = path.basename(filename, '.md');
    if (fs.existsSync(path.join(this.skillsDir,filename))) throw new Error('同名技能已存在，请更换文件名或编辑原有技能');
    const parsed = this.parseFrontmatter(req.content, fallbackName);

    const fullMarkdown = this.serializeSkillMarkdown({
      name: parsed.name || fallbackName,
      description: parsed.description || `导入技能 (${filename})`,
      triggers: parsed.triggers ?? [],
      enabled: req.enabled ?? parsed.enabled ?? true,
      isPrerequisite: req.isPrerequisite ?? parsed.prerequisite ?? false,
      prerequisiteScope: req.prerequisiteScope ?? parsed.prerequisiteScope ?? 'both',
      body: parsed.body || req.content,
    });

    fs.writeFileSync(path.join(this.skillsDir, filename), fullMarkdown, 'utf8');
    const saved = this.getSkillById(computeSkillId(filename));
    if (!saved) {
      throw new Error('Failed to load imported skill');
    }
    return saved;
  }

  deleteSkill(skillId: string): boolean {
    const target = this.getSkillById(skillId);
    if (!target) return false;
    const filePath = path.join(this.skillsDir, target.filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  }

  /**
   * 根据用户指令或显式 /skill:技能名 自动检索并加载最匹配的 SOP Skill
   */
  matchAndLoadSkill(
    taskDescription: string,
    explicitSkillName?: string,
    workspacePath?: string
  ): SkillItem | null {
    if (this.projectAccess && !workspacePath) return null;
    const skills = this.listSkills(workspacePath);
    if (skills.length === 0) return null;

    if (explicitSkillName) {
      const targetLower = explicitSkillName.trim().toLowerCase();
      const explicitMatch = skills.find(
        (s) =>
          s.name.toLowerCase() === targetLower ||
          s.filename.toLowerCase() === targetLower ||
          s.filename.replace(/\.md$/i, '').toLowerCase() === targetLower ||
          s.id.toLowerCase() === targetLower
      );
      return explicitMatch?.enabled ? explicitMatch : null;
    }

    const enabledDomainSkills = skills.filter((s) => s.enabled && !s.isPrerequisite);
    if (enabledDomainSkills.length === 0) return null;

    const queryLower = taskDescription.toLowerCase();
    let bestSkill: SkillItem | null = null;
    let bestScore = 0;

    for (const skill of enabledDomainSkills) {
      let score = 0;
      if (queryLower.includes(skill.name.toLowerCase())) {
        score += 5;
      }
      for (const trigger of skill.triggers) {
        if (trigger && queryLower.includes(trigger.toLowerCase())) {
          score += 3;
        }
      }
      if (skill.description) {
        for (const token of skill.description.toLowerCase().split(/[\s,，。、]+/)) {
          if (token.length >= 2 && queryLower.includes(token)) {
            score += 1;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestSkill = skill;
      }
    }

    // 无实际关键词命中且未显式指定 Skill 时返回 null，避免简单问答被强行挂载架构规范并抬高复杂度评分
    if (!bestSkill || bestScore < 2) {
      return null;
    }

    return bestSkill;
  }
}
