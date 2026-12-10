/**
 * HomeAssistant桌面助手 · 侧栏面板
 *
 * 面板自己算设备清单和在线状态，不依赖任何自定义 websocket 接口：
 *   - 设备：hass.entities 里 platform === "ha_windows" 的实体，按 device_id 分组
 *   - 在线：该设备下 device_class = connectivity 的二进制传感器，state === "on"
 *            （这个状态就是后端 device.async_refresh() 算出来的，两边同一套口径）
 *   - 下发：直接 hass.callService("ha_windows", <服务名>, {entity_id, ...字段})
 *            受服务层白名单与参数校验约束，和自动化里调服务完全一致
 */

const MOVE_INTERVAL = 70; // 相对移动节流（和桌面端触摸板一致）
const TAP_MS = 260;
const TAP_PX = 12;
const SCAN_INTERVAL = 5000; // 设备清单全量重建的最短间隔

const STYLE = `
  :host {
    display: block;
    background: var(--primary-background-color);
    color: var(--primary-text-color);
    font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif);
    -webkit-tap-highlight-color: transparent;
  }
  .wrap { max-width: 720px; margin: 0 auto; padding: 16px 16px 32px; }
  .head { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
  .title { font-size: 20px; font-weight: 600; flex: 1; }
  .badge {
    font-size: 12px; padding: 3px 10px; border-radius: 12px;
    background: var(--secondary-background-color); color: var(--secondary-text-color);
  }
  .badge.on { background: rgba(76,175,80,.16); color: #2e7d32; }
  .badge.off { background: rgba(244,67,54,.16); color: #c62828; }
  .tabs { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
  .tab {
    padding: 6px 14px; border-radius: 16px; cursor: pointer; font-size: 13px;
    border: 1px solid var(--divider-color); background: transparent;
    color: var(--primary-text-color);
  }
  .tab.active { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  .pad {
    height: 240px; border-radius: 16px; border: 1px solid var(--divider-color);
    background: var(--card-background-color);
    display: flex; align-items: center; justify-content: center;
    color: var(--secondary-text-color); font-size: 13px; text-align: center;
    touch-action: none; user-select: none; margin-bottom: 12px;
  }
  .pad.off { opacity: .45; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 12px; }
  button {
    padding: 12px 6px; border-radius: 12px; font-size: 13px; cursor: pointer;
    border: 1px solid var(--divider-color); background: var(--card-background-color);
    color: var(--primary-text-color); font-family: inherit;
  }
  button:active { background: var(--secondary-background-color); }
  button:disabled { opacity: .4; cursor: not-allowed; }
  .row { display: flex; gap: 8px; margin-bottom: 12px; }
  .row input {
    flex: 1; padding: 10px 12px; border-radius: 12px; font-size: 14px;
    border: 1px solid var(--divider-color); background: var(--card-background-color);
    color: var(--primary-text-color); font-family: inherit;
  }
  .hint { font-size: 12px; color: var(--secondary-text-color); margin-bottom: 8px; }
  .err { color: #c62828; font-size: 12px; margin-top: 8px; min-height: 16px; }
`;

// [文案, 服务名, 参数]
const MOUSE_ACTIONS = [
  ["左键", "mouse_click", { button: "left" }],
  ["右键", "mouse_click", { button: "right" }],
  ["中键", "mouse_click", { button: "middle" }],
  ["滚轮↑", "mouse_scroll", { delta: 1 }],
  ["滚轮↓", "mouse_scroll", { delta: -1 }],
  ["上报锁屏", "lock_status", {}],
];

const KEY_ROWS = [
  [
    ["切窗口", "keyboard_hotkey", { keys: ["alt", "tab"] }],
    ["↑", "keyboard_key", { key: "up" }],
    ["返回", "keyboard_key", { key: "esc" }],
  ],
  [
    ["←", "keyboard_key", { key: "left" }],
    ["确定", "keyboard_key", { key: "enter" }],
    ["→", "keyboard_key", { key: "right" }],
  ],
  [
    ["主页", "keyboard_key", { key: "win" }],
    ["↓", "keyboard_key", { key: "down" }],
    ["Tab", "keyboard_key", { key: "tab" }],
  ],
];

const QUICK_ROWS = [
  [["锁屏", "lock_lock", {}], ["解锁", "lock_unlock", {}]],
  [["熄屏", "screen_off", {}], ["亮屏", "screen_on", {}]],
  [["静音", "volume_mute", { mute: true }], ["播放暂停", "media_play_pause", {}]],
  [["上一曲", "media_prev", {}], ["下一曲", "media_next", {}]],
  [["休眠", "system_sleep", {}], ["重启", "system_restart", {}]],
];

class HaWindowsPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._devices = [];
    this._scannedAt = 0;
    this._current = null;
    this._moveBuffer = { dx: 0, dy: 0 };
    this._moveTimer = null;
    this._lastMoveSent = 0;
    this._down = null;
    this._active = new Map();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._rendered) this._render();

    const now = Date.now();
    if (!this._devices.length || now - this._scannedAt > SCAN_INTERVAL) {
      const devices = this._scan();
      const changed =
        devices.length !== this._devices.length ||
        devices.some((d, i) => d.device_id !== this._devices[i]?.device_id);
      this._devices = devices;
      this._scannedAt = now;
      if (!this._current || !devices.some((d) => d.device_id === this._current)) {
        this._current = devices[0]?.device_id ?? null;
      }
      if (changed) this._renderTabs();
    }

    this._syncStates();
  }

  set narrow(_narrow) {}

  // ------------------------------------------------------------------ 渲染

  _render() {
    this._rendered = true;
    this.shadowRoot.innerHTML = `<style>${STYLE}</style>
      <div class="wrap">
        <div class="head">
          <div class="title">Windows 遥控</div>
          <span class="badge" id="badge">未配置设备</span>
        </div>
        <div class="tabs" id="tabs"></div>
        <div class="pad" id="pad">触摸板</div>
        <div class="grid" id="grid"></div>
        <div class="row">
          <input id="text" placeholder="要输入的文本 / 网址">
          <button id="sendText">输入</button>
        </div>
        <div class="grid" id="keys"></div>
        <div class="grid" id="quick"></div>
        <div class="hint">单指移动 / 轻点左键 / 双指滚动；离线时全部禁用。</div>
        <div class="err" id="err"></div>
      </div>`;

    this._badge = this.shadowRoot.getElementById("badge");
    this._pad = this.shadowRoot.getElementById("pad");
    this._err = this.shadowRoot.getElementById("err");

    this._buildActions(this.shadowRoot.getElementById("grid"), MOUSE_ACTIONS);
    this._buildActions(this.shadowRoot.getElementById("keys"), KEY_ROWS.flat());
    this._buildActions(this.shadowRoot.getElementById("quick"), QUICK_ROWS.flat());

    this.shadowRoot.getElementById("sendText").onclick = () => {
      const input = this.shadowRoot.getElementById("text");
      const text = input.value;
      if (!text) return;
      this._send("keyboard_type", { text });
      input.value = "";
    };

    this._attachPad();
  }

  _buildActions(container, items) {
    items.forEach(([label, service, data]) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = () => this._send(service, data);
      container.appendChild(b);
    });
  }

  _attachPad() {
    const pad = this._pad;

    pad.addEventListener("pointerdown", (ev) => {
      if (!this._online()) return;
      pad.setPointerCapture(ev.pointerId);
      this._active.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      this._down = { t: Date.now(), moved: 0 };
    });

    pad.addEventListener("pointermove", (ev) => {
      const prev = this._active.get(ev.pointerId);
      if (!prev || !this._online()) return;
      const dx = ev.clientX - prev.x;
      const dy = ev.clientY - prev.y;
      prev.x = ev.clientX;
      prev.y = ev.clientY;
      if (this._down) this._down.moved += Math.abs(dx) + Math.abs(dy);

      if (this._active.size >= 2) {
        // 双指：纵向位移转滚轮，每 26px 一格
        this._moveBuffer.dy += dy;
        const steps = Math.trunc(this._moveBuffer.dy / 26);
        if (steps !== 0) {
          this._moveBuffer.dy -= steps * 26;
          this._send("mouse_scroll", { delta: -steps });
        }
        return;
      }

      this._moveBuffer.dx += dx;
      this._moveBuffer.dy += dy;
      this._flushMove();
    });

    const end = (ev) => {
      if (!this._active.delete(ev.pointerId)) return;
      if (this._active.size === 0 && this._down) {
        const quick = Date.now() - this._down.t < TAP_MS && this._down.moved < TAP_PX;
        if (quick && this._online()) this._send("mouse_click", { button: "left" });
        this._down = null;
      }
    };
    pad.addEventListener("pointerup", end);
    pad.addEventListener("pointercancel", end);

    pad.addEventListener(
      "wheel",
      (ev) => {
        if (!this._online()) return;
        ev.preventDefault();
        this._send("mouse_scroll", { delta: ev.deltaY < 0 ? 1 : -1 });
      },
      { passive: false }
    );
  }

  _flushMove() {
    const wait = Math.max(0, MOVE_INTERVAL - (Date.now() - this._lastMoveSent));
    if (this._moveTimer) clearTimeout(this._moveTimer);
    this._moveTimer = setTimeout(() => {
      const { dx, dy } = this._moveBuffer;
      this._moveBuffer = { dx: 0, dy: 0 };
      this._lastMoveSent = Date.now();
      if (dx || dy) {
        this._send("mouse_move_relative", { dx: Math.round(dx), dy: Math.round(dy) });
      }
    }, wait);
  }

  // ----------------------------------------------------- 设备与状态（面板自己算）

  /** 从 hass.entities / hass.devices / hass.states 推导设备清单。 */
  _scan() {
    const entities = this._hass?.entities || {};
    const devices = this._hass?.devices || {};
    const groups = new Map();

    for (const [entityId, entry] of Object.entries(entities)) {
      if (entry.platform !== "ha_windows" || !entry.device_id) continue;
      const group =
        groups.get(entry.device_id) || {
          device_id: entry.device_id,
          target: null,
          name: "",
          online: false,
          lastSeen: null,
        };

      const state = this._hass.states[entityId];
      if (state?.attributes?.device_class === "connectivity") {
        // 在线传感器：它的状态就是后端 async_refresh() 算出来的结论
        group.target = entityId;
        group.online = state.state === "on";
        group.lastSeen = state.attributes.last_seen ?? null;
      }
      if (!group.target) group.target = entityId;
      groups.set(entry.device_id, group);
    }

    return [...groups.values()]
      .map((g) => ({
        ...g,
        name:
          devices[g.device_id]?.name_by_user ||
          devices[g.device_id]?.name ||
          g.device_id,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 每次 hass 更新只刷新在线状态，避免整表扫描。 */
  _syncStates() {
    let touched = false;
    for (const dev of this._devices) {
      const state = this._hass.states[dev.target];
      if (!state) continue;
      const online = state.state === "on";
      const lastSeen = state.attributes?.last_seen ?? null;
      if (online !== dev.online || lastSeen !== dev.lastSeen) {
        dev.online = online;
        dev.lastSeen = lastSeen;
        touched = true;
      }
    }
    if (touched) this._applyState();
  }

  _renderTabs() {
    const tabs = this.shadowRoot.getElementById("tabs");
    tabs.innerHTML = "";
    if (this._devices.length < 2) return;
    this._devices.forEach((dev) => {
      const tab = document.createElement("button");
      tab.className = `tab${dev.device_id === this._current ? " active" : ""}`;
      tab.textContent = dev.name;
      tab.onclick = () => {
        this._current = dev.device_id;
        this._renderTabs();
        this._applyState();
      };
      tabs.appendChild(tab);
    });
  }

  _device() {
    return this._devices.find((d) => d.device_id === this._current) || null;
  }

  _online() {
    return Boolean(this._device()?.online);
  }

  _applyState() {
    this._renderTabs();

    const dev = this._device();
    if (!dev) {
      this._badge.textContent = "未配置设备";
      this._badge.className = "badge off";
      this._pad.classList.add("off");
      this._pad.textContent = "请先在「设置 → 设备与服务」里添加集成";
      this._err.textContent = "没有找到任何 HomeAssistant桌面助手 实体。";
      this._setEnabled(false);
      return;
    }

    this._err.textContent = "";
    this._badge.textContent = dev.online ? "在线" : "离线";
    this._badge.className = `badge ${dev.online ? "on" : "off"}`;
    this._pad.classList.toggle("off", !dev.online);
    this._pad.textContent = dev.online
      ? "触摸板 · 单指移动 / 轻点左键 / 双指滚动"
      : `设备离线，最后在线 ${this._timeText(dev.lastSeen)}`;
    this._setEnabled(dev.online);
  }

  _timeText(iso) {
    if (!iso) return "未知";
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  _setEnabled(enabled) {
    this.shadowRoot.querySelectorAll("button").forEach((b) => {
      if (b.classList.contains("tab")) return;
      b.disabled = !enabled;
    });
  }

  _showError(message) {
    if (!this._err) return;
    this._err.textContent = message;
    setTimeout(() => {
      if (this._err.textContent === message) this._err.textContent = "";
    }, 4000);
  }

  // ------------------------------------------------------------------ 下发

  async _send(service, data = {}) {
    const dev = this._device();
    if (!dev) return;
    if (!dev.online) {
      this._showError("设备离线，命令未发送");
      return;
    }
    try {
      await this._hass.callService("ha_windows", service, {
        entity_id: dev.target,
        ...data,
      });
    } catch (err) {
      this._showError(`${service} 失败：${err?.message || err}`);
    }
  }

  disconnectedCallback() {
    if (this._moveTimer) clearTimeout(this._moveTimer);
  }
}

if (!customElements.get("ha-windows-panel")) {
  customElements.define("ha-windows-panel", HaWindowsPanel);
}