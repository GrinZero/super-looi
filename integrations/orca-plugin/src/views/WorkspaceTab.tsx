import {
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  Markdown,
  Row,
  Stack,
  Text,
  Tree,
  type TreeItem,
  read,
  set,
} from "orca";
import type { MobileWorkspaceEntry } from "../generated/protocol.js";
import {
  bridgeSnapshotAtom,
  loadWorkspaceDir,
  openWorkspaceFile,
  selectedWorkspaceDocAtom,
  selectedWorkspacePathAtom,
  workspaceEntriesAtom,
  workspaceExpandedAtom,
  workspaceLoadingAtom,
} from "../panel-state.js";

function inferLanguage(filePath: string): string | undefined {
  const ext = filePath.split(".").pop()?.toLowerCase();
  if (!ext) return undefined;
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    json: "json",
    py: "python",
    sh: "bash",
    rs: "rust",
    md: "markdown",
    yml: "yaml",
    yaml: "yaml",
  };
  return map[ext];
}

function buildWorkspaceTree(dir: string, map: Record<string, readonly MobileWorkspaceEntry[]>): TreeItem[] {
  const entries = map[dir] ?? [];
  return entries.map((entry) => ({
    key: entry.path,
    label: entry.protectedSystemDir ? `${entry.name} [受保护自动化目录]` : entry.name,
    ...(entry.protectionLabel ? { description: entry.protectionLabel } : {}),
    icon: entry.protectedSystemDir ? "flag" : entry.kind === "dir" ? "folder" : "file",
    ...(entry.kind === "dir"
      ? {
          hasChildren: true,
          children: map[entry.path] ? buildWorkspaceTree(entry.path, map) : undefined,
        }
      : {}),
  }));
}

export function WorkspaceTab() {
  const snap = read(bridgeSnapshotAtom);
  const entriesMap = read(workspaceEntriesAtom);
  const expanded = read(workspaceExpandedAtom);
  const selectedPath = read(selectedWorkspacePathAtom);
  const doc = read(selectedWorkspaceDocAtom);
  const loading = read(workspaceLoadingAtom);

  if (snap?.status !== "connected") {
    return (
      <EmptyState
        icon="folder"
        title="手机未连接"
        description="连接配对手机后可只读浏览沙盒 /workspace 文件树与文本预览（单文件上限 256 KiB）。"
      />
    );
  }

  const treeItems = buildWorkspaceTree(".", entriesMap);

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Text size="sm" muted>/workspace 沙盒目录（只读 · 单文件上限 256 KiB）</Text>
        <Button size="sm" variant="ghost" icon="refresh" disabled={loading} onPress={() => loadWorkspaceDir(".")}>
          刷新
        </Button>
      </Row>

      <Callout tone="warning" title="受保护自动化目录说明" icon="flag">
        <Text size="sm">/workspace/schedules/ 为系统托管自动化声明目录，仅供只读核查，禁止擅自删除。</Text>
      </Callout>

      <Tree
        label="手机工作区目录"
        items={treeItems}
        expanded={expanded}
        selected={selectedPath ?? undefined}
        maxHeight="sm"
        onToggle={(item) => {
          if (item.expanded) {
            set(workspaceExpandedAtom, [...new Set([...expanded, item.key])]);
            if (!entriesMap[item.key]) void loadWorkspaceDir(item.key);
          } else {
            set(workspaceExpandedAtom, expanded.filter((k) => k !== item.key));
          }
        }}
        onSelect={(item) => {
          const parentDir = item.key.includes("/") ? item.key.slice(0, item.key.lastIndexOf("/")) : ".";
          const entry = (entriesMap[parentDir] ?? []).find((e) => e.path === item.key);
          if (!entry || entry.kind === "file") void openWorkspaceFile(item.key);
        }}
        onAction={(item) => {
          const parentDir = item.key.includes("/") ? item.key.slice(0, item.key.lastIndexOf("/")) : ".";
          const entry = (entriesMap[parentDir] ?? []).find((e) => e.path === item.key);
          if (!entry || entry.kind === "file") void openWorkspaceFile(item.key);
        }}
      />

      {doc ? (
        <Card title={doc.path} description={`${doc.sizeBytes} bytes`}>
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {doc.protectedSystemDir ? (
                <Badge tone="warning">{doc.protectionLabel ?? "受保护自动化目录"}</Badge>
              ) : null}
              {doc.truncated ? <Badge tone="neutral">已截断展示</Badge> : null}
            </Row>
            {doc.path.endsWith(".md") ? (
              <Markdown content={doc.content || "（空文件）"} />
            ) : (
              <CodeView
                code={doc.content}
                language={inferLanguage(doc.path)}
                label={doc.path}
                lineNumbers
                wrap
                maxHeight="md"
              />
            )}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  );
}
