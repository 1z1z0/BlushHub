export type ClientId = "codex" | "claude-code" | "claude-desktop" | "antigravity";
export type InstallerTarget = "codex" | "claude" | "antigravity";
export type ThemePreference = "dark" | "light" | "system";
export type ActiveView = "tools" | "gpt-topup" | "recharge" | "settings";
export type CodexReasoningEffort = "" | "low" | "medium" | "high" | "xhigh";
export type ClaudeDesktopMode = "auto" | "direct" | "proxy";
export type AntigravityWireProtocol = "genai" | "openai";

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
  sessionGeneration?: number;
  ok?: boolean;
  syncError?: string;
}

export interface CodexSelection {
  groupId: number | null;
  modelId: string;
  reviewModelId: string;
  reasoningEffort: CodexReasoningEffort;
  planModeReasoningEffort: CodexReasoningEffort;
  subagentModelId: string;
  catalogModels: string[];
}

export interface ClaudeCodeSelection {
  groupId: number | null;
  modelId: string;
  sonnetModelId: string;
  opusModelId: string;
  fableModelId: string;
  haikuModelId: string;
  sonnetModelName: string;
  opusModelName: string;
  fableModelName: string;
  haikuModelName: string;
  subagentModelId: string;
  useAntigravityRoute: boolean;
}

export interface ClaudeDesktopSelection {
  groupId: number | null;
  mode: ClaudeDesktopMode;
  sonnetModelId: string;
  opusModelId: string;
  fableModelId: string;
  haikuModelId: string;
  sonnetLabel: string;
  opusLabel: string;
  fableLabel: string;
  haikuLabel: string;
}

export interface AntigravitySelection {
  groupId: number | null;
  wireProtocol: AntigravityWireProtocol;
  modelId: string;
  selectedModels: string[];
  generateEffortVariants: boolean;
}

export interface ToolSelectionsMap {
  codex: CodexSelection;
  "claude-code": ClaudeCodeSelection;
  "claude-desktop": ClaudeDesktopSelection;
  antigravity: AntigravitySelection;
}

export interface PublicSettings {
  autoRestartClients: boolean;
  autoDownloadUpdates: boolean;
  theme: ThemePreference;
  npmRegistry: string;
  authBaseUrlOverride: string;
  installerManifestUrl: string;
  customApiKeyScope?: { origin: string; accountId: string } | null;
  hasCustomApiKey: boolean;
  hasStoredCustomApiKey?: boolean;
  customApiKeyScopeMismatch?: boolean;
  customApiKeyStorageError?: boolean;
  customApiKeyMasked: string;
  claudeUseAntigravityRoute: boolean;
  toolSelections: ToolSelectionsMap;
}

