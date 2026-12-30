// 古董局中局 Supabase Edge Function `game`（單檔，Dashboard 貼上或 CLI 部署都得）
// 第一部分：遊戲邏輯（同 Muse 定版 server/src/game.ts 一模一樣）
// 第二部分：Supabase 後台層（Postgres + Storage + Realtime Broadcast）

// Authoritative game logic for 古董局中局 multiplayer rooms.
// Pure state transitions + per-player view sanitization. Secrets (roles,
// unrevealed truth, attacks, inversion, fail rounds, unrevealed votes,
// notes, tokens) live only in RoomState and are filtered out by viewFor().

export const ZODIAC = ["鼠", "牛", "虎", "兔", "龍", "蛇", "馬", "羊", "猴", "雞", "狗", "豬"];

export type RoleId = "xu" | "fang" | "kana" | "yanyan" | "ji" | "lao" | "yao" | "zheng";
export type Faction = "good" | "bad";
export type Phase =
  | "lobby" | "roundIntro" | "appraise" | "discussion"
  | "vote" | "voteResult" | "judge" | "final";
export type TurnStep = "choose" | "result" | "ability" | "pass";

export const ROLE_FACTION: Record<RoleId, Faction> = {
  xu: "good", fang: "good", kana: "good", yanyan: "good", ji: "good",
  lao: "bad", yao: "bad", zheng: "bad",
};
export const ROLE_NAME: Record<RoleId, string> = {
  xu: "許願", fang: "方震", kana: "木戶加奈", yanyan: "黃煙煙", ji: "姬雲浮",
  lao: "老朝奉", yao: "藥不然", zheng: "鄭國渠",
};

export interface Notes {
  playerMarks: Record<string, string>; // playerIdx -> good|bad|unknown|RoleId
  headMarks: Record<string, string>; // zodiac -> genuine|fake|unknown
  speech: Record<string, { text: string; verdict: string }>; // `${round}-${playerIdx}`
}

export interface PlayerState {
  name: string;
  tokenHash: string;
  pinHash: string | null;
  pinFails: number;
  pinLockedUntil: number;
  viewerKey: string | null;
  isHost: boolean;
  isBot?: boolean;
  botAvatar?: number; // 獸首圖 index，做電腦玩家頭像
  avatarKey?: string | null; // 玩家自訂頭像 blob key（只喺呢間房顯示）
  role: RoleId | null;
  chips: number;
  results: string[]; // private appraisal history
  notes: Notes;
}

export interface Head { zodiac: number; genuine: boolean; round: number }
export interface RoundResult { round: number; tally: Record<number, number>; preserved: [number, number] }
export interface LogEntry { round: number; player: number; heads: number[] | null; kind: "heads" | "faction" | "skipped" }
export const SPEECH_SECONDS = 60;

/** 發言計時（全場同步）：pos 係 speakingOrder 入面第幾位；
 *  running 時以 endsAt（server epoch ms）為準，暫停時以 remainingMs 為準。
 *  夠鐘唔自動跳位，remaining 變負數即超時，由 Host 決定幾時下一位。 */
export interface SpeechTimer {
  pos: number;
  endsAt: number | null;
  remainingMs: number;
  running: boolean;
  finished: boolean;
}

/** Recap 用嘅歷史記錄：邊個查過乜（連顯示結果有冇俾調換）、用過咩技能、每輪點投。 */
export interface AppraisalRecord {
  round: number;
  player: number;
  heads: { zodiac: number; shown: boolean | null; inverted: boolean }[];
  factionTarget: number | null;
}
export interface AbilityRecord {
  round: number;
  player: number;
  kind: "invert" | "attack" | "hide";
  target: number | null; // attack: 玩家 idx；hide: 獸首 zodiac；invert: null
}
export interface VoteRecord {
  round: number;
  player: number;
  alloc: Record<number, number>;
}

export interface SpeechEntry {
  round: number;
  player: number;
  text: string | null;
  audioKey: string | null;
  duration: number | null;
}

export interface RoomState {
  v: 2;
  code: string;
  phase: Phase;
  publicLog: boolean;
  /** 線上局 true（發言自動開咪）；現場局 false（無語音 UI、唔錄音）。舊房冇呢欄 = true。 */
  voiceEnabled?: boolean;
  players: PlayerState[];
  round: number;
  heads: Head[];
  firstPlayer: number;
  acted: number[];
  current: number;
  turnStep: TurnStep;
  resultLines: { text: string; stamp?: string }[];
  inverted: boolean;
  hiddenHeads: number[];
  attacks: { target: number; dueRound: number }[];
  jiDisabled: boolean;
  failRound: Record<number, number>;
  lastActor: number;
  votes: Record<number, Record<number, number>>;
  roundResults: RoundResult[];
  guesses: Record<number, number | null>;
  appraisalLog: LogEntry[];
  appraisalHistory?: AppraisalRecord[];
  abilityLog?: AbilityRecord[];
  voteHistory?: VoteRecord[];
  speech: SpeechEntry[];
  speechTimer: SpeechTimer;
  perfectWin: boolean;
}

export class GameError extends Error {}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = a[i] as T;
    a[i] = a[j] as T;
    a[j] = tmp;
  }
  return a;
}

export function emptyNotes(): Notes {
  return { playerMarks: {}, headMarks: {}, speech: {} };
}

function idleTimer(): SpeechTimer {
  return { pos: 0, endsAt: null, remainingMs: SPEECH_SECONDS * 1000, running: false, finished: false };
}

/** 舊房間 JSON 冇 speechTimer 欄位，讀入時補返（暫停狀態，Host 撳繼續先行）。 */
function ensureTimer(s: RoomState): SpeechTimer {
  if (!s.speechTimer) s.speechTimer = idleTimer();
  return s.speechTimer;
}

function speakingOrderOf(s: RoomState): number[] {
  return Array.from(
    { length: s.players.length },
    (_, k) => (s.lastActor + 1 + k) % s.players.length,
  );
}

function startSpeechTimer(s: RoomState) {
  s.speechTimer = {
    pos: 0,
    endsAt: Date.now() + SPEECH_SECONDS * 1000,
    remainingMs: SPEECH_SECONDS * 1000,
    running: true,
    finished: false,
  };
}

export function newRoom(code: string, host: PlayerState, voiceEnabled = true): RoomState {
  return {
    v: 2, code, phase: "lobby", publicLog: false, voiceEnabled, players: [host],
    round: 1, heads: [], firstPlayer: 0, acted: [], current: 0,
    turnStep: "choose", resultLines: [], inverted: false, hiddenHeads: [],
    attacks: [], jiDisabled: false, failRound: {}, lastActor: 0,
    votes: {}, roundResults: [], guesses: {}, appraisalLog: [],
    appraisalHistory: [], abilityLog: [], voteHistory: [], speech: [],
    speechTimer: idleTimer(), perfectWin: false,
  };
}

function rolesFor(count: number): RoleId[] {
  const base: RoleId[] = ["xu", "fang", "kana", "yanyan", "lao", "yao"];
  if (count >= 7) base.push("zheng");
  if (count >= 8) base.push("ji");
  return base;
}

function roundHeads(s: RoomState, round: number): Head[] {
  return s.heads.filter((h) => h.round === round).sort((a, b) => a.zodiac - b.zodiac);
}
function headOf(s: RoomState, zodiac: number): Head {
  return s.heads.find((h) => h.zodiac === zodiac) as Head;
}
function requireHost(s: RoomState, idx: number) {
  if (!s.players[idx]?.isHost) throw new GameError("只有 Host 先可以做呢個操作");
}
function requirePhase(s: RoomState, ...phases: Phase[]) {
  if (!phases.includes(s.phase)) throw new GameError("而家唔係呢個階段");
}

// ── Lobby ──

export function addPlayer(s: RoomState, player: PlayerState) {
  requirePhase(s, "lobby");
  if (s.players.length >= 8) throw new GameError("房間已滿（最多 8 人）");
  if (s.players.some((p) => p.name === player.name)) throw new GameError("呢個名已經有人用");
  s.players.push(player);
}

export function removePlayer(s: RoomState, hostIdx: number, target: number) {
  requireHost(s, hostIdx);
  requirePhase(s, "lobby");
  if (target === hostIdx) throw new GameError("Host 唔可以移除自己");
  if (!s.players[target]) throw new GameError("搵唔到呢位玩家");
  s.players.splice(target, 1);
}

export function movePlayer(s: RoomState, hostIdx: number, target: number, dir: number) {
  requireHost(s, hostIdx);
  requirePhase(s, "lobby");
  const to = target + dir;
  if (!s.players[target] || to < 0 || to >= s.players.length) return;
  const tmp = s.players[target] as PlayerState;
  s.players[target] = s.players[to] as PlayerState;
  s.players[to] = tmp;
}

export function setPublicLog(s: RoomState, hostIdx: number, on: boolean) {
  requireHost(s, hostIdx);
  requirePhase(s, "lobby");
  s.publicLog = on;
}

export function startGame(s: RoomState, hostIdx: number) {
  requireHost(s, hostIdx);
  requirePhase(s, "lobby");
  const n = s.players.length;
  if (n < 6 || n > 8) throw new GameError("要 6–8 人先可以開始");
  const roles = shuffle(rolesFor(n));
  s.players.forEach((p, i) => {
    p.role = roles[i] as RoleId;
    p.chips = 0;
    p.results = [];
    p.notes = emptyNotes();
  });
  const order = shuffle(ZODIAC.map((_, i) => i));
  const genuine = shuffle(order.slice(0, 6));
  const fake = shuffle(order.slice(6));
  s.heads = [];
  for (let r = 0; r < 3; r++) {
    for (const z of [genuine[r * 2], genuine[r * 2 + 1]]) {
      s.heads.push({ zodiac: z as number, genuine: true, round: r + 1 });
    }
    for (const z of [fake[r * 2], fake[r * 2 + 1]]) {
      s.heads.push({ zodiac: z as number, genuine: false, round: r + 1 });
    }
  }
  s.failRound = {};
  s.players.forEach((p, i) => {
    if (p.role === "kana" || p.role === "yanyan") {
      s.failRound[i] = 1 + Math.floor(Math.random() * 3);
    }
  });
  s.roundResults = [];
  s.appraisalLog = [];
  s.appraisalHistory = [];
  s.abilityLog = [];
  s.voteHistory = [];
  s.speech = [];
  s.attacks = [];
  s.jiDisabled = false;
  s.perfectWin = false;
  s.guesses = {};
  beginRound(s, 1, Math.floor(Math.random() * n));
}

function beginRound(s: RoomState, round: number, firstPlayer: number) {
  s.phase = "roundIntro";
  s.round = round;
  s.firstPlayer = firstPlayer;
  s.current = firstPlayer;
  s.acted = [];
  s.inverted = false;
  s.hiddenHeads = [];
  s.votes = {};
  s.turnStep = "choose";
  s.resultLines = [];
  s.speechTimer = idleTimer();
  s.players.forEach((p) => { p.chips += 2; });
}

// ── Appraisal ──

