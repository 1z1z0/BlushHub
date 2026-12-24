export type ClientId = "codex" | "claude" | "antigravity";
export type ThemePreference = "dark" | "light" | "system";
export type ActiveView = "tools" | "recharge" | "settings";

export interface UserSubscription {
  id: number;
  planId: number;
  planName: string;
  groupIds: number[];
  dailyUsageUsd: number;
  weeklyUsageUsd: number;
  monthlyUsageUsd: number;
  dailyLimitUsd: number | null;
  weeklyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  expiresAt: string;
}

export interface UserProfile {
  id: number;
  username: string;
  email: string;
  avatarUrl: string | null;
  balance: number;
  frozenBalance: number;
  role: string;
  status: string;
  activeSubscriptions: UserSubscription[] | null;
}

export interface AuthCapabilities {
  statelessGroupRouting: boolean;
  groupHeader: string;
  openaiResponses: boolean;
  desktopRecharge: boolean;
  clientKeys: boolean;
}

export interface AuthStatus {
  state: "checking" | "signed-out" | "waiting-browser" | "exchanging" | "signed-in";
  origin?: string;
  accountId?: string;
  credentialKind?: "web_jwt" | "desktop_api_key";
  loginMode?: "web-window" | "pkce";
  user?: UserProfile | null;
  capabilities?: AuthCapabilities | null;
  message?: string;
  notice?: boolean;
  canRetrySaved?: boolean;
  canReopenBrowser?: boolean;
}

export interface ToolSelection {
  groupId: number | null;
  modelId: string;
  opusModelId?: string;
  haikuModelId?: string;
}

export interface PublicSettings {
  theme: ThemePreference;
  npmRegistry: string;
  authBaseUrlOverride: string;
  installerManifestUrl: string;
  hasCustomApiKey: boolean;
  customApiKeyMasked: string;
  claudeUseAntigravityRoute: boolean;
  toolSelections: Record<ClientId, ToolSelection>;
}

export interface SettingsMeta {
  effectiveAuthOrigin: string;
  authOriginSource?: "default" | "user" | "env";
  version?: string;
}

export interface SettingsEnvelope {
  settings: PublicSettings;
  meta: SettingsMeta;
}

export interface CatalogModel {
  id: string;
  displayName: string;
  protocols: string[];
}

export interface CatalogGroup {
  id: number;
  name: string;
  rate?: number | null;
  models: CatalogModel[];
}

export interface CatalogData {
  activeGroupId?: number | null;
  groups: CatalogGroup[];
  capabilities?: AuthCapabilities | null;
}

export interface ToolConfigStatus {
  configured: boolean;
  activeModel?: string;
  hasBackup?: boolean;
  backupAt?: string | null;
}

export interface BundledInstallerInfo {
  available: boolean;
  version?: string;
  fileName?: string;
}

export interface DetectedToolInfo {
  installed: boolean;
  version?: string;
  path?: string;
  bundled?: BundledInstallerInfo;
  config?: ToolConfigStatus;
}

export interface ToolsInspectionResult {
  ok: boolean;
  error?: string;
  runtime?: {
    nodePath?: string;
    nodeVersion?: string;
  };
  tools?: Record<ClientId, DetectedToolInfo>;
}

export interface InstallProgressEvent {
  target: ClientId;
  phase?: "resolving" | "downloading" | "verifying" | "installing" | "done" | "error";
  percent?: number;
  line?: string;
}

export interface InstallToolResult {
  ok: boolean;
  canceled?: boolean;
  error?: string;
  openedStore?: boolean;
  openedAppInstaller?: boolean;
  openedBrowser?: boolean;
  inspection?: ToolsInspectionResult;
}

export interface ImportToolConfigPayload {
  clientId: ClientId;
  groupId: number;
  modelId: string;
  opusModelId?: string;
  haikuModelId?: string;
  useAntigravityRoute?: boolean;
}

export interface ImportToolConfigResult {
  ok: boolean;
  error?: string;
  keyMode?: "dedicated_key" | "custom_key" | "desktop_composite";
  keyName?: string;
  filesWritten?: string[];
}