export interface SettingsMeta {
  effectiveAuthOrigin: string;
  authOriginSource?: "default" | "user" | "setting" | "env";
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

export interface ClaudeDesktopProxyRouteSummary {
  routeId: string;
  role: string;
  upstreamModel: string;
  labelOverride: string;
  supports1m: boolean;
}

export interface ClaudeDesktopProxyStatus {
  running: boolean;
  enabled: boolean;
  configured: boolean;
  port: number | null;
  listenUrl: string | null;
  upstreamOrigin: string | null;
  groupName: string | null;
  routes: ClaudeDesktopProxyRouteSummary[];
  lastError: string | null;
}

export interface ToolConfigStatus {
  configured: boolean;
  activeModel?: string | null;
  hasBackup?: boolean;
  backupAt?: string | null;
  configPath?: string;
  // Codex extras
  reviewModel?: string | null;
  reasoningEffort?: string | null;
  planModeReasoningEffort?: string | null;
  subagentModel?: string | null;
  catalogModelCount?: number;
  hasChatGptLogin?: boolean;
  // Claude Code extras
  sonnetModel?: string | null;
  opusModel?: string | null;
  fableModel?: string | null;
  haikuModel?: string | null;
  sonnetModelName?: string | null;
  opusModelName?: string | null;
  fableModelName?: string | null;
  haikuModelName?: string | null;
  usingAntigravityRoute?: boolean;
  // Claude Desktop extras
  mode?: "direct" | "proxy" | null;
  deploymentMode?: string | null;
  gatewayBaseUrl?: string | null;
  modelCount?: number;
  proxy?: ClaudeDesktopProxyStatus | null;
  // Antigravity extras
  wireProtocol?: AntigravityWireProtocol | null;
}

export interface BundledInstallerInfo {
  available: boolean;
  version?: string | null;
  fileName?: string | null;
}

export interface ClientProcessStatus {
  supported: boolean;
  running: boolean;
  desktopRunning: boolean;
  appServerRunning: boolean;
  desktopCount: number;
  appServerCount: number;
  error?: string;
}

export interface ClientRestartResult extends BasicActionResult {
  supported: boolean;
  attempted: boolean;
  wasRunning: boolean;
  wasDesktopRunning: boolean;
  wasAppServerRunning: boolean;
  failedClients?: { clientId: ClientId; error: string }[];
  clientResults?: { clientId: ClientId; ok: boolean; desktopExited: boolean; restarted: boolean; error?: string }[];
  restarted: boolean;
  stoppedAppServerCount: number;
  skippedReason?: "disabled" | "unsupported" | "not_running";
}

export interface ToolRestartActionResult extends ClientRestartResult {
  inspection?: ToolsInspectionResult;
}

export function restartFeedback(result?: ClientRestartResult, target: ClientId | "all" = "codex", success = true) {
  const cli = "请新开终端使用 Claude Code。";
  if (target === "claude-code") return success ? cli : "";
  let hint = "";
  if (result?.failedClients?.length) {
    const names = { codex: "Codex", "claude-desktop": "Claude 桌面端", antigravity: "Antigravity", "claude-code": "Claude Code" };
    hint = result.failedClients.map(({ clientId, error }) => names[clientId] + "：" + error).join(" ");
  } else if (result?.ok === false) hint = result.error || "未能自动重启桌面客户端。";
  else if (result?.restarted) hint = "已自动重启此前运行的桌面客户端。";
  else if (success) hint = result?.skippedReason === "not_running"
    ? "桌面客户端当前未运行，点击「打开」即可使用。"
    : "请手动重启正在运行的桌面客户端。";
  return hint + (success && target === "all" ? cli : "");
}

export function operationError(message: string, restart?: ClientRestartResult, target: ClientId | "all" = "codex") {
  const detail = restartFeedback(restart, target, false);
  if (!detail || detail === message) return message;
  if (restart?.failedClients?.some(client => client.error === message)) return detail;
  return message + " " + detail;
}

export interface DetectedToolInfo {
  processStatus?: ClientProcessStatus;
  installed: boolean;
  installKind?: "msix" | "win32" | null;
  version?: string | null;
  executablePath?: string | null;
  aumid?: string | null;
  bundled?: BundledInstallerInfo;
  config?: ToolConfigStatus;
}

export interface CodexStorageDiagnostics {
  crossDrive: boolean;
  reason?: string | null;
  systemDrive?: string | null;
  actualDrive?: string | null;
  localCachePath?: string | null;
  localCacheRealPath?: string | null;
  isWpSystem?: boolean;
  packageFullName?: string | null;
  packageFamilyName?: string | null;
  packageVolume?: string | null;
  packageOnSystemVolume?: boolean | null;
  defaultVolume?: string | null;
  defaultVolumeIsSystem?: boolean | null;
  canMovePackage?: boolean;
}

export interface CodexI18nResult {
  canceled?: boolean;
  restartResult?: ClientRestartResult;
  ok: boolean;
  code?: string;
  error?: string;
  dir?: string | null;
  exists?: boolean;
  readable?: boolean;
  locked?: boolean;
  running?: boolean;
  unchanged?: boolean;
  moved?: boolean;
  storage?: CodexStorageDiagnostics | null;
  cache?: { keys: string[]; total: number; enabled: number };
  backup?: { at: number; path: string } | null;
  network?: { dns: boolean; reachable: boolean; suspicious: boolean; addresses?: string[]; httpStatus?: number; reason?: string };
}

export interface ToolsInspectionResult {
  ok: boolean;
  error?: string;
  runtime?: {
    platform?: string;
    nodeInstalled?: boolean;
    nodePath?: string | null;
    geoId?: number;
  };
  tools?: Record<ClientId, DetectedToolInfo>;
  claudeDesktopProxy?: ClaudeDesktopProxyStatus;
}

export interface InstallProgressEvent {
  target: InstallerTarget;
  phase?: "resolving" | "downloading" | "verifying" | "installing" | "completed" | "failed" | "canceled" | "done" | "error";
  percent?: number;
  line?: string;
}

export interface InstallToolResult {
  restartResult?: ClientRestartResult;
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
  // Codex
  reviewModelId?: string;
  reasoningEffort?: CodexReasoningEffort;
  planModeReasoningEffort?: CodexReasoningEffort;
  subagentModelId?: string;
  catalogModels?: string[];
  // Claude Code / Desktop
  sonnetModelId?: string;
  opusModelId?: string;
  fableModelId?: string;
  haikuModelId?: string;
  sonnetModelName?: string;
  opusModelName?: string;
  fableModelName?: string;
  haikuModelName?: string;
  sonnetLabel?: string;
  opusLabel?: string;
  fableLabel?: string;
  haikuLabel?: string;
  useAntigravityRoute?: boolean;
  claudeDesktopMode?: ClaudeDesktopMode;
  // Antigravity
  wireProtocol?: AntigravityWireProtocol;
  selectedModels?: string[];
  generateEffortVariants?: boolean;
}

export interface ImportToolConfigResult {
  canceled?: boolean;
  restartResult?: ClientRestartResult;
  ok: boolean;
  error?: string;
  keyMode?: "dedicated_key" | "custom_key" | "desktop_composite_fallback";
  keyName?: string;
  effectiveMode?: "direct" | "proxy";
  requiresRestart?: boolean;
  restartHint?: string;
  preferencesWarning?: string;
  filesWritten?: string[];
  configStatus?: ToolConfigStatus;
}

export interface RestoreToolConfigResult {
  restartResult?: ClientRestartResult;
  ok: boolean;
  canceled?: boolean;
  error?: string;
  restoredFrom?: string;
  switchedToOfficial?: boolean;
  proxyCredentialsCleared?: boolean;
  safetySnapshotDir?: string;
  status?: ToolConfigStatus;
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
  outTradeNo?: string | null;
  orderType?: string;
  planId?: number | null;
  planName?: string | null;
  amount?: number | null;
  payAmount?: number | null;
  feeAmount?: number | null;
  currency?: string;
  status: string;
  resultType?: string | null;
  paymentType?: string | null;
  expiresAt?: string | null;
  createdAt?: string | null;
  paidAt?: string | null;
  payUrl?: string | null;
  hasExternalPayment?: boolean;
  hasPaymentWindow?: boolean;
  webOnly?: boolean;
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

export interface InspectChatGptSessionResult {
  ok: boolean;
  error?: string;
  session?: { email: string; raw: string };
}

export interface TopupQuote {
  type: string;
  displayName?: string;
  currency: string;
  available: boolean;
  webOnly: boolean;
  total: number;
  rate: number;
  fee: number;
}

type Localized<T> = Record<string, T>;
export interface TopupProduct {
  id: number;
  code: string;
  name_i18n: Localized<string>;
  description_i18n?: Localized<string>;
  features_i18n?: Localized<string[]>;
  product_kind?: string;
  upstream_provider?: string | null;
  upstream_plan: string;
  payment_country: string;
  sms_max_attempts?: number;
  price: number;
  original_price?: number;
  currency: string;
  enabled: boolean;
  quotes: TopupQuote[];
}

export interface TopupCatalog {
  enabled: boolean;
  allow_purchase: boolean;
  products: TopupProduct[];
  announcement_i18n?: Localized<string>;
  notice_i18n?: Localized<string>;
  faq_i18n?: Localized<{ q: string; a: string }[]>;
}

export interface TopupCoupon {
  valid: boolean;
  code: string;
  discount_amount: number;
  final_price: number;
  currency: string;
  quotes: TopupQuote[];
  reason_code?: string;
}

export interface TopupOrder {
  out_trade_no: string;
  status: string;
  card_status?: string;
  product_id: number;
  product_name?: string;
  product_kind?: string;
  upstream_provider?: string | null;
  currency: string;
  pay_amount: number;
  created_at: string;
  expires_at: string;
  qr_code?: string;
  hasPaymentWindow?: boolean;
  webOnly?: boolean;
}

export interface TopupSms {
  product_name?: string;
  card_status: string;
  service: string;
  attempts_remaining: number;
  max_attempts: number;
  can_start: boolean;
  can_cancel_wait: boolean;
  can_cancel: boolean;
  can_swap: boolean;
  can_ban: boolean;
  can_finish: boolean;
  session?: {
    status: string;
    phone?: string;
    country?: string;
    expires_at?: string;
    swap_available_at?: string;
    wait_deadline_at?: string;
    sms_messages?: { code?: string; text?: string; sender?: string }[];
  };
}

export interface TopupPreview {
  product_name: string;
  product_kind?: string;
  upstream_provider?: string | null;
  upstream_plan: string;
  payment_country: string;
  card_status: string;
  ready: boolean;
  sms?: TopupSms;
}

type Approval = { expires_at: string; signature: string };
export interface TopupPreflight {
  status?: string;
  subscription_recovery_required?: boolean;
  eligible: boolean;
  approval?: Approval;
  masked_email?: string;
  current_plan?: string;
  target_plan?: string;
  reason_message?: string;
  reason_code?: string;
  warnings?: { code: string; message: string; missing?: string[] }[];
}

export interface TopupStatus {
  status: string;
  stage?: string;
  upstream_order_stage?: string;
  upstream_renewal_status?: string;
  captcha_expires_at?: string;
  product_name?: string;
  target_account_masked?: string;
  last_error_message?: string;
  last_error_code?: string;
  can_retry: boolean;
}

export type SmsOperation = "start" | "status" | "cancel-wait" | "swap" | "cancel" | "finish";
export type TopupRequest =
  | { action: "web" | "catalog" | "orders" }
  | { action: "coupon"; code: string; product_id: number }
  | { action: "create"; product_id: number; payment_type: string; expected_currency: string; expected_pay_amount: number; coupon_code?: string }
  | { action: "order" | "pay" | "cancel" | "reveal" | "redemption-status"; number: string; automatic?: boolean }
  | { action: "preview" | "status"; code: string; automatic?: boolean }
  | { action: "preflight"; code: string; session_json: string }
  | { action: "recover-subscription" | "redeem"; code: string; session_json: string; approval: Approval }
  | { action: "sms"; operation: SmsOperation; reason?: "no_sms" | "banned"; number?: string; code?: string; automatic?: boolean };

interface TopupResponses {
  catalog: TopupCatalog;
  coupon: TopupCoupon;
  create: TopupOrder;
  order: TopupOrder;
  orders: TopupOrder[];
  reveal: { code: string };
  "redemption-status": TopupStatus;
  preview: TopupPreview;
  preflight: TopupPreflight;
  "recover-subscription": TopupPreflight;
  redeem: TopupStatus;
  status: TopupStatus;
  sms: TopupSms;
  web: null;
  pay: null;
  cancel: null;
}

export type TopupResult<T extends TopupRequest> =
  | { ok: true; data: TopupResponses[T["action"]] }
  | { ok: false; error: string; code: string; status?: number };

export type TopupCall = <T extends TopupRequest>(request: T) => Promise<TopupResult<T>>;

export type UpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface AppUpdateStatus {
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  source?: "github" | "mirror" | null;
  updateMode?: "asar" | "nsis" | "portable" | null;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt: string | null;
  assetName: string | null;
  assetSizeBytes: number;
  percent: number | null;
  downloadedBytes: number;
  speedMBps: number;
  message: string;
  error: string | null;
}

export interface BasicActionResult {
  canceled?: boolean;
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
  getBalanceUnit: () => Promise<BalanceUnit | null>;
  signIn: () => Promise<BasicActionResult>;
  signInPkce: () => Promise<BasicActionResult>;
  reopenAuthorizePage: () => Promise<BasicActionResult>;
  cancelSignIn: () => Promise<BasicActionResult>;
  retrySession: () => Promise<BasicActionResult>;
  refreshProfile: () => Promise<AuthStatus>;
  signOut: () => Promise<BasicActionResult>;
  openWebConsole: (subpath?: string) => Promise<BasicActionResult>;
  onAuthStatus: (handler: (status: AuthStatus) => void) => () => void;

