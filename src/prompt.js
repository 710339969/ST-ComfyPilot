/**
 * 提示词编译：把「剧情」变成「这套工作流吃得下的那句话」。
 *
 * 三条铁律：
 *   1. 方言优先。Anima 要 tag，MOSS 要中文长句，Krea2 要英文长句。搞错就不是微调，是换了个故事。
 *   2. 外貌不由模型写。角色档案里的外貌段由插件机械拼接，模型只被允许写动作/表情/构图/场景。
 *      这样才「崩不了」——不是指望它记住，是根本不给它改的权限。
 *   3. 只写【主输入框】。质量前缀、画师、画风、负向词全部保持你工作流里的原样。
 */

import { STATE_FIELDS, stateTags, stateSentence } from './state.js';

const HAIR_COLORS = ['black', 'brown', 'blonde', 'white', 'silver', 'pink', 'blue', 'red', 'purple', 'green', 'grey', 'gray', 'orange', 'golden'];
const EYE_COLORS = ['black', 'brown', 'blue', 'red', 'green', 'purple', 'golden', 'yellow', 'silver', 'pink', 'grey', 'gray', 'orange'];

const zh = `你是一个 ComfyUI 生图提示词编译器的"填词员"。你只输出一句提示词，不要解释、不要引号、不要前缀。`;

const SYSTEMS = {
  en_tags: `You write ONE ComfyUI image prompt as danbooru-style tags, comma separated, in English.
Rules:
- Start with subject count tags: 1girl / 1boy / 2girls etc, and solo when only one person.
- Then: action, pose, expression, clothing state, camera framing, background, lighting, mood.
- Do NOT write appearance tags (hair color, eye color, hairstyle, body, skin). They are appended automatically.
- Do NOT write quality words (masterpiece, best quality, score_9). They are already in the workflow.
- Do NOT write artist names.
- No meta commentary, no rule restating, no explanations. Every tag must describe something visible.
- 12-30 tags. No sentences. No explanations. Output the tag list only.`,

  zh_nl: `你要为一个 ComfyUI 生图模型写一段**中文自然语言**的镜头描述。
规则：
- 像写电影分镜：镜头景别、人物在做什么、表情、光线、环境、氛围。
- 不要用 danbooru 标签，不要堆逗号词，不要写"杰作/最佳质量"这类画质词。
- 不要描写人物长相（发色、瞳色、发型、体型），那部分由程序自动追加。
- 不要解释、不要复述规则、不要写"符合设定/兼顾美观/整体呈现"这类评审话；每个词都要是看得见的东西。
- 80~150 字，一段话，不要换行，不要解释，不要引号。`,

  en_nl: `Write ONE prompt for a ComfyUI image model, as a natural English paragraph.
Rules:
- Describe shot size, what the person is doing, expression, lighting, environment, mood.
- No danbooru tags, no comma-stuffed keyword lists, no quality words.
- Do NOT describe facial features, hair, eyes or body type. Those are appended automatically.
- No meta commentary, no rule restating, no explanations. Every phrase must describe something visible.
- 60-110 words, single paragraph, no quotes, no explanation.`,
};

/** 角色档案 + 当前状态 → 固定外貌 tag（英文 tag 方言用） */
export function appearanceTags(sheet, state) {
  if (!sheet) return '';
  const parts = [];
  if (sheet.hair) parts.push(sheet.hair);
  if (sheet.eyes) parts.push(sheet.eyes);
  if (sheet.body) parts.push(sheet.body);
  if (sheet.skin) parts.push(sheet.skin);
  if (sheet.marks) parts.push(sheet.marks);
  // 当前外装优先于档案里的默认服装：脱了外套就不该再画白裙。
  const outfit = state?.outfit || sheet.outfit;
  if (outfit && sheet.useOutfit !== false) parts.push(outfit);
  const extra = stateTags(state);
  if (extra) parts.push(extra);
  return parts
    .join(', ')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');
}

