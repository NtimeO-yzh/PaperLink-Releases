import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const deepSeek = { base: 'https://api.deepseek.com', model: 'deepseek-flash' };

export function hasDeepSeekToolMarkup(content) {
  return typeof content === 'string' && /<\/?[｜|]{1,2}DSML[｜|]{1,2}\s*(?:function_calls|tool_calls|calls|invoke|parameter)\b/.test(content);
}

function decodeDeepSeekToolMarkup(content) {
  const markup = content.trim().replace(/<(\/?)[｜|]{1,2}DSML[｜|]{1,2}\s*/g, '<$1');
  const envelope = /^<(function_calls|tool_calls|calls)>([\s\S]*?)<\/\1>$/.exec(markup);
  const invalid = () => Object.assign(new Error('模型返回了无效的 PDF 查询指令，请重试。'), { status: 502 });
  if (!envelope) throw invalid();
  const invoke = /<invoke\s+name="([\w-]+)">([\s\S]*?)<\/invoke>/g;
  const parameter = /<parameter\s+name="([\w-]+)"\s+string="(true|false)">([\s\S]*?)<\/parameter>/g;
  const calls = [...envelope[2].matchAll(invoke)];
  if (!calls.length || calls.length > 8 || envelope[2].replace(invoke, '').trim()) throw invalid();
  return calls.map(([, name, body]) => {
    if (body.replace(parameter, '').trim()) throw invalid();
    const args = Object.create(null);
    for (const [, key, string, value] of body.matchAll(parameter)) {
      if (Object.hasOwn(args, key)) throw invalid();
      try { args[key] = string === 'true' ? value : JSON.parse(value); }
      catch { throw invalid(); }
    }
    return { id: 'call_' + randomUUID().replaceAll('-', ''), type: 'function',
      function: { name, arguments: JSON.stringify(args) } };
  });
}

export function aiEndpoint(base) {
  let url;
  try { url = new URL(base); } catch { throw new Error('请输入完整的 API 地址。'); }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' &&
       !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('API 地址应为 HTTPS 或本机 HTTP，且不包含密钥、查询参数或片段。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/chat/completions')) url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
  return url;
}

export function protectKey(value, decrypt = false) {
  if (!value) return Promise.resolve('');
  if (process.platform !== 'win32') throw new Error('应用内加密保存密钥需要 Windows。');
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const operation = decrypt ? 'Unprotect' : 'Protect';
  const script = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' + operation +
    '($data, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))';
  return new Promise((resolve, reject) => {
    const process = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(8000),
    });
    let output = '';
    const failure = () => new Error('Windows 无法读取或保存 AI 密钥。');
    process.stdout.on('data', chunk => { output += chunk; });
    process.stdin.on('error', () => reject(failure()));
    process.on('error', () => reject(failure()));
    process.on('close', code => {
      if (code || !output.trim()) return reject(failure());
      resolve(decrypt ? Buffer.from(output.trim(), 'base64').toString('utf8') : output.trim());
    });
    process.stdin.end(decrypt ? value : Buffer.from(value, 'utf8').toString('base64'));
  });
}

export async function aiModels({ base, key }) {
  const endpoint = aiEndpoint(base);
  endpoint.pathname = endpoint.pathname.replace(/\/chat\/completions$/, '/models');
  const response = await fetch(endpoint, {
    redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: key ? { Authorization: 'Bearer ' + key } : {},
  }).catch(error => {
    throw new Error(error.name === 'TimeoutError' ? '检测模型超时，请稍后重试。' : '无法连接提供商的模型列表，请检查 API 地址和网络。');
  });
  if (!response.ok) {
    const hint = [401, 403].includes(response.status) ? '请检查 API 密钥和模型列表权限。'
      : response.status === 404 ? '请检查 API 地址是否含正确的版本路径（例如 /v1）。'
      : '请稍后重试。';
    throw new Error('提供商模型列表返回 HTTP ' + response.status + '。' + hint);
  }
  const result = await response.json().catch(() => null);
  if (!Array.isArray(result?.data)) throw new Error('提供商没有返回模型列表。');
  return result.data.map(model => model?.id).filter(id =>
    typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 200);
}

