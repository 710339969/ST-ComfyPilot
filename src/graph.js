/**
 * ComfyUI 图形格式（UI / "Save" 出来的那份）→ API 格式（POST /prompt 要的那份）
 *
 * 纯函数，不碰 DOM、不碰 fetch，可以在 Node 里直接跑离线测试。
 *
 * 这里要处理的，恰好是那些「导入 JSON 就能跑」的插件经常栽跟头的地方：
 *   1. mode=2(mute) / mode=4(bypass)：文件里躺着的支路不能执行。
 *      rgthree 的 Fast Groups Bypasser 就是把 group 里所有节点写成 mode=4，
 *      所以一个 72 节点的文件里可能只有 35 个真在跑。
 *   2. Reroute / PrimitiveNode：前端专用，API 里没有这两种节点。
 *   3. rgthree 的动态节点：Power Lora Loader / Any Switch / Seed。
 *      它们在后端有 Python 实现，但输入名和 widget 结构跟普通节点不同
 *      （lora_1 / any_01 这种），必须逐个特殊处理。
 *   4. widget → input 的名字映射：必须按 /object_info 的声明顺序吃 widgets_values，
 *      而且 seed 后面那个 control_after_generate 是纯前端控件，不能当成输入发出去。
 */

const UI_ONLY = new Set([
  'Note',
  'MarkdownNote',
  'Reroute',
  'PrimitiveNode',
  'Label (rgthree)',
  'Bookmark (rgthree)',
  'Fast Groups Bypasser (rgthree)',
  'Fast Groups Muter (rgthree)',
  'Fast Groups Bypasser (rgthree) ',
]);

export const isUiOnly = (t) => UI_ONLY.has(t) || /^Reroute/.test(t) || t === 'PrimitiveNode';

