/**
 * renderer.js is BlushHub's sandboxed UI entry point.
 *
 * It coordinates window controls, dual-theme switching, BlushAPI PKCE login,
 * real-time tool detection, one-click installation with streaming logs,
 * protocol-aware group/model selection, atomic config import & backup restore,
 * and the built-in balance recharge / redeem panel.
 */
import { bindSegmentedControl, createArmedButton, createToastController } from "./dialog-controls.js";
import { byId, el, formatDateTime, formatRate, formatUsdBalance } from "./dom.js";
import { createRechargePanel } from "./recharge-panel.js";

const api = window.blushHub;

const CLIENT_PROTOCOLS = {
  codex: ["openai_responses", "openai_chat_completions"],
  claude: ["anthropic_messages"],
  antigravity: ["gemini_generate_content"],
};

const TOOL_SPECS = [
  {
    id: "codex",
    title: "OpenAI Codex 桌面客户端",
    packageHint: "OpenAI.Codex Desktop",
    description: "OpenAI 官方图形化桌面端应用，一键写入 ~/.codex/config.toml 专属服务商令牌，不破坏原有桌面登录会话与 MCP 插件。",
    configLabel: "~/.codex/config.toml",
  },
  {
    id: "claude",
    title: "Claude 桌面客户端（内置 Claude Code）",
    packageHint: "Anthropic.Claude Desktop",
    description: "Anthropic 官方图形化桌面客户端（侧边栏内置 Code 编程界面），一键内置下载安装包并无损接入 BlushAPI 模型。",
    configLabel: "~/.claude/settings.json",
  },
  {
    id: "antigravity",
    title: "Google Antigravity（反重力桌面版）",
    packageHint: "Google.Antigravity Desktop",
    description: "Google 反重力官方桌面端，一键内置直链下载安装包，并自动向桌面端注入零依赖 BlushAPI 中转桥接插件。",
    configLabel: "~/.gemini/config/plugins/blushapi",
  },
];

function modelMatchesClient(model, clientId) {
  const required = CLIENT_PROTOCOLS[clientId];
  if (!required || !model?.id) return false;
  if (Array.isArray(model.protocols) && model.protocols.length > 0) {
    return required.some((proto) => model.protocols.includes(proto));
  }
  const lower = model.id.toLowerCase();
  if (clientId === "claude") {
    return lower.includes("claude") || lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku");
  }
  if (clientId === "antigravity") return lower.includes("gemini");
  return !lower.startsWith("gpt-image") && !lower.startsWith("nano-banana") && !lower.startsWith("sora") && !lower.startsWith("veo");
}

// Application state
const state = {
  activeView: "tools",
  auth: { state: "checking", origin: "https://blushapi.com", user: null },
  settings: null,
  settingsMeta: null,
  catalog: null,
  catalogError: "",
  inspection: null,
  installingTarget: null,
  installLines: [],
  draftSelections: {
    codex: { groupId: null, modelId: "" },
    claude: { groupId: null, modelId: "", opusModelId: "", haikuModelId: "", useAntigravityRoute: false },
    antigravity: { groupId: null, modelId: "" },
  },
};

const showToast = createToastController(byId("toastRegion"));

const rechargePanel = createRechargePanel({
  root: byId("viewRecharge"),
  api,
  showToast,
  getAuthUser: () => state.auth?.user ?? null,
});

// Theme Management
const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme(themePref = state.settings?.theme ?? "dark") {
  const isDark = themePref === "dark" || (themePref === "system" && systemDarkQuery.matches);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
}

systemDarkQuery.addEventListener("change", () => {
  if (state.settings?.theme === "system") applyTheme("system");
});

// Window Controls
byId("winMinBtn")?.addEventListener("click", () => void api.windowMinimize());
byId("winMaxBtn")?.addEventListener("click", () => void api.windowToggleMaximize());
byId("winCloseBtn")?.addEventListener("click", () => void api.windowClose());

byId("themeQuickToggle")?.addEventListener("click", async () => {
  const currentlyDark = document.documentElement.classList.contains("dark");
  const nextTheme = currentlyDark ? "light" : "dark";
  applyTheme(nextTheme);
  await api.updateSettings({ theme: nextTheme });
});

// Sidebar View Navigation
const navButtons = [...document.querySelectorAll("[data-nav-view]")];

