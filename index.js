/**
 * ComfyPilot · 画布自动挡
 *
 * 你只管聊。它负责：读工作流 → 认槽位 → 按方言写提示词 → 拼角色外貌 → 排队出图 → 塞回楼层。
 *
 * 设计上刻意的取舍：
 *   · 永远不写回你的工作流文件，所有改动只在内存里做一份副本。
 *   · 只写【主输入框】，质量前缀/画师/画风/负向词一律保持原样。
 *   · 认不出槽位就停下来说清楚，不猜、不硬填。
 */

import { ComfyClient } from './src/comfy.js';
import { convert } from './src/graph.js';
import { detectSlots, applyPositive, applySize, applySeed, checkAssets } from './src/slots.js';
import { tierOf, applyTier } from './src/speed.js';
import { detectDialect, dialectHint } from './src/dialect.js';
import { buildMessages, assemble, worthDrawing } from './src/prompt.js';
import {
  emptyState,
  mergeState,
  splitState,
  heuristicState,
  hashText,
  STATE_FIELDS,
  stateForHash,
  putFloorState,
  makeWardrobe,
  collectOutfit,
  pinnedOutfit,
} from './src/state.js';
import { guessSheet, guessOutfit, buildSheetPrompt, parseSheetJson, sheetSummary } from './src/character.js';
import { chatComplete, pingApi } from './src/llm.js';

const MODULE = 'ST-ComfyPilot';

/**
 * 酒馆是先加载扩展、后初始化设置的吗？实测：是。
 * 扩展脚本在 `ctx.extensionSettings` 还没赋值时就执行了，直接读会 TypeError，
 * 整个模块挂掉、面板不出现、日志里只留一行看不懂的报错。
 * 所以这里等它 REALLY 就绪再往下走（顶层 await，扩展是 ES module）。
 */
