/**
 * 槽位识别：从转换后的 API 图里，判断「这块图该往哪儿写字」。
 *
 * 这是整件事的关键。绝大多数插件失败，是因为它们假设：
 *   正向提示词 = 某个 CLIPTextEncode 的 text 输入框。
 * 而你的工作流里，那个 text 往往是一条链：
 *   【主输入框】+【质量前缀】+【画师】+【画风】→ 拼接 → 拼接 → 拼接 → CLIPTextEncode
 * text 是连线，不是输入框。写进去的字符会被直接忽略。
 *
 * 所以这里做三件事：
 *   1. 结构回溯：顺着 CONDITIONING 往上游走，再顺着 STRING 链走到真正存文字的节点。
 *   2. 语义归类：用中文节点标题判断哪段该由我们写、哪段必须保持原样。
 *   3. 尺寸/种子：直接落在 latent 与 sampler 自己的 widget 上（必要时断开连线覆盖）。
 */

import { followToOwner } from './graph.js';

const TEXT_ENCODERS = new Set([
  'CLIPTextEncode',
  'CLIPTextEncodeSDXL',
  'CLIPTextEncodeSDXLRefiner',
  'BNK_CLIPTextEncodeAdvanced',
  'smZ_CLIPTextEncode',
]);

const LATENT_CLASSES = new Set([
  'EmptyLatentImage',
  'EmptySD3LatentImage',
  'EmptyFlux2LatentImage',
  'EmptyFluxLatentImage',
  'EmptyHunyuanLatentVideo',
  'EmptyLatentImagePresets',
]);

const SAMPLER_CLASSES = new Set([
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
]);

/** 这一颗采样器是不是「从零开始」的第一遍 */
function isFirstPass(node) {
  if (!node) return false;
  if (node.class_type === 'KSamplerAdvanced') {
    return (node.inputs.start_at_step ?? 0) === 0 && (node.inputs.add_noise ?? 'enable') === 'enable';
  }
  if (node.class_type === 'KSampler') return (node.inputs.denoise ?? 1) >= 0.999;
  return true;
}

/**
 * 找出真正的第一遍采样器：它的 latent 直接来自空 latent。
 * 这比「按节点顺序取第一个」可靠——有些工作流里第二段反而排在前面。
 */
export function findBaseSampler(api, samplers) {
  for (const id of samplers) {
    const lat = api[id]?.inputs?.latent_image;
    if (Array.isArray(lat) && LATENT_CLASSES.has(api[String(lat[0])]?.class_type)) return id;
  }
  for (const id of samplers) if (isFirstPass(api[id])) return id;
  return samplers[0] ?? null;
}

/**
 * 快速档：只保留第一遍采样。
 *
 * 二次采样在写法上是「顺着放大后的 latent 再跑一遍」，不是必须的。
 * 摘掉它要同时处理三件事，少一件就会出脏图或断链：
 *   1. 把下游对第二段输出的引用改接到第一段；
 *   2. 如果第一段原本 return_with_leftover_noise=enable（留给第二段继续加噪），
 *      要改成 disable，否则单独解码会带着残噪；
 *   3. 顺手把 FaceDetailer 摘掉（它最慢，占整张图三成时间）。
 */
export function applyFast(api, slots, { maxSteps = 0, dropDetailer = true } = {}) {
  const samplers = slots?.samplers || [];
  const base = findBaseSampler(api, samplers);
  const dropped = { samplers: [], detailers: [], steps: null };

  if (base) {
    for (const id of samplers) {
      if (String(id) === String(base)) continue;
      for (const n of Object.values(api)) {
        for (const [k, v] of Object.entries(n.inputs || {})) {
          if (Array.isArray(v) && String(v[0]) === String(id)) n.inputs[k] = [String(base), 0];
        }
      }
      delete api[id];
      dropped.samplers.push(String(id));
    }

    // 第一段原本是「半成品，留给第二段接着跑」的，现在它要单独交付，得把残噪关掉
    const b = api[base];
    if (b && b.inputs.return_with_leftover_noise === 'enable') b.inputs.return_with_leftover_noise = 'disable';

    if (maxSteps > 0 && typeof b?.inputs.steps === 'number') {
      const next = Math.min(b.inputs.steps, maxSteps);
      b.inputs.steps = next;
      if (b.class_type === 'KSamplerAdvanced' && typeof b.inputs.end_at_step === 'number') {
        b.inputs.end_at_step = Math.min(b.inputs.end_at_step, next);
      }
      dropped.steps = next;
    }
    slots.baseSampler = String(base);
  }

  if (dropDetailer) {
    for (const id of Object.keys(api)) {
      if (!/FaceDetailer|ImpactFaceDetailer/i.test(api[id].class_type)) continue;
      const src = api[id].inputs?.image;
      if (!Array.isArray(src)) continue;
      for (const n of Object.values(api)) {
        for (const [k, v] of Object.entries(n.inputs || {})) {
          if (Array.isArray(v) && String(v[0]) === String(id)) n.inputs[k] = src;
        }
      }
      delete api[id];
      dropped.detailers.push(String(id));
    }
  }

  return dropped;
}