function navigateTo(viewName, { rechargeTab = "online" } = {}) {
  state.activeView = ["tools", "recharge", "settings"].includes(viewName) ? viewName : "tools";
  for (const btn of navButtons) {
    btn.classList.toggle("is-active", btn.dataset.navView === state.activeView);
  }
  const signedIn = state.auth.state === "signed-in";
  byId("authStage").hidden = signedIn;
  byId("appSidebar").hidden = !signedIn;
  byId("viewTools").hidden = !signedIn || state.activeView !== "tools";
  byId("viewRecharge").hidden = !signedIn || state.activeView !== "recharge";
  byId("viewSettings").hidden = !signedIn || state.activeView !== "settings";

  if (signedIn && state.activeView === "recharge") {
    rechargePanel.activate(rechargeTab);
  }
}

for (const btn of navButtons) {
  btn.addEventListener("click", () => navigateTo(btn.dataset.navView));
}

byId("sidebarQuickRechargeBtn")?.addEventListener("click", () => navigateTo("recharge", { rechargeTab: "online" }));
byId("gotoRechargeBtn")?.addEventListener("click", () => navigateTo("recharge", { rechargeTab: "online" }));
byId("gotoRedeemBtn")?.addEventListener("click", () => navigateTo("recharge", { rechargeTab: "redeem" }));

// Auth Controls
byId("signInBtn")?.addEventListener("click", () => void api.signIn());
byId("signInPkceBtn")?.addEventListener("click", () => void api.signInPkce());
byId("reopenAuthBtn")?.addEventListener("click", async () => {
  const res = await api.reopenAuthorizePage();
  if (!res?.ok) showToast({ message: res?.error || "无法重新打开浏览器。", tone: "error" });
});
byId("retrySessionBtn")?.addEventListener("click", () => void api.retrySession());
byId("cancelSignInBtn")?.addEventListener("click", () => void api.cancelSignIn());

byId("preLoginOriginSaveBtn")?.addEventListener("click", async () => {
  const raw = byId("preLoginOriginInput").value.trim();
  const res = await api.updateSettings({ authBaseUrlOverride: raw });
  if (!res?.ok) {
    showToast({ heading: "站点地址无效", message: res?.error || "请输入合法的 HTTPS 地址。", tone: "error" });
    return;
  }
  showToast({ message: raw ? `已切换至 ${res.meta?.effectiveAuthOrigin}` : "已恢复默认站点 https://blushapi.com", tone: "success" });
});

function renderAuthStage() {
  const st = state.auth;
  const originHost = (() => {
    try {
      return new URL(st.origin || state.settingsMeta?.effectiveAuthOrigin || "https://blushapi.com").host;
    } catch {
      return "blushapi.com";
    }
  })();
  byId("titlebarOriginLabel").textContent = originHost;

  const banner = byId("authMessageBanner");
  const bannerText = byId("authMessageText");
  if (st.message) {
    banner.hidden = false;
    banner.className = st.notice ? "banner" : "banner banner-danger";
    bannerText.textContent = st.message;
  } else {
    banner.hidden = true;
  }

  const titleNode = byId("authStateTitle");
  const descNode = byId("authStateDesc");
  const signInBtn = byId("signInBtn");
  const signInPkceBtn = byId("signInPkceBtn");
  const reopenBtn = byId("reopenAuthBtn");
  const retryBtn = byId("retrySessionBtn");
  const cancelBtn = byId("cancelSignInBtn");

  if (st.state === "checking") {
    titleNode.textContent = "正在验证本机安全会话…";
    descNode.textContent = "正在与 BlushAPI 核对登录状态与账户额度。";
    signInBtn.disabled = true;
    if (signInPkceBtn) signInPkceBtn.hidden = true;
    reopenBtn.hidden = true;
    retryBtn.hidden = true;
    cancelBtn.hidden = true;
  } else if (st.state === "waiting-browser") {
    const isWebWin = st.loginMode === "web-window";
    titleNode.textContent = isWebWin ? "请在弹出的登录窗口中登录…" : "等待浏览器完成授权…";
    descNode.textContent = isWebWin
      ? "支持邮箱密码、LinuxDo、Google、微信等方式登录，登录成功后窗口将自动关闭并同步账号数据。"
      : "已在系统默认浏览器打开 BlushAPI 授权页面，确认授权后将自动返回客户端。";
    signInBtn.disabled = true;
    if (signInPkceBtn) signInPkceBtn.hidden = true;
    reopenBtn.hidden = isWebWin ? false : !st.canReopenBrowser;
    retryBtn.hidden = true;
    cancelBtn.hidden = false;
  } else if (st.state === "exchanging") {
    titleNode.textContent = "正在建立安全会话并同步余额…";
    descNode.textContent = "已获取授权凭证，正在拉取账户信息。";
    signInBtn.disabled = true;
    if (signInPkceBtn) signInPkceBtn.hidden = true;
    reopenBtn.hidden = true;
    retryBtn.hidden = true;
    cancelBtn.hidden = true;
  } else {
    titleNode.textContent = "使用 BlushAPI 账号登录";
    descNode.textContent = "支持一键拉取所有已授权模型分组、自动配置本地编程工具并同步账户余额。";
    signInBtn.disabled = false;
    if (signInPkceBtn) {
      signInPkceBtn.hidden = false;
      signInPkceBtn.disabled = false;
    }
    reopenBtn.hidden = true;
    retryBtn.hidden = !st.canRetrySaved;
    cancelBtn.hidden = true;
  }
}

