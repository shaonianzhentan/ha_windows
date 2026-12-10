/**
 * 遥控器卡片（desktop-remote-card）—— 无线键鼠
 *
 * 只有输入，没有画面：一块触摸板 + 鼠标键 + 滚轮 + 方向键 + 键盘。
 * 典型场景：电脑接在电视上，人在沙发上用手机/平板当无线键鼠去操作那台电脑。
 *
 * 为什么没有画面也能用：触摸板是**相对移动**（mouse.move_relative，按像素给位移），
 * 不需要知道目标机分辨率，所以不必先拉一路画面。
 *
 * 通道走 notify 命令（HA 中转），不需要 WebRTC 会话、不需要管理员令牌：
 *   message = 命令名，title = 参数（桌面端就是这么解析的）
 *
 * 手势（照抄笔记本触摸板 / 微软远程桌面触控板）：
 *   单指滑动 → 移动指针；单指轻点 → 左键；长按后滑动 → 按住左键拖拽
 *   双指轻点 → 右键；双指上下滑 → 滚轮
 *
 * 配置：
 *   type: custom:desktop-remote-card
 *   entity_id: notify.desktop_xxxx     # 桌面端的 notify 实体（必填）
 *   speed: 2                           # 触摸板灵敏度：手指 1px → 指针 speed px（默认 2）
 *   title: 电视电脑                     # 可选
 *   start_enabled: true                # 卡片加载后触摸板是否直接可用（默认 true）
 */

const MOVE_THROTTLE_MS = 70;   // 每次移动都是一次服务调用，压频率
const TAP_MAX_MS = 260;        // 轻点的时间上限
const TAP_MAX_MOVE = 12;       // 轻点的位移上限（px）
const LONG_PRESS_MS = 480;     // 长按 → 按住左键
const SCROLL_STEP_PX = 26;     // 手指滑 26px = 一格滚轮
const SLOW_FACTOR = 0.35;      // 精调模式倍率