/**
 * 资产体检：工作流里引用的模型，在 ComfyUI 当前的可用列表里存不存在。
 * 依据就是 /object_info 里各个 loader 的枚举值——那是后端自己报的清单，比猜文件名可靠。
 */
export function checkAssets(api, objectInfo) {
  const missing = [];
  if (!objectInfo) return missing;
  const EXT = /\.(safetensors|ckpt|pt|pth|gguf|bin|onnx|pkl|yaml)$/i;
  const norm = (x) => String(x).replace(/\\/g, '/').toLowerCase();

  for (const [id, node] of Object.entries(api)) {
    const spec = objectInfo[node.class_type]?.input;
    if (!spec) continue;
    const all = { ...(spec.required || {}), ...(spec.optional || {}) };
    for (const [key, val] of Object.entries(node.inputs || {})) {
      if (typeof val !== 'string' || !EXT.test(val)) continue;
      const s = all[key];
      if (!Array.isArray(s)) continue;
      const [type, opts] = s;
      const options = Array.isArray(type) ? type : Array.isArray(opts?.options) ? opts.options : null;
      if (!options?.length) continue;
      if (!options.some((o) => norm(o) === norm(val))) {
        missing.push({ nodeId: id, classType: node.class_type, input: key, value: val });
      }
    }
  }
  return missing;
}

/** 这些节点的意思是「负向留空」，不能再往上游找文字 */
const NEGATIVE_TERMINAL = /ZeroOut|ConditioningZero|ConditioningSetAreaEmpty/i;

function typeMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const norm = (t) => String(t).split(',').map((x) => x.trim()).filter(Boolean);
  const A = norm(a);
  const B = norm(b);
  if (A.includes('*') || B.includes('*')) return true;
  return A.some((x) => B.includes(x));
}

const COND_INPUT = /cond|positive|negative/i;
const IGNORE_STRING_KEYS = new Set(['delimiter', 'separator', 'string_delimiter']);

const isTextEncoder = (cls) => TEXT_ENCODERS.has(cls) || /CLIPTextEncode/i.test(cls);

function pushUnique(acc, item) {
  if (acc.some((x) => x.nodeId === item.nodeId && x.key === item.key)) return;
  acc.push(item);
}

/** 顺着 STRING 连线往上游走，收集真正持有文字的节点 */
function walkStringProviders(api, id, acc, depth = 0) {
  if (depth > 16) return;
  const node = api[String(id)];
  if (!node) return;
  for (const [key, val] of Object.entries(node.inputs || {})) {
    if (IGNORE_STRING_KEYS.has(key)) continue;
    if (typeof val === 'string') {
      const t = node._inTypes?.[key];
      if (t && !/STRING|text/i.test(String(t))) continue;
      pushUnique(acc, { nodeId: String(id), key, value: val, title: node._meta?.title || '' });
    } else if (Array.isArray(val)) {
      const up = api[String(val[0])];
      if (!up) continue;
      const outType = up._outTypes?.[val[1]];
      // 只走 STRING 分支，避免顺着 clip/model 连线走到加载器上
      if (outType && !/STRING|text/i.test(String(outType))) continue;
      walkStringProviders(api, val[0], acc, depth + 1);
    }
  }
}

function collectFromEncoder(api, encoderId, acc) {
  const node = api[String(encoderId)];
  if (!node) return;
  const entries = Object.entries(node.inputs || {}).sort((a, b) => {
    const score = (k) => (/^text$/i.test(k) ? 0 : /text|prompt/i.test(k) ? 1 : 2);
    return score(a[0]) - score(b[0]);
  });
  for (const [key, val] of entries) {
    if (IGNORE_STRING_KEYS.has(key)) continue;
    if (typeof val === 'string') {
      pushUnique(acc, { nodeId: String(encoderId), key, value: val, title: node._meta?.title || '' });
    } else if (Array.isArray(val)) {
      const up = api[String(val[0])];
      const outType = up?._outTypes?.[val[1]];
      if (outType && !/STRING|text/i.test(String(outType))) continue;
      walkStringProviders(api, val[0], acc);
    }
  }
}

