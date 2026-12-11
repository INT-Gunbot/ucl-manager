/* ============================================================================
 * 欧冠教头 · 数值核心 num-core.js
 * ----------------------------------------------------------------------------
 * 设计原则：
 *   1. 参数与逻辑分离 —— 所有可调数值集中在 PARAMS，改数值不改公式
 *   2. 纯函数 —— 无 DOM / 无全局状态，游戏与蒙特卡洛模拟器共用同一套数值
 *   3. 可解释 —— 每个公式都有明确的足球语义，不出现"魔法数字"
 *
 * 数值模型（相比 v0.3 的单比率模型的升级）：
 *   原模型: conv = 0.26 × att/(att+def) × momentum        —— 单维度，射门频率恒定
 *   新模型: 属性拆四维 + 机会创造决定"射门频率" + 终结决定"射门质量"
 *     · creat  机会创造 → 射门频率
 *     · finish 终结能力 → 单次射门 xG
 *     · stop   拦截能力 → 压制对手射门频率
 *     · save   门将扑救 → 压低对手单次 xG
 *   射门服从泊松过程近似，进球判定用期望进球 xG，累计 xG 成为可解释的赛后指标。
 * ========================================================================== */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NUM = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 1. 可调参数：数值策划的唯一调参入口
  // ---------------------------------------------------------------------------
  var PARAMS = {
    TICKS: 180,               // 90 分钟 × 2（每 0.5 分钟一个 tick）
    BASE_SHOT: 0.038,         // 势均力敌时每 tick 单队射门概率
    SHOT_EXP: 2.4,            // 机会创造优势的指数放大（越大越"强队碾压"）
    BASE_XG: 0.17,            // 势均力敌、禁区中路射门的基准期望进球
    XG_EXP: 2.2,              // 终结优势的指数放大
    SHOT_MIN: 0.002, SHOT_MAX: 0.14,
    XG_MIN: 0.015, XG_MAX: 0.72,
    STA_FULL: 60,             // 体能高于此值不影响表现
    STA_PENALTY: 0.28,        // 体能低于阈值时的最大表现折损
    MORALE_DIV: 300,          // 士气换算分母：(mor-70)/300
    OPENING_MIN: 6,           // 开场保护时长（分钟）
    OPENING_FACTOR: 0.25,     // 开场射门频率系数
    MOM_GOAL: 1.30,           // 进球方气势
    MOM_CONCEDE: 0.85,        // 失球方气势
    MOM_DECAY_TICKS: 12,      // 气势 6 分钟衰减回 1
    GOAL_MORALE: 8,           // 进球方士气增益
    CONCEDE_MORALE: -10,      // 失球方士气变化
    DRAIN_BASE: 0.85,         // 每 tick 基础体能消耗
    PEN_BASE: 0.75,           // 点球基础命中率
    PEN_ATTR_W: 0.0025,       // 终结 vs 扑救差值的点球命中率权重
    PEN_MIN: 0.62, PEN_MAX: 0.88
  };

  // 风格系数：由 att-def 自动派生，无需手写 32 队标签
  var STYLE = {
    attack:   { creat:1.08, finish:1.04, stop:0.94, save:0.94, label:'攻势足球' },
    elite:    { creat:1.04, finish:1.02, stop:1.03, save:1.03, label:'全面均衡' },
    defense:  { creat:0.94, finish:0.97, stop:1.07, save:1.07, label:'防守反击' },
    balanced: { creat:1.00, finish:1.00, stop:1.00, save:1.00, label:'均衡' }
  };

  // 战术：同时给出"演出口径"（attMod/defMod，供 UI 显示）和"数值口径"（drain）
  var TACTIC = {
    def: { label:'防守反击', attMod:-6, defMod:8, drain:0.80 },
    bal: { label:'均衡',     attMod:0,  defMod:0, drain:1.00 },
    att: { label:'全力进攻', attMod:8,  defMod:-7, drain:1.30 }
  };

  // 射门区域分布：概率 p × xG 系数 f
  var ZONES = [
    { id:'central', label:'禁区中路',   p:0.30, f:1.55 },
    { id:'side',    label:'禁区边路',   p:0.34, f:0.92 },
    { id:'far',     label:'禁区外远射', p:0.36, f:0.40 }
  ];

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  // ---------------------------------------------------------------------------
  // 2. 属性派生：基础攻防 → 四维
  // ---------------------------------------------------------------------------
  function styleOf(team) {
    var gap = team.att - team.def;
    if (gap >= 3) return 'attack';
    if (gap <= -3) return 'defense';
    if (team.att >= 85) return 'elite';
    return 'balanced';
  }

  // opts: { attBonus, defBonus } —— 决策卡对属性的临时增减
  function derive(team, tacticKey, opts) {
    opts = opts || {};
    var tc = TACTIC[tacticKey] || TACTIC.bal;
    var st = STYLE[styleOf(team)];
    var a = team.att + (opts.attBonus || 0) + tc.attMod;
    var d = team.def + (opts.defBonus || 0) + tc.defMod;
    return {
      creat:  a * st.creat,
      finish: a * st.finish,
      stop:   d * st.stop,
      save:   d * st.save,
      style:  st.label
    };
  }

  // ---------------------------------------------------------------------------
  // 3. 状态系数：体能 + 士气（乘性叠加，避免任一维度独大）
  // ---------------------------------------------------------------------------
  function condFactor(sta, mor) {
    var f = sta >= PARAMS.STA_FULL
      ? 1
      : 1 - PARAMS.STA_PENALTY * (1 - sta / PARAMS.STA_FULL);
    var m = 1 + (mor - 70) / PARAMS.MORALE_DIV;
    return clamp(f * m, 0.45, 1.35);
  }

  // ---------------------------------------------------------------------------
  // 4. 两个核心概率公式
  // ---------------------------------------------------------------------------
  // 射门频率：由"我方机会创造 / 对手拦截"决定，指数放大实力差
  function shotRate(atk, def, ctx) {
    ctx = ctx || {};
    var ratio = atk.creat / Math.max(1, def.stop);
    var rate = PARAMS.BASE_SHOT * Math.pow(ratio, PARAMS.SHOT_EXP);
    rate *= condFactor(ctx.sta == null ? 100 : ctx.sta, ctx.mor == null ? 70 : ctx.mor);
    rate *= ctx.momentum || 1;
    if (ctx.opening) rate *= PARAMS.OPENING_FACTOR;
    return clamp(rate, PARAMS.SHOT_MIN, PARAMS.SHOT_MAX);
  }

  // 单次射门的期望进球 xG：由"我方终结 / 对手门将"决定，叠加射门位置与状态
  function calcXG(atk, def, zone, ctx) {
    ctx = ctx || {};
    var ratio = atk.finish / Math.max(1, def.save);
    var x = PARAMS.BASE_XG * Math.pow(ratio, PARAMS.XG_EXP) * zone.f;
    x *= condFactor(ctx.sta == null ? 100 : ctx.sta, ctx.mor == null ? 70 : ctx.mor);
    x *= ctx.momentum || 1;
    return clamp(x, PARAMS.XG_MIN, PARAMS.XG_MAX);
  }

  function pickZone(rnd) {
    var r = (rnd || Math.random)();
    var acc = 0;
    for (var i = 0; i < ZONES.length; i++) {
      acc += ZONES[i].p;
      if (r < acc) return ZONES[i];
    }
    return ZONES[ZONES.length - 1];
  }

  // ---------------------------------------------------------------------------
  // 5. 点球大战：终结 vs 门将的命中率模型（与运动战共用四维中的两项）
  // ---------------------------------------------------------------------------
  function shootoutChance(atk, def) {
    return clamp(
      PARAMS.PEN_BASE + (atk.finish - def.save) * PARAMS.PEN_ATTR_W,
      PARAMS.PEN_MIN, PARAMS.PEN_MAX
    );
  }

  // 参数顺序：(攻方A, 守方A, 攻方B, 守方B)
  // 返回 {a, b, win, sudden}；按真实规则提前终止 + 突然死亡
  function simShootout(atkA, defA, atkB, defB, rnd) {
    rnd = rnd || Math.random;
    var pA = shootoutChance(atkA, defA);
    var pB = shootoutChance(atkB, defB);
    var a = 0, b = 0, i;
    for (i = 0; i < 5; i++) {
      if (rnd() < pA) a++;
      if (rnd() < pB) b++;
      if (i >= 2 && (a > b + (4 - i) || b > a + (4 - i))) return { a:a, b:b, win:a > b, sudden:false };
    }
    if (a !== b) return { a:a, b:b, win:a > b, sudden:false };
    // 突然死亡
    while (a === b) {
      if (rnd() < pA) a++;
      if (rnd() < pB) b++;
    }
    return { a:a, b:b, win:a > b, sudden:true };
  }

  // ---------------------------------------------------------------------------
  // 6. 单场纯模拟（无 DOM）—— 供蒙特卡洛与平衡验证调用
  //    opts: { tacA, tacB, rng, record }  record=true 时返回逐 tick 明细
  // ---------------------------------------------------------------------------
  function simMatch(teamA, teamB, opts) {
    opts = opts || {};
    var rnd = opts.rng || Math.random;
    var tacA = opts.tacA || 'bal', tacB = opts.tacB || 'bal';
    // 兼容纯数据对象（无 drain 字段）：默认 0
    teamA = { att:teamA.att, def:teamA.def, drain:teamA.drain || 0, name:teamA.name };
    teamB = { att:teamB.att, def:teamB.def, drain:teamB.drain || 0, name:teamB.name };
    // 支持决策加成：与游戏 applyChoice 走同一通道
    var ab = opts.attBonus || 0, db = opts.defBonus || 0;
    teamA.att = clamp(teamA.att + ab, 60, 110);
    teamA.def = clamp(teamA.def + db, 60, 110);
    var A = derive(teamA, tacA), B = derive(teamB, tacB);
    var mb = clamp(opts.morBonus || 0, -50, 50);
    var staA = 100, staB = 100, morA = clamp(70 + mb, 0, 100), morB = 70;
    var momA = 1, momB = 1, momT = 0;
    var sA = 0, sB = 0, xgA = 0, xgB = 0, shA = 0, shB = 0;
    var bigA = 0, bigB = 0;
    var log = opts.record ? [] : null;

    for (var t = 0; t < PARAMS.TICKS; t++) {
      staA -= (PARAMS.DRAIN_BASE + teamA.drain) * TACTIC[tacA].drain * 0.5;
      staB -= (PARAMS.DRAIN_BASE + teamB.drain) * TACTIC[tacB].drain * 0.5;
      staA = clamp(staA, 0, 100); staB = clamp(staB, 0, 100);
      if (momT > 0) {
        momT -= 0.5;
        if (momT <= 0) { momA = 1; momB = 1; }
      }
      var opening = t < PARAMS.OPENING_MIN * 2;

      // 我方进攻
      if (rnd() < shotRate(A, B, { sta:staA, mor:morA, momentum:momA, opening:opening })) {
        shA++;
        var zA = pickZone(rnd);
        var xA = calcXG(A, B, zA, { sta:staA, mor:morA, momentum:momA });
        xgA += xA;
        if (xA >= 0.35) bigA++;
        if (rnd() < xA) {
          sA++;
          morA = clamp(morA + PARAMS.GOAL_MORALE, 0, 100);
          morB = clamp(morB + PARAMS.CONCEDE_MORALE, 0, 100);
          momA = PARAMS.MOM_GOAL; momB = PARAMS.MOM_CONCEDE; momT = PARAMS.MOM_DECAY_TICKS;
          if (log) log.push({ t:t, side:'A', type:'goal', xg:xA, zone:zA.id });
        } else if (log) {
          log.push({ t:t, side:'A', type:'shot', x:xA, zone:zA.id });
        }
      }
      // 对手进攻
      if (rnd() < shotRate(B, A, { sta:staB, mor:morB, momentum:momB, opening:opening })) {
        shB++;
        var zB = pickZone(rnd);
        var xB = calcXG(B, A, zB, { sta:staB, mor:morB, momentum:momB });
        xgB += xB;
        if (xB >= 0.35) bigB++;
        if (rnd() < xB) {
          sB++;
          morB = clamp(morB + PARAMS.GOAL_MORALE, 0, 100);
          morA = clamp(morA + PARAMS.CONCEDE_MORALE, 0, 100);
          momB = PARAMS.MOM_GOAL; momA = PARAMS.MOM_CONCEDE;
          momT = PARAMS.MOM_DECAY_TICKS;
          if (log) log.push({ t:t, team:'B', type:'goal', xg:xB });
        }
      }
    }

    var pens = null;
    var win;
    if (sA === sB) {
      // A 主罚面对 B 的门将；B 主罚面对 A 的门将
      pens = simShootout(A, B, B, A, rnd);
      win = pens.win;
    } else {
      win = sA > sB;
    }

    return {
      a: sA, b: sB, xgA: xgA, xgB: xgB,
      shotsA: shA, shotsB: shB, bigA: bigA, bigB: bigB,
      staA: staA, staB: staB, morA: morA, morB: morB,
      win: win, pens: pens, log: log
    };
  }

  return {
    PARAMS: PARAMS, STYLE: STYLE, TACTIC: TACTIC, ZONES: ZONES,
    clamp: clamp, styleOf: styleOf, derive: derive, condFactor: condFactor,
    shotRate: shotRate, calcXG: calcXG, pickZone: pickZone,
    shootoutChance: shootoutChance, simShootout: simShootout, simMatch: simMatch
  };
});