function renderAccountSummary() {
  const user = state.auth?.user;
  const displayName = user?.username || user?.email || (state.auth?.accountId ? `用户 #${state.auth.accountId}` : "已登录账号");
  const balanceText = formatUsdBalance(user?.balance ?? 0);

  byId("sidebarUserName").textContent = displayName;
  byId("sidebarUserBalance").textContent = balanceText;
  byId("topBalanceText").textContent = balanceText;

  const subs = Array.isArray(user?.activeSubscriptions) ? user.activeSubscriptions : [];
  byId("topSubSummaryText").textContent = subs.length > 0 ? `· 生效订阅 ${subs.length} 项` : "";
  rechargePanel.updateUser(user);
}

// Install Progress Streaming Log
byId("hideInstallLogBtn")?.addEventListener("click", () => {
  if (!state.installingTarget) byId("installLogBox").hidden = true;
});

byId("cancelInstallBtn")?.addEventListener("click", async () => {
  await api.cancelInstall();
  showToast({ message: "已发送终止安装指令。" });
});

api.onInstallProgress((progress) => {
  if (!progress) return;
  const logBox = byId("installLogBox");
  const logTitle = byId("installLogTitle");
  const logPre = byId("installLogPre");
  const progressWrap = byId("installProgressWrap");
  const progressBar = byId("installProgressBar");
  const percentLabel = byId("installPercentLabel");

  logBox.hidden = false;
  const specTitle = TOOL_SPECS.find((s) => s.id === progress.target)?.title || progress.target;
  logTitle.textContent = `客户端下载与安装 · ${specTitle}`;

  if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
    progressWrap.hidden = false;
    progressBar.value = Math.max(0, Math.min(100, progress.percent));
    percentLabel.textContent = `${Math.round(progress.percent)}%`;
  } else if (progress.phase === "resolving" || progress.phase === "installing") {
    progressWrap.hidden = false;
    progressBar.removeAttribute("value");
    percentLabel.textContent = "";
  }

  if (progress.line) {
    // Coalesce rapid download percentage lines into the last line so the log stays clean and readable.
    const prevLine = state.installLines.at(-1) || "";
    if (progress.phase === "downloading" && prevLine.startsWith("正在从") && prevLine.includes("下载安装包：")) {
      state.installLines[state.installLines.length - 1] = progress.line;
    } else {
      state.installLines.push(progress.line);
      if (state.installLines.length > 120) state.installLines.shift();
    }
    logPre.textContent = state.installLines.join("\n");
    logPre.scrollTop = logPre.scrollHeight;
  }
});

async function triggerInstall(target, title) {
  if (state.installingTarget) {
    showToast({ message: "当前已有客户端下载任务正在进行，请稍候。", tone: "error" });
    return;
  }
  state.installingTarget = target;
  state.installLines = [`准备下载并安装 ${title}…`];
  byId("installLogBox").hidden = false;
  byId("installProgressWrap").hidden = false;
  byId("installProgressBar").value = 0;
  byId("installPercentLabel").textContent = "0%";
  byId("installLogTitle").textContent = `正在下载 · ${title}`;
  byId("installLogPre").textContent = state.installLines.join("\n");
  byId("cancelInstallBtn").hidden = false;
  renderToolsView();

  try {
    const res = await api.installTool(target);
    if (res?.inspection?.ok) state.inspection = res.inspection;
    if (res?.ok) {
      showToast({
        heading: res.openedStore
          ? "已打开系统商店安装页"
          : res.openedAppInstaller
            ? "已打开 Windows 应用安装器"
            : res.openedBrowser
              ? "已打开官方下载页"
              : `${title} 安装完成`,
        message: res.openedStore
          ? "在弹出的 Microsoft Store 窗口点击「获取 / 安装」即可一键完成桌面端部署。"
          : res.openedAppInstaller
            ? "在弹出的 Windows 安装窗口点击「安装」即可完成离线部署。"
            : res.openedBrowser
              ? "完成安装包引导后点击「刷新检测与模型目录」即可。"
              : "桌面客户端安装状态已自动更新，现在可直接一键导入配置并启动客户端。",
        tone: "success",
      });
    } else {
      showToast({ heading: `${title} 下载或安装未完成`, message: res?.error || "请查看进度面板说明后重试。", tone: "error" });
    }
  } finally {
    state.installingTarget = null;
    byId("cancelInstallBtn").hidden = true;
    renderToolsView();
  }
}