function traceConditioning(api, startId, acc, seen = new Set()) {
  const id = String(startId);
  if (seen.has(id)) return;
  seen.add(id);
  const node = api[id];
  if (!node) return;

  if (NEGATIVE_TERMINAL.test(node.class_type)) return; // 负向被显式清零，不再找文字
  if (isTextEncoder(node.class_type)) {
    collectFromEncoder(api, id, acc);
    return;
  }

  let followed = false;
  for (const [key, val] of Object.entries(node.inputs || {})) {
    if (!Array.isArray(val)) continue;
    const up = api[String(val[0])];
    if (!up) continue;
    const upOut = up._outTypes?.[val[1]];
    if (upOut && !typeMatch(upOut, 'CONDITIONING')) continue;
    if (!upOut && !COND_INPUT.test(key)) continue;
    traceConditioning(api, val[0], acc, seen);
    followed = true;
  }
  if (!followed && 'text' in (node.inputs || {})) {
    collectFromEncoder(api, id, acc);
  }
}

const KIND_RULES = [
  ['negative', /负向|负面|反向|禁止|屏蔽|negative|worst\s*quality/i],
  ['quality', /质量|前缀|推荐|画质|quality/i],
  ['artist', /画师|artist/i],
  ['style', /画风|风格|style/i],
  ['main', /主输入|主体|画面|场景|描述|内容|构图|prompt|提示词/i],
];

export const classify = (provider) => {
  const t = provider.title || '';
  for (const [kind, re] of KIND_RULES) if (re.test(t)) return kind;
  return 'unknown';
};

function pickMain(providers) {
  const explicit = providers.find((p) => classify(p) === 'main');
  if (explicit) return explicit;
  const sorted = [...providers].sort((a, b) => (b.value?.length || 0) - (a.value?.length || 0));
  return sorted[0] || null;
}

function countAncestors(api, id, seen = new Set()) {
  if (seen.has(id)) return 0;
  seen.add(id);
  let n = 1;
  for (const v of Object.values(api[id]?.inputs || {})) {
    if (Array.isArray(v)) n += countAncestors(api, v[0], seen);
  }
  return n;
}