export interface RestoreToolConfigResult {
  ok: boolean;
  error?: string;
  restoredFrom?: string;
}

export interface RechargeMethodRaw {
  type: string;
  name: string;
  enabled: boolean;
  desktopSupported: boolean;
  feeRate: number | null;
  feeFixed: number;
  minAmount: number | null;
  maxAmount: number | null;
  currency: string | null;
}

export interface RechargePlanRaw {
  id: number;
  name: string;
  description: string | null;
  price: number | null;
  priceUsd: number | null;
  priceCny: number | null;
  currency: string | null;
  validityDays: number | null;
  validityUnit: string | null;
}

export interface RechargeCheckoutInfoRaw {
  methods: RechargeMethodRaw[];
  plans: RechargePlanRaw[];
  minAmount: number | null;
  maxAmount: number | null;
  baseCurrency: string;
  exchangeRates: Record<string, number>;
  balanceDisabled: boolean;
  balanceRechargeMultiplier: number | null;
  rechargeFeeRate: number;
  methodFees: Record<string, number>;
  helpText: string | null;
  helpImageUrl: string | null;
}

export interface RechargeOrderRaw {
  orderId: string;
  outTradeNo: string | null;
  orderType: string;
  planId: number | null;
  planName: string | null;
  amount: number | null;
  payAmount: number | null;
  feeAmount: number | null;
  currency: string;
  status: string;
  resultType: string | null;
  paymentType: string | null;
  expiresAt: string | null;
  createdAt: string | null;
  paidAt: string | null;
  payUrl?: string | null;
  hasExternalPayment?: boolean;
  hasPaymentWindow?: boolean;
  qrCode?: string | null;
}

export interface RedeemRecordRaw {
  id: number | string | null;
  code: string | null;
  type: string | null;
  value: number | null;
  status: string | null;
  name: string | null;
  notes: string | null;
  groupName: string | null;
  validityDays: number | null;
  validityUnit: string | null;
  usedAt: string | null;
}

export interface PaginatedResult<T> {
  ok: boolean;
  error?: string;
  items?: T[];
  total?: number;
  page?: number;
  pageSize?: number;
}

export interface BasicActionResult {
  ok: boolean;
  error?: string;
  message?: string;
}

export interface BlushHubBridge {
  windowMinimize: () => Promise<BasicActionResult>;
  windowToggleMaximize: () => Promise<{ maximized: boolean }>;
  windowClose: () => Promise<BasicActionResult>;
  getWindowState: () => Promise<{ maximized: boolean }>;
  onWindowState: (handler: (state: { maximized: boolean }) => void) => () => void;

  getAuthStatus: () => Promise<AuthStatus>;
  signIn: () => Promise<BasicActionResult>;
  signInPkce: () => Promise<BasicActionResult>;
  reopenAuthorizePage: () => Promise<BasicActionResult>;
  cancelSignIn: () => Promise<BasicActionResult>;
  retrySession: () => Promise<BasicActionResult>;
  refreshProfile: () => Promise<BasicActionResult>;
  signOut: () => Promise<BasicActionResult>;
  openWebConsole: (subpath?: string) => Promise<BasicActionResult>;
  onAuthStatus: (handler: (status: AuthStatus) => void) => () => void;

  getCatalog: () => Promise<{ ok: boolean; catalog?: CatalogData; error?: string; code?: string }>;

  inspectTools: () => Promise<ToolsInspectionResult>;
  installTool: (target: ClientId) => Promise<InstallToolResult>;
  installLocalToolFile: (target: ClientId) => Promise<InstallToolResult>;
  cancelInstall: () => Promise<BasicActionResult>;
  importToolConfig: (payload: ImportToolConfigPayload) => Promise<ImportToolConfigResult>;
  restoreToolConfig: (clientId: ClientId) => Promise<RestoreToolConfigResult>;
  launchTool: (target: ClientId) => Promise<BasicActionResult>;
  openOfficialDocs: (target: ClientId) => Promise<BasicActionResult>;
  onInstallProgress: (handler: (progress: InstallProgressEvent) => void) => () => void;