// Catalog & Tool Selection Helpers
function syncDraftSelectionsFromSettingsAndCatalog() {
  const saved = state.settings?.toolSelections ?? {};
  state.draftSelections.claude.useAntigravityRoute = Boolean(state.settings?.claudeUseAntigravityRoute);

  for (const spec of TOOL_SPECS) {
    const clientId = spec.id;
    const savedTool = saved[clientId] ?? {};
    const draft = state.draftSelections[clientId];
    const inspectedModel = state.inspection?.tools?.[clientId]?.config?.activeModel || "";

    const compatibleGroups = (state.catalog?.groups ?? []).filter((g) =>
      g.models.some((m) => modelMatchesClient(m, clientId)),
    );

    if (!compatibleGroups.length) continue;

    // Pick group: current draft -> saved setting -> activeGroupId -> first compatible
    const preferredGroupIds = [draft.groupId, savedTool.groupId, state.catalog?.activeGroupId].filter(Boolean);
    const chosenGroup =
      preferredGroupIds.map((gid) => compatibleGroups.find((g) => g.id === gid)).find(Boolean) ?? compatibleGroups[0];

    draft.groupId = chosenGroup.id;

    const compatibleModels = chosenGroup.models.filter((m) => modelMatchesClient(m, clientId));
    const preferredModels = [draft.modelId, savedTool.modelId, inspectedModel].filter(Boolean);
    const chosenModel =
      preferredModels.map((mid) => compatibleModels.find((m) => m.id === mid)).find(Boolean) ?? compatibleModels[0];

    draft.modelId = chosenModel?.id ?? "";

    if (clientId === "claude") {
      draft.opusModelId = compatibleModels.some((m) => m.id === (draft.opusModelId || savedTool.opusModelId))
        ? (draft.opusModelId || savedTool.opusModelId)
        : "";
      draft.haikuModelId = compatibleModels.some((m) => m.id === (draft.haikuModelId || savedTool.haikuModelId))
        ? (draft.haikuModelId || savedTool.haikuModelId)
        : "";
    }
  }
}

function formatInstallStatus(_toolId, toolData) {
  if (!toolData) return { dot: "", label: "正在检测…" };
  if (toolData.installed) {
    return { dot: "is-ok", label: `桌面版已安装${toolData.version ? ` v${toolData.version}` : ""}` };
  }
  return { dot: "is-warn", label: "未检测到桌面客户端" };
}

