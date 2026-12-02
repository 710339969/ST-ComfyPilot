/**
 * MOSS 参数网格：同一段提示词、同一个种子，只改「底模 + 步数」。
 * 目的：在你现有的两个 MOSS 底座之间，找出质量/耗时最划算的那一格。
 *
 * 用法：node tools/moss-grid.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

import { convert } from '../src/graph.js';
import { detectSlots, applyPositive, applySize, applySeed, applyFast } from '../src/slots.js';

const BASE = process.env.COMFY || 'http://127.0.0.1:8188';
const WF = 'E:/ComfyUI_windows_portable-G313/ComfyUI/user/default/workflows/▶▷MOSS-Image-文生图-25步(单采).json';
const OBJECT_INFO = path.join(import.meta.dirname, '_object_info.json');
const OUT_DIR = path.join(import.meta.dirname, '..', 'samples');
const SEED = 424242;
const SIZE = [768, 1024];
const PROMPT =
  '一个银白色长发的少女站在夜晚的花园里，身穿白色连衣裙，蓝色眼睛望向镜头，月光从侧面打在她的发丝上，背景是模糊的玫瑰花丛，电影感的浅景深人像。';

const MIAO = 'Moss_image\\MiaoMiao RealSkin MOSS SFT 1.0 FP16.safetensors';
const DIRTY = 'Moss_image\\Moss-dirtyMossV2_int8_convrot-25步★★★★.safetensors';

/**
 * 把 TESpeedMoss 插到 UNETLoader 和采样器之间。
 * 它是纯推理期加速：不改权重、不换模型，只在「相邻步变化小于阈值」时跳过一步并预测。
 * attention 用 default（作者说 MOSS 上这是最快路径，其它后端更慢还会改变画面）。
 */
function injectSpeedNode(api, slots, { predictor = 'te_predictor', threshold = 0.12 } = {}) {
  const sampler = slots.samplers?.[0];
  if (!sampler) return null;
  const cur = api[sampler].inputs.model;
  if (!Array.isArray(cur)) return null;
  const id = 'speed_inject';
  api[id] = {
    class_type: 'TESpeedMoss',
    inputs: {
      model: cur,
      attention: 'default',
      step_cache: predictor,
      reuse_threshold: threshold,
      start_percent: 0.2,
      end_percent: 0.8,
      predictor_error_limit: 0.06,
      uncond_cache: false,
      verbose: false,
    },
    _meta: { title: 'TESpeedMoss' },
  };
  api[sampler].inputs.model = [id, 0];
  return id;
}

const RUNS = [
  // 证据：没有蒸馏 LoRA 时，8 步就是不够
  { out: 'mg-1-dirty-8step-3x4', unet: DIRTY, steps: 8, sampler: 'er_sde' },
  // 基线：25 步原生质量
  { out: 'mg-2-dirty-25step-3x4', unet: DIRTY, steps: 25, sampler: 'er_sde' },
  // 加速：步缓存 + euler（作者的阈值是按 euler 测的）
  { out: 'mg-3-dirty-25step-speed1-3x4', unet: DIRTY, steps: 25, sampler: 'euler', speed: { predictor: 'te_predictor' } },
  { out: 'mg-4-dirty-25step-speed2-3x4', unet: DIRTY, steps: 25, sampler: 'euler', speed: { predictor: 'te_predictor 2' } },
];

fs.mkdirSync(OUT_DIR, { recursive: true });
const objectInfo = JSON.parse(fs.readFileSync(OBJECT_INFO, 'utf8'));

async function waitImage(promptId, timeoutMs = 600000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await fetch(`${BASE}/history/${promptId}`).then((r) => r.json());
    const e = h[promptId];
    if (e?.status?.status_str === 'error') throw new Error(JSON.stringify(e.status.messages || []).slice(0, 500));
    if (e?.outputs) {
      const imgs = Object.values(e.outputs).flatMap((o) => o.images || []);
      const saved = imgs.find((i) => i.type === 'output') || imgs[0];
      if (saved) return saved;
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error('超时');
}

for (const run of RUNS) {
  const workflow = JSON.parse(fs.readFileSync(WF, 'utf8'));
  const { api } = convert(workflow, objectInfo);
  const { slots } = detectSlots(api);

  const unetId = Object.keys(api).find((id) => api[id].class_type === 'UNETLoader');
  if (!unetId) {
    console.log('✗ 找不到 UNETLoader');
    break;
  }
  api[unetId].inputs.unet_name = run.unet;

  applyPositive(api, slots, PROMPT);
  applySize(api, slots, SIZE[0], SIZE[1]);
  applySeed(api, slots, SEED);
  if (run.sampler) {
    for (const s of slots.samplers) if (typeof api[s].inputs.sampler_name === 'string') api[s].inputs.sampler_name = run.sampler;
  }
  applyFast(api, slots, { maxSteps: run.steps, dropDetailer: true });
  if (run.speed) injectSpeedNode(api, slots, run.speed);

  const t0 = Date.now();
  const res = await fetch(`${BASE}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: api, client_id: 'comfypilot-mossgrid' }),
  });
  const body = await res.json();
  if (!res.ok) {
    console.log(`✗ ${run.out} 被拒绝: ${JSON.stringify(body).slice(0, 400)}`);
    continue;
  }
  try {
    const img = await waitImage(body.prompt_id);
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const bin = Buffer.from(await fetch(`${BASE}/view?${q}`).then((r) => r.arrayBuffer()));
    fs.writeFileSync(path.join(OUT_DIR, `${run.out}.png`), bin);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`✓ ${run.out}  ${path.basename(run.unet).slice(0, 24)}  ${run.steps}步  ${secs}s`);
  } catch (e) {
    console.log(`✗ ${run.out} 失败: ${e.message}`);
  }
}
