/**
 * 桌面远控卡片（P2P 优先 + HA 中转降级）
 *
 * 一张卡片，两种传输：
 *   1) P2P（默认）：WebRTC 数据通道，画面与输入全程点对点，HA 只转发十几条文本信令；
 *   2) 中转（兜底）：HA 事件总线 desktop_stream_frame 转发画面、notify 命令转发输入。
 *
 * 为什么保留中转：纯 P2P 只配 STUN 没有 TURN，遇到对称 NAT / 运营商 CGNAT（家宽没开 IPv6）
 * 就是打不通。中转只要 HA 可访问就一定能用，代价是帧率低、每次输入多一次服务调用。
 * 连接流程：先试 P2P，超时/失败自动降级到中转，界面顶部标注当前通道。
 *
 * 输入语义（按微软远程桌面「指针模式」对齐，触屏与鼠标各一套）：
 *   触屏：按住移动 = 只移动指针；轻点 = 左键单击；双击后按住拖 = 左键拖拽；
 *         长按 = 右键；双指轻点 = 右键；双指上下滑 = 滚轮；双指捏合 = 本地缩放。
 *   鼠标：真鼠标语义直通（移动/按下/抬起/右键/滚轮/双击），不做手势猜测。
 *
 * 信令（HA 事件 desktop_rtc_signal，event_data 即下列字段）：
 *   浏览器 → 桌面端：{ session, from:"browser", device, kind:"offer"|"candidate"|"bye", sdp?, candidate?, mid? }
 *   桌面端 → 浏览器：{ session, from:"pc", device, kind:"answer"|"candidate"|"state"|"bye", sdp?, mid?, state?, monitors? }
 *
 * 数据通道 ctl（单通道双向复用）：
 *   桌面端 → 浏览器：二进制帧，[0x01][w u16 LE][h u16 LE][屏号 1B][来源 1B][安全桌面 1B] + JPEG
 *   浏览器 → 桌面端：UTF-8 JSON，t = m/d/u/c/w/k/txt/mon/bye
 *
 * 中转命令（notify.send_message，title = "screen,<viewerId>,<monitor>"）：
 *   screen.stream_start / keepalive / stop、mouse.move|down|up|click_*|scroll、
 *   keyboard.type|key|hotkey
 */

const RTC_SIGNAL_EVENT = "desktop_rtc_signal";
const STREAM_EVENT = "desktop_stream_frame";
const RTC_DEFAULT_ICE = [
  { urls: "stun:stun.chat.bilibili.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

/* 时间参数 */
const ANSWER_TIMEOUT_MS = 10000;   // 等桌面端应答 answer
const P2P_TIMEOUT_MS = 15000;      // 等数据通道真正打开，超时降级
const RELAY_FRAME_TIMEOUT_MS = 8000;
const KEEPALIVE_MS = 3000;
const UPGRADE_MS = 20000;            // 中转期间多久试一次升级回直连
const MOVE_THROTTLE_MS = 33;       // P2P 移动 30Hz
const RELAY_MOVE_MS = 90;          // 中转每次移动 = 一次服务调用，压到 ~11Hz
const LONG_PRESS_MS = 480;         // 长按 → 右键
const TAP_MAX_MS = 260;            // 短于这个且没位移才算轻点
const TAP_MAX_MOVE = 12;           // CSS px
const DOUBLE_TAP_MS = 320;         // 两次轻点间隔上限（双击拖拽判定用）
const WHEEL_STEP_PX = 34;

// 虚拟键码：优先用 KeyboardEvent.code（布局无关），退到 key / keyCode
const VK_BY_CODE = {
  Enter: 13, NumpadEnter: 13, Escape: 27, Backspace: 8, Tab: 9, Space: 32,
  ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
  AltLeft: 18, AltRight: 18, MetaLeft: 91, MetaRight: 92, CapsLock: 20,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45,
  Minus: 189, Equal: 187, BracketLeft: 219, BracketRight: 221,
  Backslash: 226, Semicolon: 186, Quote: 222, Comma: 188, Period: 190,
  Slash: 191, Backquote: 192, PrintScreen: 44,
};

const VK_BY_KEY = {
  Enter: 13, Escape: 27, Backspace: 8, Tab: 9, " ": 32,
  Shift: 16, Control: 17, Alt: 18, Meta: 91, CapsLock: 20,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45,
  "-": 189, "=": 187, "[": 219, "]": 221, "\\": 226, ";": 186,
  "'": 222, ",": 188, ".": 190, "/": 191, "`": 192,
};

// 中转链路走 command 名字 + 参数在 title 里（CommandService.CommandService(command, parameters)：
// command 只认名字，参数一律来自 notify 的 title，逗号分隔）
const RELAY_KEY_NAME = {
  13: "enter", 27: "esc", 8: "back", 9: "tab", 32: "space",
  37: "left", 38: "up", 39: "right", 40: "down",
  46: "del", 36: "home", 35: "end", 33: "pageup", 34: "pagedown", 45: "insert",
};

function vkFromEvent(e) {
  const code = e.code || "";
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);            // 'A' = 65
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);          // '0' = 48
  if (/^Numpad[0-9]$/.test(code)) return 96 + parseInt(code.slice(6), 10);
  if (/^F[0-9]{1,2}$/.test(code)) return 111 + parseInt(code.slice(1), 10);
  if (VK_BY_CODE[code]) return VK_BY_CODE[code];
  if (VK_BY_KEY[e.key]) return VK_BY_KEY[e.key];
  if (e.keyCode) return e.keyCode;                                   // 兜底（老浏览器/输入法）
  return 0;
}