function renderToolsView() {
  const catalogTextNode = byId("topCatalogSummaryText");
  if (state.catalog?.groups?.length) {
    const totalModels = new Set(state.catalog.groups.flatMap((g) => g.models.map((m) => m.id))).size;
    catalogTextNode.textContent = `已同步 ${state.catalog.groups.length} 个可用模型分组 · 共 ${totalModels} 款模型可供一键导入`;
  } else if (state.catalogError) {
    catalogTextNode.textContent = state.catalogError;
  } else {
    catalogTextNode.textContent = "正在同步可用模型分组…";
  }

  const container = byId("toolsListContainer");
  container.replaceChildren();

  for (const spec of TOOL_SPECS) {
    const clientId = spec.id;
    const toolData = state.inspection?.tools?.[clientId];
    const cfg = toolData?.config;
    const draft = state.draftSelections[clientId];
    const installSt = formatInstallStatus(clientId, toolData);

    const compatibleGroups = (state.catalog?.groups ?? []).filter((g) =>
      g.models.some((m) => modelMatchesClient(m, clientId)),
    );
    const activeGroup = compatibleGroups.find((g) => g.id === draft.groupId) ?? compatibleGroups[0] ?? null;
    const compatibleModels = activeGroup ? activeGroup.models.filter((m) => modelMatchesClient(m, clientId)) : [];

    if (activeGroup && draft.groupId !== activeGroup.id) draft.groupId = activeGroup.id;
    if (compatibleModels.length && !compatibleModels.some((m) => m.id === draft.modelId)) {
      draft.modelId = compatibleModels[0].id;
    }

    // Header Row: Tool name, install status, config badge, and binary actions
    const configSummary = cfg?.configured
      ? `已接入 BlushAPI${cfg.activeModel ? ` · ${cfg.activeModel}` : ""}`
      : "尚未导入配置";

    const isInstallingThis = state.installingTarget === clientId;
    const hasBundledOffline = Boolean(toolData?.bundled?.available);
    const installBtnLabel = isInstallingThis
      ? "下载安装中…"
      : toolData?.installed
        ? hasBundledOffline
          ? "离线重装 / 更新"
          : "重装 / 更新客户端"
        : hasBundledOffline
          ? "一键离线安装（已内置）"
          : "一键下载客户端";

    const installBtn = el("button", {
      className: "btn-secondary btn-sm",
      type: "button",
      disabled: Boolean(state.installingTarget),
      text: installBtnLabel,
      onClick: () => void triggerInstall(clientId, spec.title),
    });

    const localPkgBtn = el("button", {
      className: "btn-ghost btn-sm",
      type: "button",
      disabled: Boolean(state.installingTarget),
      title: "选择本机已下载的 .exe 或 .msix 离线安装包直接安装",
      text: "本地包安装",
      onClick: async () => {
        if (state.installingTarget) return;
        state.installingTarget = clientId;
        renderToolsView();
        try {
          const res = await api.installLocalToolFile(clientId);
          if (res?.inspection?.ok) state.inspection = res.inspection;
          if (res?.canceled) return;
          if (res?.ok) {
            showToast({
              heading: res.openedAppInstaller ? "已打开 Windows 应用安装器" : `${spec.title} 安装完成`,
              message: res.openedAppInstaller
                ? "在弹出的安装窗口点击「安装」即可完成离线部署。"
                : "离线安装包已部署完成，现在可直接一键导入配置。",
              tone: "success",
            });
          } else {
            showToast({ heading: "离线安装包部署未完成", message: res?.error || "请检查安装包文件是否完整。", tone: "error" });
          }
        } finally {
          state.installingTarget = null;
          renderToolsView();
        }
      },
    });

    const launchBtn = el("button", {
      className: "btn-secondary btn-sm",
      type: "button",
      disabled: !toolData?.installed,
      text: "打开客户端",
      onClick: async () => {
        const res = await api.launchTool(clientId);
        if (!res?.ok) showToast({ message: res?.error || "打开客户端失败。", tone: "error" });
      },
    });

    const docsBtn = el("button", {
      className: "btn-ghost btn-sm",
      type: "button",
      text: "官方页面",
      onClick: () => void api.openOfficialDocs(clientId),
    });

    const headerRow = el(
      "div",
      "group-row",
      el(
        "div",
        "row-copy",
        el(
          "div",
          "row-title-line",
          el("span", { className: "row-title", text: spec.title }),
          el("span", "status-indicator", el("span", `status-dot ${installSt.dot}`), el("span", { text: installSt.label })),
          hasBundledOffline &&
            el(
              "span",
              "status-indicator",
              el("span", "status-dot is-ok"),
              el("span", { text: `内置离线包${toolData.bundled.version ? ` v${toolData.bundled.version}` : ""}` }),
            ),
          el("span", "status-indicator", el("span", `status-dot ${cfg?.configured ? "is-ok" : ""}`), el("span", { text: configSummary })),
        ),
        el("span", { className: "row-desc", text: spec.description }),
      ),
      el("div", "row-controls", installBtn, localPkgBtn, launchBtn, docsBtn),
    );

    // Row 2: Group & Model Selectors
    let selectionRow;
    if (!compatibleGroups.length) {
      selectionRow = el(
        "div",
        "group-row",
        el("span", {
          className: "row-desc",
          text: state.catalog
            ? "当前账号下暂无支持该客户端协议的模型分组，请前往控制台检查分组权限或点击右上角刷新。"
            : "正在加载兼容分组与模型列表…",
        }),
      );
    } else {
      const groupSelect = el(
        "select",
        {
          className: "select-input",
          "aria-label": `${spec.title} 模型分组`,
          onChange: (e) => {
            draft.groupId = Number(e.target.value);
            const nextGrp = compatibleGroups.find((g) => g.id === draft.groupId);
            const nextModels = nextGrp ? nextGrp.models.filter((m) => modelMatchesClient(m, clientId)) : [];
            draft.modelId = nextModels[0]?.id ?? "";
            renderToolsView();
          },
        },
        ...compatibleGroups.map((grp) => {
          const rateText = formatRate(grp.rate);
          const opt = el("option", {
            value: String(grp.id),
            text: `${grp.name}${rateText ? ` (${rateText})` : ""}`,
          });
          if (grp.id === draft.groupId) opt.selected = true;
          return opt;
        }),
      );

      const modelSelect = el(
        "select",
        {
          className: "select-input",
          "aria-label": `${spec.title} 默认模型`,
          onChange: (e) => {
            draft.modelId = e.target.value;
          },
        },
        ...compatibleModels.map((mdl) => {
          const opt = el("option", {
            value: mdl.id,
            text: mdl.displayName !== mdl.id ? `${mdl.displayName} (${mdl.id})` : mdl.id,
          });
          if (mdl.id === draft.modelId) opt.selected = true;
          return opt;
        }),
      );

      selectionRow = el(
        "div",
        "group-row group-row-stack",
        el(
          "div",
          "select-grid",
          el("label", "field-col", el("span", { className: "field-label", text: "选择中转站分组" }), groupSelect),
          el("label", "field-col", el("span", { className: "field-label", text: "选择默认主模型" }), modelSelect),
        ),
      );
    }

    // Optional Claude Advanced Tier & Route Details
    let claudeDetails = null;
    if (clientId === "claude" && compatibleModels.length > 0) {
      const makeOptionalModelSelect = (currentValue, labelText, onChange) =>
        el(
          "label",
          "field-col",
          el("span", { className: "field-label", text: labelText }),
          el(
            "select",
            {
              className: "select-input",
              onChange: (e) => onChange(e.target.value),
            },
            el("option", { value: "", text: "跟随默认主模型" }),
            ...compatibleModels.map((m) => {
              const opt = el("option", { value: m.id, text: m.id });
              if (m.id === currentValue) opt.selected = true;
              return opt;
            }),
          ),
        );

      const routeCheckbox = el("input", {
        className: "switch-input",
        type: "checkbox",
        checked: Boolean(draft.useAntigravityRoute),
        onChange: (e) => {
          draft.useAntigravityRoute = e.target.checked;
        },
      });

      claudeDetails = el(
        "details",
        "tool-details",
        el("summary", { text: "高级选项：Opus / Haiku 分层模型与 /antigravity 专属路由" }),
        el(
          "div",
          "tool-details-body",
          el(
            "div",
            "select-grid",
            makeOptionalModelSelect(draft.opusModelId, "Opus 档位模型 (ANTHROPIC_DEFAULT_OPUS_MODEL)", (v) => {
              draft.opusModelId = v;
            }),
            makeOptionalModelSelect(draft.haikuModelId, "Haiku 档位模型 (ANTHROPIC_DEFAULT_HAIKU_MODEL)", (v) => {
              draft.haikuModelId = v;
            }),
          ),
          el(
            "label",
            "switch-wrap",
            routeCheckbox,
            el("span", { text: "使用 /antigravity 路由前缀（仅在选择反重力 Claude 专属渠道时开启）" }),
          ),
        ),
      );
    }

    // Row 3: Config Path, Backup Restore, and Single Primary CTA (`一键导入配置`)
    const restoreBtn = el("button", {
      className: "btn-secondary",
      type: "button",
      hidden: !cfg?.hasBackup,
      text: "还原备份",
      onClick: async () => {
        restoreBtn.disabled = true;
        try {
          const res = await api.restoreToolConfig(clientId);
          if (!res?.ok) {
            showToast({ heading: "还原失败", message: res?.error || "无法恢复备份文件。", tone: "error" });
            return;
          }
          await refreshToolsOnly();
          showToast({
            heading: `已还原 ${spec.title} 配置`,
            message: `已恢复至 ${formatDateTime(res.restoredFrom)} 的备份快照。`,
            tone: "success",
          });
        } finally {
          restoreBtn.disabled = false;
        }
      },
    });

    const importBtn = el("button", {
      className: "btn-primary",
      type: "button",
      disabled: !activeGroup || !draft.modelId,
      text: cfg?.configured ? "更新导入配置" : "一键导入配置",
      onClick: async () => {
        importBtn.disabled = true;
        importBtn.textContent = "正在写入配置…";
        try {
          const res = await api.importToolConfig({
            clientId,
            groupId: draft.groupId,
            modelId: draft.modelId,
            ...(clientId === "claude"
              ? {
                  opusModelId: draft.opusModelId,
                  haikuModelId: draft.haikuModelId,
                  useAntigravityRoute: draft.useAntigravityRoute,
                }
              : {}),
          });
          if (!res?.ok) {
            showToast({ heading: "配置导入未完成", message: res?.error || "请检查网络或分组权限。", tone: "error" });
            return;
          }
          await refreshToolsOnly();
          const keyHint =
            res.keyMode === "dedicated_key"
              ? `已签发/复用专属持久密钥（${res.keyName}）`
              : res.keyMode === "custom_key"
                ? "已使用自定义持久 API Key"
                : "已自动适配桌面复合密钥与分组头路由";
          showToast({
            heading: `${spec.title} 配置导入成功`,
            message: `${keyHint}，重启或新建终端即可直接使用 ${draft.modelId}。`,
            tone: "success",
          });
        } finally {
          importBtn.disabled = false;
          importBtn.textContent = cfg?.configured ? "更新导入配置" : "一键导入配置";
        }
      },
    });

    const backupNote = cfg?.backupAt ? ` · 最近备份 ${formatDateTime(cfg.backupAt)}` : "";

    const footerRow = el(
      "div",
      "group-row",
      el(
        "div",
        "row-copy",
        el(
          "div",
          "row-title-line",
          el("code", { text: spec.configLabel }),
          backupNote && el("span", { className: "section-meta tabular-nums", text: backupNote }),
        ),
      ),
      el("div", "row-controls", restoreBtn, importBtn),
    );

    const groupBox = el("div", "group-box", headerRow, selectionRow, claudeDetails, footerRow);
    container.append(groupBox);
  }
}