async function readyContext() {
  for (let i = 0; i < 300; i++) {
    const c = SillyTavern.getContext?.();
    const store = c?.extensionSettings ?? c?.extension_settings;
    if (store && c.eventSource) return { c, store };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('酒馆设置没有加载完成（15s 超时），扩展无法初始化');
}

const { c: ctx, store: settingsStore } = await readyContext();

const DEFAULTS = {
  enabled: true,
  baseUrl: 'http://127.0.0.1:8188',
  transport: 'auto',
  auto: true,
  workflow: '',
  aspect: 'portrait',
  stage: 'fast',
  lockSeed: false,
  seed: 0,
  useAIForSheet: true,
  extraDirective: '',
  // 插件自己的提示词 API。跟酒馆主 API 分开：写剧情和写画图提示词不是同一个活。
  apiMode: 'main', // main = 跟随酒馆主 API；custom = 用下面这套
  api: { baseUrl: '', key: '', model: '', transport: 'auto', temperature: 0.9 },
  sheets: {},
  wardrobes: {},
  profiles: {},
  states: {},
  logs: [],
};

const S = (() => {
  settingsStore[MODULE] ??= {};
  const s = settingsStore[MODULE];
  for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = structuredClone(v);
  // 手机上 127.0.0.1 指的是手机自己，直连必然失败；默认直接走酒馆代理
  const isLocalHost = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(location.hostname);
  if (!isLocalHost && !s.__mobileInit) {
    s.transport = 'proxy';
    s.__mobileInit = true;
  }
  return s;
})();
const save = () => ctx.saveSettingsDebounced();

/**
 * API key 不放 extensionSettings。
 * extensionSettings 会落到服务端 settings.json，手机上还会和主 API 的设置混在一起；
 * 这里改成浏览器本地存储，电脑和手机各存各的。日志/报错里也会脱敏。
 */
const SECRET_STORAGE_KEY = 'comfypilot.api.key';
let secretKey = '';
try { secretKey = localStorage.getItem(SECRET_STORAGE_KEY) || ''; } catch { /* 隐私模式 */ }
const legacyKey = String(S.api?.key || '');
if (!secretKey && legacyKey) secretKey = legacyKey;
if (S.api && Object.prototype.hasOwnProperty.call(S.api, 'key')) delete S.api.key;
Object.defineProperty(S.api, 'key', {
  get: () => secretKey,
  set: (v) => {
    secretKey = String(v || '');
    try { localStorage.setItem(SECRET_STORAGE_KEY, secretKey); } catch { /* 隐私模式 */ }
  },
  enumerable: false,
  configurable: true,
});
if (legacyKey) {
  try { localStorage.setItem(SECRET_STORAGE_KEY, secretKey); } catch { /* 隐私模式 */ }
}

function redact(text) {
  const key = String(S.api?.key || '');
  const s = String(text ?? '');
  return key.length >= 6 ? s.split(key).join('***') : s;
}

const state = {
  client: null,
  objectInfo: null,
  workflows: [],
  jsonCache: new Map(),
  busy: false,
  lastError: '',
};

function log(msg, kind = 'info') {
  const clean = redact(msg);
  const line = `[${new Date().toLocaleTimeString()}] ${clean}`;
  S.logs.push({ line, kind });
  if (S.logs.length > 200) S.logs.shift();
  const el = document.getElementById('comfypilot-log');
  if (el) {
    el.textContent = S.logs.slice(-60).map((l) => l.line).join('\n');
    el.scrollTop = el.scrollHeight;
  }
  if (kind === 'error') console.error('[ComfyPilot]', clean);
  else console.log('[ComfyPilot]', clean);
}

function client() {
  const key = `${S.baseUrl}|${S.transport}`;
  if (!state.client || state.clientKey !== key) {
    state.client = new ComfyClient(S.baseUrl, S.transport);
    state.clientKey = key;
    state.objectInfo = null;
  }
  return state.client;
}

/**
 * 提示词用哪条通道：
 *   main   —— 跟随酒馆主 API（generateRaw），不用额外配置，适合先在电脑上试
 *   custom —— 用插件自己的 OpenAI 兼容接口，手机上单独配一套便宜的/能直连的
 *
 * 两条都走同一个调用形态，上层不用关心区别。
 */
async function llm(messages, responseLength = 360) {
  // 推理模型（deepseek-flash / R1 这类）会先把预算花在思考上，正文一个 token 都不剩。
  // 实测 300 token 时 content 是空的，酒馆报 "No message generated"。
  // 所以这里给足余量：思考 + 正文都要装得下。
  const budget = Math.max(700, Math.round(responseLength * 2.5));

  if (S.apiMode !== 'custom') {
    const out = await ctx.generateRaw({ prompt: messages, responseLength: budget, trimNames: true });
    if (!String(out || '').trim()) {
      throw new Error('主 API 返回了空内容。多数情况是连接用的是推理模型，思考把 token 用完了——把「回复长度」调大，或在提示词 API 里单配一个非推理模型');
    }
    return out;
  }
  const { content } = await chatComplete({
    baseUrl: S.api.baseUrl,
    apiKey: S.api.key,
    model: S.api.model,
    messages,
    maxTokens: budget,
    temperature: S.api.temperature,
    transport: S.api.transport,
  });
  return content;
}

function stripReasoning(t) {
  return String(t || '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/^```[a-z]*\n?|```$/g, '')
    .trim();
}

/* ────────────────────────── 工作流分析 ────────────────────────── */

function prepare(workflowJson, objectInfo) {
  const { api, report } = convert(workflowJson, objectInfo);
  const { slots, notes } = detectSlots(api);
  const d = detectDialect(api, slots);
  const missing = checkAssets(api, objectInfo);
  const problem = slots.requiresImage
    ? '这是一套图生图/编辑流，需要先有一张输入图，暂时不接纯文生图'
    : !slots.positive?.main
      ? '没找到可写的正向提示词节点'
      : !slots.outputs.length
        ? '没找到 SaveImage/PreviewImage 输出节点'
        : missing.length
          ? `缺 ${missing.length} 个模型文件：${missing.slice(0, 2).map((m) => m.value).join(' / ')}${missing.length > 2 ? ' 等' : ''}`
          : '';
  return {
    api,
    report,
    slots,
    notes,
    d,
    missing,
    ready: !problem,
    problem,
  };
}

async function scan() {
  const c = client();
  log('连接 ComfyUI…');
  const info = await c.test();
  log(`已连接 ${info.device} · ${info.vram} · ComfyUI ${info.comfyVersion} · 走 ${info.transport}`);

  const [wfs, obj] = await Promise.all([c.listWorkflows(), c.objectInfo()]);
  state.objectInfo = obj;
  state.workflows = wfs;
  state.jsonCache.clear();
  log(`发现 ${wfs.length} 个工作流，开始识别…`);

  S.profiles = {};
  for (const wf of wfs) {
    try {
      const json = await c.getWorkflow(wf.path);
      state.jsonCache.set(wf.path, json);
      const p = prepare(json, obj);
      S.profiles[wf.path] = {
        family: p.d.family,
        dialect: p.d.dialect,
        nodes: `${p.report.total}→${p.report.live}`,
        bypassed: p.report.bypassed,
        samplers: p.slots.samplers.length,
        missing: p.missing.length,
        steps: p.slots.pipelines.map((x) => x.steps).filter(Boolean).join('+'),
        size: p.slots.width?.value ? `${p.slots.width.value}×${p.slots.height?.value}` : '',
        ready: p.ready,
        problem: p.problem,
        positive: p.slots.positive?.main
          ? `节点${p.slots.positive.main.nodeId}「${(p.slots.positive.main.title || '').slice(0, 28)}」`
          : '',
      };
      log(`  ${p.ready ? '✓' : '⚠'} ${wf.name}（${p.d.family}/${p.d.dialect}，${p.report.live} 节点，${p.slots.samplers.length} 段采样${p.report.bypassed ? `，折叠 ${p.report.bypassed} 个旁路` : ''}）`, p.ready ? 'info' : 'warn');
      if (p.problem) log(`     ${p.problem}`, 'warn');
    } catch (e) {
      S.profiles[wf.path] = { ready: false, problem: e.message };
      log(`  ✗ ${wf.name}: ${e.message}`, 'error');
    }
  }

  // 默认选「能跑 + 单段采样」的那套：越快越好，手机上等不起
  const readyList = wfs.filter((w) => S.profiles[w.path]?.ready);
  const singlePass = readyList.filter((w) => (S.profiles[w.path]?.samplers ?? 9) === 1);
  if (!S.workflow || !S.profiles[S.workflow]?.ready) {
    S.workflow = (singlePass[0] || readyList[0])?.path || '';
  }
  save();
  renderWorkflowSelect();
  renderProfile();
  return info;
}

async function getWorkflowJson(path) {
  if (state.jsonCache.has(path)) return state.jsonCache.get(path);
  if (!state.objectInfo) await scan();
  const json = await client().getWorkflow(path);
  state.jsonCache.set(path, json);
  return json;
}

/* ────────────────────────── 角色档案 ────────────────────────── */

function currentCharacter() {
  const list = ctx.characters || [];

  // 正常路径
  const id = ctx.characterId;
  if (id !== undefined && id !== null && list[id]) return list[id];

  // 实测：刚刷新、刚切卡的那一小段时间里 characterId 是 undefined，
  // 于是整个档案抽成空、图里发色随便长。用聊天文件名兜底最稳：
  // 「测试·银羽 - 2026-12-02@11h56m43s793ms」
  const chatId = (typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId) || '';
  const fromChat = String(chatId).split(' - ')[0].trim();
  if (fromChat) {
    const hit = list.find((c) => c?.name === fromChat);
    if (hit) return hit;
  }

  const metaName = ctx.chatMetadata?.character_name;
  if (metaName) return list.find((c) => c?.name === metaName) || null;

  return null;
}

async function ensureSheet(force = false, name = null) {
  const who = name || activeName();
  const ch = (ctx.characters || []).find((c) => c?.name === who) || null;
  const key = ch?.name || who;
  if (!force && S.sheets[key]) return S.sheets[key];

  // 有角色卡就用卡；没有卡（群聊里的 NPC）就从她自己的楼层里抽。
  let text = ch
    ? [ch.description, ch.personality, ch.scenario, ch.first_mes, ch.mes_example].filter(Boolean).join('\n')
    : '';
  if (!text) {
    text = (ctx.chat || [])
      .filter((m) => !m.is_user && m.name === key)
      .slice(-8)
      .map((m) => cleanScene(m.mes))
      .join('\n');
  }
  if (!text) log(`「${key}」没有角色卡，也没有可用正文，这一张不拼外貌`, 'warn');

  const base = guessSheet(text);
  const outfit = guessOutfit(text);
  if (outfit) base.outfit = outfit;

  if (S.useAIForSheet && text.length > 40) {
    try {
      const raw = await llm(buildSheetPrompt({ name: key, cardText: text, firstMes: ch?.first_mes }), 300);
      const ai = parseSheetJson(stripReasoning(raw), base);
      Object.assign(base, Object.fromEntries(Object.entries(ai).filter(([, v]) => v)));
    } catch (e) {
      log(`角色档案 AI 补全失败，先用规则结果：${e.message}`, 'warn');
    }
  }
  S.sheets[key] = base;
  save();
  log(`已为「${key}」建档：${Object.entries(base).filter(([k, v]) => v && k !== 'source').map(([k, v]) => `${k}=${v}`).join(' / ') || '空'}`);
  return base;
}

/* ────────────────────────── 提示词 ────────────────────────── */

async function writePrompt(dialect, { sceneText, charName, sheet, state }) {
  const messages = buildMessages({
    dialect: dialect.dialect,
    sceneText,
    charName,
    sheet,
    extraDirective: S.extraDirective,
    state,
  });
  const raw = await llm(messages, dialect.dialect === 'zh_nl' ? 320 : 300);
  return splitState(stripReasoning(raw));
}

function sceneText(mesId) {
  const chat = ctx.chat || [];
  const upto = Number.isFinite(mesId) ? chat.slice(0, mesId + 1) : chat;
  return upto
    .slice(-3)
    .map((m) => `${m.is_user ? (ctx.name1 || '我') : (m.name || '她')}：${cleanScene(m.mes)}`)
    .join('\n');
}

/**
 * 剧情原文里经常混着两类垃圾，直接喂给「写提示词」的模型会把它当画面：
 *   <think>...</think>  推理模型的思考块（实测 deepseek-flash 会漏进正文）
 *   <div>...</div>      酒馆渲染用的 HTML
 * 这里只清结构，不动正文。
 */
function cleanScene(text) {
  return String(text || '')
    .replace(/<think(?:ing)?[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* ────────────────────────── 画面状态 ────────────────────────── */

/**
 * 只记「这一楼看得见、且会变」的四件事。
 * 外貌是身份常量，由角色档案固定；这里换外套不会把发色也换掉。
 */
const STATE_LABELS = { outfit: '外装', hair: '发态', body: '身体', note: '其他' };

/** 状态按聊天分开存；切聊天不会串味 */
function chatKey() {
  return ctx.getCurrentChatId?.() || currentCharacter()?.name || 'default';
}

/** 当前聊天的默认角色（角色卡）；群聊 / 欢迎页兜底 */
function defaultCharacterName() {
  const ch = currentCharacter();
  if (ch?.name) return ch.name;
  const meta = ctx.chatMetadata?.character_name;
  if (meta) return meta;
  return ctx.name2 && ctx.name2 !== 'SillyTavern System' ? ctx.name2 : '角色';
}

/** 当前选中的角色；档案、状态、衣橱都跟着这个走 */
function activeName() {
  return S.states?.[chatKey()]?.active || defaultCharacterName();
}

function setActiveName(name) {
  if (!name) return;
  const key = chatKey();
  S.states[key] ??= {};
  S.states[key].active = name;
  save();
  renderCharacterBar();
  renderSheet(S.sheets[name] || null);
  renderStatePanel();
  renderWardrobePanel();
}

/** 当前聊天里出现过的角色：默认角色卡 + 发言过的角色 */
function chatCharacterNames() {
  const names = [];
  const add = (n) => {
    const s = String(n || '').trim();
    if (s && s !== 'SillyTavern System' && !names.includes(s)) names.push(s);
  };
  add(defaultCharacterName());
  for (const m of ctx.chat || []) if (!m.is_user) add(m.name);
  return names;
}

/** 把 0.5.x 的「聊天级 byMes / wardrobe」迁移到默认角色名下 */
function migrateChatStore(root) {
  if (!root || (!root.byMes && !root.wardrobe)) return;
  const who = root.active || defaultCharacterName();
  root.characters ??= {};
  root.characters[who] ??= { byMes: {} };
  if (root.byMes) {
    root.characters[who].byMes = root.byMes;
    delete root.byMes;
  }
  if (root.wardrobe) {
    const target = globalWardrobe(who);
    for (const [id, outfit] of Object.entries(root.wardrobe.outfits || {})) {
      if (!target.outfits[id]) target.outfits[id] = outfit;
    }
    if (!target.pinned && root.wardrobe.pinned) target.pinned = root.wardrobe.pinned;
    delete root.wardrobe;
  }
  root.active = who;
}

/** 衣橱是角色级资产：换聊天、换设备都能继续用 */
function globalWardrobe(name = activeName()) {
  S.wardrobes ??= {};
  S.wardrobes[name] ??= makeWardrobe();
  S.wardrobes[name].outfits ??= {};
  return S.wardrobes[name];
}

/** 某一角色的楼层状态；每个角色独立，不会互相覆盖 */
function stateStore(name = activeName()) {
  S.states ??= {};
  const key = chatKey();
  const root = (S.states[key] ??= {});
  migrateChatStore(root);
  root.active ||= defaultCharacterName();
  const who = name || root.active;
  root.characters ??= {};
  root.characters[who] ??= { byMes: {} };
  root.characters[who].byMes ??= {};
  return root.characters[who];
}

/** 这一楼之前最近的一张状态快照；正文没变的楼层才算数 */
function prevState(mesId, name = activeName()) {
  const byMes = stateStore(name).byMes;
  const start = Math.min(mesId - 1, (ctx.chat?.length || 1) - 1);
  for (let i = start; i >= 0; i--) {
    if (!byMes[i]) continue;
    const found = stateForHash(byMes[i], mesHash(i));
    if (found) return { ...emptyState(), ...found };
  }
  return emptyState();
}

/** 面板显示：从最后一楼往前找，跳过正文已经改过的楼层 */
function latestState(name = activeName()) {
  const byMes = stateStore(name).byMes;
  const ids = Object.keys(byMes).map(Number).sort((a, b) => b - a);
  for (const id of ids) {
    const found = stateForHash(byMes[id], mesHash(id));
    if (found) return { ...emptyState(), ...found };
  }
  return emptyState();
}

/** 固定衣橱里的某套外装，下一张图优先用它 */
function applyPinned(state, name = activeName()) {
  const pin = pinnedOutfit(globalWardrobe(name));
  return pin?.desc ? { ...state, outfit: pin.desc } : state;
}

function saveState(mesId, snapshot, name = activeName()) {
  const store = stateStore(name);
  const hash = mesHash(mesId);
  // 同一楼换了正文就开一个新分支；旧分支留在 variants 里，滑回去还能恢复。
  store.byMes[mesId] = putFloorState(store.byMes[mesId], hash, { ...snapshot, mesId });
  collectOutfit(globalWardrobe(name), snapshot.outfit, mesId);
  save();
  renderStatePanel();
  renderWardrobePanel();
}

/** 正文哈希：只用来判断「这条回复的正文有没有变」，不是安全哈希 */
function mesHash(mesId) {
  return hashText(ctx.chat?.[mesId]?.mes || '');
}

/** 图是不是配着旧正文：滑到另一条回复、编辑、重新生成都会变 */
function isStale(mesId) {
  const meta = ctx.chat?.[mesId]?.extra?.comfypilot;
  return !!meta?.url && !!meta.sourceHash && meta.sourceHash !== mesHash(mesId);
}

/* ────────────────────────── 出图 ────────────────────────── */

/**
 * 画幅：默认 3:4。宽高严格按比例算，再对齐到 16 的倍数——
 * 不是 16 的倍数时模型容易出暗边或重复纹理。
 *
 * 基准取工作流自己 latent 的长边：低分辨率的工作流不会被强行拉到 1024，
 * 高分辨率的也不会被缩没细节；具体上限交给档位里的 maxLong。
 */
const ASPECTS = {
  portrait: [3, 4],
  landscape: [4, 3],
  square: [1, 1],
};

function pickSize(slots) {
  const w0 = Number(slots.width?.value) || 1024;
  const h0 = Number(slots.height?.value) || 1024;
  const long = Math.max(w0, h0);
  const [aw, ah] = ASPECTS[S.aspect] || ASPECTS.portrait;
  const snap = (v) => Math.max(256, Math.round(v / 16) * 16);

  if (aw === ah) {
    const s = snap(long);
    return [s, s];
  }
  const longSide = snap(long);
  const shortSide = snap((longSide * Math.min(aw, ah)) / Math.max(aw, ah));
  return aw > ah ? [longSide, shortSide] : [shortSide, longSide];
}

/** 限长边：保持比例，对齐到 16 的倍数（手机上等不起，宁可小一点） */
function limitSize(w, h, maxLong) {
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  if (!Number.isFinite(maxLong) || long <= maxLong) return [w, h];
  const k = maxLong / long;
  const s = Math.max(256, Math.round((short * k) / 16) * 16);
  return w >= h ? [maxLong, s] : [s, maxLong];
}

/**
 * 三档耗时全部在 src/speed.js 里，按家族分开。
 * 这里只借用它的参数（长边限制），真正的应用逻辑也走那边，避免两边数值漂移。
 */

function pickSeed() {
  if (S.lockSeed && Number(S.seed) > 0) return Number(S.seed);
  return Math.floor(Math.random() * 1e15);
}

async function generate(mesId, { silent = false } = {}) {
  if (state.busy) {
    log('上一张还在出，先排着', 'warn');
    return null;
  }
  if (!S.workflow) throw new Error('还没选工作流，先去面板点「连接并扫描」');
  // 欢迎页 / 还没进角色聊天时，ctx.chat 是酒馆的占位消息。
  // 这时出图会把图贴到那句「If you're connected to an API…」下面，看起来很傻。
  if (!ctx.getCurrentChatId?.() && !ctx.chatMetadata?.character_name) {
    throw new Error('还没打开角色聊天，先选一个角色再出图');
  }
  state.busy = true;
  setStatus('准备中…');
  try {
    if (!state.objectInfo) state.objectInfo = await client().objectInfo();
    const json = await getWorkflowJson(S.workflow);
    const p = prepare(json, state.objectInfo);
    if (!p.ready) throw new Error(p.problem || '这套工作流不能直接文生图');

    const name = activeName();
    const sheet = await ensureSheet(false, name);
    renderSheet(sheet);

    setStatus('写提示词…');
    // 这一楼从「上一楼的状态」接着画，而不是每次从角色档案重来。
    const prev = applyPinned(prevState(mesId, name), name);
    const { text: raw, state: patch } = await writePrompt(p.d, {
      sceneText: sceneText(mesId),
      charName: name,
      sheet,
      state: prev,
    });
    // 模型没按格式给 STATE 时，规则兜底只抓最明确的几件事，宁可少记也不猜。
    const nextState = mergeState(prev, patch || heuristicState(sceneText(mesId), prev));
    const text = assemble({ dialect: p.d.dialect, generated: raw, sheet, state: nextState });
    if (!text) throw new Error('提示词是空的，检查一下你的 API 连接');

    const tier = tierOf(S.stage, p.d.family);
    const [w, h] = limitSize(...pickSize(p.slots), tier ? tier.maxLong : Infinity);
    const seed = pickSeed();

    let note = '';
    if (tier) {
      const applied = applyTier(p.api, p.slots, { stage: S.stage, family: p.d.family, objectInfo: state.objectInfo });
      note = applied.notes.join('、');
    }

    applyPositive(p.api, p.slots, text);
    applySize(p.api, p.slots, w, h);
    applySeed(p.api, p.slots, seed);

    setStatus(`排队出图 ${w}×${h}…`);
    const promptId = await client().queue(p.api);
    log(`已提交 ${promptId.slice(0, 8)} · ${w}×${h} · seed ${seed} · ${p.d.family}/${p.d.dialect}${note ? ` · ${note}` : ''}`);

    const images = await client().waitForImages(promptId, {
      onTick: (ms) => setStatus(`出图中 ${Math.floor(ms / 1000)}s…`),
    });
    const blob = await client().fetchImageBlob(images[0]);
    // blob: 地址刷新即失效，聊天记录里必须留一个服务器上真实存在的文件。
    // 先存到酒馆自己的 user/images 下，再把路径写进楼层的 extra 里，刷新后能原样挂回来。
    const url = await saveImage(blob, name);
    const hash = mesHash(mesId);
    const meta = { url, text, seed, w, h, workflow: S.workflow, family: p.d.family, character: name, sourceHash: hash, at: Date.now() };
    insertImage(mesId, url, meta);
    persistImage(mesId, meta);
    // 状态按楼层留快照：重画旧楼用那一楼的状态，不会拿最新状态去画旧剧情。
    saveState(mesId, { ...nextState, sourceHash: hash }, name);
    setStatus(`完成 · ${(blob.size / 1024 / 1024).toFixed(1)}MB`);
    log(`出图完成，已插入楼层 ${mesId}`);
    return url;
  } catch (e) {
    state.lastError = e.message;
    setStatus('失败：' + e.message.split('\n')[0], true);
    log(e.message, 'error');
    if (!silent) toast(e.message, 'error');
    throw e;
  } finally {
    state.busy = false;
    save();
  }
}

/* ────────────────────────── 图片持久化 ────────────────────────── */

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(new Error('图片转 base64 失败'));
    fr.readAsDataURL(blob);
  });
}

/**
 * 把出好的图存进酒馆的 user/images/<角色>/ 下，返回可直接当 <img src> 的相对路径。
 *
 * 为什么不用 blob: —— 那只活在当前页面里，一刷新、一换设备就没了。
 * 用户要的是「聊天记录里的图能一直在」，所以必须落到服务器磁盘上。
 */
async function saveImage(blob, chName) {
  const image = await blobToBase64(blob);
  const ext = (blob.type || 'image/png').split('/')[1] || 'png';
  const r = await fetch('/api/images/upload', {
    method: 'POST',
    headers: ctx.getRequestHeaders(),
    body: JSON.stringify({
      image,
      format: ext === 'jpeg' ? 'jpg' : ext,
      ch_name: chName || undefined,
      filename: `comfypilot-${Date.now()}`,
    }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`图片保存失败 HTTP ${r.status} ${t.slice(0, 200)}`);
  }
  const j = await r.json();
  if (!j?.path) throw new Error('图片保存失败：服务器没返回路径');
  return j.path.startsWith('/') ? j.path : '/' + j.path;
}

/** 把这张图的元信息写进楼层本身，聊天记录跟着走 */
function persistImage(mesId, meta) {
  const msg = ctx.chat?.[mesId];
  if (!msg) return;
  msg.extra ??= {};
  msg.extra.comfypilot = meta;
  try {
    ctx.saveChat?.();
  } catch (e) {
    log('保存聊天记录失败：' + e.message, 'warn');
  }
}

/** 打开聊天/刷新页面后，把存在 extra 里的图重新挂回楼层 */
function restoreImages() {
  (ctx.chat || []).forEach((msg, i) => {
    const meta = msg?.extra?.comfypilot;
    if (!meta?.url) return;
    const mes = document.querySelector(`.mes[mesid="${i}"]`);
    if (!mes) return;
    // 已经有了就别重复插；酒馆重绘时会把旧节点冲掉，这里正好补回来
    if (mes.querySelector('.comfypilot-image')) return;
    insertImage(i, meta.url, meta);
  });
}

/**
 * 酒馆会自己重绘楼层（新消息、编辑、swipe、切聊天都会）。
 * 重绘会把我们插进 .mes_text 的图片节点一起冲掉，而且 MESSAGE_RENDERED
 * 不一定每次都对所有楼层触发。所以直接盯 #chat 的 DOM：谁被重绘了就把图补回去。
 */
let restoreTimer = null;
function watchImages() {
  const chatEl = document.getElementById('chat');
  if (!chatEl) return;
  const schedule = () => {
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
      dropOrphanMessages();
      restoreImages();
    }, 350);
  };
  new MutationObserver((records) => {
    // 只关心楼层结构变化；图片自己插入也会触发，但 guard 会跳过，不会死循环
    if (records.some((r) => r.type === 'childList')) schedule();
  }).observe(chatEl, { childList: true, subtree: true });
  schedule();
}

/**
 * 酒馆的欢迎页会留下一个没有 mesid 的空 .mes 节点。
 * 它不承载任何聊天数据，却会让 showMoreMessages 里 Number(undefined) 变 NaN，
 * 于是「Show more messages」点了没反应，旧楼层和旧图永远出不来。
 * 这里只清没有 mesid 且正文为空的那种，真实消息不碰。
 */
function dropOrphanMessages() {
  document.querySelectorAll('#chat > .mes:not([mesid])').forEach((el) => {
    if (!el.querySelector('.mes_text')?.textContent?.trim()) el.remove();
  });
}

function insertImage(mesId, url, meta) {
  const mes = document.querySelector(`.mes[mesid="${mesId}"]`);
  if (!mes) return;
  const host = mes.querySelector('.mes_text') || mes;
  // 重画会替换旧图，避免一楼堆成图片墙
  host.querySelectorAll('.comfypilot-image').forEach((el) => el.remove());
  const stale = isStale(mesId);
  const wrap = document.createElement('div');
  wrap.className = 'comfypilot-image' + (stale ? ' comfypilot-stale' : '');
  wrap.innerHTML = `
    <img src="${url}" alt="ComfyPilot" loading="lazy">
    <div class="comfypilot-image-bar">
      <span class="comfypilot-meta">${meta.w}×${meta.h} · seed ${meta.seed} · ${meta.family}</span>
      ${stale ? '<span class="comfypilot-stale-tag" title="这条回复的正文已经变了，图还是旧的">正文已改</span>' : ''}
      <button class="comfypilot-redraw menu_button" title="用同一段剧情重画一张">重画</button>
      <button class="comfypilot-copy menu_button" title="复制提示词">复制词</button>
    </div>`;
  wrap.querySelector('.comfypilot-redraw').addEventListener('click', () => generate(mesId, { silent: true }).catch(() => {}));
  wrap.querySelector('.comfypilot-copy').addEventListener('click', () => {
    copyText(meta.text || '');
  });
  wrap.querySelector('img').addEventListener('click', () => openLightbox(url, meta));
  host.appendChild(wrap);
}

/** 不重画也能立刻看出「图配的是旧正文」 */
function markImageStale(mesId, stale) {
  const mes = document.querySelector(`.mes[mesid="${mesId}"]`);
  const wrap = mes?.querySelector('.comfypilot-image');
  if (!wrap) return;
  wrap.classList.toggle('comfypilot-stale', !!stale);
  const bar = wrap.querySelector('.comfypilot-image-bar');
  if (!bar) return;
  let tag = bar.querySelector('.comfypilot-stale-tag');
  if (stale && !tag) {
    tag = document.createElement('span');
    tag.className = 'comfypilot-stale-tag';
    tag.title = '这条回复的正文已经变了，图还是旧的';
    tag.textContent = '正文已改';
    bar.prepend(tag);
  } else if (!stale && tag) {
    tag.remove();
  }
}

/** 手机上没有 window.open 的可靠行为，用覆盖层看图 */
function openLightbox(url, meta) {
  const old = document.getElementById('comfypilot-lightbox');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'comfypilot-lightbox';
  box.className = 'comfypilot-lightbox';
  box.innerHTML = `
    <img src="${url}" alt="ComfyPilot">
    <div class="comfypilot-lightbox-bar">
      <span>${meta.w}×${meta.h} · seed ${meta.seed}</span>
      <button class="menu_button comfypilot-copy2">复制提示词</button>
      <button class="menu_button comfypilot-close">关闭</button>
    </div>
    <div class="comfypilot-lightbox-prompt">${escapeHtml(meta.text || '')}</div>`;
  box.addEventListener('click', (e) => {
    if (e.target === box) box.remove();
  });
  box.querySelector('.comfypilot-close').addEventListener('click', () => box.remove());
  box.querySelector('.comfypilot-copy2').addEventListener('click', () => copyText(meta.text || ''));
  document.body.appendChild(box);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** http 局域网环境下 navigator.clipboard 不可用，退回 execCommand */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('提示词已复制', 'success');
    return;
  } catch {
    /* 继续走兜底 */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand('copy');
    toast('提示词已复制', 'success');
  } catch {
    toast('复制失败，可以长按图片或手动选中', 'error');
  }
  ta.remove();
}

