/**
 * 体检：每个工作流里，每个节点的 widgets_values 数量是否和参数计划对得上。
 * 对不上就说明参数会错位——图能出来，但参数全是错的，而且不报错。
 *
 * 用法：node tools/audit-widgets.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

import { convert, widgetPlan } from '../src/graph.js';

const WF_DIR = process.env.WF_DIR || 'E:/ComfyUI_windows_portable-G313/ComfyUI/user/default/workflows';
const OBJECT_INFO = process.env.OBJECT_INFO || path.join(import.meta.dirname, '_object_info.json');

const oi = JSON.parse(fs.readFileSync(OBJECT_INFO, 'utf8'));
const files = fs.readdirSync(WF_DIR).filter((f) => f.toLowerCase().endsWith('.json'));

let bad = 0;
let checked = 0;

for (const file of files) {
  const wf = JSON.parse(fs.readFileSync(path.join(WF_DIR, file), 'utf8'));
  for (const n of wf.nodes || []) {
    if (n.mode === 2 || n.mode === 4) continue;
    const wv = Array.isArray(n.widgets_values) ? n.widgets_values : n.widgets_values == null ? [] : [n.widgets_values];
    const plan = widgetPlan(n.type, oi, wv.length);
    if (!plan) continue;
    checked++;
    if (plan.length !== wv.length) {
      bad++;
      const names = plan.map((p) => p.name).join(',');
      console.log(`✗ ${file.replace(/\.json$/i, '')} · 节点${n.id} ${n.type}`);
      console.log(`   计划 ${plan.length} / 实际 ${wv.length}`);
      console.log(`   计划顺序: ${names.slice(0, 160)}`);
      console.log(`   实际值:   ${JSON.stringify(wv).slice(0, 160)}`);
    }
  }
}

console.log('');
console.log(`检查 ${checked} 个节点，${bad ? `${bad} 个错位` : '全部对齐'}`);

// 顺带验证 FaceDetailer 这种「object_info 没声明 control 控件」的节点确实被纠正了
const anima = files.find((f) => f.includes('Nova_Anime'));
if (anima) {
  const wf = JSON.parse(fs.readFileSync(path.join(WF_DIR, anima), 'utf8'));
  const { api } = convert(wf, oi);
  const fd = Object.values(api).find((n) => n.class_type === 'FaceDetailer');
  if (fd) {
    console.log('');
    console.log('FaceDetailer 关键参数:');
    for (const k of ['steps', 'cfg', 'sampler_name', 'scheduler', 'denoise', 'feather', 'noise_mask']) {
      console.log(`  ${k} = ${JSON.stringify(fd.inputs[k])}`);
    }
  }
}
