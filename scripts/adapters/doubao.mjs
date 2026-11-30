/**
 * 豆包 CLI adapter: argv construction + stream-json interpretation.
 * In read-only mode, uses `--permission-mode ask_risky`.
 * In writable mode, uses `--dangerously-bypass-approvals-and-sandbox`
 * (mutually exclusive with `--permission-mode` on doubao 2.38.4).
 */
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TIMEOUT_MS,
  computeTps,
  estimateTokens,
  formatCommandForDisplay,
  resolveCliBin,
  runCliProcess,
  summarizeToolInput
} from '../core/process.mjs';

export function createDoubaoAdapter({ model, onTerm = () => {}, onLiveTokens = () => {} }) {
  const modelId = model.id;

  return async function runDoubao({
    projectDir,
    prompt,
    effort = 'high',
    sessionId,
    resume = false,
    readOnly = false,
    timeoutMs = DEFAULT_MAX_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    onActivity = () => {}
  }) {
    const bin = resolveCliBin(model.bin || 'doubao');
    if (!bin) throw new Error('未找到 doubao CLI，请检查安装状态');

    const args = ['-C', projectDir];
    if (resume && sessionId) {
      args.push('--resume', sessionId);
    }
    args.push('--model', modelId, '--effort', effort);
    if (readOnly) {
      args.push('--permission-mode', 'ask_risky');
    } else {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    }
    args.push('--output-format', 'stream-json', '-p', prompt);

    const displayCmd = formatCommandForDisplay('doubao', args, prompt);
    onTerm('cmd', `\n${displayCmd}\n`);
    if (readOnly) {
      onTerm('sys', `[只读策略] 只读交叉审查模式 · 禁止修改任何文件\n`);
    }

    let capturedSessionId = sessionId || '';
    let streamedText = '';
    let thinkingText = '';
    let toolTokensText = '';
    let finalResultText = '';
    let usage = null;
    let errorMsg = '';

    const describeError = (obj) => {
      if (typeof obj?.error === 'string') return obj.error;
      if (obj?.error && typeof obj.error === 'object') return obj.error.message || JSON.stringify(obj.error);
      if (Array.isArray(obj?.errors) && obj.errors.length) return String(obj.errors[0]);
      if (obj?.message && typeof obj.message === 'string') return obj.message;
      if (obj?.result !== undefined) {
        try {
          return JSON.stringify(obj.result).slice(0, 500);
        } catch {
          // fall through
        }
      }
      return '豆包 CLI 执行返回错误';
    };

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line || line.startsWith('[cli-chat]')) return;
      if (line.startsWith('·')) {
        onTerm('tool', `${line}\n`);
        return;
      }
      try {
        const obj = JSON.parse(line);
        if (obj.session_id) capturedSessionId = obj.session_id;
        if (obj.type === 'error') {
          errorMsg = describeError(obj);
          onTerm('err', `\n[错误] ${errorMsg}\n`);
          return;
        }
        if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block.type === 'tool_use') {
              toolTokensText += JSON.stringify(block.input || {});
              onLiveTokens(estimateTokens(thinkingText + toolTokensText + streamedText));
              onTerm('tool', `⚡ [${block.name}] ${summarizeToolInput(block.input)}\n`);
            }
          }
        } else if (obj.type === 'stream_event') {
          const delta = obj.event?.delta;
          if (delta?.type === 'thinking_delta' || typeof delta?.thinking === 'string') {
            const text = delta.thinking || delta.text || '';
            if (text) {
              thinkingText += text;
              onLiveTokens(estimateTokens(thinkingText + toolTokensText + streamedText));
              onTerm('think', text);
            }
          } else if (delta?.type === 'text_delta' && delta.text) {
            streamedText += delta.text;
            onLiveTokens(estimateTokens(thinkingText + toolTokensText + streamedText));
            onTerm('out', delta.text);
          }
        } else if (obj.type === 'result') {
          if (obj.result?.content) finalResultText = obj.result.content;
          usage = obj.result?.usage || obj.usage || usage;
          if (obj.is_error) {
            errorMsg = describeError(obj);
            onTerm('err', `\n[错误] ${errorMsg}\n`);
          }
        }
      } catch {
        // non-JSON line
      }
    };

    let proc;
    try {
      proc = await runCliProcess({
        bin,
        args,
        cwd: projectDir,
        timeoutMs,
        idleTimeoutMs,
        timeoutMessage: `豆包 CLI 总时长超时 (${Math.round(timeoutMs / 1000)}s)`,
        idleTimeoutMessage: `豆包 CLI 空闲超时 (${Math.round(idleTimeoutMs / 1000)}s 无有效输出)`,
        onLine: handleLine,
        onActivity
      });
    } catch (err) {
      onTerm('err', `\n[进程异常] ${err.message}\n`);
      throw err;
    }

    const durationMs = proc.durationMs;
    if (errorMsg) {
      onTerm('err', `\n[错误] ${errorMsg}\n`);
      throw new Error(errorMsg);
    }
    const content = (finalResultText || streamedText).trim();
    if (proc.code !== 0 && !content) {
      const msg = (proc.stderr || `exit code ${proc.code}`).trim().slice(0, 300);
      onTerm('err', `\n[退出码 ${proc.code}] ${msg}\n`);
      throw new Error(`豆包 CLI 异常退出: ${msg}`);
    }

    const promptTokens = Number(usage?.input_tokens || usage?.prompt_tokens) || estimateTokens(prompt);
    const completionTokens =
      Number(usage?.output_tokens || usage?.completion_tokens) ||
      Math.max(estimateTokens(thinkingText + toolTokensText + content), 1);
    const tps = computeTps(completionTokens, durationMs);
    onTerm('sys', `\n✓ 执行完成 · ${(durationMs / 1000).toFixed(1)}s · 输出 ${completionTokens} tok (${tps} tok/s)\n`);

    return {
      worker: 'doubao',
      model: modelId,
      sessionId: capturedSessionId,
      content,
      durationMs,
      promptTokens,
      completionTokens,
      tps
    };
  };
}
