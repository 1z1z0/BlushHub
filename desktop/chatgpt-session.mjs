export const CHATGPT_SESSION_URL = "https://chatgpt.com/api/auth/session";

// Go's strings.TrimSpace uses Unicode White_Space (including NEL, excluding BOM).
const trim = value => typeof value === "string" ? value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") : "";

export function parseChatGptSessionJson(raw) {
  const invalid = { ok: false, code: "INVALID_SESSION_JSON", error: "请粘贴完整的会话 JSON，必须包含非空的 sessionToken。" };
  const tokenOnly = { ok: false, code: "PURE_ACCESS_TOKEN_NOT_SUPPORTED", error: "不能仅使用 Access Token，请复制完整的会话 JSON。" };
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 128 * 1024) {
    return { ...invalid, error: "会话 JSON 不能超过 128 KiB。" };
  }
  const text = trim(raw);
  const unquoted = text.replace(/^["']+|["']+$/g, "");
  if (text.startsWith("eyJ") || (unquoted.startsWith("eyJ") && unquoted.split(".").length === 3)) return tokenOnly;
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) return invalid;
    if (!trim(data.sessionToken)) return trim(data.accessToken) ? tokenOnly : invalid;
    // encoding/json rejects numeric overflow and more than 10,000 nested containers.
    const stack = [[data, 1]];
    while (stack.length) {
      const [obj, depth] = stack.pop();
      if (depth > 10000) return invalid;
      for (const value of Object.values(obj)) {
        if (typeof value === "number" && !Number.isFinite(value)) return invalid;
        if (value && typeof value === "object") stack.push([value, depth + 1]);
      }
    }
    return { ok: true, session: { email: trim(data.user?.email) || trim(data.email), raw } };
  } catch {
    return invalid;
  }
}