  getCatalog: () => Promise<{ ok: boolean; catalog?: CatalogData; error?: string; code?: string }>;

  inspectTools: () => Promise<ToolsInspectionResult>;
  inspectClientProcesses: () => Promise<Record<ClientId, ClientProcessStatus>>;
  diagnoseCodexI18n: () => Promise<CodexI18nResult>;
  applyCodexI18nFix: () => Promise<CodexI18nResult>;
  restoreCodexI18nBackup: () => Promise<CodexI18nResult>;
  moveCodexToSystemDrive: () => Promise<CodexI18nResult>;
  openWindowsSettings: (page: "savelocations" | "appsfeatures") => Promise<BasicActionResult>;
  installTool: (target: InstallerTarget | ClientId) => Promise<InstallToolResult>;
  installLocalToolFile: (target: InstallerTarget | ClientId) => Promise<InstallToolResult>;
  cancelInstall: () => Promise<BasicActionResult>;
  importToolConfig: (payload: ImportToolConfigPayload) => Promise<ImportToolConfigResult>;
  restoreToolConfig: (clientId: ClientId) => Promise<RestoreToolConfigResult>;
  switchToOfficial: (target: ClientId | "all") => Promise<RestoreToolConfigResult>;
  launchTool: (target: InstallerTarget | ClientId) => Promise<BasicActionResult>;
  restartTool: (target: Exclude<ClientId, "claude-code">) => Promise<ToolRestartActionResult>;
  openOfficialDocs: (target: InstallerTarget | ClientId) => Promise<BasicActionResult>;
  onInstallProgress: (handler: (progress: InstallProgressEvent) => void) => () => void;

