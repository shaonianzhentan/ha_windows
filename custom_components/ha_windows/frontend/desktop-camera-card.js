/**
 * 摄像头卡片（desktop-camera-card）
 *
 * 专用：只管摄像头画面。打开 = 让桌面端开摄像头推流，关闭 = 停流。
 *
 * 两种传输（和远控卡同一套逻辑）：
 *   1) P2P（默认）：WebRTC 数据通道，摄像头画面点对点直传，HA 只转发十几条文本信令；
 *      会话在 offer 里带 source:"camera"，桌面端据此走摄像头抓帧、并开一条独立会话
 *      （和屏幕远控那条会话互不干扰，两张卡可以同时开）。
 *   2) 中转（兜底）：HA 事件总线 desktop_stream_frame 转 WebP 帧，notify 命令控推流。
 *
 * 为什么 P2P 打不通才降级：纯 P2P 只配 STUN 没有 TURN，对称 NAT / CGNAT 就是打不通；
 * 中转只要 HA 可访问就一定能用，代价是帧率低（且中转是单源，屏幕卡也在中转时会互抢）。
 *
 * 开关即会话：卡片不可见（仪表盘切走 / 页面刷新）时自动停流，不留后台推流。
 *
 * 配置：
 *   type: custom:desktop-camera-card
 *   entity_id: notify.desktop_xxxx     # 桌面端的 notify 实体（必填）
 *   auto_start: false                  # true = 卡片显示出来就自动开
 *   prefer: p2p                        # p2p（默认，打不通自动降级）| relay（强制走中转）
 *   title: 客厅摄像头                    # 可选，覆盖标题
 *   ice_servers: [...]                 # 可选，覆盖默认 STUN
 */

