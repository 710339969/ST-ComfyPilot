/**
 * ComfyUI 客户端。
 *
 * 传输两条路：
 *   direct —— 浏览器直连 127.0.0.1:8188（需要 ComfyUI 开 CORS）
 *   proxy  —— 走酒馆的 /proxy/ 中转（需要在 ST 的 config.yaml 打开 enableCorsProxy）
 * 默认 auto：先直连，失败自动退回代理，两条都不通才报错，并把该改哪个开关写清楚。
 */

const PROXY_PREFIX = '/proxy/';

/** 展开 %date:yyyyMMddhhmmss% 之类的占位符 */
function expandTokens(prefix) {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const map = {
    yyyy: String(d.getFullYear()),
    MM: two(d.getMonth() + 1),
    dd: two(d.getDate()),
    hh: two(d.getHours()),
    mm: two(d.getMinutes()),
    ss: two(d.getSeconds()),
  };
  return String(prefix).replace(/%date(?::([^%]+))?%/gi, (_, fmt) =>
    fmt ? fmt.replace(/yyyy|MM|dd|hh|mm|ss/g, (t) => map[t] ?? t) : `${map.yyyy}${map.MM}${map.dd}`,
  );
}

function fetchWithTimeout(url, options, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

export class ComfyClient {
  constructor(baseUrl, transport = 'auto') {
    this.base = String(baseUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '');
    this.transport = transport;
    this.clientId = 'st-comfypilot-' + Math.random().toString(36).slice(2);
    this.resolved = null;
  }

  url(path) {
    if (/^https?:\/\//i.test(path)) return path;
    return this.base + (path.startsWith('/') ? path : '/' + path);
  }

  async #try(fn, label) {
    try {
      const r = await fn();
      this.resolved = label;
      return r;
    } catch (e) {
      e.transport = label;
      throw e;
    }
  }

  request(path, options = {}, timeout = 30000) {
    const direct = () => fetchWithTimeout(this.url(path), options, timeout);
    // 酒馆的 /proxy/ 把整段当作路径参数，明文 ?query 不会被转发 ——
    // ComfyUI 收到的是「没给目录」。把 ? 编码成 %3F，酒馆会解码回路径，
    // 目标 URL 拼起来就是完整的 /userdata?dir=...
    const proxied = () => fetchWithTimeout(PROXY_PREFIX + this.url(path).replace(/\?/g, '%3F'), options, timeout);

    if (this.transport === 'direct') return this.#try(direct, 'direct');
    if (this.transport === 'proxy') return this.#try(proxied, 'proxy');

    if (this.resolved === 'proxy') {
      return this.#try(proxied, 'proxy').catch(() => this.#try(direct, 'direct'));
    }
    return this.#try(direct, 'direct').catch(async (e1) => {
      try {
        return await this.#try(proxied, 'proxy');
      } catch (e2) {
        throw new Error(
          '连不上 ComfyUI。两条路都不通：\n' +
            `1) 直连 ${this.base} 失败：${e1.message}\n` +
            `2) 酒馆代理失败：${e2.message}\n\n` +
            '任选一条修好：\n' +
            '· 酒馆：编辑 config.yaml，把 enableCorsProxy 改成 true，重启酒馆（推荐）\n' +
            '· ComfyUI：启动时加 --enable-cors-header',
        );
      }
    });
  }

  async json(path, options, timeout) {
    const res = await this.request(path, options, timeout);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`${path} → HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    return res.json();
  }

  async test() {
    const stats = await this.json('/system_stats', {}, 8000);
    const dev = stats?.devices?.[0] ?? {};
    return {
      transport: this.resolved,
      comfyVersion: stats?.system?.comfyui_version ?? '?',
      python: stats?.system?.python_version?.split(' ')[0] ?? '?',
      device: dev.name ?? '?',
      vram: `${Math.round((dev.vram_total ?? 0) / 1024 / 1024 / 1024)}GB`,
      torch: stats?.system?.pytorch_version ?? '?',
    };
  }

  /** 列出用户在 ComfyUI 里 Save 过的工作流（走 /userdata，不用你导出文件） */
  async listWorkflows() {
    const raw = await this.json('/userdata?dir=workflows&recurse=true&split=false&full_info=true', {}, 15000);
    const items = Array.isArray(raw) ? raw : raw?.files ?? raw?.value ?? [];
    return items
      .map((it) => {
        const rawPath = typeof it === 'string' ? it : it.path || it.file || it.name || '';
        const baseName = typeof it === 'object' ? it.name || '' : '';
        // 有的是相对 workflows 的路径，有的是绝对路径，统一成相对 workflows/ 的形式
        let rel = String(rawPath).replace(/\\/g, '/');
        const idx = rel.lastIndexOf('workflows/');
        if (idx >= 0) rel = rel.slice(idx + 'workflows/'.length);
        else if (/^[a-zA-Z]:|^\//.test(rel)) rel = baseName;
        return { path: `workflows/${rel}`, name: rel, size: typeof it === 'object' ? it.size ?? 0 : 0 };
      })
      .filter((x) => x.name && /\.json$/i.test(x.name))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  /**
   * 取一个工作流文件。
   *
   * 这里有个坑：ComfyUI 的路由是 `/userdata/{file}`，只能匹配**一段**，
   * 所以 "workflows/xxx.json" 必须把斜杠编码成 %2F 才能被路由接住。
   * 而酒馆的 /proxy/ 会先把它解码一次再转发，于是 %2F 又变回 "/"，404。
   * 结论：直连时用 %2F，走代理时用 %252F（解码一次正好剩 %2F）。
   */
  async getWorkflow(path) {
    const p = path.startsWith('workflows/') ? path : `workflows/${path}`;
    const segs = p.split('/').map(encodeURIComponent);
    // 直连也必须把斜杠编码成 %2F：ComfyUI 的 /userdata/{file} 只匹配一段。
    // 之前这里写的是 segs.join('/')，在手机直连时会 404，扫描结果就是一堆 ⚠。
    const directForm = segs.join('%2F');
    const proxyForm = segs.join('%252F');

    // 这里不走 request() 的自动回退：它的错误被层层包装后已经分不清是哪一条路失败。
    // 直接按两种编码各发一次，谁通算谁，失败原因原样带出来。
    const proxyUrl = `${PROXY_PREFIX}${this.base}/userdata/${proxyForm}`;
    const directUrl = `${this.base}/userdata/${directForm}`;
    const candidates = this.transport === 'direct' ? [directUrl, proxyUrl] : [proxyUrl, directUrl];

    const errors = [];
    // 机器忙的时候（开着游戏、显存被占）代理偶尔会卡过 20 秒。这不是地址错，
    // 是单纯慢，所以同一地址再多试一次，超时也给足。
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const url of candidates) {
        try {
          const r = await fetchWithTimeout(url, {}, 45000);
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return await r.json();
        } catch (e) {
          errors.push(`${url.replace(location.origin, '')} → ${e.message}`);
        }
      }
    }
    throw new Error(`取工作流失败：${p}\n${errors.join('\n')}`);
  }

  async objectInfo() {
    return this.json('/object_info', {}, 60000);
  }

  async queue(apiGraph) {
    // 工作流里的 filename_prefix 常带 %date:yyyyMMddhhmmss% 这种占位符。
    // 在 ComfyUI 界面里由前端展开，走 API 提交时不会——不处理的话文件名会变成 "Moss-%date"。
    for (const node of Object.values(apiGraph)) {
      const p = node?.inputs?.filename_prefix;
      if (typeof p === 'string' && p.includes('%')) node.inputs.filename_prefix = expandTokens(p);
    }
    const body = JSON.stringify({ prompt: apiGraph, client_id: this.clientId });
    const data = await this.json('/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    }, 20000);
    if (data?.node_errors && Object.keys(data.node_errors).length) {
      const detail = Object.entries(data.node_errors)
        .map(([id, err]) => `节点${id}(${err.class_type}): ${(err.errors || []).map((e) => e.message || e.details).join('; ')}`)
        .join('\n');
      throw new Error('ComfyUI 拒绝了这张图：\n' + detail);
    }
    if (!data?.prompt_id) throw new Error('ComfyUI 没返回 prompt_id：' + JSON.stringify(data).slice(0, 300));
    return data.prompt_id;
  }

  async history(promptId) {
    return this.json(`/history/${promptId}`, {}, 15000);
  }

  /** 轮询直到出结果，返回图片描述数组 */
  async waitForImages(promptId, { timeout = 600000, interval = 900, onTick } = {}) {
    const started = Date.now();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (Date.now() - started > timeout) throw new Error('出图超时（超过 10 分钟）');
      let h = null;
      try {
        h = await this.history(promptId);
      } catch {
        /* 队列里还没写进 history，继续等 */
      }
      const entry = h?.[promptId];
      if (entry?.status?.status_str === 'error') {
        const msgs = (entry.status.messages || []).map((m) => (Array.isArray(m) ? m[1]?.message : '')).filter(Boolean);
        throw new Error('ComfyUI 执行出错：' + (msgs.join(' | ') || '未知错误，看 ComfyUI 控制台'));
      }
      const outputs = entry?.outputs;
      if (outputs) {
        const images = [];
        for (const [nodeId, out] of Object.entries(outputs)) {
          for (const img of out.images || []) images.push({ ...img, nodeId });
        }
        if (images.length) return images;
      }
      onTick?.(Date.now() - started);
      await new Promise((r) => setTimeout(r, interval));
    }
  }

  imagePath(img) {
    const q = new URLSearchParams({
      filename: img.filename,
      subfolder: img.subfolder || '',
      type: img.type || 'output',
    });
    return `/view?${q.toString()}`;
  }

  /** 取回图片二进制（走同一套传输，避开 img 的跨域限制） */
  async fetchImageBlob(img) {
    const res = await this.request(this.imagePath(img), {}, 60000);
    if (!res.ok) throw new Error(`取图失败 HTTP ${res.status}`);
    return res.blob();
  }

  async interrupt() {
    try {
      await this.request('/interrupt', { method: 'POST' }, 5000);
    } catch {
      /* 忽略：只中止自己的轮询也行 */
    }
  }
}
