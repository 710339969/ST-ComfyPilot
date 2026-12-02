/**
 * 方言识别：同一段话，Anima 要英文 tag，MOSS 要中文长句，Krea2 要英文长句。
 * 搞错方言的后果，比参数错还严重——图会完全跑偏。
 *
 * 判定用三票：CLIPLoader 的 type、UNET 文件名、现有提示词的中英比例。
 */

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g;

export function detectDialect(api, slots) {
  const clip = slots.loaders?.clip || {};
  const clipType = String(clip.type || '').toLowerCase();
  const clipName = String(clip.clip_name || '').toLowerCase();
  const unetName = String(slots.loaders?.unet?.unet_name || slots.loaders?.checkpoint?.ckpt_name || '').toLowerCase();
  const sample = slots.positive?.main?.value || '';

  const cjkCount = (sample.match(CJK) || []).length;
  const cjkRatio = sample.length ? cjkCount / sample.length : 0;

  let family = 'unknown';
  if (/moss/.test(clipType) || /moss/.test(clipName) || /moss/.test(unetName)) family = 'moss';
  else if (/krea/.test(clipType) || /krea/.test(clipName) || /krea/.test(unetName)) family = 'krea';
  else if (/anima/.test(unetName) || /anima/.test(clipType) || /nova/.test(unetName)) family = 'anima';
  else if (/flux/.test(unetName) || /flux/.test(clipType)) family = 'flux';
  else if (/qwen/.test(unetName)) family = 'qwen';
  else if (/illustrious|noobai|pony|animagine|prefect|hassaku/.test(unetName)) family = 'sdxl_anime';

  const NATURAL = new Set(['moss', 'krea', 'flux', 'qwen', 'unknown']);
  let dialect;
  if (family === 'moss') dialect = 'zh_nl';
  else if (family === 'krea' || family === 'flux') dialect = 'en_nl';
  else if (family === 'anima' || family === 'sdxl_anime') dialect = 'en_tags';
  else dialect = cjkRatio > 0.25 ? 'zh_nl' : 'en_tags';

  // 工作流里已经写好的画质前缀 / 画师 / 画风：这些我们不动
  const keep = slots.positive?.keep || [];
  const byKind = (kind) => keep.filter((p) => p.kind === kind).map((p) => p.value);
  const qualityPrefix = byKind('quality')[0] || '';
  const artists = byKind('artist')[0] || '';
  const styleNote = byKind('style')[0] || '';

  const negativeBase = slots.negative?.main?.value || '';

  return {
    family,
    dialect,
    qualityPrefix,
    artists,
    styleNote,
    negativeBase,
    evidence: [
      `CLIPLoader.type=${clip.type || '?'}`,
      `UNET=${slots.loaders?.unet?.unet_name || slots.loaders?.checkpoint?.ckpt_name || '?'}`,
      `样本中文占比=${(cjkRatio * 100).toFixed(0)}%`,
    ],
    // 我们只写【主输入框】，其余保持工作流原样
    writeTarget: slots.positive?.main || null,
  };
}

/** 一句话描述这套工作流该怎么喂提示词 */
export function dialectHint(d) {
  switch (d.dialect) {
    case 'zh_nl':
      return '中文自然语言长句（像写小说镜头描述，不用 tag，不用逗号堆词）';
    case 'en_nl':
      return '英文自然语言整段描述（不要 danbooru tag，不要质量词）';
    default:
      return '英文 tag 串（逗号分隔，质量前缀工作流已自带，不要再写）';
  }
}