const RTC_SIGNAL_EVENT = "desktop_rtc_signal";
const STREAM_EVENT = "desktop_stream_frame";
const RTC_DEFAULT_ICE = [
  { urls: "stun:stun.chat.bilibili.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

const ANSWER_TIMEOUT_MS = 10000;     // 等桌面端应答 answer
const P2P_TIMEOUT_MS = 15000;        // 等数据通道真正打开，超时降级
const FRAME_TIMEOUT_MS = 8000;       // 通道通了但摄像头一直不出帧
const KEEPALIVE_MS = 3000;           // 仅中转模式需要
const SOURCE = "camera";

class DesktopCameraCard extends HTMLElement {
  static getStubConfig() {
    return {};
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "entity_id", required: true, selector: { entity: { filter: { domain: "notify" } } } },
        { name: "auto_start", selector: { boolean: {} } },
        { name: "prefer", selector: { select: { options: ["p2p", "relay"] } } },
        { name: "title", selector: { text: {} } },
      ],
      computeLabel: (s) => ({
        entity_id: "通知实体",
        auto_start: "卡片加载后自动打开摄像头",
        prefer: "传输方式（p2p 打不通会自动降级中转）",
        title: "卡片标题（可空）",
      })[s.name],
    };
  }

  constructor() {
    super();
    this._on = false;          // 用户是否按了「打开」
    this._mode = null;         // null / "p2p" / "relay"
    this._degrading = false;   // 降级进行中，防多个失败信号同时触发两路中转
    this._session = null;      // P2P 会话 id
    this._pc = null;
    this._dc = null;
    this._pendingCandidates = [];
    this._remoteReady = false;
    this._answerTimer = null;
    this._p2pTimer = null;
    this._p2pUnsub = null;
    this._viewerId = null;     // 中转 viewerId
    this._relayUnsub = null;
    this._relayKeep = null;
    this._frameTimer = null;
    this._statsTimer = null;
    this._decoding = false;
    this._img = null;
    this._width = 0;
    this._height = 0;
    this._frames = 0;
    this._bytes = 0;
    this._fps = 0;
    this._kbps = 0;
    this._status = "摄像头未打开";
  }

  setConfig(config) {
    if (!config || !config.entity_id) throw new Error("entity_id is required");
    this._config = config;
    this._title = config.title || "";
    this.render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) {
      this._refreshDevice();
      this._updateUI();
      if (this._config?.auto_start && !this._autoStarted) {
        this._autoStarted = true;
        this.connect();
      }
    }
  }

  connectedCallback() { this.render(); }

  disconnectedCallback() {
    this.disconnect(true);
  }

  /* ------------------------------------------------------------------ 渲染 */

  render() {
    if (this._root) { this._updateUI(); return; }

    this._root = document.createElement("ha-card");
    this._root.style.overflow = "hidden";
    this.appendChild(this._root);

    this._root.innerHTML = `
      <div style="padding:10px 12px 6px;display:flex;align-items:center;gap:8px;">
        <div style="flex:1;min-width:0;">
          <div id="nameEl" style="font-size:14px;font-weight:500;color:var(--primary-text-color,#e0e0e0);
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">摄像头</div>
          <div id="statusEl" style="font-size:11px;color:var(--secondary-text-color,#888);margin-top:1px;
              white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">摄像头未打开</div>
        </div>
        <div id="badgeEl" style="display:none;padding:3px 8px;border-radius:10px;font-size:10px;
            font-family:monospace;white-space:nowrap;"></div>
        <button id="btnToggle" style="padding:8px 16px;border:none;border-radius:8px;font-size:12px;
            font-weight:500;cursor:pointer;background:var(--primary-color,#03a9f4);color:#fff;">打开摄像头</button>
      </div>
      <div id="wrapEl" style="position:relative;width:100%;background:#000;overflow:hidden;
          min-height:120px;display:flex;align-items:center;justify-content:center;">
        <canvas id="canvas" width="640" height="480"
          style="width:100%;height:auto;display:block;background:#000;"></canvas>
        <div id="hintEl" style="position:absolute;color:#9aa;font-size:12px;text-align:center;padding:0 16px;">
          摄像头未打开
        </div>
      </div>
      <div id="footEl" style="padding:5px 12px 8px;font-size:11px;color:var(--secondary-text-color,#888);
          white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">关闭后自动停流</div>
    `;

    this._canvas = this._root.querySelector("#canvas");
    this._ctx = this._canvas.getContext("2d");
    this._hint = this._root.querySelector("#hintEl");
    this._nameEl = this._root.querySelector("#nameEl");
    this._statusEl = this._root.querySelector("#statusEl");
    this._footEl = this._root.querySelector("#footEl");
    this._badgeEl = this._root.querySelector("#badgeEl");
    this._btnToggle = this._root.querySelector("#btnToggle");

    this._btnToggle.onclick = () => (this._on ? this.disconnect() : this.connect());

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

  /** 与其它卡片一致的在线判定：同设备任一实体 2 分钟内更新过 */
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
    if (this._statusEl) this._statusEl.textContent = this._status;

    if (this._btnToggle) {
      this._btnToggle.textContent = this._on ? "关闭摄像头" : "打开摄像头";
      this._btnToggle.style.background = this._on
        ? "rgba(127,127,127,0.25)"
        : "var(--primary-color,#03a9f4)";
      this._btnToggle.style.color = this._on ? "var(--secondary-text-color,#aaa)" : "#fff";
      this._btnToggle.disabled = !this._on && !online;
      this._btnToggle.style.opacity = this._btnToggle.disabled ? "0.5" : "1";
    }

    if (this._badgeEl) {
      const text = this._mode === "p2p" ? "P2P 直连"
        : this._mode === "relay" ? "中转 · 低帧" : "";
      this._badgeEl.style.display = text ? "block" : "none";
      this._badgeEl.textContent = text;
      this._badgeEl.style.color = this._mode === "p2p" ? "#8bd48b" : "#ffb95e";
      this._badgeEl.style.background = this._mode === "p2p"
        ? "rgba(76,175,80,0.16)" : "rgba(255,152,0,0.16)";
    }

    if (this._hint) {
      this._hint.style.display = this._width ? "none" : "block";
      if (!this._width) {
        this._hint.textContent = this._on
          ? "正在启动摄像头…"
          : "摄像头未打开，点右上角按钮开启";
      }
    }

    if (this._footEl) {
      const channel = this._mode === "p2p" ? "P2P 直连" : this._mode === "relay" ? "经 HA 中转" : "";
      this._footEl.textContent = this._width
        ? `${this._width}×${this._height} · ${this._fps}fps · ${this._kbps}kbps${channel ? " · " + channel : ""}`
        : (channel ? `${channel} · 关闭后自动停流` : "关闭后自动停流");
    }
  }

  _setStatus(t) {
    this._status = t;
    this._updateUI();
  }

  /* ------------------------------------------------------------------ 开关 */

  async connect() {
    if (!this._hass || this._on) return;
    this._refreshDevice();

    this._frames = 0;
    this._bytes = 0;
    this._width = 0;
    this._height = 0;
    this._fps = 0;
    this._kbps = 0;
    this._on = true;
    this._mode = null;
    this._setStatus("启动摄像头…");
    this._updateUI();

    if (this._config.prefer === "relay") {
      await this._startRelay("按配置走 HA 中转");
      return;
    }
    await this._startP2P();
  }

  async disconnect(silent) {
    const mode = this._mode;
    this._mode = null;
    this._on = false;

    if (mode === "p2p") {
      const dc = this._dc;
      if (dc && dc.readyState === "open") {
        try { dc.send(JSON.stringify({ t: "bye" })); } catch (e) { /* ignore */ }
      }
      if (this._session) this._fireSignal({ kind: "bye" });
      this._session = null;
      this._stopP2P();
    } else if (mode === "relay") {
      await this._stopRelay();
    }

    this._clearP2PTimers();
    this._stopStats();
    this._width = 0;
    this._height = 0;
    this._frames = 0;
    this._bytes = 0;
    this._fps = 0;
    this._kbps = 0;
    if (this._ctx && this._canvas) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    if (!silent) this._setStatus("摄像头已关闭");
    this._updateUI();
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
        case "connected": if (this._mode === "p2p") this._setStatus("已连接（P2P 直连）"); break;
        case "disconnected": if (this._mode === "p2p") this._setStatus("连接中断，正在尝试恢复…"); break;
        case "failed": this._degrade("直连失败（NAT 打不通）"); break;
        case "closed": break;
      }
    };

    const dc = pc.createDataChannel("ctl", { ordered: true });
    this._dc = dc;
    dc.binaryType = "arraybuffer";
    dc.onopen = () => {
      this._mode = "p2p";
      this._clearP2PTimers();
      this._setStatus("已连接（P2P 直连），等待摄像头出帧…");
      this._armFrameTimeout();
      this._startStats();
      this._updateUI();
    };
    dc.onclose = () => {
      if (this._mode === "p2p") this._degrade("P2P 通道已关闭");
    };
    dc.onmessage = (e) => this._onBinaryFrame(e.data);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this._setStatus("等待桌面端应答…");
      // source:"camera" 是关键：桌面端据此开摄像头抓帧、并单开一条会话（不与屏幕会话互踢）
      await this._fireSignal({ kind: "offer", sdp: pc.localDescription.sdp, source: SOURCE });
    } catch (e) {
      this._degrade(`创建 offer 失败：${e?.message || e}`);
      return;
    }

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
    if (!this._hass?.connection || this._p2pUnsub) return;
    this._p2pUnsub = await this._hass.connection.subscribeEvents(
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
        if (d.state === "failed") this._degrade("桌面端报告直连失败");
        break;
      }
      case "bye": {
        this._degrade("桌面端结束了会话");
        break;
      }
    }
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
    if (this._p2pUnsub) {
      try { this._p2pUnsub(); } catch (e) { /* ignore */ }
      this._p2pUnsub = null;
    }
  }

  /** P2P 打不通 → 自动降级到 HA 中转（只降一次，避免来回切） */
  async _degrade(reason) {
    if (this._mode === "relay" || !this._on) return;
    if (this._degrading) return;
    this._degrading = true;

    if (this._session) this._fireSignal({ kind: "bye" });
    this._session = null;
    this._stopP2P();

    await this._startRelay(reason);
    this._degrading = false;
  }

  /* ---------- 传输 B：HA 中转 ---------- */

  async _startRelay(reason) {
    if (!this._on) return;
    this._mode = "relay";
    this._viewerId = this._newSessionId();
    this._setStatus(reason ? `${reason} → 切到中转模式` : "启动中转画面…");
    this._width = 0;      // 降级时可能还留着 P2P 的分辨率，清了才能判断「中转无画面」
    this._height = 0;
    this._updateUI();

    await this._subscribeRelay();
    await this._cmd("screen.stream_start", `${SOURCE},${this._viewerId},0`);
    this._relayKeep = setInterval(
      () => this._cmd("screen.stream_keepalive", `${SOURCE},${this._viewerId},0`),
      KEEPALIVE_MS
    );
    this._armFrameTimeout();
    this._startStats();
    this._setStatus("摄像头已打开（中转）");
  }

  async _subscribeRelay() {
    if (!this._hass?.connection || this._relayUnsub) return;
    this._relayUnsub = await this._hass.connection.subscribeEvents(
      (ev) => this._onRelayEvent(ev),
      STREAM_EVENT
    );
  }

  async _stopRelay() {
    if (this._relayKeep) { clearInterval(this._relayKeep); this._relayKeep = null; }
    const vid = this._viewerId;
    this._viewerId = null;
    if (vid) await this._cmd("screen.stream_stop", `${vid}`);   // StreamStop 只认 viewerId
    if (this._relayUnsub) {
      try { this._relayUnsub(); } catch (e) { /* ignore */ }
      this._relayUnsub = null;
    }
  }

  /**
   * 发一条中转命令：message 只能是命令名，参数放 title（桌面端是这么解析的）
   */
  _cmd(command, args) {
    if (!this._hass) return Promise.resolve();
    try {
      return this._hass.callService("notify", "send_message", {
        entity_id: this._config.entity_id,
        title: args,
        message: command,
      }, undefined, false).catch(() => { /* ignore */ });
    } catch (e) {
      return Promise.resolve();
    }
  }

  _armFrameTimeout() {
    if (this._frameTimer) clearTimeout(this._frameTimer);
    this._frameTimer = setTimeout(() => {
      if (this._on && !this._width) {
        this._setStatus("无画面：检查摄像头是否被占用、桌面端是否在线");
      }
    }, FRAME_TIMEOUT_MS);
  }

  /* ------------------------------------------------------------------ 画面 */

  _onRelayEvent(ev) {
    if (this._mode !== "relay") return;
    const d = (ev && ev.data) || {};
    if (this._device && d.device && d.device !== this._device) return;
    if (d.source !== SOURCE) return;
    if (!d.image) return;

    this._frames++;
    this._kbps = Math.round((d.image.length / 1024) * 8 * (d.fps || 3));   // base64 字符数 ≈ 字节，够用的估算

    const w = d.width || this._canvas.width;
    const h = d.height || this._canvas.height;
    if (this._canvas.width !== w || this._canvas.height !== h) {
      this._canvas.width = w;
      this._canvas.height = h;
    }

    this._clearFrameTimer();
    if (!this._img) this._img = new Image();
    const img = this._img;
    img.onload = () => {
      try { this._ctx.drawImage(img, 0, 0, w, h); } catch (e) { /* ignore */ }
      if (!this._width) {
        this._width = w;
        this._height = h;
        this._updateUI();
      }
    };
    img.onerror = () => { /* 单帧损坏忽略 */ };
    img.src = `data:image/${d.format || "webp"};base64,${d.image}`;

    if (this._status !== "摄像头已打开（中转）") this._setStatus("摄像头已打开（中转）");
  }

  async _onBinaryFrame(data) {
    if (!(data instanceof ArrayBuffer)) return;   // 文本是给桌面端看的回执，这里不处理
    const buf = new Uint8Array(data);
    if (buf.length < 9 || buf[0] !== 0x01) return;

    const w = buf[1] | (buf[2] << 8);
    const h = buf[3] | (buf[4] << 8);
    if (!w || !h) return;

    // 第 7 字节（索引 6）= 来源：0=屏幕，1=摄像头。
    // 两条会话并存时，每条连接只会收到自己该收的帧，这里仍然校验一次，防止串画面。
    if ((buf[6] & 0x01) !== 0x01) return;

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
      }
      this._ctx.drawImage(bitmap, 0, 0, w, h);
      if (bitmap.close) bitmap.close();
      this._clearFrameTimer();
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

  _clearFrameTimer() {
    if (this._frameTimer) { clearTimeout(this._frameTimer); this._frameTimer = null; }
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
      if (this._mode === "p2p") this._kbps = Math.round((delta / 1024) * 8);
      this._updateUI();
    }, 1000);
  }

  _stopStats() {
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
  }

  /* ------------------------------------------------------------------ 杂项 */

  _fireSignal(payload) {
    if (!this._hass?.connection) return Promise.resolve();
    try {
      return Promise.resolve(this._hass.connection.sendMessagePromise({
        type: "fire_event",
        event_type: RTC_SIGNAL_EVENT,
        event_data: { session: this._session, from: "browser", device: this._device, ...payload },
      })).catch((e) => this._setStatus(`信令发送失败：${e?.message || e}`));
    } catch (e) {
      return Promise.resolve();
    }
  }

  _newSessionId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  getCardSize() { return 5; }

  getGridOptions() {
    return { rows: 5, columns: "full", min_rows: 3, min_columns: 4 };
  }
}

if (!customElements.get("desktop-camera-card")) customElements.define("desktop-camera-card", DesktopCameraCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "desktop-camera-card",
  name: "摄像头卡片",
  description: "打开即开摄像头、关闭即停流，P2P 优先、打不通自动降级 HA 中转",
  preview: false,
});