async function requestChat({ base, model, key }, messages, { signal, effort, tool, final, maxTokens }) {
  if (!base || !model) throw Object.assign(new Error('请先在「AI 设置」中填写并保存提供商配置。'), { status: 503 });
  const endpoint = aiEndpoint(base);
  const official = endpoint.origin === deepSeek.base;
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
    body: JSON.stringify({ model, messages,
      ...(maxTokens && { max_tokens: maxTokens }),
      ...(tool && { tools: [{ type: 'function', function: tool.definition }], tool_choice: final ? 'none' : 'auto' }),
      ...(official && { thinking: { type: effort && effort !== 'none' ? 'enabled' : 'disabled' } }),
      ...(effort && !(official && effort === 'none') && { reasoning_effort: effort }),
    }),
  }).catch(() => {
    throw Object.assign(new Error('无法连接模型 API，或请求超时。'), { status: 502 });
  });
  if (!response.ok) {
    if (tool && [400, 422, 501].includes(response.status)) {
      throw Object.assign(new Error('模型拒绝了原文检索工具。'), { code: 'AI_TOOL_REJECTED', status: 502 });
    }
    if (effort && [400, 422].includes(response.status)) {
      throw Object.assign(new Error('模型 API 拒绝了这次请求（HTTP ' + response.status +
        '）。请检查模型 ID，或将推理强度切回默认后重试。'), { status: 502 });
    }
    throw Object.assign(new Error('模型 API 返回 HTTP ' + response.status + '，请检查地址、模型和密钥。'), { status: 502 });
  }
  const result = await response.json().catch(() => null);
  const choice = result?.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw Object.assign(new Error('模型输出达到长度上限。'), { code: 'AI_OUTPUT_LIMIT', status: 502 });
  }
  const usage = result?.usage;
  const counts = {
    input: usage?.prompt_tokens,
    output: usage?.completion_tokens,
    cached: usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens,
  };
  return { message: choice?.message, usage: Object.fromEntries(Object.entries(counts).filter(([, count]) =>
    Number.isSafeInteger(count) && count >= 0)) };
}

export async function aiChat(config, messages, {
  json = false, signal, timeout = 60000, effort, withUsage = false, tool, maxTokens,
} = {}) {
  const deadline = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  const options = { signal: deadline, effort, tool, maxTokens };
  const continuation = [];
  const usage = {};
  const seen = new Set();
  let reply;
  for (let round = 0; ; round++) {
    const final = round === 4;
    try {
      reply = await requestChat(config, [...messages, ...continuation], { ...options, final });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
    for (const [key, value] of Object.entries(reply.usage)) usage[key] = (usage[key] || 0) + value;
    if (tool && hasDeepSeekToolMarkup(reply.message?.content)) {
      const calls = reply.message.tool_calls?.length ? reply.message.tool_calls
        : decodeDeepSeekToolMarkup(reply.message.content);
      reply.message = { ...reply.message, content: null, tool_calls: calls };
    }
    if (!tool || !reply.message?.tool_calls?.length) break;
    if (final) throw Object.assign(new Error('模型未在 PDF 查询结束后给出回答。'), { status: 502 });
    const { content, reasoning_content, tool_calls: calls } = reply.message;
    continuation.push({ role: 'assistant', content, reasoning_content, tool_calls: calls });
    for (const call of calls) {
      if (typeof call?.id !== 'string' || seen.has(call.id) || call.type !== 'function') {
        throw Object.assign(new Error('模型返回了无效的原文检索请求。'), { status: 502 });
      }
      seen.add(call.id);
      const data = seen.size <= 8 && call.function?.name === tool.definition.name
        ? await tool.run(call.function.arguments) : { error: '本轮 PDF 查询次数已用完或工具不存在。' };
      continuation.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(data) });
    }
  }
  try {
    const content = reply.message.content;
    const trimmed = content.trim();
    if (!trimmed) throw new Error();
    const value = json ? JSON.parse(trimmed.replace(/^```(?:json)?\s*|\s*```$/gi, '')) : tool ? content : trimmed;
    if (!withUsage) return value;
    if (tool) continuation.push({ role: 'assistant', content, reasoning_content: reply.message.reasoning_content });
    return { value, usage, ...(tool && { continuation }) };
  } catch {
    throw Object.assign(new Error('模型没有返回可读取的内容。'), { status: 502 });
  }
}