  getRechargeInfo: () => Promise<{
    ok: boolean;
    supported?: boolean;
    info?: RechargeCheckoutInfoRaw | null;
    error?: string;
  }>;
  createRechargeOrder: (payload: {
    orderType: "balance" | "subscription";
    paymentType: string;
    amount?: number | string;
    currency?: string;
    planId?: number;
    idempotencyKey?: string;
  }) => Promise<{ ok: boolean; order?: RechargeOrderRaw; error?: string; code?: string }>;
  getRechargeOrder: (orderId: string) => Promise<{ ok: boolean; order?: RechargeOrderRaw; error?: string }>;
  verifyRechargeOrder: (outTradeNo: string) => Promise<{ ok: boolean; order?: RechargeOrderRaw; error?: string }>;
  cancelRechargeOrder: (orderId: string) => Promise<{
    ok: boolean;
    alreadyPaid?: boolean;
    message?: string;
    error?: string;
  }>;
  listRechargeOrders: (params?: { page?: number; pageSize?: number }) => Promise<PaginatedResult<RechargeOrderRaw>>;
  openPaymentWindow: (orderId: string) => Promise<BasicActionResult>;
  openExternalPayment: (orderId: string) => Promise<BasicActionResult>;
  redeemCode: (code: string) => Promise<{
    ok: boolean;
    receipt?: RedeemRecordRaw | null;
    message?: string;
    error?: string;
  }>;
  listRedeemHistory: (params?: { page?: number; pageSize?: number }) => Promise<PaginatedResult<RedeemRecordRaw>>;

  getSettings: () => Promise<SettingsEnvelope>;
  updateSettings: (
    patch: Record<string, unknown>,
  ) => Promise<{ ok: boolean; settings?: PublicSettings; meta?: SettingsMeta; error?: string; requiresReauth?: boolean }>;
  resetSettings: () => Promise<{ ok: boolean; settings?: PublicSettings; meta?: SettingsMeta; error?: string }>;
  onSettingsChange: (handler: (envelope: SettingsEnvelope) => void) => () => void;
}

declare global {
  interface Window {
    blushHub: BlushHubBridge;
  }
}

export interface ToolSpec {
  id: ClientId;
  brand: "openai" | "anthropic" | "google";
  title: string;
  description: string;
  configLabel: string;
}

export const CLIENT_PROTOCOLS: Record<ClientId, readonly string[]> = {
  codex: ["openai_responses", "openai_chat_completions"],
  claude: ["anthropic_messages"],
  antigravity: ["gemini_generate_content"],
};

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    id: "codex",
    brand: "openai",
    title: "OpenAI Codex 桌面客户端",
    description:
      "OpenAI 官方图形化桌面端应用，一键写入 ~/.codex/config.toml 专属服务商令牌，不破坏原有桌面登录会话与 MCP 插件。",
    configLabel: "~/.codex/config.toml",
  },
  {
    id: "claude",
    brand: "anthropic",
    title: "Claude 桌面客户端（内置 Claude Code）",
    description:
      "Anthropic 官方图形化桌面客户端（侧边栏内置 Code 编程界面），一键内置下载安装包并无损接入 BlushAPI 模型。",
    configLabel: "~/.claude/settings.json",
  },
  {
    id: "antigravity",
    brand: "google",
    title: "Google Antigravity（反重力桌面版）",
    description:
      "Google 反重力官方桌面端，一键内置直链下载安装包，并自动向桌面端注入零依赖 BlushAPI 中转桥接插件。",
    configLabel: "~/.gemini/config/plugins/blushapi",
  },
];

export function modelMatchesClient(model: CatalogModel | undefined, clientId: ClientId): boolean {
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
  return (
    !lower.startsWith("gpt-image") &&
    !lower.startsWith("nano-banana") &&
    !lower.startsWith("sora") &&
    !lower.startsWith("veo")
  );
}

export function formatUsdBalance(value: number | null | undefined): string {
  const amount = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return `$${amount.toFixed(2)}`;
}

export function formatRate(rate: number | null | undefined): string {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return "";
  const formatted = Number(rate.toFixed(4)).toString();
  return `${formatted}x`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export interface ToastInput {
  heading?: string;
  message: string;
  tone?: "info" | "success" | "error";
  duration?: number;
}
