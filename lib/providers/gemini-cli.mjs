import { execFileSync as nodeExecFileSync } from 'node:child_process';

function executionError(error) {
  if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') {
    return Object.assign(new Error('Gemini executable unavailable.'), { code: 'executable_unavailable' });
  }
  if (error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') return Object.assign(new Error('Gemini timed out.'), { code: 'timeout' });
  if (error?.code === 'ENOBUFS') return Object.assign(new Error('Gemini output limit exceeded.'), { code: 'output_limit_exceeded' });
  if (['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH'].includes(error?.code)) {
    return Object.assign(new Error('Gemini network is temporarily unavailable.'), { code: 'network_unavailable' });
  }
  const privateDiagnostic = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`;
  if (/\b(?:429|quota|resource exhausted|rate.?limit)\b/i.test(privateDiagnostic)) {
    return Object.assign(new Error('Gemini quota is unavailable.'), { code: 'quota_exceeded' });
  }
  if (/\b(?:401|403|unauthenticated|unauthorized|login|credential|api key)\b/i.test(privateDiagnostic)) {
    return Object.assign(new Error('Gemini authentication is unavailable.'), { code: 'authentication_unavailable' });
  }
  if (/\b(?:5\d\d|high demand|temporar(?:y|ily)|connection|network|econnreset|enotfound)\b/i.test(privateDiagnostic)) {
    return Object.assign(new Error('Gemini is temporarily unavailable.'), { code: 'provider_unavailable' });
  }
  if (/\b(?:unsupported|unknown model|not supported|capabilit)\b/i.test(privateDiagnostic)) {
    return Object.assign(new Error('Gemini capability is unavailable.'), { code: 'capability_unavailable' });
  }
  return Object.assign(new Error('Gemini process failed.'), { code: 'process_failed' });
}

/** Preserve the existing `gemini -p <prompt> [--model <model>]` execution. */
export function runGeminiCliStructured(request, dependencies = {}) {
  const execFileSync = dependencies.execFileSync ?? nodeExecFileSync;
  const bin = dependencies.bin ?? 'gemini';
  // reasoningEffort is Codex-only and must never become a Gemini argument.
  void request.reasoningEffort;
  const args = ['-p', request.prompt];
  if (request.model) args.push('--model', request.model);

  try {
    const stdout = execFileSync(bin, args, {
      cwd: request.cwd,
      timeout: request.timeoutMs,
      encoding: 'utf-8',
      maxBuffer: request.outputLimitBytes,
    });
    return { rawText: String(stdout ?? ''), diagnostics: { exitCode: 0 } };
  } catch (error) {
    throw executionError(error);
  }
}
