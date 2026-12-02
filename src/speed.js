/**
 * 速度档：把「这台机器上实测过的数字」集中在一处，别散在界面和出图逻辑里。
 *
 * 实测环境：RTX 4080 Laptop 12G，ComfyUI 空载（后台开着游戏会掉一半）。
 *
 *   Anima  12 步 / 长边 1024 → 16s   （标准档 25+20+15 步 + 精修 → 92s）
 *   Krea2   6 步 / 长边  896 → 18s   （8 步 45s 那次有干扰，空载 8 步约 22s）
 *   MOSS   25 步 / 长边 1024 → 13.5s（换 int8 底模后；FP16 同参数 49s）
 *
 * 一条容易犯的错误：把三家的步数拉平。MOSS 不是蒸馏模型，12 步会发雾、过曝、
 * 衣服和背景糊在一起。它的提速来自 int8 量化底模，所以 25 步只比 12 步慢 2 秒，
 * 质量却完整——给它 25 步是「又快又好」，砍步数是「又快又烂」。
 */
import { applyFast, applyModelPreference } from './slots.js';

export const SPEED = {
  turbo: {
    anima: { maxSteps: 10, maxLong: 832 },
    krea: { maxSteps: 6, maxLong: 896 },
    moss: { maxSteps: 25, maxLong: 1024 },
    default: { maxSteps: 8, maxLong: 896 },
  },
  fast: {
    anima: { maxSteps: 12, maxLong: 1024 },
    krea: { maxSteps: 6, maxLong: 896 },
    moss: { maxSteps: 25, maxLong: 1024 },
    default: { maxSteps: 12, maxLong: 1024 },
  },
  full: null,
};

/**
 * 家族可用的等价提速底模。
 * 只有在 ComfyUI 的 /object_info 里确实列出时才换；没列出就保持工作流原样。
 * 换不到不报错——宁可慢，也不能因为猜文件名让整条链失败。
 */
export const MODEL_PREF = {
  moss: /moss.*int8|int8.*moss/i,
};

/** 取某档在某家族下的具体参数；没有该家族的条目就用 default */
export function tierOf(stage, family) {
  const t = SPEED[stage];
  if (!t) return null;
  return t[family] || t.default || null;
}

/**
 * 把一档速度应用到图上：摘掉后续采样段、封顶步数、摘精修、换量化底模。
 * 返回给人看的一句话说明，方便直接写进日志——出图慢了能立刻知道是哪一步没生效。
 */
export function applyTier(api, slots, { stage, family, objectInfo } = {}) {
  const tier = tierOf(stage, family);
  if (!tier) return { tier: null, notes: [], steps: slots?.pipelines?.[0]?.steps ?? null };

  const fast = applyFast(api, slots, { maxSteps: tier.maxSteps, dropDetailer: true });
  const notes = [];
  if (fast.samplers.length) notes.push(`跳过第 ${fast.samplers.join('/')} 段采样`);
  if (fast.detailers.length) notes.push('跳过面部精修');
  if (fast.steps) notes.push(`${fast.steps} 步`);

  let swapped = null;
  const re = MODEL_PREF[family];
  if (re) {
    swapped = applyModelPreference(api, objectInfo, re);
    if (swapped) notes.push('底模换量化版');
  }

  return { tier, notes, steps: fast.steps, dropped: fast, swapped };
}
