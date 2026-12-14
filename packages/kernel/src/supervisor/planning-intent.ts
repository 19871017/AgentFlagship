const exactApproval = /^(?:确认方案(?:[，,]\s*立即派发)?|确认执行|开始执行方案|approve plan)[。.!！]?$/i;
const planCommand = /^\/(?:plan|规划|方案)(?=$|[\s:：])\s*[:：]?\s*/i;
const planOnlyPhrase = /(?:^|[，,。.!！?？；;：:\s])(?:请\s*)?(?:只(?:需|要)?|仅(?:需)?|先)\s*(?:做|出|给出?|提供|生成|制定|写)?\s*(?:一份|一下|一个|个)?\s*(?:执行方案|计划书|方案|规划|计划)(?=$|[，,。.!！?？；;：:\s]|再|先|不|暂|等)/u;
const holdExecution = /(?:不(?:要|用|必)?|暂不|暂缓|先别|等我确认再)\s*(?:实际|自动|直接|立即)?\s*(?:执行|派发|实施|写代码|修改(?:代码|文件))|\b(?:plan only|only (?:make|write|provide) (?:a |the )?plan|do not (?:execute|implement|dispatch))\b/i;

export function isExactPlanApproval(text: string): boolean {
  return exactApproval.test(text.trim());
}

export function readPlanIntent(text: string): { planOnly: boolean; goal: string } {
  const directive = text.match(planCommand);
  if (directive) return { planOnly: true, goal: text.slice(directive[0].length).trim() || text };
  return {
    planOnly: planOnlyPhrase.test(text) || (holdExecution.test(text) && /方案|规划|计划|\bplan\b/i.test(text)),
    goal: text,
  };
}