function blockedInfo(s: RoomState, idx: number): { blocked: boolean; jiBlocked: boolean; fail: boolean } {
  const player = s.players[idx] as PlayerState;
  const attackDue = s.attacks.some((a) => a.target === idx && a.dueRound === s.round);
  const jiBlocked = player.role === "ji" && s.jiDisabled;
  return { blocked: attackDue || jiBlocked, jiBlocked, fail: s.failRound[idx] === s.round };
}

function requireCurrent(s: RoomState, idx: number, step: TurnStep) {
  requirePhase(s, "appraise");
  if (s.current !== idx) throw new GameError("未輪到你行動");
  if (s.turnStep !== step) throw new GameError("步驟唔啱，請重新整理");
}

export function appraise(s: RoomState, idx: number, heads: number[], targetPlayer: number | null) {
  requireCurrent(s, idx, "choose");
  const player = s.players[idx] as PlayerState;
  const role = player.role as RoleId;
  const { blocked, fail } = blockedInfo(s, idx);
  if (blocked) throw new GameError("你今輪被封鎖，唔可以鑑定");
  const lines: { text: string; stamp?: string }[] = [];
  if (role === "fang") {
    if (targetPlayer === null || targetPlayer === idx || !s.players[targetPlayer]) {
      throw new GameError("揀一位玩家查驗");
    }
    const target = s.players[targetPlayer] as PlayerState;
    const f = ROLE_FACTION[target.role as RoleId];
    const label = f === "good" ? "許願陣營" : "老朝奉陣營";
    lines.push({ text: `${target.name} 屬於${label}` });
    player.results.push(`第${s.round}輪：查 ${target.name} — ${label}`);
    s.appraisalLog.push({ round: s.round, player: idx, heads: null, kind: "faction" });
    (s.appraisalHistory ??= []).push({ round: s.round, player: idx, heads: [], factionTarget: targetPlayer });
  } else {
    const need = role === "xu" ? 2 : 1;
    const valid = roundHeads(s, s.round).map((h) => h.zodiac);
    if (heads.length !== need || new Set(heads).size !== need || heads.some((z) => !valid.includes(z))) {
      throw new GameError(`要揀 ${need} 件今輪獸首`);
    }
    const record: AppraisalRecord = { round: s.round, player: idx, heads: [], factionTarget: null };
    for (const z of heads) {
      if (fail || s.hiddenHeads.includes(z)) {
        lines.push({ text: `${ZODIAC[z]}首`, stamp: "冇結果" });
        player.results.push(`第${s.round}輪：${ZODIAC[z]}首 — 冇結果`);
        record.heads.push({ zodiac: z, shown: null, inverted: false });
      } else {
        const flip = s.inverted && ROLE_FACTION[role] === "good" && role !== "ji";
        const shown = headOf(s, z).genuine !== flip;
        lines.push({ text: `${ZODIAC[z]}首`, stamp: shown ? "真" : "贗" });
        player.results.push(`第${s.round}輪：${ZODIAC[z]}首 — ${shown ? "真" : "贗"}`);
        record.heads.push({ zodiac: z, shown, inverted: flip });
      }
    }
    s.appraisalLog.push({ round: s.round, player: idx, heads: [...heads], kind: "heads" });
    (s.appraisalHistory ??= []).push(record);
  }
  s.resultLines = lines;
  s.turnStep = "result";
}

export function acknowledgeBlocked(s: RoomState, idx: number) {
  requireCurrent(s, idx, "choose");
  if (!blockedInfo(s, idx).blocked) throw new GameError("你冇被封鎖");
  s.appraisalLog.push({ round: s.round, player: idx, heads: null, kind: "skipped" });
  s.turnStep = "pass";
}

export function continueTurn(s: RoomState, idx: number) {
  requireCurrent(s, idx, "result");
  const role = (s.players[idx] as PlayerState).role;
  s.turnStep = role === "lao" || role === "yao" || role === "zheng" ? "ability" : "pass";
  s.resultLines = [];
}

export function useAbility(s: RoomState, idx: number, use: boolean, target: number | null) {
  requireCurrent(s, idx, "ability");
  const player = s.players[idx] as PlayerState;
  if (use) {
    if (player.role === "lao") {
      s.inverted = true;
      (s.abilityLog ??= []).push({ round: s.round, player: idx, kind: "invert", target: null });
    } else if (player.role === "yao") {
      if (target === null || target === idx || !s.players[target]) throw new GameError("揀一位玩家偷襲");
      const dueRound = s.acted.includes(target) ? s.round + 1 : s.round;
      const add = (t: number) => {
        if (!s.attacks.some((a) => a.target === t && a.dueRound === dueRound)) {
          s.attacks.push({ target: t, dueRound });
        }
      };
      add(target);
      const targetPlayer = s.players[target] as PlayerState;
      if (targetPlayer.role === "fang") {
        const xuIdx = s.players.findIndex((p) => p.role === "xu");
        if (xuIdx >= 0) add(xuIdx);
      }
      if (targetPlayer.role === "ji") s.jiDisabled = true;
      (s.abilityLog ??= []).push({ round: s.round, player: idx, kind: "attack", target });
    } else if (player.role === "zheng") {
      const valid = roundHeads(s, s.round).map((h) => h.zodiac);
      if (target === null || !valid.includes(target)) throw new GameError("揀一件今輪獸首隱藏");
      if (!s.hiddenHeads.includes(target)) s.hiddenHeads.push(target);
      (s.abilityLog ??= []).push({ round: s.round, player: idx, kind: "hide", target });
    } else {
      throw new GameError("你嘅角色冇呢個技能");
    }
  }
  s.turnStep = "pass";
}

function finishAppraisalTurn(s: RoomState, next: number | null) {
  s.acted.push(s.current);
  s.resultLines = [];
  if (next === null) {
    s.lastActor = s.current;
    s.phase = "discussion";
    startSpeechTimer(s);
  } else {
    s.current = next;
    s.turnStep = "choose";
  }
}

export function passTurn(s: RoomState, idx: number, next: number | null) {
  requireCurrent(s, idx, "pass");
  const unacted = s.players.map((_, i) => i).filter((i) => i !== idx && !s.acted.includes(i));
  if (unacted.length === 0) {
    finishAppraisalTurn(s, null);
    return;
  }
  if (next === null || !unacted.includes(next)) throw new GameError("揀下一位未行動嘅玩家");
  finishAppraisalTurn(s, next);
}

// ── Host advance / skip ──

export function advance(s: RoomState, hostIdx: number) {
  requireHost(s, hostIdx);
  if (s.phase === "roundIntro") {
    s.phase = "appraise";
    s.current = s.firstPlayer;
    s.turnStep = "choose";
  } else if (s.phase === "discussion") {
    s.phase = "vote";
    s.votes = {};
    s.speechTimer = idleTimer();
  } else if (s.phase === "voteResult") {
    if (s.round < 3) {
      beginRound(s, s.round + 1, s.lastActor);
    } else {
      const preservedGenuine = s.roundResults.reduce(
        (sum, r) => sum + r.preserved.filter((z) => headOf(s, z).genuine).length, 0,
      );
      if (preservedGenuine === 6) {
        s.perfectWin = true;
        s.phase = "final";
      } else {
        s.phase = "judge";
        s.guesses = {};
      }
    }
  } else {
    throw new GameError("呢個階段唔可以由 Host 推進");
  }
}

export function hostSkip(s: RoomState, hostIdx: number, target: number | null) {
  requireHost(s, hostIdx);
  if (s.phase === "appraise") {
    const unacted = s.players.map((_, i) => i).filter((i) => i !== s.current && !s.acted.includes(i));
    s.appraisalLog.push({ round: s.round, player: s.current, heads: null, kind: "skipped" });
    finishAppraisalTurn(s, unacted[0] ?? null);
  } else if (s.phase === "vote") {
    if (target === null || !s.players[target] || s.votes[target]) throw new GameError("揀一位未投票嘅玩家跳過");
    s.votes[target] = {};
    maybeFinishVote(s);
  } else if (s.phase === "judge") {
    if (target === null || !s.players[target] || target in s.guesses) throw new GameError("揀一位未指認嘅玩家跳過");
    s.guesses[target] = null;
    maybeFinishJudge(s);
  } else {
    throw new GameError("呢個階段唔可以跳過");
  }
}

// ── Vote / judge ──

export function castVote(s: RoomState, idx: number, alloc: Record<number, number>) {
  requirePhase(s, "vote");
  if (s.votes[idx]) throw new GameError("你已經投咗票");
  const player = s.players[idx] as PlayerState;
  const valid = roundHeads(s, s.round).map((h) => h.zodiac);
  let used = 0;
  for (const [z, c] of Object.entries(alloc)) {
    if (!valid.includes(Number(z)) || !Number.isInteger(c) || c < 0) throw new GameError("投票分配唔正確");
    used += c;
  }
  if (used > player.chips) throw new GameError("籌碼唔夠");
  player.chips -= used;
  s.votes[idx] = alloc;
  maybeFinishVote(s);
}

function maybeFinishVote(s: RoomState) {
  if (Object.keys(s.votes).length < s.players.length) return;
  const heads = roundHeads(s, s.round);
  const tally: Record<number, number> = {};
  for (const h of heads) tally[h.zodiac] = 0;
  for (const v of Object.values(s.votes)) {
    for (const [z, c] of Object.entries(v)) tally[Number(z)] = (tally[Number(z)] ?? 0) + c;
  }
  const ranked = [...heads].sort(
    (a, b) => (tally[b.zodiac] ?? 0) - (tally[a.zodiac] ?? 0) || a.zodiac - b.zodiac,
  );
  for (const [playerIdx, alloc] of Object.entries(s.votes)) {
    (s.voteHistory ??= []).push({ round: s.round, player: Number(playerIdx), alloc: { ...alloc } });
  }
  s.roundResults.push({
    round: s.round,
    tally,
    preserved: [(ranked[0] as Head).zodiac, (ranked[1] as Head).zodiac],
  });
  s.phase = "voteResult";
}

export function judgeGuess(s: RoomState, idx: number, target: number) {
  requirePhase(s, "judge");
  if (idx in s.guesses) throw new GameError("你已經指認咗");
  if (target === idx || !s.players[target]) throw new GameError("揀一位其他玩家指認");
  s.guesses[idx] = target;
  maybeFinishJudge(s);
}

function maybeFinishJudge(s: RoomState) {
  if (Object.keys(s.guesses).length >= s.players.length) s.phase = "final";
}

// ── Speech (discussion phase only; public statements) ──

function speechEntry(s: RoomState, idx: number): SpeechEntry {
  let entry = s.speech.find((e) => e.round === s.round && e.player === idx);
  if (!entry) {
    entry = { round: s.round, player: idx, text: null, audioKey: null, duration: null };
    s.speech.push(entry);
  }
  return entry;
}

export function postSpeechText(s: RoomState, idx: number, text: string) {
  requirePhase(s, "discussion");
  speechEntry(s, idx).text = text.trim() ? text.trim() : null;
}

/** Returns the previous blob key (to delete) or null. */
export function setSpeechAudio(s: RoomState, idx: number, audioKey: string, duration: number): string | null {
  requirePhase(s, "discussion");
  const entry = speechEntry(s, idx);
  const old = entry.audioKey;
  entry.audioKey = audioKey;
  entry.duration = duration;
  return old;
}