/* ────────────────────────── 自动触发 ────────────────────────── */

let autoTimer = null;
function onMessageReceived(mesId) {
  migrateChatStore(S.states?.[chatKey()]);
  renderCharacterBar();
  if (!S.enabled || !S.auto || !S.workflow) return;
  const mes = ctx.chat?.[mesId];
  if (!mes || mes.is_user) return;
  if (!worthDrawing(mes.mes)) return;
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    generate(mesId, { silent: true }).catch(() => {});
  }, 1200);
}

/**
 * swipe / 编辑之后，图和正文可能对不上。
 * 不直接烧卡：先标脏；只有最后一条、且开着自动出图时才自动重画。
 */
function onMessageMutated(mesId) {
  const meta = ctx.chat?.[mesId]?.extra?.comfypilot;
  if (!meta?.url) return;

  // 不删快照：同一楼的不同正文各自对应一个分支，滑回原文会自动恢复。
  renderStatePanel();

  const stale = isStale(mesId);
  markImageStale(mesId, stale);
  if (!stale) return;

  const last = (ctx.chat?.length || 0) - 1;
  if (S.enabled && S.auto && S.workflow && mesId === last) {
    log(`楼层 ${mesId} 的正文变了，准备重画`, 'warn');
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => {
      generate(mesId, { silent: true }).catch(() => {});
    }, 1200);
  } else {
    log(`楼层 ${mesId} 的正文变了，图已标旧；点图上的「重画」更新`, 'warn');
  }
}

