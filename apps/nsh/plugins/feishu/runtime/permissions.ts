import type { PluginPermissionRequest } from "../../../runtime/plugins/shared-types.js";

export function feishuPermissionRequest(
  appId: string, baseUrl: string, stage: string,
  envelope: { code?: number; msg?: string; error?: unknown; data?: unknown },
): PluginPermissionRequest | undefined {
  if (envelope.code === 21000) {
    const detail = envelope.error as { data?: unknown } | undefined;
    const data = (envelope.data ?? detail?.data) as { challenge_url?: unknown } | undefined;
    const url = data?.challenge_url;
    if (typeof url !== "string") return;
    try {
      const endpoint = new URL(url);
      if (endpoint.protocol !== "https:" || !/(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(endpoint.hostname)) return;
    } catch { return; }
    return {
      key: [baseUrl, appId, stage, "verification"].join("/"), actor: "user",
      title: { "zh-CN": "飞书需要你完成身份验证", "en-US": "Verify your Feishu identity" },
      description: { "zh-CN": "请用常用手机扫码完成飞书验证，再重试刚才的操作。", "en-US": "Scan with your phone to verify your identity, then retry the operation." },
      scopes: [], url, copyText: { "zh-CN": url, "en-US": url },
    };
  }
  // This client always sends a tenant token. User consent is owned by user-token callers.
  if (![99991672, 99991676, 99991679].includes(envelope.code ?? 0)) return;
  const details = envelope.error as { permission_violations?: { subject?: string }[] } | undefined;
  const reported = Array.isArray(details?.permission_violations)
    ? details.permission_violations.flatMap(item => typeof item?.subject === "string" ? [item.subject] : [])
    : [];
  const scopes = [...new Set(reported.length ? reported : (envelope.msg ?? "").match(/\b[a-z_]+:[a-z_][a-z_0-9.:]*[a-z_0-9]/g) ?? [])].sort();
  return feishuAppPermission(appId, baseUrl, stage, scopes, envelope.msg);
}

export function feishuAppPermission(appId: string, baseUrl: string, stage: string, scopes: string[], reason?: string): PluginPermissionRequest {
  const group = stage === "feishu.permissions.group_messages";
  const titles: Record<string, PluginPermissionRequest["title"]> = {
    "feishu.permissions.group_messages": { "zh-CN": "群消息权限待开通", "en-US": "Group message access required" },
    "feishu.api.read_app_scopes": { "zh-CN": "查看应用权限清单需要授权", "en-US": "Permission to inspect app scopes required" },
    "feishu.api.send_message": { "zh-CN": "发送消息需要飞书应用权限", "en-US": "Permission to send messages required" },
    "feishu.api.reply_message": { "zh-CN": "回复消息需要飞书应用权限", "en-US": "Permission to reply to messages required" },
    "feishu.api.list_chats": { "zh-CN": "读取会话列表需要飞书应用权限", "en-US": "Permission to list chats required" },
  };
  const title = titles[stage] ?? { "zh-CN": "飞书应用权限待开通", "en-US": "Feishu app permission required" };
  const description = group
    ? { "zh-CN": "请应用管理员用常用手机扫码，开通获取群组中所有消息的权限。", "en-US": "Ask the app administrator to scan with their phone and enable group message access." }
    : { "zh-CN": "请应用管理员用常用手机扫码，查看并开通此操作需要的飞书权限。", "en-US": "Ask the app administrator to scan with their phone and enable access for this operation." };
  const url = baseUrl + "/page/scope-apply?clientID=" + encodeURIComponent(appId);
  const scopeList = scopes.join(", ");
  const applyUrl = scopes.length ? url + "&scopes=" + encodeURIComponent(scopes.join(",")) : url;
  return {
    key: [baseUrl, appId, scopes.join(",") || stage].join("/"), actor: "admin", title, description, scopes,
    url: applyUrl,
    copyText: {
      "zh-CN": `请为飞书应用 ${appId} 开通权限。\n${scopeList || reason || stage}\n${applyUrl}`,
      "en-US": `Please enable access for Feishu app ${appId}.\n${scopeList || reason || stage}\n${applyUrl}`,
    },
  };
}