export function clearSpeechAudio(s: RoomState, idx: number): string | null {
  requirePhase(s, "discussion");
  const entry = s.speech.find((e) => e.round === s.round && e.player === idx);
  if (!entry) return null;
  const old = entry.audioKey;
  entry.audioKey = null;
  entry.duration = null;
  return old;
}

export type SpeechTimerOp = "next" | "pause" | "resume" | "reset";

/** Host 控制發言計時：下一位（提早跳）／暫停／繼續／重置呢位 60 秒。
 *  全部人講完後 finished，重置會由第一位重新開始。 */
export function speechTimerControl(s: RoomState, hostIdx: number, op: SpeechTimerOp) {
  requireHost(s, hostIdx);
  requirePhase(s, "discussion");
  const t = ensureTimer(s);
  const now = Date.now();
  if (op === "next") {
    if (t.finished) throw new GameError("全部人已經講完");
    if (t.pos >= s.players.length - 1) {
      t.finished = true;
      t.running = false;
      t.endsAt = null;
      t.remainingMs = 0;
    } else {
      t.pos += 1;
      t.remainingMs = SPEECH_SECONDS * 1000;
      t.endsAt = now + SPEECH_SECONDS * 1000;
      t.running = true;
    }
  } else if (op === "pause") {
    if (!t.running || t.endsAt === null) throw new GameError("計時冇行緊");
    t.remainingMs = Math.max(0, t.endsAt - now);
    t.endsAt = null;
    t.running = false;
  } else if (op === "resume") {
    if (t.finished) throw new GameError("全部人已經講完");
    if (t.running) throw new GameError("計時行緊");
    t.endsAt = now + t.remainingMs;
    t.running = true;
  } else {
    // reset
    if (t.finished) {
      startSpeechTimer(s);
    } else {
      t.remainingMs = SPEECH_SECONDS * 1000;
      t.endsAt = t.running ? now + SPEECH_SECONDS * 1000 : null;
    }
  }
}

export function saveNotes(s: RoomState, idx: number, notes: Notes) {
  (s.players[idx] as PlayerState).notes = notes;
}

/** 設定玩家自訂頭像，回傳舊 blob key 等 caller 刪除。 */
export function setAvatar(s: RoomState, idx: number, key: string): string | null {
  const p = s.players[idx] as PlayerState;
  const old = p.avatarKey ?? null;
  p.avatarKey = key;
  return old;
}

export function clearAvatar(s: RoomState, idx: number): string | null {
  const p = s.players[idx] as PlayerState;
  const old = p.avatarKey ?? null;
  p.avatarKey = null;
  return old;
}

export function rematch(s: RoomState, hostIdx: number) {
  requireHost(s, hostIdx);
  requirePhase(s, "final", "voteResult", "judge", "discussion", "vote", "appraise", "roundIntro");
  s.phase = "lobby";
  s.heads = [];
  s.round = 1;
  s.acted = [];
  s.votes = {};
  s.guesses = {};
  s.roundResults = [];
  s.appraisalLog = [];
  s.appraisalHistory = [];
  s.abilityLog = [];
  s.voteHistory = [];
  s.speech = [];
  s.speechTimer = idleTimer();
  s.attacks = [];
  s.resultLines = [];
  s.perfectWin = false;
  s.players.forEach((p) => {
    p.role = null;
    p.chips = 0;
    p.results = [];
    p.notes = emptyNotes();
  });
}

// ── 電腦玩家（單人測試）：Host 大堂加入，行動由 Host 部機逐歩驅動 ──
// 單人測試模式已停用（2026-12-30 定版）：addBots 拒絕、botStep no-op。
// 想重開測試就將呢度同 client/src/App.tsx 嘅 SOLO_TEST_MODE 一齊改返 true。
export const SOLO_TEST_MODE = false;
// 電腦只用自己知嘅情報（自己鑑定結果、公開發言）做決定，唔偷睇真相；
// 壞人會講大話、推贗。冇電腦嘅真人局完全唔受影響。

const BOT_POOL: { name: string; avatar: number }[] = [
  { name: "阿珍", avatar: 4 }, { name: "阿強", avatar: 1 },
  { name: "阿May", avatar: 6 }, { name: "阿輝", avatar: 8 },
  { name: "阿玲", avatar: 3 }, { name: "阿杰", avatar: 10 },
  { name: "阿萍", avatar: 7 }, { name: "阿豪", avatar: 0 },
];

export function addBots(s: RoomState, hostIdx: number, count: number) {
  if (!SOLO_TEST_MODE) throw new GameError("單人測試模式已停用");
  requireHost(s, hostIdx);
  requirePhase(s, "lobby");
  const room = Math.min(count, 8 - s.players.length);
  if (room <= 0) throw new GameError("房間已滿（最多 8 人）");
  const used = new Set(s.players.map((p) => p.name));
  const pool = shuffle(BOT_POOL.filter((b) => !used.has(b.name)));
  for (let i = 0; i < room; i++) {
    const bot = pool[i] ?? { name: `電腦${s.players.length + 1}`, avatar: s.players.length % 12 };
    s.players.push({
      name: bot.name,
      // 隨機 token hash，冇人知原文，冒認唔到電腦個位
      tokenHash: `bot:${crypto.randomUUID()}`,
      pinHash: null, pinFails: 0, pinLockedUntil: 0,
      viewerKey: null, isHost: false, isBot: true, botAvatar: bot.avatar,
      role: null, chips: 0, results: [], notes: emptyNotes(),
    });
  }
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)] as T;
}
function chance(p: number): boolean {
  return Math.random() < p;
}

/** 電腦今輪自己查到嘅結果（佢以為嘅真相，可能俾調換呃咗）。 */
function botKnowledge(s: RoomState, idx: number): Map<number, boolean | null> {
  const map = new Map<number, boolean | null>();
  for (const rec of s.appraisalHistory ?? []) {
    if (rec.player === idx && rec.round === s.round) {
      for (const h of rec.heads) map.set(h.zodiac, h.shown);
    }
  }
  return map;
}

/** 由公開發言抽其他人嘅宣稱（邊件似真／似贗）。 */
function speechClaims(s: RoomState, exclude: number): Map<number, boolean> {
  const claims = new Map<number, boolean>();
  for (const e of s.speech) {
    if (e.round !== s.round || e.player === exclude || !e.text) continue;
    const m = e.text.match(/([鼠牛虎兔龍蛇馬羊猴雞狗豬])首[^。]*?(真品|贋品|贗|真)/);
    if (m) claims.set(ZODIAC.indexOf(m[1] as string), (m[2] as string).startsWith("真"));
  }
  return claims;
}

function botAppraiseTurn(s: RoomState, idx: number) {
  const player = s.players[idx] as PlayerState;
  const role = player.role as RoleId;
  if (blockedInfo(s, idx).blocked) {
    acknowledgeBlocked(s, idx);
  } else if (role === "fang") {
    const checked = new Set(
      (s.appraisalHistory ?? []).filter((r) => r.player === idx).map((r) => r.factionTarget),
    );
    const candidates = s.players.map((_, i) => i).filter((i) => i !== idx && !checked.has(i));
    appraise(s, idx, [], pick(candidates.length ? candidates : s.players.map((_, i) => i).filter((i) => i !== idx)));
    continueTurn(s, idx);
  } else {
    const heads = shuffle(roundHeads(s, s.round).map((h) => h.zodiac));
    appraise(s, idx, heads.slice(0, role === "xu" ? 2 : 1), null);
    continueTurn(s, idx);
    if (s.turnStep === "ability") {
      if (role === "lao") {
        const unactedGood = s.players.some(
          (p, i) => i !== idx && !s.acted.includes(i) && p.role && ROLE_FACTION[p.role] === "good",
        );
        useAbility(s, idx, unactedGood && chance(0.8), null);
      } else if (role === "yao") {
        const targets = s.players.map((p, i) => ({ p, i }))
          .filter(({ p, i }) => i !== idx && p.role !== "lao" && p.role !== "yao")
          .map(({ i }) => i);
        // 偏好未行動嘅人（今輪即刻封鎖）
        const unacted = targets.filter((i) => !s.acted.includes(i));
        useAbility(s, idx, chance(0.85), pick(unacted.length && chance(0.75) ? unacted : targets));
      } else if (role === "zheng") {
        const known = botKnowledge(s, idx);
        const genuineKnown = [...known.entries()].filter(([, v]) => v === true).map(([z]) => z);
        const target = genuineKnown.length && chance(0.8)
          ? pick(genuineKnown)
          : pick(roundHeads(s, s.round).map((h) => h.zodiac));
        useAbility(s, idx, chance(0.85), target);
      } else {
        useAbility(s, idx, false, null);
      }
    }
  }
  const unacted = s.players.map((_, i) => i).filter((i) => i !== idx && !s.acted.includes(i));
  passTurn(s, idx, unacted.length ? pick(unacted) : null);
}

function botSpeech(s: RoomState, idx: number): string {
  const player = s.players[idx] as PlayerState;
  const role = player.role as RoleId;
  const faction = ROLE_FACTION[role];
  if (role === "fang") {
    const rec = (s.appraisalHistory ?? []).find(
      (r) => r.player === idx && r.round === s.round && r.factionTarget !== null,
    );
    if (rec && rec.factionTarget !== null) {
      const target = s.players[rec.factionTarget] as PlayerState;
      const targetBad = ROLE_FACTION[target.role as RoleId] === "bad";
      if (targetBad) return pick([
        `我覺得${target.name}有啲可疑，大家留意下佢點投。`,
        `${target.name}俾我嘅感覺唔太對路，唔好太信佢講嘅嘢。`,
      ]);
      return pick([
        `${target.name}應該可信，佢講嘅可以參考下。`,
        `我傾向信${target.name}，佢唔似係嗰邊嘅人。`,
      ]);
    }
  }
  const known = [...botKnowledge(s, idx).entries()].filter(([, v]) => v !== null) as [number, boolean][];
  if (known.length) {
    const [z, shown] = pick(known);
    // 好人多數講真話，壞人多數講反話推贗
    const claimGenuine = faction === "good" ? (chance(0.85) ? shown : !shown) : (chance(0.7) ? !shown : shown);
    return claimGenuine
      ? pick([
          `我查過${ZODIAC[z]}首，似係真，大家可以押佢。`,
          `${ZODIAC[z]}首我睇過，似係真，我會押佢。`,
          `講下我嘅情報：${ZODIAC[z]}首似係真。`,
        ])
      : pick([
          `我查過${ZODIAC[z]}首，似係贗，唔好押佢。`,
          `${ZODIAC[z]}首似係贗，押佢就中伏。`,
          `我嘅情報係${ZODIAC[z]}首似係贗，大家避開。`,
        ]);
  }
  return pick([
    "今輪我冇乜情報，聽下大家講先，投票我會跟大隊。",
    "我呢輪睇唔出邊件真邊件贗，邊個有情報講多啲？",
    "暫時冇頭緒，我會留意邊個講嘢前後矛盾。",
    "我冇查到有用嘅嘢，今輪靠大家嘅情報投票。",
  ]);
}

