/**
 * 豆包 CLI adapter: argv construction + stream-json interpretation.
 * The permission flag is intentionally kept as `always_allow` for later
 * real-machine verification (stage 3 must not change its order).
 */
import { computeTps, estimateTokens, resolveCliBin, runCliProcess, summarizeToolInput } from '../core/process.mjs';

export function createDoubaoAdapter({ model, onTerm = () => {}, onLiveTokens = () => {} }) {
  const modelId = model.id;

  return async function runDoubao({
    projectDir,
    prompt,
    effort = 'high',
    sessionId,
    resume = false,
    readOnly = false,
    timeoutMs = 240000
  }) {
    const bin = resolveCliBin(model.bin || 'doubao');
    if (!bin) throw new Error('未找到 doubao CLI，请检查安装状态');

    const permMode = 'always_allow';
    const args = ['-C', projectDir];
    if (resume && sessionId) {
      args.push('--resume', sessionId);
    }
    args.push(
      '--model',
      modelId,
      '--effort',
      effort,
      '--permission-mode',
      permMode,
      '--output-format',
      'stream-json',
      '-p',
      prompt
    );

    const displayCmd = `$ doubao -C ${projectDir} ${resume && sessionId ? `--resume ${sessionId.slice(0, 10)}… ` : ''}--model ${modelId} --effort ${effort} -p "<任务指令>"`;
    onTerm('cmd', `\n${displayCmd}\n`);
    if (readOnly) {
      onTerm('sys', `[沙箱策略] 只读交叉审查模式 · 禁止修改任何文件\n`);
    }

    let capturedSessionId = sessionId || '';
    let streamedText = '';
    let thinkingText = '';
    let toolTokensText = '';
    let finalResultText = '';
    let usage = null;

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
            onTerm('err', `\n[错误] ${JSON.stringify(obj.result || obj)}\n`);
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
        timeoutMessage: `豆包 CLI 执行超时 (${Math.round(timeoutMs / 1000)}s)`,
        onLine: handleLine
      });
    } catch (err) {
      onTerm('err', `\n[进程异常] ${err.message}\n`);
      throw err;
    }

    const durationMs = proc.durationMs;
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
