import {
  Badge,
  Box,
  Callout,
  Heading,
  Row,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext,
  plugin,
  read,
  set,
} from "orca";
import "./panel-contract.js";
import {
  activeTabAtom,
  bridgeSnapshotAtom,
  loadMemoryDir,
  loadOverview,
  loadTasksPage,
  loadWorkspaceDir,
  memoryEntriesAtom,
  overviewAtom,
  panelErrorAtom,
  refreshBridgeState,
  tasksPageAtom,
  workspaceEntriesAtom,
  type PanelTabId,
} from "./panel-state.js";
import { MemoryTab } from "./views/MemoryTab.js";
import { OverviewTab } from "./views/OverviewTab.js";
import { TasksTab } from "./views/TasksTab.js";
import { WorkspaceTab } from "./views/WorkspaceTab.js";

function loadTabData(tab: PanelTabId): void {
  const snap = read(bridgeSnapshotAtom);
  if (snap?.status !== "connected") return;
  if (tab === "overview" && !read(overviewAtom)) void loadOverview();
  if (tab === "tasks" && !read(tasksPageAtom)) void loadTasksPage(0);
  if (tab === "memory" && !read(memoryEntriesAtom)["."]) void loadMemoryDir(".");
  if (tab === "workspace" && !read(workspaceEntriesAtom)["."]) void loadWorkspaceDir(".");
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on("bridge.state.changed", (snapshot) => {
      const prevStatus = read(bridgeSnapshotAtom)?.status;
      set(bridgeSnapshotAtom, snapshot);
      if (snapshot.status === "connected" && prevStatus !== "connected") {
        loadTabData(read(activeTabAtom));
      }
    }),
  );

  ctx.subscriptions.push(
    plugin.on("mobile.tasks.changed", () => {
      if (read(activeTabAtom) === "tasks" || read(tasksPageAtom)) {
        void loadTasksPage();
      }
      if (read(activeTabAtom) === "overview") {
        void loadOverview();
      }
    }),
  );

  void refreshBridgeState().then(() => {
    loadTabData(read(activeTabAtom));
  });
}

function headerBadgeTone(status?: string): "neutral" | "accent" | "success" | "warning" | "danger" {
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

export default function SuperLooiPanel() {
  const snap = read(bridgeSnapshotAtom);
  const tab = read(activeTabAtom);
  const error = read(panelErrorAtom);

  return (
    <Box padding="sm" gap="sm">
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
            <Heading level={2}>Super LOOI</Heading>
            <Badge tone={headerBadgeTone(snap?.status)}>
              {snap?.status === "connected"
                ? `在线${snap.rttMs !== null ? ` · ${snap.rttMs}ms` : ""}`
                : snap?.status === "backgrounded"
                  ? "后台休眠"
                  : snap?.status === "waiting"
                    ? "待连接"
                    : snap?.status === "error"
                      ? "异常"
                      : "未配对"}
            </Badge>
          </Row>
          <Text size="xs" muted>
            {snap?.pairedDevice?.mobileDeviceName ?? `端口 ${snap?.listeningPort ?? "—"}`}
          </Text>
        </Row>

        {error ? (
          <Callout tone="danger" title="操作异常" icon="error">
            <Text size="sm">{error}</Text>
          </Callout>
        ) : null}

        <Callout tone="accent" title="中间主区大屏工作台" icon="layers">
          <Text size="xs">点击中间标签栏「+」→「Super LOOI 工作台」，可在主区域展开双栏二维码、审计表格、任务、记忆与工作区浏览器。</Text>
        </Callout>

        <Tabs
          label="Super LOOI 管理视图"
          value={tab}
          onChange={(next) => {
            const nextTab = next as PanelTabId;
            set(activeTabAtom, nextTab);
            loadTabData(nextTab);
          }}
        >
          <Tab value="overview" label="总览" icon="gauge">
            <OverviewTab />
          </Tab>
          <Tab value="tasks" label="任务" icon="activity">
            <TasksTab />
          </Tab>
          <Tab value="memory" label="记忆" icon="book">
            <MemoryTab />
          </Tab>
          <Tab value="workspace" label="工作区" icon="folder">
            <WorkspaceTab />
          </Tab>
        </Tabs>
      </Stack>
    </Box>
  );
}
