/**
 * 走「插件真正会走的那条路」出图：detectSlots → detectDialect → applyTier → 排队。
 * 这个脚本的目的不是调参，是验收——如果这里和界面里结果不一致，说明代码有分叉。
 *
 * 用法：node tools/tier-test.mjs [fast|turbo|full] [anima,krea,moss]
 */
import fs from 'node:fs';
import path from 'node:path';

import { convert } from '../src/graph.js';
import { detectSlots, applyPositive, applySize, applySeed } from '../src/slots.js';
import { detectDialect } from '../src/dialect.js';
import { tierOf, applyTier } from '../src/speed.js';

const BASE = process.env.COMFY || 'http://127.0.0.1:8188';
const WF_DIR = 'E:/ComfyUI_windows_portable-G313/ComfyUI/user/default/workflows';
const OBJECT_INFO = path.join(import.meta.dirname, '_object_info.json');
const OUT_DIR = path.join(import.meta.dirname, '..', 'samples');
const STAGE = process.argv[2] || 'fast';
const ONLY = (process.argv[3] || 'anima,krea,moss').split(',');

const PROMPTS = {
  anima: '1girl, solo, silver hair, long hair, blue eyes, white dress, standing in a garden, looking at viewer, soft light',
  krea: 'A young woman with long silver hair and blue eyes stands in a moonlit garden at night, white dress, soft rim light, cinematic portrait, shallow depth of field.',
  moss: '一个银白色长发的少女站在夜晚的花园里，身穿白色连衣裙，蓝色眼睛望向镜头，月光从侧面打在她的发丝上，背景是模糊的玫瑰花丛，电影感的浅景深人像。',
};

const CASES = [
  { key: 'anima', wf: 'Nova_Anime', aspect: [3, 4] },
  { key: 'krea', wf: 'Krea2', aspect: [3, 4] },
  { key: 'moss', wf: '文生图-25步', aspect: [3, 4] },
];

fs.mkdirSync(OUT_DIR, { recursive: true });
const objectInfo = JSON.parse(fs.readFileSync(OBJECT_INFO, 'utf8'));

/** 和 index.js 里同一套：默认 3:4，严格按比例算再对齐 16，最后按档位限长边 */
const ASPECTS = { portrait: [3, 4], landscape: [4, 3], square: [1, 1] };

function pickSize(slots, aspect = 'portrait') {
  const w0 = Number(slots.width?.value) || 1024;
  const h0 = Number(slots.height?.value) || 1024;
  const long = Math.max(w0, h0);
  const [aw, ah] = ASPECTS[aspect] || ASPECTS.portrait;
  const snap = (v) => Math.max(256, Math.round(v / 16) * 16);

  if (aw === ah) {
    const s = snap(long);
    return [s, s];
  }
  const longSide = snap(long);
  const shortSide = snap((longSide * Math.min(aw, ah)) / Math.max(aw, ah));
  return aw > ah ? [longSide, shortSide] : [shortSide, longSide];
}

function limitSize(w, h, maxLong) {
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  if (!Number.isFinite(maxLong) || long <= maxLong) return [w, h];
  const k = maxLong / long;
  const s = Math.max(256, Math.round((short * k) / 16) * 16);
  return w >= h ? [maxLong, s] : [s, maxLong];
}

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
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error('超时');
}

for (const c of CASES.filter((x) => ONLY.includes(x.key))) {
  const file = fs.readdirSync(WF_DIR).find((f) => f.includes(c.wf));
  if (!file) {
    console.log(`✗ 找不到工作流 ${c.wf}`);
    continue;
  }
  const workflow = JSON.parse(fs.readFileSync(path.join(WF_DIR, file), 'utf8'));
  const { api } = convert(workflow, objectInfo);
  const { slots } = detectSlots(api);
  const d = detectDialect(api, slots);

  const tier = tierOf(STAGE, d.family);
  const [w, h] = limitSize(...pickSize(slots), tier ? tier.maxLong : Infinity);
  const applied = tier ? applyTier(api, slots, { stage: STAGE, family: d.family, objectInfo }) : { notes: [] };

  applyPositive(api, slots, PROMPTS[c.key]);
  applySize(api, slots, w, h);
  applySeed(api, slots, 424242);

  const unet = Object.values(api).find((n) => n.class_type === 'UNETLoader')?.inputs?.unet_name;
  const samplers = Object.entries(api)
    .filter(([, n]) => /Sampler/.test(n.class_type))
    .map(([id, n]) => `#${id} ${n.inputs.steps}步 ${n.inputs.sampler_name}`);

  const t0 = Date.now();
  const res = await fetch(`${BASE}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: api, client_id: 'comfypilot-tiertest' }),
  });
  const body = await res.json();
  if (!res.ok) {
    console.log(`✗ ${c.key} 被拒绝: ${JSON.stringify(body).slice(0, 500)}`);
    continue;
  }
  try {
    const img = await waitImage(body.prompt_id);
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const bin = Buffer.from(await fetch(`${BASE}/view?${q}`).then((r) => r.arrayBuffer()));
    fs.writeFileSync(path.join(OUT_DIR, `t-${c.key}-${STAGE}.png`), bin);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`✓ ${c.key}  ${d.family}/${d.dialect}  ${w}×${h}  ${secs}s`);
    console.log(`   ${samplers.join(' | ')}`);
    console.log(`   底模 ${unet}`);
    if (applied.notes?.length) console.log(`   应用 ${applied.notes.join('、')}`);
  } catch (e) {
    console.log(`✗ ${c.key} 执行失败: ${e.message}`);
  }
}
