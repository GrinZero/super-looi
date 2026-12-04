import {
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  KeyValue,
  RelativeTime,
  Row,
  Stack,
  Table,
  Text,
  read,
} from "orca";
import {
  bridgeBusyAtom,
  bridgeSnapshotAtom,
  disconnectAction,
  loadOverview,
  overviewAtom,
  startPairingAction,
  unpairAction,
} from "../panel-state.js";

function statusTone(status: string): "neutral" | "accent" | "success" | "warning" | "danger" {
  switch (status) {
    case "connected":
      return "success";
    case "waiting":
      return "accent";
    case "reconnecting":
      return "warning";
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function statusText(status: string): string {
  switch (status) {
    case "connected":
      return "已连接";
    case "waiting":
      return "等待手机连接";
    case "backgrounded":
      return "手机后台休眠 (offline_backgrounded)";
    case "reconnecting":
      return "断线重连中";
    case "error":
      return "连接异常";
    default:
      return "未配对";
  }
}

export function OverviewTab() {
  const snap = read(bridgeSnapshotAtom);
  const overview = read(overviewAtom);
  const busy = read(bridgeBusyAtom);

  if (!snap) {
    return <EmptyState icon="bot" title="正在加载桥接状态" description="等待 Worker 初始化 WebSocket 服务..." />;
  }

  const auditRows = snap.auditLogs.slice(0, 12).map((entry) => ({
    key: entry.id,
    cells: {
      method: entry.method,
      risk: entry.risk,
      result: entry.ok ? "OK" : entry.errorCode ?? "ERR",
      at: { type: "relative" as const, at: entry.timestamp, format: "short" as const },
    },
  }));

  return (
    <Stack gap="md">
      <Card
        title="连接与配对"
        description={`监听 ${snap.advertisedHost}:${snap.listeningPort || "—"}`}
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Row gap="xs" align="center">
              <Badge tone={statusTone(snap.status)}>{statusText(snap.status)}</Badge>
              {snap.rttMs !== null ? <Badge tone="neutral">{`${snap.rttMs} ms`}</Badge> : null}
            </Row>
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="solid"
                tone="accent"
                icon="link"
                disabled={busy}
                onPress={startPairingAction}
              >
                {snap.pairing ? "刷新配对码" : "生成配对码"}
              </Button>
              {snap.status === "connected" ? (
                <Button size="sm" variant="outline" disabled={busy} onPress={disconnectAction}>
                  断开
                </Button>
              ) : null}
              {snap.pairedDevice ? (
                <Button size="sm" variant="ghost" tone="danger" disabled={busy} onPress={unpairAction}>
                  解绑
                </Button>
              ) : null}
            </Row>
          </Row>

          {snap.lastError ? (
            <Callout tone="danger" title="最近错误" icon="error">
              <Text size="sm">{`[${snap.lastError.stage} · ${snap.lastError.code}] ${snap.lastError.reason}`}</Text>
            </Callout>
          ) : null}

          {snap.pairing ? (
            <Card title="手机配对码" description="请在手机端 Super LOOI 粘贴此一次性配对码">
              <Stack gap="sm">
                <Code block>{snap.pairing.code}</Code>
                <KeyValue
                  items={[
                    { label: "监听地址", value: `${snap.pairing.host}:${snap.pairing.port}`, code: true },
                    { label: "Mac 主机", value: snap.pairing.deviceName },
                    { label: "二维码 Data URI", value: `已生成 (${snap.pairing.qrDataUrl.length} chars)` },
                  ]}
                />
                <Row gap="xs" align="center">
                  <Text size="xs" muted>有效期至：</Text>
                  <RelativeTime at={snap.pairing.expiresAt} format="long" muted />
                </Row>
              </Stack>
            </Card>
          ) : null}

          {snap.pairedDevice ? (
            <KeyValue
              label="已配对手机"
              items={[
                { label: "设备名称", value: snap.pairedDevice.mobileDeviceName },
                { label: "平台", value: snap.pairedDevice.platform },
                { label: "允许远程 L2 调度", value: snap.allowRemoteControl ? "已开启" : "已关闭" },
              ]}
            />
          ) : null}
        </Stack>
      </Card>

      <Card title="Mobile Runtime 运行态" description="Super LOOI 权威状态与三车道占用">
        {snap.status !== "connected" ? (
          <EmptyState
            icon="plug"
            title="尚未连接手机"
            description="在手机端 Super LOOI 的 Orca 桥接设置中扫码或粘贴配对码即可实时同步。"
          />
        ) : !overview ? (
          <Row justify="between" align="center">
            <Text size="sm" muted>点击刷新拉取手机运行态</Text>
            <Button size="sm" variant="outline" icon="refresh" onPress={loadOverview}>刷新</Button>
          </Row>
        ) : (
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Heading level={3}>{overview.deviceName}</Heading>
              <Button size="sm" variant="ghost" icon="refresh" onPress={loadOverview}>刷新</Button>
            </Row>
            <KeyValue
              items={[
                { label: "审批模式 (只读)", value: overview.approvalMode },
                { label: "活跃会话", value: overview.activeConversationId, code: true },
                { label: "前台车道", value: overview.lanes.foregroundBusy ? `占用 (${overview.lanes.foregroundTaskId ?? "运行中"})` : "空闲" },
                { label: "插件后台车道", value: `${overview.lanes.activePluginTasks} 个运行中` },
                { label: "自动化调度车道", value: overview.lanes.activeScheduleRunId ? `运行 (${overview.lanes.activeScheduleRunId})` : "空闲" },
                { label: "累计任务", value: overview.tasksTotal },
              ]}
            />
          </Stack>
        )}
      </Card>

      <Card title="最近 Mac 控制审计日志" description="手机端调用本机 Orca 能力记录">
        <Table
          label="Mac 控制审计日志"
          columns={[
            { key: "method", label: "方法", width: "auto" },
            { key: "risk", label: "分级", width: "xs" },
            { key: "result", label: "结果", width: "xs" },
            { key: "at", label: "时间", width: "xs", hideBelow: "sm" },
          ]}
          rows={auditRows}
          maxHeight="sm"
          emptyText="暂无远程调用记录"
        />
      </Card>
    </Stack>
  );
}