function botVote(s: RoomState, idx: number) {
  const player = s.players[idx] as PlayerState;
  const faction = ROLE_FACTION[player.role as RoleId];
  const known = botKnowledge(s, idx);
  const claims = speechClaims(s, idx);
  const heads = roundHeads(s, s.round).map((h) => h.zodiac);
  const weights = heads.map((z) => {
    let w = 1;
    const mine = known.get(z);
    if (mine !== undefined && mine !== null) {
      const aligned = (faction === "good") === mine;
      w = aligned ? 7 : 0.05;
    } else if (claims.has(z)) {
      const aligned = (faction === "good") === claims.get(z);
      w = aligned ? 3 : 0.4;
    }
    return w;
  });
  const spend = Math.min(
    player.chips,
    s.round === 3 ? player.chips : s.round === 2 ? pick([2, 2, 3]) : pick([1, 2, 2]),
  );
  const alloc: Record<number, number> = {};
  for (let i = 0; i < spend; i++) {
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    let chosen = heads[heads.length - 1] as number;
    for (let k = 0; k < heads.length; k++) {
      r -= weights[k] as number;
      if (r <= 0) { chosen = heads[k] as number; break; }
    }
    alloc[chosen] = (alloc[chosen] ?? 0) + 1;
  }
  castVote(s, idx, alloc);
}

function botJudge(s: RoomState, idx: number) {
  const player = s.players[idx] as PlayerState;
  const role = player.role as RoleId;
  const faction = ROLE_FACTION[role];
  let candidates = s.players.map((_, i) => i).filter((i) => i !== idx);
  if (role === "lao" || role === "yao") {
    // 唔指認自己隊友
    candidates = candidates.filter((i) => {
      const r = (s.players[i] as PlayerState).role;
      return r !== "lao" && r !== "yao";
    });
  }
  if (role === "fang") {
    const badFound = (s.appraisalHistory ?? [])
      .filter((r) => r.player === idx && r.factionTarget !== null)
      .map((r) => r.factionTarget as number)
      .filter((t) => ROLE_FACTION[(s.players[t] as PlayerState).role as RoleId] === "bad");
    if (badFound.length) { judgeGuess(s, idx, pick(badFound)); return; }
  }
  if (role === "yao") {
    // 方震發言通常講邊個可疑／可信，藥不然有機會睇穿
    const fangLike = s.speech
      .filter((e) => e.text && (e.text.includes("可疑") || e.text.includes("可信")))
      .map((e) => e.player)
      .filter((i) => candidates.includes(i));
    if (fangLike.length && chance(0.6)) { judgeGuess(s, idx, pick(fangLike)); return; }
  }
  if (faction === "good") {
    // 邊個推過贗（宣稱贗係真）就嫌疑大啲
    const suspects: number[] = [];
    for (const e of s.speech) {
      if (!e.text || e.player === idx) continue;
      const m = e.text.match(/([鼠牛虎兔龍蛇馬羊猴雞狗豬])首[^。]*?(真品|贋品|贗|真)/);
      if (!m) continue;
      const z = ZODIAC.indexOf(m[1] as string);
      const claimedGenuine = (m[2] as string).startsWith("真");
      const head = s.heads.find((h) => h.zodiac === z);
      // 電腦只知已公開嘅第二名真贗，唔偷睇未公開嘅
      const result = head ? s.roundResults.find((r) => r.round === head.round) : undefined;
      if (result && result.preserved[1] === z && head && claimedGenuine !== head.genuine) {
        suspects.push(e.player, e.player);
      }
    }
    if (suspects.length && chance(0.65)) { judgeGuess(s, idx, pick(suspects)); return; }
  }
  judgeGuess(s, idx, pick(candidates));
}

/** Host 部機定時叫：做一個電腦行動（鑑定一整 turn／發言一位／投票一位／指認一位）。
 *  冇電腦要行動就乜都唔做。延遲由 client 控制，似真人逐個嚟。 */
export function botStep(s: RoomState, hostIdx: number) {
  if (!SOLO_TEST_MODE) return;
  requireHost(s, hostIdx);
  if (s.phase === "appraise") {
    if ((s.players[s.current] as PlayerState).isBot) botAppraiseTurn(s, s.current);
  } else if (s.phase === "discussion") {
    const t = ensureTimer(s);
    if (t.finished || !t.running) return; // Host 暫停咗就唔好搶
    const speaker = speakingOrderOf(s)[t.pos];
    if (speaker === undefined || !(s.players[speaker] as PlayerState).isBot) return;
    const entry = s.speech.find((e) => e.round === s.round && e.player === speaker);
    if (!entry?.text) postSpeechText(s, speaker, botSpeech(s, speaker));
    speechTimerControl(s, hostIdx, "next");
  } else if (s.phase === "vote") {
    const pending = s.players.map((p, i) => ({ p, i })).filter(({ p, i }) => p.isBot && !(i in s.votes));
    if (pending.length) botVote(s, (pending[0] as { i: number }).i);
  } else if (s.phase === "judge") {
    const pending = s.players.map((p, i) => ({ p, i })).filter(({ p, i }) => p.isBot && !(i in s.guesses));
    if (pending.length) botJudge(s, (pending[0] as { i: number }).i);
  }
}

// ── Scoring / view ──

export function score(s: RoomState) {
  const preserved = s.roundResults.flatMap((r) => r.preserved);
  const treasure = preserved.filter((z) => headOf(s, z).genuine).length;
  const appraisers = s.players.map((p, i) => ({ p, i })).filter(({ p }) => p.role && ROLE_FACTION[p.role] === "good");
  const laoIdx = s.players.findIndex((p) => p.role === "lao");
  const yaoIdx = s.players.findIndex((p) => p.role === "yao");
  const xuIdx = s.players.findIndex((p) => p.role === "xu");
  const fangIdx = s.players.findIndex((p) => p.role === "fang");
  const correct = appraisers.filter(({ i }) => s.guesses[i] === laoIdx).length;
  const need = Math.ceil(appraisers.length / 2);
  const findLao = !s.perfectWin && correct >= need ? 1 : 0;
  const protectXu = !s.perfectWin && s.guesses[laoIdx] !== xuIdx ? 2 : 0;
  const protectFang = !s.perfectWin && s.guesses[yaoIdx] !== fangIdx ? 1 : 0;
  const total = treasure + findLao + protectXu + protectFang;
  return {
    treasure, findLao, protectXu, protectFang, total,
    goodWins: total >= 6, correct, need,
    appraiserCount: appraisers.length,
    laoGuess: s.guesses[laoIdx] ?? null,
    yaoGuess: s.guesses[yaoIdx] ?? null,
  };
}

// ── 戰報 Recap（只喺完局後計；全部用遊戲記錄真數據，冇就唔作） ──

export interface RecapPlayer {
  idx: number;
  rating: number;
  title: string;
  titleReason: string;
  breakdown: { vote: number; info: number; ability: number; participation: number };
  stats: {
    voteSpent: number;
    voteAligned: number;
    voteAgainst: number;
    chipsLeft: number;
    checks: number;
    resultedChecks: number;
    accurateChecks: number;
    factionChecks: number;
    badFound: number;
    speechRounds: number;
    actedRounds: number;
    skippedRounds: number;
    guessesReceived: number;
    guessCorrect: boolean | null;
    abilityNote: string;
  };
}

