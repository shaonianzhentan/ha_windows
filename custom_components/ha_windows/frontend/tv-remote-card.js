/**
 * 电视遥控卡片（tv-remote-card）—— 控制电视上的「家庭助理 TV」
 *
 * 通道：HA notify 服务中转（和 desktop-remote-card 同一套本机推送通道）
 *   message = 命令名，title = 参数
 *   remote.key    title = up | down | left | right | enter | back | menu | home
 *   remote.paste  title = 要粘贴到网页里的文本
 *   remote.scroll title = "dx,dy"（光标模式下移动光标）
 *
 * 为什么不用扫码那条 8124 直连：那条是没登录时的局域网遥控（App 内置遥控页/二维码）。
 * 登录成功后走 mobile_app 的 push_notification_channel，不需要知道电视 IP，
 * 页面即使是 https 也不会被浏览器按混合内容拦掉。
 *
 * 配置：
 *   type: custom:tv-remote-card
 *   entity_id: notify.mobile_app_xxxx      # 电视这台设备的 notify 实体（必填）
 *   title: 客厅电视                         # 可选
 *   trackpad: true                         # 是否显示触控板（默认 true）
 *   repeat_ms: 250                         # 方向键长按连发间隔（默认 250）
 */

const LONG_PRESS_DELAY_MS = 600;  // 按住多久开始连发
const DEFAULT_REPEAT_MS = 250;    // 连发间隔
const TAP_MAX_MS = 260;           // 触控板轻点时间上限
const TAP_MAX_MOVE = 12;          // 触控板轻点位移上限
const DOUBLE_TAP_MS = 320;        // 触控板双击判定窗口
const SCROLL_THROTTLE_MS = 100;   // 拖动时 scroll 命令的最小间隔

const KEY = {
  up: 19, down: 20, left: 21, right: 22,
  enter: 23, back: 4, menu: 82, home: 3,
};

