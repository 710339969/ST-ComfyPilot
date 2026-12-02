/**
 * 离线探针：拿本机真实的 10 个工作流跑一遍转换 + 槽位识别 + 方言识别，
 * 把结果打出来。不依赖 ComfyUI 正在运行，也不需要 /object_info。
 *
 * 用法：node tools/probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

import { convert } from '../src/graph.js';
import { detectSlots } from '../src/slots.js';
import { detectDialect, dialectHint } from '../src/dialect.js';

const WF_DIR = process.env.WF_DIR || 'E:/ComfyUI_windows_portable-G313/ComfyUI/user/default/workflows';
const MODELS = process.env.MODELS_DIR || 'E:/ComfyUI_windows_portable-G313/ComfyUI/models';
const OBJECT_INFO = process.env.OBJECT_INFO || path.join(import.meta.dirname, '_object_info.json');

let objectInfo = null;
try {
  objectInfo = JSON.parse(fs.readFileSync(OBJECT_INFO, 'utf8'));
  console.log(`已载入 object_info（${Object.keys(objectInfo).length} 个节点类型）\n`);
} catch {
  console.log('未找到 object_info，退化为内置参数表（参数名可能与真实不符）\n');
}

function listFiles(dir, exts = ['.json']) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, exts));
    else if (exts.includes(path.extname(e.name).toLowerCase())) out.push(p);
  }
  return out;
}

const files = listFiles(WF_DIR);
console.log(`工作流目录: ${WF_DIR}`);
console.log(`找到 ${files.length} 个文件\n`);

for (const f of files.sort()) {
  const name = path.basename(f, '.json');
  let wf;
  try {
    wf = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    console.log(`✗ ${name}\n    JSON 解析失败: ${e.message}\n`);
    continue;
  }

  const { api, report } = convert(wf, objectInfo);
  const { slots, notes } = detectSlots(api);
  const d = detectDialect(api, slots);

  const p = slots.positive;
  const line = (k, v) => `   ${k.padEnd(10)} ${v}`;

  console.log(`━━━ ${name}`);
  console.log(`   节点 ${report.total} → 执行 ${report.live}（bypass ${report.bypassed} / mute ${report.muted} / 前端专用 ${report.uiOnly}）`);
  console.log(`   家族 ${d.family} · 方言 ${d.dialect}`);
  console.log(`   ${dialectHint(d)}`);
  console.log(line('正向写入', p ? `节点${p.main.nodeId} 「${p.main.title || ''}」 ${JSON.stringify((p.main.value || '').slice(0, 46))}` : '✗ 未识别'));
  if (p?.keep?.length) {
    console.log(line('保持原样', p.keep.map((k) => `节点${k.nodeId}「${k.title}」`).join(' / ')));
  }
  console.log(line('负向', slots.negative ? `节点${slots.negative.main.nodeId} ${JSON.stringify((slots.negative.main.value || '').slice(0, 40))}` : '✗ 无'));
  console.log(line('尺寸', slots.width ? `${slots.width.value}×${slots.height?.value} @节点${slots.width.nodeId}` : '✗'));
  console.log(line('种子', slots.seed ? `${slots.seed.value}${slots.seed.value === -1 ? '(随机)' : ''} @节点${slots.seed.nodeId}→${slots.seed.ownerNode}` : '✗'));
  console.log(line('输出', slots.outputs.length ? slots.outputs.join(',') : '✗'));
  console.log(line('管线', slots.pipelines.map((x) => `${x.steps}步/cfg${x.cfg}/${x.sampler}/${x.denoise ?? ''}`).join(' → ') + (slots.hasFaceDetailer ? ' +FaceDetailer' : '')));
  if (slots.requiresImage) console.log(line('类型', '图生图/编辑流（需要外部输入图，暂不接文生图）'));
  if (notes.length) console.log(line('提示', notes.join('；')));
  if (report.unknownClasses.length) console.log(line('未识别类', [...new Set(report.unknownClasses)].join(', ').slice(0, 300)));
  console.log('');
}

// 资产体检：工作流里引用的模型在本机是否存在
console.log('══════ 资产体检 ══════');
const allModelFiles = new Set(
  listFiles(MODELS, ['.safetensors', '.ckpt', '.pt', '.gguf', '.bin']).map((x) => path.basename(x).toLowerCase()),
);
const missing = new Map();
for (const f of files.sort()) {
  let wf;
  try { wf = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  for (const n of wf.nodes || []) {
    const wv = Array.isArray(n.widgets_values) ? n.widgets_values : n.widgets_values ? [n.widgets_values] : [];
    for (const v of wv) {
      if (typeof v !== 'string' || !/\.(safetensors|ckpt|pt|gguf|bin)$/i.test(v)) continue;
      const base = path.basename(v.replace(/\\/g, '/')).toLowerCase();
      if (!allModelFiles.has(base)) {
        if (!missing.has(v)) missing.set(v, new Set());
        missing.get(v).add(path.basename(f, '.json'));
      }
    }
  }
}
if (missing.size === 0) console.log('全部命中');
for (const [v, wfs] of missing) {
  console.log(`✗ 缺失: ${v}\n    被引用: ${[...wfs].join(' / ')}`);
}

