/**
 * 当前画面状态：只记「这一楼看得见、且会变」的四件事。
 *
 * 为什么不把外貌也放进来：
 *   发色/瞳色/体型是身份常量，应该由角色档案固定；
 *   这里只放会随剧情变的东西——外装、发态、湿/伤、临时互动。
 *   两者分开，才不会「换了一件外套，发色也跟着漂」。
 */

export const STATE_FIELDS = ['outfit', 'hair', 'body', 'note'];

const KEEP = /^(?:same|unchanged|无变化|不变|同上|照旧)$/i;
const EMPTY = /^(?:unknown|n\/a|none|null|undefined|未提及|待补全|尚未建立|未设定|无资料|暂无资料|无|没有)$/i;

export function emptyState() {
  return { outfit: '', hair: '', body: '', note: '', mesId: -1, sourceHash: '', at: 0 };
}

export function cleanValue(value) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!s || KEEP.test(s) || EMPTY.test(s)) return '';
  return s.slice(0, 160);
}

/** patch 里为空 = 没变化，保留上一楼；有值才覆盖 */
export function mergeState(prev, patch) {
  const out = { ...emptyState(), ...(prev || {}) };
  for (const key of STATE_FIELDS) {
    const value = cleanValue(patch?.[key]);
    if (value) out[key] = value;
  }
  return out;
}

/** 从模型输出末尾抽 STATE 行，并把它从提示词里删掉 */
export function splitState(raw) {
  const text = String(raw || '');
  const re = /^[ \t]*(?:\*\*)?STATE(?:\*\*)?[ \t]*[:：][ \t]*(.+)$/im;
  const match = text.match(re);
  if (!match) return { text: text.trim(), state: null };
  const state = {};
  for (const part of match[1].split(/[;；|]+/)) {
    const kv = part.match(/^\s*([a-z_]+)\s*[=:：]\s*(.*)$/i);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    if (STATE_FIELDS.includes(key)) state[key] = kv[2].trim();
  }
  return { text: text.replace(match[0], '').trim(), state };
}

/** 状态 → 英文 tag（Anima） */
export function stateTags(state) {
  if (!state) return '';
  return STATE_FIELDS.map((key) => cleanValue(state[key])).filter(Boolean).join(', ');
}

/** 状态 → 自然语言补句（MOSS / Krea2） */
export function stateSentence(state, dialect) {
  if (!state) return '';
  const zh = dialect === 'zh_nl';
  const bits = [];
  if (state.outfit) bits.push(zh ? `外装：${state.outfit}` : `Current outfit: ${state.outfit}`);
  if (state.hair) bits.push(zh ? `发态：${state.hair}` : `Hair state: ${state.hair}`);
  if (state.body) bits.push(zh ? `身体：${state.body}` : `Body state: ${state.body}`);
  if (state.note) bits.push(zh ? `其他：${state.note}` : `Also: ${state.note}`);
  if (!bits.length) return '';
  return zh ? `当前画面状态：${bits.join('；')}。` : bits.join('. ') + '.';
}

/**
 * 规则兜底：模型没按格式输出 STATE 时，只抓最明确的几件事。
 * 宁可少记，也不猜——猜错比不记更伤一致性。
 */
export function heuristicState(text, prev) {
  const s = String(text || '');
  const patch = {};
  const outfit = s.match(/(?:穿上了|换上了|披上了|套上了|穿着|身穿|换上|披着|裹着|套着)([^。！？\n；;，,]{2,40})/);
  if (outfit) patch.outfit = outfit[1].replace(/^了/, '').replace(/[，,。.\s]+$/, '').trim();
  if (/(?:头发|长发|银发|发丝)[^。！？\n]{0,14}(?:湿|滴水|贴在)/.test(s)) patch.hair = 'wet hair';
  else if (/(?:头发|长发|银发|发丝)[^。！？\n]{0,14}(?:散开|披散|乱了)/.test(s)) patch.hair = 'loose hair, messy hair';
  else if (/(?:扎起|挽起|束起|盘起)[^。！？\n]{0,8}(?:头发|长发|发丝)/.test(s)) patch.hair = 'hair tied up';
  if (/(?:湿透|淋湿|浑身湿|衣服湿)/.test(s)) patch.body = 'wet clothes';
  if (/(?:流血|伤口|受伤|擦伤|淤青|包扎)/.test(s)) patch.body = [prev?.body, 'injured'].filter(Boolean).join(', ');
  return patch;
}

/** 32-bit FNV-1a：只用来判断「这条回复的正文有没有变」 */
export function hashText(text) {
  let hash = 0x811c9dc5;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/* ────────────────────────── 分支快照 ────────────────────────── */

/**
 * 同一楼可能有多个正文版本（swipe / 编辑）。
 * 旧结构是「一楼一份状态」，改正文就得把状态删掉；
 * 新结构把状态挂在 `楼层 + 正文哈希` 上，滑回原文还能恢复。
 */
export function normalizeFloorEntry(raw) {
  if (!raw || typeof raw !== 'object') return { chosen: '', state: null, variants: {} };
  if (raw.state && typeof raw.state === 'object') {
    return {
      chosen: String(raw.chosen || ''),
      state: { ...emptyState(), ...raw.state },
      variants: { ...(raw.variants || {}) },
    };
  }
  // 0.4.1 的扁平快照
  return {
    chosen: String(raw.sourceHash || ''),
    state: { ...emptyState(), ...raw },
    variants: {},
  };
}

/** 取这一楼、这个正文哈希对应的状态 */
export function stateForHash(entry, hash) {
  const e = normalizeFloorEntry(entry);
  if (!e.state) return null;
  if (e.variants[hash]) return { ...e.variants[hash] };
  if (!e.chosen || e.chosen === hash) return { ...e.state };
  return null;
}

/** 写入新状态；旧分支移进 variants，不直接丢掉 */
export function putFloorState(entry, hash, snapshot) {
  const e = normalizeFloorEntry(entry);
  if (e.chosen && e.chosen !== hash && e.state) {
    e.variants[e.chosen] = e.state;
    const keys = Object.keys(e.variants);
    if (keys.length > 6) delete e.variants[keys[0]];
  }
  e.chosen = String(hash || '');
  e.state = { ...emptyState(), ...snapshot, sourceHash: e.chosen, at: Date.now() };
  return e;
}

/* ────────────────────────── 自动衣橱 ────────────────────────── */

export function makeWardrobe() {
  return { outfits: {}, pinned: '' };
}

/** 外装去重键：大小写、空白、标点都不参与比较 */
export function outfitKey(desc) {
  return cleanValue(desc)
    .toLowerCase()
    .replace(/[\s，,。.；;：:！!？?、"'“”‘’（）()【】[\]]+/g, '')
    .trim();
}

/** 把这一楼的外装记进衣橱；设计过不等于穿过，所以只记真实出现的 */
export function collectOutfit(wardrobe, desc, mesId) {
  const text = cleanValue(desc).replace(/[，,。.；;：:]+$/, '').trim();
  if (!text) return null;
  const w = wardrobe || makeWardrobe();
  w.outfits ??= {};
  const id = outfitKey(text);
  if (!id) return null;
  const prev = w.outfits[id];
  const entry = prev || { id, desc: text, firstMes: mesId, lastMes: mesId, count: 0 };
  entry.desc = text;
  entry.lastMes = mesId;
  entry.count = (entry.count || 0) + 1;
  w.outfits[id] = entry;
  return entry;
}

export function pinnedOutfit(wardrobe) {
  if (!wardrobe?.pinned) return null;
  return wardrobe.outfits?.[wardrobe.pinned] || null;
}
