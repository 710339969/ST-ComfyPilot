/**
 * 看清一套工作流到底在干什么：模型、LoRA、采样器、加速节点、旁路情况。
 *
 * 用法：node tools/inspect-wf.mjs "D:/3D/xxx.json"
 */
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) {
  console.error('用法: node tools/inspect-wf.mjs <workflow.json>');
  process.exit(1);
}
const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
const isApi = !Array.isArray(wf.nodes);
const nodes = isApi
  ? Object.entries(wf).map(([id, n]) => ({ id, type: n.class_type, inputs: n.inputs, widgets_values: [], mode: 0 }))
  : wf.nodes;

const live = nodes.filter((n) => n.mode !== 2 && n.mode !== 4);
const bypassed = nodes.filter((n) => n.mode === 4);

console.log(`文件: ${path.basename(file)}`);
console.log(`格式: ${isApi ? 'API 格式' : 'UI 格式'} · 节点 ${nodes.length}（旁路 ${bypassed.length}）`);

const widgetOf = (n) => {
  if (isApi) return Object.entries(n.inputs || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  return (n.widgets_values || []).map((v) => (typeof v === 'object' ? JSON.stringify(v) : v));
};

console.log('\n=== 采样器 ===');
for (const n of nodes) {
  if (!/Sampler/i.test(String(n.type))) continue;
  const tag = n.mode === 4 ? '[旁路] ' : n.mode === 2 ? '[静音] ' : '';
  console.log(`${tag}节点${n.id} ${n.type}`);
  if (isApi) {
    for (const [k, v] of Object.entries(n.inputs || {})) {
      if (['positive', 'negative', 'latent_image', 'model'].includes(k)) continue;
      console.log(`   ${k} = ${JSON.stringify(v)}`);
    }
  } else {
    console.log('   widgets = ' + JSON.stringify(n.widgets_values));
  }
}

console.log('\n=== 模型 / LoRA / VAE / 编码器 ===');
for (const n of nodes) {
  if (!/Loader|Lora|Checkpoint/i.test(String(n.type))) continue;
  const tag = n.mode === 4 ? '[旁路] ' : n.mode === 2 ? '[静音] ' : '';
  const vals = widgetOf(n).filter((s) => typeof s === 'string' || /safetensors|gguf|\.pt|\.ckpt/i.test(String(s)));
  console.log(`${tag}节点${n.id} ${n.type}  ${vals.join(' | ')}`);
}

console.log('\n=== 加速 / 特殊节点 ===');
const SPECIAL = /Spectrum|Turbo|Lightning|LCM|Sage|Attention|Distill|Sigma|Shift|ModelSampling|AuraFlow|Patch|DMD|Hyper/i;
for (const n of nodes) {
  if (!SPECIAL.test(String(n.type))) continue;
  const tag = n.mode === 4 ? '[旁路] ' : n.mode === 2 ? '[静音] ' : '';
  console.log(`${tag}节点${n.id} ${n.type}  ${widgetOf(n).join(' | ')}`);
}

console.log('\n=== 所有节点类型 ===');
const counts = new Map();
for (const n of nodes) counts.set(n.type, (counts.get(n.type) || 0) + 1);
console.log([...counts.entries()].map(([t, c]) => `${t}×${c}`).join(', '));
