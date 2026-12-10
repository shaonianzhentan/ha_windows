class DesktopStreamCard extends HTMLElement {
  setConfig(config) {
    if (!config) throw new Error("Invalid config");
    if (!config.entity_id) throw new Error("entity_id is required");
    this._config = config;
    this._source = "screen";
    this._monitor = 0;
    this._monitors = [];
    this._cameras = [];
    this._viewerId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    this._open = false;
    this._keepalive = null;
    this._unsub = null;
    this._info = "";
    this._selectedMonitor = -1;
    this._selectedCamera = -1;
    this._activeTab = "monitor";
    this._clickMode = "left";
    this._lastTouchX = 0;
    this._lastTouchY = 0;
    this._touchStartTime = 0;
    this._lastTapTime = 0;
    this.render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this.fetchMonitorInfo();
    this.updateUI();
  }

  _isDesktopAppOnline() {
    const entity = this._hass?.entities?.[this._config.entity_id];
    if (!entity?.device_id) return false;
    const deviceId = entity.device_id;
    const now = Date.now();
    for (const [id, ent] of Object.entries(this._hass.entities)) {
      if (ent.device_id !== deviceId) continue;
      const state = this._hass.states[id];
      if (!state) continue;
      const t = new Date(state.last_updated).getTime();
      if (now - t < 120000) return true;
    }
    return false;
  }

  async fetchMonitorInfo() {
    const online = this._isDesktopAppOnline();
    if (online === false) {
      this._info = "桌面应用未连接";
      this.renderTabs();
      this.updateUI();
      this._retryTimer = setTimeout(() => this.fetchMonitorInfo(), 5000);
      return;
    }
    await this.subscribe();
    await this.sendCommand("screen.stream_init");
    this.renderTabs();
    this.updateUI();
  }

  connectedCallback() { this.render(); }
  disconnectedCallback() {
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    this.stop();
  }

  render() {
    if (!this._root) {
      this._root = document.createElement("ha-card");
      this.appendChild(this._root);
      this._root.innerHTML = `
        <div style="padding:0;">
          <div id="header" style="padding:8px 16px 4px;">
            <div id="nameEl" style="font-size:14px;font-weight:500;color:var(--primary-text-color,#e0e0e0);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
            <div id="entityEl" style="font-size:11px;color:var(--secondary-text-color,#888);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
          </div>
          <canvas id="canvas" width="640" height="360"
            style="width:100%;height:auto;display:block;background:#000;"></canvas>
          <div id="infoEl" style="padding:4px 16px;font-size:11px;color:var(--secondary-text-color,#888);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
          <div id="tabBar" style="
            display:flex;
            border-top:1px solid rgba(255,255,255,0.1);
            overflow-x:auto;
            scrollbar-width:none;
          "></div>
          <div id="tabContent" style="padding:12px 16px;"></div>
        </div>`;

      this._canvas = this._root.querySelector("#canvas");
      this._ctx = this._canvas.getContext("2d");
      this._nameEl = this._root.querySelector("#nameEl");
      this._entityEl = this._root.querySelector("#entityEl");
      this._infoEl = this._root.querySelector("#infoEl");
      this._tabBar = this._root.querySelector("#tabBar");
      this._tabContent = this._root.querySelector("#tabContent");

      this._img = new Image();
      this._img.onload = () => {
        if (this._canvas) {
          this._ctx.drawImage(this._img, 0, 0, this._canvas.width, this._canvas.height);
        }
      };

      this.renderTabs();
      this.renderTabContent();
    }
    this.updateUI();
  }

  renderTabs() {
    if (!this._tabBar) return;
    const online = this._isDesktopAppOnline();
    
    if (online !== true) {
      this._tabBar.style.display = "none";
      this._tabContent.style.display = "none";
      return;
    }
    
    this._tabBar.style.display = "flex";
    this._tabContent.style.display = "block";

    const tabs = [
      { id: "monitor", label: "监控" },
      { id: "keyboard", label: "键鼠" },
      { id: "system", label: "系统" },
      { id: "control", label: "控制" }
    ];

    const tabStyle = (active) => `
      padding:10px 16px;
      border:none;
      border-bottom:2px solid ${active ? "var(--primary-color,#03a9f4)" : "transparent"};
      background:transparent;
      color:${active ? "var(--primary-color,#03a9f4)" : "var(--secondary-text-color,#aaa)"};
      font-size:13px;
      font-weight:500;
      cursor:pointer;
      white-space:nowrap;
      transition:all 0.15s;
    `;

    let html = "";
    tabs.forEach(tab => {
      html += `<button data-tab="${tab.id}" style="${tabStyle(this._activeTab === tab.id)}">${tab.label}</button>`;
    });

    this._tabBar.innerHTML = html;
    this._tabBar.querySelectorAll("button[data-tab]").forEach(btn => {
      btn.onclick = () => {
        this._activeTab = btn.dataset.tab;
        this.renderTabs();
        this.renderTabContent();
      };
    });
  }

  renderTabContent() {
    if (!this._tabContent) return;
    switch (this._activeTab) {
      case "monitor": this.renderMonitorTab(); break;
      case "keyboard": this.renderKeyboardTab(); break;
      case "system": this.renderSystemTab(); break;
      case "control": this.renderControlTab(); break;
    }
  }

  renderMonitorTab() {
    const sourceLabel = this._source === "camera" ? "摄像头" : "屏幕";
    const btnStyle = (active) => `
      padding:8px 16px;
      border:none;
      border-radius:8px;
      font-size:12px;
      font-weight:500;
      cursor:pointer;
      transition:all 0.15s;
      background:${active ? "var(--primary-color,#03a9f4)" : "rgba(255,255,255,0.1)"};
      color:${active ? "white" : "var(--secondary-text-color,#aaa)"};
    `;

    let html = '<div style="display:flex;flex-wrap:wrap;gap:8px;">';

    if (this._monitors.length > 0) {
      this._monitors.forEach((m, i) => {
        const active = this._source === "screen" && this._selectedMonitor === i;
        html += `<button data-type="screen" data-index="${i}" style="${btnStyle(active)}">${sourceLabel}${i + 1}</button>`;
      });
    }

    if (this._cameras.length > 0) {
      this._cameras.forEach((c, i) => {
        const active = this._source === "camera" && this._selectedCamera === i;
        html += `<button data-type="camera" data-index="${i}" style="${btnStyle(active)}">摄像头${i + 1}</button>`;
      });
    }

    html += '</div>';
    this._tabContent.innerHTML = html;

    this._tabContent.querySelectorAll("button[data-type]").forEach(btn => {
      btn.onclick = () => {
        const type = btn.dataset.type;
        const index = parseInt(btn.dataset.index, 10);
        if (type === "screen") {
          this._source = "screen";
          this._monitor = index;
          this._selectedMonitor = index;
          this._selectedCamera = -1;
        } else {
          this._source = "camera";
          this._monitor = index;
          this._selectedCamera = index;
          this._selectedMonitor = -1;
        }
        if (this._open) this.restart();
        else this.start();
      };
    });
  }

  renderKeyboardTab() {
    const btnStyle = (active) => `
      padding:8px 16px;
      border:none;
      border-radius:8px;
      font-size:12px;
      font-weight:500;
      cursor:pointer;
      transition:all 0.15s;
      background:${active ? "var(--primary-color,#03a9f4)" : "rgba(255,255,255,0.1)"};
      color:${active ? "white" : "var(--secondary-text-color,#aaa)"};
    `;

    this._tabContent.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:12px;">
        <div id="touchPanel" style="
          width:100%;
          height:150px;
          background:rgba(255,255,255,0.05);
          border:1px solid rgba(255,255,255,0.1);
          border-radius:8px;
          cursor:crosshair;
          touch-action:none;
        "></div>
        <div style="display:flex;gap:8px;">
          <button data-mode="left" style="${btnStyle(this._clickMode === "left")}">单击</button>
          <button data-mode="dblclick" style="${btnStyle(this._clickMode === "dblclick")}">双击</button>
          <button data-mode="right" style="${btnStyle(this._clickMode === "right")}">右键</button>
        </div>
        <div style="display:flex;gap:8px;">
          <input id="keyboardInput" type="text" placeholder="输入文字..." style="
            flex:1;
            padding:8px 12px;
            border:1px solid rgba(255,255,255,0.2);
            border-radius:8px;
            background:rgba(255,255,255,0.05);
            color:var(--primary-text-color,#e0e0e0);
            font-size:13px;
            outline:none;
          ">
          <button id="sendTextBtn" style="
            padding:8px 16px;
            border:none;
            border-radius:8px;
            background:var(--primary-color,#03a9f4);
            color:white;
            font-size:13px;
            cursor:pointer;
          ">发送</button>
        </div>
      </div>
    `;

    const touchPanel = this._tabContent.querySelector("#touchPanel");
    const keyboardInput = this._tabContent.querySelector("#keyboardInput");
    const sendTextBtn = this._tabContent.querySelector("#sendTextBtn");

    touchPanel.addEventListener("touchstart", (e) => {
      e.preventDefault();
      const touch = e.touches[0];
      this._lastTouchX = touch.clientX;
      this._lastTouchY = touch.clientY;
      this._touchStartTime = Date.now();
    });

    touchPanel.addEventListener("touchmove", (e) => {
      e.preventDefault();
      const touch = e.touches[0];
      const dx = touch.clientX - this._lastTouchX;
      const dy = touch.clientY - this._lastTouchY;
      this._lastTouchX = touch.clientX;
      this._lastTouchY = touch.clientY;
      this.sendCommand(`mouse.move_relative,${dx},${dy}`);
    });

    touchPanel.addEventListener("touchend", (e) => {
      e.preventDefault();
      const duration = Date.now() - this._touchStartTime;
      if (duration < 200) {
        this.handleTap();
      }
    });

    touchPanel.addEventListener("mousedown", (e) => {
      this._touchStartTime = Date.now();
      this._lastTapTime = 0;
      this._isMouseDown = true;
      this._lastMouseX = e.clientX;
      this._lastMouseY = e.clientY;
    });

    touchPanel.addEventListener("mousemove", (e) => {
      if (!this._isMouseDown) return;
      const dx = e.clientX - this._lastMouseX;
      const dy = e.clientY - this._lastMouseY;
      this._lastMouseX = e.clientX;
      this._lastMouseY = e.clientY;
      if (dx !== 0 || dy !== 0) {
        this.sendCommand(`mouse.move_relative,${dx},${dy}`);
      }
    });

    touchPanel.addEventListener("mouseup", (e) => {
      this._isMouseDown = false;
      const duration = Date.now() - this._touchStartTime;
      if (duration < 200) {
        this.handleTap();
      }
    });

    touchPanel.addEventListener("mouseleave", () => {
      this._isMouseDown = false;
    });

    touchPanel.addEventListener("dblclick", (e) => {
      e.preventDefault();
      this.sendCommand("mouse.dblclick_left");
    });

    this._tabContent.querySelectorAll("button[data-mode]").forEach(btn => {
      btn.onclick = () => {
        this._clickMode = btn.dataset.mode;
        this.renderTabContent();
      };
    });

    sendTextBtn.onclick = () => {
      const text = keyboardInput.value.trim();
      if (text) {
        this.sendCommand(`keyboard.type,${text}`);
        keyboardInput.value = "";
      }
    };

    keyboardInput.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        sendTextBtn.click();
      }
    });
  }

  handleTap() {
    const now = Date.now();
    const isDoubleClick = (now - this._lastTapTime) < 300;
    this._lastTapTime = now;

    if (this._clickMode === "dblclick") {
      if (isDoubleClick) {
        this.sendCommand("mouse.dblclick_left");
      } else {
        this.sendCommand("mouse.click_left");
      }
    } else if (this._clickMode === "right") {
      this.sendCommand("mouse.click_right");
    } else {
      if (isDoubleClick) {
        this.sendCommand("mouse.dblclick_left");
      } else {
        this.sendCommand("mouse.click_left");
      }
    }
  }

  renderSystemTab() {
    const btnStyle = (dangerous) => `
      padding:12px 20px;
      border:none;
      border-radius:8px;
      font-size:13px;
      font-weight:500;
      cursor:pointer;
      transition:all 0.15s;
      background:${dangerous ? "rgba(219,68,55,0.2)" : "rgba(255,255,255,0.1)"};
      color:${dangerous ? "#db4437" : "var(--secondary-text-color,#aaa)"};
    `;

    this._tabContent.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;">
        <button data-cmd="screen.lock" style="${btnStyle(false)}">锁屏</button>
        <button data-cmd="screen.off" style="${btnStyle(false)}">熄屏</button>
        <button data-cmd="screen.on" style="${btnStyle(false)}">亮屏</button>
        <button data-cmd="system.shutdown" data-dangerous="true" style="${btnStyle(true)}">关机</button>
        <button data-cmd="system.restart" data-dangerous="true" style="${btnStyle(true)}">重启</button>
        <button data-cmd="system.sleep" style="${btnStyle(false)}">睡眠</button>
      </div>
    `;

    this._tabContent.querySelectorAll("button[data-cmd]").forEach(btn => {
      btn.onclick = () => {
        const cmd = btn.dataset.cmd;
        const dangerous = btn.dataset.dangerous === "true";
        if (dangerous) {
          this.showConfirmDialog(cmd);
        } else {
          this.sendCommand(cmd);
        }
      };
    });
  }

  showConfirmDialog(command) {
    const labels = { "system.shutdown": "关机", "system.restart": "重启" };
    const label = labels[command] || command;

    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:9999;";

    const dialog = document.createElement("div");
    dialog.style.cssText = "background:var(--card-background-color,#1e1e1e);border-radius:12px;padding:20px;min-width:280px;box-shadow:0 4px 20px rgba(0,0,0,0.3);";
    dialog.innerHTML = `
      <div style="font-size:16px;font-weight:500;color:var(--primary-text-color,#e0e0e0);margin-bottom:12px;">确认${label}</div>
      <div style="font-size:14px;color:var(--secondary-text-color,#aaa);margin-bottom:20px;">确定要执行${label}操作吗？</div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button id="cancelBtn" style="padding:8px 16px;border:none;border-radius:8px;font-size:14px;cursor:pointer;background:rgba(255,255,255,0.1);color:var(--secondary-text-color,#aaa);">取消</button>
        <button id="confirmBtn" style="padding:8px 16px;border:none;border-radius:8px;font-size:14px;cursor:pointer;background:var(--error-color,#db4437);color:white;">确认</button>
      </div>
    `;

    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    dialog.querySelector("#cancelBtn").onclick = () => document.body.removeChild(overlay);
    dialog.querySelector("#confirmBtn").onclick = () => {
      document.body.removeChild(overlay);
      this.sendCommand(command);
    };
    overlay.onclick = (e) => { if (e.target === overlay) document.body.removeChild(overlay); };
  }

  renderControlTab() {
    const sectionStyle = "margin-bottom:16px;";
    const sectionTitle = "font-size:12px;font-weight:500;color:var(--secondary-text-color,#888);margin-bottom:8px;";
    const btnStyle = "padding:8px 16px;border:none;border-radius:8px;font-size:12px;font-weight:500;cursor:pointer;transition:all 0.15s;background:rgba(255,255,255,0.1);color:var(--secondary-text-color,#aaa);";
    const inputStyle = "flex:1;padding:8px 12px;border:1px solid rgba(255,255,255,0.2);border-radius:8px;background:rgba(255,255,255,0.05);color:var(--primary-text-color,#e0e0e0);font-size:13px;outline:none;";
    const sendBtnStyle = "padding:8px 16px;border:none;border-radius:8px;background:var(--primary-color,#03a9f4);color:white;font-size:13px;cursor:pointer;";

    this._tabContent.innerHTML = `
      <div style="${sectionStyle}">
        <div style="${sectionTitle}">媒体</div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          <button data-cmd="media.play_pause" style="${btnStyle}">播放/暂停</button>
          <button data-cmd="media.prev" style="${btnStyle}">上一曲</button>
          <button data-cmd="media.next" style="${btnStyle}">下一曲</button>
        </div>
      </div>
      <div style="${sectionStyle}">
        <div style="${sectionTitle}">音量</div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          <button data-cmd="audio.volume_up" style="${btnStyle}">音量+</button>
          <button data-cmd="audio.volume_down" style="${btnStyle}">音量-</button>
          <button data-cmd="audio.mute" style="${btnStyle}">静音</button>
        </div>
      </div>
      <div style="${sectionStyle}">
        <div style="${sectionTitle}">语音</div>
        <div style="display:flex;gap:8px;">
          <input id="ttsInput" type="text" placeholder="输入语音内容..." style="${inputStyle}">
          <button id="ttsSpeakBtn" style="${sendBtnStyle}">播报</button>
          <button id="ttsStopBtn" style="${btnStyle}">停止</button>
        </div>
      </div>
      <div style="${sectionStyle}">
        <div style="${sectionTitle}">应用</div>
        <div style="display:flex;gap:8px;margin-bottom:8px;">
          <input id="appLaunchInput" type="text" placeholder="应用名/路径..." style="${inputStyle}">
          <button id="appLaunchBtn" style="${sendBtnStyle}">启动</button>
        </div>
        <div style="display:flex;gap:8px;margin-bottom:8px;">
          <input id="appUrlInput" type="text" placeholder="URL地址..." style="${inputStyle}">
          <button id="appUrlBtn" style="${sendBtnStyle}">打开</button>
        </div>
        <div style="display:flex;gap:8px;">
          <input id="appFocusInput" type="text" placeholder="窗口名..." style="${inputStyle}">
          <button id="appFocusBtn" style="${sendBtnStyle}">聚焦</button>
        </div>
      </div>
      <div style="${sectionStyle}">
        <div style="${sectionTitle}">剪贴板</div>
        <div style="display:flex;gap:8px;margin-bottom:8px;">
          <button id="clipboardGetBtn" style="${btnStyle}">获取剪贴板</button>
        </div>
        <div style="display:flex;gap:8px;">
          <input id="clipboardSetInput" type="text" placeholder="剪贴板内容..." style="${inputStyle}">
          <button id="clipboardSetBtn" style="${sendBtnStyle}">设置</button>
        </div>
      </div>
    `;

    this._tabContent.querySelectorAll("button[data-cmd]").forEach(btn => {
      btn.onclick = () => this.sendCommand(btn.dataset.cmd);
    });

    const ttsInput = this._tabContent.querySelector("#ttsInput");
    const ttsSpeakBtn = this._tabContent.querySelector("#ttsSpeakBtn");
    const ttsStopBtn = this._tabContent.querySelector("#ttsStopBtn");
    ttsSpeakBtn.onclick = () => {
      const text = ttsInput.value.trim();
      if (text) this.sendCommand(`tts.speak,${text}`);
    };
    ttsStopBtn.onclick = () => this.sendCommand("tts.stop");

    const appLaunchInput = this._tabContent.querySelector("#appLaunchInput");
    const appLaunchBtn = this._tabContent.querySelector("#appLaunchBtn");
    appLaunchBtn.onclick = () => {
      const text = appLaunchInput.value.trim();
      if (text) this.sendCommand(`app.launch,${text}`);
    };

    const appUrlInput = this._tabContent.querySelector("#appUrlInput");
    const appUrlBtn = this._tabContent.querySelector("#appUrlBtn");
    appUrlBtn.onclick = () => {
      const text = appUrlInput.value.trim();
      if (text) this.sendCommand(`app.open_url,${text}`);
    };

    const appFocusInput = this._tabContent.querySelector("#appFocusInput");
    const appFocusBtn = this._tabContent.querySelector("#appFocusBtn");
    appFocusBtn.onclick = () => {
      const text = appFocusInput.value.trim();
      if (text) this.sendCommand(`app.window_focus,${text}`);
    };

    const clipboardGetBtn = this._tabContent.querySelector("#clipboardGetBtn");
    clipboardGetBtn.onclick = () => this.sendCommand("clipboard.get");

    const clipboardSetInput = this._tabContent.querySelector("#clipboardSetInput");
    const clipboardSetBtn = this._tabContent.querySelector("#clipboardSetBtn");
    clipboardSetBtn.onclick = () => {
      const text = clipboardSetInput.value.trim();
      if (text) this.sendCommand(`clipboard.set,${text}`);
    };
  }

  updateUI() {
    if (this._nameEl) {
      let name = "";
      const entity = this._hass?.entities?.[this._config.entity_id];
      if (entity) {
        if (entity.has_entity_name && entity.device_id) {
          const device = this._hass?.devices?.[entity.device_id];
          name = device?.name_by_user || device?.name || "";
        } else {
          name = entity.name || entity.friendly_name || "";
        }
      }
      this._nameEl.textContent = name || this._config.entity_id.replace("notify.", "");
    }
    if (this._entityEl) {
      const state = this._hass?.states?.[this._config.entity_id];
      if (state?.last_updated) {
        const lastUpdate = new Date(state.last_updated);
        const now = new Date();
        const diff = Math.floor((now - lastUpdate) / 1000);
        let timeText;
        if (diff < 60) timeText = `${diff}秒前更新`;
        else if (diff < 3600) timeText = `${Math.floor(diff / 60)}分钟前更新`;
        else if (diff < 86400) timeText = `${Math.floor(diff / 3600)}小时前更新`;
        else timeText = `${Math.floor(diff / 86400)}天前更新`;
        this._entityEl.textContent = timeText;
      } else {
        this._entityEl.textContent = "未连接";
      }
    }
    if (this._infoEl) {
      this._infoEl.textContent = this._info || "就绪";
    }
  }

  async start() {
    this._open = true;
    this.subscribe();
    await this.sendCommand("screen.stream_start");
    this._keepalive = setInterval(() => this.sendCommand("screen.stream_keepalive"), 3000);
    this.renderTabs();
    this.updateUI();
  }

  stop() {
    this._open = false;
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    if (this._keepalive) { clearInterval(this._keepalive); this._keepalive = null; }
    this.sendCommand("screen.stream_stop");
    if (this._unsub) { this._unsub(); this._unsub = null; }
    if (this._ctx) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    this._info = "";
    this.renderTabs();
    this.updateUI();
  }

  restart() {
    this.sendCommand("screen.stream_stop");
    if (this._keepalive) { clearInterval(this._keepalive); this._keepalive = null; }
    this._open = true;
    this.subscribe();
    this.sendCommand("screen.stream_start");
    this._keepalive = setInterval(() => this.sendCommand("screen.stream_keepalive"), 3000);
  }

  async subscribe() {
    if (this._unsub) { this._unsub(); this._unsub = null; }
    if (!this._hass || !this._hass.connection) return;
    this._unsub = await this._hass.connection
      .subscribeEvents((ev) => this.onEvent(ev), "desktop_stream_frame");
  }

  onEvent(ev) {
    const d = (ev && ev.data) || {};

    // 多机串台过滤：事件总线是全局广播，只处理本卡片所属设备发出的帧。
    // 取 device.name（注册名）而非 name_by_user（用户可改），与桌面端事件里的 device 字段对应。
    if (!this._myDevice && this._hass) {
      const ent = this._hass.entities?.[this._config.entity_id];
      this._myDevice = this._hass.devices?.[ent?.device_id]?.name || null;
    }
    if (this._myDevice && d.device && d.device !== this._myDevice) return;

    if (d.monitors && d.monitors.length !== this._monitors.length) {
      this._monitors = d.monitors;
      if (this._activeTab === "monitor") this.renderMonitorTab();
    }

    if (d.cameras && d.cameras.length !== this._cameras.length) {
      this._cameras = d.cameras;
      if (this._activeTab === "monitor") this.renderMonitorTab();
    }

    if (d.monitor !== undefined && d.source === "screen" && d.monitor !== this._monitor) return;
    if (d.camera !== undefined && d.source === "camera" && d.camera !== this._monitor) return;

    if (d.image) {
      if (this._canvas && d.width && d.height) {
        if (this._canvas.width !== d.width || this._canvas.height !== d.height) {
          this._canvas.width = d.width;
          this._canvas.height = d.height;
        }
      }
      if (this._img) {
        const format = d.format || "jpeg";
        this._img.src = `data:image/${format};base64,` + d.image;
      }
      const sourceLabel = this._source === "camera" ? "摄像头" : "屏幕";
      const idx = this._source === "camera" ? this._selectedCamera : this._selectedMonitor;
      const label = `${sourceLabel}${(idx || 0) + 1}`;
      this._info = `${label} ${d.width || "?"}x${d.height || "?"} @${d.fps || "?"}fps`
        + (d.bw_kbps ? ` · ${d.bw_kbps}kbps` : "");
      this.updateUI();
    } else if (d.image === "") {
      if (this._ctx) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
      this._info = "已停止";
      this.updateUI();
    }
  }

  async sendCommand(command) {
    if (!this._hass) return;
    try {
      const params = `${this._source},${this._viewerId},${this._monitor}`;
      await this._hass.callService("notify", "send_message", {
        entity_id: this._config.entity_id,
        title: params,
        message: command,
      }, undefined, false);
    } catch (e) { /* ignore */ }
  }

  getCardSize() { return 6; }

  getGridOptions() {
    return { rows: 6, columns: "full", min_rows: 4, min_columns: 4 };
  }

  static getStubConfig() {
    return {};
  }

  static getConfigForm() {
    return {
      schema: [
        {
          name: "entity_id",
          required: true,
          selector: {
            entity: { filter: { domain: "notify" } },
          },
        },
      ],
      computeLabel: (schema) => {
        if (schema.name === "entity_id") return "通知实体";
        return undefined;
      },
    };
  }
}

if (!customElements.get("desktop-stream-card")) customElements.define("desktop-stream-card", DesktopStreamCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "desktop-stream-card",
  name: "桌面控制卡片",
  description: "桌面监控与远程控制",
});
