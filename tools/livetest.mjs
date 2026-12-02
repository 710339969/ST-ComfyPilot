/**
 * 实机验证：把真实工作流转成 API 图，改提示词/尺寸/种子，提交给正在运行的 ComfyUI，
 * 等出图，再取回图片。
 *
 * 用法：node tools/livetest.mjs [工作流文件名片段] [--steps N] [--prompt "..." ]
 */
import fs from 'node:fs';
import path from 'node:path';

import { convert } from '../src/graph.js';
import { detectSlots, applyPositive, applySize, applySeed, applyFast } from '../src/slots.js';
import { detectDialect } from '../src/dialect.js';

const BASE = process.env.COMFY || 'http://127.0.0.1:8188';
const WF_DIR = 'E:/ComfyUI_windows_portable-G313/ComfyUI/user/default/workflows';
const OBJECT_INFO = path.join(import.meta.dirname, '_object_info.json');

const argv = process.argv.slice(2);
const pick = argv.find((a) => !a.startsWith('--')) || 'Nova_Anime';
const stepsIdx = argv.indexOf('--steps');
const STEPS = stepsIdx >= 0 ? Number(argv[stepsIdx + 1]) : null; // null = 保留工作流原步数
const pIdx = argv.indexOf('--prompt');
const PROMPT = pIdx >= 0 ? argv[pIdx + 1] : '1girl, solo, silver hair, long hair, blue eyes, white dress, standing in a garden, looking at viewer, soft light';
const sIdx = argv.indexOf('--size');
const SIZE = sIdx >= 0 ? argv[sIdx + 1].split('x').map(Number) : [512, 512];

const file = fs.readdirSync(WF_DIR).find((f) => f.includes(pick));
if (!file) throw new Error('找不到工作流: ' + pick);
const workflow = JSON.parse(fs.readFileSync(path.join(WF_DIR, file), 'utf8'));
const objectInfo = JSON.parse(fs.readFileSync(OBJECT_INFO, 'utf8'));

const { api, report } = convert(workflow, objectInfo);
const { slots } = detectSlots(api);
const d = detectDialect(api, slots);

console.log(`工作流 ${file}`);
console.log(`执行节点 ${report.live} / 折叠 ${report.bypassed}`);
console.log(`方言 ${d.family}/${d.dialect} · 正向节点 ${slots.positive?.main?.nodeId} · 输出 ${slots.outputs.join(',')}`);

applyPositive(api, slots, PROMPT);
applySize(api, slots, SIZE[0], SIZE[1]);
applySeed(api, slots, 424242);

// --fast：走生产环境的「快速档」逻辑（摘二次采样、关残噪、去精修、限步数）
if (argv.includes('--fast')) {
  const dropped = applyFast(api, slots, {
    maxSteps: STEPS ?? 12,
    dropDetailer: !argv.includes('--keep-fd'),
  });
  console.log(
    `快速档：跳过采样 ${dropped.samplers.join(',') || '无'} · 跳过精修 ${dropped.detailers.join(',') || '无'} · ${dropped.steps ?? '原'} 步`,
  );
} else if (STEPS != null) {
  // 只改步数，不动结构
  for (const s of slots.pipelines) {
    if (typeof api[s.id]?.inputs.steps === 'number') api[s.id].inputs.steps = STEPS;
  }
}
// 跳过 FaceDetailer（它最慢，且会掩盖主链路问题）—— 只在明确要求时跳
const fd = !argv.includes('--keep-fd') ? Object.keys(api).find((id) => /FaceDetailer/i.test(api[id].class_type)) : null;
if (fd) {
  const up = api[fd].inputs.image;
  for (const n of Object.values(api)) {
    for (const [k, v] of Object.entries(n.inputs || {})) {
      if (Array.isArray(v) && String(v[0]) === String(fd)) n.inputs[k] = up;
    }
  }
  delete api[fd];
  console.log('已跳过 FaceDetailer');
}

const ctrl = argv.includes('--dump');
if (ctrl) {
  fs.writeFileSync(path.join(import.meta.dirname, '_api_graph.json'), JSON.stringify(api, null, 2));
  console.log('已导出 _api_graph.json');
}

const t0 = Date.now();
const res = await fetch(`${BASE}/prompt`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ prompt: api, client_id: 'comfypilot-livetest' }),
});
const body = await res.json();
if (!res.ok) {
  console.log('✗ 被拒绝 HTTP', res.status);
  console.log(JSON.stringify(body, null, 2).slice(0, 3000));
  process.exit(1);
}
console.log('已提交', body.prompt_id);
if (body.node_errors && Object.keys(body.node_errors).length) {
  console.log('node_errors:', JSON.stringify(body.node_errors, null, 2).slice(0, 3000));
}

let images = null;
for (let i = 0; i < 240; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const h = await fetch(`${BASE}/history/${body.prompt_id}`).then((r) => r.json());
  const e = h[body.prompt_id];
  if (e?.status?.status_str === 'error') {
    console.log('✗ 执行出错');
    console.log(JSON.stringify(e.status.messages, null, 2).slice(0, 3000));
    process.exit(1);
  }
  if (e?.outputs) {
    const imgs = Object.values(e.outputs).flatMap((o) => o.images || []);
    if (imgs.length) { images = imgs; break; }
  }
  if (i % 10 === 0) process.stdout.write('.');
}
console.log('');
if (!images) {
  console.log('✗ 超时');
  process.exit(1);
}

const img = images[0];
const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
const bin = await fetch(`${BASE}/view?${q}`).then((r) => r.arrayBuffer());
const outFile = path.join(import.meta.dirname, '_livetest.png');
fs.writeFileSync(outFile, Buffer.from(bin));

console.log(`✓ 成功，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`  图片 ${img.filename} · ${(bin.byteLength / 1024).toFixed(0)}KB`);
console.log(`  已保存 ${outFile}`);