/** 角色档案 + 当前状态 → 固定外貌句子（自然语言方言用） */
export function appearanceSentence(sheet, state, dialect = 'zh_nl') {
  const zh = dialect === 'zh_nl';
  const bits = [];
  if (sheet?.hair) bits.push(sheet.hair.replace(/_/g, ' '));
  if (sheet?.eyes) bits.push(zh ? `眼睛 ${sheet.eyes.replace(/_/g, ' ')}` : sheet.eyes.replace(/_/g, ' '));
  if (sheet?.body) bits.push(sheet.body.replace(/_/g, ' '));
  if (sheet?.marks) bits.push(sheet.marks.replace(/_/g, ' '));
  // 当前外装交给 stateSentence 说，固定外观这里只放「默认服装」，
  // 否则同一件衣服会说两遍。
  const outfit = state?.outfit ? '' : sheet?.outfit;
  if (outfit && sheet?.useOutfit !== false) bits.push(zh ? `穿着 ${outfit}` : `wearing ${outfit}`);
  const head = bits.length
    ? (zh ? `人物固定外观（必须一致）：${bits.join('；')}。` : `Fixed appearance (must stay consistent): ${bits.join('; ')}.`)
    : '';
  return [head, stateSentence(state, dialect)].filter(Boolean).join(zh ? '' : ' ');
}

/** 从档案反推「不该出现的词」，用来清掉模型自作主张写的外貌 */
export function forbiddenTags(sheet) {
  if (!sheet) return [];
  const out = new Set();
  const hair = (sheet.hair || '').toLowerCase();
  const eyes = (sheet.eyes || '').toLowerCase();
  if (hair) {
    for (const c of HAIR_COLORS) {
      if (!hair.includes(c)) out.add(`${c} hair`);
    }
    if (/long/.test(hair)) ['short hair', 'bob cut', 'pixie cut'].forEach((t) => out.add(t));
    if (/short|bob|pixie/.test(hair)) out.add('long hair');
    if (/twin ?tails|twintails/.test(hair)) out.add('ponytail');
  }
  if (eyes) {
    for (const c of EYE_COLORS) {
      if (!eyes.includes(c)) out.add(`${c} eyes`);
    }
  }
  return [...out];
}

const TOKEN_SPLIT = /\s*,\s*/;
const PLACEHOLDER_TAG = /^(?:unknown|n\/a|none|null|undefined|未提及|待补全|尚未建立|未设定|无资料|暂无资料)$/i;
const QUALITY_TAG = /^(?:masterpiece|best quality|high quality|ultra detailed|8k|4k|score_\d+)$/i;
const META_ZH = /(?:符合|遵循|根据)[^。；\n]{0,24}(?:要求|设定|规则|标准|审美)|整体呈现|整体观感|与[^。；\n]{0,12}气质协调|商业二次元美感|自然且精致|提升整体气质/g;

function dropForbidden(text, forbidden) {
  if (!forbidden.length) return text;
  const norm = (s) => s.toLowerCase().replace(/_/g, ' ').trim();
  const bad = new Set(forbidden.map(norm));
  return text
    .split(TOKEN_SPLIT)
    .filter((t) => {
      const k = norm(t);
      if (!k) return false;
      if (bad.has(k)) return false;
      // 形如 "blonde hair" 的整段匹配
      return ![...bad].some((b) => b.endsWith(' hair') && k === b);
    })
    .join(', ');
}

