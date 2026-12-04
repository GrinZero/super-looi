import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  KeyValue,
  RelativeTime,
  Row,
  Stack,
  Table,
  Text,
  read,
} from "orca";
import {
  bridgeSnapshotAtom,
  cancelTaskAction,
  loadTasksPage,
  selectTask,
  selectedTaskDetailAtom,
  selectedTaskIdAtom,
  tasksLoadingAtom,
  tasksPageAtom,
} from "../panel-state.js";

const ACTIVE_STATES = new Set(["queued", "running", "waiting_interaction", "waiting_approval"]);

export function TasksTab() {
  const snap = read(bridgeSnapshotAtom);
  const page = read(tasksPageAtom);
  const selectedId = read(selectedTaskIdAtom);
  const detail = read(selectedTaskDetailAtom);
  const loading = read(tasksLoadingAtom);

  if (snap?.status !== "connected") {
    return (
      <EmptyState
        icon="activity"
        title="手机未连接"
        description="连接配对手机后可在此分页浏览任务状态、错误详情并取消运行中任务。"
      />
    );
  }

  const rows = (page?.items ?? []).map((item) => ({
    key: item.id,
    cells: {
      prompt: item.prompt.slice(0, 80) || item.id,
      state: item.state,
      at: { type: "relative" as const, at: item.updatedAt, format: "short" as const },
    },
  }));

  const currentOffset = page?.offset ?? 0;
  const total = page?.total ?? 0;
  const hasPrev = currentOffset > 0;
  const hasNext = page ? currentOffset + page.items.length < total : false;
  const canCancel = Boolean(detail && ACTIVE_STATES.has(detail.state));

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Text size="sm" muted>{page ? `共 ${total} 条 · 第 ${Math.floor(currentOffset / 10) + 1} 页` : "任务列表"}</Text>
        <Row gap="xs">
          <Button
            size="sm"
            variant="outline"
            disabled={loading || !hasPrev}
            onPress={() => loadTasksPage(Math.max(0, currentOffset - 10))}
          >
            上一页
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={loading || !hasNext}
            onPress={() => loadTasksPage(currentOffset + 10)}
          >
            下一页
          </Button>
          <Button size="sm" variant="ghost" icon="refresh" disabled={loading} onPress={() => loadTasksPage(currentOffset)}>
            刷新
          </Button>
        </Row>
      </Row>

      <Table
        label="手机任务列表"
        columns={[
          { key: "prompt", label: "任务摘要", width: "auto" },
          { key: "state", label: "状态", width: "xs" },
          { key: "at", label: "更新", width: "xs", hideBelow: "sm" },
        ]}
        rows={rows}
        loading={loading && !page}
        selectionMode="single"
        selected={selectedId ? [selectedId] : []}
        maxHeight="md"
        emptyText="暂无任务记录"
        onSelectionChange={(sel) => {
          const first = sel.keys[0];
          if (first) void selectTask(first);
        }}
        onRowAction={(row) => {
          void selectTask(row.key);
        }}
      />

      {detail ? (
        <Card title="任务详情" description={detail.id}>
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Badge tone={ACTIVE_STATES.has(detail.state) ? "accent" : detail.state === "failed" ? "danger" : "neutral"}>
                {detail.state}
              </Badge>
              <Row gap="xs" align="center">
                <RelativeTime at={detail.updatedAt} format="short" muted />
                {canCancel ? (
                  <Button
                    size="sm"
                    tone="danger"
                    variant="solid"
                    icon="stop"
                    disabled={loading}
                    onPress={() => cancelTaskAction(detail.id)}
                  >
                    取消任务
                  </Button>
                ) : null}
              </Row>
            </Row>
            <Text size="sm">{detail.prompt}</Text>
            <KeyValue
              items={[
                { label: "类型", value: detail.kind },
                { label: "车道", value: detail.lane ?? "foreground" },
                { label: "步骤 / 观测", value: `${detail.stepsCount} / ${detail.observationsCount}` },
              ]}
            />
            {detail.errorReason ? (
              <Callout tone="danger" title="错误详情" icon="error">
                <Text size="sm">{`[${detail.errorStage ?? "task"} · ${detail.errorCode ?? "ERR"}] ${detail.errorReason}`}</Text>
              </Callout>
            ) : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  );
}