export function buildRecap(s: RoomState) {
  const sc = score(s);
  const appraisalHistory = s.appraisalHistory ?? [];
  const abilityLog = s.abilityLog ?? [];
  const voteHistory = s.voteHistory ?? [];
  const laoIdx = s.players.findIndex((p) => p.role === "lao");
  const yaoIdx = s.players.findIndex((p) => p.role === "yao");
  const xuIdx = s.players.findIndex((p) => p.role === "xu");
  const fangIdx = s.players.findIndex((p) => p.role === "fang");
  const nameOf = (i: number) => s.players[i]?.name ?? "";
  const roleOf = (i: number) => s.players[i]?.role as RoleId;
  const factionOf = (i: number) => ROLE_FACTION[roleOf(i)];

  // 每位玩家原始數據
  const raw = s.players.map((p, idx) => {
    const faction = factionOf(idx);
    let voteSpent = 0, voteAligned = 0;
    for (const v of voteHistory.filter((v) => v.player === idx)) {
      for (const [z, c] of Object.entries(v.alloc)) {
        voteSpent += c;
        const genuine = headOf(s, Number(z)).genuine;
        if ((faction === "good") === genuine) voteAligned += c;
      }
    }
    let checks = 0, resulted = 0, accurate = 0, factionChecks = 0, badFound = 0;
    for (const rec of appraisalHistory.filter((r) => r.player === idx)) {
      if (rec.factionTarget !== null) {
        factionChecks += 1;
        if (factionOf(rec.factionTarget) === "bad") badFound += 1;
      }
      for (const h of rec.heads) {
        checks += 1;
        if (h.shown !== null) {
          resulted += 1;
          if (h.shown === headOf(s, h.zodiac).genuine) accurate += 1;
        }
      }
    }
    const speechRounds = new Set(
      s.speech.filter((e) => e.player === idx && (e.text || e.audioKey)).map((e) => e.round),
    ).size;
    const actedRounds = s.appraisalLog.filter((e) => e.player === idx && e.kind !== "skipped").length;
    const skippedRounds = s.appraisalLog.filter((e) => e.player === idx && e.kind === "skipped").length;
    const guessesReceived = Object.values(s.guesses).filter((g) => g === idx).length;
    let guessCorrect: boolean | null = null;
    if (!s.perfectWin && idx in s.guesses && s.guesses[idx] !== null) {
      if (faction === "good") guessCorrect = s.guesses[idx] === laoIdx;
      else if (p.role === "lao") guessCorrect = s.guesses[idx] === xuIdx;
      else if (p.role === "yao") guessCorrect = s.guesses[idx] === fangIdx;
    }
    const myAbilities = abilityLog.filter((a) => a.player === idx);
    return {
      idx, faction, role: p.role as RoleId, voteSpent, voteAligned,
      voteAgainst: voteSpent - voteAligned, chipsLeft: p.chips,
      checks, resulted, accurate, factionChecks, badFound,
      speechRounds, actedRounds, skippedRounds, guessesReceived, guessCorrect,
      myAbilities,
    };
  });

  // 技能成效（真事件）
  const invertedChecks = appraisalHistory.flatMap((r) => r.heads).filter((h) => h.inverted).length;
  const abilityScoreOf = (r: (typeof raw)[number]): { score: number; note: string } => {
    const notes: string[] = [];
    let pts = 0;
    if (r.role === "lao") {
      const uses = r.myAbilities.filter((a) => a.kind === "invert").length;
      if (uses > 0) notes.push(`發動調換 ${uses} 次，令 ${invertedChecks} 次鑑定結果真贗互換`);
      pts += Math.min(12, invertedChecks * 6);
      if (r.guessCorrect) { pts += 8; notes.push("終局指認中許願"); }
      else if (r.guessCorrect === false) notes.push("終局指認唔中許願");
    } else if (r.role === "yao") {
      const attacks = r.myAbilities.filter((a) => a.kind === "attack");
      for (const a of attacks) {
        if (a.target === null) continue;
        const tRole = roleOf(a.target);
        notes.push(`偷襲 ${nameOf(a.target)}（${ROLE_NAME[tRole]}）`);
        pts += tRole === "fang" || tRole === "xu" || tRole === "ji" ? 7 : factionOf(a.target) === "good" ? 4 : 0;
      }
      pts = Math.min(12, pts);
      if (r.guessCorrect) { pts += 8; notes.push("終局指認中方震"); }
      else if (r.guessCorrect === false) notes.push("終局指認唔中方震");
    } else if (r.role === "zheng") {
      const hides = r.myAbilities.filter((a) => a.kind === "hide");
      for (const h of hides) {
        if (h.target === null) continue;
        const head = headOf(s, h.target);
        const result = s.roundResults.find((rr) => rr.round === h.round);
        const preserved = result?.preserved.includes(h.target) ?? false;
        const success = head.genuine ? !preserved : preserved;
        notes.push(`隱藏${ZODIAC[h.target]}首（${head.genuine ? "真" : "贗"}，${success ? "得手" : "冇幫到手"}）`);
        pts += success ? 10 : 3;
      }
      pts = Math.min(20, pts);
    } else {
      // 許願陣營：指認老朝奉 + 關鍵角色成功隱藏身份
      if (s.perfectWin) { pts += 14; notes.push("鑑寶攞滿，唔使鑑人"); }
      else if (r.guessCorrect) { pts += 14; notes.push("終局指認中老朝奉"); }
      else if (r.guessCorrect === false) { pts += 3; notes.push("終局指認唔中老朝奉"); }
      if (r.role === "xu" && !s.perfectWin && s.guesses[laoIdx] !== xuIdx) {
        pts += 6; notes.push("成功避開老朝奉指認");
      }
      if (r.role === "fang" && !s.perfectWin && s.guesses[yaoIdx] !== fangIdx) {
        pts += 6; notes.push("成功避開藥不然指認");
      }
      if (r.role === "fang" && r.badFound > 0) notes.push(`查驗揪出 ${r.badFound} 位老朝奉陣營`);
      pts = Math.min(20, pts);
    }
    if (notes.length === 0) notes.push("冇用過技能／冇特別事件");
    return { score: Math.round(pts), note: notes.join("；") };
  };

  const rated = raw.map((r) => {
    const vote = r.voteSpent === 0
      ? 0
      : Math.round(40 * (r.voteAligned / r.voteSpent) * (0.55 + 0.45 * Math.min(1, r.voteSpent / 6)));
    const info = r.role === "fang"
      ? (r.factionChecks > 0 ? Math.round(12 + 13 * (r.badFound / r.factionChecks)) : 0)
      : r.resulted > 0
        ? Math.round(25 * (r.accurate / r.resulted))
        : r.checks > 0 ? 10 : 0;
    const ability = abilityScoreOf(r);
    const participation = Math.round((r.speechRounds / 3) * 9 + (Math.min(3, r.actedRounds) / 3) * 6);
    return {
      ...r,
      breakdown: { vote, info, ability: ability.score, participation },
      abilityNote: ability.note,
      rating: Math.min(100, vote + info + ability.score + participation),
    };
  });

  // ── 稱號：按真表現派，盡量唔重複 ──
  type Cand = { idx: number; title: string; reason: string; strength: number };
  const cands: Cand[] = [];
  const add = (idx: number, title: string, reason: string, strength: number) =>
    cands.push({ idx, title, reason, strength });
  for (const r of rated) {
    const alignedRatio = r.voteSpent > 0 ? r.voteAligned / r.voteSpent : 0;
    const won = (r.faction === "good") === sc.goodWins;
    if (r.faction === "good" && r.voteSpent >= 4 && alignedRatio >= 0.8 && r.resulted >= 2 && r.accurate === r.resulted)
      add(r.idx, "真首雷達", `押中真 ${r.voteAligned}/${r.voteSpent} 籌碼，鑑定 ${r.accurate}/${r.resulted} 全中`, 95);
    if (r.faction === "good" && r.role !== "fang" && r.resulted >= 3 && r.accurate === r.resulted)
      add(r.idx, "火眼金睛", `鑑定 ${r.accurate}/${r.resulted} 次全部準確`, 88);
    if (r.faction === "good" && r.guessCorrect && alignedRatio >= 0.66 && r.voteSpent >= 3)
      add(r.idx, "諸葛亮上身", `押中真 ${r.voteAligned}/${r.voteSpent} 籌碼，仲指認中老朝奉`, 90);
    if (r.role === "fang" && r.badFound >= 2)
      add(r.idx, "人肉測謊機", `查驗揪出 ${r.badFound} 位老朝奉陣營`, 92);
    if (r.role === "fang" && r.badFound === 1)
      add(r.idx, "測謊機", "查驗揪出 1 位老朝奉陣營", 71);
    if (r.role === "xu" && !s.perfectWin && s.guesses[laoIdx] !== xuIdx && alignedRatio >= 0.5)
      add(r.idx, "低調大佬", "身為許願避開老朝奉指認，投票亦押中過半真", 86);
    if (r.role === "lao" && r.guessCorrect)
      add(r.idx, "老狐狸", "終局一擊指認中許願", 94);
    if (r.role === "lao" && !sc.goodWins)
      add(r.idx, "幕後黑手", "帶領老朝奉陣營贏到最後", 93);
    if (r.role === "lao" && invertedChecks >= 2)
      add(r.idx, "幕後黑手", `調換令 ${invertedChecks} 次鑑定結果真贗互換`, 89);
    if (r.role === "yao" && r.guessCorrect)
      add(r.idx, "一擊即中", "終局指認中方震", 89);
    if (r.role === "yao" && r.myAbilities.some((a) => a.kind === "attack" && a.target !== null && ["fang", "xu", "ji"].includes(roleOf(a.target))))
      add(r.idx, "暗箭王", "偷襲命中關鍵角色", 90);
    if (r.role === "zheng" && r.myAbilities.some((a) => a.kind === "hide") && r.guessesReceived === 0)
      add(r.idx, "隱身大法師", "隱藏過獸首，而且冇人指認佢", 87);
    if (r.faction === "bad" && r.voteAligned >= 4)
      add(r.idx, "帶贗王", `押咗 ${r.voteAligned} 籌碼落贗度推贗`, 85);
    if (r.faction === "bad" && r.guessesReceived === 0 && !s.perfectWin)
      add(r.idx, "影帝級演技", "成局冇人指認佢係壞人，呃晒全場", 84);
    if (r.faction === "good" && sc.goodWins && r.voteSpent >= 3 && alignedRatio >= 0.66)
      add(r.idx, "鑑寶界清泉", `押中真 ${r.voteAligned}/${r.voteSpent} 籌碼，幫好人贏到尾`, 87);
    if (!won && r.rating >= 70)
      add(r.idx, "雖敗猶榮", `輸咗都攞 ${r.rating} 分，盡咗力啦`, 88);
    if (r.faction === "good" && r.guessesReceived >= 3)
      add(r.idx, "專業背鍋", `明明係好人，俾 ${r.guessesReceived} 人指認`, 83);
    if (r.skippedRounds >= 2 && alignedRatio >= 0.5 && r.voteSpent >= 2)
      add(r.idx, "打不死小強", `俾人封鎖／跳過 ${r.skippedRounds} 輪，投票仍然押中過半`, 82);
    if (r.skippedRounds >= 2)
      add(r.idx, "中伏專員", `俾人封鎖／跳過 ${r.skippedRounds} 輪，成日中伏`, 81);
    if (r.faction === "good" && r.voteAgainst >= 4)
      add(r.idx, "送贗上位", `押咗 ${r.voteAgainst} 籌碼落贗，親手送贗入圍`, 80);
    if (r.voteSpent >= 3 && alignedRatio <= 0.34)
      add(r.idx, "倒米大王", r.faction === "good"
        ? `押咗 ${r.voteAgainst} 籌碼落贗，幫倒忙`
        : `押咗 ${r.voteAgainst} 籌碼落真，幫咗對面`, 79);
    if (r.rating <= 40)
      add(r.idx, "全程夢遊", `評分得 ${r.rating} 分，成局好似未瞓醒`, 78);
    if (r.voteSpent <= 1)
      add(r.idx, "佛系玩家", `成局只投咗 ${r.voteSpent} 籌碼，隨緣啦`, 77);
    if (r.chipsLeft >= 4)
      add(r.idx, "籌碼守財奴", `完局仲揸住 ${r.chipsLeft} 籌碼唔捨得用`, 76);
    if (r.speechRounds === 3)
      add(r.idx, "口水多過茶", "三輪都有留低發言記錄，講到唔停", 74);
    if (r.speechRounds === 0 && r.voteSpent >= 4)
      add(r.idx, "沉默是金", "唔出聲，但投票落注唔手軟", 73);
    if (r.speechRounds === 0 && r.voteSpent <= 2)
      add(r.idx, "空氣人", "冇發言記錄，投票又低調，存在感零", 72);
    if (r.faction === "good" && r.guessCorrect)
      add(r.idx, "金田一上身", "終局指認中老朝奉", 70);
    if (r.faction === "bad" && r.guessesReceived >= Math.ceil(sc.appraiserCount / 2) && !s.perfectWin)
      add(r.idx, "自爆專員", `俾 ${r.guessesReceived} 位好人指認中`, 68);
    if (r.faction === "good" && r.guessCorrect === false)
      add(r.idx, "估估下", "終局指認唔中老朝奉，估錯咗", 66);
  }
  const titles = new Map<number, { title: string; reason: string }>();
  const usedTitles = new Set<string>();
  for (const c of [...cands].sort((a, b) => b.strength - a.strength)) {
    if (titles.has(c.idx) || usedTitles.has(c.title)) continue;
    titles.set(c.idx, { title: c.title, reason: c.reason });
    usedTitles.add(c.title);
  }
  const fallbackTitles: Record<Faction, string[]> = {
    good: ["紅卡打工仔", "鑑寶學徒", "紅卡路人甲", "跟隊小弟"],
    bad: ["黑卡打工仔", "潛伏學徒", "黑卡路人甲", "跟隊小弟"],
  };
  for (const r of rated) {
    if (!titles.has(r.idx)) {
      const title = fallbackTitles[r.faction].find((t) => !usedTitles.has(t)) ?? "路人甲";
      usedTitles.add(title);
      titles.set(r.idx, {
        title,
        reason: `評分 ${r.rating}，投票押啱 ${r.voteAligned}/${r.voteSpent} 籌碼`,
      });
    }
  }

  // ── 高光時刻：只抽真實事件 ──
  const highlights: { title: string; text: string; priority: number }[] = [];
  const hl = (title: string, text: string, priority: number) => highlights.push({ title, text, priority });
  if (s.perfectWin)
    hl("完美鑑寶", "保留嘅 6 件獸首全部係真，鑑寶攞滿 6 分，唔使鑑人直接獲勝。", 100);
  for (const rr of s.roundResults) {
    const heads = roundHeads(s, rr.round)
      .map((h) => ({ ...h, tally: rr.tally[h.zodiac] ?? 0 }))
      .sort((a, b) => b.tally - a.tally || a.zodiac - b.zodiac);
    const second = heads[1] as (typeof heads)[number];
    const third = heads[2] as (typeof heads)[number];
    if (second.tally === third.tally)
      hl("生肖序定生死", `第 ${rr.round} 輪${ZODIAC[second.zodiac]}首同${ZODIAC[third.zodiac]}首同得 ${second.tally} 票，靠生肖順序${ZODIAC[second.zodiac]}首入圍保留。`, 78);
    else if (second.tally - third.tally === 1)
      hl("一票定生死", `第 ${rr.round} 輪${ZODIAC[second.zodiac]}首以一票之差（${second.tally} 對 ${third.tally}）險勝${ZODIAC[third.zodiac]}首，入圍保留。`, 82);
    const top = heads[0] as (typeof heads)[number];
    const totalTally = heads.reduce((sum, h) => sum + h.tally, 0);
    if (!top.genuine && totalTally > 0 && top.tally >= Math.ceil(totalTally * 0.4))
      hl("贗首呃晒全場", `第 ${rr.round} 輪贗${ZODIAC[top.zodiac]}首攞到全場最高 ${top.tally} 票，成功混入保留名單。`, 90);
    if (top.genuine && totalTally > 0 && top.tally >= Math.ceil(totalTally * 0.5))
      hl("全場押中真", `第 ${rr.round} 輪真${ZODIAC[top.zodiac]}首攞到 ${top.tally} 票，過半籌碼押中。`, 76);
  }
  for (const r of rated) {
    if (r.faction === "good" && r.role !== "fang" && r.resulted >= 3 && r.accurate === r.resulted)
      hl("鑑定全中", `${nameOf(r.idx)}（${ROLE_NAME[r.role]}）鑑定 ${r.accurate}/${r.resulted} 次全部準確。`, 84);
    if (r.faction === "good" && r.guessesReceived >= 3)
      hl("全場背鍋", `好人 ${nameOf(r.idx)}（${ROLE_NAME[r.role]}）俾 ${r.guessesReceived} 人指認係老朝奉。`, 74);
  }
  if (!s.perfectWin && sc.correct >= sc.need && sc.findLao === 1)
    hl("合力揪出老朝奉", `許願陣營 ${sc.correct}/${sc.appraiserCount} 人指認中老朝奉 ${nameOf(laoIdx)}。`, 86);
  if (!s.perfectWin && s.guesses[laoIdx] === xuIdx)
    hl("老朝奉一擊命中", `老朝奉 ${nameOf(laoIdx)} 終局準確指認許願 ${nameOf(xuIdx)}，許願陣營少 2 分。`, 88);
  if (!s.perfectWin && s.guesses[yaoIdx] === fangIdx)
    hl("藥不然睇穿方震", `藥不然 ${nameOf(yaoIdx)} 終局準確指認方震 ${nameOf(fangIdx)}。`, 85);
  if (invertedChecks >= 2)
    hl("調換得手", `老朝奉嘅調換令 ${invertedChecks} 次鑑定結果真贗互換，好人睇到嘅全部係反嘅。`, 83);
  for (const a of abilityLog) {
    if (a.kind === "attack" && a.target !== null && roleOf(a.target) === "fang")
      hl("偷襲命中要害", `藥不然第 ${a.round} 輪偷襲方震 ${nameOf(a.target)}，許願同時被封鎖。`, 87);
    if (a.kind === "attack" && a.target !== null && roleOf(a.target) === "ji")
      hl("姬雲浮被廢", `藥不然第 ${a.round} 輪偷襲姬雲浮 ${nameOf(a.target)}，佢成局失去鑑定能力。`, 86);
    if (a.kind === "hide" && a.target !== null) {
      const head = headOf(s, a.target);
      const result = s.roundResults.find((rr) => rr.round === a.round);
      if (head.genuine && result && !result.preserved.includes(a.target))
        hl("真被藏走", `鄭國渠第 ${a.round} 輪隱藏真${ZODIAC[a.target]}首，嗰輪佢最終冇入圍保留。`, 84);
    }
  }
  for (const v of voteHistory) {
    for (const [z, c] of Object.entries(v.alloc)) {
      if (c >= 4) {
        const genuine = headOf(s, Number(z)).genuine;
        hl("豪擲籌碼", `${nameOf(v.player)} 第 ${v.round} 輪一次過押 ${c} 籌碼落${ZODIAC[Number(z)]}首，結果係${genuine ? "真" : "贗"}。`, 75);
      }
    }
  }
  if (!s.perfectWin && sc.treasure <= 2 && sc.goodWins)
    hl("鑑人逆轉", `鑑寶只攞到 ${sc.treasure} 分，許願陣營靠終局鑑人分逆轉獲勝（總分 ${sc.total}/10）。`, 89);
  if (!s.perfectWin && sc.treasure >= 5 && !sc.goodWins)
    hl("鑑寶贏咗都輸", `保留咗 ${sc.treasure} 件真，但終局鑑人失分，許願陣營以 ${sc.total}/10 落敗。`, 89);

  const players: RecapPlayer[] = rated
    .map((r) => ({
      idx: r.idx,
      rating: r.rating,
      title: (titles.get(r.idx) as { title: string }).title,
      titleReason: (titles.get(r.idx) as { reason: string }).reason,
      breakdown: r.breakdown,
      stats: {
        voteSpent: r.voteSpent, voteAligned: r.voteAligned, voteAgainst: r.voteAgainst,
        chipsLeft: r.chipsLeft, checks: r.checks, resultedChecks: r.resulted,
        accurateChecks: r.accurate, factionChecks: r.factionChecks, badFound: r.badFound,
        speechRounds: r.speechRounds, actedRounds: r.actedRounds, skippedRounds: r.skippedRounds,
        guessesReceived: r.guessesReceived, guessCorrect: r.guessCorrect,
        abilityNote: r.abilityNote,
      },
    }))
    .sort((a, b) => b.rating - a.rating || a.idx - b.idx);

  return {
    rounds: s.roundResults.map((rr) => ({
      round: rr.round,
      preserved: rr.preserved.map((z) => ({
        zodiac: z, genuine: headOf(s, z).genuine, tally: rr.tally[z] ?? 0,
      })),
      out: roundHeads(s, rr.round)
        .filter((h) => !rr.preserved.includes(h.zodiac))
        .map((h) => ({ zodiac: h.zodiac, genuine: h.genuine, tally: rr.tally[h.zodiac] ?? 0 })),
    })),
    players,
    highlights: highlights
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 5)
      .map(({ title, text }) => ({ title, text })),
  };
}

