/**
 * 插件自己的 LLM 通道。
 *
 * 为什么不能只借用主 API：
 *   酒馆的主 API 是给「写剧情」用的——通常是大上下文、贵、慢。
 *   本插件要的只是「把一段剧情压成一句画图提示词」，或者「从角色卡里抽 6 个字段」。
 *   这两件事的合适模型和主 API 往往不是同一个：手机上更是经常连不同的中转。
 *
 * 所以这里单开一条 OpenAI 兼容通道，完全独立于酒馆的连接设置。
 * 两种模式：
 *   main   —— 跟随酒馆主 API（generateRaw），不额外配置
 *   custom —— 用下面填的 baseUrl / key / model（任何 OpenAI 兼容接口）
 *
 * 跨域同 ComfyUI：手机上必须走酒馆的 /proxy/，否则浏览器会拦。
 */

const PROXY_PREFIX = '/proxy/';

function isLocalHost() {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(location.hostname);
}

function fetchWithTimeout(url, options, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

/** 接口地址规范化：允许填 https://x/v1、https://x/v1/、https://x/v1/chat/completions */
export function normalizeBase(baseUrl) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  b = b.replace(/\/chat\/completions$/i, '');
  return b;
}

async function callOnce(url, apiKey, body, timeout) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const r = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(body) }, timeout);
  const text = await r.text();
  if (!r.ok) {
    // 把服务商真正的原因带出来，别只报 401
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      detail = j?.error?.message || j?.message || detail;
    } catch { /* 不是 JSON 就用原文 */ }
    throw new Error(`API ${r.status}：${detail}`);
  }
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`接口返回的不是 JSON：${text.slice(0, 200)}`);
  }
  const content = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.text ?? '';
  if (!content) throw new Error('接口返回里没有 content（模型名可能不对，或这不是聊天接口）');
  return { content, usage: j?.usage || null, model: j?.model || body.model };
}

/**
 * 发一次对话请求。
 * transport: auto | direct | proxy —— auto 会先直连，失败再退代理（手机上直连必然失败）
 */
export async function chatComplete(
  { baseUrl, apiKey, model, messages, maxTokens = 400, temperature = 0.9, transport = 'auto' },
  timeout = 90000,
) {
  const base = normalizeBase(baseUrl);
  if (!base) throw new Error('没填接口地址（形如 https://api.deepseek.com/v1）');
  if (!model) throw new Error('没填模型名');

  const body = { model, messages, max_tokens: maxTokens, temperature, stream: false };
  const direct = `${base}/chat/completions`;
  const proxied = PROXY_PREFIX + direct;

  const run = (url) => callOnce(url, apiKey, body, timeout);

  if (transport === 'direct') return run(direct);
  if (transport === 'proxy') return run(proxied);
  if (!isLocalHost()) {
    // 手机上直连几乎必然被 CORS 拦，直接走代理，省一次必然失败的请求
    return run(proxied).catch((e) => {
      throw new Error(`${e.message}\n（已走酒馆代理；如果还是失败，检查 config.yaml 的 enableCorsProxy: true 并重启酒馆）`);
    });
  }
  try {
    return await run(direct);
  } catch (e) {
    if (/Failed to fetch|NetworkError|Load failed/i.test(e.message)) {
      return run(proxied).catch(() => {
        throw new Error(`${e.message}\n（直连和代理都不通）`);
      });
    }
    throw e;
  }
}

/** 连通性自检：发一句「只回 OK」，报告模型名与耗时 */
export async function pingApi(cfg) {
  const t0 = Date.now();
  const { content, model } = await chatComplete(
    { ...cfg, messages: [{ role: 'user', content: '只回四个字母：OK' }], maxTokens: 8, temperature: 0 },
    20000,
  );
  return { ok: true, ms: Date.now() - t0, reply: content.trim().slice(0, 40), model };
}
