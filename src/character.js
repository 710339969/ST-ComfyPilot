/**
 * 角色档案：从角色卡里抽一次「固定外貌」，之后每张图都由插件机械拼接。
 *
 * 为什么不是让大模型每次自己写外貌：
 *   模型每次都会重读一遍设定，然后"自由发挥"一点。这一楼金发、下一楼浅金、
 *   再下一楼变成银发——不是它记性差，是它每次都在重新创作。
 *   把外貌变成常量，崩坏就没了发生的机会。
 */

const COLOR_ZH = [
  ['银', 'silver'], ['白', 'white'], ['金', 'blonde'], ['黑', 'black'], ['棕', 'brown'],
  ['褐', 'brown'], ['红', 'red'], ['蓝', 'blue'], ['紫', 'purple'], ['粉', 'pink'],
  ['绿', 'green'], ['灰', 'grey'], ['橙', 'orange'], ['亚麻', 'ash blonde'], ['亚麻色', 'ash blonde'],
];

const HAIR_STYLE_ZH = [
  ['双马尾', 'twintails'], ['单马尾', 'ponytail'], ['马尾', 'ponytail'],
  ['长直发', 'long straight hair'], ['长卷发', 'long wavy hair'], ['长发', 'long hair'],
  ['短发', 'short hair'], ['齐肩', 'medium hair'], ['卷发', 'curly hair'], ['直发', 'straight hair'],
  ['丸子头', 'hair bun'], ['编发', 'braided hair'], ['麻花辫', 'braid'],
];

/** 从一段自由文本里猜外貌。命中不了的部分留空，交给后面的 AI 补全。 */
export function guessSheet(text) {
  const s = String(text || '');
  const sheet = { hair: '', eyes: '', body: '', skin: '', marks: '', outfit: '', source: 'heuristic' };

  const hairStyle = HAIR_STYLE_ZH.find(([k]) => s.includes(k));
  const hairColor = COLOR_ZH.find(([k]) => new RegExp(`${k}\\s*色?\\s*(的)?\\s*(长发|短发|齐肩|卷发|直发|头发|发)`).test(s))
    || COLOR_ZH.find(([k]) => s.includes(`${k}发`));
  const bits = [];
  if (hairColor) bits.push(`${hairColor[1]} hair`);
  if (hairStyle) bits.push(hairStyle[1]);
  if (bits.length) sheet.hair = bits.join(', ');

  const eyeMatch = s.match(/(银|白|金|黑|棕|褐|红|蓝|紫|粉|绿|灰|橙|琥珀|碧)\s*色?\s*(的)?\s*(眼睛|眼眸|瞳孔|双眼)/);
  if (eyeMatch) {
    const color = COLOR_ZH.find(([k]) => eyeMatch[1].includes(k));
    if (color) sheet.eyes = `${color[1]} eyes`;
  }

  if (/高挑|身材高挑|高个子|修长/.test(s)) sheet.body = 'tall, slender';
  else if (/娇小|矮小|纤细/.test(s)) sheet.body = 'petite';
  else if (/丰满|巨乳|丰满的胸部/.test(s)) sheet.body = 'large breasts';
  if (/苍白|白皙|雪白/.test(s)) sheet.skin = 'pale skin';
  if (/疤痕|伤疤|刺青|纹身/.test(s)) {
    const m = s.match(/(左臂|右臂|左脸|右脸|背部|胸口|脖颈)[^，。；]{0,6}(疤痕|伤疤|刺青|纹身)/);
    if (m) sheet.marks = `scar on ${/左/.test(m[1]) ? 'left' : /右/.test(m[1]) ? 'right' : 'body'}`;
  }
  return sheet;
}

const OUTFIT_HINT = /(穿着|身穿|身披|一袭|wearing|dressed in)([^。.；;\n]{2,30})/i;

export function guessOutfit(text) {
  const m = String(text || '').match(OUTFIT_HINT);
  return m ? m[2].trim().replace(/[，,。.]$/, '') : '';
}

export const SHEET_SYSTEM = `你是角色外观档案整理员。只输出一个 JSON 对象，不要解释，不要 markdown 代码块。
字段全部使用英文 danbooru 风格 tag，猜不到就留空字符串：
{
  "hair": "发色 + 发长 + 发型，如 silver hair, long straight hair",
  "eyes": "瞳色，如 blue eyes",
  "body": "体型，如 tall, slender",
  "skin": "肤色，如 pale skin",
  "marks": "疤痕/纹身等识别特征",
  "outfit": "默认常穿服装，如 white dress, gold trim"
}
只写设定里明确或强暗示的，不要编造。`;

export function buildSheetPrompt({ name, cardText, firstMes }) {
  return [
    { role: 'system', content: SHEET_SYSTEM },
    {
      role: 'user',
      content: `角色名：${name}\n\n角色设定：\n${String(cardText || '').slice(0, 4000)}\n\n开场白：\n${String(firstMes || '').slice(0, 800)}`,
    },
  ];
}

export function parseSheetJson(raw, fallback = {}) {
  const text = String(raw || '');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return { ...fallback };
  try {
    const obj = JSON.parse(m[0]);
    const out = { ...fallback };
    for (const k of ['hair', 'eyes', 'body', 'skin', 'marks', 'outfit']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) out[k] = obj[k].trim();
    }
    out.source = 'ai';
    return out;
  } catch {
    return { ...fallback };
  }
}

export function sheetSummary(sheet) {
  if (!sheet) return '（未建档）';
  const parts = ['hair', 'eyes', 'body', 'skin', 'marks', 'outfit']
    .map((k) => (sheet[k] ? `${k}: ${sheet[k]}` : ''))
    .filter(Boolean);
  return parts.length ? parts.join('\n') : '（空）';
}