/** 常见节点的 widget 顺序兜底表。线上优先用 /object_info，这里只给离线分析兜底。 */
const WIDGET_ORDER = {
  KSampler: ['seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'],
  KSamplerAdvanced: ['add_noise', 'noise_seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'start_at_step', 'end_at_step', 'return_with_leftover_noise'],
  SamplerCustom: ['add_noise', 'noise_seed', 'control_after_generate', 'cfg'],
  CLIPTextEncode: ['text'],
  CLIPLoader: ['clip_name', 'type', 'device'],
  UNETLoader: ['unet_name', 'weight_dtype'],
  CheckpointLoaderSimple: ['ckpt_name'],
  VAELoader: ['vae_name'],
  LoraLoader: ['lora_name', 'strength_model', 'strength_clip'],
  LoraLoaderModelOnly: ['lora_name', 'strength_model'],
  EmptyLatentImage: ['width', 'height', 'batch_size'],
  EmptySD3LatentImage: ['width', 'height', 'batch_size'],
  LatentUpscaleBy: ['upscale_method', 'scale_by'],
  ModelSamplingAuraFlow: ['shift'],
  SaveImage: ['filename_prefix'],
  PreviewImage: [],
  VAEDecode: [],
  ConditioningZeroOut: [],
  PrimitiveStringMultiline: ['value'],
  StringConcatenate: ['string_a', 'string_b', 'delimiter'],
  'CR Prompt Text': ['prompt'],
  'CR Text Concatenate': ['text1', 'text2', 'separator'],
  'CR SDXL Aspect Ratio': ['width', 'height', 'ratio', 'action', 'swap_dimensions', 'upscale_factor'],
  ResolutionSelector: ['aspect_ratio', 'megapixels', 'multiple'],
  'Seed (rgthree)': ['seed', 'control_after_generate'],
  UltralyticsDetectorProvider: ['model_name'],
  ModelAttentionBackend: ['attention_backend'],
  'SkipLayerGuidanceDiTSimple': ['double_layers', 'single_layers', 'start_percent', 'end_percent'],
  'ImageSmartSharpen+': ['sharpen_radius', 'sigma', 'alpha', 'sharpening'],
  'Image Comparer (rgthree)': ['images'],
  'LoadImageOutput': ['image', 'upload'],
  InpaintModelConditioning: ['noise_mask'],
  'easy cleanGpuUsed': [],
  'easy showAnything': [],
  GetImageSize: [],
  WD14Tagger: ['model', 'threshold', 'character_threshold', 'replace_underscore', 'trailing_comma'],
  PrimitiveFloat: ['value'],
  PrimitiveInt: ['value'],
  PrimitiveString: ['value'],
  'Any Switch (rgthree)': [],
  'Power Primitive': ['value'],
  FaceDetailer: [
    'guide_size', 'guide_size_for', 'max_size', 'seed', 'control_after_generate',
    'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise', 'feather', 'noise_mask',
    'force_inpaint', 'bbox_threshold', 'bbox_dilation', 'bbox_crop_factor',
    'sam_detection_hint', 'sam_dilation', 'sam_threshold', 'sam_bbox_expansion',
    'sam_mask_hint_threshold', 'sam_mask_hint_use_negative', 'drop_size', 'wildcard',
    'cycle', 'inpaint_model', 'noise_mask_feather', 'tiled_encode', 'tiled_decode',
  ],
};

const CONTROL_WIDGET = new Set(['control_after_generate', 'control_filter_list']);

const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

const isComboSpec = (type) =>
  Array.isArray(type) || type === 'COMBO';

const isPrimitiveType = (type) =>
  type === 'INT' || type === 'FLOAT' || type === 'STRING' || type === 'BOOLEAN';

/**
 * 从 /object_info 里推出某个节点类「widget 顺序 + 哪些是控件」。
 * 返回 [{name, isControl}]
 */
function widgetPlanFromObjectInfo(objectInfo, classType) {
  const info = objectInfo?.[classType];
  if (!info?.input) return null;
  const plan = [];
  for (const section of ['required', 'optional']) {
    const block = info.input[section];
    if (!block) continue;
    for (const [name, spec] of Object.entries(block)) {
      if (!Array.isArray(spec)) continue;
      const [type, opts = {}] = spec;
      if (opts.forceInput) continue; // 只能连线，不占 widget
      if (!(isComboSpec(type) || isPrimitiveType(type))) continue;
      plan.push({ name, isControl: false });
      // seed 后面跟一个纯前端控件
      if (opts.control_after_generate || opts.control_after_generate_start) {
        plan.push({ name: 'control_after_generate', isControl: true });
      }
    }
  }
  return plan;
}

function widgetPlanFallback(classType) {
  const order = WIDGET_ORDER[classType];
  if (!order) return null;
  return order.map((name) => ({ name, isControl: CONTROL_WIDGET.has(name) }));
}

/**
 * 有些自定义节点在 /object_info 里没声明 control_after_generate，
 * 但前端照样会往 widgets_values 里写一个 "fixed"（FaceDetailer 就是这种情况）。
 * 一旦数量对不上，整条参数链会从 seed 后面开始错位一格：
 * steps 拿到 "fixed"、cfg 拿到原来的步数、采样器拿到原来的 cfg……
 * 这种图不会报错，只会画得很怪，所以必须在提交前就纠正。
 */
function alignControlWidgets(plan, widgetCount) {
  if (widgetCount <= plan.length) return plan;
  const deficit = widgetCount - plan.length;
  const idx = plan.findLastIndex((s) => !s.isControl && /^(noise_seed|seed)$/.test(s.name));
  if (idx < 0) return plan;
  if (plan[idx + 1]?.isControl) return plan; // 已经声明过，缺的不是它
  const pad = Array.from({ length: deficit }, () => ({ name: 'control_after_generate', isControl: true }));
  return [...plan.slice(0, idx + 1), ...pad, ...plan.slice(idx + 1)];
}

export function widgetPlan(classType, objectInfo, widgetCount = null) {
  const plan = widgetPlanFromObjectInfo(objectInfo, classType) ?? widgetPlanFallback(classType);
  if (!plan || widgetCount == null) return plan;
  return alignControlWidgets(plan, widgetCount);
}

function sameType(a, b) {
  if (a == null || b == null) return false;
  if (a === b) return true;
  const norm = (t) => String(t).split(',').map((x) => x.trim()).filter(Boolean);
  const A = norm(a);
  const B = norm(b);
  if (A.includes('*') || B.includes('*')) return true;
  return A.some((x) => B.includes(x));
}

function normalizeLinks(links) {
  const map = new Map();
  for (const l of links || []) {
    if (Array.isArray(l)) {
      map.set(l[0], { id: l[0], from: l[1], fromSlot: l[2], to: l[3], toSlot: l[4], type: l[5] });
    } else if (l && typeof l === 'object') {
      map.set(l.id, { id: l.id, from: l.origin_id, fromSlot: l.origin_slot, to: l.target_id, toSlot: l.target_slot, type: l.type });
    }
  }
  return map;
}

/**
 * 主转换函数
 * @param {object} workflow  UI 格式（含 nodes / links）
 * @param {object|null} objectInfo  /object_info 结果，有就用它推 widget 顺序
 * @returns {{api: object, report: object}}
 */
export function convert(workflow, objectInfo = null) {
  const nodes = new Map();
  for (const n of workflow.nodes || []) nodes.set(n.id, n);
  const linkById = normalizeLinks(workflow.links);

  const report = {
    total: nodes.size,
    muted: 0,
    bypassed: 0,
    uiOnly: 0,
    live: 0,
    unknownClasses: [],
    literalLinks: 0,
  };

  /** 顺着 bypass / reroute / primitive 走到真正的产出者 */
  function resolveSource(fromId, fromSlot, guard = 0) {
    if (guard > 32) return null;
    const n = nodes.get(fromId);
    if (!n) return null;

    if (n.type === 'PrimitiveNode') {
      report.literalLinks++;
      return { literal: n.widgets_values?.[0] };
    }
    if (/^Reroute/.test(n.type) || n.type === 'Reroute') {
      const link = n.inputs?.[0]?.link;
      if (link == null) return null;
      const e = linkById.get(link);
      return e ? resolveSource(e.from, e.fromSlot, guard + 1) : null;
    }
    if (n.mode === 2) return null;
    if (n.mode === 4) {
      const outSlot = n.outputs?.[fromSlot];
      const outType = outSlot?.type;
      const outsOfType = (n.outputs || []).filter((o) => sameType(o.type, outType));
      const k = outsOfType.indexOf(outSlot);
      const insOfType = (n.inputs || []).filter((i) => sameType(i.type, outType));
      const target = insOfType[k >= 0 ? k : 0];
      if (!target || target.link == null) return null;
      const e = linkById.get(target.link);
      return e ? resolveSource(e.from, e.fromSlot, guard + 1) : null;
    }
    if (isUiOnly(n.type)) return null;
    return { id: fromId, slot: fromSlot };
  }

  function buildInputs(n) {
    const inputs = {};
    const linkedNames = new Set();

    // 1) 连线
    for (const inp of n.inputs || []) {
      if (inp.link == null) continue;
      const e = linkById.get(inp.link);
      if (!e) continue;
      const r = resolveSource(e.from, e.fromSlot);
      if (!r) continue;
      if (r.literal !== undefined) {
        inputs[inp.name] = r.literal;
      } else {
        inputs[inp.name] = [String(r.id), r.slot];
      }
      linkedNames.add(inp.name);
    }

    // 2) rgthree 动态节点
    if (n.type === 'Power Lora Loader (rgthree)') {
      let idx = 1;
      for (const v of asArray(n.widgets_values)) {
        if (!v || typeof v !== 'object' || !('lora' in v)) continue;
        inputs[`lora_${idx}`] = {
          on: !!v.on,
          lora: v.lora,
          strength: v.strength ?? 1,
          ...(v.strengthTwo != null ? { strengthTwo: v.strengthTwo } : {}),
        };
        idx++;
      }
      return inputs;
    }

    // 3) widget → input
    const wv = asArray(n.widgets_values);
    const plan = widgetPlan(n.type, objectInfo, wv.length);
    if (!plan) {
      if (!report.unknownClasses.includes(n.type)) report.unknownClasses.push(n.type);
      // 不认识就尽量原样塞进去，至少别丢数据
      (wv || []).forEach((v, i) => {
        if (!(String(i) in inputs)) inputs[`widget_${i}`] = v;
      });
      return inputs;
    }

    let cursor = 0;
    for (const step of plan) {
      if (cursor >= wv.length) break;
      const value = wv[cursor++];
      if (step.isControl) continue;
      if (linkedNames.has(step.name)) continue; // 已经被连线覆盖
      inputs[step.name] = value;
    }
    return inputs;
  }

  const api = {};
  for (const [id, n] of nodes) {
    if (n.mode === 2) { report.muted++; continue; }
    if (n.mode === 4) { report.bypassed++; continue; }
    if (isUiOnly(n.type)) { report.uiOnly++; continue; }

    const inputs = buildInputs(n);
    api[String(id)] = {
      class_type: n.type,
      inputs,
      _meta: { title: n.title || n.type },
      _order: n.order ?? 0,
      _uiId: id,
      _outTypes: (n.outputs || []).map((o) => o.type),
      _inTypes: Object.fromEntries((n.inputs || []).map((i) => [i.name, i.type])),
      _widgets: n.widgets_values || [],
    };
    report.live++;
  }

  return { api, report, nodes, linkById, resolveSource };
}

/** 顺着输入往上找到「真正持有这个字面值」的节点 */
export function followToOwner(api, id, key, guard = 0) {
  if (guard > 24) return null;
  const node = api[String(id)];
  if (!node) return null;
  const v = node.inputs?.[key];
  if (v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return { nodeId: String(id), key, value: v };
  }
  if (Array.isArray(v)) {
    const [uid, uslot] = v;
    const up = api[String(uid)];
    if (!up) return null;
    // 输出槽名和输入名常常同名；不同名就退到唯一的同类型输入
    const preferred = key in (up.inputs || {}) ? key : null;
    if (preferred) return followToOwner(api, uid, preferred, guard + 1);
    const upType = up._outTypes?.[uslot];
    const cands = Object.entries(up.inputs || {}).filter(([k, val]) => {
      const t = up._inTypes?.[k];
      return typeof val !== 'object' && sameType(t, upType);
    });
    if (cands.length === 1) return followToOwner(api, uid, cands[0][0], guard + 1);
  }
  return null;
}

export function paramValue(api, id, key) {
  const own = followToOwner(api, id, key);
  return own?.value ?? null;
}