class DesktopRemoteCard extends HTMLElement {
  static getStubConfig() {
    return {};
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "entity_id", required: true, selector: { entity: { filter: { domain: "notify" } } } },
        { name: "speed", selector: { number: { min: 0.5, max: 6, step: 0.5, mode: "box" } } },
        { name: "title", selector: { text: {} } },
        { name: "start_enabled", selector: { boolean: {} } },
      ],
      computeLabel: (s) => ({
        entity_id: "通知实体",
        speed: "触摸板灵敏度（默认 2）",
        title: "卡片标题（可空）",
        start_enabled: "加载后触摸板直接可用",
      })[s.name],
    };
  }

  constructor() {
    super();
    this._enabled = true;
    this._slow = false;
    this._speed = 2;

    /* 触摸板状态 */
    this._pointers = new Map();
    this._single = null;      // { id, sx, sy, t0, moved, drag }
    this._multi = null;       // { tap, accum, lastMidY, liftAt }
    this._longPress = null;
    this._lastMoveAt = 0;
    this._accX = 0;
    this._accY = 0;

    this._status = "就绪";
  }

  setConfig(config) {
    if (!config || !config.entity_id) throw new Error("entity_id is required");
    this._config = config;
    this._speed = Number(config.speed) > 0 ? Number(config.speed) : 2;
    this._enabled = config.start_enabled !== false;
    this._title = config.title || "";
    this.render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) {
      this._refreshDevice();
      this._updateUI();
    }
  }

  connectedCallback() { this.render(); }

  disconnectedCallback() {
    if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; }
  }

  /* ------------------------------------------------------------------ 渲染 */

  render() {
    if (this._root) { this._updateUI(); return; }

    this._root = document.createElement("ha-card");
    this._root.style.overflow = "hidden";
    this.appendChild(this._root);

    const btn = `padding:9px 0;border:none;border-radius:8px;font-size:12px;cursor:pointer;
      background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#bbb);`;

    this._root.innerHTML = `
      <div style="padding:10px 12px 6px;display:flex;align-items:center;gap:8px;">
        <div style="flex:1;min-width:0;">
          <div id="nameEl" style="font-size:14px;font-weight:500;color:var(--primary-text-color,#e0e0e0);
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">遥控器</div>
          <div id="statusEl" style="font-size:11px;color:var(--secondary-text-color,#888);margin-top:1px;
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">就绪</div>
        </div>
        <button id="btnSlow" title="精调模式（指针走得更慢）" style="padding:8px 12px;border:none;
            border-radius:8px;font-size:12px;cursor:pointer;background:rgba(127,127,127,0.18);
            color:var(--secondary-text-color,#aaa);">精调</button>
        <button id="btnEnable" style="padding:8px 14px;border:none;border-radius:8px;font-size:12px;
            font-weight:500;cursor:pointer;background:var(--primary-color,#03a9f4);color:#fff;">遥控中</button>
      </div>

      <div id="padEl" tabindex="0" style="position:relative;margin:0 12px;height:170px;border-radius:12px;
          background:rgba(127,127,127,0.10);border:1px solid rgba(127,127,127,0.22);
          touch-action:none;-webkit-user-select:none;user-select:none;outline:none;cursor:pointer;
          display:flex;align-items:center;justify-content:center;">
        <div id="padHint" style="font-size:11px;color:var(--secondary-text-color,#8a8a8a);text-align:center;
            line-height:1.7;pointer-events:none;">
          滑动移动指针 · 轻点左键<br/>双指点右键 · 双指滑滚轮 · 长按拖拽
        </div>
        <div id="cursorDot" style="position:absolute;width:16px;height:16px;margin:-8px 0 0 -8px;
            border:2px solid rgba(255,255,255,0.55);border-radius:50%;pointer-events:none;
            display:none;z-index:2;"></div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:6px;padding:8px 12px 0;">
        <button data-click="0" style="${btn}">左键</button>
        <button data-click="2" style="${btn}">中键</button>
        <button data-click="1" style="${btn}">右键</button>
        <button data-wheel="-1" style="${btn}">滚轮↓</button>
        <button data-wheel="1" style="${btn}">滚轮↑</button>
      </div>

      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:8px 12px 0;">
        <button data-combo="alt,tab" style="${btn}">切窗口</button>
        <button data-key="up" style="${btn}">↑</button>
        <button data-key="esc" style="${btn}">返回</button>
        <button data-key="left" style="${btn}">←</button>
        <button data-key="enter" style="${btn};font-weight:600;">确定</button>
        <button data-key="right" style="${btn}">→</button>
        <button data-key="win" style="${btn}">主页</button>
        <button data-key="down" style="${btn}">↓</button>
        <button data-key="tab" style="${btn}">Tab</button>
      </div>

      <div style="padding:8px 12px 0;">
        <button id="btnKeyboard" style="${btn}width:100%;">显示键盘（可输中文）</button>
      </div>

      <div id="kbPanel" style="display:none;padding:8px 12px 0;">
        <textarea id="txtInput" rows="2" placeholder="打字：整段发到那台电脑，回车=换行"
          style="width:100%;box-sizing:border-box;border-radius:8px;padding:8px;font-size:13px;
          background:rgba(127,127,127,0.12);color:var(--primary-text-color,#e0e0e0);
          border:1px solid rgba(127,127,127,0.25);resize:vertical;"></textarea>
        <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:6px;margin-top:6px;">
          <button data-key="back" style="${btn}">退格</button>
          <button data-key="del" style="${btn}">Del</button>
          <button data-combo="ctrl,c" style="${btn}">复制</button>
          <button data-combo="ctrl,v" style="${btn}">粘贴</button>
          <button data-key="space" style="${btn}">空格</button>
        </div>
      </div>

      <div id="footEl" style="padding:6px 12px 8px;font-size:11px;color:var(--secondary-text-color,#888);
          white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">经 HA 命令通道</div>
    `;

    this._pad = this._root.querySelector("#padEl");
    this._padHint = this._root.querySelector("#padHint");
    this._dot = this._root.querySelector("#cursorDot");
    this._nameEl = this._root.querySelector("#nameEl");
    this._statusEl = this._root.querySelector("#statusEl");
    this._footEl = this._root.querySelector("#footEl");
    this._btnEnable = this._root.querySelector("#btnEnable");
    this._btnSlow = this._root.querySelector("#btnSlow");
    this._kbPanel = this._root.querySelector("#kbPanel");
    this._txtInput = this._root.querySelector("#txtInput");

    this._btnEnable.onclick = () => {
      this._enabled = !this._enabled;
      this._updateUI();
    };
    this._btnSlow.onclick = () => {
      this._slow = !this._slow;
      this._updateUI();
    };
    this._root.querySelector("#btnKeyboard").onclick = () => {
      const show = this._kbPanel.style.display === "none";
      this._kbPanel.style.display = show ? "block" : "none";
      if (show) this._txtInput.focus();
    };

    this._root.querySelectorAll("button[data-click]").forEach((b) => {
      b.onclick = () => this._click(parseInt(b.dataset.click, 10));
    });
    this._root.querySelectorAll("button[data-wheel]").forEach((b) => {
      b.onclick = () => this._scroll(parseInt(b.dataset.wheel, 10));
    });
    this._root.querySelectorAll("button[data-key]").forEach((b) => {
      b.onclick = () => this._cmd("keyboard.key", b.dataset.key);
    });
    this._root.querySelectorAll("button[data-combo]").forEach((b) => {
      b.onclick = () => this._cmd("keyboard.hotkey", b.dataset.combo);
    });

    this._bindTextInput();
    this._bindPad();

    this._refreshDevice();
    this._updateUI();
  }

  _refreshDevice() {
    const ent = this._hass?.entities?.[this._config.entity_id];
    const dev = ent?.device_id ? this._hass?.devices?.[ent.device_id] : null;
    this._device = dev?.name || null;
    if (this._nameEl) {
      this._nameEl.textContent = this._title
        || dev?.name_by_user || dev?.name
        || this._config.entity_id.replace(/^notify\./, "");
    }
  }

  _isDesktopOnline() {
    const ent = this._hass?.entities?.[this._config.entity_id];
    if (!ent?.device_id) return false;
    const now = Date.now();
    for (const [id, e] of Object.entries(this._hass.entities)) {
      if (e.device_id !== ent.device_id) continue;
      const st = this._hass.states[id];
      if (st && now - new Date(st.last_updated).getTime() < 120000) return true;
    }
    return false;
  }

  _updateUI() {
    if (!this._root) return;

    const online = this._hass ? this._isDesktopOnline() : false;

    if (this._btnEnable) {
      this._btnEnable.textContent = this._enabled ? "遥控中" : "已停用";
      this._btnEnable.style.background = this._enabled
        ? "var(--primary-color,#03a9f4)" : "rgba(127,127,127,0.25)";
      this._btnEnable.style.color = this._enabled ? "#fff" : "var(--secondary-text-color,#aaa)";
    }
    if (this._btnSlow) {
      this._btnSlow.style.background = this._slow
        ? "rgba(255,152,0,0.18)" : "rgba(127,127,127,0.18)";
      this._btnSlow.style.color = this._slow ? "#ffb74d" : "var(--secondary-text-color,#aaa)";
    }
    if (this._pad) {
      this._pad.style.opacity = this._enabled ? "1" : "0.45";
      this._pad.style.cursor = this._enabled ? "pointer" : "default";
    }

    if (this._statusEl) this._statusEl.textContent = this._status;
    if (this._footEl) {
      this._footEl.textContent = online
        ? `经 HA 命令通道 · 灵敏度 ${this._effSpeed().toFixed(2)}`
        : "桌面端离线，命令可能不会执行";
    }
  }

  _setStatus(t) {
    this._status = t;
    this._updateUI();
  }

  _effSpeed() {
    return this._speed * (this._slow ? SLOW_FACTOR : 1);
  }

  /* ------------------------------------------------------------------ 命令 */

  /** message = 命令名，title = 参数（桌面端 CommandService 的既有约定） */
  _cmd(command, args) {
    if (!this._hass) return Promise.resolve();
    if (!this._enabled) return Promise.resolve();
    try {
      return this._hass.callService("notify", "send_message", {
        entity_id: this._config.entity_id,
        title: args ?? "",
        message: command,
      }, undefined, false).catch((e) => {
        this._setStatus(`命令失败：${e?.message || e}`);
      });
    } catch (e) {
      return Promise.resolve();
    }
  }

  _click(b) {
    const name = b === 1 ? "mouse.click_right" : b === 2 ? "mouse.click_middle" : "mouse.click_left";
    this._cmd(name, "");
  }

  _scroll(d) {
    this._cmd("mouse.scroll", `${d}`);
  }

  /** 相对移动：把不足 1px 的余量存起来，避免慢速滑动被取整吃掉 */
  _moveBy(dx, dy) {
    if (!dx && !dy) return;
    const now = Date.now();
    if (now - this._lastMoveAt < MOVE_THROTTLE_MS) {
      this._accX += dx;
      this._accY += dy;
      return;
    }
    this._lastMoveAt = now;
    this._accX += dx;
    this._accY += dy;
    const ix = Math.round(this._accX);
    const iy = Math.round(this._accY);
    if (!ix && !iy) return;
    this._accX -= ix;
    this._accY -= iy;
    this._cmd("mouse.move_relative", `${ix},${iy}`);
  }

  /** 剩余余量补发（手指抬起/新一次按下时） */
  _flushMove() {
    const ix = Math.round(this._accX);
    const iy = Math.round(this._accY);
    this._accX -= ix;
    this._accY -= iy;
    if (ix || iy) this._cmd("mouse.move_relative", `${ix},${iy}`);
  }

  /* ------------------------------------------------------------------ 触摸板 */

  _bindPad() {
    const pad = this._pad;

    pad.addEventListener("contextmenu", (e) => e.preventDefault());
    pad.addEventListener("pointerdown", (e) => this._onDown(e));
    pad.addEventListener("pointermove", (e) => this._onMove(e));
    pad.addEventListener("pointerup", (e) => this._onUp(e));
    pad.addEventListener("pointercancel", (e) => this._onUp(e));
    pad.addEventListener("wheel", (e) => {
      e.preventDefault();
      this._scroll(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }

  _showDot(x, y) {
    if (!this._dot) return;
    const rect = this._pad.getBoundingClientRect();
    this._dot.style.display = "block";
    this._dot.style.left = `${x - rect.left}px`;
    this._dot.style.top = `${y - rect.top}px`;
  }

  _hideDot() {
    if (this._dot) this._dot.style.display = "none";
  }

  _onDown(e) {
    if (!this._enabled) return;
    e.preventDefault();
    this._pad.focus();

    if (e.pointerType === "mouse") {
      // PC 鼠标：左键/右键直通，中键也支持
      const b = e.button === 1 ? 2 : e.button === 2 ? 1 : 0;
      this._cmd(b === 1 ? "mouse.click_right" : b === 2 ? "mouse.click_middle" : "mouse.click_left", "");
      return;
    }

    this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this._showDot(e.clientX, e.clientY);
    this._flushMove();                       // 上一段余量先落下去

    if (this._pointers.size === 1) {
      this._single = { id: e.pointerId, sx: e.clientX, sy: e.clientY, t0: Date.now(), moved: false, drag: false };
      this._armLongPress();
    } else if (this._pointers.size === 2) {
      this._beginMulti();
    }
  }

  _armLongPress() {
    if (this._longPress) clearTimeout(this._longPress);
    this._longPress = setTimeout(() => {
      const s = this._single;
      this._longPress = null;
      if (!s || s.moved || this._pointers.size !== 1) return;
      s.drag = true;
      this._cmd("mouse.down", "left");
      try { navigator.vibrate?.(20); } catch (err) { /* ignore */ }
    }, LONG_PRESS_MS);
  }

  _beginMulti() {
    if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; }
    const s = this._single;
    if (s?.drag) { this._cmd("mouse.up", "left"); s.drag = false; }

    const pts = [...this._pointers.values()].slice(0, 2);
    this._multi = {
      tap: true,
      accum: 0,
      lastMidY: (pts[0].y + pts[1].y) / 2,
      moved: false,
      liftAt: 0,
    };
  }

  _onMove(e) {
    if (!this._enabled) return;

    if (e.pointerType === "mouse") {
      // 用 movementX/Y（相对位移），PC 上就是一只真鼠标
      this._moveBy((e.movementX || 0) * this._effSpeed(), (e.movementY || 0) * this._effSpeed());
      return;
    }

    const pt = this._pointers.get(e.pointerId);
    if (pt) { pt.x = e.clientX; pt.y = e.clientY; }
    this._showDot(e.clientX, e.clientY);

    if (this._pointers.size >= 2) {
      const m = this._multi;
      if (!m) return;
      const pts = [...this._pointers.values()].slice(0, 2);
      const midY = (pts[0].y + pts[1].y) / 2;
      const dY = midY - m.lastMidY;
      m.lastMidY = midY;

      if (Math.abs(dY) > 4) { m.moved = true; m.tap = false; }
      if (!m.moved && !m.tap) return;

      m.accum += dY;
      while (m.accum >= SCROLL_STEP_PX) { this._scroll(-1); m.accum -= SCROLL_STEP_PX; }   // 手指下滑 = 页面向下
      while (m.accum <= -SCROLL_STEP_PX) { this._scroll(1); m.accum += SCROLL_STEP_PX; }
      return;
    }

    const s = this._single;
    if (!s) return;

    if (Math.hypot(e.clientX - s.sx, e.clientY - s.sy) > TAP_MAX_MOVE) {
      s.moved = true;
      if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; }
    }

    // 相对位移：上一次事件的坐标差 * 灵敏度
    const dx = e.clientX - (s.lx ?? e.clientX);
    const dy = e.clientY - (s.ly ?? e.clientY);
    s.lx = e.clientX;
    s.ly = e.clientY;
    this._moveBy(dx * this._effSpeed(), dy * this._effSpeed());
  }

  _onUp(e) {
    if (e.pointerType === "mouse") return;

    e.preventDefault();
    this._pointers.delete(e.pointerId);
    if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; }

    const s = this._single;
    const m = this._multi;

    if (this._pointers.size === 1) {
      // 多指里有一根先抬：剩下一根不再当单指手势，记下时间给双指轻点判时限
      if (m) m.liftAt = m.liftAt || Date.now();
      if (s) s.moved = true;      // 防止抬起时误发左键
      this._flushMove();
      return;
    }

    if (this._pointers.size > 1) return;   // 还有手指

    // 全部抬起
    this._hideDot();

    if (m) {
      const quick = !m.liftAt || (Date.now() - m.liftAt) < 150;
      if (m.tap && quick) this._cmd("mouse.click_right", "");
      this._multi = null;
      this._single = null;
      this._flushMove();
      return;
    }

    if (s) {
      if (s.drag) {
        this._cmd("mouse.up", "left");
      } else if (!s.moved && Date.now() - s.t0 < TAP_MAX_MS) {
        this._cmd("mouse.click_left", "");
      }
      this._single = null;
    }
    this._flushMove();
  }

  /* ------------------------------------------------------------------ 键盘 */

  _bindTextInput() {
    const ta = this._txtInput;
    if (!ta) return;

    // 输入法组合期间不发送，上屏后整段发；否则会把拼音字母当成文字打过去
    let composing = false;
    ta.addEventListener("compositionstart", () => { composing = true; });
    ta.addEventListener("compositionend", (e) => {
      composing = false;
      if (e.data) this._typeText(e.data);
      ta.value = "";
    });
    ta.addEventListener("input", () => {
      if (composing) return;
      const v = ta.value;
      if (!v) return;
      ta.value = "";
      this._typeText(v);
    });
  }

  /** 文本注入：换行拆成「打字 + Enter」，因为 Unicode 注入回车不可靠 */
  _typeText(text) {
    if (!text) return;
    const parts = String(text).split(/\r?\n/);
    parts.forEach((p, i) => {
      if (p) this._cmd("keyboard.type", p);
      if (i < parts.length - 1) this._cmd("keyboard.key", "enter");
    });
    this._setStatus("已发送文本");
  }

  getCardSize() { return 7; }

  getGridOptions() {
    return { rows: 7, columns: "full", min_rows: 5, min_columns: 6 };
  }
}

if (!customElements.get("desktop-remote-card")) customElements.define("desktop-remote-card", DesktopRemoteCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "desktop-remote-card",
  name: "遥控器卡片（无线键鼠）",
  description: "没有画面，只有触摸板 + 鼠标键 + 滚轮 + 方向键 + 键盘，适合电脑接电视的场景",
  preview: false,
});
