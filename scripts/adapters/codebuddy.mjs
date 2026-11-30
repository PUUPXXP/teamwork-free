/**
 * CodeBuddy CLI adapter: argv construction + stream-json interpretation.
 * The `-p` argument layout is intentionally preserved for later real-machine
 * verification (stage 3 must not reorder it).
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

export function createCodebuddyAdapter({ model, onTerm = () => {}, onLiveTokens = () => {} }) {
  const modelId = model.id;

  return async function runCodebuddy({
    projectDir,
    prompt,
    sessionId,
    resume = false,
    readOnly = false,
    allowedTools = 'Bash,Read,Write,Edit,Glob,Grep',
    timeoutMs = DEFAULT_MAX_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    onActivity = () => {}
  }) {
    const bin = resolveCliBin(model.bin || 'codebuddy');
    if (!bin) throw new Error('未找到 codebuddy CLI，请检查安装状态');

    const args = ['-p', '--model', modelId, '--output-format', 'stream-json', '--include-partial-messages'];
    if (resume && sessionId) {
      args.push('--resume', sessionId);
    }
    if (readOnly) {
      args.push('--tools', 'Read,Glob,Grep');
    } else {
      args.push('--permission-mode', 'bypassPermissions', '--tools', allowedTools);
    }
    args.push('--', prompt);

    const displayCmd = formatCommandForDisplay('codebuddy', args, prompt);
    onTerm('cmd', `\n${displayCmd}\n`);

    let capturedSessionId = sessionId || '';
    let streamedText = '';
    let thinkingText = '';
    let assistantText = '';
    let resultText = '';
    let usage = null;
    let errorMsg = '';

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      try {
        const obj = JSON.parse(line);
        if (obj.session_id) capturedSessionId = obj.session_id;
        if (obj.type === 'error') {
          const detail = obj.error;
          errorMsg =
            typeof detail === 'string'
              ? detail
              : detail && typeof detail === 'object'
              ? detail.message || JSON.stringify(detail)
              : (Array.isArray(obj.errors) && obj.errors[0]) || obj.message || 'CodeBuddy 执行返回错误';
          onTerm('err', `\n[错误] ${errorMsg}\n`);
          return;
        }
        if (obj.type === 'stream_event') {
          const delta = obj.event?.delta;
          if (delta?.type === 'thinking_delta' && delta.thinking) {
            thinkingText += delta.thinking;
            onLiveTokens(estimateTokens(thinkingText + streamedText));
            onTerm('think', delta.thinking);
          } else if (delta?.type === 'text_delta' && delta.text) {
            streamedText += delta.text;
            onLiveTokens(estimateTokens(thinkingText + streamedText));
            onTerm('out', delta.text);
          }
        } else if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block.type === 'tool_use') {
              onTerm('tool', `⚡ [${block.name}] ${summarizeToolInput(block.input)}\n`);
            } else if (block.type === 'text' && block.text) {
              assistantText = block.text;
            }
          }
          if (obj.message?.usage) usage = obj.message.usage;
        } else if (obj.type === 'result') {
          if (obj.usage) usage = obj.usage;
          if (obj.is_error) {
            errorMsg = (Array.isArray(obj.errors) && obj.errors[0]) || 'CodeBuddy 执行返回错误';
          } else if (typeof obj.result === 'string') {
            resultText = obj.result;
          }
        }
      } catch {
        // ignore non-JSON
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
        timeoutMessage: `CodeBuddy CLI 总时长超时 (${Math.round(timeoutMs / 1000)}s)`,
        idleTimeoutMessage: `CodeBuddy CLI 空闲超时 (${Math.round(idleTimeoutMs / 1000)}s 无有效输出)`,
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
    const content = (resultText || assistantText || streamedText).trim();
    if (proc.code !== 0 && !content) {
      const msg = (proc.stderr || `exit code ${proc.code}`).trim().slice(0, 300);
      onTerm('err', `\n[退出码 ${proc.code}] ${msg}\n`);
      throw new Error(`CodeBuddy CLI 异常退出: ${msg}`);
    }

    const promptTokens = Number(usage?.input_tokens) || estimateTokens(prompt);
    const completionTokens = Number(usage?.output_tokens) || Math.max(estimateTokens(thinkingText + content), 1);
    const tps = computeTps(completionTokens, durationMs);
    onTerm('sys', `\n✓ 执行完成 · credit: 0 · ${(durationMs / 1000).toFixed(1)}s · 输出 ${completionTokens} tok (${tps} tok/s)\n`);

    return {
      worker: 'codebuddy',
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