class DesktopRtcCard extends HTMLElement {
  static getStubConfig() {
    return {};
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "entity_id", required: true, selector: { entity: { filter: { domain: "notify" } } } },
        {
          name: "prefer",
          selector: {
            select: {
              options: [
                { value: "auto", label: "自动：先试 P2P，失败降级中转" },
                { value: "relay", label: "只用 HA 中转" },
              ],
            },
          },
        },
        { name: "monitor", selector: { number: { min: 0, max: 7, mode: "box" } } },
        { name: "ice_servers", selector: { object: {} } },
        { name: "local_cursor", selector: { boolean: {} } },
        {
          name: "input_mode",
          selector: {
            select: {
              options: [
                { value: "trackpad", label: "触摸板模式：滑动＝相对移动鼠标（手指不挡箭头）" },
                { value: "direct", label: "直接触摸：手指点哪指针就去哪" },
                { value: "auto", label: "自适应：手机触屏用触摸板，电脑鼠标照旧" },
              ],
            },
          },
        },
        { name: "sensitivity", selector: { number: { min: 0.3, max: 4, step: 0.1, mode: "slider" } } },
      ],
      computeLabel: (schema) => {
        switch (schema.name) {
          case "entity_id": return "通知实体";
          case "prefer": return "传输方式";
          case "monitor": return "默认显示器（0 = 主屏）";
          case "ice_servers": return "STUN 服务器（可选，JSON 数组）";
          case "local_cursor": return "触屏显示本地预测光标（默认开）";
          case "input_mode": return "触屏输入模式";
          case "sensitivity": return "触摸板灵敏度（默认 1 = 手指 1px 走 1 画面 px）";
          default: return undefined;
        }
      },
    };
  }

  setConfig(config) {
    if (!config) throw new Error("Invalid config");
    if (!config.entity_id) throw new Error("entity_id is required");
    this._config = config;

    /* 连接状态 */
    this._session = null;
    this._pc = null;
    this._dc = null;
    this._unsub = null;
    this._device = null;
    this._status = "未连接";
    this._online = false;
    this._mode = null;               // null | "p2p" | "relay"
    this._degraded = false;
    this._degrading = false;         // 降级只执行一次（多个失败信号会同时到）

    this._pendingCandidates = [];
    this._remoteReady = false;
    this._answerTimer = null;
    this._p2pTimer = null;
    this._retryTimer = null;         // 直连断开后的重试
    this._p2pTries = 0;              // 连续重试次数，成功连上后归零
    this._upgradeTimer = null;       // 中转期间后台尝试升级回直连
    this._upgradeTries = 0;
    this._upgrading = false;

    /* 画面 */
    this._monitors = [];
    this._monitor = Number.isInteger(config.monitor) ? config.monitor : 0;
    this._frames = 0;
    this._bytes = 0;
    this._fps = 0;
    this._kbps = 0;
    this._width = 0;
    this._height = 0;
    this._desktopW = 0;              // 目标屏真实分辨率（中转坐标换算用）
    this._desktopH = 0;
    this._decoding = false;
    this._img = null;

    /* 中转 */
    this._relayUnsub = null;
    this._relayKeep = null;
    this._relayFrameTimer = null;
    this._viewerId = null;
    this._relayLastMoveAt = 0;

    /* 输入 */
    this._inputMode = config.input_mode === "direct" ? "direct" : "trackpad";   // auto / 未配置 = 触摸板
    this._sens = Number(config.sensitivity) > 0 ? Math.min(4, Math.max(0.3, Number(config.sensitivity))) : 1;
    this._lastMoveAt = 0;
    this._relAccX = 0;                // 中转相对移动的取整余量
    this._relAccY = 0;
    this._pointers = new Map();       // 触屏活动指针
    this._single = null;
    this._multi = null;
    this._longPress = null;
    this._lastTap = null;
    this._zoom = 1;
    this._cursorTimer = null;

    this._statsTimer = null;
    this._secureDesktop = false;
    this._pathLan = null;          // true=局域网直连，false/null=跨网 P2P
    this._pathDesc = null;         // 选中的候选对地址，排查用

    this.render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first && this._root) {
      this._refreshDevice();
      this._updateUI();
    }
  }

  connectedCallback() { this.render(); }

  disconnectedCallback() {
    this.disconnect(true);
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
  }

  /* ------------------------------------------------------------------ 渲染 */

  render() {
    if (this._root) { this._updateUI(); return; }

    this._root = document.createElement("ha-card");
    this._root.style.overflow = "hidden";
    this.appendChild(this._root);

    this._root.innerHTML = `
      <div id="hdr" style="display:flex;align-items:center;gap:8px;padding:10px 12px 8px;
          background:var(--card-background-color,#1c1c1c);">
        <div style="flex:1;min-width:0;">
          <div id="nameEl" style="font-size:14px;font-weight:600;color:var(--primary-text-color,#fff);
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
          <div id="statusEl" style="font-size:11px;color:var(--secondary-text-color,#9aa);margin-top:1px;
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">未连接</div>
        </div>
        <span id="txBadge" style="display:none;font-size:10px;padding:3px 7px;border-radius:6px;
            white-space:nowrap;flex:0 0 auto;"></span>
        <button id="btnConnect" style="flex:0 0 auto;padding:7px 14px;border:none;border-radius:16px;font-size:12px;
            font-weight:500;cursor:pointer;background:var(--primary-color,#03a9f4);color:#fff;
            box-shadow:0 2px 6px rgba(0,0,0,0.2);">连接</button>
      </div>

      <div id="screenWrap" tabindex="0" style="position:relative;width:100%;background:#000;min-height:118px;
          outline:none;touch-action:none;-webkit-user-select:none;user-select:none;cursor:crosshair;
          line-height:0;overflow:hidden;">
        <canvas id="canvas" width="640" height="360"
          style="width:100%;height:auto;display:none;background:#000;transform-origin:center center;"></canvas>
        <canvas id="cursorLayer" width="640" height="360"
          style="position:absolute;left:0;top:0;width:100%;height:auto;pointer-events:none;display:none;z-index:2;"></canvas>
        <div id="localCursor" style="position:absolute;width:16px;height:16px;margin:-8px 0 0 -8px;
            border:2px solid rgba(255,255,255,0.75);border-radius:50%;background:rgba(255,255,255,0.12);
            box-shadow:0 0 0 1px rgba(0,0,0,0.5);pointer-events:none;display:none;z-index:3;
            transition:opacity 260ms ease-out;opacity:1;"></div>
        <div id="hintEl" style="position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);
            color:#9aa;font-size:12px;line-height:1.5;text-align:center;padding:0 16px;
            pointer-events:none;">未连接</div>
        <div id="secBadge" style="display:none;position:absolute;left:8px;right:8px;top:8px;padding:4px 8px;
            border-radius:6px;background:rgba(255,152,0,0.85);color:#fff;font-size:11px;line-height:1.4;z-index:4;">
          锁屏中：正在显示 Windows 登录界面，可输入密码
        </div>
      </div>

      <div id="footBar" style="display:flex;align-items:center;gap:8px;padding:6px 10px 8px;
          background:var(--card-background-color,#1c1c1c);">
        <div id="monBar" style="display:none;flex:1;min-width:0;gap:6px;overflow-x:auto;padding-bottom:2px;"></div>
        <span id="footEl" style="flex:0 1 auto;font-size:11px;color:var(--secondary-text-color,#9aa);
            white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;">未连接</span>
        <button id="btnKeys" title="键盘" style="flex:0 0 auto;width:38px;height:34px;border-radius:9px;
            border:1px solid rgba(127,127,127,0.25);background:rgba(127,127,127,0.12);
            color:var(--primary-text-color,#ddd);font-size:15px;line-height:1;cursor:pointer;">⌨</button>
        <button id="btnFull" title="全屏" style="flex:0 0 auto;width:38px;height:34px;border-radius:9px;
            border:1px solid rgba(127,127,127,0.25);background:rgba(127,127,127,0.12);
            color:var(--primary-text-color,#ddd);font-size:15px;line-height:1;cursor:pointer;">⛶</button>
      </div>

      <div id="keyPanel" style="display:none;padding:8px 10px 10px;background:var(--card-background-color,#1c1c1c);">
        <textarea id="txtInput" rows="2" placeholder="输入文字（支持中文，回车换行也会发送）"
          style="width:100%;box-sizing:border-box;border-radius:8px;padding:8px;font-size:13px;
          background:rgba(127,127,127,0.12);color:var(--primary-text-color,#e0e0e0);
          border:1px solid rgba(127,127,127,0.25);resize:vertical;"></textarea>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
          <button data-key="27" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">Esc</button>
          <button data-key="13" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">Enter</button>
          <button data-key="9" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">Tab</button>
          <button data-key="8" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">退格</button>
          <button data-key="46" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">Del</button>
          <button data-combo="ctrl,c" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">复制</button>
          <button data-combo="ctrl,v" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">粘贴</button>
          <button data-key="37" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">←</button>
          <button data-key="38" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">↑</button>
          <button data-key="40" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">↓</button>
          <button data-key="39" style="padding:7px 12px;border:none;border-radius:8px;font-size:12px;cursor:pointer;
              background:rgba(127,127,127,0.18);color:var(--secondary-text-color,#ddd);">→</button>
        </div>
      </div>
    `;

    this._canvas = this._root.querySelector("#canvas");
    this._ctx = this._canvas.getContext("2d");
    this._wrap = this._root.querySelector("#screenWrap");
    this._monBar = this._root.querySelector("#monBar");
    this._secBadge = this._root.querySelector("#secBadge");
    this._txBadge = this._root.querySelector("#txBadge");
    this._hint = this._root.querySelector("#hintEl");
    this._nameEl = this._root.querySelector("#nameEl");
    this._statusEl = this._root.querySelector("#statusEl");
    this._footEl = this._root.querySelector("#footEl");
    this._btnConnect = this._root.querySelector("#btnConnect");
    this._btnFull = this._root.querySelector("#btnFull");
    this._btnKeys = this._root.querySelector("#btnKeys");
    this._cursorEl = this._root.querySelector("#localCursor");
    this._curLayer = this._root.querySelector("#cursorLayer");
    this._curCtx = this._curLayer ? this._curLayer.getContext("2d") : null;
    this._keyPanel = this._root.querySelector("#keyPanel");
    this._txtInput = this._root.querySelector("#txtInput");

    this._bindTap(this._btnConnect, () => (this._mode ? this.disconnect() : this.connect()));
    this._bindTap(this._btnFull, () => this._toggleFullscreen());

    // 悬浮层（锁屏提示）压在画面内，别让它的点击被画面手势吃掉
    for (const sel of ["#secBadge"]) {
      const el = this._root.querySelector(sel);
      if (el) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("pointerup", (e) => e.stopPropagation());
      }
    }
    this._bindTap(this._root.querySelector("#btnKeys"), () => {
      const show = this._keyPanel.style.display === "none";
      this._keyPanel.style.display = show ? "block" : "none";
      if (show) this._txtInput.focus();
    });

    // 特殊键 / 组合键按钮
    this._root.querySelectorAll("button[data-key]").forEach((btn) => {
      this._bindTap(btn, () => this._tapKey(parseInt(btn.dataset.key, 10)));
    });
    this._root.querySelectorAll("button[data-combo]").forEach((btn) => {
      btn.onclick = () => this._hotkey(btn.dataset.combo.split(","));
    });

    // 文本输入：整段发过去逐字符注入，中文/标点都能进
    // 输入法组合期间（拼音还没上屏）不发，否则会把拼音字母当文字打过去
    let composing = false;
    this._txtInput.addEventListener("compositionstart", () => { composing = true; });
    this._txtInput.addEventListener("compositionend", (e) => {
      composing = false;
      if (e.data) this._input({ a: "text", s: e.data });
      this._txtInput.value = "";
    });
    this._txtInput.addEventListener("input", () => {
      if (composing) return;
      const v = this._txtInput.value;
      if (!v) return;
      this._txtInput.value = "";
      this._input({ a: "text", s: v });
    });

    this._bindInput();
    this._refreshDevice();
    this._updateUI();
  }

  /**
   * 按钮统一入口。父级（地盘的 action-handler 之类）有时会在 pointerdown 时
   * 抓走指针捕获，导致 pointerup / click 都收不到，表现就是「点了没反应」。
   * 所以：pointerdown 就执行，并且 stopPropagation 阻止上层再抢；click 作为兜底，
   * 400ms 去抖防止同一按触发两次。
   */
  _bindTap(el, fn) {
    if (!el) return;
    let last = 0;
    const run = (e) => {
      const now = Date.now();
      if (now - last < 400) return;
      last = now;
      try { fn(); } catch (err) { console.error("[rtc-card] 按钮执行出错", err); }
    };
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      run(e);
    });
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      run(e);
    });
  }

  _refreshDevice() {
    const ent = this._hass?.entities?.[this._config.entity_id];
    const dev = ent?.device_id ? this._hass?.devices?.[ent.device_id] : null;
    this._device = dev?.name || null;   // 注册名，与桌面端事件里的 device 字段对齐

    if (this._nameEl && this._hass) {
      const name = dev?.name_by_user || dev?.name || this._config.entity_id.replace(/^notify\./, "");
      this._nameEl.textContent = name;
    }
  }

  _isDesktopOnline() {
    const ent = this._hass?.entities?.[this._config.entity_id];
    if (!ent?.device_id) return false;
    const now = Date.now();
    for (const [id, e] of Object.entries(this._hass.entities)) {
      if (e.device_id !== ent.device_id) continue;
      const state = this._hass.states[id];
      if (!state) continue;
      if (now - new Date(state.last_updated).getTime() < 120000) return true;
    }
    return false;
  }

  _updateUI() {
    if (!this._root) return;

    const online = this._hass ? this._isDesktopOnline() : false;
    this._online = online;

    this._renderMonitors();

    if (this._statusEl) this._statusEl.textContent = this._status;
    if (this._statusEl && this._mode === "p2p" && this._status.indexOf("已连接") === 0) {
      this._statusEl.textContent = this._pathLan === true ? "已连接（局域网直连）" : "已连接（P2P 直连）";
    }
    if (this._btnConnect) {
      this._btnConnect.textContent = this._mode ? "断开" : "连接";
      this._btnConnect.style.background = this._mode
        ? "rgba(127,127,127,0.25)"
        : "var(--primary-color,#03a9f4)";
      this._btnConnect.style.color = this._mode ? "var(--secondary-text-color,#aaa)" : "#fff";
      // 心跳靠实体 last_updated 判断，断蓝牙、句柄停更都会让它变成"离线"，
      // 但此时点连接其实照样能连上——所以按钮永不置灰，只做淡显提示。
      this._btnConnect.disabled = false;
      this._btnConnect.style.opacity = !this._mode && !online ? "0.8" : "1";
    }
    if (this._btnFull) this._btnFull.style.display = "inline-block";
    if (this._btnKeys) this._btnKeys.style.display = this._mode ? "inline-block" : "none";
    // 没有画面时把 canvas 收起来，只留一块 118px 的占位，避免卡片下方拖出一大片黑
    if (this._canvas) this._canvas.style.display = this._width ? "block" : "none";
    if (this._curLayer) this._curLayer.style.display = this._width ? "block" : "none";
    // 占位不要用纯黑：空闲时换成浅灰底 + 灰字，看起来是「等待区」而不是一块黑窟窿
    if (this._wrap) {
      this._wrap.style.background = this._width ? "#000" : "rgba(127,127,127,0.10)";
      this._wrap.style.cursor = this._width ? "crosshair" : "default";
    }

    if (this._txBadge) {
      if (this._mode === "p2p") {
        this._txBadge.style.display = "inline-block";
        this._txBadge.textContent = this._pathLan === true ? "局域网直连" : "P2P 直连";
        this._txBadge.style.background = "rgba(76,175,80,0.18)";
        this._txBadge.style.color = "#81c784";
      } else if (this._mode === "relay") {
        this._txBadge.style.display = "inline-block";
        this._txBadge.textContent = "中转·低帧";
        this._txBadge.style.background = "rgba(255,152,0,0.16)";
        this._txBadge.style.color = "#ffb74d";
      } else {
        this._txBadge.style.display = "none";
      }
    }

    if (this._hint) {
      this._hint.style.display = this._width ? "none" : "block";
      this._hint.style.color = this._width ? "#9aa" : "var(--secondary-text-color,#727272)";
      if (!this._width) {
        this._hint.textContent = this._mode === "p2p"
          ? "正在协商 P2P 连接…"
          : this._mode === "relay"
            ? "正在启动中转画面…"
            : online
              ? (this._inputMode === "trackpad"
                  ? "点击「连接」开始远程控制 · 触摸板模式"
                  : "点击「连接」开始远程控制 · 直接触摸")
              : "桌面应用未连接";
      }
    }

    if (this._footEl) {
      const parts = [];
      if (this._width) parts.push(`${this._width}×${this._height}`);
      if (this._fps) parts.push(`${this._fps}fps`);
      if (this._kbps) parts.push(`${this._kbps}kbps`);
      if (this._mode === "relay") parts.push("中转");
      // 直连时把 ICE 选中的候选对一起显示：type ip ↔ type ip，便于确认是局域网还是公网打洞
      if (this._mode === "p2p" && this._pathDesc) parts.push(this._pathDesc);
      this._footEl.textContent = parts.length ? parts.join(" · ") : "未连接";
    }
  }

  /** 锁屏接管时的界面：收起切屏条（安全桌面只有主屏），显示一条提示。 */
  _updateSecureUI() {
    if (this._secBadge) this._secBadge.style.display = this._secureDesktop ? "block" : "none";
    if (this._secureDesktop) {
      if (this._monBar) this._monBar.style.display = "none";
      return;
    }
    this._monSig = null;
    this._renderMonitors();
  }

  _renderMonitors() {
    if (!this._monBar) return;

    const list = this._monitors || [];
    if (list.length < 2 || !this._mode || this._secureDesktop) {
      this._monBar.style.display = "none";
      this._monSig = null;
      return;
    }

    const sig = list.map((m) => m.index).join(",") + "@" + this._monitor + "@" + this._mode;
    if (sig === this._monSig) return;
    this._monSig = sig;

    this._monBar.style.display = "flex";
    this._monBar.innerHTML = list
      .map((m) => {
        const active = m.index === this._monitor;
        const label = `屏${m.index + 1}${m.primary ? "（主）" : ""} ${m.width}×${m.height}`;
        return `<button data-mon="${m.index}" style="padding:6px 12px;border:none;border-radius:8px;
          font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;
          background:${active ? "var(--primary-color,#03a9f4)" : "rgba(127,127,127,0.18)"};
          color:${active ? "#fff" : "var(--secondary-text-color,#aaa)"};">${label}</button>`;
      })
      .join("");

    this._monBar.querySelectorAll("button[data-mon]").forEach((btn) => {
      btn.onclick = () => this._switchMonitor(parseInt(btn.dataset.mon, 10));
    });
  }

  _switchMonitor(i) {
    if (!Number.isInteger(i) || i === this._monitor) return;
    this._monitor = i;

    // 先把本地画布清掉：切屏瞬间桌面端可能还在推旧屏的帧
    if (this._ctx && this._canvas) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    this._width = 0;
    this._height = 0;

    if (this._mode === "p2p") {
      this._p2pSend({ a: "mon", i });
    } else if (this._mode === "relay") {
      // 中转链路的屏号写在 notify 的 title 里，只能停掉再按新屏号重新开
      this._relayCmd("screen.stream_stop", `${this._viewerId || ""}`);
      this._relayCmd("screen.stream_start");
      this._armRelayFrameTimeout();
    }

    this._monSig = null;
    this._renderMonitors();
    this._updateUI();
  }

  /* -------------------------------------------------------------- 连接建立 */

  _newSessionId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  _setStatus(text) {
    this._status = text;
    this._updateUI();
  }

  async connect() {
    if (!this._hass || this._mode) return;
    this._refreshDevice();

    this._frames = 0;
    this._bytes = 0;
    this._width = 0;
    this._height = 0;
    this._fps = 0;
    this._kbps = 0;
    this._secureDesktop = false;
    this._degraded = false;
    this._degrading = false;

    if (this._config.prefer === "relay") {
      await this._startRelay("按配置走 HA 中转");
      return;
    }
    await this._startP2P();
  }

  /* ---------- 传输 A：P2P ---------- */

  async _startP2P() {
    this._session = this._newSessionId();
    this._pendingCandidates = [];
    this._remoteReady = false;

    this._setStatus("订阅信令…");
    await this._subscribeSignal();

    const pc = new RTCPeerConnection({
      iceServers: this._config.ice_servers || RTC_DEFAULT_ICE,
      bundlePolicy: "max-bundle",
    });
    this._pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this._fireSignal({ kind: "candidate", candidate: e.candidate.candidate, mid: e.candidate.sdpMid });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!this._pc) return;
      switch (pc.connectionState) {
        case "connecting": this._setStatus("建立直连…"); break;
        case "connected":
          if (this._mode === "p2p") this._setStatus("已连接（P2P 直连）");
          this._probePath(0);
          break;
        case "disconnected": if (this._mode === "p2p") this._setStatus("连接中断，正在尝试恢复…"); break;
        case "failed": this._degrade("直连失败（NAT 打不通）"); break;
        case "closed": break;
      }
    };

    const dc = pc.createDataChannel("ctl", { ordered: true });
    this._dc = dc;
    dc.binaryType = "arraybuffer";
    dc.onopen = () => {
      if (this._mode === "relay") {          // 中转期间后台升级成功 → 收掉中转
        this._stopRelay();
        this._clearUpgradeTimer();
      }
      this._mode = "p2p";
      this._p2pTries = 0;
      this._clearP2PTimers();
      this._setStatus("已连接（P2P 直连）");
      this._startStats();
      this._probePath();
      // 通道一开就把选中的显示器告诉桌面端，避免先闪一帧主屏
      this._p2pSend({ a: "mon", i: this._monitor });
      this._updateUI();
    };
    dc.onclose = () => {
      if (this._mode === "p2p") this._degrade("P2P 通道已关闭");
    };
    dc.onmessage = (e) => {
      // 文本帧 = 桌面端主动推的状态（目前是鼠标坐标），二进制才是画面
      if (typeof e.data === "string") {
        this._onTextMsg(e.data);
        return;
      }
      this._onBinaryFrame(e.data);
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this._setStatus("等待桌面端应答…");
      // 带上 source:"screen"，桌面端据此开屏幕会话（摄像头卡带的是 "camera"，两条会话并存）
      await this._fireSignal({ kind: "offer", sdp: pc.localDescription.sdp, source: "screen" });
    } catch (e) {
      this._degrade(`创建 offer 失败：${e?.message || e}`);
      return;
    }

    // 两道超时：先 10s 等应答（桌面端没收到信令），再 15s 等通道打开（NAT 打不通）
    this._answerTimer = setTimeout(() => {
      if (this._mode !== "p2p" && !this._remoteReady) {
        this._degrade("桌面端无应答（检查桌面应用是否在线、令牌是否为管理员）");
      }
    }, ANSWER_TIMEOUT_MS);

    this._p2pTimer = setTimeout(() => {
      if (this._mode !== "p2p") this._degrade("直连超时");
    }, P2P_TIMEOUT_MS);

    this._updateUI();
  }

  async _subscribeSignal() {
    if (!this._hass?.connection || this._unsub) return;
    this._unsub = await this._hass.connection.subscribeEvents(
      (ev) => this._onSignal(ev),
      RTC_SIGNAL_EVENT
    );
  }

  _onSignal(ev) {
    const d = (ev && ev.data) || {};
    if (d.from !== "pc") return;
    if (!this._session || d.session !== this._session) return;
    if (this._device && d.device && d.device !== this._device) return;

    const pc = this._pc;
    if (!pc) return;

    switch (d.kind) {
      case "answer": {
        if (!d.sdp) return;
        this._remoteReady = true;
        if (this._answerTimer) { clearTimeout(this._answerTimer); this._answerTimer = null; }
        pc.setRemoteDescription({ type: "answer", sdp: d.sdp })
          .then(() => {
            for (const c of this._pendingCandidates) this._addCandidate(c);
            this._pendingCandidates = [];
            this._setStatus("协商完成，等待通道打开…");
          })
          .catch((e) => this._degrade(`应用 answer 失败：${e?.message || e}`));
        break;
      }
      case "candidate": {
        const c = { candidate: d.candidate, sdpMid: d.mid ?? "0", sdpMLineIndex: 0 };
        if (this._remoteReady) this._addCandidate(c);
        else this._pendingCandidates.push(c);
        break;
      }
      case "state": {
        if (Array.isArray(d.monitors) && d.monitors.length) {
          this._monitors = this._normalizeMonitors(d.monitors);
          if (this._monitor >= this._monitors.length) this._monitor = 0;
          this._monSig = null;
        }
        if (d.state === "failed") this._degrade("桌面端报告直连失败");
        break;
      }
      case "bye": {
        this._degrade("桌面端结束了会话");
        break;
      }
    }
  }

  /**
   * 读 ICE 选中的那条候选对，判断实际走的是哪一级：
   *   host ↔ host       → 局域网直连（同一网段 / 同 WiFi，不经过任何路由器打洞）
   *   含 srflx/prflx   → 跨网 P2P（STUN 打洞成功）
   * 只做显示，连接过程本身不受影响；拿不到统计项就退回“P2P 直连”。
   */
  async _probePath(attempt) {
    const pc = this._pc;
    if (!pc || typeof pc.getStats !== "function") return;
    const n = attempt || 0;
    try {
      const stats = await pc.getStats();
      const cands = {};
      let pair = null;
      let anySucceeded = null;
      let pairCount = 0;
      let succCount = 0;
      const typeBag = [];
      stats.forEach((r) => {
        if (r.type === "local-candidate" || r.type === "remote-candidate") cands[r.id] = r;
        if (r.type === "candidate-pair") {
          pairCount++;
          if (r.state === "succeeded") {
            succCount++;
            if (r.nominated || r.selected) pair = r;
            anySucceeded = anySucceeded || r;
          }
        }
      });
      pair = pair || anySucceeded;
      if (!pair) {
        // 数据通道刚打开时统计里可能还没有候选对，隔一会儿再问几次
        this._pathDesc = `pairs=${pairCount} succ=${succCount} cands=${Object.keys(cands).length}`;
        if (n < 6 && this._mode === "p2p") setTimeout(() => this._probePath(n + 1), 1200);
        this._updateUI();
        return;
      }

      const l = cands[pair.localCandidateId];
      const r = cands[pair.remoteCandidateId];
      if (!l || !r) {
        if (n < 6 && this._mode === "p2p") setTimeout(() => this._probePath(n + 1), 1200);
        return;
      }

      const lType = l.candidateType || "";
      const rType = r.candidateType || "";
      const lAddr = l.address || l.ip || "";
      const rAddr = r.address || r.ip || "";
      // 判定「局域网直连」：只要能用的对端地址是私有地址（10./172.16-31./192.168./fe80/fc/::1），
      // 那这条链路一定走的是同一个内网（同机、同网段、内网 VPN 都算），公网打洞不可能拿到私有地址。
      // 只认 host↔host 太严：本机浏览器自己常被判成 prflx（对端的包先到，自己的候选反被打回来）。
      const lan = this._isLanAddr(rAddr);
      this._pathLan = lan;
      this._pathDesc = rAddr ? `对端 ${rAddr}` : `${lType} ↔ ${rType}`;
      if (this._mode === "p2p") {
        this._setStatus(lan ? "已连接（局域网直连）" : "已连接（P2P 直连）");
      }
    } catch (e) {
      /* 忽略：老内核没有这些统计项 */
    }
    this._updateUI();
  }

  /** 私有/内网地址判断：命中就说明这条链路没出公网。 */
  _isLanAddr(addr) {
    if (!addr) return false;
    const a = String(addr).toLowerCase().replace(/^\[|\]$/g, "");
    if (a === "::1" || a === "0:0:0:0:0:0:0:1") return true;
    if (a.startsWith("fe80:") || a.startsWith("fc") || a.startsWith("fd")) return true;
    const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return false;
    const [p1, p2] = [Number(m[1]), Number(m[2])];
    if (p1 === 10) return true;
    if (p1 === 192 && p2 === 168) return true;
    if (p1 === 172 && p2 >= 16 && p2 <= 31) return true;
    if (p1 === 169 && p2 === 254) return true;
    return false;
  }

  _addCandidate(c) {
    try {
      Promise.resolve(this._pc.addIceCandidate(c)).catch(() => { /* 单条候选失败不影响整体 */ });
    } catch (e) { /* ignore */ }
  }

  _clearP2PTimers() {
    if (this._answerTimer) { clearTimeout(this._answerTimer); this._answerTimer = null; }
    if (this._p2pTimer) { clearTimeout(this._p2pTimer); this._p2pTimer = null; }
  }

  _stopP2P() {
    this._clearP2PTimers();
    if (this._dc) {
      try { this._dc.close(); } catch (e) { /* ignore */ }
      this._dc = null;
    }
    if (this._pc) {
      try { this._pc.close(); } catch (e) { /* ignore */ }
      this._pc = null;
    }
    if (this._unsub) {
      try { this._unsub(); } catch (e) { /* ignore */ }
      this._unsub = null;
    }
  }

  /** P2P 打不通 → 先重试直连，几次都失败才降级到 HA 中转（转只有 640×360，能直连就别待在那） */
  async _degrade(reason) {
    if (this._mode === "relay" || this._degrading || this._retryTimer || this._upgrading) return;

    if (this._p2pTries < 3 && this._config.prefer !== "relay") {
      this._p2pTries++;
      this._setStatus(`${reason} · 第 ${this._p2pTries} 次重连…`);
      const wait = 1000 * this._p2pTries;
      this._retryTimer = setTimeout(() => {
        this._retryTimer = null;
        if (this._mode) return;
        this._startP2P();
      }, wait);
      if (this._session) this._fireSignal({ kind: "bye" });
      this._session = null;
      this._stopP2P();
      return;
    }

    this._degrading = true;

    if (this._session) this._fireSignal({ kind: "bye" });
    this._session = null;
    this._stopP2P();
    this._degraded = true;

    await this._startRelay(reason);
  }

  /* ---------- 传输 B：HA 中转 ---------- */

  async _startRelay(reason) {
    this._mode = "relay";
    this._viewerId = this._newSessionId();
    this._setStatus(reason ? `${reason} → 切到中转模式` : "启动中转画面…");
    this._width = 0;                       // 降级时可能还留着 P2P 的分辨率，清了才能判断「中转无画面」
    this._height = 0;
    this._updateUI();

    await this._subscribeRelay();
    await this._relayCmd("screen.stream_start");
    this._relayKeep = setInterval(() => this._relayCmd("screen.stream_keepalive"), KEEPALIVE_MS);
    this._armRelayFrameTimeout();
    this._startStats();
    // 桌面端重启这类断线，中转能立刻续上命，但画质只有 640×360；
    // 后台继续每 20 秒试一次直连，通了就悄悄切回去。
    if (this._upgradeTimer) clearInterval(this._upgradeTimer);
    this._upgradeTries = 0;
    this._upgradeTimer = setInterval(() => this._tryUpgrade(), UPGRADE_MS);
  }

  async _tryUpgrade() {
    if (this._mode !== "relay" || this._upgrading || this._upgradeTries >= 6) return;
    this._upgradeTries++;
    this._upgrading = true;
    try {
      await this._startP2P();
    } catch (e) { /* 升级失败不影响中转 */ }
    setTimeout(() => {
      this._upgrading = false;
      if (this._mode !== "p2p") this._stopP2P();   // 没连上就收掉这次试探，中转继续
    }, 8000);
  }

  async _subscribeRelay() {
    if (!this._hass?.connection || this._relayUnsub) return;
    this._relayUnsub = await this._hass.connection.subscribeEvents(
      (ev) => this._onRelayEvent(ev),
      STREAM_EVENT
    );
  }

  _armRelayFrameTimeout() {
    if (this._relayFrameTimer) clearTimeout(this._relayFrameTimer);
    this._relayFrameTimer = setTimeout(() => {
      if (this._mode === "relay" && !this._width) {
        this._setStatus("中转无画面：检查桌面端在线、已登录 HA");
      }
    }, RELAY_FRAME_TIMEOUT_MS);
  }

  _onRelayEvent(ev) {
    if (this._mode !== "relay") return;
    const d = (ev && ev.data) || {};
    if (this._device && d.device && d.device !== this._device) return;

    if (Array.isArray(d.monitors) && d.monitors.length) {
      const list = this._normalizeMonitors(d.monitors);
      if (list.length !== this._monitors.length) {
        this._monitors = list;
        if (this._monitor >= this._monitors.length) this._monitor = 0;
        this._monSig = null;
        this._renderMonitors();
      }
    }

    if (d.source !== "screen") return;
    if (d.monitor !== undefined && d.monitor !== this._monitor) return;

    if (d.desktop_width && d.desktop_height) {
      this._desktopW = d.desktop_width;      // 目标屏真实分辨率，坐标换算用
      this._desktopH = d.desktop_height;
    }

    // 中转模式也会把指针坐标捎下来（桌面端抓屏同样抓不到硬件光标）
    if (typeof d.cursor_x === "number" && typeof d.cursor_y === "number") {
      this._onCursorMsg({
        x: d.cursor_x,
        y: d.cursor_y,
        w: d.cursor_w || d.width || this._desktopW || 0,
        h: d.cursor_h || d.height || this._desktopH || 0,
        v: d.cursor_v ? 1 : 0,
        m: d.monitor
      });
    }

    if (!d.image) return;

    if (this._relayFrameTimer) { clearTimeout(this._relayFrameTimer); this._relayFrameTimer = null; }
    this._frames++;
    this._kbps = Math.round((d.image.length / 1024) * 8 * (d.fps || 3));   // base64 字符数 ≈ 字节，够用的估算

    const w = d.width || this._canvas.width;
    const h = d.height || this._canvas.height;
    if (this._canvas.width !== w || this._canvas.height !== h) {
      this._canvas.width = w;
      this._canvas.height = h;
      this._sizeCursorLayer(w, h);
    }

    if (!this._img) this._img = new Image();
    const img = this._img;
    const onload = () => {
      try { this._ctx.drawImage(img, 0, 0, w, h); } catch (e) { /* ignore */ }
      if (!this._width) {
        this._width = w;
        this._height = h;
        this._updateUI();
      }
    };
    img.onload = onload;
    img.onerror = () => { /* 单帧损坏忽略 */ };
    img.src = `data:image/${d.format || "webp"};base64,${d.image}`;

    if (this._status !== "已连接（中转模式）") this._setStatus("已连接（中转模式）");
  }

  /**
   * 发一条中转命令。
   * message 只能是命令名（CommandService 用它做 switch），参数必须放 title——
   * 老的 notify 通道就是这么分的：message="mouse.move", title="500,300"。
   * args 为空时用推流描述符 `screen,<viewerId>,<monitor>`（screen.* 命令靠它定位推流）。
   */
  _relayCmd(command, args) {
    if (!this._hass) return Promise.resolve();
    const title = args === undefined
      ? `screen,${this._viewerId || ""},${this._monitor}`
      : args;
    try {
      return this._hass.callService("notify", "send_message", {
        entity_id: this._config.entity_id,
        title,
        message: command,
      }, undefined, false).catch(() => { /* 命令通道失败不应打断画面 */ });
    } catch (e) {
      return Promise.resolve();
    }
  }

  _clearUpgradeTimer() {
    if (this._upgradeTimer) { clearInterval(this._upgradeTimer); this._upgradeTimer = null; }
    this._upgrading = false;
  }

  async _stopRelay() {
    this._clearUpgradeTimer();
    if (this._relayKeep) { clearInterval(this._relayKeep); this._relayKeep = null; }
    if (this._relayFrameTimer) { clearTimeout(this._relayFrameTimer); this._relayFrameTimer = null; }
    // 无条件发 stop：调用方在 disconnect 里已把 _mode 置空，这里再判 mode 会漏发，
    // 桌面端会一直推流到心跳超时才停。StreamStop 的 args[0] 就是 viewerId。
    this._relayCmd("screen.stream_stop", `${this._viewerId || ""}`);
    if (this._relayUnsub) {
      try { this._relayUnsub(); } catch (e) { /* ignore */ }
      this._relayUnsub = null;
    }
  }

  async disconnect(silent) {
    const mode = this._mode;
    this._mode = null;
    this._degrading = false;
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    this._p2pTries = 0;
    this._clearUpgradeTimer();
    this._stopStats();

    if (mode === "p2p") {
      const dc = this._dc;
      if (dc && dc.readyState === "open") {
        try { dc.send(JSON.stringify({ t: "bye" })); } catch (e) { /* ignore */ }
      }
      if (!silent && this._session) this._fireSignal({ kind: "bye" });
      this._session = null;
      this._stopP2P();
    } else if (mode === "relay") {
      await this._stopRelay();
    }

    this._clearP2PTimers();
    this._pathLan = null;
    this._pathDesc = null;
    this._width = 0;
    this._height = 0;
    this._fps = 0;
    this._kbps = 0;
    this._bytes = 0;
    this._secureDesktop = false;
    this._cursor = null;
    if (this._curCtx && this._curLayer) this._curCtx.clearRect(0, 0, this._curLayer.width, this._curLayer.height);
    if (this._ctx && this._canvas) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    if (this._secBadge) this._secBadge.style.display = "none";
    if (!silent) this._setStatus("未连接");
    this._updateUI();
  }

  /* ------------------------------------------------------------ 远端鼠标指针 */

  /**
   * 截屏抓不到系统鼠标（指针是硬件光标，不在桌面位图里），所以桌面端单独把坐标发过来，
   * 这里自己画箭头。坐标是「相对本屏左上角的物理像素」+ 本屏尺寸，按比例映射到画面即可。
   */
  _sizeCursorLayer(w, h) {
    if (!this._curLayer) return;
    if (this._curLayer.width !== w || this._curLayer.height !== h) {
      this._curLayer.width = w;
      this._curLayer.height = h;
    }
    this._cursorSpace = { w, h };   // 当前画面像素空间（用于兜底换算）
    if (this._cursor) this._drawCursor();
  }

  _onCursorMsg(msg) {
    this._cursor = {
      x: msg.x,
      y: msg.y,
      w: msg.w || 0,
      h: msg.h || 0,
      v: msg.v ? 1 : 0,
      m: typeof msg.m === "number" ? msg.m : this._monitor
    };
    this._drawCursor();
  }

  _drawCursor() {
    const layer = this._curLayer;
    const ctx = this._curCtx;
    if (!layer || !ctx) return;
    if (!this._cursorSpace) this._cursorSpace = { w: layer.width, h: layer.height };

    const L = layer.width;
    const H = layer.height;
    ctx.clearRect(0, 0, L, H);

    const c = this._cursor;
    if (!c || !c.v) return;
    if (typeof c.m === "number" && c.m !== this._monitor) return;   // 指针在别的屏上就别画
    if (!c.w || !c.h) return;

    const px = (c.x / c.w) * L;
    const py = (c.y / c.h) * H;

    // 箭头按画面宽度的固定比例画，换分辨率也不会忽大忽小
    const s = Math.max(0.75, Math.min(2.2, L / 900));
    const A = [
      [0, 0], [0, 17], [4.6, 12.6], [7.4, 18.6], [10.2, 17.2], [7.4, 11.4], [13.2, 11.4]
    ];

    ctx.save();
    ctx.translate(px, py);
    ctx.scale(s, s);
    ctx.beginPath();
    A.forEach(([ax, ay], i) => (i ? ctx.lineTo(ax, ay) : ctx.moveTo(ax, ay)));
    ctx.closePath();
    // 先描一圈黑边再填白，深色画面和浅色画面下都看得清
    ctx.strokeStyle = "rgba(0,0,0,0.85)";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.restore();
  }

  _onTextMsg(text) {
    if (!text || text.length > 512) return;
    let msg = null;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.a === "cur") this._onCursorMsg(msg);
  }

  /* -------------------------------------------------------------- 画面解码 */

  async _onBinaryFrame(data) {
    if (!(data instanceof ArrayBuffer)) return;   // 文本是给桌面端看的回执，这里不处理
    const buf = new Uint8Array(data);
    if (buf.length < 9 || buf[0] !== 0x01) return;

    const w = buf[1] | (buf[2] << 8);
    const h = buf[3] | (buf[4] << 8);
    if (!w || !h) return;

    // 第 5 字节是屏号：切屏瞬间桌面端可能还在推旧屏的帧，直接丢掉，别闪一下
    const mon = buf[5];
    // 第 7 字节 = 安全桌面标志：锁屏时画面来自 SYSTEM 代理，只有主屏、屏号恒为 0，
    // 所以这一路不能按屏号过滤（用户可能正停在屏2，否则会一帧都收不到）
    const secure = buf[7] === 0x01;
    if (!secure && mon !== this._monitor) return;

    if (secure !== this._secureDesktop) {
      this._secureDesktop = secure;
      this._updateSecureUI();
    }
    if (this._desktopW === 0) {
      this._desktopW = w;      // P2P 下坐标按归一化发，桌面端自己算真实分辨率，这里只做兜底
      this._desktopH = h;
    }

    this._frames++;
    this._bytes += buf.length;

    if (this._decoding) return;   // 解码跟不上就丢帧，避免堆积成延迟
    this._decoding = true;
    try {
      const blob = new Blob([data.slice(8)], { type: "image/jpeg" });
      let bitmap = null;
      if (typeof createImageBitmap === "function") {
        bitmap = await createImageBitmap(blob);
      } else {
        bitmap = await this._decodeViaImage(blob);
      }
      if (this._canvas.width !== w || this._canvas.height !== h) {
        this._canvas.width = w;
        this._canvas.height = h;
        this._sizeCursorLayer(w, h);
      }
      this._ctx.drawImage(bitmap, 0, 0, w, h);
      if (bitmap.close) bitmap.close();
      if (!this._width) {
        this._width = w;
        this._height = h;
        this._updateUI();
      }
    } catch (e) {
      // 单帧损坏忽略
    } finally {
      this._decoding = false;
    }
  }

  _decodeViaImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  _startStats() {
    this._stopStats();
    let lastFrames = this._frames;
    let lastBytes = this._bytes;
    this._statsTimer = setInterval(() => {
      this._fps = this._frames - lastFrames;
      lastFrames = this._frames;
      const delta = this._bytes - lastBytes;
      lastBytes = this._bytes;
      if (this._mode === "p2p") this._kbps = Math.round((delta / 1024) * 8);   // 每秒采一次样
      this._updateUI();
    }, 1000);
  }

  _stopStats() {
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
  }

  /* -------------------------------------------------------------- 输入：统一语义 */

  /**
   * 统一输入动作，两种传输各自翻译：
   *   { a:"move", x, y }        x/y 为画布内 0~1 归一化（绝对定位）
   *   { a:"rel", dx, dy }       相对位移（单位=目标屏像素，触摸板模式用）
   *   { a:"down"|"up", b }      b: 0 左 / 1 右 / 2 中
   *   { a:"click", b }          在当前指针位置点一下
   *   { a:"wheel", d }          d: 正 = 上滚，负 = 下滚
   *   { a:"key", v, down }      v: Windows 虚拟键码
   *   { a:"text", s }           整段文本
   *   { a:"mon", i }            切换显示器
   */
  _input(act) {
    if (this._mode === "p2p") this._p2pSend(act);
    else if (this._mode === "relay") this._relaySend(act);
  }

  _btnName(b) {
    return b === 1 ? "right" : b === 2 ? "middle" : "left";
  }

  _p2pSend(act) {
    const dc = this._dc;
    if (!dc || dc.readyState !== "open") return;

    let msg = null;
    switch (act.a) {
      case "move": msg = { t: "m", x: act.x, y: act.y }; break;
      case "rel": {
        const dx = Math.round(act.dx || 0);
        const dy = Math.round(act.dy || 0);
        if (!dx && !dy) return;
        msg = { t: "mr", dx, dy };
        break;
      }
      case "down": msg = { t: "d", b: act.b }; break;
      case "up": msg = { t: "u", b: act.b }; break;
      case "click": msg = { t: "c", b: act.b }; break;
      case "wheel": msg = { t: "w", d: act.d }; break;
      case "key": msg = { t: "k", v: act.v, d: act.down ? 1 : 0 }; break;
      case "text": msg = { t: "txt", s: act.s }; break;
      case "mon": msg = { t: "mon", i: act.i }; break;
    }
    if (msg) {
      try { dc.send(JSON.stringify(msg)); } catch (e) { /* ignore */ }
    }
  }

  _relaySend(act) {
    switch (act.a) {
      case "move": {
        const now = Date.now();
        if (now - this._relayLastMoveAt < RELAY_MOVE_MS) return;   // 每次移动都是一次服务调用，必须压频率
        this._relayLastMoveAt = now;
        const p = this._abs(act.x, act.y);
        this._relayCmd("mouse.move", `${p.x},${p.y}`);
        break;
      }
      case "rel": {
        // 相对移动：中转链路每 80ms 才发一次，先把零碎增量攒起来，避免小步抖动被丢
        this._relAccX += act.dx || 0;
        this._relAccY += act.dy || 0;
        const now = Date.now();
        if (now - this._relayLastMoveAt < RELAY_MOVE_MS) return;
        const dx = Math.round(this._relAccX);
        const dy = Math.round(this._relAccY);
        if (!dx && !dy) return;
        this._relayLastMoveAt = now;
        this._relAccX -= dx;
        this._relAccY -= dy;
        this._relayCmd("mouse.move_relative", `${dx},${dy}`);
        break;
      }
      case "down":
        this._relayCmd("mouse.down", this._btnName(act.b));
        break;
      case "up":
        this._relayCmd("mouse.up", this._btnName(act.b));
        break;
      case "click": {
        // at === false 表示「指针现在在哪就在哪点」，不要传坐标（触摸板模式）
        if (act.at === false) {
          this._relayCmd(`mouse.click_${this._btnName(act.b)}`, "");   // 参数留空 → 桌面端原地点击
          break;
        }
        const p = this._abs(this._lastPoint?.x ?? 0.5, this._lastPoint?.y ?? 0.5);
        this._relayCmd(`mouse.click_${this._btnName(act.b)}`, `${p.x},${p.y}`);
        break;
      }
      case "wheel":
        this._relayCmd("mouse.scroll", `${act.d}`);
        break;
      case "key": {
        if (!act.down) return;                       // keyboard.key 自带按下+抬起
        const name = RELAY_KEY_NAME[act.v];
        if (name) this._relayCmd("keyboard.key", name);
        break;
      }
      case "text":
        // keyboard.type 的参数原样取 title（不按逗号拆），所以文本里的逗号不影响
        this._relayCmd("keyboard.type", act.s.replace(/[\r\n]/g, " "));
        break;
      case "mon":
        break;                                       // 切屏由 _switchMonitor 单独处理
    }
  }

  /** 归一化坐标 → 目标屏绝对像素。中转链路必须用真实分辨率，帧是缩放过的小图。 */
  _abs(nx, ny) {
    const dw = this._desktopW || this._canvas.width;
    const dh = this._desktopH || this._canvas.height;
    return {
      x: Math.max(0, Math.min(dw - 1, Math.round(nx * (dw - 1)))),
      y: Math.max(0, Math.min(dh - 1, Math.round(ny * (dh - 1)))),
    };
  }

  _norm(e) {
    const rect = this._canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / Math.max(rect.width, 1);
    const y = (e.clientY - rect.top) / Math.max(rect.height, 1);
    const p = {
      x: x < 0 ? 0 : x > 1 ? 1 : x,
      y: y < 0 ? 0 : y > 1 ? 1 : y,
    };
    this._lastPoint = p;
    return p;
  }

  _tapKey(vk) {
    if (!vk) return;
    this._input({ a: "key", v: vk, down: true });
    this._input({ a: "key", v: vk, down: false });
  }

  /** 组合键：按顺序按下 → 松开（Ctrl+C 这种） */
  _hotkey(names) {
    // 按钮上写的是 ctrl/shift/alt，VK 表里叫 Control/Shift/Alt，这里做一层别名
    const alias = { ctrl: 17, control: 17, shift: 16, alt: 18, win: 91, meta: 91, esc: 27 };
    const vks = names.map((n) => alias[String(n).toLowerCase()]
      ?? VK_BY_KEY[n]
      ?? (String(n).length === 1 ? String(n).toUpperCase().charCodeAt(0) : 0));
    if (vks.some((v) => !v)) return;
    if (this._mode === "relay") {
      this._relayCmd("keyboard.hotkey", names.join(","));
      return;
    }
    for (const v of vks) this._input({ a: "key", v, down: true });
    for (const v of [...vks].reverse()) this._input({ a: "key", v, down: false });
  }

  /* -------------------------------------------------------------- 输入：绑定 */

  _bindInput() {
    const wrap = this._wrap;
    const canvas = this._canvas;

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("pointerdown", (e) => this._onPointerDown(e));
    canvas.addEventListener("pointermove", (e) => this._onPointerMove(e));
    canvas.addEventListener("pointerup", (e) => this._onPointerUp(e));
    canvas.addEventListener("pointercancel", (e) => this._onPointerUp(e));

    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      this._input({ a: "wheel", d: e.deltaY < 0 ? 1 : -1 });
    }, { passive: false });

    // 物理键盘（PC）：直接发键码；输入法上屏的整段文字走 txt
    wrap.addEventListener("keydown", (e) => {
      if (this._isTextTarget(e.target)) return;
      if (e.isComposing) return;
      const vk = vkFromEvent(e);
      if (!vk) return;
      e.preventDefault();
      this._input({ a: "key", v: vk, down: true });
    });

    wrap.addEventListener("keyup", (e) => {
      if (this._isTextTarget(e.target)) return;
      const vk = vkFromEvent(e);
      if (!vk) return;
      e.preventDefault();
      this._input({ a: "key", v: vk, down: false });
    });

    wrap.addEventListener("compositionend", (e) => {
      if (e.data) this._input({ a: "text", s: e.data });
    });
  }

  _isTextTarget(t) {
    return !!t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT");
  }

  _btnOf(e) {
    return e.button === 1 ? 2 : e.button === 2 ? 1 : 0;
  }

  _onPointerDown(e) {
    if (!this._mode) return;

    // 鼠标（PC / 带触控板的笔记本）：真鼠标语义，不猜手势
    if (e.pointerType === "mouse") {
      e.preventDefault();
      this._wrap.focus();
      const p = this._norm(e);
      this._input({ a: "move", x: p.x, y: p.y });
      this._input({ a: "down", b: this._btnOf(e) });
      return;
    }

    // 触屏 / 手写笔：按 input_mode 走触摸板（相对移动）或直接触摸（绝对定位）
    e.preventDefault();
    this._wrap.focus();
    // py 记上一帧的纵坐标，供双指手势判断「每根手指是朝上还是朝下」走
    this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, py: e.clientY });
    this._showCursor(e);

    if (this._pointers.size === 1) {
      if (this._inputMode === "trackpad") this._beginTrackpad(e);
      else this._beginSingle(e);
    } else if (this._pointers.size === 2) this._beginMulti();
  }

  /**
   * 触摸板模式：手指落下不移动指针，只作为「划动起点」。
   * 手指在画面上是遮挡物，指针必须留在原地——这才是触摸板的手感。
   */
  _beginTrackpad(e) {
    const now = Date.now();
    const last = this._lastTap;
    // 轻点后紧接着再落下（第二下不抬）→ 进入「按住拖动」，等于笔记本触摸板的双击拖拽
    const dbl = !!last && (now - last.t) < DOUBLE_TAP_MS;
    this._single = {
      id: e.pointerId,
      sx: e.clientX, sy: e.clientY,
      t0: now, moved: false, right: false, drag: dbl,
      tp: true,
      lastX: e.clientX, lastY: e.clientY,
      accX: 0, accY: 0,
      vx: 0, vy: 0, lastT: now,   // 末段速度，用于抬起时收尾
    };
    if (dbl) {
      this._clearLongPress();
      this._lastTap = null;
      this._input({ a: "down", b: 0 });
      try { navigator.vibrate?.(15); } catch (err) { /* 忽略 */ }
      return;
    }
    this._armLongPress(null);
  }

  /** 手指 1 CSS px → 目标屏多少 px：按画面实际铺开比例算，再乘灵敏度 */
  _trackpadScale() {
    const rect = this._canvas.getBoundingClientRect();
    const frameW = this._width || this._canvas.width || 0;
    const cssW = Math.max(rect.width, 1);
    const base = frameW ? frameW / cssW : 1;      // 画面按等比缩放，X/Y 同一个系数
    return base * this._sens;
  }

  _trackpadMove(e) {
    const s = this._single;
    if (!s || s.id !== e.pointerId) return;

    const dist = Math.hypot(e.clientX - s.sx, e.clientY - s.sy);
    if (dist > TAP_MAX_MOVE) {
      s.moved = true;
      this._clearLongPress();
    }

    const k = this._trackpadScale();
    s.accX += (e.clientX - s.lastX) * k;
    s.accY += (e.clientY - s.lastY) * k;

    const now = Date.now();
    const dt = Math.max(now - s.lastT, 1);
    s.vx = (e.clientX - s.lastX) / dt;            // CSS px / ms
    s.vy = (e.clientY - s.lastY) / dt;
    s.lastX = e.clientX;
    s.lastY = e.clientY;
    s.lastT = now;

    if (now - this._lastMoveAt < MOVE_THROTTLE_MS) return;
    this._lastMoveAt = now;

    const dx = Math.round(s.accX);
    const dy = Math.round(s.accY);
    if (!dx && !dy) return;                        // 亚像素先攒着，攒够 1px 再发
    s.accX -= dx;
    s.accY -= dy;
    this._input({ a: "rel", dx, dy });
  }

  /** 抬指瞬间补一点惯性，短划一下也能把指针送出去（时间短于 40ms 的尾巴才有意义） */
  _trackpadGlide(s) {
    const idle = Date.now() - s.lastT;
    if (idle > 60) return;
    const k = this._trackpadScale();
    let vx = s.vx * k * 90;                        // 90ms 的惯性尾巴
    let vy = s.vy * k * 90;
    if (Math.hypot(vx, vy) < 3) return;
    const clamp = (v) => Math.max(-90, Math.min(90, v));
    vx = clamp(vx);
    vy = clamp(vy);
    this._input({ a: "rel", dx: Math.round(vx), dy: Math.round(vy) });
  }

  _beginSingle(e) {
    const p = this._norm(e);
    const now = Date.now();
    const last = this._lastTap;
    // 前一次轻点紧接着又落下 → 视为"双击并按住"，直接进入拖拽
    const dbl = !!last && !!last.p && (now - last.t) < DOUBLE_TAP_MS &&
      Math.abs(p.x - last.p.x) < 0.06 && Math.abs(p.y - last.p.y) < 0.06;

    this._single = { id: e.pointerId, sx: e.clientX, sy: e.clientY, t0: now, moved: false, right: false, drag: dbl };

    // 只移动指针，不按键 —— 这是"指针模式"和"直接触摸"的关键差别
    this._input({ a: "move", x: p.x, y: p.y });

    if (dbl) {
      this._clearLongPress();
      this._input({ a: "down", b: 0 });
    } else {
      this._armLongPress(p);
    }
  }

  _armLongPress(p) {
    this._clearLongPress();
    this._longPress = setTimeout(() => {
      const s = this._single;
      if (!s || s.moved || s.right || s.drag) return;
      s.right = true;
      if (p) this._input({ a: "move", x: p.x, y: p.y });   // 触摸板模式 p 为 null：原地按右键
      this._input({ a: "click", b: 1, at: p ? true : false });
      this._lastTap = null;
      try { navigator.vibrate?.(25); } catch (e) { /* 没有振动器就忽略 */ }
    }, LONG_PRESS_MS);
  }

  _beginMulti() {
    this._clearLongPress();
    const s = this._single;
    if (s && s.drag) {           // 第二根手指落下：先把已按下的左键松开，避免卡键
      this._input({ a: "up", b: 0 });
      s.drag = false;
    }

    const pts = [...this._pointers.values()].slice(0, 2);
    const rect = this._canvas.getBoundingClientRect();
    const midY = (pts[0].y + pts[1].y) / 2;
    this._multi = {
      kind: null,                // null → "wheel" | "pinch"
      tap: true,                 // 没移动就抬完 = 双指轻点（右键）
      accum: 0,
      accDD: 0,                  // 累计间距变化（捏合判定）
      accDM: 0,                  // 累计中点位移绝对值
      accY: 0,                   // 累计中点纵向位移（带符号，滚轮用）
      lastDist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
      lastMidY: midY,
      distPrev: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
      nx: (pts[0].x + pts[1].x) / 2 - rect.left,   // 与 _multiMove 统一为画布内坐标
      ny: (pts[0].y + pts[1].y) / 2 - rect.top,
    };
  }

  _onPointerMove(e) {
    if (!this._mode) return;

    if (e.pointerType === "mouse") {
      const now = Date.now();
      if (now - this._lastMoveAt < MOVE_THROTTLE_MS) return;
      this._lastMoveAt = now;
      const p = this._norm(e);
      this._input({ a: "move", x: p.x, y: p.y });
      return;
    }

    const pt = this._pointers.get(e.pointerId);
    if (pt) { pt.py = pt.y; pt.px = pt.x; pt.x = e.clientX; pt.y = e.clientY; }
    this._showCursor(e);

    if (this._pointers.size >= 2) { this._multiMove(e); return; }

    if (this._inputMode === "trackpad") { this._trackpadMove(e); return; }

    const s = this._single;
    if (!s) return;

    const dist = Math.hypot(e.clientX - s.sx, e.clientY - s.sy);
    if (dist > TAP_MAX_MOVE) {
      s.moved = true;
      this._clearLongPress();
    }

    const now = Date.now();
    if (now - this._lastMoveAt < MOVE_THROTTLE_MS) return;
    this._lastMoveAt = now;
    const p = this._norm(e);
    this._input({ a: "move", x: p.x, y: p.y });
  }

  _multiMove(e) {
    const m = this._multi;
    if (!m) return;
    const pts = [...this._pointers.values()].slice(0, 2);
    if (pts.length < 2) return;

    const midY = (pts[0].y + pts[1].y) / 2;
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const rect = this._canvas.getBoundingClientRect();
    m.nx = (pts[0].x + pts[1].x) / 2 - rect.left;
    m.ny = (pts[0].y + pts[1].y) / 2 - rect.top;

    if (!m.kind) {
      // 双指手势判定：累计「两指间距变化」和「中点位移」再定方向。
      // 同向滑动时两指交替上报，间距变化会正负抵消；捏合时则持续累加，
      // 这样既不会把不完全平行的双指滑动误判成缩放，也能识别横向捏合。
      const stepDist = dist - m.lastDist;
      const stepMid = midY - m.lastMidY;
      m.lastDist = dist;
      m.lastMidY = midY;
      m.accDD += stepDist;
      m.accDM += Math.abs(stepMid);
      m.accY += stepMid;
      if (Math.abs(m.accDD) <= 10 && m.accDM <= 10) return;
      m.kind = Math.abs(m.accDD) > m.accDM * 1.4 ? "pinch" : "wheel";
      m.tap = false;
      if (m.kind === "wheel") m.accum += m.accY;   // 判定期间走过的距离别丢
    }

    if (m.kind === "pinch") {
      const ratio = dist / Math.max(m.distPrev, 1);
      m.distPrev = dist;
      this._zoom = Math.min(3, Math.max(0.6, this._zoom * ratio));
      this._canvas.style.transform = `scale(${this._zoom.toFixed(3)})`;
      return;
    }

    // 滚轮：手指下滑 = 滚轮上滚（自然方向）
    m.accum += midY - m.lastMidY;
    m.lastMidY = midY;
    while (m.accum >= WHEEL_STEP_PX) {
      this._input({ a: "wheel", d: 1 });
      m.accum -= WHEEL_STEP_PX;
    }
    while (m.accum <= -WHEEL_STEP_PX) {
      this._input({ a: "wheel", d: -1 });
      m.accum += WHEEL_STEP_PX;
    }
  }

  _onPointerUp(e) {
    if (!this._mode) return;

    if (e.pointerType === "mouse") {
      e.preventDefault();
      this._input({ a: "up", b: this._btnOf(e) });
      return;
    }

    e.preventDefault();
    this._pointers.delete(e.pointerId);
    this._hideCursorSoon();
    this._clearLongPress();

    const s = this._single;
    const m = this._multi;

    if (this._pointers.size === 1) {
      // 多指手势里有一根先抬起：记下时间，手指全抬起时用它做「双指轻点」时限判断；
      // 剩下那根不再当作单指手势（否则会多出一次左键）
      if (m) m.liftAt = m.liftAt || Date.now();
      this._single = null;
      return;
    }

    if (this._pointers.size === 0) {
      const quickLift = !m?.liftAt || (Date.now() - m.liftAt) < 150;
      if (m && m.tap && !m.kind && quickLift) {
        // 双指轻点 = 右键（两指都抬起后才有意义）
        if (this._inputMode === "trackpad" || (s && s.tp)) {
          this._input({ a: "click", b: 1, at: false });       // 指针原地右键
          this._lastTap = null;
        } else {
          const rect = this._canvas.getBoundingClientRect();
          const nx = (m.nx / Math.max(rect.width, 1));
          const ny = (m.ny / Math.max(rect.height, 1));
          const p = { x: Math.min(1, Math.max(0, nx)), y: Math.min(1, Math.max(0, ny)) };
          this._lastPoint = p;
          this._input({ a: "move", x: p.x, y: p.y });
          this._input({ a: "click", b: 1 });
          this._lastTap = null;
        }
      } else if (s && s.id === e.pointerId) {
        const dt = Date.now() - s.t0;
        if (s.drag) {
          this._input({ a: "up", b: 0 });
          this._lastTap = null;
        } else if (!s.right && !s.moved && dt < TAP_MAX_MS) {
          if (s.tp) {
            // 触摸板轻点：指针不动，就在原地左键点一下
            this._input({ a: "click", b: 0, at: false });
            this._lastTap = { t: Date.now() };
          } else {
            const p = this._norm(e);
            this._input({ a: "move", x: p.x, y: p.y });
            this._input({ a: "click", b: 0 });
            this._lastTap = { t: Date.now(), p };
          }
        } else {
          if (s.tp && s.moved) this._trackpadGlide(s);   // 划动收尾的一点惯性，短划也能走到位
          this._lastTap = null;
        }
      }
      this._single = null;
      this._multi = null;
    }
  }

  /* -------------------------------------------------------------- 本地预测光标 */

  _showCursor(e) {
    if (!this._cursorEl) return;
    if (this._config.local_cursor === false) return;
    if (e.pointerType === "mouse") return;      // 鼠标有系统光标，不需要

    const rect = this._wrap.getBoundingClientRect();
    this._cursorEl.style.display = "block";
    this._cursorEl.style.left = `${e.clientX - rect.left}px`;
    this._cursorEl.style.top = `${e.clientY - rect.top}px`;
    this._hideCursorSoon(900);
  }

  _hideCursorSoon(delay = 300) {
    if (!this._cursorEl) return;
    if (this._cursorTimer) { clearTimeout(this._cursorTimer); this._cursorTimer = null; }
    this._cursorTimer = setTimeout(() => {
      if (this._cursorEl) this._cursorEl.style.display = "none";
    }, delay);
  }

  _clearLongPress() {
    if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; }
  }

  _toggleFullscreen() {
    const el = this._wrap;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen?.();
    else el.requestFullscreen?.().catch(() => { /* ignore */ });
  }

  _fireSignal(payload) {
    if (!this._hass?.connection) return;
    try {
      Promise.resolve(this._hass.connection.sendMessagePromise({
        type: "fire_event",
        event_type: RTC_SIGNAL_EVENT,
        event_data: { session: this._session, from: "browser", device: this._device, ...payload },
      })).catch((e) => this._setStatus(`信令发送失败：${e?.message || e}`));
    } catch (e) { /* ignore */ }
  }

  _normalizeMonitors(list) {
    // P2P 信令给的是对象数组；中转事件里的 monitors 是 [w,h] 元组数组，这里统一
    return (list || []).map((m, i) => {
      if (Array.isArray(m)) return { index: i, width: m[0], height: m[1], primary: i === 0 };
      return {
        index: Number.isInteger(m.index) ? m.index : i,
        width: m.width ?? 0,
        height: m.height ?? 0,
        primary: !!m.primary,
      };
    });
  }

  getCardSize() { return 8; }

  getGridOptions() {
    return { rows: 8, columns: "full", min_rows: 4, min_columns: 6 };
  }
}

if (!customElements.get("desktop-rtc-card")) customElements.define("desktop-rtc-card", DesktopRtcCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "desktop-rtc-card",
  name: "桌面远控卡片（P2P / 中转）",
  description: "WebRTC 点对点优先，打不通自动降级到 HA 中转；手机触屏与 PC 鼠标双适配",
  preview: false,
});
