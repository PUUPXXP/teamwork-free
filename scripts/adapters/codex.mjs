/**
 * Codex CLI rescue adapter: `codex exec` argv + JSON event interpretation.
 */
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TIMEOUT_MS,
  computeTps,
  estimateTokens,
  formatCommandForDisplay,
  resolveCliBin,
  runCliProcess
} from '../core/process.mjs';

export function createCodexAdapter({ model, onTerm = () => {}, onLiveTokens = () => {} }) {
  return async function runCodex({
    projectDir,
    prompt,
    timeoutMs = DEFAULT_MAX_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    onActivity = () => {}
  }) {
    const bin = resolveCliBin(model.bin || 'codex');
    if (!bin) throw new Error('未找到 codex CLI，无法执行两振救援');

    const args = ['exec', '-C', projectDir, '-s', 'workspace-write', '--skip-git-repo-check', '--json', '--', prompt];
    onTerm('cmd', `\n${formatCommandForDisplay('codex', args, prompt)}\n`);

    let outputText = '';
    let thinkingText = '';
    let usage = null;

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'turn.completed' && ev.usage) {
          usage = ev.usage;
        } else if (ev.type === 'item.completed' && ev.item) {
          const item = ev.item;
          if (item.type === 'reasoning' && item.text) {
            thinkingText += item.text;
            onLiveTokens(estimateTokens(thinkingText + outputText));
            onTerm('think', `${item.text}\n`);
          } else if (item.type === 'command_execution') {
            onTerm('tool', `⚡ [$ ${item.command}] -> exit ${item.exit_code ?? 0}\n`);
          } else if (item.type === 'file_change') {
            onTerm('tool', `⚡ [文件变更] ${JSON.stringify(item.changes || '')}\n`);
          } else if (item.type === 'agent_message' && item.text) {
            outputText += (outputText ? '\n' : '') + item.text;
            onLiveTokens(estimateTokens(thinkingText + outputText));
            onTerm('out', `${item.text}\n`);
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
        timeoutMessage: `Codex CLI 救援总时长超时 (${Math.round(timeoutMs / 1000)}s)`,
        idleTimeoutMessage: `Codex CLI 救援空闲超时 (${Math.round(idleTimeoutMs / 1000)}s 无有效输出)`,
        onLine: handleLine,
        onActivity
      });
    } catch (err) {
      onTerm('err', `\n[进程异常] ${err.message}\n`);
      throw err;
    }

    const durationMs = proc.durationMs;
    if (proc.code !== 0 && !outputText) {
      const msg = (proc.stderr || `exit code ${proc.code}`).trim().slice(0, 300);
      onTerm('err', `\n[退出码 ${proc.code}] ${msg}\n`);
      throw new Error(`Codex CLI 异常退出: ${msg}`);
    }

    const promptTokens = Number(usage?.input_tokens ?? estimateTokens(prompt));
    const completionTokens = Number(usage?.output_tokens ?? Math.max(estimateTokens(thinkingText + outputText), 1));
    const tps = computeTps(completionTokens, durationMs);
    onTerm('sys', `\n✓ Codex 攻坚完成 · ${(durationMs / 1000).toFixed(1)}s · 输出 ${completionTokens} tok (${tps} tok/s)\n`);

    return {
      worker: 'codex',
      model: 'codex-cli',
      sessionId: '',
      content: outputText.trim(),
      durationMs,
      promptTokens,
      completionTokens,
      tps
    };
  };
}
