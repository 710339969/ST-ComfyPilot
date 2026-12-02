/**
 * 批量对比：同一套工作流、同一个种子、同一段提示词，只改步数和尺寸。
 * 输出直接落到 samples/，文件名写明档位，方便肉眼判图。
 *
 * 用法：node tools/compare.mjs
 * 只跑 RUNS 里标了 enabled 的项。
 */
import fs from 'node:fs';
import path from 'node:path';

import { convert } from '../src/graph.js';
import { detectSlots, applyPositive, applySize, applySeed, applyFast } from '../src/slots.js';

const BASE = process.env.COMFY || 'http://127.0.0.1:8188';
const WF_DIR = 'E:/ComfyUI_windows_portable-G313/ComfyUI/user/default/workflows';
const OBJECT_INFO = path.join(import.meta.dirname, '_object_info.json');
const OUT_DIR = path.join(import.meta.dirname, '..', 'samples');
const SEED = 424242;

const ZH = '一个银白色长发的少女站在夜晚的花园里，身穿白色连衣裙，蓝色眼睛望向镜头，月光从侧面打在她的发丝上，背景是模糊的玫瑰花丛，电影感的浅景深人像。';
const EN = 'A young woman with long silver hair and blue eyes stands in a moonlit garden at night, white dress, soft rim light, cinematic portrait, shallow depth of field.';
const TAGS = '1girl, solo, silver hair, long hair, blue eyes, white dress, standing in a garden, looking at viewer, soft light';

const RUNS = [
  { on: true, out: 'r2-anima-768x1024-12step', wf: 'Nova_Anime', prompt: TAGS, size: [768, 1024], steps: 12 },
  { on: true, out: 'r2-krea2-704x896-6step', wf: 'Krea2', prompt: EN, size: [704, 896], steps: 6 },
  { on: true, out: 'r2-moss-640x832-16step', wf: '文生图-25步', prompt: ZH, size: [640, 832], steps: 16 },
  { on: true, out: 'r2-moss-800x1024-25step', wf: '文生图-25步', prompt: ZH, size: [800, 1024], steps: 25 },
];

fs.mkdirSync(OUT_DIR, { recursive: true });
const objectInfo = JSON.parse(fs.readFileSync(OBJECT_INFO, 'utf8'));

async function waitImages(promptId, timeoutMs = 600000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await fetch(`${BASE}/history/${promptId}`).then((r) => r.json());
    const e = h[promptId];
    if (e?.status?.status_str === 'error') {
      throw new Error(JSON.stringify(e.status.messages || []).slice(0, 600));
    }
    const outputs = e?.outputs;
    if (outputs) {
      const imgs = Object.values(outputs).flatMap((o) => o.images || []);
      // 优先取 output 类型（SaveImage 的真实产物），没有再用 temp
      const saved = imgs.find((i) => i.type === 'output') || imgs[0];
      if (saved) return saved;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error('超时');
}

for (const run of RUNS.filter((r) => r.on)) {
  const file = fs.readdirSync(WF_DIR).find((f) => f.includes(run.wf));
  if (!file) {
    console.log(`✗ 找不到工作流 ${run.wf}`);
    continue;
  }
  const workflow = JSON.parse(fs.readFileSync(path.join(WF_DIR, file), 'utf8'));
  const { api } = convert(workflow, objectInfo);
  const { slots } = detectSlots(api);

  applyPositive(api, slots, run.prompt);
  applySize(api, slots, run.size[0], run.size[1]);
  applySeed(api, slots, SEED);
  const dropped = applyFast(api, slots, { maxSteps: run.steps, dropDetailer: true });

  const t0 = Date.now();
  const res = await fetch(`${BASE}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: api, client_id: 'comfypilot-compare' }),
  });
  const body = await res.json();
  if (!res.ok) {
    console.log(`✗ ${run.out} 被拒绝`, JSON.stringify(body).slice(0, 600));
    continue;
  }
  try {
    const img = await waitImages(body.prompt_id);
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const bin = Buffer.from(await fetch(`${BASE}/view?${q}`).then((r) => r.arrayBuffer()));
    const target = path.join(OUT_DIR, `${run.out}.png`);
    fs.writeFileSync(target, bin);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`✓ ${run.out}  ${run.size[0]}×${run.size[1]}  ${dropped.steps ?? run.steps}步  ${secs}s  ${(bin.length / 1024).toFixed(0)}KB`);
  } catch (e) {
    console.log(`✗ ${run.out} 执行失败: ${e.message}`);
  }
}