  getClaudeDesktopProxyStatus: () => Promise<ClaudeDesktopProxyStatus>;
  toggleClaudeDesktopProxy: (
    action: "start" | "stop",
  ) => Promise<{ ok: boolean; canceled?: boolean; error?: string; status?: ClaudeDesktopProxyStatus; restartResult?: ClientRestartResult }>;
  onClaudeDesktopProxyChange: (handler: (status: ClaudeDesktopProxyStatus) => void) => () => void;

  openChatGptSessionPage: () => Promise<BasicActionResult>;
  inspectChatGptSession: (payload: {
    fromClipboard?: boolean;
    rawText?: string;
  }) => Promise<InspectChatGptSessionResult>;
  writeClipboardText: (text: string) => Promise<BasicActionResult>;
  gptTopup: <T extends TopupRequest>(request: T & { generation: number }) => Promise<TopupResult<T>>;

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
  getRechargeOrder: (orderId: string) => Promise<{ ok: boolean; order?: RechargeOrderRaw; profileSynced?: boolean; error?: string }>;
  verifyRechargeOrder: (outTradeNo: string) => Promise<{ ok: boolean; order?: RechargeOrderRaw; profileSynced?: boolean; error?: string }>;
  cancelRechargeOrder: (orderId: string) => Promise<{
    ok: boolean;
    alreadyPaid?: boolean;
    profileSynced?: boolean;
    message?: string;
    error?: string;
  }>;
  listRechargeOrders: (params?: { page?: number; pageSize?: number }) => Promise<PaginatedResult<RechargeOrderRaw>>;
  openPaymentWindow: (orderId: string) => Promise<BasicActionResult>;
  openExternalPayment: (orderId: string) => Promise<BasicActionResult>;
  redeemCode: (code: string) => Promise<{
    ok: boolean;
    receipt?: RedeemRecordRaw | null;
    profileSynced?: boolean;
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

  getUpdateStatus: () => Promise<AppUpdateStatus>;
  checkForUpdates: () => Promise<{ ok: boolean; hasUpdate?: boolean; error?: string; status?: AppUpdateStatus }>;
  downloadAndInstallUpdate: (payload?: { interactive?: boolean }) => Promise<{
    ok: boolean;
    installing?: boolean;
    updateMode?: "asar" | "nsis" | "portable" | null;
    upToDate?: boolean;
    openedBrowser?: boolean;
    canceled?: boolean;
    error?: string;
    status?: AppUpdateStatus;
  }>;
  restartToApplyUpdate: (payload?: { interactive?: boolean }) => Promise<{
    ok: boolean;
    installing?: boolean;
    updateMode?: "asar" | "nsis" | "portable" | null;
    upToDate?: boolean;
    openedBrowser?: boolean;
    canceled?: boolean;
    error?: string;
    status?: AppUpdateStatus;
  }>;
  cancelUpdateDownload: () => Promise<BasicActionResult>;
  openUpdateReleasePage: () => Promise<BasicActionResult>;
  onUpdateStatus: (handler: (status: AppUpdateStatus) => void) => () => void;
}

declare global {
  interface Window {
    blushHub: BlushHubBridge;
  }
}

export interface ToolSpec {
  id: ClientId;
  installTarget: InstallerTarget;
  brand: "openai" | "anthropic" | "google";
  title: string;
  description: string;
  configLabel: string;
}

export const CLIENT_PROTOCOLS: Record<ClientId | "antigravity:openai", readonly string[]> = {
  codex: ["openai_responses"],
  "claude-code": ["anthropic_messages"],
  "claude-desktop": ["anthropic_messages"],
  antigravity: ["gemini_generate_content"],
  "antigravity:openai": ["openai_chat_completions"],
};

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    id: "codex",
    installTarget: "codex",
    brand: "openai",
    title: "OpenAI Codex（Desktop & CLI）",
    description:
      "一键配置 ~/.codex/config.toml、模型目录与内置免审批原生生图/修图引擎（image_gen），无损保留官方 ChatGPT 登录与全部自定义 MCP。",
    configLabel: "~/.codex/config.toml · blushhub-model-catalog.json · blushhub-imagegen-mcp.mjs",
  },
  {
    id: "claude-code",
    installTarget: "claude",
    brand: "anthropic",
    title: "Claude Code（CLI / IDE / 桌面端内置 Code）",
    description:
      "独立配置主模型、Sonnet / Opus / Fable / Haiku 档位及子 Agent 模型，自动清理冲突环境变量，完整保留 hooks、plugins 与 permissions。",
    configLabel: "~/.claude/settings.json",
  },
  {
    id: "claude-desktop",
    installTarget: "claude",
    brand: "anthropic",
    title: "Claude 桌面端（Chat & Code · 3p 网关）",
    description:
      "支持直连模式（claude-* 模型免后台常驻）与内置本机轻量路由代理（可运行 deepseek-flash 等任意非 Claude 模型并完整透传 SSE 流）。",
    configLabel: "%LOCALAPPDATA%\\Claude-3p\\configLibrary",
  },
  {
    id: "antigravity",
    installTarget: "antigravity",
    brand: "google",
    title: "Google Antigravity（Desktop & agy CLI）",
    description:
      "直接写入 ~/.gemini/config/config.json 原生 Enterprise Gateway，支持 Gemini 原生（genai）与 OpenAI 兼容双协议及 Gemini 4 思考档位变体。",
    configLabel: "~/.gemini/config/config.json",
  },
];

export function isClaudeSafeModelId(model: string): boolean {
  const normalized = String(model || "").trim().toLowerCase();
  if (!normalized || normalized.includes("[1m]")) return false;
  let tail: string | null = null;
  if (normalized.startsWith("anthropic/claude-")) {
    tail = normalized.slice("anthropic/claude-".length);
  } else if (normalized.startsWith("claude-")) {
    tail = normalized.slice("claude-".length);
  }
  if (!tail) return false;
  return ["sonnet-", "opus-", "haiku-", "fable-"].some(
    (prefix) => tail!.startsWith(prefix) && tail!.length > prefix.length,
  );
}

export function modelMatchesClient(
  model: CatalogModel | undefined,
  clientId: ClientId,
  options?: { wireProtocol?: AntigravityWireProtocol },
): boolean {
  const wireProtocol = options?.wireProtocol === "openai" ? "openai" : "genai";
  const key = clientId === "antigravity" && wireProtocol === "openai" ? "antigravity:openai" : clientId;
  const required = CLIENT_PROTOCOLS[key];
  if (!required || !model?.id) return false;
  if (Array.isArray(model.protocols) && model.protocols.length > 0) {
    return required.some((proto) => model.protocols.includes(proto));
  }
  const lower = model.id.toLowerCase();
  if (clientId === "claude-code") {
    return (
      lower.includes("claude") ||
      lower.includes("sonnet") ||
      lower.includes("opus") ||
      lower.includes("haiku") ||
      lower.includes("fable")
    );
  }
  if (clientId === "claude-desktop") {
    return (
      !lower.startsWith("gpt-image") &&
      !lower.startsWith("nano-banana") &&
      !lower.startsWith("sora") &&
      !lower.startsWith("veo")
    );
  }
  if (clientId === "antigravity" && wireProtocol !== "openai") return lower.includes("gemini");
  return (
    !lower.startsWith("gpt-image") &&
    !lower.startsWith("nano-banana") &&
    !lower.startsWith("sora") &&
    !lower.startsWith("veo")
  );
}

export interface BalanceUnit { name: string; symbol: string }
export const defaultBalanceUnit: BalanceUnit = { name: "推理积分", symbol: "🍥" };

export function formatBalance(value: number | null | undefined, unit = defaultBalanceUnit, precise = false): string {
  const amount = typeof value === "number" && Number.isFinite(value) ? value : 0;
  const digits = Math.abs(amount) > 0 && Math.abs(amount) < 0.01 ? 6 : 2;
  const text = Math.abs(amount).toLocaleString("zh-CN", {
    minimumFractionDigits: digits, maximumFractionDigits: precise ? 6 : digits,
  });
  return (amount < 0 ? "-" : "") + unit.symbol + "\u2060" + text;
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

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastInput {
  heading?: string;
  message: string;
  tone?: "info" | "success" | "error";
  duration?: number;
  action?: ToastAction;
}