class TvRemoteCard extends HTMLElement {
  static getStubConfig() {
    return { entity_id: "", trackpad: true };
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "entity_id", required: true, selector: { entity: { filter: { domain: "notify" } } } },
        { name: "title", selector: { text: {} } },
        { name: "trackpad", selector: { boolean: {} } },
        { name: "repeat_ms", selector: { number: { min: 120, max: 800, step: 10, mode: "box" } } },
      ],
      computeLabel: (s) => ({
        entity_id: "电视的 notify 实体（必填）",
        title: "卡片标题（可空）",
        trackpad: "显示触控板",
        repeat_ms: "方向键长按连发间隔（毫秒，默认 250）",
      })[s.name],
    };
  }

  constructor() {
    super();
    this._title = "";
    this._trackpad = true;
    this._repeatMs = DEFAULT_REPEAT_MS;
    this._status = "就绪";
    this._hold = null;
    this._pointers = new Map();
    this._single = null;
    this._lastScrollAt = 0;
  }

  setConfig(config) {
    if (!config || !config.entity_id) throw new Error("entity_id is required");
    this._config = config;
    this._title = config.title || "";
    this._trackpad = config.trackpad !== false;
    this._repeatMs = Number(config.repeat_ms) > 0 ? Number(config.repeat_ms) : DEFAULT_REPEAT_MS;
    this.render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) {
      this._refreshDevice();
      this._updateUI();
    } else if (this._nameEl) {
      // 设备名/在线状态随实体变化
      this._updateUI();
    }
  }

  connectedCallback() { this.render(); }

  disconnectedCallback() { this._stopHold(); }

  /* ------------------------------------------------------------------ 渲染 */

  render() {
    if (this._root) { this._updateUI(); return; }

    this._root = document.createElement("ha-card");
    this._root.style.overflow = "hidden";
    this.appendChild(this._root);

    const btn = `padding:10px 0;border:none;border-radius:8px;font-size:13px;cursor:pointer;
      background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#bbb);
      touch-action:none;-webkit-user-select:none;user-select:none;`;

    this._root.innerHTML = `
      <div style="padding:10px 12px 4px;display:flex;align-items:center;gap:8px;">
        <div style="flex:1;min-width:0;">
          <div id="nameEl" style="font-size:14px;font-weight:500;color:var(--primary-text-color,#e0e0e0);
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">电视遥控</div>
          <div id="statusEl" style="font-size:11px;color:var(--secondary-text-color,#888);margin-top:1px;
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">就绪</div>
        </div>
      </div>

      <div id="padEl" style="display:none;position:relative;margin:0 12px;height:150px;border-radius:12px;
          background:rgba(127,127,127,0.10);border:1px solid rgba(127,127,127,0.22);
          touch-action:none;-webkit-user-select:none;user-select:none;cursor:pointer;">
        <div id="padHint" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
            font-size:11px;color:var(--secondary-text-color,#8a8a8a);text-align:center;line-height:1.7;
            pointer-events:none;">
          滑动移动光标 · 轻点确定 · 双击返回
        </div>
        <div id="padDot" style="position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;
            border:2px solid rgba(255,255,255,0.5);border-radius:50%;pointer-events:none;display:none;"></div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:8px 12px 0;">
        <button data-key="home" style="${btn}">主页</button>
        <button data-key="up" style="${btn};font-size:17px;">↑</button>
        <button data-key="menu" style="${btn}">菜单</button>
        <button data-key="left" style="${btn};font-size:17px;">←</button>
        <button data-key="enter" style="${btn};font-weight:600;">确定</button>
        <button data-key="right" style="${btn};font-size:17px;">→</button>
        <button data-key="back" style="${btn}">返回</button>
        <button data-key="down" style="${btn};font-size:17px;">↓</button>
        <button id="btnKeyboard" style="${btn}">输入</button>
      </div>

      <div id="kbPanel" style="display:none;padding:8px 12px 0;">
        <textarea id="txtInput" rows="2" placeholder="整段粘贴到电视网页的输入框，回车=换行"
          style="width:100%;box-sizing:border-box;border-radius:8px;padding:8px;font-size:13px;
          background:rgba(127,127,127,0.12);color:var(--primary-text-color,#e0e0e0);
          border:1px solid rgba(127,127,127,0.25);resize:vertical;"></textarea>
        <div style="display:flex;gap:6px;margin-top:6px;">
          <button id="btnSendText" style="${btn}flex:1;font-weight:600;">发送</button>
          <button id="btnClearText" style="${btn}flex:1;">清空</button>
        </div>
      </div>

      <div id="footEl" style="padding:6px 12px 8px;font-size:11px;color:var(--secondary-text-color,#888);
          white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">经 HA 推送通道</div>
    `;

    this._pad = this._root.querySelector("#padEl");
    this._dot = this._root.querySelector("#padDot");
    this._nameEl = this._root.querySelector("#nameEl");
    this._statusEl = this._root.querySelector("#statusEl");
    this._footEl = this._root.querySelector("#footEl");
    this._kbPanel = this._root.querySelector("#kbPanel");
    this._txtInput = this._root.querySelector("#txtInput");

    if (!this._trackpad) this._pad.style.display = "none";

    this._root.querySelectorAll("button[data-key]").forEach((b) => {
      const code = KEY[b.dataset.key];
      // 按住不放 → 先发一次，600ms 后按间隔连发（电视上的方向键就是要能一直走）
      b.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        this._cmdKey(code, b.dataset.key);
        this._startHold(code, b.dataset.key);
      });
      ["pointerup", "pointerleave", "pointercancel"].forEach((t) => {
        b.addEventListener(t, () => this._stopHold());
      });
    });

    this._root.querySelector("#btnKeyboard").onclick = () => {
      const show = this._kbPanel.style.display === "none";
      this._kbPanel.style.display = show ? "block" : "none";
      if (show) this._txtInput.focus();
    };
    this._root.querySelector("#btnSendText").onclick = () => {
      const v = this._txtInput.value;
      if (!v) return;
      this._txtInput.value = "";
      this._sendText(v);
    };
    this._root.querySelector("#btnClearText").onclick = () => { this._txtInput.value = ""; };

    this._bindPad();
    this._refreshDevice();
    this._updateUI();
  }

  _refreshDevice() {
    const ent = this._hass?.entities?.[this._config.entity_id];
    const dev = ent?.device_id ? this._hass?.devices?.[ent.device_id] : null;
    if (this._nameEl) {
      this._nameEl.textContent = this._title
        || dev?.name_by_user || dev?.name
        || this._config.entity_id.replace(/^notify\./, "");
    }
  }

  /** 设备有没有在最近两分钟内上报过状态（和桌面端卡片的判断方式一致） */
  _isOnline() {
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
    const online = this._hass ? this._isOnline() : false;
    if (this._statusEl) this._statusEl.textContent = this._status;
    if (this._footEl) {
      this._footEl.textContent = online
        ? "经 HA 推送通道"
        : "电视可能不在线，命令会等到设备在线才送达";
    }
  }

  _setStatus(t) {
    this._status = t;
    if (this._statusEl) this._statusEl.textContent = t;
  }

  /* ------------------------------------------------------------------ 命令 */

  /** message = 命令名，title = 参数 —— 电视端 TvPushCommandBus 就是这么解析的 */
  _cmd(command, args) {
    if (!this._hass || !this._config?.entity_id) return Promise.resolve();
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

  _cmdKey(code, name) {
    this._cmd("remote.key", String(code));
    this._setStatus(`已发送：${name}`);
  }

  _sendText(text) {
    if (!text) return;
    // 整段一次发：电视端是往 WebView 里注入文本，换行原样带过去
    this._cmd("remote.paste", String(text));
    this._setStatus("已发送文本");
  }

  /* ------------------------------------------------------------------ 长按连发 */

  _startHold(code, name) {
    this._stopHold();
    const hold = { timer: null };
    hold.timer = setTimeout(() => {
      hold.timer = setInterval(() => {
        this._cmd("remote.key", String(code));
      }, this._repeatMs);
    }, LONG_PRESS_DELAY_MS);
    this._hold = hold;
  }

  _stopHold() {
    if (!this._hold) return;
    clearTimeout(this._hold.timer);
    clearInterval(this._hold.timer);
    this._hold = null;
  }

  /* ------------------------------------------------------------------ 触控板 */

  _bindPad() {
    const pad = this._pad;
    if (!pad) return;

    pad.addEventListener("contextmenu", (e) => e.preventDefault());
    pad.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this._showDot(e.clientX, e.clientY);
      this._single = {
        id: e.pointerId,
        sx: e.clientX, sy: e.clientY,
        lx: e.clientX, ly: e.clientY,
        t0: Date.now(),
        moved: false,
      };
    });
    pad.addEventListener("pointermove", (e) => {
      const s = this._single;
      if (!s || s.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - s.sx, e.clientY - s.sy) > TAP_MAX_MOVE) s.moved = true;
      this._showDot(e.clientX, e.clientY);

      if (!s.moved) return;
      const dx = Math.round(e.clientX - s.lx);
      const dy = Math.round(e.clientY - s.ly);
      if (!dx && !dy) return;
      s.lx = e.clientX;
      s.ly = e.clientY;

      // 每次移动都是一次服务调用，压频率
      const now = Date.now();
      if (now - this._lastScrollAt < SCROLL_THROTTLE_MS) return;
      this._lastScrollAt = now;
      this._cmd("remote.scroll", `${dx},${dy}`);
    });
    ["pointerup", "pointercancel"].forEach((t) => {
      pad.addEventListener(t, (e) => this._onPadUp(e));
    });
  }

  _onPadUp(e) {
    this._pointers.delete(e.pointerId);
    if (this._pointers.size > 0) return;

    this._hideDot();
    const s = this._single;
    this._single = null;
    if (!s) return;

    if (s.moved) return;                       // 拖过就是移动光标，不再当点击
    if (Date.now() - s.t0 > TAP_MAX_MS) return; // 按太久，忽略

    // 轻点 = 确定；320ms 内再点一次 = 返回（和内置遥控页的触控板一致）
    const now = Date.now();
    if (now - (this._lastTapAt || 0) < DOUBLE_TAP_MS) {
      this._lastTapAt = 0;
      this._cmdKey(KEY.back, "返回");
    } else {
      this._lastTapAt = now;
      this._cmdKey(KEY.enter, "确定");
    }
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

  getCardSize() { return this._trackpad ? 7 : 5; }

  getGridOptions() {
    return { rows: this._trackpad ? 7 : 5, columns: 12, min_rows: 4, min_columns: 4 };
  }
}

if (!customElements.get("tv-remote-card")) customElements.define("tv-remote-card", TvRemoteCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "tv-remote-card",
  name: "电视遥控卡片",
  description: "控制电视上的家庭助理 TV：方向键、确定、返回、主页、菜单、触控板和文本粘贴，命令经 HA 推送通道下发",
  preview: false,
});