export function viewFor(s: RoomState, me: number) {
  const myPlayer = s.players[me] as PlayerState;
  const final = s.phase === "final";
  const speakingOrder = speakingOrderOf(s);
  const timer = ensureTimer(s);
  const teammates =
    myPlayer.role === "lao" || myPlayer.role === "yao"
      ? s.players
          .map((p, i) => ({ name: p.name, role: p.role, idx: i }))
          .filter((t) => t.idx !== me && (t.role === "lao" || t.role === "yao"))
      : [];
  const myBlocked = s.phase === "appraise" && s.current === me ? blockedInfo(s, me) : null;

  return {
    code: s.code,
    phase: s.phase,
    publicLog: s.publicLog,
    voiceEnabled: s.voiceEnabled !== false,
    round: s.round,
    me,
    isHost: myPlayer.isHost,
    players: s.players.map((p, i) => ({
      idx: i,
      name: p.name,
      isHost: p.isHost,
      isBot: p.isBot ?? false,
      botAvatar: p.botAvatar ?? null,
      hasAvatar: !!p.avatarKey,
      chips: p.chips,
      acted: s.acted.includes(i),
      voted: i in s.votes,
      guessed: i in s.guesses,
      role: final ? p.role : null,
    })),
    heads: s.heads
      .map((h) => {
        const result = s.roundResults.find((r) => r.round === h.round);
        const preservedIdx = result ? result.preserved.indexOf(h.zodiac) : -1;
        const revealed = final || preservedIdx === 1;
        return {
          zodiac: h.zodiac,
          round: h.round,
          status: !result
            ? h.round === s.round && s.phase !== "lobby" ? "current" : "upcoming"
            : preservedIdx === 0 ? "preserved1" : preservedIdx === 1 ? "preserved2" : "out",
          tally: result ? (result.tally[h.zodiac] ?? 0) : null,
          genuine: revealed ? h.genuine : null,
          // Never attribute checked heads: who checked 2 / none would
          // identify Xu Yuan / Fang Zhen or a blocked player.
          checkedBy: [] as number[],
        };
      })
      .sort((a, b) => a.round - b.round || a.zodiac - b.zodiac),
    firstPlayer: s.firstPlayer,
    current: s.current,
    turnStep: s.phase === "appraise" && s.current === me ? s.turnStep : null,
    acted: s.acted,
    speakingOrder,
    speechTimer: {
      speaker: s.phase === "discussion" && !timer.finished
        ? (speakingOrder[timer.pos] ?? null)
        : null,
      pos: timer.pos,
      total: s.players.length,
      seconds: SPEECH_SECONDS,
      endsAt: timer.endsAt,
      remainingMs: timer.remainingMs,
      running: timer.running,
      finished: timer.finished,
      serverNow: Date.now(),
    },
    // Indistinguishable entries for everyone: exposing kind or heads here
    // would out Fang Zhen (faction check) or who was attacked (skipped).
    appraisalLog: s.appraisalLog.map((e) => ({
      round: e.round,
      player: e.player,
      kind: "heads" as const,
      heads: null,
    })),
    // 鑑定出場順序（公開）：每輪邊個先鑑定、跟住傳俾邊個，按實際行動先後。
    // 實體版全枱見到邊個入去邊個出嚟，係公開推理線索；只派次序本身，
    // 唔帶 kind/heads，邊個俾人偷襲/失效/調換一律保密。
    appraisalOrder: (() => {
      const byRound = new Map<number, number[]>();
      for (const e of s.appraisalLog) {
        const order = byRound.get(e.round) ?? [];
        if (!order.includes(e.player)) order.push(e.player);
        byRound.set(e.round, order);
      }
      return [...byRound.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([round, order]) => ({ round, order }));
    })(),
    roundResults: s.roundResults,
    // 投票記錄：voteHistory 只喺全場投完、開票嗰刻先寫入，所以公開佢唔會
    // 洩漏未開票嘅分配；開票後邊個投邊件全場公開，之後隨時翻睇。
    voteRecords: (s.voteHistory ?? []).map((v) => ({
      round: v.round, player: v.player, alloc: { ...v.alloc },
    })),
    speech: s.speech.map((e) => ({
      round: e.round, player: e.player, text: e.text,
      hasAudio: e.audioKey !== null, duration: e.duration,
    })),
    myRole: myPlayer.role,
    teammates,
    // 自己鑑定過、見到結果嘅獸首（shown 係佢見到嘅真贗，可能俾調換影響）
    myKnownHeads: (s.appraisalHistory ?? [])
      .filter((r) => r.player === me)
      .flatMap((r) =>
        r.heads
          .filter((h) => h.shown !== null)
          .map((h) => ({ zodiac: h.zodiac, genuine: h.shown as boolean, round: r.round })),
      ),
    myResults: myPlayer.results,
    myNotes: myPlayer.notes,
    myChips: myPlayer.chips,
    myVote: s.votes[me] ?? null,
    resultLines: s.phase === "appraise" && s.current === me && s.turnStep === "result" ? s.resultLines : [],
    blocked: myBlocked?.blocked ?? false,
    jiBlocked: myBlocked?.jiBlocked ?? false,
    failThisRound: myBlocked?.fail ?? false,
    unactedCount: s.players.length - s.acted.length - 1,
    perfectWin: s.perfectWin,
    score: final ? score(s) : null,
    recap: final ? buildRecap(s) : null,
  };
}