export function detectSlots(api) {
  const ids = Object.keys(api);
  const slots = {
    positive: null,
    negative: null,
    width: null,
    height: null,
    batch: null,
    seed: null,
    samplers: [],
    outputs: [],
    loaders: {},
    pipelines: [],
    requiresImage: false,
  };
  const notes = [];

  const samplers = ids.filter((id) => SAMPLER_CLASSES.has(api[id].class_type));
  slots.samplers = samplers;

  const primary = samplers[0];
  if (primary) {
    const posInput = api[primary].inputs?.positive ?? api[primary].inputs?.conditioning;
    if (Array.isArray(posInput)) {
      const acc = [];
      traceConditioning(api, posInput[0], acc);
      const main = pickMain(acc);
      if (main) {
        slots.positive = {
          encoderNode: String(posInput[0]),
          providers: acc,
          main,
          keep: acc.filter((p) => p !== main),
        };
      } else {
        notes.push('正向：追到编码器了，但没找到可写的文字节点');
      }
    }
    const negInput = api[primary].inputs?.negative;
    if (Array.isArray(negInput)) {
      const acc = [];
      traceConditioning(api, negInput[0], acc);
      const main = pickMain(acc);
      if (main) slots.negative = { encoderNode: String(negInput[0]), providers: acc, main };
      else notes.push('负向：空（工作流用 ZeroOut 清零，这是正常的）');
    }
  } else {
    notes.push('没找到采样器，无法定位提示词');
  }

  // 尺寸：直接读 latent 自己的 widget；写入时覆盖连线，保证生效
  let latentId = null;
  if (primary) {
    const lat = api[primary].inputs?.latent_image;
    if (Array.isArray(lat)) latentId = String(lat[0]);
  }
  if (!latentId) latentId = ids.find((id) => LATENT_CLASSES.has(api[id].class_type)) ?? null;
  if (latentId) {
    const wv = api[latentId]._widgets || [];
    slots.latentNode = latentId;
    slots.width = { nodeId: latentId, key: 'width', value: wv[0] ?? null };
    slots.height = { nodeId: latentId, key: 'height', value: wv[1] ?? null };
    slots.batch = { nodeId: latentId, key: 'batch_size', value: wv[2] ?? 1 };
  } else {
    notes.push('没找到空 latent 节点，尺寸可能由上采样或分辨率节点决定');
  }

  // 种子（常常是连线到 rgthree 的 Seed 节点，要顺着找）
  for (const s of samplers) {
    const inputs = api[s].inputs || {};
    const key = 'seed' in inputs ? 'seed' : 'noise_seed' in inputs ? 'noise_seed' : null;
    if (!key) continue;
    const owner = followToOwner(api, s, key);
    if (owner) {
      slots.seed = { nodeId: s, key, value: owner.value, ownerNode: owner.nodeId };
      break;
    }
  }

  // 输出节点：取上游最深的那个（多段采样时，最后一段才是成品）
  const saves = ids.filter((id) => api[id].class_type === 'SaveImage');
  const previews = ids.filter((id) => api[id].class_type === 'PreviewImage');
  const ordered = (saves.length ? saves : previews)
    .map((id) => ({ id, depth: countAncestors(api, id) }))
    .sort((a, b) => b.depth - a.depth);
  slots.outputs = ordered.map((x) => x.id);

  // 底模 / 文本编码器 / VAE
  for (const id of ids) {
    const cls = api[id].class_type;
    if (cls === 'UNETLoader') slots.loaders.unet = api[id].inputs;
    if (cls === 'CheckpointLoaderSimple') slots.loaders.checkpoint = api[id].inputs;
    if (cls === 'CLIPLoader') slots.loaders.clip = api[id].inputs;
    if (cls === 'VAELoader') slots.loaders.vae = api[id].inputs;
  }

  // 图生图 / 编辑流：需要外部输入图，不能纯文生图
  slots.requiresImage =
    ids.some((id) => /^LoadImage/.test(api[id].class_type)) &&
    !ids.some((id) => LATENT_CLASSES.has(api[id].class_type));

  slots.pipelines = samplers.map((id) => {
    const n = api[id];
    return {
      id,
      cls: n.class_type,
      steps: n.inputs.steps ?? null,
      cfg: n.inputs.cfg ?? null,
      sampler: n.inputs.sampler_name ?? null,
      scheduler: n.inputs.scheduler ?? null,
      denoise: n.inputs.denoise ?? (n.inputs.start_at_step != null ? `${n.inputs.start_at_step}→${n.inputs.end_at_step}` : null),
    };
  });
  slots.hasFaceDetailer = ids.some((id) => /FaceDetailer/i.test(api[id].class_type));
  slots.hasUpscale = ids.some((id) => /Upscale/i.test(api[id].class_type));

  return { slots, notes };
}

/** 把正向文字写进识别出来的那个槽 */
export function applyPositive(api, slots, text) {
  const t = slots?.positive?.main;
  if (!t) return false;
  const node = api[t.nodeId];
  if (!node) return false;
  node.inputs[t.key] = text;
  return true;
}

/** 写尺寸：覆盖连线，直接落在 latent 的 widget 上 */
export function applySize(api, slots, width, height) {
  let ok = false;
  if (slots?.width?.nodeId) {
    api[slots.width.nodeId].inputs.width = width;
    ok = true;
  }
  if (slots?.height?.nodeId) {
    api[slots.height.nodeId].inputs.height = height;
    ok = true;
  }
  return ok;
}

export function applySeed(api, slots, seed) {
  const s = slots?.seed;
  if (!s) return false;
  api[s.nodeId].inputs[s.key] = seed;
  return true;
}

/**
 * 换底模：同一个家族里，量化版（int8）往往快一倍、画质几乎不变。
 *
 * 只在 /object_info 明确列出候选文件时才换——绝不猜文件名，也绝不下载。
 * 找不到匹配就原样不动，宁可慢，不能因为猜错文件名让整条链失败。
 */
export function applyModelPreference(api, objectInfo, re) {
  if (!re || !objectInfo) return null;
  const unetId = Object.keys(api).find((id) => api[id].class_type === 'UNETLoader');
  if (!unetId) return null;

  const spec = objectInfo.UNETLoader?.input?.required?.unet_name;
  const options = Array.isArray(spec?.[0]) ? spec[0] : [];
  if (!options.length) return null;

  const current = api[unetId].inputs.unet_name;
  if (typeof current === 'string' && re.test(current)) return null; // 已经是首选

  const pick = options.find((o) => re.test(o));
  if (!pick) return null;

  api[unetId].inputs.unet_name = pick;
  return { from: current, to: pick };
}
