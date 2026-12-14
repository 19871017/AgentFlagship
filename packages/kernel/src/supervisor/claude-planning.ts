// 网关模型由 CLI 的用户配置解析，不把扫描缓存中的跨供应商名称强制传给 --model。
export function claudePlanningModel(value?: string): string | undefined {
  const id = value?.trim();
  return id && /^(?:sonnet|opus|haiku|fable|opusplan|claude-[\w.-]+)(?:\[1m\])?$/i.test(id) ? id : undefined;
}

export function readClaudePlanningResult(
  stdout: string, code: number | null, timedOut: boolean, aborted: boolean, modelWarning: boolean,
): { text?: string; error?: string; model?: string } {
  if (aborted) return { error: '规划已取消。' };
  if (timedOut) return { error: '规划超时，已丢弃未完成的输出，请重新规划。' };
  let model: string | undefined;
  let result: Record<string, unknown> | undefined;
  let failed = false;
  let auth = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); } catch { return { error: 'Claude CLI 输出格式异常。' }; }
    if (!event || typeof event !== 'object') return { error: 'Claude CLI 事件格式异常。' };
    if (event.type === 'system' && typeof event.model === 'string') model = event.model;
    if (event.type === 'result') result = event;
    if (event.error || event.is_error || event.type === 'error' || (event.type === 'result' && event.subtype !== 'success')) {
      failed = true;
      auth ||= /authentication_failed|not logged in|invalid api key|unauthorized/i.test(line);
      modelWarning ||= /unrecognized_model|invalid model|model_not_found|model.*not available/i.test(line);
    }
  }
  if (auth) return { model, error: 'Claude CLI 登录验证失败，请检查用户配置或在终端运行 claude auth login 后重试。' };
  if (failed || code !== 0 || !result || result.is_error !== false) {
    if (modelWarning) return { model, error: 'Claude CLI 无法识别模型，请检查默认模型和网关配置。' };
    if (failed) return { model, error: 'Claude CLI 请求失败，请检查服务连接及可用额度。' };
    if (code !== 0) return { model, error: `Claude CLI 异常退出（${code ?? '进程中断'}）。` };
    return { model, error: 'Claude CLI 未返回完整的成功结果。' };
  }
  return typeof result.result === 'string' && result.result.trim()
    ? { model, text: result.result.trim() } : { model, error: 'Claude CLI 返回了空方案。' };
}