export type RoomView = ReturnType<typeof viewFor>;



// ════════════════════════════════════════════════════════════════════════
// 古董局中局 — Supabase Edge Function `game`
// 上面係同 Muse 定版一模一樣嘅遊戲邏輯（game.ts 原檔），下面係後台層：
// - 房間 state 存 Postgres `rooms` 表，RLS 鎖死，anon/authenticated 完全掂唔到
// - 只有呢個 function 用 service_role 讀寫；每次只回傳 viewFor() 過濾咗嘅
//   個人視角（自己身份/筆記/鑑定結果），其他玩家嘅秘密唔會出街
// - 錄音/頭像存 private Storage bucket `game-media`，用 signed URL 派俾房內玩家
// - 改完房間經 Realtime Broadcast 通知房內玩家拉新 view（訊號唔帶遊戲資料）
// 部署：supabase functions deploy game --no-verify-jwt
// （身份驗證喺 function 入面用玩家 token/PIN 做，唔靠 Supabase Auth，
//   朋友唔使開帳號，開 link 入房就玩得）
// ════════════════════════════════════════════════════════════════════════

interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}

function getEnv(): Env {
  // deno-lint-ignore no-explicit-any
  const deno = (globalThis as any).Deno;
  let key = deno?.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!key) {
    // 新版 Supabase project 冇 legacy service_role env，改用 SUPABASE_SECRET_KEYS JSON
    try {
      const parsed = JSON.parse(deno?.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
      key = parsed.default ?? Object.values(parsed)[0] ?? "";
    } catch { /* ignore */ }
  }
  return {
    SUPABASE_URL: (deno?.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, ""),
    SUPABASE_SERVICE_ROLE_KEY: key,
  };
}

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const BUCKET = "game-media";

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Supabase REST（service role）──

async function rest(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

interface RoomRow { code: string; state: RoomState; version: number }

async function loadRoom(env: Env, code: string): Promise<RoomRow> {
  const res = await rest(env, `rooms?code=eq.${encodeURIComponent(code)}&select=code,state,version`);
  if (!res.ok) throw new GameError("後台出問題，請再試一次");
  const rows = (await res.json()) as RoomRow[];
  const row = rows[0];
  if (!row) throw new GameError("搵唔到呢個房間，檢查房間碼");
  return row;
}

/** 樂觀鎖保存：version 對唔上即係有人同時改咗，回 false 等 caller 重試。 */
async function saveRoomIfUnchanged(env: Env, state: RoomState, version: number): Promise<boolean> {
  const res = await rest(
    env,
    `rooms?code=eq.${encodeURIComponent(state.code)}&version=eq.${version}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ state, version: version + 1, updated_at: new Date().toISOString() }),
    },
  );
  if (!res.ok) throw new GameError("後台出問題，請再試一次");
  const rows = (await res.json()) as unknown[];
  if (rows.length === 0) return false;
  void broadcast(env, state.code);
  return true;
}

async function insertRoom(env: Env, state: RoomState): Promise<boolean> {
  const res = await rest(env, "rooms", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ code: state.code, state, version: 1 }),
  });
  if (res.status === 409) return false; // 房間碼撞咗，換個再試
  if (!res.ok) {
    console.error("insertRoom failed", res.status, await res.text().catch(() => ""));
    throw new GameError("開唔到房，請再試一次");
  }
  return true;
}

/** Realtime Broadcast：只通知「有更新」，唔帶任何遊戲資料。失敗唔影響遊戲（有 polling 後備）。 */
async function broadcast(env: Env, code: string): Promise<void> {
  try {
    await fetch(`${env.SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messages: [{ topic: `room:${code}`, event: "update", payload: {}, private: false }],
      }),
    });
  } catch { /* polling 後備 */ }
}

// ── Storage（private bucket + signed URL）──

async function storagePut(env: Env, key: string, bytes: Uint8Array, contentType: string): Promise<void> {
  const res = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${BUCKET}/${key}`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": contentType,
      "x-upsert": "true",
    },
    body: bytes as BodyInit,
  });
  if (!res.ok) throw new GameError("上傳失敗，請再試一次");
}

async function storageDelete(env: Env, key: string): Promise<void> {
  try {
    await fetch(`${env.SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
      method: "DELETE",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefixes: [key] }),
    });
  } catch { /* 舊檔清唔到唔影響遊戲 */ }
}

async function storageSignedUrl(env: Env, key: string): Promise<string> {
  const res = await fetch(`${env.SUPABASE_URL}/storage/v1/object/sign/${BUCKET}/${key}`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  if (!res.ok) throw new GameError("攞唔到檔案連結");
  const data = (await res.json()) as { signedURL: string };
  return `${env.SUPABASE_URL}/storage/v1${data.signedURL}`;
}

// ── 玩家身份 ──

async function makePlayer(name: string, pin: string | undefined, isHost: boolean)
  : Promise<{ player: PlayerState; token: string }> {
  const token = crypto.randomUUID() + crypto.randomUUID();
  return {
    token,
    player: {
      name,
      tokenHash: await hash(token),
      pinHash: pin ? await hash(`pin:${pin}`) : null,
      pinFails: 0,
      pinLockedUntil: 0,
      viewerKey: null,
      isHost,
      role: null,
      chips: 0,
      results: [],
      notes: emptyNotes(),
    },
  };
}

type Resp = {
  ok: boolean; error: string | null; code: string | null;
  token: string | null; view: unknown; entries?: unknown[];
};
function okResp(state: RoomState, idx: number, token: string | null = null): Resp {
  return { ok: true, error: null, code: state.code, token, view: viewFor(state, idx) };
}
function failResp(error: unknown): Resp {
  return {
    ok: false,
    error: error instanceof GameError ? error.message : "出咗問題，請再試一次",
    code: null, token: null, view: null, entries: [],
  };
}

/** 載入 + 驗證 token + 改 state + 樂觀鎖保存 + 回傳自己嘅 view。 */
async function mutate(
  env: Env, code: string, token: string,
  fn: (state: RoomState, idx: number) => void,
): Promise<Resp> {
  const tokenHash = await hash(token);
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await loadRoom(env, code.toUpperCase());
    const idx = row.state.players.findIndex((p) => p.tokenHash === tokenHash);
    if (idx < 0) throw new GameError("身份驗證失敗，請用房間碼重新加入");
    fn(row.state, idx);
    if (await saveRoomIfUnchanged(env, row.state, row.version)) return okResp(row.state, idx);
  }
  throw new GameError("房間太忙，請再試一次");
}

async function authPlayer(env: Env, code: string, token: string)
  : Promise<{ row: RoomRow; idx: number }> {
  const row = await loadRoom(env, code.toUpperCase());
  const tokenHash = await hash(token);
  const idx = row.state.players.findIndex((p) => p.tokenHash === tokenHash);
  if (idx < 0) throw new GameError("身份驗證失敗，請用房間碼重新加入");
  return { row, idx };
}

// ── 輸入驗證（同 Muse 版 zod schema 一致）──