/** 去掉代码围栏、引号、评审腔；只留真正描述画面的词 */
export function cleanGenerated(text) {
  return String(text || '')
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/```$/g, '')
    .replace(/^["'「『]|["'」』]$/g, '')
    .replace(META_ZH, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function dropPlaceholdersTags(text) {
  return String(text)
    .split(TOKEN_SPLIT)
    .map((t) => t.trim())
    .filter((t) => t && !PLACEHOLDER_TAG.test(t) && !QUALITY_TAG.test(t))
    .join(', ');
}

function dropPlaceholdersNL(text) {
  return String(text)
    .replace(/(?:未提及|待补全|尚未建立|未设定|无资料|暂无资料)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 组装最终送去工作流的那段文字 */
export function assemble({ dialect, generated, sheet, state }) {
  let body = cleanGenerated(generated);
  if (!body) return '';

  if (dialect === 'en_tags') {
    body = dropForbidden(body, forbiddenTags(sheet));
    body = dropPlaceholdersTags(body);
    if (!body) return '';
    const appearance = appearanceTags(sheet, state);
    // 模型经常把「white dress」再写一遍。重复 tag 不致命，但会稀释权重，
    // 而且和档案拼完顺序还会错乱，所以统一去重（保留先出现的那一个）。
    const merged = appearance ? `${appearance}, ${body}` : body;
    return dedupeTags(merged);
  }

  body = dropPlaceholdersNL(body);
  if (!body) return '';
  const sentence = appearanceSentence(sheet, state, dialect);
  return body + (sentence ? '\n' + sentence : '');
}

/** 按逗号切分后去重，保留第一次出现的位置与写法 */
export function dedupeTags(text) {
  const seen = new Set();
  return String(text)
    .split(TOKEN_SPLIT)
    .map((t) => t.trim())
    .filter((t) => {
      if (!t) return false;
      const k = t.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .join(', ');
}

const STATE_RULE_ZH = `最后另起一行输出当前画面状态，格式严格如下：
STATE: outfit=...; hair=...; body=...; note=...
只写这一楼画面里看得见、且可能变化的东西（当前穿着、头发状态、湿/伤、手持物或环境互动）。
没变化就写 same。不要写发色、瞳色、体型、画质词，不要解释。`;

const STATE_RULE_EN = `After the prompt, add one final line exactly like:
STATE: outfit=...; hair=...; body=...; note=...
Only current visible, changeable things (outfit, hair state, wet/injury, held item or environment interaction). Write "same" if unchanged. Never include hair color, eye color, body type, quality words, or explanations.`;

export function buildMessages({ dialect, sceneText, charName, sheet, extraDirective = '', recent = '', state = null }) {
  const system = `${zh}\n\n${SYSTEMS[dialect] || SYSTEMS.en_tags}`;
  const lines = [];
  if (charName) lines.push(`画面主体角色：${charName}`);
  if (state && STATE_FIELDS.some((k) => state[k])) {
    lines.push(
      `上一楼画面状态（这一楼没变就照抄）：\n${STATE_FIELDS.filter((k) => state[k])
        .map((k) => `${k}: ${state[k]}`)
        .join('\n')}`,
    );
  }
  if (sceneText) lines.push(`这一段剧情：\n${String(sceneText).slice(-1600)}`);
  if (recent && recent !== sceneText) lines.push(`前文（仅供理解，不要画出前文内容）：\n${String(recent).slice(-500)}`);
  if (extraDirective) lines.push(`额外要求：${extraDirective}`);
  lines.push(dialect === 'zh_nl' ? STATE_RULE_ZH : STATE_RULE_EN);
  lines.push('现在只输出这一张图的提示词和最后一行 STATE。');
  return [
    { role: 'system', content: system },
    { role: 'user', content: lines.join('\n\n') },
  ];
}

/** 值不值得画：短寒暄、纯对话、没有画面的段落直接跳过 */
export function worthDrawing(text) {
  const s = String(text || '');
  if (s.length < 80) return false;
  const visualCues = /(走|跑|站|坐|躺|靠|握|抱|吻|看|望|笑|哭|转身|伸手|推开|落下|风|雨|雪|光|夜|房间|街|森林|海|天|血|剑|门|窗|床|桌|衣|发)/;
  const visualEn = /\b(stands?|sits?|walks?|runs?|looks?|gazes?|smiles?|reaches?|turns?|rain|snow|wind|light|night|room|street|forest|sea|sky|door|window|bed)\b/i;
  return visualCues.test(s) || visualEn.test(s);
}