/** 删楼后把越界的快照裁掉，避免幽灵状态跟着后面的楼层 */
function pruneStates() {
  const len = ctx.chat?.length || 0;
  const root = S.states?.[chatKey()];
  migrateChatStore(root);
  let changed = false;
  for (const store of Object.values(root?.characters || {})) {
    for (const key of Object.keys(store.byMes || {})) {
      if (Number(key) >= len) {
        delete store.byMes[key];
        changed = true;
      }
    }
  }
  if (changed) {
    save();
    renderStatePanel();
  }
}

/* ────────────────────────── 界面 ────────────────────────── */

function setStatus(text, isError = false) {
  const el = document.getElementById('comfypilot-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('comfypilot-error', !!isError);
}

function toast(text, kind = 'info') {
  if (globalThis.toastr) {
    const fn = kind === 'error' ? 'error' : kind === 'success' ? 'success' : 'info';
    toastr[fn](text, 'ComfyPilot', { timeOut: 4000 });
  } else {
    alert(text);
  }
}

function renderWorkflowSelect() {
  const sel = document.getElementById('comfypilot-workflow');
  if (!sel) return;
  sel.innerHTML = '';
  const list = state.workflows.length
    ? state.workflows
    : Object.keys(S.profiles).map((p) => ({ path: p, name: p }));

  for (const wf of list) {
    const p = S.profiles[wf.path] || {};
    const opt = document.createElement('option');
    opt.value = wf.path;
    const tag = p.ready ? '✓' : '⚠';
    const family = p.family && p.family !== 'unknown' ? ` · ${p.family}` : '';
    opt.textContent = `${tag} ${wf.name}${family}`;
    opt.disabled = !p.ready && !!p.problem;
    if (wf.path === S.workflow) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.onchange = () => {
    S.workflow = sel.value;
    save();
    renderProfile();
  };
}

function renderProfile() {
  const box = document.getElementById('comfypilot-profile');
  if (!box) return;
  const p = S.profiles[S.workflow];
  if (!p) {
    box.textContent = '还没扫描。点上面的「连接并扫描」。';
    return;
  }
  const rows = [
    `家族 ${p.family} · 方言 ${p.dialect}`,
    `节点 ${p.nodes}${p.bypassed ? `（折叠 ${p.bypassed} 个旁路）` : ''} · ${p.samplers ?? '?'} 段采样`,
    `正向写入 ${p.positive || '✗'}`,
    `尺寸 ${p.size || '—'} · 步数 ${p.steps || '—'}`,
    p.ready ? '准备就绪' : `不可用：${p.problem}`,
  ];
  if (p.missing) rows.push(`⚠ 缺 ${p.missing} 个模型（打开对应支路会报错）`);
  box.innerHTML = rows.map((r) => `<div class="comfypilot-row">${r}</div>`).join('');
}

function buildPanel() {
  const html = `
  <div id="comfypilot-settings" class="comfypilot-panel inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>ComfyPilot · 画布自动挡</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="comfypilot-inline" style="margin-top:6px">
        <label class="checkbox_label"><input type="checkbox" id="comfypilot-enabled"> 启用</label>
        <span class="comfypilot-version">v0.6.0</span>
      </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">连接 ComfyUI</div>
      <div class="comfypilot-inline">
        <input type="text" id="comfypilot-url" class="text_pole" placeholder="http://127.0.0.1:8188">
        <select id="comfypilot-transport" class="text_pole" style="max-width:110px">
          <option value="auto">自动</option>
          <option value="direct">直连</option>
          <option value="proxy">酒馆代理</option>
        </select>
        <button id="comfypilot-scan" class="menu_button">连接并扫描</button>
      </div>
      <div id="comfypilot-status" class="comfypilot-status">未连接</div>
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">提示词 API</div>
      <div class="comfypilot-inline">
        <select id="comfypilot-apimode" class="text_pole" style="width:100%">
          <option value="main">跟随酒馆主 API（不用额外填）</option>
          <option value="custom">用下面这一套（手机推荐单配）</option>
        </select>
      </div>
      <div id="comfypilot-apicustom" class="comfypilot-api">
        <input type="text" id="comfypilot-apiurl" class="text_pole" placeholder="接口地址，如 https://api.deepseek.com/v1">
        <input type="password" id="comfypilot-apikey" class="text_pole" placeholder="API Key">
        <input type="text" id="comfypilot-apimodel" class="text_pole" placeholder="模型名，如 deepseek-chat">
        <div class="comfypilot-inline">
          <select id="comfypilot-apitransport" class="text_pole">
            <option value="auto">自动</option>
            <option value="direct">直连</option>
            <option value="proxy">酒馆代理</option>
          </select>
          <button id="comfypilot-apitest" class="menu_button">测试连接</button>
        </div>
        <div id="comfypilot-apistatus" class="comfypilot-status">未测试</div>
      </div>
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">工作流</div>
      <select id="comfypilot-workflow" class="text_pole" style="width:100%"></select>
      <div id="comfypilot-profile" class="comfypilot-profile">还没扫描。</div>
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">出图</div>
      <div class="comfypilot-inline">
        <label class="checkbox_label"><input type="checkbox" id="comfypilot-auto"> 聊完自动出图</label>
        <label class="checkbox_label"><input type="checkbox" id="comfypilot-lockseed"> 锁种子</label>
      </div>
      <div class="comfypilot-inline">
        <select id="comfypilot-aspect" class="text_pole">
          <option value="portrait">竖图</option>
          <option value="landscape">横图</option>
          <option value="square">方图</option>
        </select>
        <select id="comfypilot-stage" class="text_pole">
          <option value="turbo">极速（10~15 秒）</option>
          <option value="fast">快（15~20 秒）</option>
          <option value="full">标准（多采+精修，约 90 秒）</option>
        </select>
        <button id="comfypilot-now" class="menu_button">现在出一张</button>
      </div>
      <input type="text" id="comfypilot-extra" class="text_pole" style="width:100%" placeholder="额外要求（可留空），如：俯视构图、雨夜、不要正面">
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">角色档案 <button id="comfypilot-resheet" class="menu_button" style="float:right">重新建档</button></div>
      <div id="comfypilot-charbar" class="comfypilot-charbar"></div>
      <div id="comfypilot-sheet" class="comfypilot-sheet">未建档</div>
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">画面状态（当前角色） <button id="comfypilot-restate" class="menu_button" style="float:right">重置</button></div>
      <div id="comfypilot-state" class="comfypilot-sheet">还没有状态，下一张图会自己建立。</div>
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">衣橱（当前角色） <button id="comfypilot-wardrobe-clear" class="menu_button" style="float:right">清空</button></div>
      <div id="comfypilot-wardrobe" class="comfypilot-wardrobe">还没有记录。出图后会自动收集当前外装。</div>
    </div>

    <div class="comfypilot-section">
      <div class="comfypilot-label">日志</div>
      <pre id="comfypilot-log" class="comfypilot-log"></pre>
    </div>
    </div>
  </div>`;

  $('#extensions_settings2').append(html);

  $('#comfypilot-url').val(S.baseUrl);
  $('#comfypilot-transport').val(S.transport);
  $('#comfypilot-enabled').prop('checked', S.enabled);
  $('#comfypilot-auto').prop('checked', S.auto);
  $('#comfypilot-lockseed').prop('checked', S.lockSeed);
  $('#comfypilot-aspect').val(S.aspect);
  $('#comfypilot-stage').val(S.stage);
  $('#comfypilot-extra').val(S.extraDirective);

  $('#comfypilot-apimode').val(S.apiMode);
  $('#comfypilot-apiurl').val(S.api.baseUrl);
  $('#comfypilot-apikey').val(S.api.key);
  $('#comfypilot-apimodel').val(S.api.model);
  $('#comfypilot-apitransport').val(S.api.transport);
  $('#comfypilot-apicustom').toggle(S.apiMode === 'custom');

  $('#comfypilot-apimode').on('change', function () {
    S.apiMode = this.value;
    $('#comfypilot-apicustom').toggle(S.apiMode === 'custom');
    save();
  });
  $('#comfypilot-apiurl').on('change', function () { S.api.baseUrl = this.value.trim(); save(); });
  $('#comfypilot-apikey').on('change', function () { S.api.key = this.value.trim(); save(); });
  $('#comfypilot-apimodel').on('change', function () { S.api.model = this.value.trim(); save(); });
  $('#comfypilot-apitransport').on('change', function () { S.api.transport = this.value; save(); });

  $('#comfypilot-apitest').on('click', async () => {
    const el = $('#comfypilot-apistatus');
    el.removeClass('comfypilot-error').text('测试中…');
    try {
      if (S.apiMode !== 'custom') {
        const t0 = Date.now();
        // 不能直接 generateRaw + 8 token：推理模型会把预算全花在思考上，
        // 正文为空，于是明明能用却报失败。走插件自己的 llm()，预算才够。
        const r = await llm([{ role: 'user', content: '只回四个字母：OK' }], 8);
        el.text(`主 API 可用 · ${Date.now() - t0}ms · 回：${String(r).trim().slice(0, 20)}`);
      } else {
        const r = await pingApi({
          baseUrl: S.api.baseUrl,
          apiKey: S.api.key,
          model: S.api.model,
          transport: S.api.transport,
        });
        el.text(`可用 · ${r.ms}ms · ${r.model || '(未回报模型名)'} · 回：${r.reply}`);
      }
    } catch (e) {
      el.addClass('comfypilot-error').text(e.message.split('\n')[0]);
      log('API 测试失败：' + e.message, 'error');
    }
  });

  $('#comfypilot-url').on('change', function () { S.baseUrl = this.value.trim(); save(); });
  $('#comfypilot-transport').on('change', function () { S.transport = this.value; save(); });
  $('#comfypilot-enabled').on('change', function () { S.enabled = this.checked; save(); });
  $('#comfypilot-auto').on('change', function () { S.auto = this.checked; save(); });
  $('#comfypilot-lockseed').on('change', function () { S.lockSeed = this.checked; save(); });
  $('#comfypilot-aspect').on('change', function () { S.aspect = this.value; save(); });
  $('#comfypilot-stage').on('change', function () { S.stage = this.value; save(); });
  $('#comfypilot-extra').on('change', function () { S.extraDirective = this.value; save(); });

  $('#comfypilot-scan').on('click', async () => {
    try {
      setStatus('扫描中…');
      const info = await scan();
      setStatus(`已连接 ${info.device} · ${info.vram} · ${info.transport}`);
      toast('扫描完成', 'success');
    } catch (e) {
      setStatus(e.message.split('\n')[0], true);
      log(e.message, 'error');
      toast(e.message, 'error');
    }
  });

  $('#comfypilot-now').on('click', async () => {
    const mesId = (ctx.chat?.length || 1) - 1;
    try {
      await generate(mesId);
      toast('出图完成', 'success');
    } catch {
      /* 已在 generate 里提示 */
    }
  });

  $('#comfypilot-resheet').on('click', async () => {
    try {
      const sheet = await ensureSheet(true);
      renderSheet(sheet);
      toast('已重新建档', 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  });

  $('#comfypilot-restate').on('click', () => {
    stateStore().byMes = {};
    globalWardrobe().pinned = '';
    save();
    renderStatePanel();
    renderWardrobePanel();
    toast('当前角色的画面状态已重置，下一张图会从空开始', 'success');
  });

  $('#comfypilot-wardrobe-clear').on('click', () => {
    S.wardrobes[activeName()] = makeWardrobe();
    save();
    renderWardrobePanel();
    toast('当前角色的衣橱已清空', 'success');
  });

  $('#comfypilot-wardrobe').on('click', '.comfypilot-wardrobe-pin', function () {
    const id = decodeURIComponent(this.dataset.key || '');
    const w = globalWardrobe();
    if (!id || !w.outfits?.[id]) return;
    w.pinned = w.pinned === id ? '' : id;
    save();
    renderWardrobePanel();
    renderStatePanel();
    toast(w.pinned ? `已固定外装：${w.outfits[id].desc}` : '已取消固定外装', 'success');
  });

  $('#comfypilot-charbar').on('click', '.comfypilot-char', function () {
    setActiveName(decodeURIComponent(this.dataset.name || ''));
  });

  renderWorkflowSelect();
  renderProfile();
  const el = document.getElementById('comfypilot-log');
  if (el) el.textContent = S.logs.slice(-60).map((l) => l.line).join('\n');
  renderCharacterBar();
  renderSheet(S.sheets[activeName()] || null);
  renderStatePanel();
  renderWardrobePanel();
}

function renderSheet(sheet) {
  const box = document.getElementById('comfypilot-sheet');
  if (box) box.textContent = sheetSummary(sheet);
}

function renderCharacterBar() {
  const box = document.getElementById('comfypilot-charbar');
  if (!box) return;
  const active = activeName();
  const names = chatCharacterNames();
  box.innerHTML = names
    .map(
      (n) =>
        `<button class="menu_button comfypilot-char${n === active ? ' active' : ''}" data-name="${encodeURIComponent(n)}">${escapeHtml(n)}</button>`,
    )
    .join('');
}

function renderStatePanel() {
  const box = document.getElementById('comfypilot-state');
  if (!box) return;
  const s = latestState();
  const pin = pinnedOutfit(globalWardrobe());
  const rows = [];
  if (pin?.desc) {
    rows.push(`<div class="comfypilot-row"><b>固定外装</b>：${escapeHtml(pin.desc)}</div>`);
  }
  for (const k of STATE_FIELDS) {
    if (k === 'outfit' && pin?.desc) continue;
    if (s[k]) rows.push(`<div class="comfypilot-row"><b>${STATE_LABELS[k] || k}</b>：${escapeHtml(s[k])}</div>`);
  }
  box.innerHTML = rows.length ? rows.join('') : '还没有状态，下一张图会自己建立。';
}

function renderWardrobePanel() {
  const box = document.getElementById('comfypilot-wardrobe');
  if (!box) return;
  const w = globalWardrobe();
  const list = Object.values(w.outfits || {})
    .sort((a, b) => (b.lastMes - a.lastMes) || (b.count - a.count))
    .slice(0, 12);
  if (!list.length) {
    box.innerHTML = '还没有记录。出图后会自动收集当前外装。';
    return;
  }
  box.innerHTML = list
    .map((o) => {
      const pinned = w.pinned === o.id;
      return `<div class="comfypilot-wardrobe-item${pinned ? ' pinned' : ''}">
        <span class="comfypilot-wardrobe-desc">${escapeHtml(o.desc)}</span>
        <span class="comfypilot-wardrobe-meta">第${o.firstMes}楼 · ${o.count}次</span>
        <button class="menu_button comfypilot-wardrobe-pin" data-key="${encodeURIComponent(o.id)}">${pinned ? '已固定' : '设为当前'}</button>
      </div>`;
    })
    .join('');
}

/* ────────────────────────── 启动 ────────────────────────── */

jQuery(async () => {
  buildPanel();
  const { eventSource, eventTypes } = ctx;
  eventSource.on(eventTypes.MESSAGE_RECEIVED, (mesId) => {
    onMessageReceived(mesId);
  });
  // 楼层每次重新渲染（刷新、切聊天、编辑消息）都可能把图弄丢，挂回去
  eventSource.on(eventTypes.MESSAGE_RENDERED, (mesId) => {
    const meta = ctx.chat?.[mesId]?.extra?.comfypilot;
    if (meta?.url) insertImage(mesId, meta.url, meta);
  });
  // 正文变了：swipe 到另一条回复、编辑、重新生成
  eventSource.on(eventTypes.MESSAGE_SWIPED, (mesId) => onMessageMutated(mesId));
  eventSource.on(eventTypes.MESSAGE_EDITED, (mesId) => onMessageMutated(mesId));
  eventSource.on(eventTypes.MESSAGE_DELETED, () => pruneStates());
  eventSource.on(eventTypes.CHAT_CHANGED, () => {
    const key = chatKey();
    S.states[key] ??= {};
    migrateChatStore(S.states[key]);
    if (!chatCharacterNames().includes(activeName())) {
      S.states[key].active = defaultCharacterName();
    }
    renderCharacterBar();
    renderSheet(S.sheets[activeName()] || null);
    renderStatePanel();
    renderWardrobePanel();
    // 聊天刚加载时楼层还在渲染，等一拍再补图
    setTimeout(restoreImages, 800);
  });
  log('扩展已加载');
  if (S.enabled && S.workflow) {
    // 后台静默连一次，让面板有数据。机器忙时第一次可能超时，自动重试两次。
    const tryScan = (attempt = 1) => {
      scan().catch((e) => {
        if (attempt < 3) {
          log(`连接没成功（第 ${attempt} 次），稍后自动重试`, 'warn');
          setTimeout(() => tryScan(attempt + 1), 2000 * attempt);
        } else {
          log('自动连接失败：' + e.message.split('\n')[0] + '（可以点面板里的「连接并扫描」）', 'warn');
        }
      });
    };
    tryScan();
  }
  watchImages();
  setTimeout(restoreImages, 1200);
});

export { generate, scan, ensureSheet };