// deno-lint-ignore no-explicit-any
type Args = Record<string, any>;
function reqString(args: Args, key: string, min: number, max: number): string {
  const v = args[key];
  if (typeof v !== "string" || v.trim().length < min || v.trim().length > max) {
    throw new GameError("輸入唔正確");
  }
  return v.trim();
}
function optPin(args: Args): string | undefined {
  const v = args["pin"];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !/^\d{6}$/.test(v)) throw new GameError("PIN 要 6 位數字");
  return v;
}
function reqInt(args: Args, key: string, min: number, max: number): number {
  const v = args[key];
  if (!Number.isInteger(v) || v < min || v > max) throw new GameError("輸入唔正確");
  return v as number;
}
function optInt(args: Args, key: string, min: number, max: number): number | null {
  const v = args[key];
  if (v === null || v === undefined) return null;
  return reqInt(args, key, min, max);
}
function roomAuth(args: Args): { code: string; token: string } {
  return { code: reqString(args, "code", 4, 8), token: reqString(args, "token", 10, 200) };
}
function base64Bytes(b64: string, maxChars: number): Uint8Array {
  if (typeof b64 !== "string" || b64.length < 100 || b64.length > maxChars) {
    throw new GameError("檔案唔正確");
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// ── Actions ──

async function dispatch(env: Env, action: string, args: Args): Promise<unknown> {
  switch (action) {
    case "createRoom": {
      const name = reqString(args, "name", 1, 12);
      const pin = optPin(args);
      const voiceEnabled = args.voiceEnabled === undefined ? true : args.voiceEnabled === true;
      for (let attempt = 0; attempt < 10; attempt++) {
        const code = Array.from({ length: 6 }, () =>
          CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join("");
        const { player, token } = await makePlayer(name, pin, true);
        const state = newRoom(code, player, voiceEnabled);
        if (await insertRoom(env, state)) return okResp(state, 0, token);
      }
      throw new GameError("開唔到房，請再試一次");
    }
    case "joinRoom": {
      const code = reqString(args, "code", 4, 8).toUpperCase();
      const name = reqString(args, "name", 1, 12);
      const pin = optPin(args);
      for (let attempt = 0; attempt < 8; attempt++) {
        const row = await loadRoom(env, code);
        const state = row.state;
        const existingIdx = state.players.findIndex((p) => p.name === name);
        if (existingIdx >= 0) {
          const existing = state.players[existingIdx] as PlayerState;
          let pinOk = false;
          if (existing.pinHash !== null && pin !== undefined) {
            if (Date.now() < (existing.pinLockedUntil ?? 0)) {
              throw new GameError("PIN 輸入錯誤太多次，呢個座位暫時鎖定，請 10 分鐘後再試");
            }
            pinOk = existing.pinHash === (await hash(`pin:${pin}`));
            if (!pinOk) {
              existing.pinFails = (existing.pinFails ?? 0) + 1;
              if (existing.pinFails >= 5) {
                existing.pinLockedUntil = Date.now() + 10 * 60 * 1000;
                existing.pinFails = 0;
              }
              if (!(await saveRoomIfUnchanged(env, state, row.version))) continue;
            }
          }
          if (!pinOk) {
            throw new GameError(existing.pinHash
              ? "呢個名已經喺房入面。係你本人就輸入加入時設定嘅 6 位 PIN 重入（錯 5 次會鎖 10 分鐘）"
              : "呢個名已經喺房入面，而且冇設定 PIN，只可以用返原本部手機重入");
          }
          existing.pinFails = 0;
          existing.pinLockedUntil = 0;
          const token = crypto.randomUUID() + crypto.randomUUID();
          existing.tokenHash = await hash(token);
          if (!(await saveRoomIfUnchanged(env, state, row.version))) continue;
          return okResp(state, existingIdx, token);
        }
        const { player, token } = await makePlayer(name, pin, false);
        addPlayer(state, player);
        if (!(await saveRoomIfUnchanged(env, state, row.version))) continue;
        return okResp(state, state.players.length - 1, token);
      }
      throw new GameError("房間太忙，請再試一次");
    }
    case "getView": {
      const { code, token } = roomAuth(args);
      const { row, idx } = await authPlayer(env, code, token);
      return okResp(row.state, idx);
    }
    case "startGame": { const a = roomAuth(args); return mutate(env, a.code, a.token, (s, i) => startGame(s, i)); }
    case "setPublicLog": {
      const a = roomAuth(args);
      if (typeof args["on"] !== "boolean") throw new GameError("輸入唔正確");
      return mutate(env, a.code, a.token, (s, i) => setPublicLog(s, i, args["on"] as boolean));
    }
    case "removePlayer": {
      const a = roomAuth(args); const target = reqInt(args, "target", 0, 7);
      return mutate(env, a.code, a.token, (s, i) => removePlayer(s, i, target));
    }
    case "movePlayer": {
      const a = roomAuth(args); const target = reqInt(args, "target", 0, 7);
      const dir = reqInt(args, "dir", -1, 1);
      if (dir !== -1 && dir !== 1) throw new GameError("輸入唔正確");
      return mutate(env, a.code, a.token, (s, i) => movePlayer(s, i, target, dir));
    }
    case "appraise": {
      const a = roomAuth(args);
      const heads = args["heads"];
      if (!Array.isArray(heads) || heads.length > 2 ||
        heads.some((h) => !Number.isInteger(h) || (h as number) < 0 || (h as number) > 11)) {
        throw new GameError("輸入唔正確");
      }
      const targetPlayer = optInt(args, "targetPlayer", 0, 7);
      return mutate(env, a.code, a.token, (s, i) => appraise(s, i, heads as number[], targetPlayer));
    }
    case "acknowledgeBlocked": { const a = roomAuth(args); return mutate(env, a.code, a.token, (s, i) => acknowledgeBlocked(s, i)); }
    case "continueTurn": { const a = roomAuth(args); return mutate(env, a.code, a.token, (s, i) => continueTurn(s, i)); }
    case "useAbility": {
      const a = roomAuth(args);
      if (typeof args["use"] !== "boolean") throw new GameError("輸入唔正確");
      const target = optInt(args, "target", 0, 11);
      return mutate(env, a.code, a.token, (s, i) => useAbility(s, i, args["use"] as boolean, target));
    }
    case "passTurn": {
      const a = roomAuth(args); const next = optInt(args, "next", 0, 7);
      return mutate(env, a.code, a.token, (s, i) => passTurn(s, i, next));
    }
    case "advance": { const a = roomAuth(args); return mutate(env, a.code, a.token, (s, i) => advance(s, i)); }
    case "hostSkip": {
      const a = roomAuth(args); const target = optInt(args, "target", 0, 7);
      return mutate(env, a.code, a.token, (s, i) => hostSkip(s, i, target));
    }
    case "castVote": {
      const a = roomAuth(args);
      const alloc = args["alloc"];
      if (!alloc || typeof alloc !== "object" || Array.isArray(alloc)) throw new GameError("輸入唔正確");
      const parsed: Record<number, number> = {};
      for (const [z, c] of Object.entries(alloc as Record<string, unknown>)) {
        if (!Number.isInteger(c) || (c as number) < 0 || (c as number) > 6) throw new GameError("投票分配唔正確");
        parsed[Number(z)] = c as number;
      }
      return mutate(env, a.code, a.token, (s, i) => castVote(s, i, parsed));
    }
    case "judgeGuess": {
      const a = roomAuth(args); const target = reqInt(args, "target", 0, 7);
      return mutate(env, a.code, a.token, (s, i) => judgeGuess(s, i, target));
    }
    case "saveNotes": {
      const a = roomAuth(args);
      const notes = args["notes"] as Notes | undefined;
      if (!notes || typeof notes !== "object" ||
        typeof notes.playerMarks !== "object" || typeof notes.headMarks !== "object" ||
        typeof notes.speech !== "object") throw new GameError("輸入唔正確");
      for (const v of Object.values(notes.playerMarks)) if (typeof v !== "string" || v.length > 20) throw new GameError("輸入唔正確");
      for (const v of Object.values(notes.headMarks)) if (typeof v !== "string" || v.length > 20) throw new GameError("輸入唔正確");
      for (const v of Object.values(notes.speech)) {
        if (!v || typeof v.text !== "string" || v.text.length > 500 ||
          typeof v.verdict !== "string" || v.verdict.length > 20) throw new GameError("輸入唔正確");
      }
      return mutate(env, a.code, a.token, (s, i) => saveNotes(s, i, notes));
    }
    case "postSpeechText": {
      const a = roomAuth(args);
      const text = typeof args["text"] === "string" && (args["text"] as string).length <= 500
        ? (args["text"] as string) : (() => { throw new GameError("輸入唔正確"); })();
      return mutate(env, a.code, a.token, (s, i) => postSpeechText(s, i, text));
    }
    case "speechTimer": {
      const a = roomAuth(args);
      const op = args["op"];
      if (op !== "next" && op !== "pause" && op !== "resume" && op !== "reset") throw new GameError("輸入唔正確");
      return mutate(env, a.code, a.token, (s, i) => speechTimerControl(s, i, op as SpeechTimerOp));
    }
    case "rematch": { const a = roomAuth(args); return mutate(env, a.code, a.token, (s, i) => rematch(s, i)); }
    case "addBots": { const a = roomAuth(args); const count = reqInt(args, "count", 1, 7); return mutate(env, a.code, a.token, (s, i) => addBots(s, i, count)); }
    case "botStep": { const a = roomAuth(args); return mutate(env, a.code, a.token, (s, i) => botStep(s, i)); }
    case "uploadSpeech": {
      const a = roomAuth(args);
      const mimeType = reqString(args, "mimeType", 1, 60);
      const duration = typeof args["duration"] === "number" && args["duration"] >= 0 && args["duration"] <= 65
        ? (args["duration"] as number) : (() => { throw new GameError("輸入唔正確"); })();
      if (!mimeType.startsWith("audio/")) throw new GameError("檔案格式唔正確");
      const bytes = base64Bytes(args["audioBase64"] as string, 3_000_000);
      if (bytes.length > 2_200_000) throw new GameError("錄音太大，請錄短啲（最長 60 秒）");
      const { row, idx } = await authPlayer(env, a.code, a.token);
      if (row.state.phase !== "discussion") throw new GameError("只可以喺發言階段錄語音");
      const key = `speech/${row.state.code}/${row.state.round}-${idx}-${Date.now()}`;
      await storagePut(env, key, bytes, mimeType);
      // 保存時可能撞 version，重試幾次
      for (let attempt = 0; attempt < 8; attempt++) {
        const cur = attempt === 0 ? row : await loadRoom(env, a.code.toUpperCase());
        const old = setSpeechAudio(cur.state, idx, key, Math.round(duration));
        if (await saveRoomIfUnchanged(env, cur.state, cur.version)) {
          if (old && old !== key) await storageDelete(env, old);
          return okResp(cur.state, idx);
        }
      }
      await storageDelete(env, key);
      throw new GameError("房間太忙，請再試一次");
    }
    case "deleteSpeech": {
      const a = roomAuth(args);
      let oldKey: string | null = null;
      const resp = await mutate(env, a.code, a.token, (s, i) => { oldKey = clearSpeechAudio(s, i); });
      if (oldKey) await storageDelete(env, oldKey);
      return resp;
    }
    case "listSpeechAudio": {
      const a = roomAuth(args);
      const { row } = await authPlayer(env, a.code, a.token);
      const entries = [];
      for (const e of row.state.speech) {
        if (e.audioKey) {
          entries.push({ round: e.round, player: e.player, url: await storageSignedUrl(env, e.audioKey), duration: e.duration });
        }
      }
      return { ok: true, error: null, entries };
    }
    case "uploadAvatar": {
      const a = roomAuth(args);
      const mimeType = reqString(args, "mimeType", 1, 60);
      if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) throw new GameError("檔案格式唔正確");
      const bytes = base64Bytes(args["imageBase64"] as string, 600_000);
      if (bytes.length > 400_000) throw new GameError("頭像檔案太大，請揀細啲嘅相");
      const { row, idx } = await authPlayer(env, a.code, a.token);
      const key = `avatar/${row.state.code}/${idx}-${Date.now()}`;
      await storagePut(env, key, bytes, mimeType);
      for (let attempt = 0; attempt < 8; attempt++) {
        const cur = attempt === 0 ? row : await loadRoom(env, a.code.toUpperCase());
        const old = setAvatar(cur.state, idx, key);
        if (await saveRoomIfUnchanged(env, cur.state, cur.version)) {
          if (old && old !== key) await storageDelete(env, old);
          return okResp(cur.state, idx);
        }
      }
      await storageDelete(env, key);
      throw new GameError("房間太忙，請再試一次");
    }
    case "deleteAvatar": {
      const a = roomAuth(args);
      let oldKey: string | null = null;
      const resp = await mutate(env, a.code, a.token, (s, i) => { oldKey = clearAvatar(s, i); });
      if (oldKey) await storageDelete(env, oldKey);
      return resp;
    }
    case "listAvatars": {
      const a = roomAuth(args);
      const { row } = await authPlayer(env, a.code, a.token);
      const entries = [];
      for (let i = 0; i < row.state.players.length; i++) {
        const key = row.state.players[i]?.avatarKey;
        if (key) entries.push({ player: i, url: await storageSignedUrl(env, key) });
      }
      return { ok: true, error: null, entries };
    }
    case "closeRoom": {
      const a = roomAuth(args);
      const { row, idx } = await authPlayer(env, a.code, a.token);
      if (!row.state.players[idx]?.isHost) throw new GameError("只有 Host 先可以解散房間");
      const res = await rest(env, `rooms?code=eq.${encodeURIComponent(row.state.code)}`, { method: "DELETE" });
      if (!res.ok) throw new GameError("解散唔到房間，請再試一次");
      void broadcast(env, row.state.code);
      return { ok: true, error: null, code: row.state.code, token: null, view: null };
    }
    default:
      throw new GameError("唔識呢個操作");
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export async function handleRequest(req: Request, env: Env = getEnv()): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (body: unknown) => new Response(JSON.stringify(body), {
    headers: { ...CORS, "Content-Type": "application/json" },
  });
  try {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return json(failResp(new GameError("後台未設定好（缺 SUPABASE_URL / SERVICE_ROLE_KEY）")));
    }
    const body = (await req.json().catch(() => null)) as { action?: string; args?: Args } | null;
    if (!body || typeof body.action !== "string") return json(failResp(new GameError("輸入唔正確")));
    return json(await dispatch(env, body.action, body.args ?? {}));
  } catch (e) {
    return json(failResp(e));
  }
}

// deno-lint-ignore no-explicit-any
const denoGlobal = (globalThis as any).Deno;
if (denoGlobal?.serve) {
  denoGlobal.serve((req: Request) => handleRequest(req));
}