async function refreshToolsOnly() {
  const res = await api.inspectTools();
  if (res?.ok) {
    state.inspection = res;
    renderToolsView();
  }
}

async function refreshCatalogAndTools({ showFeedback = false } = {}) {
  const refreshBtn = byId("refreshAllBtn");
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const [inspected, catalogRes] = await Promise.all([api.inspectTools(), api.getCatalog()]);
    if (inspected?.ok) state.inspection = inspected;
    if (catalogRes?.ok && catalogRes.catalog) {
      state.catalog = catalogRes.catalog;
      state.catalogError = "";
    } else {
      state.catalogError = catalogRes?.error || "无法加载模型目录。";
    }
    syncDraftSelectionsFromSettingsAndCatalog();
    renderToolsView();
    if (showFeedback) {
      showToast({ message: "本机工具状态与模型目录已刷新。", duration: 2400 });
    }
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

byId("refreshAllBtn")?.addEventListener("click", () => void refreshCatalogAndTools({ showFeedback: true }));

// Settings View Controls
const setThemeSeg = bindSegmentedControl(byId("themeSegmented"), async (nextTheme) => {
  applyTheme(nextTheme);
  await api.updateSettings({ theme: nextTheme });
});

byId("saveCustomKeyBtn")?.addEventListener("click", async () => {
  const input = byId("customApiKeyInput");
  const raw = input.value.trim();
  if (!raw) {
    showToast({ message: "请输入要保存的 sk-... 密钥，或点击「清除」恢复自动签发。", tone: "error" });
    return;
  }
  const res = await api.updateSettings({ customApiKey: raw });
  if (!res?.ok) {
    showToast({ heading: "保存失败", message: res?.error || "密钥格式无效。", tone: "error" });
    return;
  }
  input.value = "";
  showToast({ heading: "自定义密钥已保存", message: "后续一键导入将优先写入该持久密钥。", tone: "success" });
});

byId("clearCustomKeyBtn")?.addEventListener("click", async () => {
  const res = await api.updateSettings({ customApiKey: "" });
  if (res?.ok) {
    byId("customApiKeyInput").value = "";
    showToast({ message: "已清除自定义密钥，恢复自动签发模式。" });
  }
});

byId("saveOriginBtn")?.addEventListener("click", async () => {
  const raw = byId("settingsOriginInput").value.trim();
  const res = await api.updateSettings({ authBaseUrlOverride: raw });
  if (!res?.ok) {
    showToast({ heading: "站点地址无效", message: res?.error || "请输入合法的 HTTPS 站点。", tone: "error" });
    return;
  }
  showToast({
    message: state.auth.state === "signed-in"
      ? "新站点地址已保存，退出当前账号重新登录后生效。"
      : "站点地址已更新。",
    tone: "success",
  });
});

byId("saveManifestUrlBtn")?.addEventListener("click", async () => {
  const raw = byId("installerManifestInput").value.trim();
  const res = await api.updateSettings({ installerManifestUrl: raw });
  if (!res?.ok) {
    showToast({ heading: "镜像清单地址无效", message: res?.error || "请输入合法的 HTTPS 清单地址。", tone: "error" });
    return;
  }
  showToast({
    message: raw ? "自定义国内镜像清单地址已生效。" : "已恢复默认（自动读取中转站 /installers.json）。",
    tone: "success",
  });
});

byId("openKeysWebBtn")?.addEventListener("click", () => void api.openWebConsole("/keys"));
byId("openUsageWebBtn")?.addEventListener("click", () => void api.openWebConsole("/usage"));

createArmedButton(byId("signOutBtn"), {
  idleLabel: "退出登录",
  armedLabel: "再次点击确认退出",
  idleClass: "btn-secondary",
  armedClass: "btn-danger",
  onConfirm: async () => {
    await api.signOut();
  },
});

function renderSettingsState() {
  const s = state.settings;
  const meta = state.settingsMeta;
  if (!s) return;

  applyTheme(s.theme);
  setThemeSeg(s.theme);

  const customKeyStatus = byId("customKeyStatusText");
  const clearKeyBtn = byId("clearCustomKeyBtn");
  if (s.hasCustomApiKey) {
    customKeyStatus.textContent = `当前已配置自定义持久密钥：${s.customApiKeyMasked}（一键导入时将优先使用该密钥）。`;
    clearKeyBtn.hidden = false;
  } else {
    customKeyStatus.textContent = "默认留空即可：导入时会自动签发或复用该分组专属的永久密钥（未升级后端时自动回退至桌面复合密钥）。";
    clearKeyBtn.hidden = true;
  }

  const effectiveOrigin = meta?.effectiveAuthOrigin || "https://blushapi.com";
  byId("originStatusText").textContent = `当前生效地址：${effectiveOrigin}${meta?.authOriginSource === "env" ? "（由环境变量锁定）" : ""}`;
  if (document.activeElement !== byId("settingsOriginInput")) {
    byId("settingsOriginInput").value = s.authBaseUrlOverride || "";
  }
  if (document.activeElement !== byId("preLoginOriginInput")) {
    byId("preLoginOriginInput").value = s.authBaseUrlOverride || "";
  }

  const mirrorStatus = byId("mirrorManifestStatusText");
  if (mirrorStatus) {
    mirrorStatus.textContent = s.installerManifestUrl
      ? `当前自定义镜像清单：${s.installerManifestUrl}（校验官方 SHA-256，不可用时自动回退官方源）`
      : `默认自动读取 ${effectiveOrigin}/installers.json（国内 OSS / COS 满速免代理下载并校验官方 SHA-256，不可用时自动回退官方源）`;
  }
  const manifestInput = byId("installerManifestInput");
  if (manifestInput && document.activeElement !== manifestInput) {
    manifestInput.value = s.installerManifestUrl || "";
  }
}

// IPC Event Subscriptions & Initial Bootstrap
api.onSettingsChange(({ settings, meta }) => {
  state.settings = settings;
  state.settingsMeta = meta;
  renderSettingsState();
});

api.onAuthStatus((nextStatus) => {
  const wasSignedIn = state.auth.state === "signed-in";
  state.auth = nextStatus;
  renderAuthStage();

  if (nextStatus.state === "signed-in") {
    renderAccountSummary();
    navigateTo(state.activeView);
    if (!wasSignedIn) {
      void refreshCatalogAndTools();
    }
  } else {
    state.catalog = null;
    state.catalogError = "";
    rechargePanel.teardown();
    navigateTo("tools");
  }
});

async function bootstrap() {
  const [{ settings, meta }, authStatus] = await Promise.all([
    api.getSettings(),
    api.getAuthStatus(),
  ]);
  state.settings = settings;
  state.settingsMeta = meta;
  state.auth = authStatus;

  renderSettingsState();
  renderAuthStage();

  if (authStatus.state === "signed-in") {
    renderAccountSummary();
    navigateTo("tools");
    await refreshCatalogAndTools();
  } else {
    navigateTo("tools");
  }
}

void bootstrap();
